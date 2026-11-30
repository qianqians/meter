// 客户端 → 逻辑层（**上行**）：解 ClientUplink oneof，按成员分派转发给逻辑节点。
//
// 入口是 OnClientFrame（接入层 clientgate 把 WS 字节读成帧后调它）；
// 分派规则见 OnClient 的 switch；选节点见 sendToLogic。
package hub

import (
	"log"

	"google.golang.org/protobuf/proto"

	"meter/gate/internal/frame"
	pb "meter/gate/internal/pb"
)

// OnClientFrame 处理一条来自客户端的原始帧：解 Envelope → 解 **ClientUplink oneof** → 分派。
// 接入层（WebSocket）只负责"把字节读成帧"，不做信封层的事。
func (h *Hub) OnClientFrame(connID string, f frame.Frame) {
	if len(f.Payload) == 0 {
		// len==0 的帧是协议里的**保活帧**（不是空消息）：原样回一个空帧。
		// 帧头的 ts 已经能算 RTT，这就是最省的 ping/pong。
		h.sendPong(connID)
		return
	}
	if ms, suspect := frame.OneWayDelayMs(h.now(), f.TS); suspect {
		log.Printf("[%s] 异常时钟：延迟 %d ms（已 clamp，不参与判定）", connID, ms)
	}

	var env pb.Envelope
	if err := proto.Unmarshal(f.Payload, &env); err != nil {
		h.badEnvelope()
		return
	}
	var up pb.ClientUplink
	if err := proto.Unmarshal(env.GetBody(), &up); err != nil {
		h.badEnvelope()
		return
	}
	h.OnClient(connID, &env, &up)
}

// OnClient 按 oneof 的成员分派。形状由 protobuf 表达，这里不再靠方法名前缀猜。
func (h *Hub) OnClient(connID string, env *pb.Envelope, up *pb.ClientUplink) {
	h.stats.clientFrames.Add(1)

	switch body := up.GetBody().(type) {
	case *pb.ClientUplink_Call:
		if env.GetMsgType() == pb.MsgType_MSG_RESPONSE {
			// ② 客户端对服务端 CallEntity{REQUEST} 的回包：
			// 配对靠 callback_id，逻辑层只关心"哪个实体回的什么"，不关心在哪条连接上。
			// **按 entity 路由**（多 service：一条连接上可能挂着好几个实体，各在不同节点）。
			// 老客户端不回填 entity_id 时退回本条连接的主属主。
			ent := body.Call.GetEntityId()
			s, ok := h.sess.ByEntity(ent)
			if !ok {
				s, ok = h.sess.ByConn(connID)
			}
			if !ok {
				h.unknownClient()
				return
			}
			if ent == "" {
				ent = s.EntityID
			}
			b, err := protoMarshal(&pb.ClientResponseHub{
				EntityId: ent,
				// 客户端回包的载荷在 ClientUplink.call.content 里（不是外层 body：
				// body 是 ClientUplink 包装；错误时客户端把 ErrorCode 放在 content 里）
				Error:   errorOf(env.GetStatus(), body.Call.GetContent()),
				Content: body.Call.GetContent(),
				Method:  env.GetMethod(),
			})
			if err != nil {
				return
			}
			h.sendToNode(s.NodeID, "gate.clientResponse", pb.MsgType_MSG_RESPONSE, env.GetCallbackId(), b)
			h.stats.forwardedUp.Add(1)
			return
		}
		h.forwardCall(connID, env, body.Call)

	case *pb.ClientUplink_Login:
		// ④ 登录不是透传：逻辑层需要知道"谁在哪台 gate 的哪条连接上登录"，
		// 否则回包（HubCreatePlayerEntity）找不到目标连接。
		// 同时记下客户端的配对号：结果要等逻辑层裁决（createPlayerEntity / kickOffClient），
		// 那两条消息里没有它。
		// 先记配对号：下面即使本地拒绝，也要能回一条 status≠0 的 RESPONSE。
		h.noteLogin(connID, env.GetCallbackId(), env.GetMethod())

		// EnterService 路由：配了就必须投给它——它是"认证 + 扇出到各 service"的唯一入口，
		// 投给别人等于把扇出弄丢了。它没连上就本地拒绝（TARGET_BUSY），不猜别的节点。
		if h.opts.EnterNode != "" && !h.hasLogic(h.opts.EnterNode) {
			h.stats.enterMissing.Add(1)
			if p, ok := h.takeLogin(connID); ok {
				h.answerPending(connID, p, 11, nil) // 11 = TARGET_BUSY
			}
			h.kick(connID, 11, "进入服务暂不可用，请稍后重试")
			return
		}
		service := "auth"
		if h.opts.EnterNode != "" {
			service = h.opts.EnterNode // 旧字段：service_name 回填 EnterService，便于逻辑侧日志/路由
		}
		b, err := protoMarshal(&pb.GateForwardClientRequestService{
			ServiceName: service,
			GateName:    h.gateName,
			ConnId:      connID,
			Content:     marshalUplinkMember(up, env),
		})
		if err != nil {
			return
		}
		if h.opts.EnterNode != "" {
			h.sendToNode(h.opts.EnterNode, "gate.clientLogin", pb.MsgType_MSG_REQUEST, env.GetCallbackId(), b)
		} else {
			h.sendToLogic(connID, "gate.clientLogin", pb.MsgType_MSG_REQUEST, env.GetCallbackId(), b)
		}
		h.stats.forwardedUp.Add(1)

	case *pb.ClientUplink_Reconnect:
		// ③ 重连：先验 resume_token（gate 无状态验签——旧会话可能已经不在内存里），
		// 再找旧会话所属的逻辑节点，把判定权交给它。
		h.handleReconnect(connID, env, body.Reconnect)

	case *pb.ClientUplink_Heartbeat:
		// 框架消息，gate 直接答：逻辑层不处理它（server.ts 的 clientUplink 只认 logout）。
		// 多一跳没有任何收益，而这里多一跳就是每条心跳都要过一遍内网。
		h.answerHeartbeat(connID, env, body.Heartbeat)

	case *pb.ClientUplink_Logout:
		// 登出走逻辑层（存档与离线流程是逻辑层的事）；heartbeat 已在上面 gate 直接答。
		// 原样交给逻辑层（gate 不解释）
		h.sendToLogic(connID, "gate.clientUplink", env.GetMsgType(), env.GetCallbackId(), env.GetBody())
		h.stats.forwardedUp.Add(1)

	default:
		h.badEnvelope()
	}
}

