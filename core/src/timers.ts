// 逻辑层定时器：**一条时间轴 + 日历触发**。位置与 abelkhan 的 `core/TimerService.cs` 相同
// （框架提供时钟，业务挂回调），实现按本仓库的执行模型重写，三处有意不同：
//
//   1. **回调必须落进实体的 Actor 队列**。带 `scope` 的定时器不直接调用回调，而是 `scope.post()`，
//      与客户端请求在同一条队列上串行——否则 buff 结算与客户端操作会交错改同一份状态，「唯一写者」
//      在定时器这条路径上就不成立（abelkhan 的 TimerService 回调直接跑在 Poll 线程上，没有这层保证）。
//   2. **最小堆按到期时间排序**。abelkhan 用 `SortedDictionary<long, Handle>`，再加 33ms/888ms 的
//      轮询节流把回调摊平；这里每个定时器只有一个到期时间，poll 间隔只决定精度（默认 100ms）。
//   3. **时间可注入**：`now()` 与 `poll(now?)` 分离，测试不用等真实时间。生产由 `start()` 驱动。
//
// 覆盖 abelkhan 的这几种：tick（`after` / `every`）、每日（`daily`）、每周（`weekly`）、循环日 /
// 循环周（`daily` / `weekly` 本身就是循环的）。**没做**"指定某年某月某日"的月历一次性触发：
// 玩法用 daily/weekly + 自己的日期判断就够，加月历只会多出 DST/闰年两处边界。
//
// 日历按**时区**算（默认进程本地时区，配置里可覆盖）：DTO 用 `Intl.DateTimeFormat` 取墙上时间，
// 再由墙上时间反推 epoch，跨 DST 时不会因为 `due + 86400000` 漂移一小时。

/** 入队接口：定时器只要求"把这段工作排进某个串行队列"。`Entity` 天然满足（Actor.post）。 */
export interface TimerScope {
  /** 返回 false = 队列已关闭（定时器随之取消）。 */
  post(job: () => void | Promise<void>): boolean;
}

/** 回调返回值被忽略；返回 Promise 时它的 reject 会被 `onError` 收走。 */
export type TimerCallback = () => unknown;

export interface TimerHandle {
  readonly cancelled: boolean;
  /** 下一次到期时间（epoch ms）。 */
  readonly due: number;
  cancel(): void;
}

export interface TimerOptions {
  /** 回调在哪个实体的队列里执行（玩家的 buff、场景的刷新都该带它）。 */
  scope?: TimerScope;
  /** `every` 是否在注册时立刻跑一次（默认 false）。 */
  immediate?: boolean;
  /** 名字：只用于错误日志与诊断。 */
  name?: string;
}

export interface TimerStats {
  /** 到期被触发的次数（带 scope 时=入队次数，不是执行次数）。 */
  fired: number;
  /** 回调抛错（同步或异步）被吞掉的次数；一个定时器出错不影响其它定时器。 */
  errors: number;
  /** 轮询来晚时被跳过的周期数（`every` 只补一次，不补一轮风暴）。 */
  skipped: number;
  /** 被显式取消 / 因 scope 关闭而取消的定时器数。 */
  cancelled: number;
}

export interface TimerServiceOptions {
  /** 当前时间（epoch ms）；默认 `Date.now`。测试注入假时钟。 */
  now?: () => number;
  /** IANA 时区（`Asia/Shanghai`）；默认进程本地时区。非法时区在创建时抛错。 */
  timeZone?: string;
  /** `start()` 的默认轮询间隔（毫秒），默认 100。 */
  tickMs?: number;
  /** 回调错误的落点（默认 console.error）。 */
  onError?: (err: unknown, name?: string) => void;
}

