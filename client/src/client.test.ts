// SDK 状态机测试：假 transport（字节进字节出），验证的是协议行为——
// 握手 → 登录 → 视图 → 双向调用 → 掉线退避重连 → KickOff 不重连。
// 真链路（真 gate + WSS）在 core/scripts/e2e.ts，那里用 SDK 当真实客户端。

import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { describe, expect, it, vi } from 'vitest';

import { EnvelopeSchema, MsgType } from './gen/envelope_pb';
import { ClientUplinkSchema } from './gen/gate_pb';
import { CallEntitySchema, ErrorCodeSchema } from './gen/common_pb';
import {
  ClientDownlinkSchema, NotifyConnIDSchema, LoginResultSchema, ReconnectResultSchema,
  RefreshEntitySchema, CreateRemoteEntitySchema, DeleteEntitySchema, KickOffSchema,
  CreatePlayerEntitySchema,
} from './gen/client_pb';
import { MeterClient } from './client';
import { encodeFrame, decodeFrames } from './frame';
import type { ClientTransport } from './transport';

/** 假连接：send 进来的字节解帧存起来；测试用它拼下行。 */
class FakeLink {
  sent: Uint8Array[] = [];
  private dataCb: ((bytes: Uint8Array) => void) | undefined;
  private closeCb: (() => void) | undefined;
  closedByUser = false;

  transport = (): ClientTransport => ({
    open: () => {},
    send: (bytes) => { this.sent.push(bytes); },
    onOpen: () => {},
    onData: (cb) => { this.dataCb = cb; },
    onClose: (cb) => { this.closeCb = cb; },
    onFailed: () => {},
    close: () => { this.closedByUser = true; },
  });

  /** 最后一条上行解出的 (envelope, uplink)。 */
  lastUplink(): { env: ReturnType<typeof fromBinary<typeof EnvelopeSchema>>; up: ReturnType<typeof fromBinary<typeof ClientUplinkSchema>> } {
    const bytes = this.sent[this.sent.length - 1]!;
    let env: ReturnType<typeof fromBinary<typeof EnvelopeSchema>> | undefined;
    decodeFrames(bytes, (f) => {
      env = fromBinary(EnvelopeSchema, f.payload);
    });
    if (!env) throw new Error('没有上行');
    const up = fromBinary(ClientUplinkSchema, env.body);
    return { env, up };
  }

  /** 喂一条下行。 */
  push(down: ReturnType<typeof create<typeof ClientDownlinkSchema>>, opts: { method?: string; msgType?: MsgType; callbackId?: number; status?: number } = {}): void {
    this.dataCb?.(encodeFrame({
      flags: 0, ts: 0,
      payload: toBinary(EnvelopeSchema, create(EnvelopeSchema, {
        msgType: opts.msgType ?? MsgType.MSG_NOTIFY,
        method: opts.method ?? '',
        callbackId: opts.callbackId ?? 0,
        status: opts.status ?? 0,
        body: toBinary(ClientDownlinkSchema, down),
      })),
    }));
  }

  /** 模拟掉线（非用户关闭）。 */
  drop(): void {
    this.closeCb?.();
  }
}

const newClient = (link: FakeLink, extra: Partial<ConstructorParameters<typeof MeterClient>[0]> = {}) => {
  const c = new MeterClient({
    url: 'wss://x/ws', transport: link.transport, token: 'tk', callTimeoutMs: 200,
    ...extra,
  });
  return c;
};

/** 标准握手 + 登录。 */
async function handshakeAndLogin(link: FakeLink, c: MeterClient, token = 87): Promise<void> {
  const p = c.connect();
  link.push(create(ClientDownlinkSchema, { body: { case: 'connId', value: create(NotifyConnIDSchema, { connId: 'c-1', protoVer: 1, heartbeatMs: 60_000, maxFrameBytes: 1 << 20 }) } }));
  // 客户端此时应发出 login REQUEST
  const loginP = p;
  link.push(create(ClientDownlinkSchema, { body: { case: 'login', value: create(LoginResultSchema, { userId: 'u1', entityId: 'e1', resumeToken: new Uint8Array(token) }) } }),
    { method: 'client.login', msgType: MsgType.MSG_RESPONSE, callbackId: 1 });
  // 先发实体再发结果（协议顺序）：本测例里实体在 connect resolve 之前推
  link.push(create(ClientDownlinkSchema, { body: { case: 'createPlayer', value: create(CreatePlayerEntitySchema, { entityId: 'e1', entityType: 'player' }) } }));
  await loginP;
}

