// hub 是 gate 的中央：连接与会话的唯一真相。
//
//	客户端（WebSocket，对外）  ⇄  hub  ⇄  逻辑层（TCP，对内）
//
// 本文件只放**公共核心**：Hub 结构、计数器、连接注册/注销、握手与登录回包。两个方向的消息处理
// 各成一个文件：
//
//	client.go —— 客户端 → 逻辑层（上行）
//	logic.go  —— 逻辑层 → 客户端（下行）
//
// 它**不认识任何业务消息**：客户端的 `content`、逻辑层的 `content` 一律当不透明字节搬。
// 唯一读的字段是寻址用的 `entity_id` / `conn_id`（见 docs/protocol-map.md §4.6）。
package hub

import (
	"context"
	"log"
	"sync"
	"sync/atomic"
	"time"

	"meter/gate/internal/frame"
	pb "meter/gate/internal/pb"
	"meter/gate/internal/session"
	"meter/gate/internal/sessiondir"
)

// ProtoVersion 是 NotifyConnID.proto_ver 的值：只有**不兼容**的协议改动才 +1（加字段不算）。
// 客户端拿它判断能否直接与本 gate 通信；协议自身的版本记录在 schema/SPEC.md。
const ProtoVersion uint32 = 1

// Directory 是跨 gate 会话目录的能力面（*sessiondir.Dir 实现它）。
// 抽成接口是为了 hub 能在没有 Redis 的情况下被单测。
type Directory interface {
	Claim(ctx context.Context, userID string, e sessiondir.Entry) (*sessiondir.Entry, uint64, error)
	Refresh(ctx context.Context, userID, gate, conn string) (bool, error)
	Release(ctx context.Context, userID, gate, conn string) (bool, error)
	// Get 只读查询：当前归属（无记录返回 nil）。重连路由用——不占位、不改动。
	Get(ctx context.Context, userID string) (*sessiondir.Entry, error)
}

// Options 是本 gate 向客户端宣告的参数（与路由无关，所以不进 session 表）。
type Options struct {
	// HeartbeatMS 是建议心跳间隔（NotifyConnID.heartbeat_ms）；0 = 不下发建议。
	HeartbeatMS uint32

	// Dir 是跨 gate 会话目录；nil = 未启用（只跑单 gate 时）。
	// 它只影响**跨 gate** 顶号：同 gate 内的顶号靠会话表就够。
	Dir Directory

	// ResumeSecret 是 resume_token 的 HMAC 密钥；空 = 登录不签发 token（重连不可用，
	// 客户端退化为重新登录）。多 gate 部署必须配同一个。
	ResumeSecret string
	// ResumeTTL 是 token 有效期；0 = 120s。应 ≥ 2× 逻辑层的会话宽限期。
	ResumeTTL time.Duration

	// EnterNode 是 EnterService 的逻辑节点 id：登录投给它（空 = 任选一个节点，旧行为）。
	// 它只影响 `client.login`；重连仍按会话目录找属主。
	EnterNode string
}

// Peer 是一个能收 Envelope 的对端（客户端连接或逻辑层连接）。
type Peer interface {
	Send(env *pb.Envelope) error
	// SendBytes 发一段**已 marshal 的 Envelope 字节**。广播路径用它：消息只 marshal 一次，
	// 逐连接只做帧编码与写出（若逐连接调 Send，同一消息会被 proto.Marshal N 遍）。
	SendBytes(envBytes []byte) error
}

// pendingLogin 是一条等逻辑层裁决的登录请求：回包要原样带回这两个值。
type pendingLogin struct {
	callbackID uint32
	method     string
}

