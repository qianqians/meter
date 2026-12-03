# meter ⇄ abelkhan：核心框架层差距清单（剔除周边业务）

> **口径**：只比**框架层**。abelkhan 的 `bag / chat / friend / guild / leaderboard / mail / quest / shop`
> 以及 `hub/{Inventory,Chat,Friend,Guild,Leaderboard,Mail,Quest,Shop}/`、`admin` 里的商城/邮件页面
> **全部剔除**，一条不计。剩下的比较对象是：传输、接入、会话、路由、实体生命周期、调用语义、
> 跨节点、顶号/重连/迁移、持久化、服务发现、可观测性、客户端 SDK、基础设施。
>
> **快照**：abelkhan `1e681ba`（2026-11-30「consul」）。相对上一版快照 `bc70034` 只改了两处：
> 修掉重复的 `ServiceHealth.OnLoop`、把 consul 注册 ID 从 `HubId` 改成 `HubId_ServiceName`——
> **能力面没有变化**，§1 的判定不受影响。
> **本清单已按当前 meter（`a6d4f4d` + 2026-12-03 定时器/全局实体）复核**：§1 的行判定就是现状；
> §2 的逐项分析、§4 的排序保留为**快照时**的记录（部分"现在没有"的句子已过时，以 §1、§7.3 与 §8 为准）。
> 2026-11-27 第二轮：WSS、断线重连、存储接线、优雅停机、core JSON 配置、客户端 SDK、
> 取消可靠投递——七项落地（行 1/13/15/21/22/23 与 §2.4）。
> 2026-12-03 第三轮：定时器（行 18）、全局实体（行 17）——最后两项"玩法地基"落地。
> 结论都给了文件位置，可逐条复核。**abelkhan 侧只看能力有无，不评价其质量**——它的已知质量问题
> 单列在 §5，免得把"它做错了"误读成"我们不用做"。

---

## 0. 结论

**差的是三个子系统，不是消息条数。**

| 缺口 | 权重 | 一句话 |
|---|---|---|
| ~~实体串行调度（Actor / mailbox）~~ | 已补 | `core/src/actor.ts`：每实体串行队列 + fence/close，四条断言钉住 |
| ~~可靠投递 + ack~~ | **非目标** | （2026-11-27 定）：重连 + 顶号已覆盖在线玩家的语义连续性，离线补偿（邮件/公告）由业务自建；协议里的 `AckReliable` 已删 |
| ~~会话生命周期（顶号 / 断线重连）~~ | 已补 | 顶号（同节点 rebind + **跨节点 handoff 接管**，只有 miss 才重建）、断线重连（宽限期 + resume_token + 全量重同步 + SDK 自动退避）都已闭环；**迁移**仍是"客户端重新登录承载"，状态不搬 |
| ~~持久化~~ | 已接线 | entity 持有 `Document`：登录 load（Redis→PG）→ 退役/停机 save（先库后缓存）→ 周期双间隔写盘。**真驱动链路（PG+Redis）未在本机验证**（两服务都没起，集成用例 skip） |
| ~~全局实体 / 定时器~~ | 已补（12-03） | `server.ensureEntity` + `src/timers.ts`：固定 id 的全局对象、tick/日/周触发；实体级回调进 Actor 队列 |
| 观测 + GM 后台 | 中 | abelkhan 有、meter 没有；~~客户端 SDK~~ 已补（TS/Cocos，`client/` 包） |
| 跨节点通道 | 中 | `logic_logic.proto` 只有一条 `CrossCallNotify`，没有传输、没有所有权表 |

反过来的：**RPC 语义（错误码 / 超时 / 未知方法）、帧头、配置、NATS 旁路、定时器、e2e 与协议结构断言，
meter 比 abelkhan 整齐**，这些不用补，补了是倒退。

体量上：框架面 abelkhan ≈ 10.2k 行（含 C# 客户端 SDK 与监控），meter ≈ 5k 行（不含测试与 codegen）。
剩余三条缺口估算 **+1.2k ~ 1.6k 行**（迁移 0.5k、观测+GM 0.5k、跨节点调用 0.4k，均含测试）。

---

## 1. 总表

