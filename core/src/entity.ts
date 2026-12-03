// 逻辑服实体（参考 abelkhan hub/BaseEntity 的结构，实现按本仓库协议重写）。
//
// Entity 是"一个有 id 的东西"：玩家（绑了客户端连接）、怪/NPC（没有连接，只收客户端调用）、
// 将来的跨服实体（路由到别的 hub）。**它不认识任何业务方法**——业务通过 register 挂上来，
// 与 rpc.ts 的 register 同一个形状（schema 值决定编解码，调用处零泛型参数）。
//
// 两个方向：
//   客户端 → 实体：gate.clientRequest → Server 按 entity_id 找到这里 → 分派到 register 的 handler；
//               REQUEST 的回包经 forwardHubCallClient{RESPONSE} 发出（gate 侧原样透传）。
//   实体 → 客户端：rpcRequest（等回包，配对靠 callbackId）/ rpcNotify（推完即忘）。
//
// **执行模型**：每条客户端调用先进入本实体的 `Actor` 队列（actor.ts），同一实体严格串行。
// 为什么回包不入队、destroy 怎么处理排队中的调用，见 core/SPEC.md「执行模型」。
//
// 视图同步三原语（createRemoteTo / deleteRemoteFrom / refreshTo）供组视图同步使用。

import {
  create,
  fromBinary,
  toBinary,
  type DescMessage,
  type MessageShape,
} from '@bufbuild/protobuf';

import { Actor, ActorClosedError } from './actor';
import { EnvelopeSchema, MsgType } from './gen/envelope_pb';
import { ErrorCodeSchema } from './gen/common_pb';
import type { Document, DocumentStore } from './storage/types';
import {
  GateForwardHubCallClientSchema,
  HubCreateRemoteEntitySchema,
  HubDeleteRemoteEntitySchema,
  HubRefreshEntitySchema,
} from './gen/gate_logic_pb';

/** 错误码：与 common.proto 的约定一致（同 rpc.ts）。 */
export const ERR = {
  OK: 0,
  UNKNOWN: 1,
  TIMEOUT: 2,
  /** 未登录 / 会话已失效（重连超窗时用它）。 */
  NOT_AUTHED: 3,
  /** 同账号重复登录：gate 用它踢旧连接，逻辑层用它把这条断开认成“被顶号”。 */
  DUPLICATE_LOGIN: 4,
  NOT_FOUND: 7,
  BAD_FRAME: 10,
  /** 停机/过载拒绝：停机中拒新登录用它（对应 common.proto 的 TARGET_BUSY）。 */
  TARGET_BUSY: 11,
} as const;

/** 实体回调收到的上下文：谁在调（哪台 gate 的哪条连接）。 */
export interface CallContext {
  connId: string;
  gateName?: string;
}

/**
 * 下行通道：实体只管装配 Envelope，"发到哪台 gate、怎么发"由 Server 注入。
 *
 * 必须带 `gateName`：逻辑节点可以同时连着多台 gate，实体只记住自己那条连接在哪台——
 * 这就是跨 gate 顶号时能把踢人消息发回旧连接那台 gate 的全部依据。
 */
export interface Downlink {
  send(gateName: string | undefined, envelope: Uint8Array): void;
}

interface Pending {
  resolve: (body: Uint8Array) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  method: string;
}

type Handler = (req: Uint8Array, ctx: CallContext) => Uint8Array | Promise<Uint8Array>;

export interface EntityStats {
  unknownMethod: number;
  timeout: number;
  /** 顶号重绑次数（同一实体换过几次连接）。 */
  rebinds: number;
  /** 到达时实体已销毁的调用（在入队前就挡掉）。正常为 0，>0 说明路由比销毁晚了一步。 */
  closed: number;
}

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