// answerHeartbeat 回应心跳：client_time_ms 原样回传，server_time_ms 是本 gate 的单调毫秒。
// 请求是 REQUEST 就回 RESPONSE（原 callback_id），否则按 NOTIFY 发（method 回显原值）。
func (h *Hub) answerHeartbeat(connID string, env *pb.Envelope, req *pb.HeartBeat) {
	down := &pb.ClientDownlink{Body: &pb.ClientDownlink_Heartbeat{Heartbeat: &pb.HeartBeatResult{
		ClientTimeMs: req.GetClientTimeMs(),
		ServerTimeMs: uint64(h.now()),
	}}}
	if env.GetMsgType() == pb.MsgType_MSG_REQUEST && env.GetCallbackId() != 0 {
		h.deliverDown(connID, env.GetMethod(), down,
			withMsgType(pb.MsgType_MSG_RESPONSE), withCallback(env.GetCallbackId()))
		return
	}
	h.deliverDown(connID, env.GetMethod(), down)
}

// forwardCall 处理 CallEntity：要回包的走 ClientRequestHub，否则走 ClientNotifyHub。
func (h *Hub) forwardCall(connID string, env *pb.Envelope, call *pb.CallEntity) {
	// 多 service：**先按 entity 找节点**（一条连接上的实体可能分属不同节点），
	// 找不到再退回本条连接的主属主（怪/NPC 这类没进会话表、或老客户端没填 entity_id）。
	// 两个都没有 = 未登录上行：丢弃 + 计数（与旧行为一致）。
	var nodeID string
	if s, ok := h.sess.ByEntity(call.GetEntityId()); ok {
		nodeID = s.NodeID
	} else if s, ok := h.sess.ByConn(connID); ok {
		nodeID = s.NodeID
	} else {
		h.stats.unknownClient.Add(1)
		return
	}

	var body []byte
	var err error
	if env.GetMsgType() == pb.MsgType_MSG_REQUEST {
		body, err = protoMarshal(&pb.ClientRequestHub{
			ConnId: connID, EntityId: call.GetEntityId(), Content: call.GetContent(), Method: env.GetMethod(),
		})
	} else {
		body, err = protoMarshal(&pb.ClientNotifyHub{
			ConnId: connID, EntityId: call.GetEntityId(), Content: call.GetContent(), Method: env.GetMethod(),
		})
	}
	if err != nil {
		return
	}
	h.sendToNode(nodeID, "gate.clientRequest", env.GetMsgType(), env.GetCallbackId(), body)
	h.stats.forwardedUp.Add(1)
}

// sendToLogic 把消息发给逻辑节点。
//
// 寻址规则：**connID 有会话时用会话绑定的 NodeID**（实体在哪个节点就发哪里）；
// 未登录（无会话）则任选一个（登录请求任何节点都能处理，处理完由逻辑层下发
// HubCreatePlayerEntity 把会话绑到那个节点）。
func (h *Hub) sendToLogic(connID, method string, msgType pb.MsgType, callbackID uint32, body []byte) {
	var nodeID string
	if connID != "" {
		if s, ok := h.sess.ByConn(connID); ok {
			nodeID = s.NodeID // 实体在哪个节点就发哪
		}
	}
	h.sendToNode(nodeID, method, msgType, callbackID, body)
}

// sendToNode 发给指定节点；nodeID 为空或那个节点已经没了时**任取一个**。
//
// 后者是"未登录请求任何节点都能处理"的兜底（登录处理完由逻辑层下发
// HubCreatePlayerEntity 把会话绑到那个节点）。但**已知会话的断开通知不能走兜底**——
// 那会把旧实体的退役消息投给一个根本不知道它的节点，所以 RemoveClient 用旧会话的 NodeID
// 直发这里，而不是再按 conn 查一次。
func (h *Hub) sendToNode(nodeID, method string, msgType pb.MsgType, callbackID uint32, body []byte) {
	h.sendEnvelopeToNode(nodeID, &pb.Envelope{MsgType: msgType, Method: method, CallbackId: callbackID, Body: body})
}

// sendEnvelopeToNode 是 sendToNode 的原样版本：需要带 `status` 的回包（会话目录占位）走它。
func (h *Hub) sendEnvelopeToNode(nodeID string, env *pb.Envelope) {
	h.mu.RLock()
	var peer Peer
	if nodeID != "" {
		peer = h.logics[nodeID]
	}
	if peer == nil {
		for _, p := range h.logics { // 未登录或节点不在了：任取一个
			peer = p
			break
		}
	}
	h.mu.RUnlock()
	if peer == nil {
		return // 没有逻辑节点：丢弃（调用方超时）
	}
	_ = peer.Send(env)
}