| # | 能力 | abelkhan | meter | 判定 |
|---|---|---|---|---|
| 1 | 对外 WSS / 对内 TCP | Kestrel `UseHttps(pfx)`；对内明文 TCP | **只监听 WSS**（`ListenAndServeTLS`，证书必配：生产 = 云厂商 SSL 服务，本地 = `gencert` 自签）；对内明文 TCP；逻辑层**主动连入** | ✅ |
| 2 | 分帧 | 4 字节小端长度前缀，64 KB 硬上限，WebSocket 里又套一层 | 8 字节帧头 `flags｜len:u24｜ts:u32`，两端逐字节一致 + 黄金向量 | ⭐ meter |
| 3 | 心跳 / 空闲清理 | `HeartBeats{}` + gate 10s / hub 8s 超时扫描 | `HeartBeat` 由 gate 答 `HeartBeatResult`、空帧 pong；**但没有空闲扫描**——只有 WS 90s 读超时 | 🟡 |
| 4 | 会话表 | gate `_clients`（userId 线性查）+ `Client._dictEntityNetwork` | `conn ⇄ (user, entity, node)` 双向 O(1) + `Rebind` | ✅（meter 略好） |
| 5 | 服务级路由 | `service_name` → `_services` 字典，请求按服务分发 | `GateForwardClientRequestService.service_name` + gate 的 `client.enter_service`（登录投给入口节点）；service 侧 `svc.{name}` 队列 + `svc:{userId}` 在线表；**目标节点仍是静态配置**（`targets` 手填），没有按负载/健康选节点 | 🟡 |
| 6 | 实体生命周期下行 | create / createRemote / deleteRemote / refresh / kickOff | 同左，`gate/internal/hub/logic.go` 全部实现 | ✅ |
| 7 | 组播 / 广播 | `Group`（clients + entities + players），global 全服扇出 | `Group`（按 conn 去重）+ `global.rpcNotify`，Envelope 只 marshal 一次 | ✅ |
| 8 | **实体串行调度** | `Actor`：每实体一条串行队列，自调度 claim 协议，异常隔离 | `src/actor.ts`：每实体串行队列 + `fence()` + `close()`，`dispatch` 只入队 | ✅ |
| 9 | 调用语义 | `WRpc` + 委托字典；**无超时清理**，`err_msg` 是字符串 | 三函数 + `callback_id` 配对 + `TIMEOUT`/`NOT_FOUND`/`UNKNOWN` + 错误码 | ⭐ meter |
| 10 | **可靠投递 + ack** | hub 赋 `seq` → Redis list → gate 队头比对 + 64 桶串行 ack + 10s 超时重投 | **非目标**（已删 `AckReliable`；离线补偿由业务自建） | ➖ |
| 11 | **跨节点通道** | `hub_hub_{hubId}_mq`（Redis list）+ `HubHubNotifyEntity`；好友/聊天/公会也走它 | NATS `hub_{nodeId}_mq` + `HubSessionReplaced`（顶号）已通；`CrossCallNotify`（跨实体调用）**仍无实现**，也没有实体所有权表 | 🟡 |
| 12 | **顶号** | 复用/新建 → Redis Lua `session:{user}` 占位 → 同 hub 踢 / 跨 hub `HubSessionReplaced` → 旧实体 Save + 摘除（**跨 hub 是退役 + 重建**） | 同节点 `rebind` 复用；**跨节点也走 rebind**：`hub.sessionHandoff`（节点间请求/应答）让**属主节点**接管——实体留在它的内存里，只换连接并重发实体视图，发起方不建实体；属主接不下（无实体/无该 gate 链路/超时）才回退「退役 + 落库重建」 | ⭐ meter |
| 13 | 断线重连 | 客户端 SDK 完整（退避重连 + 重同步）；服务端只换 `Client`，不重发实体 | **完整闭环**：gate 签发/无状态验签 `resume_token`（HMAC）+ 近期会话表/目录路由；逻辑层**宽限期**（默认 30s，可配）保留实体，重连 → rebind + 重发实体 + 组视图全量重同步；`client/` SDK 指数退避自动重连（KickOff 不重连） | ⭐ meter（abelkhan 服务端侧是半成品） |
| 14 | **迁移** | 六阶段：切割(fence)→落地(Save)→重建(Load+replay)→转尾→墓碑静默→gate re-point；失败回滚 | 协议里明确删掉 `TransferPrepare/Commit`（改为"落库→按 key 重新加载"），代码 0 行 | ❌ |
| 15 | 持久化 | `MongoProxy` + `Player.Save()`（但恒成功、从未被调用） | `Document<T>` + PG jsonb + 版本 CAS + Redis 缓存 + 双间隔周期写盘，且**已接生命周期**：`entity.attachDocument`（登录 load：Redis→PG）→ 退役/停机 save（先库后缓存）→ SIGTERM 全量冲刷。**真驱动链路未验证**（本机无 PG/Redis，集成用例 skip） | ✅（待环境验证） |
| 16 | 服务发现 | gate/hub 都注册；hub watch consul 自动连 gate；**下线不处理** | gate 注册 + TTL 心跳 + 状态 note + 优雅注销；逻辑层**手填 host:port**，不发现 | 🟡 |
| 17 | 全局实体 | `GlobalEntity`（可存盘的全局单例） | `server.ensureEntity(id, type)`：固定 id、无连接、可挂 `Document` 存档、可挂定时器；与玩家实体同一套 Actor/存储。**跨节点唯一性仍由部署决定**（不在框架里选主） | ✅（语义等价，非分布式单例） |
| 18 | 定时器 | `TimerService`：tick / 日 / 周 / 月 / 循环日 / 循环周，主循环 16ms Poll；回调跑在 Poll 线程 | `src/timers.ts`：`after` / `every` / `daily` / `weekly`；最小堆精确到期；**带 scope 的回调进实体 Actor 队列**（与客户端请求串行）；IANA 时区；`start(tickMs)` 驱动、`stop()` 全取消 | ⭐ meter（串行 + 时区；abelkhan 回调不落实体队列） |
| 19 | 观测 | Prometheus `/metrics` + OTLP trace + 真 `/health`（主循环存活 + 依赖探针）+ 慢调用日志 | `hub.Stats()` 计数器 + consul note；**无 `/metrics`、无 `/health`、无 trace、无慢调用日志**；`log.*` 配置项一个都没生效 | ❌ |
| 20 | GM / 后台 | admin HTTP：大盘 / 玩家 / 支付 / GM 队列 / 邮件 | 无 | ❌ |
| 21 | 客户端 SDK | C#：帧、重连退避、KickOff 不重连、实体重同步、可靠消息 ack | **TS/Cocos SDK**（`client/` 包）：帧（与 core 逐字节一致，check.sh 断言）、信封、`callEntity`（schema 值推断）、实体视图、serverCall、心跳自动、指数退避重连；Node 适配单独入口（`ws` 不进 Cocos 构建） | ✅（语言栈不同：C# ↔ TS） |
| 22 | 优雅停机 | gate/hub 都只是 `_isRun=false` + 关监听（不排空、不落盘、不注销） | gate：deregister + `Shutdown`；**逻辑层 `server.shutdown()`**：停时钟 → 拒新登录（TARGET_BUSY）→ fence 全部在途 → 全量落盘 → 退役全部实体 → 断链路；`main.ts` 接 SIGTERM/SIGINT | ⭐ meter |
| 23 | 配置 | `args[0]` 读 JSON，无默认值合并/校验/热更 | **两侧同款**：gate 与 core 都是结构体即文档 + `//` 键注释 + dump 往返 + 启动校验；core 另有 `main.ts` 进程入口（`-config` / `-dump-config`） | ⭐ meter |
| 24 | 消息队列旁路 | 无（全靠 Redis list） | NATS `entity_{id}_gate_mq` / `_{id}_logic_mq`，订阅随会话生命周期 | ⭐ meter |

