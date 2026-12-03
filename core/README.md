# core —— 逻辑层的运行时骨架（第一行真代码）

协议与执行模型落在几个小文件上：

| 文件 | 内容 |
|---|---|
| [`src/frame.ts`](src/frame.ts) | **8 字节帧头**编解码（`flags:zstd | len:u24 | ts:u32`）、半包处理、`oneWayDelayMs()`（有符号差值处理 49.7 天回绕 + 异常时钟 clamp） |
| [`src/rpc.ts`](src/rpc.ts) | **RPC 三函数**：`callEntity` / `callGroup` / `register`，信封装配、`callback_id` 配对、超时、未知方法丢弃+计数 |
| [`src/actor.ts`](src/actor.ts) | **每实体串行队列**：`post` / `call` / `fence` / `close`。同一实体严格串行，`fence()` 是顶号/迁移的切割点（见 [`SPEC.md`](SPEC.md)「执行模型」） |
| [`src/timers.ts`](src/timers.ts) | **定时器**：`after` / `every` / `daily` / `weekly`；带 `scope` 的回调进实体 Actor 队列（buff、刷新），世界级触发直接执行；按 IANA 时区算日历 |

## 跑

```bash
cd schema && ./check.sh    # 先出 codegen（生成到 core/src/gen/，已 gitignore）
cd ../core
npm install                # 首次
npm test                   # vitest（+4 条需真 PG/Redis 的集成用例，默认跳过）
npm run typecheck          # tsc --noEmit
npm run e2e                # 全链路：先 cd ../gate && go build -o ../core/scripts/gate-e2e.exe ./cmd/gate
```

## API（就是那三个函数）

```ts
const rpc = createRpc({ transport });           // transport 只搬字节

// 发：要回包。返回类型由 RspSchema 推出，不用写泛型
const rsp = await rpc.callEntity(
  'entity.attack',
  toBinary(AttackRequestSchema, req),
  AttackResultSchema,
);

// 发：组播/广播，不回包
rpc.callGroup('scene.sync', toBinary(SceneSyncSchema, req));

// 收：同一个 handler 既处理单播也处理广播
rpc.register('entity.attack', AttackRequestSchema, AttackResultSchema,
  (req) => ({ damage: 42, crit: false }));
```

**为什么不是 `callEntity<Rsp>(method, req)`**：`<Rsp>` 是编译期的，运行时被擦除；回包是一段字节，必须有一个 **schema 值**才知道拿谁去解。类型从 schema 参数推断，效果一样，而且类型与 schema 不可能对不上。

## 已验证的行为（测试里就是这些）

- 帧头：往返、**半包只消费完整帧**、未知 flags 位抛错、`ts` 跨 32 位回绕算对、异常时钟 clamp
- `callEntity`：REQUEST→RESPONSE 按 `callback_id` 配对，服务端改过的字段能回到客户端
- `callGroup`：NOTIFY 无 `callback_id`，服务端执行但**不回包**
- 未知方法：服务端丢弃 + 计数，要回包的调用收到 `NOT_FOUND`
- handler 抛错：回 `UNKNOWN` 且错误文案带回
- 超时：按配置抛 `TIMEOUT` 并清掉在途记录
- 迟到响应（回调 id 已不存在）：静默丢弃，不炸
- Actor：同一实体的调用严格串行（第一个在等外部事件时第二个不开始）、job 抛错不影响后续、
  并发恰好一次、`fence()` 只覆盖调用那一刻已入队的调用、`close()` 丢弃排队中的并把等待方 reject
- 实体销毁：排队中的调用被丢弃（不回包），之后到达的调用计入 `stats.closed`

## 定时器（`src/timers.ts`）

```ts
server.timers.daily(5, 0, 0, () => world.resetDaily());            // 世界级：每天 05:00（配置时区）
server.timers.every(1000, () => scene.tick(), { scope: scene });   // 实体级：进该实体的 Actor 队列
const h = server.timers.after(30_000, () => buff.expire(), { scope: player });
h.cancel();
```

- 带 `scope` 的回调**不直接执行**，而是 `entity.post()` 进该实体的串行队列——与客户端请求不交错；
  实体销毁时 `cancelScope` 自动撤销。
- 到期时间精确计算（最小堆），`poll()` 只决定"哪些现在跑"；`every` 迟到只补一次，跳过数进 `stats.skipped`。
- `daily` / `weekly` 按 IANA 时区算（配置 `timers.timeZone`，多节点必须一致）。
- 全局实体：`server.ensureEntity(id, type)`——固定 id、没有连接、可 `attachDocument` 存档。

## 入口服务（`src/enter_service.ts`）

玩家同时处于多个 service 时，登录先到**入口节点**：认证 + 扇出，自己不建实体。

