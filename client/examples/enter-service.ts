// 客户端样例：**连接 → 登录 → 收到 createPlayer 时创建本地 Player 对象 → 调用闭环**。
//
// 服务端链路（见 ../../core/scripts/sample-enter.ts）：
//
//   gate 按 `client.enter_service` 把登录投给入口节点
//     → DemoEnterService.login / enterService（认证 + 扇出）
//     → svc.scene 队列 → SceneService.createPlayer
//     → hub.createPlayerEntity → gate 下发 createPlayerEntity 给客户端 → LoginResult
//
// 对客户端来说只有两件事：
//   1. `entityCreate` = "服务器让你把这个实体建出来"——id/type/content 都在视图里；
//   2. LoginResult 会在实体视图**之后**到达（服务端先发实体、gate 再回登录结果）。
//
// 这段代码是 Node 可跑的版本（Cocos 里把 `nodeTransport` 换成自己的 WebSocket 适配，其余不变）。

import { create, fromBinary, toBinary } from '@bufbuild/protobuf';

import { MeterClient, type EntityView } from '../src/client';
import { nodeTransport } from '../src/node';
import { RefreshEntitySchema } from '../src/gen/client_pb';

/**
 * 客户端本地的玩家对象。**由 `entityCreate` 事件创建**——服务器通知"这个实体存在"，
 * 客户端才有对象；`view.content` 是服务端给的初始视图字节，交给渲染层解。
 */
export class Player {
  constructor(readonly view: EntityView) {}

  get id(): string {
    return this.view.entityId;
  }

  get type(): string {
    return this.view.entityType;
  }
}

export interface EnterServiceClientOptions {
  /** wss://host:port/ws。 */
  url: string;
  /** 登录票据（服务端 DemoEnterService 用它算 user_id）。 */
  token: string;
  /** 本地自签证书要关校验；生产别关。 */
  rejectUnauthorized?: boolean;
  log?: (msg: string) => void;
}

/**
 * 跑一遍客户端侧流程，返回创建出来的 Player（样例里用来断言）。
 * 失败（例如登录成功但服务端没发 entityCreate）会抛错——这类"静默不建实体"是最难查的。
 */
export async function runEnterServiceClient(opts: EnterServiceClientOptions): Promise<Player> {
  const log = opts.log ?? ((m: string) => console.log(m));
  let player: Player | undefined;

  const client = new MeterClient({
    url: opts.url,
    transport: nodeTransport({ rejectUnauthorized: opts.rejectUnauthorized ?? true }),
    token: opts.token,
    reconnect: false,
    log: (m) => log(`[client] ${m}`),
  });

  client.on('connected', (hello) => {
    log(`[client] 已连接：conn=${hello.connId}，建议心跳 ${hello.heartbeatMs}ms`);
  });

  // 关键事件：服务端 `hub.createPlayerEntity` 到达 → SDK 解出视图 → 这里创建本地对象。
  client.on('entityCreate', (view) => {
    player = new Player(view);
    // 样例的视图字节是 RefreshEntity；业务换成自己的 PlayerInfo schema。
    let viewText = `view=${view.content.length}B`;
    try {
      const info = fromBinary(RefreshEntitySchema, view.content);
      viewText += `（${info.entityId}/${info.entityType}）`;
    } catch {
      // 视图不是 RefreshEntity 就只报字节数：content 对 SDK 是不透明字节。
    }
    log(`[client] 收到 createPlayer：id=${view.entityId} type=${view.entityType} ${viewText}`);
    log('[client] 本地 Player 已创建（view.content 交给渲染层）');
  });

  client.on('kickOff', (err) => {
    log(`[client] 被踢：code=${err?.code} detail=${err?.detail}`);
  });

  try {
    const login = await client.connect();
    if (!player) throw new Error('登录成功却没有收到 entityCreate（服务端没有发 hub.createPlayerEntity）');
    log(`[client] 登录结果：user=${login.userId} entity=${login.entityId} resume_token=${login.resumeToken.length}B`);

    const rsp = await client.callEntity(
      player.id,
      'entity.attack',
      toBinary(RefreshEntitySchema, create(RefreshEntitySchema, { entityId: 'm-sample', entityType: 'monster' })),
      RefreshEntitySchema,
    );
    if (rsp.entityId !== 'hit-m-sample') {
      throw new Error(`entity.attack 回包不对: ${rsp.entityId}`);
    }
    log(`[client] entity.attack 闭环 → ${rsp.entityId}`);
    return player;
  } finally {
    client.close();
  }
}
