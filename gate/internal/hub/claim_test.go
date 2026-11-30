package hub

import (
	"context"
	"errors"
	"testing"

	"google.golang.org/protobuf/proto"

	pb "meter/gate/internal/pb"
	"meter/gate/internal/session"
	"meter/gate/internal/sessiondir"
)

type fakeDir struct {
	prev     *sessiondir.Entry
	claimErr error
	claims   []sessiondir.Entry
	released []string
	refreshN int
	getEntry *sessiondir.Entry
}

func (f *fakeDir) Claim(_ context.Context, userID string, e sessiondir.Entry) (*sessiondir.Entry, uint64, error) {
	if f.claimErr != nil {
		return nil, 0, f.claimErr
	}
	f.claims = append(f.claims, e)
	return f.prev, 7, nil
}

func (f *fakeDir) Refresh(context.Context, string, string, string) (bool, error) {
	f.refreshN++
	return true, nil
}

func (f *fakeDir) Release(_ context.Context, userID, gate, conn string) (bool, error) {
	f.released = append(f.released, userID+"@"+gate+"/"+conn)
	return true, nil
}

func (f *fakeDir) Get(_ context.Context, userID string) (*sessiondir.Entry, error) {
	if f.getEntry == nil {
		return nil, nil
	}
	return f.getEntry, nil
}

func claimReq(t *testing.T, nodeID string, m *pb.HubClaimUser) *pb.Envelope {
	t.Helper()
	return &pb.Envelope{MsgType: pb.MsgType_MSG_REQUEST, Method: "hub.claimUser", CallbackId: 3, Body: mustBody(t, m)}
}

// 未启用目录：照常回一个空的 GateOwnerInfo（status=0），逻辑层据此正常登录、不做跨节点接管
func TestClaimUserWithoutDirectory(t *testing.T) {
	h, _ := newHub()
	logic := &fakePeer{}
	h.AddLogic("n1", logic)

	h.OnLogic("n1", claimReq(t, "n1", &pb.HubClaimUser{UserId: "u1", EntityId: "e1", ConnId: "c1"}))

	env := logic.last()
	if env.GetMethod() != "gate.ownerInfo" || env.GetMsgType() != pb.MsgType_MSG_RESPONSE || env.GetCallbackId() != 3 {
		t.Fatalf("回包形状不对: %+v", env)
	}
	if env.GetStatus() != 0 {
		t.Fatalf("未启用目录不该失败: %d", env.GetStatus())
	}
	var info pb.GateOwnerInfo
	if err := proto.Unmarshal(env.GetBody(), &info); err != nil {
		t.Fatal(err)
	}
	if info.GetNodeId() != "" {
		t.Fatalf("未启用目录时不应有归属: %+v", &info)
	}
}

// 启用目录：把占位写进去（node/gate/conn/entity），并把旧主人回给逻辑层
func TestClaimUserReturnsPreviousOwner(t *testing.T) {
	dir := &fakeDir{prev: &sessiondir.Entry{Node: "n-old", Gate: "g-old", Conn: "c-old", Entity: "e-old", Seq: 4}}
	h := New(session.New(), func() uint32 { return 1 }, "g-now", nil, Options{Dir: dir})
	logic := &fakePeer{}
	h.AddLogic("n1", logic)

	h.OnLogic("n1", claimReq(t, "n1", &pb.HubClaimUser{UserId: "u1", EntityId: "e1", ConnId: "c1"}))

	if len(dir.claims) != 1 {
		t.Fatalf("应占位一次: %+v", dir.claims)
	}
	if got := dir.claims[0]; got.Node != "n1" || got.Gate != "g-now" || got.Conn != "c1" || got.Entity != "e1" {
		t.Fatalf("占位内容不对: %+v", got)
	}

	var info pb.GateOwnerInfo
	if err := proto.Unmarshal(logic.last().GetBody(), &info); err != nil {
		t.Fatal(err)
	}
	if info.GetNodeId() != "n-old" || info.GetGateName() != "g-old" || info.GetConnId() != "c-old" || info.GetEntityId() != "e-old" {
		t.Fatalf("回给逻辑层的旧主人不对: %+v", &info)
	}
	if info.GetSeq() != 7 {
		t.Fatalf("seq 应是**新**会话的序号（逻辑层用它挡迟到的接管通知）: %d", info.GetSeq())
	}
}

// 目录故障：回 status=1 + 空 body，让逻辑层确定性地拒绝登录
func TestClaimUserDirectoryError(t *testing.T) {
	h := New(session.New(), func() uint32 { return 1 }, "g", nil, Options{Dir: &fakeDir{claimErr: errors.New("boom")}})
	logic := &fakePeer{}
	h.AddLogic("n1", logic)

	h.OnLogic("n1", claimReq(t, "n1", &pb.HubClaimUser{UserId: "u1"}))

	env := logic.last()
	if env.GetStatus() != 1 {
		t.Fatalf("目录故障应回 status=1: %+v", env)
	}
	if len(env.GetBody()) != 0 {
		t.Fatalf("失败时 body 应为空: %v", env.GetBody())
	}
}