// Hub 负责：客户端 ⇄ 逻辑层的转发、会话表维护、广播扇出。
type Hub struct {
	sess     *session.Table
	now      func() uint32 // 单调毫秒，用于帧头 ts
	gateName string        // 本 gate 的标识（转发给逻辑层时它需要知道回哪里）
	opts     Options

	mq     MQ                // NATS 旁路（nil = 未启用，订阅/退订全部跳过）
	mqSubs map[string]func() // entity_id → 退订函数（订阅生命周期跟随会话，见 mq.go）

	mu      sync.RWMutex
	clients map[string]Peer // conn_id → 客户端连接
	logics  map[string]Peer // node_id → 逻辑层连接

	// evictedSessions：conn_id → 被新连接挤掉的旧会话。
	// Bind 会把它从会话表里删掉，但**连接还没关**：等它真正关闭时（RemoveClient）要用这份记录
	// 发一条带 user/entity 的 ClientDisconnect，否则逻辑层不知道旧实体该退役。
	evictedSessions map[string]session.Session

	// loginPending：conn_id → 正在等裁决的登录/重连请求。
	// 登录/重连要等逻辑层回 hub.createPlayerEntity / hub.kickOffClient 才有结果，
	// 那两条消息里没有客户端的 callback_id，所以只能在这里记。
	loginPending map[string]pendingLogin

	// recentSessions：conn_id → 刚断开的会话（带过期）。
	// 给重连路由用——客户端拿着旧 conn_id + token 回来时，会话表里已经没这条记录了。
	// 没启用目录（单 gate）时它是唯一的路由依据；过期清理在查找时懒淘汰。
	recentSessions map[string]recentSession

	// dir 是跨 gate 会话目录（nil = 未启用）。
	dir Directory

	// stats 是纯原子计数，**不走 h.mu**：每条消息要加 2~3 次计数，跟连接表共用一把锁
	// 会让多核并发完全串行（bench 实测 16 并发零加速）。快照用 Stats()。
	stats statsCounters
}

// Stats 是 hub 的计数器快照（上 metrics 时直接读这个）。真值存在 statsCounters 里，原子加。
type Stats struct {
	ClientFrames      uint64
	LogicFrames       uint64
	UnknownClient     uint64 // 目标 conn 不存在
	BadEnvelope       uint64
	ForwardedUp       uint64
	ForwardedDown     uint64
	Kicks             uint64
	ReconnectRejected uint64 // 重连被拒（验签/路由失败）
	// EnterMissing：配了 EnterService 但那个节点没连上（登录被本地拒绝）。
	EnterMissing uint64
}

// statsCounters 是 Stats 的原子实现（字段与 Stats 一一对应）。
type statsCounters struct {
	clientFrames  atomic.Uint64
	logicFrames   atomic.Uint64
	unknownClient atomic.Uint64
	badEnvelope   atomic.Uint64
	forwardedUp   atomic.Uint64
	forwardedDown atomic.Uint64
	kicks         atomic.Uint64
	enterMissing  atomic.Uint64
	// 重连请求被拒（验签失败 / 找不到归属节点）
	reconnectRejected atomic.Uint64
}

func New(sess *session.Table, now func() uint32, gateName string, mq MQ, opts Options) *Hub {
	return &Hub{
		sess:            sess,
		now:             now,
		gateName:        gateName,
		opts:            opts,
		dir:             opts.Dir,
		mq:              mq,
		clients:         make(map[string]Peer),
		logics:          make(map[string]Peer),
		evictedSessions: make(map[string]session.Session),
		loginPending:    make(map[string]pendingLogin),
		recentSessions:  make(map[string]recentSession),
	}
}

// Stats 返回计数器的快照。
func (h *Hub) Stats() Stats {
	return Stats{
		ClientFrames:      h.stats.clientFrames.Load(),
		LogicFrames:       h.stats.logicFrames.Load(),
		UnknownClient:     h.stats.unknownClient.Load(),
		BadEnvelope:       h.stats.badEnvelope.Load(),
		ForwardedUp:       h.stats.forwardedUp.Load(),
		ForwardedDown:     h.stats.forwardedDown.Load(),
		Kicks:             h.stats.kicks.Load(),
		EnterMissing:      h.stats.enterMissing.Load(),
		ReconnectRejected: h.stats.reconnectRejected.Load(),
	}
}

// ---------------- 连接注册 ----------------

// AddClient 登记一条已握手的客户端连接。
func (h *Hub) AddClient(connID string, p Peer) {
	h.mu.Lock()
	h.clients[connID] = p
	h.mu.Unlock()
}

// OnConnected 在一条客户端连接登记后调用：下发 NotifyConnID。
//
// 它是 client.proto 写明的"连接建立后第一条消息"：客户端靠它拿到 conn_id（重连时要带回）、
// 生效的协议版本、建议心跳间隔与单帧上限。与 AddClient 分开是为了让顺序显式可见——
// AddClient 只做登记，不发包。
func (h *Hub) OnConnected(connID string) {
	hello := &pb.NotifyConnID{
		ConnId:       connID,
		ProtoVer:     ProtoVersion,
		ServerTimeMs: uint64(h.now()),
		HeartbeatMs:  h.opts.HeartbeatMS,
		// 下发**解码器真正强制的**上限，而不是配置里那个名字相同、实际未接入的旋钮。
		MaxFrameBytes: frame.MaxPayload,
	}
	h.deliverDown(connID, "", &pb.ClientDownlink{
		Body: &pb.ClientDownlink_ConnId{ConnId: hello},
	})
}

