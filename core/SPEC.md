---
id: meter-core
type: module-design
status: draft
title: core —— 逻辑层运行时
parent: meter-architecture
depends-on: [meter-protocol]
tags: [typescript, logic-layer]
---

# core —— 逻辑层运行时

## 职责

世界状态的持有者与唯一写者的所在层。当前只到**运行时骨架**：帧头、RPC 三函数、每实体串行队列
（Actor）、实体 / 组 / global 逻辑服、**多 gate 链路与跨 gate 寻址**、会话目录占位与**跨节点顶号**、
**断线宽限期与重连**、**存储接线（entity 持有 Document）**、**优雅停机**、**JSON 配置与进程入口**、
主动连入 gate 的链路、NATS 旁路封装。AOI、战斗判定、任务这些还没写。

## 边界

- **可以依赖**：`schema` 生成的 TS 消息、一个 `Transport` 接口、`node:*`。
- **可选注入**：一个 `NodeBus`（节点→节点的通知，目前只有顶号）。和 `Transport` 一样是为了能离线单测
  ——本模块**不直接连 Redis / NATS**：会话目录在 gate 侧，节点只通过 `hub.claimUser` 问它。
- **唯一的例外是 `src/storage/` 子模块**：它 import `pg` 与 `redis`（两个驱动），但对外只暴露
  `SqlExecutor` / `CacheClient` 两个极小接口——其余代码（`server.ts` / `entity.ts`）**不 import 驱动**，
  单测全走假实现。
- **禁止依赖**：引擎（`import 'cc'`）、socket 细节、渲染态。字节只能经 `Transport` 进出，所以同一份逻辑
  能在 Node 里被单测、被 e2e、被压测驱动。
- **不许变成第二套规则**：以后才有的 Cython `kernel` 只做被 profile 证明的热点；规则出现在那里，
  `core` 就不再是唯一写者。
- ⚠️ `import 'cc'` 这条**目前没有 CI 强制**（仓库里没有 ESLint 配置），见
  [架构](../docs/server-engine-stack.md) §2.1 的现状注。

## 不变量（都在测试里钉着）

- **三函数 API**：`callEntity(method, reqBytes, RspSchema)` / `callGroup(method, reqBytes)` /
  `register(method, ReqSchema, RspSchema, handler)`。调用点**不写泛型参数**——响应类型由 schema **值**推断。
  原因写在 [`README.md`](README.md)：泛型在运行时被擦除，而回包只是一段字节，没有一个运行时能拿到的
  schema 值就解不出来。
- **同一个 handler 同时服务单播与组播**；每实体一张分派表，无连接的实体（怪）只收不主动发。
- **失败一律有确定行为**：未知方法丢弃 + 计数（要回包的调用收 `NOT_FOUND`）；handler 抛错回 `UNKNOWN`
  并带回文案；超时抛 `TIMEOUT` 并清掉在途记录；迟到响应静默丢弃。
- **帧头行为归** [协议契约](../docs/protocol-map.md) 所有；本模块只是它的 TS 实现（`src/frame.ts`）。

## 执行模型：唯一写者怎么落地

上面那条「唯一写者」不是文档纪律，是 `src/actor.ts` 的队列语义：

- **每实体串行**：客户端调用先进入本实体的队列，同一实体严格串行（FIFO、异常隔离、并发恰好一次），
  不同实体互不等待；`dispatch` 只入队、不当场执行。**不需要 abelkhan 的 CAS claim + 释放后复查**：
  那是 C# 多线程的要求；JS 单线程下「队列空 → 释放 draining」之间没有 await，post 插不进来。
- **客户端回包不入队**：`onClientResponse` 直接 resolve 在途 Promise。入队会与「drain 逐个 await
  handler」互锁——handler 在等回包，回包却排在队尾（abelkhan 有这个潜在死锁）。
- **`fence()` 是切割点**：排在调用这一刻已入队的调用之后，全部完成后 resolve；只能在队列外调用
  （在 job 内 fence 自己会自锁）。顶号 / 迁移的「切割前的工作已完成」靠它定义，时序见
  [差距清单](../docs/abelkhan-core-gap.md) §3。
- **`destroy()` 关队列**：丢弃排队中的调用（`fence`/等待方收到 `ActorClosedError`），之后到达的调用
  计入 `stats.closed`；正在执行的那一条不打断（JS 没有取消）。
- 队列**无上限**，只暴露 `pending`。上限必须连带拒绝/重试契约，属于背压，不在本模块当前范围。

## 会话与顶号

一个账号只能有一个写者。四条规则都在 `src/server.ts` 的 `gate.clientLogin` 里，顺序不能变：