**计数（2026-12-03 第三轮复核后；上一版把 ⭐ 行 12 漏出了计数，这里一并纠正）**：⭐ meter 反超 **8**
（分帧、调用语义、顶号交接、断线重连、定时器、优雅停机、配置、NATS 旁路），✅ 对齐 **8**
（WSS、会话表、实体生命周期、组播/广播、实体串行调度、持久化（待环境验证）、客户端 SDK、全局实体），
🟡 半成品 **4**（服务级路由、心跳空闲清理、跨节点通道、服务发现），❌ 缺失 **3**（迁移、观测、
GM / 后台）。➖ 非目标 **1**（可靠投递，`AckReliable` 已从 `gate.proto` 删除——理由见 §2.4）。
剩余的账按"能不能开始玩法开发"重排在 §8。

---

## 2. 五个重点缺口

### 2.1 实体串行调度（最关键的缺失）

abelkhan：`hub/Actor.cs` —— 每实体一条 `ConcurrentQueue<IJob>`，`Post` 入队后 CAS claim 起
`PumpAsync`，跑空→释放 claim→复查队列→抢不到就退出。注释里写清了 claim 协议要保证的两件事：
"同一时刻至多一个 drain"、"队列非空必有人 drain"。所有客户端上行在
`hub/GateMsgHandle.OnClientRequestHub` 里都是 `entity.PostTask(...)` 进队列。

meter：`core/src/server.ts` 的 `dispatch()` 在 `transport.onData` 回调里直接
`await e.dispatch(...)`。两个请求先后到达时，第一个 handler 里的 `await` 会让第二个请求**插进来执行**。
后果不是"性能问题"，而是：

- `Entity` 的状态读改写不再串行 → 「只有一个写者」这条核心不变量在代码里不成立；
- 组视图同步（`group.join/leave`）与业务 mutator 交错 → 客户端可能先收到 `deleteRemote` 再收到 `createRemote`；
- 迁移/顶号需要的 **fence**（"切割前入队的 job 都跑完了"）没有可依附的队列，做不了。

**这是唯一一项"不补则后面三件事都做不对"的缺口。** 估算 ~150 行 + 测试（含 FIFO、异常不中断、
重入、并发恰好一次四条断言，abelkhan 的 `ActorSmoke` 就是这四条）。

> **已落地**（`core/src/actor.ts` + `Entity` 接入）：四条断言 + `fence` / `close` 语义都有测试；
> 契约写在 [`../core/SPEC.md`](../core/SPEC.md)「执行模型」。
>
> 顶号的收尾见 `core/SPEC.md`「会话与顶号」：同节点复用旧实体（内存状态不丢），跨节点走
> "会话目录占位 + 通知旧节点退役"。**状态不跟着搬**——存储模块仍是最大的那块缺口。

### 2.2 顶号：meter 现在只做了"挤"，没做"收"

abelkhan 的三段（`hub/Session/SessionCoordinator.cs`）：

1. **复用优先**：`Service.PeekLoginUserId` 能在建实体前看出 userId，就在本 hub 复用活实体
   （`RebindAsync`：换 `clients[userId]` + 重发 `CreatePlayerEntity`），不重建对象；
2. **占位**：`SessionRegistry.ClaimAsync` 单条 Lua 做「读旧值 + seq+1 + 写新值」，跨 hub 并发登录
   只有一个赢家拿到旧记录（`session:{userId}`，TTL 90s，在线续期，续/释都带 seq 比对）；
3. **踢旧**：同 hub → `HubKickOffClient{旧 connId}` + 旧实体 `Save()` 后摘除；
   跨 hub → `hub_hub_{prevHub}_mq` 发 `HubSessionReplaced{entityId, seq}`，旧 hub 只在 seq 更大时
   踢自己的连接 → 游戏钩子 `OnSessionReplacedAsync` → Save → 摘除。

meter 现在（`gate/internal/hub/logic.go` 的 `hub.createPlayerEntity` + `session.Table.Bind`）：

- gate 层**已经**会在新连接绑走同一 entity 时把旧会话挤出来并踢掉（`KickOff{code=4}`）——入口是对的；
- **但**：`Bind` 直接 `delete(t.byConn, old.ConnID)`，旧连接的 WS 关闭时 `RemoveClient` →
  `Unbind` 返回 `nil` → `ClientDisconnect{conn_id, "", ""}`，**user_id / entity_id 是空的**。
  旧逻辑节点收到这条消息无法定位实体 → 旧实体留在 `entities` 表里继续当写者（幽灵实体）。
  这条在 `hub.go` 的 `RemoveClient` 里可以直接看到。
