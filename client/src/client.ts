// MeterClient：客户端会话状态机。
//
// 生命周期：connect → NotifyConnID → login（REQUEST）→ 拿 LoginResult{entity_id, resume_token}
// → 实体视图（createPlayer / createRemote / delete / refresh）+ 双向调用 → 掉线时
// **指数退避自动重连**（带旧 conn_id + resume_token；重连被拒或没 token 就退回完整 login）；
// 收到 KickOff 不重连（那是服务端的裁决，不是网络问题）。
//
// 心跳按 NotifyConnID 下发的建议间隔自动发（HeartBeat；回包只用于校时，不对外）。
//
// 与服务端 core 的三函数风格对称，但类型推断方向相反：调用方传 schema **值**，
// 编解码在 SDK 里完成——业务代码看不到信封与帧。

import { create, fromBinary, toBinary, type DescMessage, type MessageShape } from '@bufbuild/protobuf';

import { EnvelopeSchema, MsgType } from './gen/envelope_pb';
import { ClientUplinkSchema, HeartBeatSchema, LoginSchema, ReconnectSchema } from './gen/gate_pb';
import { CallEntitySchema, type CallEntity, type ErrorCode } from './gen/common_pb';
import {
  ClientDownlinkSchema,
  type ClientDownlink,
  type CreatePlayerEntity,
  type CreateRemoteEntity,
  type LoginResult,
  type NotifyConnID,
  type RefreshEntity,
} from './gen/client_pb';
import { decodeFrames, encodeFrame } from './frame';
import { backoffDelay, type BackoffOptions, type ClientTransport } from './transport';

export interface MeterClientOptions {
  /** wss://host:port/ws。 */
  url: string;
  /**
   * 传输工厂：每次连接调一次拿一个**新**通道（ws 的连接是一次性的，重连必须换新实例）。
   * Cocos 注入自己的 WebSocket 适配；Node 用 `./node.ts`。
   */
  transport: () => ClientTransport;
  /** 登录票据（业务语义，框架不解释）。 */
  token: string;
  /** 期望进入的服务器/分线 id。 */
  serverId?: string;
  /** 客户端版本与平台（灰度/日志用）。 */
  clientVer?: string;
  platform?: string;
  /** 调用超时（默认 5s）。 */
  callTimeoutMs?: number;
  /** 重连退避；`false` = 不自动重连（调用方自己管理）。 */
  reconnect?: BackoffOptions | false;
  /** 日志（默认静默）。 */
  log?: (msg: string) => void;
}

/** 实体视图（SDK 只记 id/type/最新 content；怎么渲染是业务的事）。 */
export interface EntityView {
  entityId: string;
  entityType: string;
  content: Uint8Array;
}

/** 事件与负载的类型表（`on('kickOff', (e) => e.code)` 这样拿类型）。 */
export interface ClientEventPayloads {
  /** NotifyConnID 到了。 */
  connected: NotifyConnID;
  /** 登录/重连成功。 */
  loggedIn: { result: LoginResult; resumed: boolean };
  /** 自己的实体（登录/重连时下发）。 */
  entityCreate: EntityView;
  /** 实体消失。 */
  entityDelete: string;
  /** 实体刷新。 */
  entityRefresh: EntityView;
  /** 组里别的实体出现。 */
  remoteCreate: EntityView;
  /** 被踢——**不会自动重连**。 */
  kickOff: ErrorCode | undefined;
  /** 解不开/被拒的下行，只用于上报。 */
  protocolError: ErrorCode | undefined;
  /** 掉线，第 N 次退避重连中。 */
  reconnecting: { attempt: number; delayMs: number };
  /** 服务端调客户端（要回包的 REQUEST 带 reply；NOTIFY 的 reply 为 undefined）。 */
  serverCall: { method: string; content: Uint8Array; reply: ServerCallReply | undefined };
  /** 连接彻底关闭（用户 close() / 被踢 / 放弃重连）。 */
  closed: undefined;
}

export type ClientEvent = keyof ClientEventPayloads;

type Handler = (payload: unknown) => void;

/** 服务端调客户端的应答（只有 REQUEST 才有；不回包的 NOTIFY 为 undefined）。 */
export type ServerCallReply = (content: Uint8Array) => void;

