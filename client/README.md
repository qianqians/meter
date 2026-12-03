# meter-client

客户端 SDK：连 WSS gate、登录、实体视图、双向调用、掉线自动重连。目标客户端是
Cocos Creator（TS），同时能在 Node 里跑（e2e / 工具 / 测试）。

## 结构

```
client/src/
  frame.ts     8 字节帧头（core/src/frame.ts 的逐字节拷贝——schema/check.sh ⑥ 断言一致）
  transport.ts 传输抽象（工厂）+ 退避算法
  client.ts    MeterClient：会话状态机（握手/登录/视图/调用/重连）
  node.ts      Node 的 ws 适配（单独入口，Cocos 不要 import）
  gen/         protobuf-es 生成（与 core 同一份 .proto，schema/check.sh 生成两处）
```

## 用法（Node）

```ts
import { MeterClient } from 'meter-client';
import { nodeTransport } from 'meter-client/node';

const client = new MeterClient({
  url: 'wss://gate.example.com:9001/ws',
  transport: nodeTransport(),        // Cocos 侧换成自己的 WebSocket 适配
  token: '<登录票据>',
  reconnect: { initialMs: 500 },     // false = 自己管理
});

client.on('entityCreate', (view) => { /* 建表现层实体 */ });
client.on('entityDelete', (entityId) => { /* 拆 */ });
client.on('kickOff', (err) => { /* 提示并停：不会自动重连 */ });
client.on('serverCall', ({ method, content, reply }) => {
  // 组播/广播 NOTIFY（reply 为 undefined）与服务端 REQUEST（reply 回包）都在这
});

const login = await client.connect();           // LoginResult{userId, entityId, resumeToken}
const rsp = await client.callEntity(login.entityId, 'entity.attack',
  AttackSchema.toBinary(attackReq), AttackResultSchema);
```

## 可运行样例：连接 → 服务器通知创建 Player

[`examples/enter-service.ts`](examples/enter-service.ts) 是完整客户端样例（Node 可直接跑；
Cocos 里把 `nodeTransport` 换成自己的 WebSocket 适配，其余不变）：

- `entityCreate` 事件 = **服务器下的 `hub.createPlayerEntity`**：此时才创建本地 `Player`
  （`id` / `type` / `view.content`）；
- `LoginResult` 在实体视图**之后**到达（服务端先发实体、gate 再回登录结果）；
- 建完本地对象后调一次 `entity.attack`，验证"实体真的活着"。

```ts
class Player {
  constructor(readonly view: EntityView) {}
  get id() { return this.view.entityId; }
}
client.on('entityCreate', (view) => { player = new Player(view); });
const login = await client.connect();   // 此时 player 已经存在
```

跑法（会起真 gate + 逻辑进程 + 这个客户端）：

```bash
cd core && npm run sample:enter
```

输出关键三行：

```
[client] 收到 createPlayer：id=e-u-sample-token type=player view=26B（e-u-sample-token/player）
[client] 本地 Player 已创建（view.content 交给渲染层）
[client] 登录结果：user=u-sample-token entity=e-u-sample-token resume_token=104B
```

## 命令

```bash
cd client && npm test        # 8 条协议行为单测（假传输）
# 真链路验收：见 core/scripts/e2e.ts（e2e 的客户端就是这个包）
```

## 边界与契约

见 [SPEC.md](SPEC.md)。要点：核心零 Node 依赖（`ws` 只在 `meter-client/node`）；
帧头与 core 逐字节一致由 `schema/check.sh` 强制；重连视图清空发生在发 Reconnect 之前。