describe('握手与登录', () => {
  it('NotifyConnID → login REQUEST → LoginResult + 实体视图', async () => {
    const link = new FakeLink();
    const created: string[] = [];
    const c = newClient(link);
    c.on('entityCreate', (v) => created.push(v.entityId));

    const p = c.connect();
    link.push(create(ClientDownlinkSchema, { body: { case: 'connId', value: create(NotifyConnIDSchema, { connId: 'c-9', protoVer: 1 }) } }));
    const { env, up } = link.lastUplink();
    expect(env.msgType).toBe(MsgType.MSG_REQUEST);
    expect(env.method).toBe('client.login');
    expect(up.body?.case).toBe('login');
    if (up.body?.case === 'login') expect(up.body.value.token).toBe('tk');

    link.push(create(ClientDownlinkSchema, { body: { case: 'createPlayer', value: create(CreatePlayerEntitySchema, { entityId: 'e1', entityType: 'player' }) } }));
    link.push(create(ClientDownlinkSchema, { body: { case: 'login', value: create(LoginResultSchema, { userId: 'u1', entityId: 'e1', resumeToken: new Uint8Array(8) }) } }),
      { method: 'client.login', msgType: MsgType.MSG_RESPONSE, callbackId: 1 });
    const result = await p;

    expect(result.userId).toBe('u1');
    expect(c.currentConnId).toBe('c-9');
    expect(c.entities.get('e1')?.entityType).toBe('player');
    expect(created).toEqual(['e1']);
    c.close();
  });
});

describe('调用', () => {
  it('callEntity：REQUEST + callback 配对 + 超时', async () => {
    const link = new FakeLink();
    const c = newClient(link);
    await handshakeAndLogin(link, c);

    const rsp = c.callEntityBytes('e1', 'entity.attack', new Uint8Array([1]));
    const { env, up } = link.lastUplink();
    expect(env.method).toBe('entity.attack');
    expect(up.body?.case).toBe('call');
    if (up.body?.case === 'call') expect(up.body.value.entityId).toBe('e1');

    link.push(create(ClientDownlinkSchema, { body: { case: 'call', value: create(CallEntitySchema, { entityId: 'e1', content: new Uint8Array([9]) }) } }),
      { method: 'entity.attack', msgType: MsgType.MSG_RESPONSE, callbackId: env.callbackId });
    expect((await rsp).length).toBe(1);

    // 超时
    await expect(c.callEntityBytes('e1', 'entity.slow', new Uint8Array())).rejects.toThrow(/超时/);
    c.close();
  });

  it('服务端调客户端：NOTIFY 无 reply，REQUEST 有 reply 且原样回配对号', async () => {
    const link = new FakeLink();
    const c = newClient(link);
    await handshakeAndLogin(link, c);
    const calls: Array<{ method: string; reply?: (b: Uint8Array) => void }> = [];
    c.on('serverCall', (p) => calls.push(p));

    link.push(create(ClientDownlinkSchema, { body: { case: 'call', value: create(CallEntitySchema, { entityId: 'e1', content: new Uint8Array([7]) }) } }),
      { method: 'entity.query', msgType: MsgType.MSG_REQUEST, callbackId: 33 });
    expect(calls[0]?.method).toBe('entity.query');
    expect(calls[0]?.reply).toBeDefined();
    calls[0]?.reply?.(new Uint8Array([5]));
    const { env, up } = link.lastUplink();
    expect(env.msgType).toBe(MsgType.MSG_RESPONSE);
    expect(env.callbackId).toBe(33);
    expect(up.body?.case).toBe('call');
    if (up.body?.case === 'call') expect(up.body.value.entityId).toBe('e1');

    link.push(create(ClientDownlinkSchema, { body: { case: 'call', value: create(CallEntitySchema, { entityId: 'e1' }) } }),
      { method: 'scene.tick', msgType: MsgType.MSG_NOTIFY });
    expect(calls[1]?.reply).toBeUndefined();
    c.close();
  });
});

describe('视图同步', () => {
  it('createRemote / refresh / delete 维护 entities 表', async () => {
    const link = new FakeLink();
    const c = newClient(link);
    await handshakeAndLogin(link, c);

    link.push(create(ClientDownlinkSchema, { body: { case: 'createRemote', value: create(CreateRemoteEntitySchema, { entityId: 'm1', entityType: 'monster', content: new Uint8Array([1]) }) } }));
    expect(c.entities.get('m1')?.entityType).toBe('monster');
    link.push(create(ClientDownlinkSchema, { body: { case: 'refresh', value: create(RefreshEntitySchema, { entityId: 'm1', entityType: 'monster', content: new Uint8Array([2]) }) } }));
    expect(c.entities.get('m1')?.content[0]).toBe(2);
    link.push(create(ClientDownlinkSchema, { body: { case: 'delete', value: create(DeleteEntitySchema, { entityId: 'm1' }) } }));
    expect(c.entities.has('m1')).toBe(false);
    c.close();
  });
});

