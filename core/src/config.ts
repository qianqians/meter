// 逻辑层配置：JSON 文件。**本文件的结构体就是配置的唯一文档**——与 gate 的 config 同款纪律：
//
//   1. 每个字段都有可用默认值，缺省时不报错（除了明显矛盾的组合，见 validateConfig）。
//   2. 允许注释：约定"键名以 `//` 开头即视为注释"，解析时跳过——dumpConfig 输出带这种键。
//   3. 默认值只写在这里一份（defaultConfig），没有第二份会漂移的样例。
//
// 为什么 core 也要一份文件配置：`createLogicServer` 的参数此前只能在代码里拼（e2e 也是内联构造），
// 起一个真实的逻辑节点进程需要"读文件 → 连 gate → 建服"的入口（见 main.ts），而入口必须有配置。

/** 深层带默认值的合并：obj 里的值覆盖 defaults，对象递归、数组整体替换。 */
function merge(defaults: unknown, obj: unknown): unknown {
  if (obj === undefined || obj === null) return defaults;
  const bothObjects =
    defaults !== null && obj !== null &&
    typeof defaults === 'object' && typeof obj === 'object' &&
    !Array.isArray(defaults) && !Array.isArray(obj);
  if (!bothObjects) return obj;
  const out: Record<string, unknown> = { ...(defaults as Record<string, unknown>) };
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    out[k] = merge(out[k], v);
  }
  return out;
}

/** 递归丢掉注释键（`//` 前缀），JSON 里写不了注释的替代约定，与 gate 相同。 */
function stripComments(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripComments);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '//' || k.startsWith('//')) continue;
      out[k] = stripComments(v);
    }
    return out;
  }
  return value;
}

export interface LogicConfig {
  /**
   * 演示/样板模式（main.ts 用；业务接自己的入口时这两个值都不再需要）：
   *   · single：登录回调直接建实体（onLogin），单实体最小路径；
   *   · enter ：登录先到 DemoEnterService（认证 + 扇出），由 SceneService 建实体
   *             （见 demo_enter.ts；单进程同时扮演入口与场景节点）。
   */
  demo: {
    mode: 'single' | 'enter';
  };
  node: {
    /** 节点 id；空 = `node-<pid>`（单节点调试够用，多节点必须显式配置）。 */
    id: string;
  };
  /** 要连的 gate 列表（逻辑层主动连入）。至少一台，否则进程没有意义。 */
  gates: Array<{ host: string; port: number }>;
  session: {
    /**
     * 断线宽限期（毫秒）：掉线后实体保留这么久，期间重连无感续玩；
     * 超窗或被顶号才退役。0 = 掉线立即退役（重连退化为重新登录）。
     */
    graceMs: number;
  };
  /**
   * 定时器：世界级触发（每日活动、每周重置）与实体级 tick（buff、刷新）。
   * 日历按 `timeZone` 算；运行期由进程入口按 `tickMs` 轮询。
   */
  timers: {
    /** false = 不启动轮询（定时器仍可手动 poll：测试/嵌入式）。 */
    enabled: boolean;
    /** 轮询间隔（毫秒）：只决定精度，不决定"什么时候该触发"（到期时间精确计算）。 */
    tickMs: number;
    /** IANA 时区；空 = 进程本地时区。多节点必须配成同一个，否则每日重置各跑各的。 */
    timeZone: string;
  };
  /**
   * 工作队列：EnterService 的 `requestService` 往这儿投，每个 service 在自己那条队列上消费。
   * 关掉 = 进程内内存队列（单节点本地够用，重启丢消息）。
   */
  workQueue: {
    enabled: boolean;
    /** NATS 连接串；enabled 时必填。 */
    url: string;
    /** JetStream stream 名（不存在会自动建）；只允许字母数字、`-`、`_`。 */
    stream: string;
    /** stream 覆盖的 subject；要能盖住各 service 的 `svc.{name}`。 */
    subjects: string[];
    /** 等 ack 的毫秒数：handler 跑得比这久就会重投（所以 handler 要幂等且别太慢）。 */
    ackWaitMs: number;
    /** 最多投几次；-1 = 不设上限（坏消息会一直重试，只能靠修代码）。 */
    maxDeliver: number;
  };
  storage: {
    /** 关掉 = 纯内存节点（存档、停机落盘都不做），本地调试默认。 */
    enabled: boolean;
    /** PG 连接串；enabled=true 时必填。 */
    pgUrl: string;
    /** Redis 连接串；enabled=true 时必填。 */
    redisUrl: string;
    /** 启动时跑一次建表 SQL（幂等）；生产交给迁移流程，默认关。 */
    migrate: boolean;
    table: string;
    cache: {
      prefix: string;
      /** Redis 淘汰时间（毫秒）——"一段时间不管它就忘掉"。 */
      ttlMs: number;
      /** Redis 读失败是否快速失败（不回源 PG，防缓存故障变成 DB 洪峰）。 */
      failFast: boolean;
    };
    flush: {
      /** 周期写 Redis 的间隔；0 = 不周期写缓存。 */
      cacheIntervalMs: number;
      /** 周期写 PG 的间隔；0 = 不周期写库。 */
      pgIntervalMs: number;
    };
  };
}