export interface TimerService {
  /** 一次性：`ms` 之后跑一次。 */
  after(ms: number, fn: TimerCallback, opts?: TimerOptions): TimerHandle;
  /** 周期：每 `ms` 跑一次（默认从下一个周期开始；`immediate` = 注册即跑）。 */
  every(ms: number, fn: TimerCallback, opts?: TimerOptions): TimerHandle;
  /** 每日：时区的 `hour:minute:second`（24 小时制）。 */
  daily(hour: number, minute: number, second: number, fn: TimerCallback, opts?: TimerOptions): TimerHandle;
  /** 每周：`weekday` 0=周日 … 6=周六。 */
  weekly(weekday: number, hour: number, minute: number, second: number, fn: TimerCallback, opts?: TimerOptions): TimerHandle;
  /** 取消某个 scope 上的全部定时器（实体销毁时由 LogicServer 调用）。返回取消条数。 */
  cancelScope(scope: TimerScope): number;
  /**
   * 跑掉所有**已到期**的定时器（`now` 缺省 = 时钟）。返回触发条数。
   * 生产由 `start()` 驱动；测试直接调它，时间完全可控。
   */
  poll(now?: number): number;
  /** 启动轮询（幂等）。`tickMs` 缺省 = 构造参数（100）。 */
  start(tickMs?: number): void;
  /** 停止轮询并取消全部定时器（停机）。 */
  stop(): void;
  readonly running: boolean;
  /** 还活着的定时器数（被取消但还没从堆里弹掉的不算）。 */
  readonly size: number;
  readonly stats: TimerStats;
  /** 解析后的时区名（诊断/日志）。 */
  readonly timeZone: string;
}

interface CalendarSpec {
  hour: number;
  minute: number;
  second: number;
}

interface WeeklySpec extends CalendarSpec {
  weekday: number;
}

interface Entry {
  due: number;
  /** 同一到期时间的先后：注册顺序，保证确定性。 */
  seq: number;
  fn: TimerCallback;
  opts: TimerOptions;
  intervalMs?: number;
  daily?: CalendarSpec;
  weekly?: WeeklySpec;
  cancelled: boolean;
}

const DEFAULT_TICK_MS = 100;

/** 最小堆：按 (due, seq) 排序。只在本文件用，不导出。 */
class EntryHeap {
  private a: Entry[] = [];

  get size(): number {
    return this.a.length;
  }

  peek(): Entry | undefined {
    return this.a[0];
  }

  push(e: Entry): void {
    this.a.push(e);
    this.siftUp(this.a.length - 1);
  }

