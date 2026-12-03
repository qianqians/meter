// e2e：真 gate（Go, WSS）+ TS 逻辑服（server.ts + gatelink.ts）+ **客户端 SDK**（client/ 包），
// 全链路验收。客户端不再手写 WS 代码——e2e 就是 SDK 的真实验收。
//
//   客户端 SDK(client/) ──WSS──► gate(Go) ──TCP──► 逻辑服(TS, 本脚本进程内)
//
// 两段场景（各起一台 gate、走不同的登录路径）：
//
//   A. 单实体登录（onLogin）—— ① ~ ⑧
//      ① 连上就收到 NotifyConnID（SDK 的 connected 事件）
//      ② login → LoginResult{entity_id, resume_token} + 实体视图（entityCreate）
//      ③ SDK callEntity('entity.attack') → 逻辑分派 → 回包解出（schema 值推断）
//      ④ 逻辑服 entity.rpcRequest('entity.query') → SDK serverCall 事件 → reply 回包 → 配对 resolve
//      ⑤ group.rpcNotify('scene.chat') → SDK serverCall（NOTIFY，无 reply）
//      ⑥ global.rpcNotify('server.notice') → SDK serverCall（NOTIFY）
//      ⑦ 心跳：SDK 按建议间隔自动发（gate 配 read_timeout_s 压短以缩短等待）
//      ⑧ 断线重连：SDK simulateDrop → 自动退避重连 → 复用实体 + 视图重建 + 调用闭环
//
//   B. EnterService / Service 多 service 登录 —— ⑨
//      gate 配 `client.enter_service`，登录只投给入口节点：
//      gate → EnterService.login/enterService → WorkQueue(svc.scene) → SceneService
//           → createPlayer → hub.createPlayerEntity → gate 回 LoginResult
//      验收：实体是 scene service 建的、`svc:{userId}` 在线表有 scene、客户端调用闭环。
//
// 跑法（在仓库根）：
//   cd gate && go build -o ../core/scripts/gate-e2e.exe ./cmd/gate
//        && go build -o ../core/scripts/gencert-e2e.exe ./cmd/gencert
//   cd ../core && npm run e2e
// 环境变量 GATE_BIN / GENCERT_BIN 可指定二进制路径。

import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { create, toBinary } from '@bufbuild/protobuf';

import { nodeTransport } from '../../client/src/node';
import { MeterClient, type EntityView } from '../../client/src/client';
import { RefreshEntitySchema } from '../src/gen/client_pb';
import { connectGate } from '../src/gatelink';
import { createLogicServer } from '../src/server';
import { DemoEnterService, SceneService, demoEntityId } from '../src/demo_enter';
import { createMemoryServiceState } from '../src/service_state';
import { createMemoryWorkQueue, startMemoryWorkQueuePump } from '../src/workqueue';
import type { Entity } from '../src/entity';

interface Ports {
  logic: number;
  client: number;
}

const DIRECT: Ports = { logic: 19501, client: 19502 };
const ENTER: Ports = { logic: 19511, client: 19512 };

const GATE_BIN = process.env.GATE_BIN ?? join(fileURLToPath(new URL('.', import.meta.url)), 'gate-e2e.exe');
const GENCERT_BIN = process.env.GENCERT_BIN ?? join(fileURLToPath(new URL('.', import.meta.url)), 'gencert-e2e.exe');

const log = (...a: unknown[]) => console.log('[e2e]', ...a);
const fail = (msg: string): never => {
  console.error('[e2e] ✗ ' + msg);
  process.exitCode = 1;
  throw new Error(msg);
};

async function waitPort(port: number, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await new Promise<void>((resolve, reject) => {
        const s = net.createConnection({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(); });
        s.on('error', reject);
      });
      return;
    } catch {
      if (Date.now() > deadline) fail(`端口 ${port} 等不到 gate 起来`);
      await sleep(150);
    }
  }
}

