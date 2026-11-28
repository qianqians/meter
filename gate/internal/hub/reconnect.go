// 断线重连的 gate 侧：验签 + 路由 + 回包配对。
//
// 流程（与登录同构——回包都要等逻辑层的裁决，所以同样走 loginPending）：
//
//	客户端 Reconnect{旧 conn_id, resume_token}
//	  ① gate 验签（HMAC + exp，无状态——旧会话可能已经不在内存里）
//	  ② 找旧会话所属的逻辑节点：近期会话表（本 gate 断开的连接）→ 会话目录（跨 gate）
//	  ③ 转 gate.clientReconnect REQUEST（带 user_id）给那个节点
//	  ④ 逻辑层判定：实体还在宽限期内 → rebind + 重发 hub.createPlayerEntity
//	     （gate 按它回 ReconnectResult{full_resync=true}）；不在 → hub.kickOffClient
//	     （gate 回失败 status 并踢线，客户端退回完整 Login）。
//
// 任何一步失败都在 gate 本地回 status≠0 的 RESPONSE（NOT_AUTHED=3 / NOT_FOUND=7），
// 不让客户端等到自己的超时。
package hub

import (
	"context"
	"log"
	"time"

	"google.golang.org/protobuf/proto"

	pb "meter/gate/internal/pb"
)

// 协议错误码（common.proto）：3 = NOT_AUTHED（token 不对/过期），7 = NOT_FOUND（找不到归属）。
const (
	resumeErrNotAuthed = 3
	resumeErrNotFound  = 7
)

func (h *Hub) handleReconnect(connID string, env *pb.Envelope, req *pb.Reconnect) {
	// 记下回包配对（客户端把重连当 REQUEST 发才有回包可言）。
	h.noteLogin(connID, env.GetCallbackId(), env.GetMethod())

	// ① 验签。密钥未配置 = 功能整体关闭：按未认证拒绝，客户端退回 Login。
	fail := func(code uint32) {
		h.stats.reconnectRejected.Add(1)
		if p, ok := h.takeLogin(connID); ok {
			h.answerPending(connID, p, code, nil)
		}
	}
	if h.opts.ResumeSecret == "" {
		fail(resumeErrNotAuthed)
		return
	}
	user, entity, ok := ParseResumeToken(h.opts.ResumeSecret, string(req.GetResumeToken()))
	if !ok {
		fail(resumeErrNotAuthed)
		return
	}

	// ② 找归属节点：先本地（同 gate 断开的连接），再目录（跨 gate 断开）。
	nodeID := ""
	if s, ok := h.takeRecent(req.GetConnId()); ok && s.UserID == user {
		nodeID = s.NodeID
	} else if h.dir != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		entry, err := h.dir.Get(ctx, user)
		cancel()
		if err != nil {
			log.Printf("[reconnect] 目录查询失败 user=%s: %v", user, err)
		} else if entry != nil {
			nodeID = entry.Node
			if entity != "" && entry.Entity != entity {
				// token 里的实体和目录不一致：按 token 的 user 路由，由逻辑层裁决。
				log.Printf("[reconnect] token 实体 %s 与目录 %s 不一致（以逻辑层为准）", entity, entry.Entity)
			}
		}
	}
	if nodeID == "" {
		fail(resumeErrNotFound)
		return
	}

	// ③ 转发。user_id 一定带上：逻辑层靠它找宽限期里的实体；content 是 Reconnect 原样字节
	// （协议没有专门的转发消息，与 Login 的转发同构）。
	b, err := proto.Marshal(&pb.GateForwardClientRequestReconnect{
		GateName: h.gateName,
		ConnId:   connID,
		UserId:   user,
		Content:  mustMarshal(req),
	})
	if err != nil {
		return
	}
	h.sendToNode(nodeID, "gate.clientReconnect", pb.MsgType_MSG_REQUEST, env.GetCallbackId(), b)
	h.stats.forwardedUp.Add(1)
}
