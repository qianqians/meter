// svc:{userId}：整份 JSON 的读写、坏数据降级、TTL 透传。

import { describe, expect, it } from 'vitest';
import { createMemoryServiceState, createRedisServiceState, type ServiceMap } from './service_state';

describe('ServiceState（内存）', () => {
  it('整份覆盖写 + 按用户隔离 + remove', async () => {
    const st = createMemoryServiceState();
    const a: ServiceMap = { scene: { node: 'n1', seq: 2 }, guild: { node: 'n2' } };
    await st.save('u1', a);
    await st.save('u2', { rank: { node: 'n3' } });

    expect(await st.load('u1')).toEqual(a);
    expect(await st.load('u2')).toEqual({ rank: { node: 'n3' } });
    expect(await st.load('u3')).toEqual({});

    await st.save('u1', { scene: { node: 'n9' } }); // 覆盖，不是合并
    expect(await st.load('u1')).toEqual({ scene: { node: 'n9' } });

    await st.remove('u1');
    expect(await st.load('u1')).toEqual({});
  });

  it('load 返回副本：改它不会污染存储', async () => {
    const st = createMemoryServiceState();
    await st.save('u1', { scene: { node: 'n1' } });
    const m = await st.load('u1');
    m.scene.node = 'hacked';
    expect((await st.load('u1')).scene.node).toBe('n1');
  });
});

describe('ServiceState（Redis）', () => {
  function fakeCache(seed: Record<string, string> = {}) {
    const map = new Map(Object.entries(seed));
    const sets: Array<{ key: string; px: number }> = [];
    return {
      map,
      sets,
      cache: {
        async get(k: string) { return map.get(k) ?? null; },
        async set(k: string, v: string, o: { PX: number }) { sets.push({ key: k, px: o.PX }); map.set(k, v); return 'OK'; },
        async del(k: string) { map.delete(k); return 1; },
      },
    };
  }

  it('键是 svc:{user}，值是一整份 JSON，SET 带 PX（TTL 透传与覆盖）', async () => {
    const f = fakeCache();
    const st = createRedisServiceState(f.cache, { ttlMs: 90_000 });
    await st.save('u1', { scene: { node: 'n1' } });

    expect(f.map.get('svc:u1')).toBe(JSON.stringify({ scene: { node: 'n1' } }));
    expect(f.sets[0]).toEqual({ key: 'svc:u1', px: 90_000 });

    await st.save('u1', { scene: { node: 'n2' } }, { ttlMs: 5_000 });
    expect(f.sets[1]).toEqual({ key: 'svc:u1', px: 5_000 });
    expect((await st.load('u1')).scene.node).toBe('n2');
  });

  it('坏 JSON / 形状不对：当作没有记录，不抛异常', async () => {
    const bad = fakeCache({ 'svc:u1': '{not json', 'svc:u2': '[1,2]', 'svc:u3': '{"scene":{"node":""}}' });
    const st = createRedisServiceState(bad.cache);
    expect(await st.load('u1')).toEqual({});
    expect(await st.load('u2')).toEqual({});
    expect(await st.load('u3')).toEqual({}); // node 为空的条目被丢掉
  });

  it('自定义前缀 + remove', async () => {
    const f = fakeCache();
    const st = createRedisServiceState(f.cache, { keyPrefix: 'test:svc:' });
    await st.save('u1', { scene: { node: 'n1' } });
    expect(f.map.has('test:svc:u1')).toBe(true);
    await st.remove('u1');
    expect(f.map.has('test:svc:u1')).toBe(false);
  });
});
