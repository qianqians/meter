// Service 基类：每个 service 一条自己的队列，处理成功才 ack。

import { describe, expect, it } from 'vitest';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';

import { Service } from './service';
import { createMemoryWorkQueue } from './workqueue';
import { ClientRequestServiceSchema, type ClientRequestService } from './gen/logic_logic_pb';

class SceneService extends Service {
  readonly got: ClientRequestService[] = [];
  fail = false;
  constructor() {
    super('scene');
  }
  async onRequestService(req: ClientRequestService): Promise<void> {
    this.got.push(req);
    if (this.fail) throw new Error('建对象失败');
  }
}

/** 只测队列语义的用例用的空 host（不涉及建实体）。 */
const nullHost = {
  nodeId: 'n-scene',
  entityOfUser: () => undefined,
  entityOf: () => undefined,
  createPlayer: () => { throw new Error('本用例不建实体'); },
  kick: () => {},
};

const req = (over: Partial<{ service: string; userId: string; connId: string; gate: string }> = {}) =>
  create(ClientRequestServiceSchema, {
    service: 'scene', userId: 'u1', connId: 'c1', gate: 'g1',
    content: new Uint8Array([1, 2]),
    ...over,
  });

describe('Service 基类', () => {
  it('在自己的 subject 上消费；处理成功才 ack（队列清空）', async () => {
    const q = createMemoryWorkQueue();
    const svc = new SceneService();
    svc.attach({ nodeId: 'n-scene', queue: q, host: nullHost });

    await q.publish('svc.scene', toBinary(ClientRequestServiceSchema, req()), { msgId: 'u1:scene:c1' });
    expect(await q.deliver()).toBe(0);

    expect(svc.got.length).toBe(1);
    expect(svc.got[0]).toMatchObject({ service: 'scene', userId: 'u1', connId: 'c1', gate: 'g1' });
    expect([...svc.got[0]!.content]).toEqual([1, 2]);
    expect(q.pending('svc.scene')).toBe(0);
  });

  it('处理失败：不 ack，消息留着重投（重投成功后清空）', async () => {
    const q = createMemoryWorkQueue();
    const svc = new SceneService();
    svc.fail = true;
    svc.attach({ nodeId: 'n-scene', queue: q, host: nullHost });

    await q.publish('svc.scene', toBinary(ClientRequestServiceSchema, req()));
    expect(await q.deliver()).toBe(1);
    expect(q.pending('svc.scene')).toBe(1);

    svc.fail = false;
    expect(await q.deliver()).toBe(0);
    expect(svc.got.length).toBe(2); // 幂等由子类保证；基类只负责"没成功就重投"
  });

  it('队列是按 service 分的：guild 的消息不会进 scene 的队列', async () => {
    const q = createMemoryWorkQueue();
    const scene = new SceneService();
    scene.attach({ nodeId: 'n-scene', queue: q, host: nullHost });

    await q.publish('svc.guild', toBinary(ClientRequestServiceSchema, req({ service: 'guild' })));
    await q.deliver();
    expect(scene.got.length).toBe(0);
    expect(q.pending('svc.guild')).toBe(1); // 没有 consumers：消息留着等 guild 的节点
  });

  it('stop 之后不再消费（未 ack 的消息留在队列里）', async () => {
    const q = createMemoryWorkQueue();
    const svc = new SceneService();
    svc.attach({ nodeId: 'n-scene', queue: q, host: nullHost });
    await svc.stop();

    await q.publish('svc.scene', toBinary(ClientRequestServiceSchema, req()));
    await q.deliver();
    expect(svc.got.length).toBe(0);
    expect(q.pending('svc.scene')).toBe(1);
  });

  it('subject / durable 可覆盖（同 service 多节点共用 durable 才是一个队列组）', () => {
    class Rank extends Service {
      constructor() {
        super('rank', { subject: 'svc.rank.zone1', durable: 'rank-workers' });
      }
      onRequestService(): void {}
    }
    expect(new Rank().subject).toBe('svc.rank.zone1');
  });

  it('重复 attach 直接报错', () => {
    const q = createMemoryWorkQueue();
    const svc = new SceneService();
    svc.attach({ nodeId: 'n', queue: q, host: nullHost });
    expect(() => svc.attach({ nodeId: 'n', queue: q, host: nullHost })).toThrow(/已经挂过了/);
  });
});

// 闭环：EnterService.requestService → 该 service 自己的队列 → Service 处理
describe('EnterService ⇄ Service（内存队列闭环）', () => {
  it('requestService 投进的目标队列，正好被那个 service 收到', async () => {
    const { EnterService } = await import('./enter_service');
    const { createMemoryServiceState } = await import('./service_state');

    const q = createMemoryWorkQueue();
    const state = createMemoryServiceState();

    class Entry extends EnterService {
      constructor() { super([{ name: 'scene', node: 'n-scene' }]); }
      login(): string { return 'u1'; }
      async enterService(userId: string, ctx: { gateName: string; connId: string; content: Uint8Array }): Promise<void> {
        await this.requestService(create(ClientRequestServiceSchema, {
          service: 'scene', gate: ctx.gateName, connId: ctx.connId, userId, content: ctx.content,
        }));
      }
    }

    const entry = new Entry();
    entry.attach({ nodeId: 'n-enter', queue: q, state });

    const scene = new SceneService();
    scene.attach({ nodeId: 'n-scene', queue: q, host: nullHost });

    await entry.enterService('u1', { gateName: 'g1', connId: 'c1', content: new Uint8Array([9]) });
    expect(q.pending('svc.scene')).toBe(1);

    await q.deliver();
    expect(scene.got.length).toBe(1);
    expect(scene.got[0]).toMatchObject({ service: 'scene', userId: 'u1', connId: 'c1', gate: 'g1' });
    expect((await state.load('u1')).scene.node).toBe('n-scene');
  });
});

