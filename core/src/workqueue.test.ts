// 至少一次投递的契约：成功才删、失败留着重投、msgId 去重、stop 后不再消费。

import { describe, expect, it, vi } from 'vitest';
import { createMemoryWorkQueue, startMemoryWorkQueuePump } from './workqueue';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

describe('WorkQueue（内存，语义同 JetStream）', () => {
  it('handler 成功 → 消息删除；失败 → 留在队列里等重投', async () => {
    const q = createMemoryWorkQueue();
    const seen: string[] = [];
    let fail = true;
    q.consume('svc.scene', 'node-1', async (body) => {
      seen.push(dec(body));
      if (fail) throw new Error('还没建好');
    });

    await q.publish('svc.scene', enc('u1'));
    expect(await q.deliver()).toBe(1); // 失败：仍待投
    expect(seen).toEqual(['u1']);

    fail = false;
    expect(await q.deliver()).toBe(0); // 重投后成功：队列清空
    expect(seen).toEqual(['u1', 'u1']);
    await q.close();
  });

  it('msgId 去重：同一条工作重复发布只处理一次（投递前）', async () => {
    const q = createMemoryWorkQueue();
    await q.publish('svc.scene', enc('first'), { msgId: 'u1:scene:c1' });
    await q.publish('svc.scene', enc('dup'), { msgId: 'u1:scene:c1' }); // 重复
    await q.publish('svc.scene', enc('other'), { msgId: 'u1:guild:c1' });

    expect(q.pending('svc.scene')).toBe(2);
    const got: string[] = [];
    q.consume('svc.scene', 'node-1', async (b) => { got.push(dec(b)); });
    await q.deliver();
    expect(got).toEqual(['first', 'other']);
  });

  it('一个 msgId 处理成功后才允许再次发布同一条', async () => {
    const q = createMemoryWorkQueue();
    const got: string[] = [];
    q.consume('svc.scene', 'node-1', async (b) => { got.push(dec(b)); });

    await q.publish('svc.scene', enc('take-1'), { msgId: 'm1' });
    await q.deliver();
    await q.publish('svc.scene', enc('take-2'), { msgId: 'm1' }); // 上一条已 ack：允许
    await q.deliver();
    expect(got).toEqual(['take-1', 'take-2']);
  });

  it('不同 subject 互不串台；stop 后不再投给它', async () => {
    const q = createMemoryWorkQueue();
    const scene: string[] = [];
    const guild: string[] = [];
    const c1 = q.consume('svc.scene', 'node-1', async (b) => { scene.push(dec(b)); });
    q.consume('svc.guild', 'node-2', async (b) => { guild.push(dec(b)); });

    await q.publish('svc.scene', enc('s1'));
    await q.publish('svc.guild', enc('g1'));
    await q.deliver();
    expect(scene).toEqual(['s1']);
    expect(guild).toEqual(['g1']);

    await c1.stop();
    await q.publish('svc.scene', enc('s2'));
    await q.deliver();
    expect(scene).toEqual(['s1']);        // 停掉的消费者不再收
    expect(q.pending('svc.scene')).toBe(1); // 消息还在队列里，等下一个消费者
    await q.close();
  });

  it('handler 里再发布：这一轮不投，下一轮投（不递归）', async () => {
    const q = createMemoryWorkQueue();
    const got: string[] = [];
    q.consume('svc.scene', 'node-1', async (b) => {
      got.push(dec(b));
      if (dec(b) === 'a') await q.publish('svc.scene', enc('b'));
    });
    await q.publish('svc.scene', enc('a'));
    await q.deliver();
    expect(got).toEqual(['a']);
    await q.deliver();
    expect(got).toEqual(['a', 'b']);
  });

  it('pendingMsgIds 只留在队列里的那些', async () => {
    const q = createMemoryWorkQueue();
    await q.publish('s', enc('x'), { msgId: 'id-1' });
    await q.publish('s', enc('y'));
    expect(q.pendingMsgIds()).toEqual(['id-1']);
    q.consume('s', 'd', async () => {});
    await q.deliver();
    expect(q.pendingMsgIds()).toEqual([]);
  });
});

describe('内存队列投递泵（单节点进程用）', () => {
  it('自动投递；stop 后不再投，未 ack 的消息留在队列里', async () => {
    const q = createMemoryWorkQueue();
    const seen: string[] = [];
    q.consume('svc.scene', 'n1', async (body) => {
      seen.push(dec(body));
    });

    await q.publish('svc.scene', enc('u1'));
    const stop = startMemoryWorkQueuePump(q, 5);
    await vi.waitFor(() => expect(seen).toEqual(['u1']), { timeout: 1000, interval: 5 });

    stop();
    await q.publish('svc.scene', enc('u2'));
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toEqual(['u1']);
    expect(q.pending()).toBe(1);
    await q.close();
  });
});
