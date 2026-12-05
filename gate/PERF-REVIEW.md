# gate 性能评审报告

日期：2026-12-05 ｜ 范围：`gate/`（Go 网关）｜ 性质：只分析，未改任何代码

## 1. 方法与基线

- 通读热路径源码：`clientgate/ws.go`、`logiclink/tcp.go`、`hub/{client,logic,hub,mq,marshal,reconnect}.go`、`session/table.go`、`frame/frame.go`、`natsmq/natsmq.go`、`cmd/gate/main.go`。
- 运行仓库自带基准（未新增代码）：`go test ./internal/hub ./internal/frame -bench . -benchmem -cpu 1,8`。
- 机器：Intel i5-14400F ｜ go1.23.10 windows/amd64。
- **注意**：hub 基准用 `fakePeer`（Send 为空操作），测的是 hub + proto + 锁的成本，**不含 socket 与 frame.Encode**；真实端到端成本更高。

| 基准 | 单核 ns/op | 8 核 ns/op | B/op | allocs/op |
|---|---|---|---|---|
| UplinkForward（上行转发） | 963 | — | 968 | 12 |
| UplinkForwardParallel（8 并发上行） | 1069 | 304（加速比仅 3.2×） | 967 | 12 |
| DownlinkCallClient（下行单发） | 941 | 798 | 752 | 12 |
| GlobalBroadcast100（全服广播 100 连接） | 12 214 | 8 051 | 17 417 | 11 |
| GroupBroadcast50（组播 50 连接） | 11 471 | 8 593 | 12 036 | 71 |
| frame.Encode | 26 | — | 80 | 1 |
| frame.Decode | 4.6 | — | 0 | 0 |

结论速览：**单条消息 ~1µs / ~1KB / 12 allocs 的转发成本偏高但可接受；真正的风险在结构层面——同步写 socket 造成的队头阻塞、逻辑链路上的同步 Redis、会话目录串行续期。这三项在慢客户端 / 大在线数下会成为悬崖，而不是缓坡。**

---

## 2. P0：结构性问题（高负载下先崩的地方）

### P0-1 同步写 socket + 共享 goroutine → 队头阻塞

- `wsPeer.SendBytes`（`internal/clientgate/ws.go:105`）持 `p.mu` 直接 `WriteMessage`（内核写）。下行的调用方是 **logiclink 的读 goroutine**（`serveConn → OnLogic → deliverDown/broadcastDown`）。
- 后果：**一条慢客户端连接（弱网、TCP 零窗口、客户端卡死）会阻塞该逻辑节点的全部下行**——其他所有玩家的消息排在这条慢连接后面。广播路径（`hub/logic.go:244` `broadcastDown`）串行写 N 条连接，放大该效应：广播延迟 = Σ 每条连接的写耗时。
- 上行对称：`tcpPeer.SendBytes`（`internal/logiclink/tcp.go:131`）让所有客户端读 goroutine 竞争同一把锁写同一条逻辑 TCP；逻辑层读得慢会反压全部客户端读循环。
- 每条消息一次 `WriteMessage` = 一次 syscall，没有写合并。场景同步 20Hz × 1 万连接 ≈ 20 万次 syscall/s。

**建议**：per-peer 异步写队列（buffered channel + 专职 writer goroutine），队列满即判定慢消费者并断开（旁路 at-most-once 的既有哲学一致）；writer 按「攒满 N KB 或 T ms」flush，**把多帧塞进一条 WS 消息**——协议本来就支持（`ws.go:5` 注释），客户端无需改动。这一项同时解决队头阻塞、syscall 频率、写锁竞争三个问题，是收益最大的单项改造。
注意点：`kick` 的 `SendAndClose` 语义（踢人帧必须先于 close 到达）需要队列支持「flush 后关闭」；`Send` 的错误返回语义要重新定义（入队成功 ≠ 送达）。

### P0-2 逻辑链路读 goroutine 上的同步 Redis

- `answerClaim`（`internal/hub/logic.go:194`）在 `OnLogic` 里同步调 `h.dir.Claim`，超时 2s。它跑在 logiclink 读循环里：**Redis 一抖，该逻辑节点所有消息（含其他玩家下行）最多停 2s**。登录高峰 + Redis 慢 = 全节点卡顿。
- `handleReconnect` 里的 `dir.Get`（`internal/hub/reconnect.go:59`）同样同步，但跑在客户端自己的读 goroutine 上，只阻塞该客户端，可接受。