  pop(): Entry | undefined {
    if (this.a.length === 0) return undefined;
    const top = this.a[0]!;
    const last = this.a.pop()!;
    if (this.a.length > 0) {
      this.a[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  /** 按 scope 扫描（取消时用）。返回命中的条目。 */
  all(): Entry[] {
    return this.a;
  }

  clear(): void {
    this.a = [];
  }

  private less(x: Entry, y: Entry): boolean {
    return x.due < y.due || (x.due === y.due && x.seq < y.seq);
  }

  private siftUp(i: number): void {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.less(this.a[i]!, this.a[parent]!)) return;
      [this.a[i], this.a[parent]] = [this.a[parent]!, this.a[i]!];
      i = parent;
    }
  }

  private siftDown(i: number): void {
    const n = this.a.length;
    for (;;) {
      const l = i * 2 + 1;
      const r = l + 1;
      let smallest = i;
      if (l < n && this.less(this.a[l]!, this.a[smallest]!)) smallest = l;
      if (r < n && this.less(this.a[r]!, this.a[smallest]!)) smallest = r;
      if (smallest === i) return;
      [this.a[i], this.a[smallest]] = [this.a[smallest]!, this.a[i]!];
      i = smallest;
    }
  }
}

// ---------------- 时区日历 ----------------

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

function partsOf(ms: number, fmt: Intl.DateTimeFormat): ZonedParts {
  const out: Partial<ZonedParts> = {};
  for (const p of fmt.formatToParts(new Date(ms))) {
    if (p.type === 'year' || p.type === 'month' || p.type === 'day'
      || p.type === 'hour' || p.type === 'minute' || p.type === 'second') {
      out[p.type] = Number(p.value);
    }
  }
  return out as ZonedParts;
}

/**
 * 墙上时间 → epoch。做法：先按 UTC 拼一个候选，再用目标时区把候选读回墙上时间，
 * 差多少补多少（最多三轮）。跨 DST 时这个不动点一般两轮就收敛。
 */
function zonedToEpoch(
  year: number, month: number, day: number,
  hour: number, minute: number, second: number,
  tz: string,
): number {
  const fmt = formatterFor(tz);
  const want = Date.UTC(year, month - 1, day, hour, minute, second);
  let ts = want;
  for (let i = 0; i < 3; i++) {
    const p = partsOf(ts, fmt);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = want - asUtc;
    if (diff === 0) break;
    ts += diff;
  }
  return ts;
}

/**
 * 下一次每日触发。`graceMs` 只用在**首次注册**：允许"刚好在同一秒内"注册也补上今天这次
 * （abelkhan 的 `second <= t.Second` 就是这个语义）。之后按 `from = 上次到期时间` 重算，
 * 保证每次至少前进一天，不会因为轮询迟到在同一秒里打转。
 */
function nextDaily(from: number, spec: CalendarSpec, tz: string, graceMs: number): number {
  const p = partsOf(from, formatterFor(tz));
  let due = zonedToEpoch(p.year, p.month, p.day, spec.hour, spec.minute, spec.second, tz);
  if (due + graceMs <= from) {
    due = zonedToEpoch(p.year, p.month, p.day + 1, spec.hour, spec.minute, spec.second, tz);
  }
  return due;
}

function nextWeekly(from: number, spec: WeeklySpec, tz: string, graceMs: number): number {
  const p = partsOf(from, formatterFor(tz));
  const base = Date.UTC(p.year, p.month - 1, p.day);
  const cur = new Date(base).getUTCDay();
  const delta = (spec.weekday - cur + 7) % 7;
  let due = zonedToEpoch(p.year, p.month, p.day + delta, spec.hour, spec.minute, spec.second, tz);
  if (due + graceMs <= from) {
    due = zonedToEpoch(p.year, p.month, p.day + delta + 7, spec.hour, spec.minute, spec.second, tz);
  }
  return due;
}

// ---------------- 实现 ----------------

function checkInt(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} 越界: ${value}（应在 ${min}..${max}）`);
  }
}

/** 创建定时器服务（不自动启动轮询：`start()` 由进程入口调，测试直接 `poll()`）。 */
export function createTimerService(opts: TimerServiceOptions = {}): TimerService {
  const nowFn = opts.now ?? Date.now;
  const timeZone = opts.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  // 非法时区在这里炸（`Intl` 自己抛 RangeError），而不是等到第一个 daily 注册。
  formatterFor(timeZone);

  const defaultTickMs = opts.tickMs ?? DEFAULT_TICK_MS;
  const onError = opts.onError ?? ((err: unknown, name?: string) => {
    console.error?.(`[timers] 定时器 ${name ?? ''} 回调失败:`, err);
  });

  const heap = new EntryHeap();
  /**
   * scope → 它名下的定时器。**实体销毁走这里**：不扫整个堆（O(n)），只碰这个 scope 的
   * 那几条（O(k)）。实体数一多，`cancelScope` 是热路径（每次下线/顶号都会调）。
   * 条目在 `cancelEntry`、一次性触发、`stop` 三处从这里摘除；空集合删掉，避免长期占着 scope 对象。
   */
  const byScope = new Map<TimerScope, Set<Entry>>();
  const stats: TimerStats = { fired: 0, errors: 0, skipped: 0, cancelled: 0 };
  let live = 0;
  let seq = 0;
  let driver: ReturnType<typeof setInterval> | undefined;

  function untrack(e: Entry): void {
    const scope = e.opts.scope;
    if (!scope) return;
    const set = byScope.get(scope);
    if (!set) return;
    set.delete(e);
    if (set.size === 0) byScope.delete(scope);
  }

  function track(e: Entry): void {
    const scope = e.opts.scope;
    if (!scope) return;
    let set = byScope.get(scope);
    if (!set) {
      set = new Set();
      byScope.set(scope, set);
    }
    set.add(e);
  }

  function cancelEntry(e: Entry): void {
    if (e.cancelled) return;
    e.cancelled = true;
    untrack(e);
    if (live > 0) live--;
    stats.cancelled++;
  }

  function report(err: unknown, name?: string): void {
    stats.errors++;
    try {
      onError(err, name);
    } catch {
      // onError 自己抛错不该打死时钟。
    }
  }

  /** 执行一条（带 scope 时只入队）。 */
  function fire(e: Entry): void {
    stats.fired++;
    const invoke = () => {
      try {
        const r = e.fn();
        if (typeof (r as { then?: unknown } | null | undefined)?.then === 'function') {
          void (r as Promise<unknown>).catch((err: unknown) => report(err, e.opts.name));
        }
      } catch (err) {
        report(err, e.opts.name);
      }
    };
    if (e.opts.scope) {
      const ok = e.opts.scope.post(invoke);
      if (!ok) cancelEntry(e); // 实体已销毁：这条定时器随之结束
      return;
    }
    invoke();
  }

  function schedule(e: Entry): TimerHandle {
    const handle: TimerHandle = {
      get cancelled() {
        return e.cancelled;
      },
      get due() {
        return e.due;
      },
      cancel() {
        cancelEntry(e);
      },
    };
    live++;
    heap.push(e);
    track(e);
    return handle;
  }

  function add(template: Omit<Entry, 'due' | 'seq' | 'cancelled'>, due: number): TimerHandle {
    return schedule({ ...template, due, seq: seq++, cancelled: false });
  }

  const service: TimerService = {
    after(ms, fn, opts = {}) {
      if (!Number.isFinite(ms) || ms < 0) throw new RangeError(`after 的毫秒数非法: ${ms}`);
      return add({ fn, opts }, nowFn() + ms);
    },

    every(ms, fn, opts = {}) {
      if (!Number.isFinite(ms) || ms <= 0) throw new RangeError(`every 的间隔必须大于 0: ${ms}`);
      const due = nowFn() + (opts.immediate ? 0 : ms);
      return add({ fn, opts, intervalMs: ms }, due);
    },

    daily(hour, minute, second, fn, opts = {}) {
      checkInt('daily.hour', hour, 0, 23);
      checkInt('daily.minute', minute, 0, 59);
      checkInt('daily.second', second, 0, 59);
      const spec = { hour, minute, second };
      return add({ fn, opts, daily: spec }, nextDaily(nowFn(), spec, timeZone, 1000));
    },

    weekly(weekday, hour, minute, second, fn, opts = {}) {
      checkInt('weekly.weekday', weekday, 0, 6);
      checkInt('weekly.hour', hour, 0, 23);
      checkInt('weekly.minute', minute, 0, 59);
      checkInt('weekly.second', second, 0, 59);
      const spec = { weekday, hour, minute, second };
      return add({ fn, opts, weekly: spec }, nextWeekly(nowFn(), spec, timeZone, 1000));
    },

    cancelScope(scope) {
      // 只碰这个 scope 名下的条目：O(k)，不随全局定时器数量增长。
      const set = byScope.get(scope);
      if (!set) return 0;
      const entries = [...set];
      for (const e of entries) cancelEntry(e);
      return entries.length;
    },

    poll(now = nowFn()) {
      let fired = 0;
      for (;;) {
        const top = heap.peek();
        if (!top || top.due > now) break;
        heap.pop();
        if (top.cancelled) continue;

        fire(top);
        fired++;

        if (top.cancelled) continue;
        if (top.intervalMs !== undefined) {
          // 轮询迟到：只补一次，跳过中间错过的周期（不补一轮风暴）。
          let due = top.due + top.intervalMs;
          if (due <= now) {
            const missed = Math.floor((now - due) / top.intervalMs) + 1;
            due += missed * top.intervalMs;
            stats.skipped += missed;
          }
          top.due = due;
          heap.push(top);
        } else if (top.daily) {
          // 从**现在**算下一次：迟到多天也只补这一枪，不把错过的每天都补一遍。
          top.due = nextDaily(now, top.daily, timeZone, 0);
          heap.push(top);
        } else if (top.weekly) {
          top.due = nextWeekly(now, top.weekly, timeZone, 0);
          heap.push(top);
        } else {
          untrack(top);
          if (live > 0) live--; // 一次性：执行完就结束（cancelEntry 不会重复扣）
        }
      }
      return fired;
    },

    start(tickMs = defaultTickMs) {
      if (driver !== undefined) return;
      if (!Number.isFinite(tickMs) || tickMs <= 0) throw new RangeError(`tickMs 必须大于 0: ${tickMs}`);
      driver = setInterval(() => {
        service.poll();
      }, tickMs);
      // 时钟不该拖住进程退出（与断线宽限期计时器同一纪律）。
      (driver as unknown as { unref?: () => void }).unref?.();
    },

    stop() {
      if (driver !== undefined) {
        clearInterval(driver);
        driver = undefined;
      }
      for (const e of heap.all()) cancelEntry(e);
      heap.clear();
      byScope.clear();
      live = 0;
    },

    get running() {
      return driver !== undefined;
    },
    get size() {
      return live;
    },
    get stats() {
      return stats;
    },
    get timeZone() {
      return timeZone;
    },
  };

  return service;
}
