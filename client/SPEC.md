---
id: meter-client
type: module-design
status: draft
title: client —— 客户端 SDK
parent: meter-architecture
depends-on: [meter-protocol]
tags: [typescript, client, cocos]
---

# client —— 客户端 SDK

## 职责

把「连上 gate → 登录 → 实体视图 → 双向调用 → 掉线重连」这套协议行为收进一个包，让业务
（Cocos Creator 侧）看不到帧头与信封。**平台无关**：核心不 import 任何 Node 模块，socket
由调用方注入（`transport` 工厂）；Node 适配（`ws`）单独走 `meter-client/node` 入口，
进 Cocos 构建的只有核心。

## 边界

- **可以依赖**：`@bufbuild/protobuf`、自己的 `src/gen`（由 `schema/check.sh` 与 core 同一份
  .proto 生成）、`src/frame.ts`（core 帧头的逐字节拷贝，check.sh ⑥ 用 `cmp` 断言一致）。
- **禁止依赖**：core 包（服务端运行时）、`storage/`、任何 Node 模块（`node.ts` 除外）。
- 协议事实归 [协议契约](../docs/protocol-map.md) 与 `schema/pb/client.proto`；本包只是它的客户端实现。

## 契约（都在 client.test.ts / e2e 里钉着）

- **握手顺序**：NotifyConnID → login REQUEST → CreatePlayerEntity → LoginResult（先实体后结果）。
- **重连**：掉线后按指数退避自动重连（KickOff 与用户 `close()` 不重连）；带**旧** conn_id +
  resume_token；**视图清空发生在发 Reconnect 之前**——服务端先重发实体再回结果，等结果再清
  会把刚重发的实体清掉（e2e 踩过）。重连被拒（超窗）退回完整 login。
- **回包形状**：RESPONSE 的 body 是 `ClientDownlink`（登录是 `login` 成员、调用回包是
  `call.content`、心跳是 `heartbeat`）——`requestDownlink` 统一解这一层。
- **事件同步派发**：没有 inbox 缓冲，监听必须先 `on` 再触发（e2e 踩过）。
- **心跳**：按 NotifyConnID 的建议间隔自动发；连接的存亡就是它的验收。
- 组播与全服广播都走 `serverCall` 事件（NOTIFY 无 reply；`call` 与 `global` 两种消息形状）。

## 已知限制

- 压缩（帧头 zstd 位）未接，与服务端一致。
- 无可靠投递（已定非目标，见 abelkhan-core-gap.md §2.4）。
- 一次连接里 SDK 不做调用排队/合并；背压策略留给业务。
- `ServerNotice`（纯展示文本）收到即丢弃，没有事件。