**建议**：`answerClaim` 丢给 worker goroutine（或小池子）异步执行，回包靠 `callback_id` 配对，天然异步安全；逻辑链路读循环只做分派。

### P0-3 RefreshSessions：串行 Redis + 全局 3s 超时（可扩展性悬崖）

- `Hub.RefreshSessions`（`internal/hub/hub.go:414`）对每个在线会话**串行**发一次 Redis Refresh，整个循环共享一个 3s context；main 按 TTL/3 周期调（`cmd/gate/main.go:166`）。
- 算账：RTT 1ms 时 3s 只够 ~3000 个会话。在线数超过阈值后，**排在后面的会话永远续不上期** → 目录记录 TTL 过期 → 跨 gate 顶号读到空归属（静默双写）、跨 gate 重连路由失败。这不只是性能问题，是正确性风险。

**建议**：go-redis pipeline 分批（每批几百条、独立超时），或有界并发。续期语义（gate+conn 比对的 Lua）不变，只是批量发。

---

## 3. P1：单消息开销（吞吐与 GC）

### P1-1 每条消息 12 allocs / ~1KB，content 被复制 4~5 次

上行一条 64B 业务消息的完整旅程（`hub/client.go:18` `OnClientFrame` → `forwardCall`）：

1. gorilla `ReadMessage` 分配消息缓冲（从内部 buffer 拷出）；
2. `handle` 里 `append(buf, data...)` 再拷一次（`ws.go:79`）；
3. `proto.Unmarshal` Envelope（body bytes 拷贝）；
4. `proto.Unmarshal` ClientUplink（CallEntity.content 拷贝）；
5. `protoMarshal` ClientRequestHub（content 又拷一次）；
6. `peer.Send` → `proto.Marshal` Envelope（再拷）；
7. `frame.Encode` 分配 payload+8 的新缓冲（再拷，`frame/frame.go:44`）。

下行 `deliverDown`（`hub/logic.go:281`）一行里 `mustMarshal` 两次 + `SendBytes` 里 `frame.Encode` 一次 = 3 个字节缓冲，加 proto 内部共 12 allocs（实测）。

**建议（按侵入性递增，先做 a/b 再评估 c）**：
- **a. 缓冲与对象复用**：`sync.Pool` 复用 `Envelope/ClientUplink/ClientRequestHub` 等消息对象（`Reset` 后 Unmarshal/Marshal）；`frame.Encode` 改为 `EncodeAppend(dst, f)` 写进池化缓冲（头部预留 8 字节）；`proto.MarshalAppend` 替代 `Marshal`。读侧可用 `NextReader` 流式读进复用缓冲，省掉 gorilla 的每消息分配。
- **b. 去掉下行选项闭包**：`withMsgType/withCallback`（`hub/logic.go:290-293`）每次调用分配闭包，每条下行 2 allocs。改成显式 `deliverOptions` 结构体参数即可，零风险。
- **c. 字节拼接（进阶）**：Call 路径上 gate 对 content 完全不解释，只是「拆包装再包装」。可以手工拼 protobuf 字段——从 ClientUplink 里切出 entity_id/content 的**切片**（不拷贝），直接拼出 ClientRequestHub 的字节。content 拷贝从 4~5 次降到 1 次。复杂度较高，需要 golden 测试护航（`frame/golden_test.go` 已有先例），建议在 a/b 收益见顶后再做。

预期：allocs 12 → 3~5，GC 压力减半以上，ns/op 降 30~50%（需实测确认）。

### P1-2 statsCounters 伪共享

`statsCounters`（`internal/hub/hub.go:128`）9 个 `atomic.Uint64` 紧排 ~72 字节（1~2 条 cache line）。每条上行 add `clientFrames` + `forwardedUp`（相邻字段），下行 add `forwardedDown`——多核间 cache line 乒乓。实测 8 并发上行加速比只有 **3.2×**（963→304ns），锁本身是 RLock 读多写少，瓶颈很大程度在这。

**建议**：每个计数器 pad 到 64B（`_ [56]byte`），或按 CPU 分片聚合。改动极小，收益直接体现在并行基准上。

### P1-3 每连接内存：gorilla 64KB + 只增不减的读缓冲

