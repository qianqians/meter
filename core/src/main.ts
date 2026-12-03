// 逻辑节点进程入口：读 JSON 配置 → 主动连入每台 gate → 建逻辑服 → 挂信号。
//
// 用法（在 core/ 下）：
//   npm run build:main && npm run main -- -config logic.json   # 起进程（先打包：Node 不认 TS 的无扩展名 import）
//   npm run build:main && npm run main -- -dump-config        # 打印当前生效配置（含注释与默认值）后退出
// 配置字段见 config.ts 的结构体注释。
//
// 本仓库是框架骨架，登录决策与方法表用**演示桩**（token 非空即过、entity.attack 回显）；
// 正式接入时业务侧用自己的 onLogin/onPlayerCreate 替换——main.ts 的职责边界是
// "把配置变成一个能被信号停掉的进程"，不是"写游戏规则"。
//
// 停机（SIGTERM / SIGINT）：见 server.ts 的 shutdown()——拒新登录 → fence 在途 →
// 落盘（storage.enabled）→ 断链路 → 停周期写盘。

import process from 'node:process';
import { loadConfig, dumpConfig, defaultConfig, type LogicConfig } from './config';
import { connectGate } from './gatelink';
import { createLogicServer } from './server';
import type { Entity } from './entity';
import type { Login } from './gen/gate_pb';
import { attachDemoMethods } from './demo';
import { createDocumentStore, startAutoFlush, createPgExecutor, createRedisCache } from './storage';
import { createJetStreamWorkQueue, createMemoryWorkQueue, startMemoryWorkQueuePump, type MemoryWorkQueue, type WorkQueue } from './workqueue';
import { createMemoryServiceState, createRedisServiceState } from './service_state';
import { DemoEnterService, SceneService } from './demo_enter';
import { createTimerService } from './timers';
import { connect, type NatsConnection } from 'nats';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const configPath = flagValue(args, '-config') ?? '';
  if (args.includes('-dump-config')) {
    const cfg = configPath ? await loadConfig(configPath) : defaultConfig();
    console.log(dumpConfig(cfg));
    return;
  }

  const cfg = await loadConfig(configPath);
  const nodeId = cfg.node.id || `node-${process.pid}`;

  // ---- 存储（可选）：entity 持有 Document，登录 load / 退役 save / 周期双间隔写盘 ----
  const storage = cfg.storage.enabled
    ? await openStorage(cfg)
    : undefined;

  // ---- 工作队列：EnterService 的 requestService 往这儿投，service 在各自队列上消费 ----
  // 开 = JetStream（至少一次、跨节点）；关 = 进程内队列（单节点本地，重启丢消息）。
  let workQueue: WorkQueue;
  let memoryQueue: MemoryWorkQueue | undefined;
  let natsConn: NatsConnection | undefined;
  if (cfg.workQueue.enabled) {
    natsConn = await connect({ servers: cfg.workQueue.url });
    workQueue = await createJetStreamWorkQueue(natsConn, {
      stream: cfg.workQueue.stream,
      subjects: cfg.workQueue.subjects,
      ackWaitMs: cfg.workQueue.ackWaitMs,
      maxDeliver: cfg.workQueue.maxDeliver,
    });
    console.log(`[main] 工作队列：JetStream ${cfg.workQueue.url} stream=${cfg.workQueue.stream} ack_wait=${cfg.workQueue.ackWaitMs}ms max_deliver=${cfg.workQueue.maxDeliver}`);
  } else {
    memoryQueue = createMemoryWorkQueue();
    workQueue = memoryQueue;
    console.log('[main] 工作队列：内存（单节点；重启丢消息）');
  }

  // ---- 连 gate（失败即退出：连不上所有 gate 的逻辑节点没有意义，不要装作健康） ----
  const links: Awaited<ReturnType<typeof connectGate>>[] = [];
  for (const g of cfg.gates) {
    const hs = await connectGate({ host: g.host, port: g.port, nodeId });
    console.log(`[main] 已连上 gate ${g.host}:${g.port}（gate_name=${hs.name}）`);
    links.push(hs);
  }

  // enter 模式同时挂入口（DemoEnterService）与 scene service（SceneService），单进程即可跑通；
  // 多进程部署时把两者拆成不同 nodeId，workQueue 换 JetStream、serviceState 换 Redis
  // （storage.enabled 时这里直接用同一份 Redis）。
  const enterMode = cfg.demo.mode === 'enter';
  const serviceState = enterMode
    ? (storage ? createRedisServiceState(storage.cache) : createMemoryServiceState())
    : undefined;
  const server = createLogicServer({
    gates: links,
    nodeId,
    graceMs: cfg.session.graceMs,
    workQueue,
    // 定时器：日历按配置的时区算；轮询在下面按 enabled 启动（测试可以直接 poll）。
    timers: createTimerService({ timeZone: cfg.timers.timeZone || undefined, tickMs: cfg.timers.tickMs }),
    ...(enterMode
      ? {
          enterService: new DemoEnterService({ nodeId }),
          services: [new SceneService()],
          serviceState,
        }
      : {
          onLogin: (login: Login) => {
            if (!login.token) return { ok: false as const, code: 4, detail: 'no token' };
            return {
              ok: true as const,
              userId: `u-${login.token}`,
              entityId: `e-u-${login.token}`,
              entityType: 'player',
              content: new Uint8Array(0),
            };
          },
        }),
    onPlayerCreate: (p) => {
      attachDemoMethods(p);
      // 演示桩的存档：登录 load（Redis→PG，无则新建）后挂到实体上。
      // 正式接入时业务在这里 load 自己的文档并 attachDocument。
      if (storage) void loadAndAttach(storage, p);
    },
  });
  // 单节点内存队列没有服务端自动投递：给 enter 模式起一个投递泵（JetStream 不需要）。
  const stopPump = enterMode && memoryQueue ? startMemoryWorkQueuePump(memoryQueue, 20) : undefined;
  console.log(`[main] 逻辑节点 ${nodeId} 就绪：${links.length} 台 gate，会话宽限 ${cfg.session.graceMs}ms，存储 ${cfg.storage.enabled ? 'on' : 'off'}，登录模式 ${cfg.demo.mode}${stopPump ? '（内存队列投递泵 20ms）' : ''}`);
  if (cfg.timers.enabled) {
    server.timers.start();
    console.log(`[main] 定时器：每 ${cfg.timers.tickMs}ms 轮询，时区 ${server.timers.timeZone}`);
  } else {
    console.log('[main] 定时器：停用（定时器仍可手动 poll）');
  }

  // ---- 停机：信号 → server.shutdown（停时钟→拒新登录→fence→全量落盘→退役）→ 断链路 → 关存储 ----
  let shuttingDown = false;
  const shutdown = async (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[main] 收到 ${sig}，开始停机…`);
    try {
      stopPump?.(); // 先停投递：不再把新消息交给正在停的 service
      await server.shutdown();
      for (const l of links) l.close();
      await workQueue.close();
      await storage?.close();
      await natsConn?.close();
    } catch (err) {
      console.error('[main] 停机未完成（强退）:', err);
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

/** 演示桩的玩家文档：正式接入时换成业务的形状。 */
interface DemoPlayerDoc {
  hp: number;
  logins: number;
}

/** 打开存储：PG + Redis + 文档 store + 周期写盘（按配置的两个间隔）。 */
async function openStorage(cfg: LogicConfig) {
  const pg = createPgExecutor({
    connectionString: cfg.storage.pgUrl,
    ...(cfg.storage.migrate ? { migrate: true } : {}),
  });
  if (cfg.storage.migrate) {
    await pg.migrate();
    console.log('[main] documents 表已就绪（migrate=true）');
  }
  const redis = await createRedisCache({ url: cfg.storage.redisUrl });
  const store = createDocumentStore<DemoPlayerDoc>({
    kind: 'player',
    sql: pg.sql,
    cache: redis.cache,
    config: {
      table: cfg.storage.table,
      cache: { prefix: cfg.storage.cache.prefix, ttlMs: cfg.storage.cache.ttlMs, failFast: cfg.storage.cache.failFast },
      flush: { cacheIntervalMs: cfg.storage.flush.cacheIntervalMs, pgIntervalMs: cfg.storage.flush.pgIntervalMs },
    },
    onWarn: (msg, err) => console.warn(`[storage] ${msg}`, err ?? ''),
  });
  const stopFlush = startAutoFlush([store], {
    onError: (err) => console.error('[storage] 周期写盘失败:', err),
  });
  console.log(`[main] 存储已接：PG ${cfg.storage.pgUrl} + Redis ${cfg.storage.redisUrl}（缓存每 ${cfg.storage.flush.cacheIntervalMs}ms / 库每 ${cfg.storage.flush.pgIntervalMs}ms）`);
  return {
    store,
    cache: redis.cache,
    close: async () => {
      stopFlush();
      await pg.close();
      await redis.close();
    },
  };
}

/** 登录时 load（Redis→PG，无则新建）并挂到实体；存档失败只记日志，登录照常。 */
async function loadAndAttach(
  storage: Awaited<ReturnType<typeof openStorage>>,
  player: Entity,
): Promise<void> {
  const store = storage.store;
  try {
    const doc = (await store.load(player.id)) ?? {
      kind: 'player',
      id: player.id,
      value: { hp: 100, logins: 0 } as DemoPlayerDoc,
      version: 0,
      dirty: true,
      savedAt: 0,
    };
    doc.value.logins += 1;
    player.attachDocument(store, doc);
    player.touchDocument(); // 新建/登录都算改动：登记进周期写盘
  } catch (err) {
    console.error(`[main] 玩家 ${player.id} 存档加载失败（继续裸跑）:`, err);
  }
}

/** 取 `-flag value` 形式的值。 */
function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

main().catch((err) => {
  console.error('[main] 启动失败:', err);
  process.exit(1);
});