describe('掉线重连', () => {
  it('掉线 → 退避 → 新连接发 Reconnect{旧conn, token} → full_resync 清空视图', async () => {
    const link = new FakeLink();
    const c = newClient(link, { reconnect: { initialMs: 1 } });
    await handshakeAndLogin(link, c);
    link.push(create(ClientDownlinkSchema, { body: { case: 'createRemote', value: create(CreateRemoteEntitySchema, { entityId: 'm1', entityType: 'monster' }) } }));
    expect(c.entities.size).toBe(2);

    link.drop();
    await new Promise((r) => setTimeout(r, 5)); // initialMs=1 → 立刻重连（等新连接的 NotifyConnID）
    link.push(create(ClientDownlinkSchema, { body: { case: 'connId', value: create(NotifyConnIDSchema, { connId: 'c-2', protoVer: 1 }) } }));
    await new Promise((r) => setTimeout(r, 5));

    // 新连接上发的是 Reconnect REQUEST（带旧 conn + token）
    const { up } = link.lastUplink();
    expect(up.body?.case).toBe('reconnect');
    if (up.body?.case === 'reconnect') {
      expect(up.body.value.connId).toBe('c-1');
      expect(up.body.value.resumeToken.length).toBe(87);
    }

    // 先实体（重发），后结果（full_resync=true）
    link.push(create(ClientDownlinkSchema, { body: { case: 'createPlayer', value: create(CreatePlayerEntitySchema, { entityId: 'e1', entityType: 'player' }) } }));
    link.push(create(ClientDownlinkSchema, { body: { case: 'reconnect', value: create(ReconnectResultSchema, { connId: 'c-2', fullResync: true }) } }),
      { method: 'client.reconnect', msgType: MsgType.MSG_RESPONSE, callbackId: 2 });
    await new Promise((r) => setTimeout(r, 5));
    expect(c.isConnected).toBe(true);
    // full_resync：掉线前的 remote 实体没了，只有重发的自己
    expect(c.entities.size).toBe(1);
    expect(c.entities.has('e1')).toBe(true);
    c.close();
  });

  it('重连被拒（超窗）→ 退回完整 login', async () => {
    const link = new FakeLink();
    const c = newClient(link, { reconnect: { initialMs: 1 } });
    await handshakeAndLogin(link, c);
    link.drop();
    await new Promise((r) => setTimeout(r, 5));

    // 新连接 + 重连 REQUEST
    link.push(create(ClientDownlinkSchema, { body: { case: 'connId', value: create(NotifyConnIDSchema, { connId: 'c-2', protoVer: 1 }) } }));
    await new Promise((r) => setTimeout(r, 5));
    // 服务端拒绝重连：status ≠ 0（空 body）
    link.push(create(ClientDownlinkSchema, { body: { case: 'reconnect', value: create(ReconnectResultSchema, {}) } }),
      { method: 'client.reconnect', msgType: MsgType.MSG_RESPONSE, callbackId: 2, status: 3 });
    await new Promise((r) => setTimeout(r, 5));
    // 退回 login REQUEST
    const { env, up } = link.lastUplink();
    expect(env.method).toBe('client.login');
    expect(up.body?.case).toBe('login');
    c.close();
  });

  it('KickOff：不重连', async () => {
    const link = new FakeLink();
    const c = newClient(link, { reconnect: { initialMs: 1 } });
    const kicked: unknown[] = [];
    c.on('kickOff', (e) => kicked.push(e));
    await handshakeAndLogin(link, c);

    link.push(create(ClientDownlinkSchema, { body: { case: 'kickOff', value: create(KickOffSchema, { error: create(ErrorCodeSchema, { code: 4, detail: '顶号' }) }) } }));
    expect(kicked).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 10));
    // 不应有新的上行（重连没发生）
    const before = link.sent.length;
    await new Promise((r) => setTimeout(r, 10));
    expect(link.sent.length).toBe(before);
  });

  it('心跳：按建议间隔自动发 HeartBeat', async () => {
    const link = new FakeLink();
    vi.useFakeTimers();
    try {
      const c = newClient(link);
      const p = c.connect();
      link.push(create(ClientDownlinkSchema, { body: { case: 'connId', value: create(NotifyConnIDSchema, { connId: 'c-1', protoVer: 1, heartbeatMs: 1000 }) } }));
      link.push(create(ClientDownlinkSchema, { body: { case: 'login', value: create(LoginResultSchema, { userId: 'u1', entityId: 'e1' }) } }),
        { method: 'client.login', msgType: MsgType.MSG_RESPONSE, callbackId: 1 });
      await p;

      const before = link.sent.length;
      vi.advanceTimersByTime(2100);
      const beats = link.sent.slice(before).filter((b) => {
        let m = '';
        decodeFrames(b, (f) => { m = fromBinary(EnvelopeSchema, f.payload).method; });
        return m === 'client.heartbeat';
      });
      expect(beats.length).toBeGreaterThanOrEqual(2);
      const { up } = link.lastUplink();
      expect(up.body?.case).toBe('heartbeat');
      c.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