```ts
class MyEnterService extends EnterService {
  constructor() {
    // 目标 service：名字 + 持有它对象的节点（subject 默认 svc.{name}）
    super([{ name: 'scene', node: 'n-scene' }, { name: 'guild', node: 'n-guild' }]);
  }
  async login(ctx) {
    return verifyToken(fromBinary(LoginSchema, ctx.content).token) ?? null; // null = 拒绝
  }
  async enterService(userId, ctx) {
    // 场景先行：先发 scene，其余不是必须成功
    for (const svc of ['scene', 'guild']) {
      await this.requestService(create(ClientRequestServiceSchema, {
        service: svc, gate: ctx.gateName, connId: ctx.connId, userId, content: ctx.content,
      }));
    }
  }
}

createLogicServer({ gates, nodeId, enterService: new MyEnterService(), workQueue, serviceState });
```

基类的 `requestService` 负责"至少一次 + 幂等 + 记账"：msgId = `user:service:conn`，投出去之后才写
`svc:{userId}`。`onLogin` 与 `enterService` 二选一（两个都不给启动即报错）。

## 接收端（`src/service.ts`）：每个 service 一条队列

```ts
class SceneService extends Service {
  constructor() { super('scene'); }           // subject / durable 默认都是 svc.scene
  async onRequestService(req) {
    // 幂等：`createPlayer` 自带顶号三条规则（同 user+同 id → rebind，没有才建），
    // 队列重投同一条请求时不用额外判断。建完会通知 gate 绑会话（客户端由此拿到 LoginResult）。
    this.host.createPlayer({
      userId: req.userId, entityId: `e-${req.userId}`, entityType: 'player',
      gateName: req.gate, connId: req.connId, content: new Uint8Array(0),
    });
  }
}

createLogicServer({ gates, nodeId, workQueue, services: [new SceneService()] });
```

基类负责订阅、解析、ack 与停机停消费；子类只写"收到后怎么办"，**resolve = ack**。

队列本身由配置决定（`workQueue` 段）：

```jsonc
"workQueue": {
  "enabled": true,                 // false = 进程内内存队列（单节点本地，重启丢消息）
  "url": "nats://127.0.0.1:4222",  // 服务端要开 JetStream
  "stream": "METER_SVC",
  "subjects": ["svc.>"],           // 要盖住各 service 的 svc.{name}
  "ackWaitMs": 30000,              // handler 超时会重投（所以必须幂等）
  "maxDeliver": -1                 // -1 = 不限次数
}
```

durable 名由 `Service` 决定（`svc_{name}`，不能带点），同一 service 的多个节点共用它才是队列组。

## 端到端样板（`src/demo_enter.ts`）

`DemoEnterService` + `SceneService` 把上面两节串成一条能跑的链路（e2e ⑨ 用真 gate 验收）：

```ts
// 入口与 scene 同进程（单进程样板）；多进程只是拆成不同 nodeId
const server = createLogicServer({
  gates, nodeId, workQueue, serviceState,
  enterService: new DemoEnterService({ nodeId }),  // 认证 + 扇出到 scene
  services: [new SceneService()],                  // 收到就 createPlayer
  onPlayerCreate: (p) => attachDemoMethods(p),     // 两条登录路径共用
});
// 内存队列没有服务端推送：单节点进程用泵驱动（JetStream 不需要）
const stopPump = startMemoryWorkQueuePump(queue, 20);
```

跑法：`main.ts` 的配置里 `"demo": { "mode": "enter" }`，并让 gate 配
`"client": { "enter_service": "<nodeId>" }`——登录就会走认证 + 扇出，而不是 `onLogin`。
`demo.mode=single` 保留原来的单实体路径。e2e 两段都跑：A 单实体（①~⑧）、B 多 service（⑨）。

**可运行样例**：`npm run sample:enter` 起**真 gate + 逻辑进程（demo.mode=enter）+ 客户端 SDK**，
完整打印"连接 → gate(enter_service) → DemoEnterService → svc.scene → SceneService →
createPlayerEntity → 客户端收到 entityCreate 并创建 Player → 调用闭环"。客户端代码在
[`../client/examples/enter-service.ts`](../client/examples/enter-service.ts)，编排脚本在
[`scripts/sample-enter.ts`](scripts/sample-enter.ts)。

## 存储（`src/storage/`）

形状取自 go-zero 的 `sqlc.CachedConn` + `cache.cacheNode`，按本项目改成**文档粒度 + 写穿 + TTL 淘汰**：

```ts
import { createPgExecutor, createRedisCache, createDocumentStore, startAutoFlush } from './storage';

const pg = createPgExecutor({ connectionString: process.env.PG_URL, migrate: true });
await pg.migrate();                                   // 建 documents 表（生产走迁移流程）
const redis = await createRedisCache({ url: process.env.REDIS_URL! });

const players = createDocumentStore<PlayerDoc>({
  kind: 'player',
  sql: pg.sql,
  cache: redis.cache,
  // 默认：缓存 15 分钟、缓存每 30s 写一次、库每 2 分钟写一次
});

const doc = await players.load(entityId);             // Redis → PG → 回填
const saved = await players.save({                    // 事件路径：两边全量写，先库后缓存
  kind: 'player', id: entityId, value: newDoc,
  version: doc?.version ?? 0, dirty: true, savedAt: 0,
});                                                   // 版本冲突抛 StorageConflictError（码 12）

players.track({ ...saved, value: newDoc, dirty: true }); // 周期写盘只看登记过的
startAutoFlush([players]);                            // 按配置的两个间隔落盘
```