// 连接断开：**不释放**目录（宽限期内重连路由 / 顶号归属都靠它），只记入“近期会话”
func TestRemoveClientKeepsDirectoryAndNotesRecent(t *testing.T) {
	dir := &fakeDir{}
	h := New(session.New(), func() uint32 { return 1 }, "g1", nil, Options{Dir: dir})
	client := &fakePeer{}
	h.AddClient("c1", client)
	h.OnLogic("n1", &pb.Envelope{Method: "hub.createPlayerEntity",
		Body: mustBody(t, &pb.HubCreatePlayerEntity{ConnId: "c1", UserId: "u1", EntityId: "e1"})})

	h.RemoveClient("c1")
	if len(dir.released) != 0 {
		t.Fatalf("断开时不应释放目录记录（TTL 自然过期）: %+v", dir.released)
	}
	s, ok := h.takeRecent("c1")
	if !ok || s.NodeID != "n1" || s.UserID != "u1" || s.EntityID != "e1" {
		t.Fatalf("断开后应能按旧 conn 找到近期会话: %+v %v", s, ok)
	}
}

// EnterService 路由：配了 client.enter_service 就必须投给那个节点（登录 = 认证 + 扇出的唯一入口）
func TestLoginRoutedToEnterService(t *testing.T) {
	h := New(session.New(), func() uint32 { return 1 }, "g1", nil, Options{EnterNode: "n-enter"})
	enter, other := &fakePeer{}, &fakePeer{}
	client := &fakePeer{}
	h.AddClient("c1", client)
	h.AddLogic("n-enter", enter)
	h.AddLogic("n-other", other)

	h.OnClient("c1", &pb.Envelope{MsgType: pb.MsgType_MSG_REQUEST, Method: "client.login", CallbackId: 5},
		&pb.ClientUplink{Body: &pb.ClientUplink_Login{Login: &pb.Login{Token: "tk"}}})

	if enter.count() != 1 {
		t.Fatalf("登录应投给 EnterService，实际 n-enter 收到 %d 条", enter.count())
	}
	if other.count() != 0 {
		t.Fatalf("不该投给别的节点，实际 %d 条", other.count())
	}
	env := enter.last()
	if env.GetMethod() != "gate.clientLogin" || env.GetCallbackId() != 5 {
		t.Fatalf("路由方法/配对号不对: %+v", env)
	}
	var fwd pb.GateForwardClientRequestService
	if err := proto.Unmarshal(env.GetBody(), &fwd); err != nil {
		t.Fatal(err)
	}
	if fwd.GetServiceName() != "n-enter" || fwd.GetConnId() != "c1" {
		t.Fatalf("service_name 应回填 EnterService 节点 id: %+v", &fwd)
	}
}

// EnterService 配了但没连上：本地回 TARGET_BUSY 并踢线，不猜别的节点
func TestLoginRejectedWhenEnterServiceMissing(t *testing.T) {
	h := New(session.New(), func() uint32 { return 1 }, "g1", nil, Options{EnterNode: "n-enter"})
	other := &fakePeer{}
	client := &fakePeer{}
	h.AddClient("c1", client)
	h.AddLogic("n-other", other)

	h.OnClient("c1", &pb.Envelope{MsgType: pb.MsgType_MSG_REQUEST, Method: "client.login", CallbackId: 5},
		&pb.ClientUplink{Body: &pb.ClientUplink_Login{Login: &pb.Login{Token: "tk"}}})

	if other.count() != 0 {
		t.Fatal("EnterService 不在时不该退回“任选一个节点”")
	}
	if h.Stats().EnterMissing != 1 {
		t.Fatalf("应计数 EnterMissing: %+v", h.Stats())
	}
	// 客户端先收到 status=11 的登录回包，再收到 KickOff
	var gotResp, gotKick bool
	for _, env := range []*pb.Envelope{client.at(0), client.at(1)} {
		if env == nil {
			continue
		}
		if env.GetMsgType() == pb.MsgType_MSG_RESPONSE && env.GetStatus() == 11 && env.GetCallbackId() == 5 {
			gotResp = true
		}
		var down pb.ClientDownlink
		if err := proto.Unmarshal(env.GetBody(), &down); err == nil && down.GetKickOff() != nil {
			if down.GetKickOff().GetError().GetCode() != 11 {
				t.Fatalf("KickOff 错误码应为 11: %+v", down.GetKickOff())
			}
			gotKick = true
		}
	}
	if !gotResp || !gotKick {
		t.Fatalf("应回 status=11 并 KickOff（resp=%v kick=%v）", gotResp, gotKick)
	}
}