/** 装配 Envelope 字节（下行统一形状，server.ts / group.ts 也用）。 */
export function envelopeBytes(
  msgType: MsgType,
  method: string,
  callbackId: number,
  status: number,
  body: Uint8Array,
): Uint8Array {
  return toBinary(EnvelopeSchema, create(EnvelopeSchema, { msgType, method, callbackId, status, body }));
}

/** gate.forwardHubCallClient 的 Envelope（rpcRequest / rpcNotify / 回包共用）。 */
export function forwardCallClient(
  msgType: MsgType,
  connId: string,
  entityId: string,
  method: string,
  callbackId: number,
  content: Uint8Array,
): Uint8Array {
  return envelopeBytes(msgType, 'gate.forwardHubCallClient', callbackId, 0,
    toBinary(GateForwardHubCallClientSchema, create(GateForwardHubCallClientSchema, {
      connId, entityId, method, content,
    })));
}

export interface EntityOptions {
  connId?: string;
  /** 这条连接所属的 gate（玩家实体必填；怪/NPC 没有）。 */
  gateName?: string;
  userId?: string;
  /** 队列自身的意外异常（业务 handler 的异常已由 dispatch 转成 UNKNOWN 回包）。默认静默。 */
  onQueueError?: (err: unknown) => void;
}

/**
 * 实体为什么消失。业务据此区分"掉线"与"被顶号"：前者要做离线处理，后者通常要结算并提示
 * "你已在别处登录"。语义与 gate 的 `ClientDisconnect.error` 一致（4 = 重复登录）。
 */
export type DestroyReason = 'disconnect' | 'replaced';

/**
 * Entity：一个逻辑实体。玩家实体的 connId 非空；怪/NPC 为空（只能收调用、不能主动发）。
 */
export class Entity {
  readonly id: string;
  readonly type: string;
  /** 玩家的连接；怪/NPC 为 undefined。顶号时会换（见 `rebind`），所以不是 readonly。 */
  private _connId: string | undefined;
  /** 这条连接在哪台 gate 上（顶号换 gate 时会变，所以不是 readonly）。 */
  private _gateName: string | undefined;
  /** 服务端视角的玩家 id（登录时由业务给出）。 */
  readonly userId: string | undefined;

  /** 实体销毁时 Server 调用；业务可以挂清理逻辑（离开场景、存档等）。 */
  onDestroy?: (reason: DestroyReason) => void;

  private readonly down: Downlink;
  private readonly actor: Actor;
  private readonly handlers = new Map<string, Handler>();
  private readonly pending = new Map<number, Pending>();
  private nextCallbackId = 1;
  readonly stats: EntityStats = { unknownMethod: 0, timeout: 0, closed: 0, rebinds: 0 };

  // ---------------- 持久化挂载（见 core/SPEC.md「存储」） ----------------
  // entity 持有 document：登录时业务 load 后挂上，框架在退役/停机时负责 save。
  // server.ts 只通过 persistDocument() 触碰它，不认识 store 的驱动。
  private doc?: { store: DocumentStore<unknown>; doc: Document<unknown> };

  /**
   * 挂一份持久化文档（登录 load 之后调）。挂上后：
   * · `touchDocument()` 标脏 → 周期写盘（`startAutoFlush`）会带走它；
   * · 实体退役（掉线超窗 / 被顶 / 停机）时框架自动 `save()`。
   */
  attachDocument<T>(store: DocumentStore<T>, doc: Document<T>): void {
    this.doc = { store: store as DocumentStore<unknown>, doc: doc as Document<unknown> };
  }

  /** 挂的文档（没挂返回 undefined；类型由挂载方窄化）。 */
  get document(): Document<unknown> | undefined {
    return this.doc?.doc;
  }

  /** 业务改完 `document.value` 之后调：标脏 + 登记周期写盘。 */
  touchDocument(): void {
    if (!this.doc) return;
    this.doc.doc.dirty = true;
    this.doc.store.track(this.doc.doc);
  }