// sendPong 回一个**空帧**：协议里 `len == 0` 就是保活帧，帧头的 ts 已能算 RTT，
// 不必再包一个 protobuf 心跳消息（那是最贵的那种保活）。
func (h *Hub) sendPong(connID string) {
	h.mu.RLock()
	p := h.clients[connID]
	h.mu.RUnlock()
	if p == nil {
		return
	}
	// SendBytes 会在 payload 前编上 8 字节帧头；payload 为 nil 就是 len=0 的帧。
	if err := p.SendBytes(nil); err == nil {
		h.stats.forwardedDown.Add(1)
	}
}

// ---------------- 登录回包 ----------------

// noteLogin 记下一条登录请求的配对号（转发给逻辑层前调，因为裁决可能先到）。
func (h *Hub) noteLogin(connID string, callbackID uint32, method string) {
	if callbackID == 0 {
		return // 客户端把登录当 NOTIFY 发：没有回包可言
	}
	if method == "" {
		method = "client.login"
	}
	h.mu.Lock()
	h.loginPending[connID] = pendingLogin{callbackID: callbackID, method: method}
	h.mu.Unlock()
}

// takeLogin 取走并清除（裁决来了、或连接断了）。
func (h *Hub) takeLogin(connID string) (pendingLogin, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	p, ok := h.loginPending[connID]
	delete(h.loginPending, connID)
	return p, ok
}

// answerPending 回应客户端的登录/重连请求：down 是成功的 ClientDownlink（失败传 nil）。
// 失败只给 status，body 为空——这是 client.proto 定下的形状：
// “成功时才解析本消息；失败时信封 status ≠ 0、包体为空”。
func (h *Hub) answerPending(connID string, req pendingLogin, status uint32, down *pb.ClientDownlink) {
	var body []byte
	if status == 0 && down != nil {
		body = mustMarshal(down)
	}
	env := &pb.Envelope{
		MsgType:    pb.MsgType_MSG_RESPONSE,
		Method:     req.method,
		CallbackId: req.callbackID,
		Status:     status,
		Body:       body,
	}

	h.mu.RLock()
	p := h.clients[connID]
	h.mu.RUnlock()
	if p == nil {
		h.stats.unknownClient.Add(1)
		return
	}
	if err := p.SendBytes(mustMarshal(env)); err == nil {
		h.stats.forwardedDown.Add(1)
	}
}

// RemoveClient 注销客户端连接：摘会话表 + **通知逻辑层**。
//
// 必须发 ClientDisconnect：否则逻辑层不知道玩家离线——实体不会下线、好友收不到下线事件、
// 离线消息也不会转存。这是"连接断开"成为一条协议消息的全部理由。
func (h *Hub) RemoveClient(connID string) {
	h.mu.Lock()
	delete(h.clients, connID)
	delete(h.loginPending, connID) // 没等到裁决就断了：别把配对号留在表里
	evicted, wasEvicted := h.evictedSessions[connID]
	delete(h.evictedSessions, connID)
	h.mu.Unlock()

	// 主属主要在摘表之前拿：近期会话（重连路由）只记它。
	primary, hadPrimary := h.sess.ByConn(connID)

	// 多 service：这条连接上可能挂着好几个实体（各在不同节点），**逐个**通知它们退役。
	sessions := h.sess.UnbindAll(connID)
	if wasEvicted {
		// 顶号：会话已经被新连接挤走（UnbindAll 拿不到），用记下来的旧会话补一条。
		sessions = append(sessions, evicted)
	}
	if len(sessions) == 0 {
		// 未登录连接（或只走过 EnterService、还没有实体）：保留旧的"空断开"通知。
		sessions = []session.Session{{ConnID: connID}}
	}

	if hadPrimary && !wasEvicted && primary.UserID != "" {
		// 记入“近期会话”：重连路由要用（会话表里已经没它了）。
		// 顶号的不记——旧实体马上要退役，重连它没有意义。
		h.noteRecent(connID, primary)
	}

	// 注意：这里**不 Release 目录**。断开后目录记录留着（TTL 自然过期），
	// 有两个用途：① 宽限期内跨 gate 重连要靠它找到旧节点；② 期间新登录能正确读到旧主人、
	// 发接管通知（而不是默默双写）。RefreshSessions 只续期会话表里的在线连接，
	// 所以记录不会因离线而永生。

	for _, s := range sessions {
		if s.EntityID != "" {
			log.Printf("[%s] 断开 user=%s entity=%s node=%s（顶号: %v）", connID, s.UserID, s.EntityID, s.NodeID, wasEvicted)
			h.unsubscribeEntity(s.EntityID) // 会话没了：gate_mq 订阅同步退掉
		}
		body, err := protoMarshal(&pb.ClientDisconnect{
			ConnId:   connID,
			UserId:   s.UserID,   // 未登录为空
			EntityId: s.EntityID, // 同上
			Error:    disconnectReason(wasEvicted),
		})
		if err != nil {
			continue
		}
		// 投给**该实体所属的节点**：会话已经不在了，按 conn 查节点会退化到"任选一个"。
		h.sendToNode(s.NodeID, "gate.clientDisconnect", pb.MsgType_MSG_NOTIFY, 0, body)
	}
}