- 同一节点上同 `entityId` 再登录时 `server.ts` 直接 `entities.set(...)` 覆盖：旧实体的在途
  `rpcRequest` 不会被 reject、`onDestroy` 不会跑、组里不会退——泄漏。
- 无 `user_id → entity` 索引、无 `OnSessionReplaced` 钩子、无会话归属记录（跨节点看不到对方）。

### 2.3 迁移：abelkhan 的六阶段在解什么

`docs/session-migration.md` + `SessionCoordinator.MigrateAsync`：

```
A 切割    _migrating=1（新请求只缓冲）→ 投 fence job（跑完=切割前入队都执行完）
B 落地    Save() → HubMigrateRequest{userId, entityId, seq, fromHub, buffer[]}
C 重建    LoadOfflinePlayerAsync → 重挂协议 + 子系统上线 → replay buffer → AttachClientOnly
          → CAS 抢 session(seq+1) → 回 HubMigrateResult{ok}
D 转尾    剩余 buffer 用 HubMigrateForward 追发 → 立墓碑 → RetirePlayerAsync
E 接管    等旧 hub「墓碑静默」→ CreateRemotePlayer → gate RegisterNetwork(entityId, 新 hub)
F 收尾    墓碑到期删除；新 hub 触发 OnEntityMigratedInAsync
```

它整套复杂度的来源只有一条：**玩家是"原地搬走"，客户端连接不动**，所以必须解决
"新旧两个节点同时收到同一条连接的上行"的保序问题（fence、buffer、尾批、墓碑静默、re-point 最后做）。
失败还有回滚（停缓冲 + buffer 本地 replay）。

meter 的协议已经明确不做这件事：`logic_logic.proto` 头部写着"迁移改成**原节点落库 → 新节点按 key
重新加载**，不需要在两台 hub 之间搬状态字节"，`TransferPrepare/Commit` 已删。这条路线的必然结论是
**迁移必须由客户端重新登录来承载**（见 §3），而不是服务端原地搬。所以 meter 缺的不是六阶段，
而是"重新登录 = 迁移"这条路径上的三个小件。

### 2.4 可靠投递 + ack —— 已改为非目标（2026-11-27）

**决策**：不做。理由：重连（宽限期内无感续玩）+ 顶号已覆盖**在线玩家**的语义连续性；
"人不在也要送到"的离线补偿（邮件、公告、跨服确认）是**业务能力**，不是框架传输能力，
由业务在存储之上自建。`AckReliable` 已从 `gate.proto` 删除（连同 `ClientUplink.ack` 分支
与 gate/core 两侧的透传/忽略代码），避免死字段让人误以为框架承诺了送达保证。

abelkhan 那套链路（seq → Redis list → gate 队头比对 + 64 桶串行 ack + 10s 超时重投）
仍可作未来参考，记录如下：

- hub 投递时赋唯一 seq（随机起点 + 自增，保证 < 2^53，TS 客户端用 double 不丢精度；
  重投沿用 Redis 里同一份消息所以 seq 不变）；
- gate 侧 `Front` 窥视队头 → 解析出 seq 与 ack 比对 → 通过才 `DeleteListElem`；
- 同一 userId 的 ack 用 64 个 `SemaphoreSlim` 桶串行，避免两条重复 ack 各自读到同一队头、各出队一次；
- `ReliabilityAckTimeoutMs=10s` 没等到 ack 就把 userId 重新入队重投。

### 2.5 持久化

abelkhan：`core/MongoProxy.cs`（update/save/remove/ping/index/guid）+ `Player.Save()`。
能力形状是对的（实体 `FullInfo()` / `ClientInfo()` 双视图），但实现是坏的：`Update/Save/Remove`
恒返回 true，`Save()` 是 `async void` 且**从未被任何代码调用**，无脏标记/批量/重试/版本。

meter：定稿 PostgreSQL + "存储访问下沉为 hub 内的一个模块，不是跨进程协议"。**模块已实现**
（`core/src/storage/`）：`Document<T>`（整个 `T` 走 JSON）、PG `jsonb` 一张通用文档表、版本 CAS
（`STORAGE_CONFLICT` = 12）、Redis 缓存（`SET ... PX`，TTL 淘汰）、事件路径双写、周期写盘的两个间隔
（缓存比库写得勤）。形状取自 go-zero 的 `sqlc` + `cache`，但缓存是**文档粒度**（一个键），
所以没有它那套"索引键 5s 安全间隙"。**还差的是接线**：登录加载 / 周期存盘 / 下线落库 / 迁移前存盘
——见 [`../core/SPEC.md`](../core/SPEC.md)「存储」的"还没接"。

---

## 3. 已定路线：迁移/顶号 = 客户端请求新的 `GateForwardClientRequestService`

这条路线**替掉 abelkhan 的两块**：跨 hub 命令通道（`hub_hub.proto` 五条消息）与六阶段保序机制
（fence / buffer / 尾批 / 墓碑静默）。因为 "新连接 + 重新登录" 天然是一个切割点：
旧连接上的上行到此为止，新连接上的所有上行都排在登录之后——**不需要缓冲，也不需要墓碑**。

### 3.1 时序（顶号）