1. **先占位**：`onLogin` 拿到 `userId/entityId` 后，先向**这条连接所在的那台 gate** 发
   `hub.claimUser`，等 `gate.ownerInfo`（占位前的旧主人 + 本次的 `seq`）。占位失败就拒绝登录——
   目录是“不能有两个写者”的前提，宁登不上也不猜。
2. **旧主人在别的节点 → 先交接**（2026-11-27）：发 `hub.sessionHandoff{user, entity, gate, conn,
   seq, entityType, content}` 给属主（节点间请求/应答，走 `hub_{nodeId}_mq`，超时 `nodeRequestMs`
   默认 2s）。属主在内存里有这个实体就**自己接管**：踢旧连接（`DUPLICATE_LOGIN`）→ `cancelGrace`
   → `Entity.rebind(新conn, 新gate)` → 重发 `createPlayerEntity`（gate 据此把会话改指属主）
   → 回 `{ok, seq}`。**发起方什么都不建**（不建实体、不发实体下行），只把 `sessionSeq` 对齐到
   属主回的 seq——否则迟到通知会再踢一次。
3. **交接接不下 → 才退役重建**：属主回 miss（`no_entity` / `entity_mismatch` / `no_gate` /
   `claim_failed` / 超时）时，发起方发 `HubSessionReplaced{user, entity, gate, conn, seq}` 让属主
   清理残留（踢旧连接 + `replaced` 退役），然后本地照常建。这是**兜底**，不是常态。
   属主接不下的三种常见原因：实体已退役（超宽限）、进程重启、没有**新连接所在那台 gate** 的链路。
4. **旧主人就在本节点**：同 `userId` + 同 `entityId` → `Entity.rebind(connId, gateName)`，
   **复用同一个对象**（内存状态不丢），只换连接并重发 `CreatePlayerEntity`；换了 `entityId`，
   或者 `entityId` 被另一个账号占着 → 先退役旧的（`replaced`）再建。

**为什么交接而不是搬状态**：实体是内存对象（含 Actor 队列、组关系、在途回调），序列化搬过去等于
在新节点重建一个"看起来像"的对象，actor 队列和在途状态都得重新发明。交接只搬**连接归属**，
属主节点的对象原地不动——客户端感知与同节点顶号完全一致（收 `createPlayerEntity` + 旧连接被踢）。

**`seq` 是幂等键**：迟到的 `HubSessionReplaced`（`seq` 不大于本地记的）直接丢弃，
否则会把刚建好的新会话又踢一次。

**退役钩子带原因**：`onPlayerDestroy(player, 'disconnect' | 'replaced')`——掉线要做离线处理，
被顶号通常要结算并提示“你已在别处登录”。复用旧对象时**不会**触发本钩子（对象还在）。

### 断线宽限期与重连（2026-11-27）

- **掉线不立即退役**：`gate.clientDisconnect`（非顶号）挂 `graceMs`（默认 30s，`LogicServerOptions.graceMs`，
  0 = 立即退役）计时器；超窗才 `onPlayerDestroy('disconnect')`。重连、顶号、重复登录都会取消计时器。
- **重连**（`gate.clientReconnect`；验签在 gate——token 是 gate 签的，逻辑层只看实体在不在）：
  重占目录（换新 conn）→ `rebind` → 重发 `createPlayerEntity` + 所在组全部 `createRemoteTo`
  （**全量重同步**，无增量 diff）。超窗/实体没了 → `hub.kickOffClient{NOT_AUTHED=3}`，
  客户端退回完整登录。
- **客户端侧**归 [`../client/SPEC.md`](../client/SPEC.md)：指数退避自动重连，视图清空发生在
  发 Reconnect **之前**（服务端先重发实体后回结果）。

## 存储（`src/storage/`）——已接线

形状取自 go-zero 的 `sqlc.CachedConn` + `cache.cacheNode`，按本项目改了三点（理由在 `storage/types.ts` 头部）：

- **文档粒度**：一条记录 = 一个 `Document<T>`（`JSON.stringify` 整个 `T`），PG 一张通用表
  `documents(kind, doc_id, version, body jsonb, updated_at)`。一个文档一个缓存键——
  go-zero 那套“主键键 + 每个唯一索引键 + 5s 安全间隙”在这里不存在。
- **写穿**：事件路径（迁移 / 顶号 / 下线）调 `save()`，**先 PG（版本 CAS）再 Redis（`SET ... PX`）**；
  库写失败直接抛（缓存里不会出现库上没有的版本），库成功而缓存失败只记日志并 `DEL` 掉旧值，
  不把“缓存失败”升级成“存档失败”。