/** 等一个事件发生（带超时）。 */
function waitFor<T>(client: MeterClient, event: Parameters<MeterClient['on']>[0], timeoutMs: number, pred?: (payload: T) => boolean): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等 ${String(event)} 事件超时`)), timeoutMs);
    client.on(event, (payload: T) => {
      if (pred && !pred(payload)) return;
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

interface GateHandle {
  proc: ChildProcess;
  dir: string;
}

/**
 * 起一台 gate：自签证书 + 配置（对外端口只监听 WSS）+ 等两个端口就绪。
 * `enterService` 非空时配 `client.enter_service`——该 gate 上的登录只投给这个逻辑节点。
 */
async function startGate(ports: Ports, enterService?: string): Promise<GateHandle> {
  const dir = mkdtempSync(join(tmpdir(), 'gate-e2e-'));
  const cfg = join(dir, 'config.json');
  const config: Record<string, unknown> = {
    listen: {
      logic_port: ports.logic,
      client_port: ports.client,
      read_timeout_s: 6, // NotifyConnID 建议心跳 = 6/3 = 2s
      tls_cert_file: join(dir, 'cert.pem').replaceAll('\\', '/'),
      tls_key_file: join(dir, 'key.pem').replaceAll('\\', '/'),
    },
  };
  if (enterService) config.client = { enter_service: enterService };
  writeFileSync(cfg, JSON.stringify(config));

  await new Promise<void>((resolve, reject) => {
    const g = spawn(GENCERT_BIN, ['-out', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    g.on('error', reject);
    g.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`gencert 退出码 ${code}`))));
  });

  const proc = spawn(GATE_BIN, ['-config', cfg], { stdio: ['ignore', 'pipe', 'pipe'] });
  proc.on('error', (e) => fail(`起不了 gate（${GATE_BIN}）: ${e.message}`));
  await waitPort(ports.logic);
  await waitPort(ports.client);
  log(`gate 起来了（logic :${ports.logic} / wss :${ports.client}${enterService ? ` / enter_service=${enterService}` : ''}）`);
  return { proc, dir };
}

async function stopGate(gate: GateHandle): Promise<void> {
  gate.proc.kill();
  await sleep(100);
  try {
    rmSync(gate.dir, { recursive: true, force: true });
  } catch {
    // Windows 句柄还没释放：临时目录由系统清理，无妨。
  }
}

// ---------------- A. 单实体登录（onLogin） ----------------

async function runDirect(): Promise<void> {
  const gate = await startGate(DIRECT);
  try {
    // ① 逻辑服连 gate（logic.hello → logic.hello.ack，拿到 gate 名字）
    const gateLink = await connectGate({ host: '127.0.0.1', port: DIRECT.logic, nodeId: 'n-e2e-logic' });
    log(`逻辑服已连上 gate：${gateLink.name}`);

    const ENTITY_ID = 'e-e2e-player';
    let player: Entity | undefined;
    const server = createLogicServer({
      gates: [gateLink],
      nodeId: 'n-e2e-logic',
      graceMs: 10_000, // ⑧ 断线重连：掉线后实体保留，窗口内重连无感续玩
      onLogin: (login) => {
        if (!login.token) return { ok: false, code: 4, detail: 'no token' };
        return { ok: true, userId: 'u-e2e', entityId: ENTITY_ID, entityType: 'player', content: new Uint8Array([9]) };
      },
      onPlayerCreate: (p) => {
        player = p;
        p.register('entity.attack', RefreshEntitySchema, RefreshEntitySchema, (req) =>
          create(RefreshEntitySchema, { entityId: `hit-${req.entityId}`, entityType: 'player', reason: 1 }));
      },
    });

    // ② SDK 客户端接入 + 登录（connect 内含 NotifyConnID 握手与 login REQUEST）
    const client = new MeterClient({
      url: `wss://127.0.0.1:${DIRECT.client}/ws`,
      transport: nodeTransport({ rejectUnauthorized: false }), // 自签证书
      token: 'e2e-token',
      reconnect: { initialMs: 200 },
      log: (m) => log('[sdk]', m),
    });

    const created = waitFor(client, 'entityCreate', 5000);
    const result = await client.connect();
    const view = await created;
    if (result.userId !== 'u-e2e' || result.entityId !== ENTITY_ID) fail(`LoginResult 字段不对: ${result.userId}/${result.entityId}`);
    if (result.resumeToken.length === 0) fail('LoginResult 没带 resume_token');
    if (view.entityId !== ENTITY_ID) fail(`实体视图不对: ${view.entityId}`);
    if (client.entities.get(ENTITY_ID) === undefined) fail('SDK 实体表没记玩家');
    if (server.entityOf(ENTITY_ID) !== player) fail('逻辑服没建玩家实体');
    log(`①② 握手+登录 ✅  NotifyConnID → LoginResult{u=${result.userId}, e=${result.entityId}, token=${result.resumeToken.length}B} + entityCreate`);

    // ③ SDK callEntity（schema 值传参，回包类型自动推）
    const atkReq = create(RefreshEntitySchema, { entityId: 'm1', entityType: 'monster', reason: 2 });
    const rsp = await client.callEntity(ENTITY_ID, 'entity.attack', toBinary(RefreshEntitySchema, atkReq), RefreshEntitySchema);
    if (rsp.entityId !== 'hit-m1') fail(`回包内容不对: ${rsp.entityId}`);
    log('③ callEntity 闭环 ✅  attack(m1) → hit-m1（SDK 解包）');

    // ④ 服务端调客户端：entity.rpcRequest → SDK serverCall → reply
    const callP = waitFor<{ method: string; content: Uint8Array; reply?: (b: Uint8Array) => void }>(
      client, 'serverCall', 5000, (p) => p.method === 'entity.query');
    const queried = player!.rpcRequest('entity.query', new Uint8Array(0), RefreshEntitySchema);
    const call = await callP;
    if (call.reply === undefined) fail('serverCall REQUEST 应带 reply');
    call.reply!(toBinary(RefreshEntitySchema, create(RefreshEntitySchema, { entityId: 'client-side', entityType: 'player' })));
    if ((await queried).entityId !== 'client-side') fail('rpcRequest 回包不对');
    log('④ entity.rpcRequest 闭环 ✅  query → client-side');

    // ⑤ 组广播 + 全服广播（SDK 收到的是 serverCall NOTIFY：无 reply）
    const group = server.createGroup('scene-e2e');
    group.join(player!);
    const chatP = waitFor<{ method: string; reply?: unknown }>(client, 'serverCall', 5000, (p) => p.method === 'scene.chat');
    group.rpcNotify('scene.chat', toBinary(RefreshEntitySchema, create(RefreshEntitySchema, { entityId: 'scene' })), { from: ENTITY_ID });
    const chat = await chatP;
    if (chat.reply !== undefined) fail('NOTIFY 不该带 reply');
    const noticeP = waitFor<{ method: string }>(client, 'serverCall', 5000, (p) => p.method === 'server.notice');
    server.global.rpcNotify('server.notice', new Uint8Array([1, 2]), ENTITY_ID);
    await noticeP;
    log('⑤⑥ group/global.rpcNotify ✅');

    // ⑥ 心跳：SDK 按建议间隔（2s）自动发——等一条 HeartBeatResult 到达即闭环。
    await sleep(2500);
    if (!client.isConnected) fail('心跳期间连接掉了');
    log('⑦ 心跳自动保活 ✅（建议间隔 2s）');

    // ⑦ 断线重连：simulateDrop（网络掉线语义）→ SDK 自动退避重连 → 复用实体 + 视图重建
    const reConnected = waitFor(client, 'loggedIn', 10_000, (p: { resumed: boolean }) => p.resumed);
    const reCreate = waitFor<EntityView>(client, 'entityCreate', 10_000);
    client.simulateDrop();
    const resumed = await reConnected;
    if (!resumed.resumed) fail('应走重连（resumed=true），不是重新登录');
    const reView = await reCreate;
    if (reView.entityId !== ENTITY_ID) fail(`重连后实体视图不对: ${reView.entityId}`);
    if (server.entityOf(ENTITY_ID) !== player) fail('重连后逻辑服实体应是同一个对象');
    if (server.stats.reconnects !== 1) fail(`reconnects 计数不对: ${server.stats.reconnects}`);

    // 重连后调用闭环
    const rsp2 = await client.callEntity(ENTITY_ID, 'entity.attack', toBinary(RefreshEntitySchema, atkReq), RefreshEntitySchema);
    if (rsp2.entityId !== 'hit-m1') fail(`重连后的调用闭环不对: ${rsp2.entityId}`);
    log(`⑧ 断线重连 ✅  ${client.currentConnId}（复用实体 + 视图重建 + 调用闭环）`);

    client.close();
    await server.shutdown();
    gateLink.close();
    await sleep(100);
  } finally {
    await stopGate(gate);
  }
}