```
客户端（新设备 / 断线后重连）→ WS 建连
  ① 客户端发 Login（= 一次 GateForwardClientRequestService 请求，method "auth"）
  ② gate 查「user_id → 节点」目录：有记录 → 直接投给该节点；没有 → 任选（首次登录）
  ③ 该节点执行顶号（同一处代码同时是"首次登录"与"顶号"）：
       a. 本地有活实体 → 复用（换 connId，重发 hub.createPlayerEntity）；
          没有但目录指向别的节点 → 走 ④
       b. 目录里的旧 conn/entity → 先让旧实体退场：onPlayerDestroy（存档）→ destroy()
          （reject 在途 rpcRequest、退出所有组、清 handler）
       c. 建/复用实体后下发 hub.createPlayerEntity
  ④ gate Bind 新会话：同 entity 的旧会话被挤出 → 踢旧连接（已有）
     并**用挤出来的会话**给旧节点补一条 ClientDisconnect{user_id, entity_id, KICKED}
  ⑤ 客户端收到 LoginResult{user_id, entity_id, resume_token}（**当前完全没实现**，见 §3.3）
```

### 3.2 时序（迁移）

```
客户端要换场景/换线 → 主动断开（或框架下发"请重连到 server_id=X"）
  ① 客户端按 server_id 重连到目标 gate，发 Login（同一个 GateForwardClientRequestService）
  ② gate 按目录把请求投给"拥有该玩家的节点"；该节点判断目标不是自己：
       落库（Save）→ 返回"已交出" → 目录 CAS 改指向目标节点
     （或：由目标节点直接收登录，先向旧节点发一条 retire 通知——二者都需要目录里的旧节点）
  ③ 目标节点从存储重建实体（无挂状态迁移），下发 hub.createPlayerEntity
  ④ gate Bind → 旧会话挤出 → 旧连接踢掉 + 旧节点收到 ClientDisconnect（按 ④ 的修法）
  ⑤ 客户端本地同 entityId → 走 Refresh/重同步，无感知
```

### 3.3 因此必须补的最小件

| # | 件 | 位置 | 说明 |
|---|---|---|---|
| 1 | **登录回包** ~~`gate/internal/hub/client.go` + `core/src/server.ts`~~ **已完成** | `gate/internal/hub` | `NotifyConnID`（连上就发）、`LoginResult`（由 gate 在 `hub.createPlayerEntity` 时回）、`HeartBeatResult`、空帧 pong。`ReconnectResult` 仍不做（留给重连）；`resume_token` 目前留空 |
| 2 | **会话目录** | 新模块（gate 或逻辑层，Redis） | `user:{id} → {node, entity, conn, seq}`，TTL + 续期 + 带 seq 的 CAS。**这是这条路线唯一的"新增基础设施"**：请求落在哪个节点，必须有人回答"现在归谁" |
| 3 | **挤出的会话要喂回去** | `gate/internal/session/table.go` `Bind` 已有返回值 | `hub.go` 的 `kick` 路径拿它发 `ClientDisconnect{user_id, entity_id, KICKED}`；现在 `RemoveClient` 走 `Unbind`（已被删，返回 nil）导致消息是空的 |
| 4 | **逻辑层 userId 索引 + 退役钩子** | `core/src/server.ts` | `userId → entity`、`onPlayerRetire(player, reason)`（save/destroy/detach）、同 entityId 重复登录时先退役旧的 |
| 5 | **gate 侧 `Rebind` 调用点** | `session.Table.Rebind` 已有，无人调 | 迁移完成后把 conn 重绑到新节点 |
| 6 | **存储模块** | `core/src/` | `save/load/delete`，否则"落库→重新加载"这句是空的 |

### 3.4 这条路线**拿不到**什么（要写进非目标）

- **无人客户端的迁移**：NPC、世界 boss、排水（drain）时的批量搬场——没有"客户端请求"可用。
  要么明确不做（推荐：排水用 `GateDrain` + 逻辑层拒新会话），要么另开内部触发。
- **迁移期间的上行不丢**：新连接之前的旧连接上行在断开时丢弃（Reliable 通道还没有）。
  要"不丢"就必须先补 §2.4，这是独立的一项。
- **多 gate 部署**：目录必须放在共享存储（Redis）；只放 gate 内存 = 只在单 gate 成立。
- **秒级以内的无缝换线**：客户端必然经历一次"断线 + 重连 + 登录"，表现层是一段 loading。
  这是用协议简单性换来的，接受它。

---

## 4. 建议顺序（按"补完之后什么能跑"排）

**P0 — 让框架的两条不变量成立（约 1k 行）**

1. ~~`Actor`：每实体串行队列 + fence 原语（§2.1）~~ **已完成**——它的 fence 是后面顶号/迁移的依赖。
2. ~~登录回包：`NotifyConnID` / `LoginResult` / `HeartBeatResult`~~ **已完成**（`ReconnectResult` 随重连一起做）。
3. ~~顶号收尾：挤出的会话喂 `ClientDisconnect`、逻辑层 `userId → entity` 索引与退役钩子~~ **已完成**
   （含跨 gate：会话目录 + 节点总线）。

**P1 — 持久化与会话归属（2026-11-27 全部落地）**
4. ~~`Storage` 接口 + PG 实现 + 存盘生命周期~~ ✅ `entity.attachDocument`：登录 load（Redis→PG）→
   退役/停机 save（先库后缓存）→ `startAutoFlush` 双间隔周期写盘（真驱动链路待 PG/Redis 环境验证）。
5. ~~会话目录 + 按目录路由登录~~ ✅（上轮已做；本轮补了目录 `Get`（重连路由）并把断开从
   「立即 Release」改成「留到 TTL 过期」——宽限期内重连/顶号都靠它）。
6. ~~重连~~ ✅ gate 签发/验签 `resume_token` + 宽限期（默认 30s）+ rebind 重发实体 + 全量重同步 +
   `client/` SDK 指数退避自动重连（e2e ⑧ 全链路验收）。

