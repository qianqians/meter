// 可运行样例：**客户端连接 → gate 按 enter_service 投给入口节点 → 扇出到 scene service →
// scene 建玩家实体 → gate 通知客户端 createPlayer**。
//
//   npm run sample:enter
//
// 和 e2e 的区别：这里起的是**真进程**（gate 二进制 + main.ts 逻辑进程 + 本脚本里的客户端 SDK），
// 不是进程内装配。适合给第一次接这套引擎的人看"一条登录到底经过了谁"。
//
// 依赖（与 e2e 相同，先构建一次）：
//   cd gate && go build -o ../core/scripts/gate-e2e.exe ./cmd/gate
//        && go build -o ../core/scripts/gencert-e2e.exe ./cmd/gencert
//   npm run sample:enter   # 会先构建 main + sample 两个 bundle

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

import { runEnterServiceClient } from '../../client/examples/enter-service';

const SCRIPTS = fileURLToPath(new URL('.', import.meta.url));
const LOGIC_PORT = 19601;
const CLIENT_PORT = 19602;
const NODE_ID = 'n-sample-enter';
const TOKEN = 'sample-token';
const EXPECTED_ENTITY = `e-u-${TOKEN}`;

const GATE_BIN = process.env.GATE_BIN ?? join(SCRIPTS, 'gate-e2e.exe');
const GENCERT_BIN = process.env.GENCERT_BIN ?? join(SCRIPTS, 'gencert-e2e.exe');
const MAIN_BUNDLE = join(SCRIPTS, '.main.bundle.mjs');

const log = (...a: unknown[]) => console.log('[sample]', ...a);
const fail = (msg: string): never => {
  console.error('[sample] ✗ ' + msg);
  process.exitCode = 1;
  throw new Error(msg);
};

/** 等子进程输出（stdout / stderr 都算）里出现某一行，同时把输出转发到示例日志。 */
function waitForOutput(proc: ChildProcess, needle: string, timeoutMs: number, prefix: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`等不到${prefix}输出「${needle}」`));
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      const text = chunk.toString();
      buffer += text;
      for (const line of text.split('\n')) {
        if (line.trim()) log(`${prefix} ${line.trimEnd()}`);
      }
      if (buffer.includes(needle)) {
        cleanup();
        resolve();
      }
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`${prefix}提前退出 code=${code}`));
    };
    function cleanup(): void {
      clearTimeout(timer);
      proc.stdout?.off('data', onData);
      proc.stderr?.off('data', onData);
      proc.off('exit', onExit);
    }

    // gate / main 的日志都走 Go/Node 的 stderr；stdout 也挂上，免得漏。
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.on('exit', onExit);
  });
}

/** 起 gate + 逻辑进程 + 客户端，跑完整链路。 */
async function main(): Promise<void> {
  if (!existsSync(GATE_BIN)) fail(`缺少 gate 二进制：${GATE_BIN}（先按 README 构建）`);
  if (!existsSync(GENCERT_BIN)) fail(`缺少 gencert 二进制：${GENCERT_BIN}（先按 README 构建）`);
  if (!existsSync(MAIN_BUNDLE)) fail(`缺少 main bundle：${MAIN_BUNDLE}（用 npm run sample:enter，它会先构建）`);

  const dir = mkdtempSync(join(tmpdir(), 'meter-sample-'));
  let gate: ChildProcess | undefined;
  let logic: ChildProcess | undefined;
  try {
    // ---- ① 自签证书（对外端口只监听 WSS） ----
    log('① 生成自签证书');
    await new Promise<void>((resolve, reject) => {
      const g = spawn(GENCERT_BIN, ['-out', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      g.stderr?.on('data', (c: Buffer) => { err += c.toString(); });
      g.on('error', reject);
      g.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`gencert 退出码 ${code}: ${err}`))));
    });

    // ---- ② gate：登录只投给入口节点 ----
    const gateCfg = join(dir, 'gate.json');
    writeFileSync(gateCfg, JSON.stringify({
      listen: {
        logic_port: LOGIC_PORT,
        client_port: CLIENT_PORT,
        tls_cert_file: join(dir, 'cert.pem').replaceAll('\\', '/'),
        tls_key_file: join(dir, 'key.pem').replaceAll('\\', '/'),
      },
      client: { enter_service: NODE_ID },
    }, null, 2));

    log(`② 起 gate：logic :${LOGIC_PORT} / wss :${CLIENT_PORT}，client.enter_service=${NODE_ID}`);
    gate = spawn(GATE_BIN, ['-config', gateCfg], { stdio: ['ignore', 'pipe', 'pipe'] });
    gate.on('error', (e) => fail(`起不了 gate: ${e.message}`));
    // gate 的两行启动日志（配置 + 监听地址）就是"两个端口都起来了"的信号；
    // 不拿 TCP 去探 WSS 端口——那会在 gate 日志里留下一条 TLS handshake error 噪音。
    await waitForOutput(gate, 'gate 启动', 15_000, '[gate]');

    // ---- ③ 逻辑进程：main.ts 的 demo.mode=enter（入口 + scene service 同进程） ----
    const logicCfg = join(dir, 'logic.json');
    writeFileSync(logicCfg, JSON.stringify({
      demo: { mode: 'enter' },
      node: { id: NODE_ID },
      gates: [{ host: '127.0.0.1', port: LOGIC_PORT }],
      timers: { enabled: false },
      workQueue: { enabled: false },
      storage: { enabled: false },
    }, null, 2));

    log(`③ 起逻辑节点：node=${NODE_ID}，demo.mode=enter（DemoEnterService + SceneService）`);
    logic = spawn(process.execPath, [MAIN_BUNDLE, '-config', logicCfg], {
      cwd: join(SCRIPTS, '..'),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    logic.on('error', (e) => fail(`起不了逻辑节点: ${e.message}`));
    await waitForOutput(logic, '就绪', 15_000, '[logic]');

    // ---- ④ 客户端：连接 → 登录 → 收 createPlayer → 建 Player ----
    log('④ 客户端连接并登录（gate 会投给 EnterService，再扇出到 svc.scene）');
    const player = await runEnterServiceClient({
      url: `wss://127.0.0.1:${CLIENT_PORT}/ws`,
      token: TOKEN,
      rejectUnauthorized: false,
      log: (m) => log(m),
    });

    if (player.id !== EXPECTED_ENTITY) {
      fail(`客户端创建的实体 id 不对：${player.id}（期望 ${EXPECTED_ENTITY}）`);
    }
    if (player.type !== 'player') fail(`实体类型不对：${player.type}`);

    console.log('');
    log(`✅ 完成：客户端收到服务器通知，创建了 Player ${player.id}（type=${player.type}），调用闭环通过`);
    log('   链路：client → gate(enter_service) → DemoEnterService → svc.scene → SceneService → createPlayerEntity → client');
    console.log('');
  } finally {
    logic?.kill();
    gate?.kill();
    await sleep(150);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 句柄未释放：临时目录交给系统清理。
    }
  }
}

main().catch((e) => {
  console.error('[sample] 失败:', e instanceof Error ? e.message : e);
  process.exit(1);
});