export function defaultConfig(): LogicConfig {
  return {
    demo: { mode: 'single' },
    node: { id: '' },
    gates: [],
    session: { graceMs: 30_000 },
    timers: {
      enabled: true,
      tickMs: 100,
      timeZone: '',
    },
    workQueue: {
      enabled: false,
      url: 'nats://127.0.0.1:4222',
      stream: 'METER_SVC',
      subjects: ['svc.>'],
      ackWaitMs: 30_000,
      maxDeliver: -1,
    },
    storage: {
      enabled: false,
      pgUrl: 'postgres://127.0.0.1:5432/meter',
      redisUrl: 'redis://127.0.0.1:6379/1',
      migrate: false,
      table: 'documents',
      cache: { prefix: 'doc:', ttlMs: 15 * 60_000, failFast: true },
      // 缓存比库写得勤：缓存是重建成本低的那一层，库要攒批。
      flush: { cacheIntervalMs: 30_000, pgIntervalMs: 120_000 },
    },
  };
}

/** 启动即校验：配置错了在这里炸，不要等到第一个玩家。 */
export function validateConfig(cfg: LogicConfig): void {
  if (cfg.demo.mode !== 'single' && cfg.demo.mode !== 'enter') {
    throw new Error(`demo.mode 只能是 single 或 enter: ${String(cfg.demo.mode)}`);
  }
  if (cfg.gates.length === 0) {
    throw new Error('gates 至少要有一台（逻辑层主动连入 gate，没有 gate 的逻辑节点无事可做）');
  }
  for (const [i, g] of cfg.gates.entries()) {
    if (!g.host) throw new Error(`gates[${i}].host 为空`);
    if (g.port <= 0 || g.port > 65535) throw new Error(`gates[${i}].port 越界: ${g.port}`);
  }
  if (cfg.session.graceMs < 0) {
    throw new Error('session.graceMs 不能为负');
  }
  if (!Number.isInteger(cfg.timers.tickMs) || cfg.timers.tickMs <= 0 || cfg.timers.tickMs > 60_000) {
    throw new Error(`timers.tickMs 越界: ${cfg.timers.tickMs}（应在 1..60000）`);
  }
  if (cfg.timers.timeZone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: cfg.timers.timeZone });
    } catch {
      throw new Error(`timers.timeZone 不是合法 IANA 时区: ${cfg.timers.timeZone}`);
    }
  }
  if (cfg.workQueue.enabled) {
    if (!cfg.workQueue.url) throw new Error('workQueue.enabled=true 但 url 为空');
    if (!/^[A-Za-z0-9_-]+$/.test(cfg.workQueue.stream)) {
      throw new Error(`workQueue.stream 只允许字母数字、- 与 _: ${cfg.workQueue.stream}`);
    }
    if (cfg.workQueue.subjects.length === 0) throw new Error('workQueue.subjects 至少要有一条');
    for (const s of cfg.workQueue.subjects) {
      if (!s) throw new Error('workQueue.subjects 里有空 subject');
    }
    if (cfg.workQueue.ackWaitMs <= 0) throw new Error('workQueue.ackWaitMs 必须大于 0');
    if (cfg.workQueue.maxDeliver < -1 || cfg.workQueue.maxDeliver === 0) {
      throw new Error('workQueue.maxDeliver 取 -1（不限）或 >= 1');
    }
  }
  if (cfg.storage.enabled) {
    if (!cfg.storage.pgUrl) throw new Error('storage.enabled=true 但 pg_url 为空');
    if (!cfg.storage.redisUrl) throw new Error('storage.enabled=true 但 redis_url 为空');
    if (cfg.storage.cache.ttlMs <= 0) throw new Error('storage.cache.ttlMs 必须大于 0');
    if (cfg.storage.flush.cacheIntervalMs < 0 || cfg.storage.flush.pgIntervalMs < 0) {
      throw new Error('storage.flush.* 不能为负');
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cfg.storage.table)) {
      throw new Error(`storage.table 不是合法标识符: ${cfg.storage.table}`);
    }
  }
}