**P2 — 跨节点（已缩小）**
7. ~~可靠投递 + ack~~ ——已改为非目标（§2.4）。
8. 跨节点通道：NATS 已经把 subject 铺好了（`entity_{id}_logic_mq`），缺的是逻辑层的
   `CrossCallNotify` 收发与实体所有权表的查询路径。

**P3 — 运维面（约 0.6k 行）**
9. `/health`（主循环存活 + 依赖探针）、`/metrics`（prometheus）、逻辑层定时器、优雅排空。
10. GM/后台最小面（在线数、踢人、封号、补发），不要照抄 abelkhan 的电商面板。

**P4 — 客户端（约 0.8k 行）**
11. Cocos/TS 侧运行时：帧、信封、`RpcMap`、重连、实体重同步、ack。abelkhan 的 `client/` 是
    现成的语义参考（**不是代码参考**：它内部还套了一层 4 字节前缀）。

---

## 5. 附：abelkhan 有而**不该照搬**的地方

比能力时别看这些，它们只是"有这条路径"，不是"这条路径能用"：

| 问题 | 证据 |
|---|---|
| **hub 不是可执行进程**（库，无 `Main`、`OutputType` 不是 Exe）→ 只能被测试 harness 在进程内跑 | `abelkhan/hub/hub.csproj`、全仓 `grep static void Main` 只有 admin/gate/tests |
| `MongoProxy.Update/Save/Remove` 恒返回 true；`Player.Save()` 是 `async void` 且**从未被调用** | `core/MongoProxy.cs`、`hub/Player.cs` |
| 服务端重连只替换 `Client`，**不重发 `CreatePlayerEntity`** → 客户端重同步没有服务端驱动 | `hub/MainClass.cs` `OnReconnect` |
| consul **只加不减**：实例消失后 `_gates` 残留、无重连 | `hub/ConsulServiceWatcher.cs` |
| 单帧 64 KB 硬上限（背包/邮件列表迟早撞上）；WebSocket 里又套一层长度前缀 | `core/OnReceive.cs`、`core/WebSocketNetwork.cs` |
| 请求无超时清理（`_requestCallbacks` 只增不减），节点间丢包 → 调用方永久挂起 | `hub/BaseEntity.cs` |
| 热路径 O(N)：gate 按 userId 线性遍历、hub `TryGetClient` 全表遍历 | `gate/MainClass.cs`、`hub/BaseEntity.cs` |
| `Client.UserId/GateName/ConnId` 的 getter 有副作用（刷新 `LastEventTime`）→ 任何日志读取都会阻止超时清理 | `hub/Client.cs` |
| 重启/停机不排空、不落盘、不注销 consul | `gate/MainClass.cs` `Stop()`、`hub/MainClass.cs` `Stop()` |
| 协议里 `db_proxy` 服务被 watch 但**没有这个工程** | `hub/ConsulServiceWatcher.cs` |

---

## 6. 顺带发现的两处规格漂移（已在本次一并修正）

- `schema/README.md` §1.3 把「实体生命周期控制面（create/delete/refresh remote entity）」列为缺口，
  但 `gate_logic.proto` 与 `gate/internal/hub/logic.go` 已经实现——这条要改成"已补"。
- 同一节的「`TakeOverUser`（同账号抢连接）」按 §3 的路线**不做成独立消息**，
  由客户端重新请求 `GateForwardClientRequestService` 承载；需要补的是目录、退役钩子与登录回包，
  不是一条 `TakeOverUser`。

---

## 7. 复查（2026-11-27）：还差哪些逻辑

按"补完能让什么成立"排序。每条写清三件事：现在有什么、缺的是哪段逻辑、abelkhan 有没有（有没有都不
等于该照抄，§5 仍然有效）。

### 7.1 存储接线 —— ✅ 已接（2026-11-27）

- **有**：`core/src/storage/`（`Document<T>` / PG jsonb / 版本 CAS / Redis 缓存 / 双间隔周期写盘 / `failFast`）。
- **接线**：`Entity.attachDocument(store, doc)` / `touchDocument()` / `persistDocument()`；
  登录 `load`（Redis→PG，无则新建）在业务 `onPlayerCreate` 里挂上；`destroyEntity`（掉线超窗 /
  被顶 / logout / 停机）自动 `save`（先库后缓存）；`main.ts` 起 `startAutoFlush` 并把 SIGTERM/SIGINT
  接到 `server.shutdown()`（拒新登录 → fence → 全量落盘 → 退役 → 断链路 → 关存储）。
- **还差**：真驱动链路的验收（本机无 PG/Redis，集成用例 skip）；跨节点顶号的新节点 `load`
  同一份状态（正常路径已由 handoff 接管、内存态不丢；只有 miss 兜底才落库重建）。
- **abelkhan**：`Player.Save()` 存在但从未被调用，`MongoProxy` 恒返回 true——它也没做完。
- **验收**：断线重连、跨节点顶号后，HP / 背包与掉线前一致。

### 7.2 断线重连 —— ✅ 已补（2026-11-27）

- **gate**：登录成功签发 `resume_token`（`base64(payload).HMAC`，payload = user/entity/exp，密钥
  `client.resume_secret`、有效期 `client.resume_ttl_s` ≥ 2× 宽限）；Reconnect 上行先**无状态验签**，
  再按「近期会话表（本 gate）→ 会话目录 `Get`（跨 gate）」路由到旧节点；失败本地回 status≠0。