- 缓存里的 JSON 带版本（`{v,d}`）——命中时也要能拿到 CAS 期望值。
- `cache.failFast`（默认开）：Redis 读失败**不回源 PG**，避免缓存故障变成 DB 洪峰。
- 缓存写失败不会让 `save` 失败：PG 已是新值，再 `DEL` 掉旧缓存让下次读回源。
- 真库集成测试（两个环境变量都给才跑）：

```bash
PG_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres REDIS_URL=redis://127.0.0.1:6379/0 npm test -- src/storage/integration
```

## 还没做的

- 压缩（帧头 `flags` 的 zstd 位还没接）
- 权限：`CallEntity` 的 `entity_id` 鉴权在逻辑层，这里只转发
- 跨服实体调用（`entity_{id}_logic_mq`）与实体所有权表
- 多 service 的跨节点顶号/重连扇出（service 侧 `createPlayer` 还没 claim 会话目录，见 SPEC）

## 逻辑服 API（entity / group / global）

```ts
import { connectGate } from './src/gatelink';
import { createLogicServer } from './src/server';

// 一台 gate 一条链路；名字来自 gate 的握手回包（logic.hello.ack）
const gateLink = await connectGate({ host: '127.0.0.1', port: 9002, nodeId: 'logic-a' });
const server = createLogicServer({
  gates: [gateLink], nodeId: 'logic-a',
  // 跨节点顶号需要节点总线（NATS hub_{nodeId}_mq）；单节点部署可以不给
  // bus: createBus(mq),
  onLogin: (login, { connId }) => ({
    ok: true, userId: login.token, entityId: `e-${connId}`,
    entityType: 'player', content: toBinary(PlayerInfoSchema, info),
  }),
  onPlayerDestroy: (player, reason) => {
    // reason: 'disconnect'（掉线）| 'replaced'（被顶号）
  },
  onPlayerCreate: (player) => {
    // 客户端 → 实体：与 rpc.register 同形状
    player.register('entity.attack', AtkReqSchema, AtkRspSchema,
      (req) => ({ damage: calcDamage(req) }));

    // 实体 → 客户端（要回包 / 不回包）
    const rsp = await player.rpcRequest('entity.query', toBinary(QrySchema, q), RspSchema);
    player.rpcNotify('entity.buff', toBinary(BuffSchema, buff));
  },
});

// 怪（无连接：只收客户端调用，不能主动发）
const wolf = server.createEntity('e-wolf-1', 'monster');
wolf.register('entity.attack', AtkReqSchema, AtkRspSchema, handler);

// 组（join 时双向视图同步；广播给组内所有玩家）
const scene = server.createGroup('scene-1');
scene.join(player);
scene.join(wolf);
scene.rpcNotify('scene.chat', toBinary(ChatSchema, msg), { from: player.id });

// 全服广播
server.global.rpcNotify('server.notice', toBinary(NoticeSchema, n));

// 切割点：这一刻已入队的调用全部跑完后 resolve（顶号/迁移用；不要在 handler 里 fence 自己）
await player.fence();

// 顶号：把实体重新绑到新连接（同一个对象，内存状态不丢；旧连接的在途请求被 reject）
player.rebind(newConnId, gateName);
```

**上行分派表**（gate → 逻辑服，server.ts 内部）：
`gate.clientLogin` → onLogin 决策 → `hub.createPlayerEntity` / `hub.kickOffClient`；
`gate.clientRequest`（REQUEST/NOTIFY 按 msgType 区分）→ 按 entity_id 分派；
`gate.clientResponse` → 配对实体的在途 `rpcRequest`；
`gate.clientDisconnect` → 销毁实体 + 退组；
`gate.clientUplink` → 只认 logout / ack（心跳由 gate 直接答，登录回包也由 gate 发）；
`hub.claimUser` → gate 回 `gate.ownerInfo`（会话目录占位，登录路径上先做这一步）。

**顶号**：同 `userId` + 同 `entityId` → `rebind` 复用旧对象；换了实体 id 或被别的账号占着 → 旧的以
`replaced` 退役再建。旧主人在别的节点时，经 `hub_{node}_mq` 发 `HubSessionReplaced` 让它退役
（`seq` 比本地小就丢弃）。见 [`SPEC.md`](SPEC.md)「会话与顶号」。

**协议映射**：`entity.rpcRequest`→`gate.forwardHubCallClient{REQUEST}`，
回包→`{RESPONSE, 原 callback_id}`（gate 侧透传）；`group.rpcNotify`→`gate.forwardHubCallGroup`；
`global.rpcNotify`→`gate.forwardHubCallGlobal`。零新增 proto。

已知缺口：clientUplink 透传不带 conn_id（logout 只给 reason）；多 service 部署下 service 侧
`createPlayer` 未 claim 会话目录（单进程/单 gate 不受影响）；跨服 entity 调用与实体所有权表；
观测（`/health` / `/metrics`）与 GM 面。