// ---------------- B. EnterService / Service 多 service 登录 ----------------

const ENTER_NODE = 'n-e2e-enter';

async function runEnter(): Promise<void> {
  const gate = await startGate(ENTER, ENTER_NODE);
  try {
    // 入口节点与 scene service 在同一进程：单进程样板；多进程只是把它们拆成不同 nodeId。
    const gateLink = await connectGate({ host: '127.0.0.1', port: ENTER.logic, nodeId: ENTER_NODE });
    const queue = createMemoryWorkQueue();
    const state = createMemoryServiceState();
    let player: Entity | undefined;
    const server = createLogicServer({
      gates: [gateLink],
      nodeId: ENTER_NODE,
      graceMs: 10_000,
      workQueue: queue,
      serviceState: state,
      enterService: new DemoEnterService({ nodeId: ENTER_NODE }),
      services: [new SceneService()],
      onPlayerCreate: (p) => {
        player = p;
        p.register('entity.attack', RefreshEntitySchema, RefreshEntitySchema, (req) =>
          create(RefreshEntitySchema, { entityId: `hit-${req.entityId}`, entityType: 'player' }));
      },
    });
    // 单节点内存队列没有服务端自动投递：起投递泵（生产用 JetStream，不需要它）。
    const stopPump = startMemoryWorkQueuePump(queue, 10);

    try {
      const client = new MeterClient({
        url: `wss://127.0.0.1:${ENTER.client}/ws`,
        transport: nodeTransport({ rejectUnauthorized: false }),
        token: 'enter-token',
        log: (m) => log('[sdk-enter]', m),
      });

      const expectedEntity = demoEntityId('u-enter-token');
      const created = waitFor<EntityView>(client, 'entityCreate', 5000);
      const result = await client.connect();
      const view = await created;

      // 登录成功必须来自 scene service 的 createPlayerEntity（入口节点自己不建实体）
      if (result.userId !== 'u-enter-token') fail(`EnterService 登录 user_id 不对: ${result.userId}`);
      if (result.entityId !== expectedEntity) fail(`EnterService 登录 entity_id 不对: ${result.entityId}`);
      if (view.entityId !== expectedEntity) fail(`多 service 实体视图不对: ${view.entityId}`);
      if (server.entityOf(expectedEntity) !== player) fail('scene service 没建出玩家实体');

      // 在线表 svc:{userId} 记录了 scene 落在哪个节点
      const svcMap = await state.load('u-enter-token');
      if (svcMap.scene?.node !== ENTER_NODE) fail(`svc 在线表不对: ${JSON.stringify(svcMap)}`);

      // 调用闭环：实体方法由 onPlayerCreate 挂上（入口/场景两条路径共用）
      const atk = create(RefreshEntitySchema, { entityId: 'm-enter', entityType: 'monster' });
      const rsp = await client.callEntity(expectedEntity, 'entity.attack', toBinary(RefreshEntitySchema, atk), RefreshEntitySchema);
      if (rsp.entityId !== 'hit-m-enter') fail(`多 service 调用闭环不对: ${rsp.entityId}`);

      log(`⑨ EnterService 端到端 ✅  gate(enter_service) → DemoEnterService → svc.scene → SceneService → ${result.entityId}；调用闭环`);
      client.close();
    } finally {
      stopPump();
      await server.shutdown();
      gateLink.close();
      await queue.close();
      await sleep(100);
    }
  } finally {
    await stopGate(gate);
  }
}

async function main() {
  await runDirect();
  await runEnter();
  console.log('\ne2e 全链路通过 ✅');
}

main().catch((e) => {
  console.error('[e2e] 失败:', e);
  process.exit(1);
});