  /** 立即全量落盘（先 PG 后 Redis，版本 CAS）。幂等：不脏就什么都不做。 */
  async persistDocument(): Promise<void> {
    if (!this.doc || !this.doc.doc.dirty) return;
    const saved = await this.doc.store.save(this.doc.doc);
    this.doc.doc = saved;
  }

  constructor(
    id: string,
    type: string,
    down: Downlink,
    opts: EntityOptions = {},
  ) {
    this.id = id;
    this.type = type;
    this.down = down;
    this._connId = opts.connId;
    this._gateName = opts.gateName;
    this.userId = opts.userId;
    this.actor = new Actor({ onError: opts.onQueueError });
  }

  /** 队列里还没开始执行的调用数（正在执行的那一条不算）；迁移与诊断用。 */
  get pendingJobs(): number {
    return this.actor.pending;
  }

  /** 队列是否已关闭（实体已销毁）。 */
  get isClosed(): boolean {
    return this.actor.closed;
  }

  get connId(): string | undefined {
    return this._connId;
  }

  get gateName(): string | undefined {
    return this._gateName;
  }

  /** 是否玩家实体（有连接、能主动调客户端）。 */
  get isPlayer(): boolean {
    return this._connId !== undefined;
  }

  /**
   * 顶号：把实体重新绑到一条新连接上（**同一个对象**，内存状态不丢）。
   *
   * 旧连接上的在途 `rpcRequest` 一律 reject——它们的回包只会到新连接上，配对号对不上，
   * 留着就是一个永远不 resolve 的 Promise。分派表与队列**不动**：实体还活着。
   */
  rebind(connId: string, gateName?: string): void {
    if (this._connId === undefined) {
      throw new RpcError(`实体 ${this.id}（${this.type}）没有连接，不能重绑`, ERR.NOT_FOUND);
    }
    this._connId = connId;
    this._gateName = gateName ?? this._gateName;
    this.stats.rebinds++;
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new RpcError(`会话已切换: ${p.method}`, ERR.NOT_FOUND));
    }
    this.pending.clear();
  }

  // ---------------- 客户端 → 实体（register） ----------------

  /**
   * 注册客户端可调用的方法。同一个方法同时服务 REQUEST（要回包）与 NOTIFY。
   * handler 返回值用 rspSchema 编码后经 RESPONSE 发回（只有 REQUEST 会发）。
   */
  register<Req extends DescMessage, Rsp extends DescMessage>(
    method: string,
    reqSchema: Req,
    rspSchema: Rsp,
    handler: (req: MessageShape<Req>, ctx: CallContext) => MessageShape<Rsp> | Promise<MessageShape<Rsp>>,
  ): void {
    this.handlers.set(method, async (reqBytes, ctx) => {
      const req = fromBinary(reqSchema, reqBytes);
      const rsp = await handler(req, ctx);
      return toBinary(rspSchema, rsp);
    });
  }

  /** 只收 NOTIFY（不回包）的轻量注册（心跳类、操作类上报）。 */
  registerNotify<Req extends DescMessage>(
    method: string,
    reqSchema: Req,
    handler: (req: MessageShape<Req>, ctx: CallContext) => void | Promise<void>,
  ): void {
    this.handlers.set(method, async (reqBytes, ctx) => {
      const req = fromBinary(reqSchema, reqBytes);
      await handler(req, ctx);
      return new Uint8Array(0);
    });
  }

  /**
   * 收到一条客户端调用（Server 分派进来）——**只入队**，不当场执行。
   * needsReply：REQUEST 时回包；callbackId 是客户端的配对号，回包原样带回。
   *
   * 返回的 Promise 在这一条 job 跑完后 resolve（调用方可等它，但 Server 不等：顺序由队列保证）。
   * 它**永不 reject**：实体已销毁时静默计数，避免 `void dispatch(...)` 产生未处理拒绝。
   */
  dispatch(method: string, reqBytes: Uint8Array, ctx: CallContext, needsReply: boolean, callbackId = 0): Promise<void> {
    // 实体已销毁：不再入队（路由比销毁晚了一步）。计数而不是抛错——调用方在 server 里不等它。
    if (this.actor.closed) {
      this.stats.closed++;
      return Promise.resolve();
    }
    return this.actor
      .call(() => this.runDispatch(method, reqBytes, ctx, needsReply, callbackId))
      .catch((e: unknown) => {
        if (e instanceof ActorClosedError) {
          return; // 排队中被 close 丢弃：由 Actor.droppedCount 记账
        }
        throw e;
      });
  }

  /** 切割点：**调用这一刻**已入队的调用全部跑完后 resolve；实体已销毁则 reject。 */
  fence(): Promise<void> {
    return this.actor.fence();
  }

  /**
   * 把一段工作放进本实体的串行队列（定时器 / 外部事件用）：与客户端调用共用同一条队列，
   * 所以它读写的状态不会和 handler 交错。返回 false = 队列已关闭（实体销毁）。
   *
   * 定时器服务把它当作 `TimerScope`（见 timers.ts）：`scope.post` 就是这个方法。
   */
  post(job: () => void | Promise<void>): boolean {
    return this.actor.post(job);
  }

  /** 队列内的真正分派（同一实体串行执行）。 */
  private async runDispatch(method: string, reqBytes: Uint8Array, ctx: CallContext, needsReply: boolean, callbackId: number): Promise<void> {
    const h = this.handlers.get(method);
    if (!h) {
      this.stats.unknownMethod++;
      if (needsReply) {
        this.replyError(ctx.connId, method, callbackId, ERR.NOT_FOUND, `unknown method: ${method}`);
      }
      return;
    }
    try {
      const rspBytes = await h(reqBytes, ctx);
      if (needsReply) {
        this.replyOk(ctx.connId, method, callbackId, rspBytes);
      }
    } catch (e) {
      if (!needsReply) return;
      const detail = e instanceof Error ? e.message : String(e);
      try {
        this.replyError(ctx.connId, method, callbackId, ERR.UNKNOWN, detail);
      } catch {
        // 连接已断（down.send 抛错）：回包发不出去，这条调用到此为止。
        // runDispatch 因此不会往上抛错，dispatch 的 Promise 也就不会变成未处理拒绝。
      }
    }
  }

  // ---------------- 实体 → 客户端（rpcRequest / rpcNotify） ----------------

  /**
   * 服务端调客户端，等回包。返回类型由 RspSchema 推出（同 rpc.ts 的 callEntity）。
   * 只有玩家实体可用（怪没有连接，调了直接拒绝）。
   */
  rpcRequest<Desc extends DescMessage>(
    method: string,
    req: Uint8Array,
    rsp: Desc,
    options: { timeoutMs?: number } = {},
  ): Promise<MessageShape<Desc>> {
    if (this.connId === undefined) {
      return Promise.reject(
        new RpcError(`实体 ${this.id}（${this.type}）不是玩家，没有可调用的客户端`, ERR.NOT_FOUND),
      );
    }
    const id = this.nextCallbackId++;
    if (this.nextCallbackId > 0xffffffff) this.nextCallbackId = 1; // 回绕后不复用 0
    return this.sendRequest(method, req, id, options.timeoutMs ?? 10_000).then((bytes) => fromBinary(rsp, bytes));
  }

  /** 服务端推客户端，不等回包。 */
  rpcNotify(method: string, ntf: Uint8Array): void {
    if (this.connId === undefined) {
      throw new RpcError(`实体 ${this.id}（${this.type}）不是玩家，没有可推送的客户端`, ERR.NOT_FOUND);
    }
    this.down.send(this._gateName, forwardCallClient(MsgType.MSG_NOTIFY, this.connId, this.id, method, 0, ntf));
  }

  // ---------------- 实体视图同步（组视图的原语） ----------------

  /** 把自己的视图建到某个客户端（组内新成员要看见我）。 */
  createRemoteTo(player: Entity, content: Uint8Array): void {
    if (player.connId === undefined) return;
    this.down.send(player.gateName, envelopeBytes(MsgType.MSG_NOTIFY, 'hub.createRemoteEntity', 0, 0,
      toBinary(HubCreateRemoteEntitySchema, create(HubCreateRemoteEntitySchema, {
        connId: player.connId,
        entityId: this.id,
        entityType: this.type,
        content,
      }))));
  }

  /** 从某个客户端的视图里删掉自己（组内成员离开）。 */
  deleteRemoteFrom(player: Entity): void {
    if (player.connId === undefined) return;
    this.down.send(player.gateName, envelopeBytes(MsgType.MSG_NOTIFY, 'hub.deleteRemoteEntity', 0, 0,
      toBinary(HubDeleteRemoteEntitySchema, create(HubDeleteRemoteEntitySchema, {
        connId: player.connId,
        entityId: this.id,
      }))));
  }

  /** 给某个客户端刷新自己的视图（属性变化，全量内容）。 */
  refreshTo(player: Entity, content: Uint8Array): void {
    if (player.connId === undefined) return;
    this.down.send(player.gateName, envelopeBytes(MsgType.MSG_NOTIFY, 'hub.refreshEntity', 0, 0,
      toBinary(HubRefreshEntitySchema, create(HubRefreshEntitySchema, {
        connId: player.connId,
        entityId: this.id,
        entityType: this.type,
        content,
      }))));
  }

  // ---------------- 内部 ----------------

  private sendRequest(method: string, body: Uint8Array, id: number, timeout: number): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
      const timer =
        timeout > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              this.stats.timeout++;
              reject(new RpcError(`调用超时: ${method}`, ERR.TIMEOUT));
            }, timeout)
          : undefined;
      this.pending.set(id, { resolve, reject, timer, method });
      this.down.send(this._gateName, forwardCallClient(MsgType.MSG_REQUEST, this.connId!, this.id, method, id, body));
    });
  }

  /** gate.clientResponse 到达（Server 按 entity_id 配对到实体后调用）。 */
  onClientResponse(callbackId: number, status: number, body: Uint8Array): void {
    const p = this.pending.get(callbackId);
    if (!p) return; // 迟到/已超时：丢弃（同 rpc.ts 的纪律）
    this.pending.delete(callbackId);
    if (p.timer) clearTimeout(p.timer);
    if (status !== ERR.OK) {
      let detail = '';
      try {
        detail = fromBinary(ErrorCodeSchema, body).detail;
      } catch {
        /* 包体可能为空 */
      }
      p.reject(new RpcError(detail || `status=${status}`, status));
    } else {
      p.resolve(body);
    }
  }

  /**
   * 实体销毁：关队列（丢弃排队中的调用、reject 它们）→ reject 在途 rpcRequest → 跑清理钩子。
   * `reason` 原样交给 `onDestroy`，业务据此区分掉线与被顶号。
   */
  destroy(reason: DestroyReason = 'disconnect'): void {
    this.actor.close();
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new RpcError(`实体销毁: ${p.method}`, ERR.NOT_FOUND));
    }
    this.pending.clear();
    this.handlers.clear();
    this.onDestroy?.(reason);
  }

  private replyOk(connId: string, method: string, callbackId: number, rspBytes: Uint8Array): void {
    this.down.send(this._gateName, forwardCallClient(MsgType.MSG_RESPONSE, connId, this.id, method, callbackId, rspBytes));
  }

  private replyError(connId: string, method: string, callbackId: number, code: number, detail: string): void {
    const err = toBinary(ErrorCodeSchema, create(ErrorCodeSchema, { code, detail }));
    this.down.send(this._gateName, forwardCallClient(MsgType.MSG_RESPONSE, connId, this.id, method, callbackId, err));
  }
}