interface Pending {
  resolve: (body: Uint8Array) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class MeterClient {
  private readonly opts: MeterClientOptions & { callTimeoutMs: number };
  private readonly handlers = new Map<ClientEvent, Handler[]>();

  private transport: ClientTransport | undefined;
  private buf = new Uint8Array(0);
  private nextCallbackId = 1;
  private readonly pending = new Map<number, Pending>();

  /** 当前连接（NotifyConnID 下发）。 */
  private connId = '';
  /** 上一条连接：重连的 Reconnect.conn_id 要用**旧**值（新 conn_id 到达时保存）。 */
  private lastConnId = '';
  private suggestedHeartbeatMs = 30_000;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  /** 登录结果（resume_token 在这里，重连要用）。 */
  private loginResult: LoginResult | undefined;
  private loggedIn = false;
  private kicked = false;
  private userClosed = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  /** 实体视图（full_resync 时清空重建）。 */
  readonly entities = new Map<string, EntityView>();

  constructor(opts: MeterClientOptions) {
    this.opts = { callTimeoutMs: 5_000, ...opts };
  }

  // ---------------- 事件 ----------------

  on<K extends ClientEvent>(event: K, handler: (payload: ClientEventPayloads[K]) => void): void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler as Handler);
    this.handlers.set(event, list);
  }

  private emit<K extends ClientEvent>(event: K, payload: ClientEventPayloads[K]): void {
    for (const h of this.handlers.get(event) ?? []) h(payload);
  }

  // ---------------- 连接与登录 ----------------

  /** 建连 + 等 NotifyConnID + 登录（或重连）。resolve = 登录成功。 */
  async connect(): Promise<LoginResult> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void) => { if (!settled) { settled = true; fn(); } };
      const onConnected = (hello: NotifyConnID) => {
        this.emit('connected', hello);
        this.loginOrReconnect().then(resolve, (err) => settle(() => reject(err)));
      };
      const onFailed = (err: unknown) => {
        settle(() => reject(err instanceof Error ? err : new Error(String(err))));
      };

      this.transport = this.opts.transport();
      this.buf = new Uint8Array(0);
      this.transport.onOpen(() => { /* 等 NotifyConnID，第一条下行 */ });
      this.transport.onFailed(onFailed);
      this.transport.onData((bytes) => this.feed(bytes, onConnected));
      this.transport.onClose(() => this.onClosed());
      this.transport.open(this.opts.url);
    });
  }

  /** 首次连接用 login；重连（有 token + 旧 conn）先试 reconnect，被拒退回 login。 */
  private async loginOrReconnect(): Promise<LoginResult> {
    if (this.loginResult !== undefined && this.loginResult.resumeToken.length > 0 && this.lastConnId !== '') {
      const oldConn = this.lastConnId;
      const saved = this.loginResult;
      // 服务端的顺序是「先重发实体、后回结果」（与登录同构），所以视图必须在**发请求前**清空，
      // 不能等 full_resync 结果——那会把刚重发的 createPlayer 又清掉。
      this.entities.clear();
      try {
        const down = await this.requestDownlink('client.reconnect', toBinary(ClientUplinkSchema, create(ClientUplinkSchema, {
          body: { case: 'reconnect', value: create(ReconnectSchema, { connId: oldConn, resumeToken: saved.resumeToken }) },
        })));
        if (down.body?.case === 'reconnect') {
          this.loggedIn = true;
          this.startHeartbeat();
          this.emit('loggedIn', { result: saved, resumed: true });
          return saved;
        }
      } catch {
        this.opts.log?.('[client] 重连被拒（超窗/换节点），退回完整登录');
      }
    }
    return this.login();
  }

  /** 完整登录（login REQUEST → LoginResult）。 */
  async login(): Promise<LoginResult> {
    this.entities.clear();
    const down = await this.requestDownlink('client.login', toBinary(ClientUplinkSchema, create(ClientUplinkSchema, {
      body: { case: 'login', value: create(LoginSchema, {
        token: this.opts.token, serverId: this.opts.serverId ?? '',
        clientVer: this.opts.clientVer ?? '', platform: this.opts.platform ?? '',
      }) },
    })));
    if (down.body?.case !== 'login') throw new Error('登录回包不是 LoginResult');
    this.loginResult = down.body.value;
    this.loggedIn = true;
    this.startHeartbeat();
    this.emit('loggedIn', { result: this.loginResult, resumed: false });
    return this.loginResult;
  }

  // ---------------- 调用 ----------------

  /** 客户端 → 服务端实体调用（REQUEST + 配对 + 超时）。schema 值传参，回包类型自动推。 */
  async callEntity<R extends DescMessage>(
    entityId: string, method: string, content: Uint8Array, rspSchema: R,
  ): Promise<MessageShape<R>> {
    const bytes = await this.callEntityBytes(entityId, method, content);
    return fromBinary(rspSchema, bytes);
  }

  /** 不解包版本（内容不是 protobuf 消息时用）。回包取 ClientDownlink.call.content。 */
  async callEntityBytes(entityId: string, method: string, content: Uint8Array): Promise<Uint8Array> {
    const uplink = toBinary(ClientUplinkSchema, create(ClientUplinkSchema, {
      body: { case: 'call', value: create(CallEntitySchema, { entityId, content }) },
    }));
    const down = await this.requestDownlink(method, uplink);
    if (down.body?.case === 'call') return down.body.value.content;
    throw new Error(`调用 ${method} 的回包形状不对（${down.body?.case ?? '空'}）`);
  }

  /** NOTIFY 版（不等回包）。 */
  notifyEntity(entityId: string, method: string, content: Uint8Array): void {
    const uplink = toBinary(ClientUplinkSchema, create(ClientUplinkSchema, {
      body: { case: 'call', value: create(CallEntitySchema, { entityId, content }) },
    }));
    this.sendEnvelope(MsgType.MSG_NOTIFY, method, 0, uplink);
  }

  /** 客户端 → 服务端的低层装配（login/reconnect/调用共用：REQUEST + 配对 + 超时）。 */
  private requestUplink(method: string, body: Uint8Array): Promise<Uint8Array> {
    const callbackId = this.nextCallbackId++;
    if (this.nextCallbackId > 0xffffffff) this.nextCallbackId = 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(callbackId);
        reject(new Error(`调用 ${method} 超时（${this.opts.callTimeoutMs}ms）`));
      }, this.opts.callTimeoutMs);
      this.pending.set(callbackId, { resolve, reject, timer });
      this.sendEnvelope(MsgType.MSG_REQUEST, method, callbackId, body);
    });
  }

  /** requestUplink 的解包版：回包 body 就是 ClientDownlink（协议形状，见 client.proto）。 */
  private async requestDownlink(method: string, body: Uint8Array): Promise<ClientDownlink> {
    return fromBinary(ClientDownlinkSchema, await this.requestUplink(method, body));
  }

  /** 发一条信封（封帧 + 发字节）。 */
  private sendEnvelope(msgType: MsgType, method: string, callbackId: number, body: Uint8Array): void {
    const env = toBinary(EnvelopeSchema, create(EnvelopeSchema, { msgType, method, callbackId, body }));
    this.transport?.send(encodeFrame({
      flags: 0, ts: Date.now() & 0xffffffff, payload: env,
    }));
  }

  // ---------------- 心跳 ----------------

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const ms = Math.max(this.suggestedHeartbeatMs, 1000);
    this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), ms);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  private sendHeartbeat(): void {
    const body = toBinary(ClientUplinkSchema, create(ClientUplinkSchema, {
      body: { case: 'heartbeat', value: create(HeartBeatSchema, { clientTimeMs: BigInt(Date.now()) }) },
    }));
    // callback 0：gate 会按 NOTIFY 答校时包，这里不配对不等待
    this.sendEnvelope(MsgType.MSG_REQUEST, 'client.heartbeat', 0, body);
  }

  // ---------------- 下行 ----------------

  private feed(bytes: Uint8Array, onConnected: (hello: NotifyConnID) => void): void {
    const merged = new Uint8Array(this.buf.length + bytes.length);
    merged.set(this.buf); merged.set(bytes, this.buf.length);
    const consumed = decodeFrames(merged, (f) => {
      if (f.payload.length === 0) return; // 空帧 pong（保活）
      try {
        this.onEnvelope(fromBinary(EnvelopeSchema, f.payload), onConnected);
      } catch {
        this.emit('protocolError', undefined);
      }
    });
    this.buf = merged.slice(consumed);
  }

  private onEnvelope(env: ReturnType<typeof fromBinary<typeof EnvelopeSchema>>, onConnected: (hello: NotifyConnID) => void): void {
    // 先配对回包（login/reconnect/调用共用 REQUEST→RESPONSE 机制）
    if (env.msgType === MsgType.MSG_RESPONSE && env.callbackId > 0) {
      const p = this.pending.get(env.callbackId);
      if (p) {
        this.pending.delete(env.callbackId);
        clearTimeout(p.timer);
        if (env.status === 0) p.resolve(env.body);
        else p.reject(new Error(`请求 ${env.method} 失败 status=${env.status}`));
      }
      return;
    }

    const down = fromBinary(ClientDownlinkSchema, env.body);
    this.onDownlink(env, down.body, onConnected);
  }

  private onDownlink(
    env: ReturnType<typeof fromBinary<typeof EnvelopeSchema>>,
    body: ClientDownlink['body'] | undefined,
    onConnected: (hello: NotifyConnID) => void,
  ): void {
    if (body?.case === undefined) return;
    switch (body.case) {
      case 'connId':
        this.lastConnId = this.connId;
        this.connId = body.value.connId;
        this.suggestedHeartbeatMs = body.value.heartbeatMs || 30_000;
        this.reconnectAttempt = 0;
        onConnected(body.value);
        return;
      case 'createPlayer':
        this.upsertEntity(body.value, 'entityCreate');
        return;
      case 'createRemote':
        this.upsertEntity(body.value, 'remoteCreate');
        return;
      case 'refresh':
        this.upsertEntity(body.value, 'entityRefresh');
        return;
      case 'delete':
        this.entities.delete(body.value.entityId);
        this.emit('entityDelete', body.value.entityId);
        return;
      case 'kickOff':
        this.kicked = true;
        this.stopHeartbeat();
        this.emit('kickOff', body.value.error);
        this.transport?.close();
        return;
      case 'call': {
        // 服务端调客户端：REQUEST 带配对号（要回包）；NOTIFY 不带
        const call = body.value as CallEntity;
        const reply: ServerCallReply | undefined = env.msgType === MsgType.MSG_REQUEST && env.callbackId > 0
          ? (content) => {
              const uplink = toBinary(ClientUplinkSchema, create(ClientUplinkSchema, {
                body: { case: 'call', value: create(CallEntitySchema, { entityId: call.entityId, content }) },
              }));
              this.sendEnvelope(MsgType.MSG_RESPONSE, env.method, env.callbackId, uplink);
            }
          : undefined;
        this.emit('serverCall', { method: env.method, content: call.content, reply });
        return;
      }
      case 'error': // NotifyError（下行 oneof 的字段名是 error）
        this.emit('protocolError', body.value.error);
        return;
      case 'global': {
        // 全服广播（CallGlobal）：与 call NOTIFY 同语义，但消息形状不同（没有 entity_id）
        this.emit('serverCall', { method: env.method, content: body.value.content, reply: undefined });
        return;
      }
      case 'notice': // ServerNotice：纯展示文本，业务自己监听不到就丢弃
        return;
      default:
        return;
    }
  }

  private upsertEntity(m: CreatePlayerEntity | CreateRemoteEntity | RefreshEntity, event: ClientEvent): void {
    const view: EntityView = { entityId: m.entityId, entityType: m.entityType, content: m.content };
    this.entities.set(view.entityId, view);
    this.emit(event, view);
  }

  // ---------------- 掉线与重连 ----------------

  private onClosed(): void {
    this.stopHeartbeat();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('连接已断开'));
    }
    this.pending.clear();
    this.loggedIn = false;

    // 从没登录成功过（首次连接失败）：不算“掉线”，交给 connect() 的调用方
    if (this.userClosed || this.kicked || this.opts.reconnect === false || this.loginResult === undefined) {
      this.emit('closed', undefined);
      return;
    }
    const backoff = this.opts.reconnect === undefined ? {} : this.opts.reconnect;
    const delay = backoffDelay(this.reconnectAttempt, backoff);
    this.emit('reconnecting', { attempt: this.reconnectAttempt, delayMs: delay });
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => { void this.reconnect(); }, delay);
  }

  private async reconnect(): Promise<void> {
    try {
      await this.connect();
      this.opts.log?.(`[client] 重连成功（第 ${this.reconnectAttempt} 次）`);
    } catch (err) {
      this.opts.log?.(`[client] 重连失败: ${err instanceof Error ? err.message : String(err)}`);
      // connect() 失败走 onFailed（onClose 不一定触发），手动进入下一轮退避
      this.onClosed();
    }
  }

  /** 模拟网络掉线（测试/诊断用）：走自动重连路径，与用户主动 close() 不同。 */
  simulateDrop(): void {
    this.transport?.drop?.();
  }

  /** 主动关闭（不重连）。 */
  close(): void {
    this.userClosed = true;
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer);
    this.stopHeartbeat();
    this.transport?.close();
  }

  get isConnected(): boolean { return this.loggedIn; }
  get currentConnId(): string { return this.connId; }
}