// disconnectReason 把"断开原因"变成协议里的错误码：顶号 = 4（DUPLICATE_LOGIN），普通断开 = 0。
func disconnectReason(evicted bool) *pb.ErrorCode {
	if !evicted {
		return nil
	}
	return &pb.ErrorCode{Code: 4, Detail: "该账号已在别处登录"}
}

// noteEvicted 记下被挤掉的旧会话，等它的连接真正关闭时使用。
func (h *Hub) noteEvicted(s session.Session) {
	h.mu.Lock()
	h.evictedSessions[s.ConnID] = s
	h.mu.Unlock()
}

// recentSession 是一条已断开但仍在宽限期内可找回的会话。
type recentSession struct {
	s   session.Session
	exp time.Time
}

// noteRecent 记一条刚断开的会话（重连路由用）。保留时长对齐 token 有效期：
// token 验得过才可能来重连，token 过了这条记录也就没用了。
func (h *Hub) noteRecent(connID string, s session.Session) {
	h.mu.Lock()
	h.recentSessions[connID] = recentSession{s: s, exp: time.Now().Add(h.resumeTTL())}
	// 顺手淘汰过期的，防长跑进程积累。
	now := time.Now()
	for k, v := range h.recentSessions {
		if v.exp.Before(now) {
			delete(h.recentSessions, k)
		}
	}
	h.mu.Unlock()
}

// takeRecent 按旧 conn_id 找一条还在保留期内的断开会话。
func (h *Hub) takeRecent(connID string) (session.Session, bool) {
	h.mu.RLock()
	v, ok := h.recentSessions[connID]
	h.mu.RUnlock()
	if !ok || v.exp.Before(time.Now()) {
		return session.Session{}, false
	}
	return v.s, true
}

// resumeTTL 是 token 有效期（0 = 默认 120s）。
func (h *Hub) resumeTTL() time.Duration {
	if h.opts.ResumeTTL > 0 {
		return h.opts.ResumeTTL
	}
	return 120 * time.Second
}

// AddLogic 登记一个逻辑节点（TCP 对内）。
func (h *Hub) AddLogic(nodeID string, p Peer) {
	h.mu.Lock()
	h.logics[nodeID] = p
	h.mu.Unlock()
	log.Printf("逻辑节点接入: %s（共 %d 个）", nodeID, h.logicCount())
}

// RemoveLogic 注销逻辑节点。
func (h *Hub) RemoveLogic(nodeID string) {
	h.mu.Lock()
	delete(h.logics, nodeID)
	h.mu.Unlock()
	log.Printf("逻辑节点断开: %s（剩 %d 个）", nodeID, h.logicCount())
}

// hasLogic 指定节点是否已经连入（EnterNode 路由用：配了但没连上时要拒绝，而不是猜）。
func (h *Hub) hasLogic(nodeID string) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	_, ok := h.logics[nodeID]
	return ok
}

// LogicCount 已接入的逻辑节点数。
func (h *Hub) LogicCount() int { return h.logicCount() }

func (h *Hub) logicCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.logics)
}

// RefreshSessions 给本 gate 在线会话的目录记录续期（main 按 TTL/3 调）。
//
// 续期同样带 gate+conn 比对：本 gate 上的旧会话即使还没删，也不会给别人的新会话续命。
func (h *Hub) RefreshSessions() {
	if h.dir == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	for _, s := range h.sess.Snapshot() {
		if s.UserID == "" {
			continue
		}
		if _, err := h.dir.Refresh(ctx, s.UserID, h.gateName, s.ConnID); err != nil {
			log.Printf("[%s] 会话目录续期失败: %v", s.ConnID, err)
		}
	}
}

// GateName 本 gate 的标识：转发给逻辑层、以及握手回包（GateHello）里告诉它"这条链路是哪台"。
func (h *Hub) GateName() string { return h.gateName }

// ClientCount 在线连接数（压测/指标用）。
func (h *Hub) ClientCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.clients)
}