- **core**：`graceMs`（默认 30s）——掉线挂宽限期计时器，超窗才退役（退役 = 存档 + 钩子）；
  重连 → 重占目录 → `rebind` → 重发 `CreatePlayerEntity` + 所在组全部 `createRemoteTo`（全量重同步）；
  超窗 → `hub.kickOffClient{NOT_AUTHED}`，客户端退回完整登录。
- **SDK**：`client/` 包指数退避自动重连（KickOff 与用户 close 不重连）；视图清空发生在发
  Reconnect **之前**（服务端先重发实体后回结果——两处顺序都钉在测试里）。
- **目录改动**：断开不再立即 `Release`（留到 TTL 过期）——宽限期内的跨 gate 重连路由与顶号
  归属判定都靠它；续期只续会话表里的在线连接，记录不会永生。
- **验收**：e2e ⑧——断网（`simulateDrop`）后重连，同一个 `entity_id`、复用实体、调用闭环不丢。

### 7.3 定时器 —— ✅ 已补（2026-12-03）

- **有**：`src/timers.ts` —— `after` / `every` / `daily` / `weekly`；最小堆按到期时间精确调度
  （`poll()` 只决定精度）；**带 `scope` 的回调走 `entity.post()` 进 Actor 队列**，与客户端请求串行；
  日历按 IANA 时区（`Intl` 反推 epoch，跨 DST 不漂移）；`start(tickMs)` / `stop()`；
  配置 `timers.{enabled,tickMs,timeZone}`；实体销毁时 `cancelScope` 自动撤销。
- **没做**：指定某年某月某日的一次性月历；"错过一整天的每日只补一次"是框架语义，业务若要求
  "每天都必须跑一遍"得自己按日期判断。
- **abelkhan**：`TimerService`（tick / 日 / 周 / 月 / 循环日 / 循环周，16ms Poll）；回调跑在 Poll
  线程上，UTC 硬编码——能力对齐，语义上 meter 更安全。
- **验收**：17 条 `timers.test.ts` + 3 条 `server.test.ts`（与慢请求串行、销毁取消、停机停钟）。

### 7.4 可靠投递 + ack —— 非目标（见 §2.4）

2026-11-27 定为非目标：在线玩家的连续性由重连 + 顶号覆盖，离线补偿由业务自建；
`AckReliable` 已从协议删除。以后若要做，abelkhan 那套语义（seq → 队头比对 → 串行 ack →
超时重投）在 §2.4 留了记录。

### 7.5 迁移（换场景 / 换线）

- **有**：`fence()`、会话目录、节点总线、存储模块（未接线）。
- **缺**：触发（admin / 排水 / 场景切换）、状态交接（落库 → 重载）、gate re-point、失败回滚与墓碑期。
- **现状**：跨节点顶号是它的退化版——要求客户端重新登录，且不搬状态。
- **依赖**：7.1（状态）+ 7.2（"重新登录 = 迁移"这条路线）。

### 7.6 观测与日志落地

- **缺**：`/health`（主循环存活 + PG/Redis 依赖探针）、`/metrics`（gate 的 `Stats()` 已经现成）、
  慢调用日志、trace id 透传。另外 gate 的 `log.dir` / `file_name` / `level` / `max_size_mb` **四个配置项
  一个都没生效**（现在还是 stdlib `log` 直出 stderr）——这是"配置写了但没接"的漂移。
- **abelkhan**：Prometheus + OTLP + `ServiceHealth`（主循环存活 + 依赖探针）+ 慢调用日志。

### 7.7 优雅停机与排空 —— ✅ 已补（2026-11-27）

- **有**：gate 注销 consul + `httpSrv.Shutdown`；逻辑层 `server.shutdown()`（拒新登录
  TARGET_BUSY=11 → 取消宽限期计时器 → fence 全部在途 → 全量落盘 → 退役全部实体 → 退总线）；
  `core/src/main.ts` 把 SIGTERM/SIGINT 接上（停机顺序：shutdown → 断 gate 链路 → 关存储连接）。
- **还差**：`GateDrain`（gate 摘节点）还没由逻辑层在停机时主动发；多 gate 下会话 re-point。

### 7.8 拓扑与运维（可以晚，但少一块都不完整）

- **逻辑层服务发现**：现在每台 gate 都要手工 `connectGate`；新增/下线 gate 要改逻辑层配置。abelkhan
  是 watch consul 自动连（但它只加不减）。
- **全局实体**：✅ `server.ensureEntity(id, type)`（固定 id、无连接、可挂 `Document`）；**跨节点选主**
  仍未做——同一 id 在哪台节点创建是部署决定。
- **GM / 后台最小面**：在线数、踢人、封禁、补发、查档。
- **客户端 SDK**：✅ 已补（`client/` 包，TS/Cocos + Node 双端），见 §1 行 21。abelkhan 的 C# 版
  只是语义参照。

### 7.9 接入层加固（与 abelkhan 差距不大）

- **WSS 监听**：✅ 已补（`ListenAndServeTLS`，证书必配；见 §1 行 1）。
- **心跳驱动的空闲清理**：现在只有 90s 读超时，半死连接占资源 90s；abelkhan 是 10s / 8s 扫描。
- **限流 / 背压 / 写缓冲上限**：abelkhan 也没有。
- **压缩**：`flags` 的 zstd 位两端都没接（abelkhan 也没接）。

### 一句话

骨架（路由 · 调度 · 顶号 · 会话目录 · 节点总线 · 存储模块 · 定时器）已经对齐，部分反超；
剩下的是**三条硬缺失**（迁移、观测、GM）与**四项半成品**（跨节点调用、服务发现、心跳空闲清理、
服务级路由）——可靠投递已定非目标，不再等它。判断与顺序见 §8。

