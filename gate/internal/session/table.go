// 会话表：gate 的唯一路由真相。
//
//	正向  conn_id  → (user_id, entity_id, node_id)   ｜ 上行时找逻辑节点
//	反向  entity_id → conn_id                        ｜ 逻辑层要投递给某实体时找连接
//
// 三条规则：
//
//	· **一条连接可以有多个实体**（多 service 扇出：场景 / 门派 / 帮会 / 排行……各自一个、
//	  entity_id 各不相同）。`byConn` 只留**主属主**（第一个绑上来的，通常是场景），
//	  其余只进 `byEntity`——上行只要有 entity_id，就按 `byEntity` 找节点；
//	  只有不带 entity_id 的消息（logout / ack）才退回主属主。
//	· 宠物/召唤物这类**远程实体**不进这张表：它们是客户端的视图，不是所有权。
//	· 同一实体被新连接绑走时（同账号重登 / 断线重连），**旧连接要被挤掉并返回给调用方**，
//	  由 gate 负责踢掉它——否则会出现两条连接都以为自己拥有同一个实体。
package session

import "sync"

// Session 是一条已登录连接的路由信息。
type Session struct {
	ConnID   string
	UserID   string
	EntityID string
	NodeID   string // 该实体所在逻辑节点（gate 据此转发上行）
	ProtoVer uint32
}

// Table 并发安全的会话表。零值不可用，用 New()。
type Table struct {
	mu       sync.RWMutex
	byConn   map[string]*Session
	byEntity map[string]*Session
}

func New() *Table {
	return &Table{byConn: make(map[string]*Session), byEntity: make(map[string]*Session)}
}

// Bind 绑定一条连接上的一个实体。返回被挤掉的旧会话（同一 entity 已绑在别的连接上时），
// 没有则返回 nil。
//
// 同一条连接上的**第二个**实体不会再改 `byConn`（主属主保持第一个）——这正是多 service
// 扇出能安全落地的原因：后绑的实体只影响它自己的上行路由，不会把整条连接改投到别的节点。
func (t *Table) Bind(s Session) (evicted *Session) {
	t.mu.Lock()
	defer t.mu.Unlock()

	// 同一实体被新连接绑走：旧连接上的这个实体作废；如果它还是旧连接的主属主，主属主也一起摘掉。
	if old, ok := t.byEntity[s.EntityID]; ok && old.ConnID != s.ConnID {
		if p, ok2 := t.byConn[old.ConnID]; ok2 && p.EntityID == s.EntityID {
			delete(t.byConn, old.ConnID)
		}
		evicted = old
	}

	cp := s
	t.byEntity[s.EntityID] = &cp
	// 第一个绑上来的是主属主；同一个实体重绑（重连 / 交接）时也跟着更新。
	if p, ok := t.byConn[s.ConnID]; !ok || p.EntityID == s.EntityID {
		t.byConn[s.ConnID] = &cp
	}
	return evicted
}

// UnbindAll 移除一条连接上的**全部**实体，返回它们的会话（不存在则返回 nil）。
//
// 断开时必须逐个拿回去通知各自的节点：多 service 时一条连接上挂着好几个实体，
// 少发一条就有一个 service 的对象永远不退役。
func (t *Table) UnbindAll(connID string) []Session {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.byConn, connID)
	var out []Session
	for eid, s := range t.byEntity {
		if s.ConnID == connID {
			out = append(out, *s)
			delete(t.byEntity, eid)
		}
	}
	return out
}

// Unbind 移除主属主（保留给只需要一条会话的调用方；断线用 UnbindAll）。
func (t *Table) Unbind(connID string) *Session {
	t.mu.Lock()
	defer t.mu.Unlock()
	s, ok := t.byConn[connID]
	if !ok {
		return nil
	}
	delete(t.byConn, connID)
	if cur, ok := t.byEntity[s.EntityID]; ok && cur.ConnID == connID {
		delete(t.byEntity, s.EntityID)
	}
	return s
}

func (t *Table) ByConn(connID string) (Session, bool) {
	t.mu.RLock()
	defer t.mu.RUnlock()
	s, ok := t.byConn[connID]
	if !ok {
		return Session{}, false
	}
	return *s, true
}

func (t *Table) ByEntity(entityID string) (Session, bool) {
	t.mu.RLock()
	defer t.mu.RUnlock()
	s, ok := t.byEntity[entityID]
	if !ok {
		return Session{}, false
	}
	return *s, true
}

// Rebind 把某条连接改绑到另一个实体（换角色、实体迁移之后）。
func (t *Table) Rebind(connID, entityID, nodeID string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	s, ok := t.byConn[connID]
	if !ok {
		return false
	}
	if cur, ok := t.byEntity[s.EntityID]; ok && cur.ConnID == connID {
		delete(t.byEntity, s.EntityID)
	}
	s.EntityID = entityID
	s.NodeID = nodeID
	t.byEntity[entityID] = s
	return true
}

// Snapshot 当前所有会话的快照（会话目录续期、状态上报用）。
func (t *Table) Snapshot() []Session {
	t.mu.RLock()
	defer t.mu.RUnlock()
	out := make([]Session, 0, len(t.byConn))
	for _, s := range t.byConn {
		out = append(out, *s)
	}
	return out
}

// Len 当前已登录连接数。
func (t *Table) Len() int {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return len(t.byConn)
}

// ConnIDs 所有已登录连接（广播用）。
func (t *Table) ConnIDs() []string {
	t.mu.RLock()
	defer t.mu.RUnlock()
	out := make([]string, 0, len(t.byConn))
	for id := range t.byConn {
		out = append(out, id)
	}
	return out
}

// ConnsOfEntities 把实体名单翻译成连接名单，**按连接去重**（主人与宠物可能同一条连接）。
// 不在表里的实体被忽略——它们可能已下线，或还在别的 gate 上。
func (t *Table) ConnsOfEntities(entityIDs []string) []string {
	t.mu.RLock()
	defer t.mu.RUnlock()
	seen := make(map[string]struct{}, len(entityIDs))
	out := make([]string, 0, len(entityIDs))
	for _, eid := range entityIDs {
		s, ok := t.byEntity[eid]
		if !ok {
			continue
		}
		if _, dup := seen[s.ConnID]; dup {
			continue
		}
		seen[s.ConnID] = struct{}{}
		out = append(out, s.ConnID)
	}
	return out
}
