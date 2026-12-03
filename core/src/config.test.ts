// config：与 gate 同款的三条纪律都要有测试——默认值可用、注释键被剥、Dump 能读回。

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { defaultConfig, dumpConfig, loadConfig, validateConfig } from './config';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) { /* tmpdir 由系统清理 */ }
});

function write(body: string): string {
  const d = mkdtempSync(join(tmpdir(), 'core-config-'));
  dirs.push(d);
  const p = join(d, 'logic.json');
  writeFileSync(p, body, 'utf8');
  return p;
}

describe('defaultConfig / validate', () => {
  it('默认值可校验，但 gates 为空——入口必须显式配 gate', () => {
    const cfg = defaultConfig();
    expect(() => validateConfig(cfg)).toThrow(/gates/);
    cfg.gates.push({ host: '127.0.0.1', port: 9002 });
    expect(() => validateConfig(cfg)).not.toThrow();
  });

  it('storage.enabled=true 需要 PG 与 Redis 连接串', () => {
    const cfg = defaultConfig();
    cfg.gates.push({ host: '127.0.0.1', port: 9002 });
    cfg.storage.enabled = true;
    cfg.storage.pgUrl = '';
    expect(() => validateConfig(cfg)).toThrow(/pg_url/);
    cfg.storage.pgUrl = 'postgres://x';
    cfg.storage.redisUrl = '';
    expect(() => validateConfig(cfg)).toThrow(/redis_url/);
  });

  it('graceMs 不能为负', () => {
    const cfg = defaultConfig();
    cfg.gates.push({ host: 'h', port: 1 });
    cfg.session.graceMs = -1;
    expect(() => validateConfig(cfg)).toThrow(/graceMs/);
  });
});

describe('loadConfig', () => {
  it('覆盖 + 未写字段保持默认（深合并）', async () => {
    const p = write(JSON.stringify({
      node: { id: 'n-1' },
      gates: [{ host: '10.0.0.5', port: 9002 }],
      session: { graceMs: 5000 },
      storage: { cache: { ttlMs: 60000 } },
    }));
    const cfg = await loadConfig(p);
    expect(cfg.node.id).toBe('n-1');
    expect(cfg.gates).toEqual([{ host: '10.0.0.5', port: 9002 }]);
    expect(cfg.session.graceMs).toBe(5000);
    expect(cfg.storage.cache.ttlMs).toBe(60000);
    // 未写的保持默认
    expect(cfg.storage.flush).toEqual(defaultConfig().storage.flush);
    expect(cfg.storage.enabled).toBe(false);
  });

  it('注释键（`//` 前缀）被剥掉，不影响解析', async () => {
    const p = write(`{
      "//": "整段注释",
      "gates": [{ "//host": "注释", "host": "h", "port": 2 }],
      "session": { "//graceMs": "宽限期", "graceMs": 1000 }
    }`);
    const cfg = await loadConfig(p);
    expect(cfg.gates[0]).toEqual({ host: 'h', port: 2 });
    expect(cfg.session.graceMs).toBe(1000);
  });

  it('gates 为空报错（进程必须显式连 gate）', async () => {
    const p = write('{}');
    await expect(loadConfig(p)).rejects.toThrow(/gates/);
  });

  it('非法 JSON 报错', async () => {
    const p = write('{oops}');
    await expect(loadConfig(p)).rejects.toThrow();
  });
});

describe('dumpConfig', () => {
  it('输出带注释键，且能被 loadConfig 读回（往返）', async () => {
    const cfg = defaultConfig();
    cfg.gates.push({ host: '127.0.0.1', port: 9002 });
    cfg.node.id = 'n-roundtrip';
    cfg.session.graceMs = 12345;

    const out = dumpConfig(cfg);
    expect(out).toContain('"//gates"');
    expect(out).toContain('"//graceMs"');

    const back = await loadConfig(write(out));
    expect(back.node.id).toBe('n-roundtrip');
    expect(back.gates).toEqual([{ host: '127.0.0.1', port: 9002 }]);
    expect(back.session.graceMs).toBe(12345);
    expect(back.storage).toEqual(cfg.storage);
  });
});