describe('队列命名（JetStream 规则）', () => {
  it('默认 subject = svc.{name}（可以带点），durable = svc_{name}（**不能**带点）', () => {
    class Rank extends Service {
      onRequestService(): void {}
    }
    const svc = new Rank('rank');
    expect(svc.subject).toBe('svc.rank');
    expect(svc.durable).toBe('svc_rank');
    expect(svc.durable).not.toContain('.'); // JetStream 消费者名不允许 `.`
  });
});

// 真实用法：service 收到请求 → 用 host 建/复用实体 → gate 收到 createPlayerEntity
describe('Service + 逻辑服：onRequestService 真的建实体', () => {
  class SceneSvc extends Service {
    constructor() { super('scene'); }
    async onRequestService(req: ClientRequestService): Promise<void> {
      // 幂等靠 `createPlayer` 自带的三条顶号规则：同 user+同 id 就 rebind，没有才建。
      // 队列重投同一条请求时，这里不需要额外判断。
      this.host.createPlayer({
        userId: req.userId, entityId: `e-${req.userId}`, entityType: 'player',
        gateName: req.gate, connId: req.connId, content: new Uint8Array([1]),
      });
    }
  }

  async function wire() {
    const { createLogicServer } = await import('./server');
    const { EnvelopeSchema } = await import('./gen/envelope_pb');
    const q = createMemoryWorkQueue();
    const sent: Uint8Array[] = [];
    const server = createLogicServer({
      gates: [{ name: 'g1', transport: { send: (b) => sent.push(b), onData: () => {} } }],
      nodeId: 'n-scene',
      workQueue: q,
      services: [new SceneSvc()],
    });
    const publish = (msgId: string, connId: string) =>
      q.publish('svc.scene', toBinary(ClientRequestServiceSchema, create(ClientRequestServiceSchema, {
        service: 'scene', gate: 'g1', connId, userId: 'u1', content: new Uint8Array([1]),
      })), { msgId });
    return { q, sent, server, publish, EnvelopeSchema };
  }

  it('建实体并发 createPlayerEntity；同一个请求再投一次是幂等 rebind', async () => {
    const { q, sent, server, publish, EnvelopeSchema } = await wire();

    await publish('u1:scene:c1', 'c1');
    expect(await q.deliver()).toBe(0);

    const e = server.entityOfUser('u1');
    expect(e?.connId).toBe('c1');
    const cp = sent
      .map((b) => fromBinary(EnvelopeSchema, b))
      .find((env) => env.method === 'hub.createPlayerEntity');
    expect(cp).toBeDefined();

    // 重投（ack 丢了 / ackWait 超时）：同一个 user → rebind，不重复建对象
    await publish('u1:scene:c2', 'c2');
    expect(await q.deliver()).toBe(0);
    expect(server.entityOfUser('u1')).toBe(e);
    expect(server.stats.rebinds).toBe(1); // 第二次是复用，不是新建
    expect(server.stats.logins).toBe(2);  // logins 计"登录次数"，rebinds 是其中复用的那部分
  });

  it('纯 service 节点收到登录：拒绝（登录应投给 EnterService）', async () => {
    const { createLogicServer } = await import('./server');
    const { EnvelopeSchema, MsgType } = await import('./gen/envelope_pb');
    const { GateForwardClientRequestServiceSchema } = await import('./gen/logic_gate_pb');
    const { LoginSchema } = await import('./gen/gate_pb');
    const q = createMemoryWorkQueue();
    const sent: Uint8Array[] = [];
    let feed: ((b: Uint8Array) => void) | undefined;
    const server = createLogicServer({
      gates: [{ name: 'g1', transport: { send: (b) => sent.push(b), onData: (cb) => { feed = cb; } } }],
      nodeId: 'n-scene',
      workQueue: q,
      services: [new SceneSvc()],
    });
    feed!(toBinary(EnvelopeSchema, create(EnvelopeSchema, {
      msgType: MsgType.MSG_REQUEST, method: 'gate.clientLogin', callbackId: 1,
      body: toBinary(GateForwardClientRequestServiceSchema, create(GateForwardClientRequestServiceSchema, {
        gateName: 'g1', connId: 'c1', content: toBinary(LoginSchema, create(LoginSchema, { token: 't' })),
      })),
    })));
    await new Promise((r) => setTimeout(r, 0));
    expect(server.stats.loginRejected).toBe(1);
    expect(fromBinary(EnvelopeSchema, sent[0]!).method).toBe('hub.kickOffClient');
  });
});
