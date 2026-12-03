// EnterService 基类：子类只实现 login/enterService，投递与记账由基类做。

import { describe, expect, it } from 'vitest';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';

import { EnterService, type LoginContext, type ServiceTarget } from './enter_service';
import { ClientRequestServiceSchema } from './gen/logic_logic_pb';
import { EnvelopeSchema, MsgType } from './gen/envelope_pb';
import { GateForwardClientRequestServiceSchema } from './gen/logic_gate_pb';
import { LoginSchema } from './gen/gate_pb';
import { createMemoryWorkQueue } from './workqueue';
import { createMemoryServiceState } from './service_state';
import { createLogicServer, type Transport } from './server';

const TARGETS: ServiceTarget[] = [
  { name: 'scene', node: 'n-scene', subject: 'svc.scene' },
  { name: 'guild', node: 'n-guild' }, // subject 默认 svc.guild
];

/** 业务侧的典型写法：认证 + 逐 service 扇出。 */
class DemoEnterService extends EnterService {
  constructor(private readonly reject = false) {
    super(TARGETS);
  }
  login(ctx: LoginContext): string | null {
    // content 是登录请求的原始字节（这里是 Login 的 protobuf）；业务自己决定怎么解。
    let token = '';
    try {
      token = fromBinary(LoginSchema, ctx.content).token;
    } catch {
      return null;
    }
    if (this.reject || token === '') return null;
    return `u-${token}`;
  }
  async enterService(userId: string, ctx: LoginContext): Promise<void> {
    for (const t of TARGETS) {
      await this.requestService(create(ClientRequestServiceSchema, {
        service: t.name, gate: ctx.gateName, connId: ctx.connId, userId, content: ctx.content,
      }));
    }
  }
}

/** 只挂运行时（不建 server）：`requestService` 的单元测试用。 */
function wire(es: EnterService) {
  const queue = createMemoryWorkQueue();
  const state = createMemoryServiceState();
  es.attach({ nodeId: 'n-enter', queue, state });
  return { queue, state, es };
}

/** 建一个入口节点，返回能往它注入帧的 feed。 */
function wireServer(es: EnterService) {
  const queue = createMemoryWorkQueue();
  const state = createMemoryServiceState();
  const sent: Uint8Array[] = [];
  let feed: ((b: Uint8Array) => void) | undefined;
  const transport: Transport = { send: (b) => sent.push(b), onData: (cb) => { feed = cb; } };
  const server = createLogicServer({
    gates: [{ name: 'g1', transport }],
    nodeId: 'n-enter',
    enterService: es,
    workQueue: queue,
    serviceState: state,
  });
  return { queue, state, sent, server, feed: (b: Uint8Array) => feed!(b) };
}

const loginEnvelope = (connId: string, token = 'tk') =>
  toBinary(EnvelopeSchema, create(EnvelopeSchema, {
    msgType: MsgType.MSG_REQUEST,
    method: 'gate.clientLogin',
    callbackId: 3,
    body: toBinary(GateForwardClientRequestServiceSchema, create(GateForwardClientRequestServiceSchema, {
      serviceName: 'n-enter', gateName: 'g1', connId,
      content: toBinary(LoginSchema, create(LoginSchema, { token })),
    })),
  }));

describe('EnterService 基类', () => {
  it('requestService：按 service 投到对应 subject，msgId=user:service:conn，并记进在线表', async () => {
    const es = new DemoEnterService();
    const { queue, state } = wire(es);
    await es.requestService(create(ClientRequestServiceSchema, {
      service: 'scene', gate: 'g1', connId: 'c1', userId: 'u1', content: new Uint8Array([7]),
    }));

    expect(queue.pending('svc.scene')).toBe(1);
    expect(queue.pendingMsgIds()).toEqual(['u1:scene:c1']);

    const map = await state.load('u1');
    expect(map).toEqual({ scene: { node: 'n-scene', seq: 1, gate: 'g1', conn: 'c1' } });

    // 投出去的是真正的 ClientRequestService
    const got: Uint8Array[] = [];
    queue.consume('svc.scene', 'n-scene', async (body) => { got.push(body); });
    await queue.deliver();
    const msg = fromBinary(ClientRequestServiceSchema, got[0]!);
    expect(msg).toMatchObject({ service: 'scene', gate: 'g1', connId: 'c1', userId: 'u1' });
    expect([...msg.content]).toEqual([7]);
  });

  it('没配进 targets 的 service：直接抛（配置错了不该静默丢）', async () => {
    const es = new DemoEnterService();
    wire(es);
    await expect(es.requestService(create(ClientRequestServiceSchema, {
      service: 'rank', gate: 'g1', connId: 'c1', userId: 'u1',
    }))).rejects.toThrow(/不认识 service/);
  });

  it('没挂到逻辑服上：抛错（而不是悄悄不投）', async () => {
    const es = new DemoEnterService();
    await expect(es.requestService(create(ClientRequestServiceSchema, {
      service: 'scene', gate: 'g1', connId: 'c1', userId: 'u1',
    }))).rejects.toThrow(/还没挂到逻辑服上/);
  });

  it('previousServices / forget：读旧集合、清空', async () => {
    const es = new DemoEnterService();
    const { state } = wire(es);
    await state.save('u1', { rank: { node: 'n-rank' } });
    expect(await es.previousServices('u1')).toEqual({ rank: { node: 'n-rank' } });

    await es.forget('u1');
    expect(await es.previousServices('u1')).toEqual({});
  });
});

describe('入口节点（createLogicServer + enterService）', () => {
  it('登录：认证 → 扇出；本地不建实体、不发 createPlayerEntity', async () => {
    const node = wireServer(new DemoEnterService());
    node.feed(loginEnvelope('c1'));
    await new Promise((r) => setTimeout(r, 0));

    expect(node.queue.pending('svc.scene')).toBe(1);
    expect(node.queue.pending('svc.guild')).toBe(1);
    expect((await node.state.load('u-tk')).scene.node).toBe('n-scene');
    // 入口节点不该自己发 createPlayerEntity（那是 service 节点的事）
    expect(node.sent.length).toBe(0);
    expect(node.server.stats.enterFannedOut).toBe(1);
    expect(node.server.stats.logins).toBe(0); // 实体由 service 建，入口节点不提前记
  });

  it('登录被拒：踢线（NOT_AUTHED），一条工作都不发', async () => {
    const node = wireServer(new DemoEnterService(true));
    node.feed(loginEnvelope('c1'));
    await new Promise((r) => setTimeout(r, 0));

    expect(node.queue.pending()).toBe(0);
    expect(node.server.stats.loginRejected).toBe(1);
    const down = fromBinary(EnvelopeSchema, node.sent[0]!);
    expect(down.method).toBe('hub.kickOffClient');
  });

  it('构造时缺 workQueue/serviceState：启动即报错', () => {
    expect(() => createLogicServer({
      gates: [{ name: 'g1', transport: { send: () => {}, onData: () => {} } }],
      nodeId: 'n-enter',
      enterService: new DemoEnterService(),
    })).toThrow(/workQueue 与 serviceState/);
  });
});
