// 定时器：到期时间、日历（含时区）、实体队列串行、取消与错误隔离。
//
// 全部用**假时钟**：`createTimerService({ now })` + `poll(t)`，不 sleep。

import { describe, expect, it } from 'vitest';

import { createTimerService } from './timers';

const T0 = Date.UTC(2026, 0, 1, 0, 0, 0); // 2026-01-01T00:00:00Z

function clock(start = T0) {
  let t = start;
  return {
    now: () => t,
    set: (v: number) => {
      t = v;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe('after / every', () => {
  it('after：到期才跑，且只跑一次', () => {
    const c = clock();
    const svc = createTimerService({ now: c.now });
    let n = 0;
    svc.after(1000, () => n++);

    expect(svc.poll(T0 + 999)).toBe(0);
    expect(n).toBe(0);
    expect(svc.poll(T0 + 1000)).toBe(1);
    expect(n).toBe(1);
    expect(svc.poll(T0 + 10_000)).toBe(0);
    expect(svc.size).toBe(0);
  });

  it('every：周期触发；轮询迟到只补一次，跳过的周期计入 skipped', () => {
    const c = clock();
    const svc = createTimerService({ now: c.now });
    let n = 0;
    const h = svc.every(1000, () => n++);
    expect(h.due).toBe(T0 + 1000);

    expect(svc.poll(T0 + 1000)).toBe(1);
    expect(h.due).toBe(T0 + 2000);

    // 迟到 3.5 个周期：补一次（t=2000 那次），跳到 6000，跳过 3000/4000/5000 三次
    expect(svc.poll(T0 + 5500)).toBe(1);
    expect(n).toBe(2);
    expect(h.due).toBe(T0 + 6000);
    expect(svc.stats.skipped).toBe(3);

    expect(svc.poll(T0 + 5999)).toBe(0);
    expect(svc.poll(T0 + 6000)).toBe(1);
    expect(n).toBe(3);
  });

  it('immediate：注册即到期（下一次 poll 就跑）', () => {
    const c = clock();
    const svc = createTimerService({ now: c.now });
    let n = 0;
    svc.every(1000, () => n++, { immediate: true });
    expect(svc.poll(T0)).toBe(1);
    expect(n).toBe(1);
  });

  it('cancel：取消后不再触发（一次性与周期都一样）', () => {
    const c = clock();
    const svc = createTimerService({ now: c.now });
    let n = 0;
    const a = svc.after(100, () => n++);
    const b = svc.every(100, () => n++);
    a.cancel();
    b.cancel();
    expect(a.cancelled).toBe(true);
    expect(svc.poll(T0 + 10_000)).toBe(0);
    expect(n).toBe(0);
    expect(svc.size).toBe(0);
  });

  it('非法参数直接抛错（不等到第一次 poll）', () => {
    const svc = createTimerService({ now: () => T0 });
    expect(() => svc.after(-1, () => {})).toThrow(/after/);
    expect(() => svc.every(0, () => {})).toThrow(/every/);
    expect(() => svc.daily(24, 0, 0, () => {})).toThrow(/hour/);
    expect(() => svc.weekly(7, 0, 0, 0, () => {})).toThrow(/weekday/);
    expect(() => createTimerService({ timeZone: 'Mars/Olympus' })).toThrow();
  });
});

describe('日历：daily / weekly', () => {
  it('daily 按 UTC 墙上时间触发，下一次是明天', () => {
    const c = clock(Date.UTC(2026, 0, 1, 4, 59, 59, 500));
    const svc = createTimerService({ now: c.now, timeZone: 'UTC' });
    let n = 0;
    const h = svc.daily(5, 0, 0, () => n++);
    expect(h.due).toBe(Date.UTC(2026, 0, 1, 5, 0, 0));

    expect(svc.poll(Date.UTC(2026, 0, 1, 4, 59, 59, 999))).toBe(0);
    expect(svc.poll(Date.UTC(2026, 0, 1, 5, 0, 0))).toBe(1);
    expect(n).toBe(1);
    expect(h.due).toBe(Date.UTC(2026, 0, 2, 5, 0, 0));
  });

  it('daily 按时区算：Asia/Shanghai 的 05:00 = 前一天 21:00Z', () => {
    // 2026-01-02 04:59:59.5 +08:00
    const c = clock(Date.UTC(2026, 0, 1, 20, 59, 59, 500));
    const svc = createTimerService({ now: c.now, timeZone: 'Asia/Shanghai' });
    const h = svc.daily(5, 0, 0, () => {});
    expect(h.due).toBe(Date.UTC(2026, 0, 1, 21, 0, 0));
    expect(svc.poll(Date.UTC(2026, 0, 1, 21, 0, 0))).toBe(1);
    expect(h.due).toBe(Date.UTC(2026, 0, 2, 21, 0, 0)); // 次日 05:00 +08
  });

  it('错过好几天：只补一次，下一次从今天算', () => {
    const c = clock(Date.UTC(2026, 0, 1, 0, 0, 0));
    const svc = createTimerService({ now: c.now, timeZone: 'UTC' });
    let n = 0;
    const h = svc.daily(5, 0, 0, () => n++); // 2026-01-01 05:00

    // 进程到 1 月 4 日 06:00 才 poll：只补 1 月 1 日那一次，不补 2/3/4 日
    expect(svc.poll(Date.UTC(2026, 0, 4, 6, 0, 0))).toBe(1);
    expect(n).toBe(1);
    expect(h.due).toBe(Date.UTC(2026, 0, 5, 5, 0, 0));
  });

  it('weekly：从周三算到下周一 05:00', () => {
    const wed = Date.UTC(2026, 0, 7, 12, 0, 0); // 2026-01-07 是周三
    const c = clock(wed);
    const svc = createTimerService({ now: c.now, timeZone: 'UTC' });
    const h = svc.weekly(1, 5, 0, 0, () => {}); // 1 = 周一
    expect(h.due).toBe(Date.UTC(2026, 0, 12, 5, 0, 0));

    expect(svc.poll(Date.UTC(2026, 0, 12, 5, 0, 0))).toBe(1);
    expect(h.due).toBe(Date.UTC(2026, 0, 19, 5, 0, 0));
  });

  it('daily / weekly 的时分秒越界抛错', () => {
    const svc = createTimerService({ now: () => T0 });
    expect(() => svc.daily(0, 60, 0, () => {})).toThrow(/minute/);
    expect(() => svc.daily(0, 0, 60, () => {})).toThrow(/second/);
    expect(() => svc.weekly(-1, 0, 0, 0, () => {})).toThrow(/weekday/);
    expect(() => svc.weekly(0, 0, 0, 60, () => {})).toThrow(/second/);
  });
});

describe('scope：落在实体队列里', () => {
  it('到期只入队、不直接执行；队列关闭则定时器自我取消', () => {
    const c = clock();
    const svc = createTimerService({ now: c.now });
    const queued: Array<() => void> = [];
    let closed = false;
    const scope = {
      post(job: () => void | Promise<void>): boolean {
        if (closed) return false;
        queued.push(job as () => void);
        return true;
      },
    };

    let n = 0;
    svc.every(100, () => n++, { scope });
    expect(svc.poll(T0 + 100)).toBe(1);
    expect(n).toBe(0); // 只入队
    expect(queued).toHaveLength(1);

    queued.shift()!();
    expect(n).toBe(1); // 队列执行时才跑

    closed = true;
    expect(svc.poll(T0 + 200)).toBe(1); // 到期了，但入队失败
    expect(svc.size).toBe(0); // 定时器已取消
    expect(n).toBe(1);
  });

  it('cancelScope：一次取消该 scope 的全部定时器', () => {
    const c = clock();
    const svc = createTimerService({ now: c.now });
    const a = { post: () => true };
    const b = { post: () => true };
    svc.every(100, () => {}, { scope: a });
    svc.after(50, () => {}, { scope: a });
    svc.every(100, () => {}, { scope: b });
    expect(svc.size).toBe(3);
    expect(svc.cancelScope(a)).toBe(2);
    expect(svc.size).toBe(1);
    expect(svc.poll(T0 + 1000)).toBe(1);
  });

  it('cancelScope：只碰自己 scope 的条目（大量无关定时器不受影响）', () => {
    const c = clock();
    const svc = createTimerService({ now: c.now });
    const target = { post: () => true };
    const others = Array.from({ length: 500 }, () => ({ post: () => true }));

    svc.every(10_000, () => {}, { scope: target });
    svc.after(20_000, () => {}, { scope: target });
    for (const o of others) svc.every(10_000, () => {}, { scope: o });
    expect(svc.size).toBe(502);

    expect(svc.cancelScope(target)).toBe(2);
    expect(svc.cancelScope(target)).toBe(0); // 幂等
    expect(svc.cancelScope({ post: () => true })).toBe(0);
    expect(svc.size).toBe(500);
    expect(svc.poll(T0 + 10_000)).toBe(500); // 无关的全部照常触发
  });

  it('scope 索引随条目结束而清理：一次性触发 / 手动取消后不再占着 scope', () => {
    const c = clock();
    const svc = createTimerService({ now: c.now });
    const scope = { post: () => true };

    svc.after(100, () => {}, { scope });
    svc.every(100, () => {}, { scope });
    svc.poll(T0 + 100); // 一次性那条已结束，周期那条重排
    expect(svc.cancelScope(scope)).toBe(1); // 只剩周期那条

    const handle = svc.every(100, () => {}, { scope });
    handle.cancel(); // 手动取消也要从索引里摘掉
    expect(svc.cancelScope(scope)).toBe(0);
    expect(svc.size).toBe(0);
  });
});

describe('错误隔离与启停', () => {
  it('回调抛错：计入 errors、不打断同一批里的其它定时器', () => {
    const c = clock();
    const errs: Array<string | undefined> = [];
    const svc = createTimerService({ now: c.now, onError: (_e, name) => errs.push(name) });
    let n = 0;
    svc.after(100, () => { throw new Error('boom'); }, { name: 'bad' });
    svc.after(100, () => n++, { name: 'good' });

    expect(svc.poll(T0 + 100)).toBe(2);
    expect(errs).toEqual(['bad']);
    expect(n).toBe(1);
    expect(svc.stats.errors).toBe(1);
  });

  it('异步 reject 也被吞掉（不产生 unhandled rejection）', async () => {
    const c = clock();
    const errs: unknown[] = [];
    const svc = createTimerService({ now: c.now, onError: (e) => errs.push(e) });
    svc.after(100, async () => {
      throw new Error('async-boom');
    });
    svc.poll(T0 + 100);
    await Promise.resolve();
    await Promise.resolve();
    expect(errs).toHaveLength(1);
  });

  it('start / stop：驱动启停 + 停机取消全部', () => {
    const c = clock();
    const svc = createTimerService({ now: c.now, tickMs: 1000 });
    svc.after(100, () => {});
    svc.start();
    expect(svc.running).toBe(true);
    svc.start(); // 幂等
    svc.stop();
    expect(svc.running).toBe(false);
    expect(svc.size).toBe(0);
    expect(svc.poll(T0 + 10_000)).toBe(0);
  });
});