describe('workQueue（JetStream / 内存）', () => {
  it('默认关：内存队列，参数有可用默认值', () => {
    const cfg = defaultConfig();
    expect(cfg.workQueue).toMatchObject({
      enabled: false,
      stream: 'METER_SVC',
      subjects: ['svc.>'],
      ackWaitMs: 30_000,
      maxDeliver: -1,
    });
  });

  it('enabled=true 时：url / stream / subjects / ackWaitMs / maxDeliver 都要合法', () => {
    const base = () => {
      const cfg = defaultConfig();
      cfg.gates.push({ host: 'h', port: 1 });
      cfg.workQueue.enabled = true;
      return cfg;
    };

    let cfg = base();
    cfg.workQueue.url = '';
    expect(() => validateConfig(cfg)).toThrow(/url/);

    cfg = base();
    cfg.workQueue.stream = 'has.dot'; // JetStream stream 名不允许点
    expect(() => validateConfig(cfg)).toThrow(/stream/);

    cfg = base();
    cfg.workQueue.subjects = [''];
    expect(() => validateConfig(cfg)).toThrow(/subjects/);

    cfg = base();
    cfg.workQueue.ackWaitMs = 0;
    expect(() => validateConfig(cfg)).toThrow(/ackWaitMs/);

    cfg = base();
    cfg.workQueue.maxDeliver = 0; // 0 次 = 永远投不出去
    expect(() => validateConfig(cfg)).toThrow(/maxDeliver/);

    expect(() => validateConfig(base())).not.toThrow();
  });

  it('dump 带 workQueue 段（含注释键），且能读回', async () => {
    const cfg = defaultConfig();
    cfg.gates.push({ host: '127.0.0.1', port: 9002 });
    cfg.workQueue.enabled = true;
    cfg.workQueue.stream = 'SVC_TEST';
    cfg.workQueue.ackWaitMs = 5_000;
    cfg.workQueue.maxDeliver = 3;

    const out = dumpConfig(cfg);
    expect(out).toContain('"//ackWaitMs"');
    expect(out).toContain('"stream": "SVC_TEST"');

    const back = await loadConfig(write(out));
    expect(back.workQueue).toEqual(cfg.workQueue);
  });
});

describe('timers', () => {
  const withGate = () => {
    const cfg = defaultConfig();
    cfg.gates.push({ host: '127.0.0.1', port: 9002 });
    return cfg;
  };

  it('默认开：100ms 轮询、空时区（= 进程本地时区）', () => {
    const cfg = defaultConfig();
    expect(cfg.timers).toEqual({ enabled: true, tickMs: 100, timeZone: '' });
  });

  it('tickMs 越界、非法 IANA 时区都在启动时报错', () => {
    let cfg = withGate();
    cfg.timers.tickMs = 0;
    expect(() => validateConfig(cfg)).toThrow(/tickMs/);

    cfg = withGate();
    cfg.timers.tickMs = 60_001;
    expect(() => validateConfig(cfg)).toThrow(/tickMs/);

    cfg = withGate();
    cfg.timers.timeZone = 'Mars/Olympus';
    expect(() => validateConfig(cfg)).toThrow(/timeZone/);

    cfg = withGate();
    cfg.timers.timeZone = 'Asia/Shanghai';
    expect(() => validateConfig(cfg)).not.toThrow();
  });

  it('dump 带 timers 段（含注释键），且能读回', async () => {
    const cfg = withGate();
    cfg.timers.enabled = false;
    cfg.timers.tickMs = 250;
    cfg.timers.timeZone = 'Asia/Shanghai';

    const out = dumpConfig(cfg);
    expect(out).toContain('"//timeZone"');

    const back = await loadConfig(write(out));
    expect(back.timers).toEqual({ enabled: false, tickMs: 250, timeZone: 'Asia/Shanghai' });
  });
});

describe('demo.mode', () => {
  const withGate = () => {
    const cfg = defaultConfig();
    cfg.gates.push({ host: '127.0.0.1', port: 9002 });
    return cfg;
  };

  it('默认 single；只接受 single / enter', () => {
    expect(defaultConfig().demo.mode).toBe('single');
    const cfg = withGate();
    cfg.demo.mode = 'enter';
    expect(() => validateConfig(cfg)).not.toThrow();
    cfg.demo.mode = 'multi' as unknown as 'single';
    expect(() => validateConfig(cfg)).toThrow(/demo.mode/);
  });

  it('dump 带 demo 段（含注释键），且能读回', async () => {
    const cfg = withGate();
    cfg.demo.mode = 'enter';
    const out = dumpConfig(cfg);
    expect(out).toContain('"//mode"');
    const back = await loadConfig(write(out));
    expect(back.demo.mode).toBe('enter');
  });
});