- **淘汰靠 TTL**：`cache.ttlMs`；离线回收由生命周期调 `delete()`（先删缓存再删库）。周期写盘由两个
  间隔控制（`flush.cacheIntervalMs` / `flush.pgIntervalMs`，缓存比库写得勤），只写 `track()` 登记过的文档。

读路径 **Redis → PG → 回填**；缓存里的 JSON 带版本（`{v,d}`），否则命中时拿不到 CAS 期望值。
`cache.failFast`（默认开）时缓存读失败**不回源**——一次 Redis 故障不能变成一次 DB 流量洪峰。
版本冲突抛 `StorageConflictError`（错误码 12，与 `common.proto` 的 `STORAGE_CONFLICT` 一致）。

**已知取舍**：缓存间隔 < 库间隔时，**缓存里的版本可能比库新**（周期写盘先写缓存、后写库）。进程崩溃
会退回到上一次落库的值——这是“缓存写得更勤”换来的，写库间隔就是可接受的回退窗口。

**接线（2026-11-27）**：`Entity.attachDocument(store, doc)`（业务在 `onPlayerCreate` 里 load 后挂上）/
`touchDocument()`（标脏 + 登记周期写盘）/ `persistDocument()`（全量 save，不脏幂等）。
`destroyEntity` 在钩子后自动存档（fire-and-forget 记入 `pendingSaves`，失败只记日志——退役不能被
存储故障拖住）。**真驱动链路（PG + Redis）未在本机验证**（两服务都没起，集成用例 skip）——
接线逻辑由假 store 单测覆盖。`documents` 表迁移还没工具化（`SCHEMA_SQL` + `-migrate` 先手动跑）。
**客户端共享代码不要 import `storage/`**（它带 `pg` / `redis` 两个 Node 驱动）；`entity.ts` 只
type-only import `storage/types`，不碰驱动。

## 停机与进程入口（2026-11-27）

- **`server.shutdown()`**（幂等）：拒新登录（KickOff `TARGET_BUSY=11`）→ 取消全部宽限期计时器 →
  `fence()` 全部在途调用 → 等在途退役存档 → **全量落盘**（挂了文档的实体挨个 `save`，不等周期）→
  退役全部实体（钩子照跑）→ 退总线。断 gate 链路与关存储连接由 `main.ts` 做（它握着 socket 与驱动）。
- **`src/main.ts`**：进程入口（`-config` / `-dump-config`）。读 `src/config.ts` 的 JSON 配置
  （与 gate 同款纪律：默认值唯一来源、`//` 键注释、dump 往返、启动校验），连全部 gate，
  演示桩 `onLogin` / `onPlayerCreate`（`entity.attack` 回显 + 玩家文档 load/attach）。
  **演示桩不是业务**：正式接入时业务侧换掉两个钩子。SIGTERM/SIGINT → `server.shutdown()` →
  断链路 → 关存储。跑法：`npm run build:main && npm run main -- -config logic.json`（Node 不认
  TS 的无扩展名 import，走 esbuild 打包，与 e2e 同管线）。

## 协议映射（一次说清）

`entity.rpcRequest` → `gate.forwardHubCallClient{REQUEST}`，回包 → `{RESPONSE, 原 callback_id}`；
`group.rpcNotify` → `gate.forwardHubCallGroup`（按 gate 分组，每个 gate 一条）；
`global.rpcNotify` → `gate.forwardHubCallGlobal`（每台 gate 各一条）。
**每条下行都带自己的 `gateName`**：`conn_id` 只在所属 gate 内有意义，发错链路客户端就收不到回包。

`hub.claimUser` → gate 回 `gate.ownerInfo`；跨节点顶号 → `hub_{node}_mq` 上的
`hub.sessionHandoff`（请求/应答，接管）或 `hub.sessionReplaced`（单向，仅 miss 兜底清理）。

**登录/重连/心跳不经过本模块的回包装配**：`client.login` 与 `client.reconnect` 的 REQUEST 由 gate
记配对号，逻辑层只发 `hub.createPlayerEntity`（gate 据此回 `LoginResult` / `ReconnectResult`）；
`HeartBeat` 与空帧 ping 由 gate 直接答。逻辑层在 `gate.clientUplink` 里只看到 logout。

## 还没接

跨服实体调用（NATS `entity_{id}_logic_mq`，缺实体所有权表）、方法级内容鉴权（框架只转发，鉴权是
每个可被客户端调用的方法自己的责任）、停机时主动发 `GateDrain`（gate 摘节点）、跨节点顶号的
新节点 `load` 同一份状态（正常路径已经是 handoff 接管、内存态不丢；只有 miss 兜底才重建）。