---

## 8. 复查（2026-12-03）：从"补齐框架"转到"能开始逻辑开发"

### 8.1 11-27 ~ 12-03 这几次提交落了什么

| 提交 | 内容 | 对差距表的影响 |
|---|---|---|
| `51a3efa`（11-27） | 顶号收尾、会话目录、宽限期重连、跨 gate 寻址、存储接线 | 行 12 / 13 / 15 转 ✅/⭐ |
| `33b05a3`（11-27） | 存储缓冲层：`Document` / PG jsonb / Redis / 双间隔周期写盘 + 写盘测试 | 行 15 的"模块"部分 |
| `4fb3732`（11-27） | 差距清单第二轮复核 | 文档 |
| `8cd59e5`（11-28） | `client/` 客户端 SDK（TS/Cocos + Node）、e2e ⑧ 断线重连 | 行 21 转 ✅ |
| `a6d4f4d`（11-30） | **跨节点顶号交接**（`HubSessionHandoff`，属主节点原地 rebind，不搬状态）；**多 service 基础件**（`EnterService` / `Service` / `WorkQueue` / `ServiceState`）；gate 的 `client.enter_service` 路由与"一条连接多实体"；core 配置/停机测试 | 行 12 从 ✅ 抬到 ⭐；多 service 是 abelkhan 有、meter 现在**对齐**（未单列成行） |
| 2026-12-03（本轮） | `src/timers.ts` + `Entity.post` + `server.ensureEntity` + 配置/接线/测试 | 行 17 / 18 转 ✅/⭐ |
| 2026-12-03（第二轮） | **多 service 端到端样板**：`demo_enter.ts`（`DemoEnterService` + `SceneService`）、`main.ts` 的 `demo.mode=single|enter`、内存队列投递泵、e2e ⑨（真 gate + `client.enter_service`） | 多 service 从"地基可用"转"有样板可抄" |

**多 service 的真实状态**：✅ 端到端已通——gate 的 `client.enter_service` 把登录只投给入口节点 →
`DemoEnterService.login/enterService` 认证 + 扇出 → `svc.scene` 队列 → `SceneService.createPlayer` →
gate 回 `LoginResult`；e2e ⑨ 验收了实体、`svc:{userId}` 在线表与调用闭环。另外提供了一条
**可运行样例**（`npm run sample:enter`：真 gate + 逻辑进程 + 客户端 SDK，打印"连接 → 扇出 →
createPlayer → 客户端建 Player"）。单进程/多进程是同一份代码（多进程拆 nodeId + JetStream/Redis）。
**还没接**的是跨节点顶号/重连的扇出（service 侧 `createPlayer` 没有再 claim 会话目录），见 §8.4 第 2 项。

### 8.2 现在的账（24 项，口径不变）

| 判定 | 数量 | 项 |
|---|---|---|
| ⭐ meter 反超 | 8 | 分帧、调用语义、顶号交接、断线重连、定时器、优雅停机、配置、NATS 旁路 |
| ✅ 对齐 | 8 | WSS、会话表、实体生命周期、组播/广播、实体串行调度、持久化（待环境验证）、客户端 SDK、全局实体 |
| 🟡 半成品 | 4 | 服务级路由、心跳空闲清理、跨节点实体调用、逻辑层服务发现 |
| ❌ 缺失 | 3 | 迁移、观测、GM / 后台 |
| ➖ 非目标 | 1 | 可靠投递 + ack |

### 8.3 对"开始逻辑开发"的准入判断

**结论：可以开始。** 玩法的地基已经齐：实体/组/global、Actor 串行、RPC 三函数、存储（接进登录/退役/
停机）、重连与顶号、定时器、客户端 SDK、配置与优雅停机。

- 三项缺失里，**观测与 GM 不阻塞写玩法**（本地开发不需要 dashboard）；**迁移**只在"换线/换场景"
  时才需要，单场景原型可以先不做。
- 四项半成品里，**跨节点实体调用**是组队 / 交易 / 协战这类跨域玩法的前置；**服务发现**是扩容前置；
  心跳空闲清理与服务级路由是接入层打磨。
- 真正该先补的不是"更多框架"，而是**一条业务样板**——已落地：`demo_enter.ts` + `main.ts` 的
  `demo.mode=enter` + e2e ⑨ 把"登录扇出 → scene 建实体 → 调用闭环"串起来了。下一个样板不是在框架里，
  而是在 scene service 里放第一个业务域（背包 / 任务）。

### 8.4 下一轮建议顺序（按"补完能开什么"排）

1. ~~**EnterService / Service 端到端接线**（0.3k）~~ ✅ 2026-12-03：`demo_enter.ts` + `main.ts`
   `demo.mode=enter` + e2e ⑨（真 gate 的 `client.enter_service`）。剩余"跨节点顶号/重连的扇出"
   并入第 2 / 5 项。
2. **`CrossCallNotify` 收发 + 实体所有权表**（0.4k）：补完：组队、交易、跨场景协战能写。
3. **`/health` + `/metrics` + 慢调用日志**（0.3k）：`hub.Stats()` 已现成，补完：能上测试服观察。
4. **GM 最小面**（0.2k）：在线数、踢人、封号、补发。补完：运营能自己处理线上问题。
5. **迁移触发**（0.5k）：客户端重登这条路已通，缺"落库 → 目标节点重载 → gate re-point"的框架触发。
6. **心跳空闲清理 + 逻辑层 consul watch**（0.2k）：接入层与扩容的收尾。

可靠投递仍然排最后（非目标）；要恢复，§2.4 的语义记录还在。