- `ReadBufferSize/WriteBufferSize` 各 32KB（`ws.go:43-44`）：1 万连接 ≈ **640MB 仅接入缓冲**。gorilla `Upgrader` 支持 `WriteBufferPool`（写缓冲池化，连接关闭即归还）；读缓冲可降到 4KB（WS 分帧不需要大缓冲，大消息内部会拼）。
- `handle` 的 `buf`（`ws.go:72`）只增不减：一条 1MB 大帧后该连接永久持有 ≥1MB。建议消费后若 cap 超阈值（如 64KB）且剩余少则缩容。

### P1-4 广播路径的小开销

- 全服广播两遍遍历：先收 connIDs（`logic.go:170-175`）再查 peers（`logic.go:249-258`）。可在一次 RLock 里直接遍历 clients 收集 peers（全服广播不需要名单）。
- `dedupe`（`logic.go:332`）每次组播分配 map：50 目标实测 71 allocs。可池化 map，或与逻辑层约定名单已去重（协议上逻辑层已解析好）。
- `forwardedDown.Add(1)` 每连接一次原子加：本地累计、扇出结束一次 Add，减少广播时的原子竞争。

---

## 4. P2：规模卫生（量大才疼）

| # | 位置 | 问题 | 建议 |
|---|---|---|---|
| P2-1 | `hub.go:346` `noteRecent` | 每次断线在 **h.mu 写锁内全表扫** recentSessions 淘汰过期项。重连风暴（数千断线/s）时 O(N²)，且与 clients/logics 查找共用一把锁 | 后台周期清扫，或按过期时间分桶；查找时懒淘汰已够 |
| P2-2 | `mq.go:33` + `natsmq.go:68` | 每实体 1 个 NATS 订阅 + 1 goroutine + 128 缓冲 channel。1 万玩家 = 1 万订阅/协程（栈 ~40-80MB），NATS 断线重连需要重订 1 万个 subject | 规模化时评估：单 wildcard 订阅 + 本地分派，或 per-gate 聚合 subject。属设计权衡，先压测再动 |
| P2-3 | `ws.go:125` `SendAndClose` | `time.Sleep(10ms)` 在调用方 goroutine；顶号踢人来自 OnLogic（逻辑链路读循环），踢人风暴会拖慢整条链路 | 随 P0-1 写队列一并异步化（flush+close） |
| P2-4 | `client.go:143` `answerHeartbeat` | protobuf 心跳每次走完整 marshal 下行；协议已有更便宜的空帧 pong（`sendPong`） | 引导客户端用空帧保活，protobuf 心跳只用于需要对时的场景 |
| P2-5 | `client.go:25` | 异常时钟每帧 log.Printf，恶意客户端可刷日志 | 采样/限频日志 |

---

## 5. 已经做得对的（不要动）

- `frame.Decode` 零分配（实测 4.6ns/op），半包处理正确。
- 广播「marshal 一次、SendBytes 发 N 次」的接口设计（`hub.Peer` 注释里的 bench 依据扎实）。
- stats 走原子计数不走 h.mu（注释里记录了 16 并发零加速的教训）——只差伪共享这一步。
- 会话表 RLock 读、按值返回 Session（无堆分配）；`sendEnvelopeToNode` 先解锁再写。
- 心跳/保活有空帧快路径；`OneWayDelayMs` 只统计不判定。

## 6. 建议的实施与验证顺序

1. **先补测量**（不改行为）：真实 WS loopback 端到端 bench（fakePeer 不含 socket/frame.Encode，当前数字低估真实成本）；慢客户端场景测试（一条连接不读，观测同节点其他连接下行延迟——P0-1 的复现器）；`-benchmem` + pprof allocs/CPU profile 存档为基线。
2. **P0-3 / P0-2**（改动小、消除悬崖）：RefreshSessions pipeline 化；answerClaim 异步化。
3. **P0-1 写队列 + 批量 flush**（收益最大，需设计评审：慢消费者策略、kick 顺序、背压语义）。
4. **P1-2 计数器 pad → P1-1a/b 池化与闭包 → P1-3 缓冲**：每步跑既有 bench + golden 测试对比。
5. P1-1c 字节拼接与 P2 各项按规模需要排期。

验收口径建议：上行/下行 allocs ≤ 5/op；8 并发上行加速比 ≥ 6×；慢客户端不影响同节点其他连接 P99；1 万会话 RefreshSessions 单轮 < TTL/3 且无续期失败；1 万连接接入内存较现状降 ≥ 50%。