export async function loadConfig(path: string): Promise<LogicConfig> {
  const merged = await (async (): Promise<unknown> => {
    if (!path) return defaultConfig();
    const raw = await import('node:fs').then((fs) => fs.promises.readFile(path, 'utf8'));
    return merge(defaultConfig(), stripComments(JSON.parse(raw)));
  })();
  const cfg = merged as LogicConfig;
  validateConfig(cfg);
  return cfg;
}

/** 导出带 `//` 注释键的 JSON（能被 loadConfig 读回）。 */
export function dumpConfig(cfg: LogicConfig): string {
  const withComments = {
    '//': '逻辑层配置。键名以 // 开头的是注释；跑 `npm run main -- -dump-config` 看当前生效值。',
    demo: {
      '//mode': 'single = onLogin 直接建实体；enter = EnterService 认证 + 扇出到 scene service',
      mode: cfg.demo.mode,
    },
    node: { '//id': '空 = node-<pid>，多节点必须显式配', id: cfg.node.id },
    '//gates': '要连入的 gate（逻辑层主动连，至少一台）',
    gates: cfg.gates,
    session: { '//graceMs': '断线宽限期：掉线后实体保留这么久，期间重连无感续玩；0 = 立即退役', graceMs: cfg.session.graceMs },
    timers: {
      '//enabled': 'false = 不启动轮询（定时器仍可手动 poll：测试/嵌入式）',
      enabled: cfg.timers.enabled,
      '//tickMs': '轮询间隔（毫秒）；只决定精度，到期时间本身是精确算的',
      tickMs: cfg.timers.tickMs,
      '//timeZone': 'IANA 时区（如 Asia/Shanghai）；空 = 进程本地时区。多节点必须一致',
      timeZone: cfg.timers.timeZone,
    },
    workQueue: {
      '//enabled': 'false = 进程内内存队列（单节点本地；重启丢消息）',
      enabled: cfg.workQueue.enabled,
      '//url': 'NATS 连接串（需要服务端开 JetStream）',
      url: cfg.workQueue.url,
      '//stream': 'JetStream stream 名（不存在会自动建）；只允许字母数字、- 与 _',
      stream: cfg.workQueue.stream,
      '//subjects': 'stream 覆盖的 subject，要盖住各 service 的 svc.{name}',
      subjects: cfg.workQueue.subjects,
      '//ackWaitMs': '等 ack 的毫秒数；handler 超时会重投（必须幂等）',
      ackWaitMs: cfg.workQueue.ackWaitMs,
      '//maxDeliver': '-1 = 不限次数；坏消息会一直重试，只能靠修代码',
      maxDeliver: cfg.workQueue.maxDeliver,
    },
    storage: {
      '//enabled': 'false = 纯内存节点（不存档）；true 需要 PG + Redis 都在',
      enabled: cfg.storage.enabled,
      '//pgUrl': 'PG 连接串',
      pgUrl: cfg.storage.pgUrl,
      redisUrl: cfg.storage.redisUrl,
      '//migrate': '启动跑一次建表 SQL（幂等）；生产交给迁移流程',
      migrate: cfg.storage.migrate,
      table: cfg.storage.table,
      cache: { prefix: cfg.storage.cache.prefix, ttlMs: cfg.storage.cache.ttlMs, failFast: cfg.storage.cache.failFast },
      '//flush': '缓存比库写得勤（库攒批）',
      flush: cfg.storage.flush,
    },
  };
  return JSON.stringify(withComments, null, 2);
}
