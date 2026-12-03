// 逻辑服装配：上行分派 + 实体/组管理 + global 广播（参考 abelkhan hub/MainClass 的 GateMsgHandle）。
//
// **执行模型**：`gate.clientRequest` 只是把调用交给实体的 Actor 队列（entity.ts / actor.ts），
// 同一实体严格串行、不同实体互不等待。所以这里的 `dispatch` 不再 await 实体处理——
// 它只负责"找到实体 + 入队"。
//
// 上行（gate → 逻辑）分派表：
//   gate.clientLogin      → onLogin 决策 → hub.createPlayerEntity + 建玩家实体 / hub.kickOffClient
//   gate.clientRequest    → 按 entity_id 分派（REQUEST 回包 / NOTIFY 不回），entity 不存在回 NOT_FOUND
//   gate.clientResponse   → 配对实体的在途 rpcRequest
//   gate.clientDisconnect → 销毁玩家实体 + 从所有组退组
//   gate.clientUplink     → logout 钩子（heartbeat 是框架消息，gate 直接答）
//
// 下行直接复用 transport（envelope 字节，与 rpc.ts 的 Transport 同形状），
// 真连接由 gatelink.ts 提供（TCP + 帧 + logic.hello 握手）。

import { create, fromBinary, toBinary } from '@bufbuild/protobuf';

import { EnvelopeSchema, MsgType } from './gen/envelope_pb';
import { LoginSchema, type Login, type ClientUplink } from './gen/gate_pb';
import { ClientUplinkSchema } from './gen/gate_pb';
import {
  ClientDisconnectSchema,
  ClientRequestHubSchema,
  ClientResponseHubSchema,
  ClientNotifyHubSchema,
  GateForwardClientRequestServiceSchema,
  GateForwardClientRequestReconnectSchema,
  HubClaimUserSchema,
} from './gen/logic_gate_pb';
import {
  GateForwardHubCallGlobalSchema,
  GateOwnerInfoSchema,
  HubCreatePlayerEntitySchema,
  HubKickOffClientSchema,
} from './gen/gate_logic_pb';
import { HubSessionHandoffResultSchema, HubSessionHandoffSchema, HubSessionReplacedSchema } from './gen/logic_logic_pb';
import { ErrorCodeSchema } from './gen/common_pb';
import { Entity, envelopeBytes, forwardCallClient, ERR, RpcError, type CallContext, type DestroyReason } from './entity';
import { Group, type ViewContent } from './group';
import type { EnterService } from './enter_service';
import type { Service, ServiceHost } from './service';
import type { ServiceState } from './service_state';
import { createTimerService, type TimerService } from './timers';
import type { WorkQueue } from './workqueue';

/** 传输层：与 rpc.ts 同形状——搬 envelope 字节，不认识帧（帧由 gatelink 处理）。 */
export interface Transport {
  send(bytes: Uint8Array): void;
  onData(cb: (bytes: Uint8Array) => void): void;
}

/**
 * 一条逻辑层 → gate 的链路。**一台 gate 一条**：逻辑节点可以同时连多台 gate
 * （每台都有一条 TCP），实体记住自己的连接在哪台上，下行据此选链路。
 */
export interface GateLink {
  /** gate 的名字（握手回包里由 gate 告知，见 gatelink.ts）。 */
  name: string;
  transport: Transport;
}

/**
 * 节点总线：节点之间的一次性通知（目前只有顶号）。用 NATS 的 `hub_{nodeId}_mq`——
 * 与 `entity_{id}_*_mq` 是同一套旁路，只是收件人从"实体所在节点"变成"某个节点"。
 */
export interface NodeBus {
  publish(subject: string, body: Uint8Array): void;
  /** 返回退订函数。 */
  subscribe(subject: string, onMessage: (body: Uint8Array) => void): () => void;
}

/** 节点总线上"你负责的那个会话已被接管"的 subject。 */
export function ticketSubject(nodeId: string): string {
  return `hub_${nodeId}_mq`;
}

/**
 * 一次会话目录占位的结果。
 *
 * `prev` 是**占位前**的主人（没有则 undefined）；`seq` 是本节点这次占到的序号——
 * 本节点记下它，之后用更大的 seq 挡掉迟到的跨节点接管通知。
 */
export interface ClaimResult {
  prev?: { nodeId: string; gateName: string; connId: string; entityId: string };
  seq: bigint;
}

/** 登录决策：业务给出玩家实体的标识与初始视图，或拒绝。 */
export type LoginResult =
  | { ok: true; userId: string; entityId: string; entityType: string; content: Uint8Array }
  | { ok: false; code: number; detail: string };

export interface LogicServerOptions {
  /** 已握手的 gate 链路（至少一台）。每台 gate 一条，名字来自握手回包。 */
  gates: GateLink[];
  nodeId: string;
  /**
   * 登录决策（token 校验、选角都在这里；返回 ok 即建实体）。
   * `ctx.gateName` 是这条连接所在的那台 gate（业务很少需要，但写日志/分区时有用）。
   *
   * 与 `enterService` **二选一**：给了 EnterService 的节点只做认证 + 扇出，自己不建实体
   * （实体的 `createPlayerEntity` 由某个 service 节点发过来，gate 据此回 LoginResult）。
   */
  onLogin?: (login: Login, ctx: { connId: string; gateName: string }) => LoginResult;

  /**
   * 入口服务（EnterService 的子类实例）。给了它，这个节点就是**入口节点**：
   * `gate.clientLogin` 走 `login()` → `enterService()`，不在本地建实体。
   * 需要同时给 `workQueue` 与 `serviceState`（基类用它们投 `ClientRequestService` 与记在线表）。
   */
  enterService?: EnterService;
  /** 至少一次投递队列（EnterService 的 `requestService` 用）。 */
  workQueue?: WorkQueue;
  /** `svc:{userId}` 多 service 在线表（EnterService 用）。 */
  serviceState?: ServiceState;

  /**
   * 本节点承载的 service（每个 service 一条自己的消息队列）。给了 `workQueue` 时，
   * 每个 service 会在 `svc.{name}` 上消费 `ClientRequestService`。
   */
  services?: Service[];
  /** 玩家实体建好、发完 createPlayerEntity 之后调用：业务在这里挂方法表。 */
  onPlayerCreate?: (player: Entity) => void;
  /**
   * 玩家实体销毁前调用（存档、退场景都在这里）。
   * `reason` 区分掉线与被顶号：`disconnect` = 连接断了；`replaced` = 同一账号在别处登录
   * （同节点复用的情形**不会**触发本钩子——对象还在）。
   */
  onPlayerDestroy?: (player: Entity, reason: DestroyReason) => void;
  /** 客户端主动登出（ClientUplink.logout 透传；**只带 reason**——conn 在协议里没有回传，真正的清理走 gate.clientDisconnect）。 */
  onLogout?: (reason: string) => void;
  /** 组视图内容（怎么把实体序列化给客户端看）。 */
  view?: ViewContent;
  /**
   * 断线宽限期（毫秒）：掉线后实体保留这么久，期间 Reconnect 无感续玩；
   * 超窗或被顶号才退役。默认 30s，0 = 掉线立即退役。见 core/SPEC.md「会话与顶号」。
   */
  graceMs?: number;
  /**
   * 节点总线（可选）。有它才做**跨节点**顶号：新登录落在别的节点时，通过目录找到旧节点，
   * 发一条 `HubSessionReplaced` 让它退役旧实体。没有它 = 单节点部署，行为与 S1 一致。
   */
  bus?: NodeBus;
  /** 节点间请求超时（毫秒，默认 2000）。顶号交接走它——超时就退回落库重建。 */
  nodeRequestMs?: number;
  /**
   * 定时器服务（可选）。不给就建一个默认的（进程本地时区、不自动启动轮询）：
   * 业务用 `server.timers.daily(...)` 挂世界级触发，`entity` 级定时器传 `{ scope: entity }`
   * 就落进该实体的 Actor 队列（见 timers.ts）。轮询由进程入口 `start()`。
   */
  timers?: TimerService;
}

export interface LogicServerStats {
  /** 玩家实体建成的次数（登录路径与 service 路径都算）。 */
  logins: number;
  /** 入口节点认证 + 扇出成功的次数（enterService 模式；实体由 service 节点建，所以与 logins 分开计）。 */
  enterFannedOut: number;
  /** 下行的目标 gate 不在 `gates` 里（配置漏了某台 gate / 握手还没完成）。 */
  unknownGate: number;
  /** 会话目录占位失败（Redis 不可用 / 超时）而被拒的登录。 */
  claimFailed: number;
  /** 因**跨节点**顶号而退役的本节点实体数。 */
  replacedByOther: number;
  /** 同一账号同角色重登录时复用旧对象的次数（内存状态因此没有丢）。 */
  rebinds: number;
  loginRejected: number;
  unknownEntity: number;
  badEnvelope: number;
  disconnects: number;
  /** 宽限期内重连成功的次数（复用旧实体 + 全量重同步）。 */
  reconnects: number;
  /** 重连请求到达但实体已不在（超窗退役 / 被顶）→ 踢回完整登录。 */
  reconnectMissed: number;
  /** 跨节点顶号：本节点把登录**交接**给了属主节点（没有重建，内存态保留）。 */
  handoffs: number;
  /** 跨节点顶号：本节点作为属主**接下了**别人的交接（rebind 了在内存里的实体）。 */
  handoffsIn: number;
  /** 交接没成（属主没有实体 / 没有 gate 链路 / 超时）→ 退回落库重建。 */
  handoffMissed: number;
  /** 节点间请求超时（顶号交接走这条）。 */
  nodeTimeouts: number;
}

export function createLogicServer(opts: LogicServerOptions) {
  const { nodeId } = opts;
  const onLogin = opts.onLogin;
  if (opts.enterService) {
    if (!opts.workQueue || !opts.serviceState) {
      throw new Error('enterService 需要 workQueue 与 serviceState（基类用它们投递与记账）');
    }
    opts.enterService.attach({ nodeId, queue: opts.workQueue, state: opts.serviceState });
  }
  if (opts.services && opts.services.length > 0) {
    if (!opts.workQueue) {
      throw new Error('services 需要 workQueue（每个 service 在自己的队列上消费）');
    }
    const host: ServiceHost = { nodeId, entityOf, entityOfUser, createPlayer: attachPlayer, kick };
    for (const svc of opts.services) {
      svc.attach({ nodeId, queue: opts.workQueue, host });
    }
  }
  const view: ViewContent = opts.view ?? (() => new Uint8Array(0));
  const timers: TimerService = opts.timers ?? createTimerService();

  const entities = new Map<string, Entity>();
  /** userId → 玩家实体：顶号判定靠它（同一账号换了 entityId 也能找到旧对象）。 */
  const byUser = new Map<string, Entity>();
  const groups = new Map<string, Group>();
  const stats: LogicServerStats = {
    logins: 0, enterFannedOut: 0, rebinds: 0, loginRejected: 0, unknownEntity: 0, badEnvelope: 0, disconnects: 0,
    unknownGate: 0, claimFailed: 0, replacedByOther: 0, reconnects: 0, reconnectMissed: 0,
    handoffs: 0, handoffsIn: 0, handoffMissed: 0, nodeTimeouts: 0,
  };

  const links = new Map(opts.gates.map((g) => [g.name, g.transport]));

  /**
   * 下行：按 gate 名选链路。名字不认识时计数丢弃——这类错误只可能是配置漏了一台 gate，
   * 猜一个链路发出去会让客户端收到不是它连接的回包。
   */
  function sendToGate(gateName: string | undefined, bytes: Uint8Array): void {
    if (gateName === undefined) {
      stats.unknownGate++;
      return;
    }
    const t = links.get(gateName);
    if (!t) {
      stats.unknownGate++;
      return;
    }
    t.send(bytes);
  }
  const down = { send: sendToGate };

  // ---------------- 会话目录（占位） ----------------

  /** 在途的占位请求：callback_id → 等待方。回包是 `gate.ownerInfo`。 */
  const claimPending = new Map<
    number,
    { resolve: (r: ClaimResult) => void; reject: (e: Error) => void; timer?: ReturnType<typeof setTimeout> }
  >();
  let nextClaimId = 1;
  /** 本节点给每个账号占到的 seq（挡迟到的跨节点接管通知）。 */
  const sessionSeq = new Map<string, bigint>();

  /**
   * 把用户占给本节点，返回**占位前**的主人（没有则 undefined）。
   *
   * 为什么问 gate：旧会话可能在别的 gate 上，只有共享目录知道它在哪；而认证只能由逻辑层做，
   * 所以这次查询发生在认证之后。目录未启用时 gate 回一个空结果，登录照常进行。
   */
  function claimUser(userId: string, entityId: string, gateName: string, connId: string): Promise<ClaimResult> {
    return new Promise((resolve, reject) => {
      const link = links.get(gateName);
      if (!link) {
        reject(new Error(`会话目录占位失败：不认识的 gate ${gateName}`));
        return;
      }
      const id = nextClaimId++;
      if (nextClaimId > 0xffffffff) nextClaimId = 1;
      const timer = setTimeout(() => {
        claimPending.delete(id);
        reject(new Error('会话目录占位超时（gate 没回 gate.ownerInfo）'));
      }, 3000);
      claimPending.set(id, { resolve, reject, timer });

      link.send(envelopeBytes(MsgType.MSG_REQUEST, 'hub.claimUser', id, 0,
        toBinary(HubClaimUserSchema, create(HubClaimUserSchema, { userId, entityId, connId }))));
    });
  }

  // ---------------- 节点间请求/应答（走同一条 NodeBus） ----------------
  //
  // 总线本身只有 publish/subscribe（一条消息发给一个 subject）。请求/应答靠信封自带的
  // callback_id：发 MSG_REQUEST 到 `hub_{目标}_mq`，对方把 MSG_RESPONSE 发回
  // `hub_{自己}_mq`，这里按 callback_id 配对。超时即"对方没答"——调用方必须能自己兜底
  // （顶号交接超时就退回重建，不能把玩家卡在登录里）。

  /** 在途节点请求：callback_id → 等待方。 */
  const nodePending = new Map<number, {
    resolve: (env: { status: number; body: Uint8Array }) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  let nextNodeCallback = 1;
  /** 节点间请求的超时（默认 2s，可用 `nodeRequestMs` 覆盖）。 */
  const nodeRequestMs = opts.nodeRequestMs ?? 2_000;

  function requestNode(
    target: string, method: string, body: Uint8Array, timeoutMs = nodeRequestMs,
  ): Promise<{ status: number; body: Uint8Array }> {
    if (!opts.bus) return Promise.reject(new Error('没有节点总线'));
    const bus = opts.bus;
    const callbackId = nextNodeCallback++;
    if (nextNodeCallback > 0xffffffff) nextNodeCallback = 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        nodePending.delete(callbackId);
        stats.nodeTimeouts++;
        reject(new Error(`节点 ${target} 没在 ${timeoutMs}ms 内回 ${method}`));
      }, timeoutMs);
      nodePending.set(callbackId, { resolve, reject, timer });
      bus.publish(ticketSubject(target),
        envelopeBytes(MsgType.MSG_REQUEST, method, callbackId, 0, body));
    });
  }

  /**
   * 顶号交接：请属主节点把实体 rebind 到新连接。
   * 返回 undefined = 对方没接（没有实体 / 没那条 gate 链路 / 没应答）→ 调用方走重建。
   */
  async function handoffToOwner(
    ownerNode: string,
    m: { userId: string; entityId: string; gateName: string; connId: string; seq: bigint; entityType: string; content: Uint8Array },
  ): Promise<{ seq: bigint } | undefined> {
    try {
      const rsp = await requestNode(ownerNode, 'hub.sessionHandoff',
        toBinary(HubSessionHandoffSchema, create(HubSessionHandoffSchema, {
          userId: m.userId,
          entityId: m.entityId,
          gateName: m.gateName,
          connId: m.connId,
          seq: m.seq,
          fromNode: nodeId,
          entityType: m.entityType,
          content: m.content,
        })));
      if (rsp.status !== 0) return undefined;
      const result = fromBinary(HubSessionHandoffResultSchema, rsp.body);
      if (!result.ok) {
        stats.handoffMissed++;
        return undefined;
      }
      return { seq: result.seq };
    } catch {
      // 超时/总线不通：属主可能已经不在了，按 miss 处理（重建能登进去，比卡住好）
      stats.handoffMissed++;
      return undefined;
    }
  }

  function onOwnerInfo(callbackId: number, status: number, body: Uint8Array): void {
    const p = claimPending.get(callbackId);
    if (!p) return; // 迟到 / 已超时：丢弃
    claimPending.delete(callbackId);
    if (p.timer) clearTimeout(p.timer);
    if (status !== 0) {
      p.reject(new RpcError('会话目录不可用', status));
      return;
    }
    const info = fromBinary(GateOwnerInfoSchema, body);
    p.resolve({
      prev: info.nodeId
        ? { nodeId: info.nodeId, gateName: info.gateName, connId: info.connId, entityId: info.entityId }
        : undefined,
      seq: info.seq,
    });
  }

  // ---------------- 实体管理 ----------------

  /** 建一个本地实体（怪/NPC：没有连接，只能收客户端调用）。 */
  function createEntity(id: string, type: string): Entity {
    const e = new Entity(id, type, down);
    entities.set(id, e);
    return e;
  }

  function entityOf(id: string): Entity | undefined {
    return entities.get(id);
  }

  /**
   * 取或建一个实体：**全局实体**（世界 boss / 全局计数 / 场景容器）用它——固定 id、没有连接、
   * 只能收客户端调用或服务端调度。存盘与玩家同一套：业务 load 后 `attachDocument`。
   *
   * 跨节点唯一性不在框架里保证：世界级对象属于哪个节点是**部署决定**（同一 id 在两台节点各建
   * 一个就是两个写者）。将来要"谁先注册谁持有"，得在会话目录/consul 上加选主，别在这里猜。
   */
  function ensureEntity(id: string, type: string): Entity {
    return entities.get(id) ?? createEntity(id, type);
  }

  /** 某个账号当前的活实体（没有则 undefined）。 */
  function entityOfUser(userId: string): Entity | undefined {
    return byUser.get(userId);
  }

  /**
   * 销毁实体：退组 → 业务钩子（带原因）→ 持久化挂载的文档 → 清方法表与在途请求。
   * 幂等：实体已经不在表里时返回 false，钩子不会跑第二次。
   * 存档是异步的 fire-and-forget（记入 pendingSaves，停机会等它）；失败只记日志——
   * 退役路径不能被存储故障拖住（下次登录 load 旧值，丢的是这段未落盘的窗口，取舍见 SPEC）。
   */
  function destroyEntity(id: string, reason: DestroyReason = 'disconnect'): boolean {
    const e = entities.get(id);
    if (!e) return false;
    cancelGrace(id);
    // 实体级定时器先撤：之后到期项不会再往这个队列投工作；已经排进队列的由 Actor.close 丢弃。
    timers.cancelScope(e);
    for (const g of groups.values()) {
      g.leave(e);
    }
    opts.onPlayerDestroy?.(e, reason);
    trackSave(e);
    e.destroy(reason);
    entities.delete(id);
    if (e.userId !== undefined && byUser.get(e.userId) === e) {
      byUser.delete(e.userId);
    }
    return true;
  }

  /** 在途存档（停机要等它们落地）。 */
  const pendingSaves = new Set<Promise<void>>();

  function trackSave(e: Entity): void {
    const p = e.persistDocument().catch((err: unknown) => {
      console.error?.(`[core] 实体 ${e.id} 存档失败:`, err);
    });
    pendingSaves.add(p);
    void p.finally(() => pendingSaves.delete(p));
  }

  /** 停机全量落盘用：等这一份存档真正完成（不是 fire-and-forget）。 */
  async function trackSaveAndWait(e: Entity): Promise<void> {
    try {
      await e.persistDocument();
    } catch (err) {
      console.error?.(`[core] 实体 ${e.id} 停机存档失败:`, err);
    }
  }

  // ---------------- 断线宽限期与重连 ----------------

  /** entityId → 宽限期计时器。掉线不再立即退役：窗口内重连无感续玩，超窗才真退役。 */
  const graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const graceMs = opts.graceMs ?? 30_000;

  function cancelGrace(entityId: string): void {
    const t = graceTimers.get(entityId);
    if (t !== undefined) {
      clearTimeout(t);
      graceTimers.delete(entityId);
    }
  }

  /** 掉线：挂宽限期计时器（graceMs=0 时立即退役）。重连/顶号/重复登录会取消它。 */
  function onDisconnected(entityId: string): void {
    if (graceMs <= 0) {
      destroyEntity(entityId, 'disconnect');
      return;
    }
    cancelGrace(entityId); // 重复断开通知（不会发生，但防御）：重挂计时器
    const t = setTimeout(() => {
      graceTimers.delete(entityId);
      destroyEntity(entityId, 'disconnect');
    }, graceMs);
    t.unref?.(); // 计时器不该拖住进程退出
    graceTimers.set(entityId, t);
  }

  /** 通知 gate 绑定会话并下发 CreatePlayerEntity（登录成功与顶号复用共用）。 */
  function announcePlayer(gateName: string, connId: string, userId: string, entityId: string, entityType: string, content: Uint8Array): void {
    down.send(gateName, envelopeBytes(MsgType.MSG_NOTIFY, 'hub.createPlayerEntity', 0, 0,
      toBinary(HubCreatePlayerEntitySchema, create(HubCreatePlayerEntitySchema, {
        connId, userId, entityId, entityType, content,
      }))));
  }

  /**
   * 建/复用玩家实体并通知 gate 绑会话。**登录路径与 `Service.onRequestService` 共用**——
   * 两条路都要遵守同一套"一个账号一个写者"的规则（见 core/SPEC.md「会话与顶号」）：
   *
   *   ① 同 userId + 同 entityId → 复用旧对象（rebind，内存状态不丢）；
   *   ② 同 userId 换了 entityId → 旧的先以 `replaced` 退役；
   *   ③ entityId 被别的账号占着 → 旧的先以 `replaced` 退役（id 是地址，不能让两个账号抢）。
   */
  function attachPlayer(input: {
    userId: string;
    entityId: string;
    entityType: string;
    gateName: string;
    connId: string;
    content: Uint8Array;
  }): Entity {
    const { userId, entityId, entityType, gateName, connId, content } = input;

    const sameId = entities.get(entityId);
    if (sameId && sameId.userId === userId) {
      cancelGrace(entityId); // 宽限期内又回来了：实体重新有主
      sameId.rebind(connId, gateName);
      stats.rebinds++;
      announcePlayer(gateName, connId, userId, sameId.id, sameId.type, content);
      stats.logins++;
      return sameId;
    }

    const sameUser = byUser.get(userId);
    if (sameUser && sameUser.id !== entityId) {
      destroyEntity(sameUser.id, 'replaced');
    }
    if (sameId && sameId.userId !== userId) {
      destroyEntity(sameId.id, 'replaced');
    }

    const player = new Entity(entityId, entityType, down, { connId, gateName, userId });
    entities.set(entityId, player);
    byUser.set(userId, player);
    // 先建实体再通知 gate 绑会话：绑完 gate 就开始把该连接的上行路由过来，
    // 实体必须先就位（方法表在 onPlayerCreate 里挂）。
    opts.onPlayerCreate?.(player);
    announcePlayer(gateName, connId, userId, entityId, entityType, content);
    stats.logins++;
    return player;
  }

  // ---------------- 组管理 ----------------

  function createGroup(id: string): Group {
    const existing = groups.get(id);
    if (existing) return existing;
    const g = new Group(id, down, view);
    groups.set(id, g);
    return g;
  }

  function groupOf(id: string): Group | undefined {
    return groups.get(id);
  }

  function destroyGroup(id: string): void {
    groups.get(id)?.clear();
    groups.delete(id);
  }

  // ---------------- global 广播 ----------------

  const global_ = {
    /**
     * 广播给整个游戏服所有玩家：gate.forwardHubCallGlobal。
     * gate 只把它发给**自己**的全部客户端连接，所以这里要对每台 gate 各发一条。
     */
    rpcNotify(method: string, content: Uint8Array, from = ''): void {
      const bytes = envelopeBytes(MsgType.MSG_NOTIFY, 'gate.forwardHubCallGlobal', 0, 0,
        toBinary(GateForwardHubCallGlobalSchema, create(GateForwardHubCallGlobalSchema, {
          entityId: from, method, content,
        })));
      for (const gateName of links.keys()) {
        down.send(gateName, bytes);
      }
    },
  };

  // ---------------- 工具 ----------------

  /** 踢掉一条连接（登录拒绝 / 业务封禁）。 */
  function kick(connId: string, gateName: string, code: number, detail: string): void {
    down.send(gateName, envelopeBytes(MsgType.MSG_NOTIFY, 'hub.kickOffClient', 0, 0,
      toBinary(HubKickOffClientSchema, create(HubKickOffClientSchema, {
        connId,
        error: create(ErrorCodeSchema, { code, detail }),
        promptInfo: detail,
      }))));
  }

  // ---------------- 上行分派 ----------------

  async function dispatch(bytes: Uint8Array, fromGate: string): Promise<void> {
    let env;
    try {
      env = fromBinary(EnvelopeSchema, bytes);
    } catch {
      stats.badEnvelope++;
      return;
    }

    // 会话目录的占位回包：按 callback_id 配对在途的 claimUser
    if (env.msgType === MsgType.MSG_RESPONSE && env.method === 'gate.ownerInfo') {
      onOwnerInfo(env.callbackId, env.status, env.body);
      return;
    }

    switch (env.method) {
      case 'gate.clientLogin': {
        const fwd = fromBinary(GateForwardClientRequestServiceSchema, env.body);
        let login: Login;
        try {
          login = fromBinary(LoginSchema, fwd.content);
        } catch {
          stats.badEnvelope++;
          kick(fwd.connId, fwd.gateName || fromGate, ERR.BAD_FRAME, 'login body 解不开');
          return;
        }
        // 登录消息自己带 gate_name（客户端在“哪台 gate 的哪条连接上”），以它为准；
        // 老客户端/测试没填时退回到“这条链路对应的 gate”。
        const gateName = fwd.gateName || fromGate;
        // 停机中：拒新登录（现有会话继续跑到 fence 落地）。
        if (shuttingDown) {
          stats.loginRejected++;
          kick(fwd.connId, gateName, ERR.TARGET_BUSY, '节点正在停机');
          return;
        }
        // ---- 入口节点：认证 + 扇出，不建实体 ----
        // 实体的 createPlayerEntity 由某个 service 节点发过来，gate 据此回 LoginResult，
        // 所以这里**不需要**（也不应该）在本节点建玩家对象。
        if (opts.enterService) {
          const ctx = { gateName, connId: fwd.connId, content: fwd.content };
          let userId: string | null | undefined;
          try {
            userId = await opts.enterService.login(ctx);
          } catch (e) {
            stats.loginRejected++;
            kick(fwd.connId, gateName, ERR.NOT_AUTHED, e instanceof Error ? e.message : String(e));
            return;
          }
          if (!userId) {
            stats.loginRejected++;
            kick(fwd.connId, gateName, ERR.NOT_AUTHED, '认证失败');
            return;
          }
          try {
            await opts.enterService.enterService(userId, ctx);
          } catch (e) {
            // 扇出没发出去：不能让客户端"看起来登录成功"——它在任何 service 里都还没有对象。
            stats.loginRejected++;
            kick(fwd.connId, gateName, ERR.UNKNOWN, e instanceof Error ? e.message : String(e));
            return;
          }
          stats.enterFannedOut++;
          return;
        }

        if (!onLogin) {
          // 纯 service 节点（只跑 onRequestService）：登录不该投到这里。
          stats.loginRejected++;
          kick(fwd.connId, gateName, ERR.NOT_FOUND, '本节点不是入口服务，登录请投给 EnterService');
          return;
        }
        const decision = onLogin(login, { connId: fwd.connId, gateName });
        if (!decision.ok) {
          stats.loginRejected++;
          kick(fwd.connId, gateName, decision.code, decision.detail);
          return;
        }

        // ---- 会话归属：先占位，再决定复用/退役/新建 ----
        // 认证只能由逻辑层做，所以"这个用户归谁"的查询只能发生在这里；占位本身由 gate
        // 用一条 Lua 完成（跨节点并发登录只有一个赢家拿到旧记录）。
        let claim: ClaimResult;
        try {
          claim = await claimUser(decision.userId, decision.entityId, gateName, fwd.connId);
          sessionSeq.set(decision.userId, claim.seq);
        } catch (e) {
          // 目录是"不能有两个写者"的前提：占位失败就不能装作登录成功。
          stats.claimFailed++;
          kick(fwd.connId, gateName, ERR.UNKNOWN, e instanceof Error ? e.message : String(e));
          return;
        }
        const prev = claim.prev;
        // ---- 跨节点顶号：交接给**持有该实体的节点**，而不是让它退役重建 ----
        // 实体活在内存里，重建就等于把内存态丢掉（只能从存储 load 回来）。交接让属主节点
        // 自己 rebind 到新连接——客户端表现与同节点顶号一致。
        if (prev && prev.nodeId !== nodeId && opts.bus) {
          const handoff = await handoffToOwner(prev.nodeId, {
            userId: decision.userId,
            entityId: decision.entityId, // 与属主内存里的不一致时它会回 miss
            gateName,
            connId: fwd.connId,
            seq: claim.seq,
            entityType: decision.entityType,
            content: decision.content,
          });
          if (handoff) {
            // 属主节点已 rebind + 重发 createPlayerEntity（gate 据此把会话改指过去）+ 踢旧连接。
            // 本节点**什么都不建**；只把序号对齐，免得迟到的接管通知又踢一次。
            sessionSeq.set(decision.userId, handoff.seq);
            stats.handoffs++;
            return;
          }
          // miss（属主已经没有这个实体）：让它清理残留，本节点走兜底重建。
          opts.bus.publish(ticketSubject(prev.nodeId), envelopeBytes(MsgType.MSG_NOTIFY, 'hub.sessionReplaced', 0, 0,
            toBinary(HubSessionReplacedSchema, create(HubSessionReplacedSchema, {
              userId: decision.userId,
              entityId: prev.entityId,
              gateName: prev.gateName,
              connId: prev.connId,
              seq: claim.seq,
            }))));
        }

        attachPlayer({
          userId: decision.userId, entityId: decision.entityId, entityType: decision.entityType,
          gateName, connId: fwd.connId, content: decision.content,
        });
        return;
      }

      case 'gate.clientRequest': {
        // REQUEST 与 NOTIFY 共用这个 method，body 形状一致（ClientRequestHub / ClientNotifyHub）
        const needsReply = env.msgType === MsgType.MSG_REQUEST;
        const body = needsReply
          ? fromBinary(ClientRequestHubSchema, env.body)
          : fromBinary(ClientNotifyHubSchema, env.body);
        const e = entities.get(body.entityId);
        if (!e) {
          stats.unknownEntity++;
          if (needsReply) {
            const err = toBinary(ErrorCodeSchema, create(ErrorCodeSchema, {
              code: ERR.NOT_FOUND, detail: `unknown entity: ${body.entityId}`,
            }));
            down.send(fromGate, forwardCallClient(MsgType.MSG_RESPONSE, body.connId, body.entityId, body.method, env.callbackId, err));
          }
          return;
        }
        const ctx: CallContext = { connId: body.connId, gateName: fromGate };
        // 只入队、不等它跑完：同一实体的顺序由它的 Actor 队列保证；这里 await 只会让
        // 一个慢 handler 变成这条链路上后续帧的等待（而帧是各自分派的，等它没有意义）。
        void e.dispatch(body.method, body.content, ctx, needsReply, env.callbackId);
        return;
      }

      case 'gate.clientResponse': {
        const body = fromBinary(ClientResponseHubSchema, env.body);
        const e = entities.get(body.entityId);
        if (!e) {
          stats.unknownEntity++;
          return;
        }
        const status = body.error ? body.error.code : ERR.OK;
        e.onClientResponse(env.callbackId, status, body.content);
        return;
      }

      case 'gate.clientDisconnect': {
        const body = fromBinary(ClientDisconnectSchema, env.body);
        stats.disconnects++;
        if (body.entityId) {
          // 错误码 4 = DUPLICATE_LOGIN：这条断开是顶号引起的，立即退役（没有重连可言）。
          // 普通掉线挂宽限期计时器：窗口内重连无感续玩，超窗才退役（onDisconnected）。
          if (body.error?.code === ERR.DUPLICATE_LOGIN) {
            destroyEntity(body.entityId, 'replaced');
          } else {
            onDisconnected(body.entityId);
          }
        }
        return;
      }

      case 'gate.clientUplink': {
        // 框架消息透传（logout / heartbeat）。heartbeat 已由 gate 直接回，正常不会到这里；
        // 只把 logout 的 reason 给业务，其余忽略。
        // 已知缺口：clientUplink 是原样透传，协议里没带 conn_id——要按连接定位时得改 logic_gate.proto
        // （连接的权威清理路径是 gate.clientDisconnect，logout 只是业务通知）。
        try {
          const up: ClientUplink = fromBinary(ClientUplinkSchema, env.body);
          if (up.body?.case === 'logout') {
            opts.onLogout?.(up.body.value.reason);
          }
        } catch {
          stats.badEnvelope++;
        }
        return;
      }

      case 'gate.clientReconnect': {
        // 宽限期内重连：验签在 gate（无状态），这里只判定「实体还在不在」。
        const fwd = fromBinary(GateForwardClientRequestReconnectSchema, env.body);
        const gateName = fwd.gateName || fromGate;
        const e = fwd.userId ? byUser.get(fwd.userId) : undefined;
        if (!e || e.connId === undefined) {
          // 实体已退役（超窗）或被顶：踢线，客户端退回完整 Login。
          stats.reconnectMissed++;
          kick(fwd.connId, gateName, ERR.NOT_AUTHED, '会话已过期，请重新登录');
          return;
        }
        // 重新占位目录（把旧 conn 换成新 conn）：与登录同一条 Lua。
        // 失败照田拒绝——目录是「不能有两个写者」的前提。
        try {
          const claim = await claimUser(e.userId!, e.id, gateName, fwd.connId);
          sessionSeq.set(e.userId!, claim.seq);
        } catch (err) {
          stats.claimFailed++;
          kick(fwd.connId, gateName, ERR.UNKNOWN, err instanceof Error ? err.message : String(err));
          return;
        }
        cancelGrace(e.id);
        e.rebind(fwd.connId, gateName);
        stats.reconnects++;
        // 全量重同步：重发 CreatePlayerEntity（自己的视图）+ 所在组的全部远程实体。
        announcePlayer(gateName, fwd.connId, e.userId!, e.id, e.type, opts.view ? opts.view(e) : new Uint8Array(0));
        for (const g of groups.values()) {
          if (!g.list().includes(e)) continue;
          for (const o of g.list()) {
            if (o !== e) o.createRemoteTo(e, opts.view ? opts.view(o) : new Uint8Array(0));
          }
        }
        return;
      }

      default:
        // 未知路由方法：只有来自 gate 的固定集合才该出现在这条链路上
        stats.badEnvelope++;
        return;
    }
  }

  // ---------------- 节点总线：跨节点顶号 ----------------

  /**
   * 收到"你负责的那个会话已被接管"：踢掉旧连接，让旧实体退役。
   *
   * 只认 seq 更大的通知——跨节点并发登录时会有多条通知在路上，迟到的必须被忽略，
   * 否则会把刚建好的新会话又踢一次。
   */
  function onSessionReplaced(m: {
    userId: string;
    entityId: string;
    gateName: string;
    connId: string;
    seq: bigint;
  }): void {
    const local = sessionSeq.get(m.userId) ?? 0n;
    if (m.seq <= local) return;
    sessionSeq.set(m.userId, m.seq);

    const e = entities.get(m.entityId) ?? byUser.get(m.userId);
    if (!e) return; // 已经退役过了
    stats.replacedByOther++;
    // 用**它自己的** gate 链路踢旧连接：conn_id 只在所属 gate 内有意义。
    if (e.connId !== undefined && e.gateName !== undefined) {
      kick(e.connId, e.gateName, ERR.DUPLICATE_LOGIN, '该账号已在别处登录');
    }
    destroyEntity(e.id, 'replaced');
  }

  async function onNodeMessage(body: Uint8Array): Promise<void> {
    let env;
    try {
      env = fromBinary(EnvelopeSchema, body);
    } catch {
      stats.badEnvelope++;
      return;
    }
    // **先**解回包：应答的 method 是回显的（hub.sessionHandoff），按 method 分发会把它
    // 当成一条新请求——两个节点就会互相回包打乒乓（e2e 之外的单测踩过）。
    if (env.msgType === MsgType.MSG_RESPONSE) {
      const p = nodePending.get(env.callbackId);
      if (!p) { stats.badEnvelope++; return; }
      nodePending.delete(env.callbackId);
      clearTimeout(p.timer);
      p.resolve({ status: env.status, body: env.body });
      return;
    }

    switch (env.method) {
      case 'hub.sessionReplaced':
        onSessionReplaced(fromBinary(HubSessionReplacedSchema, env.body));
        return;
      case 'hub.sessionHandoff':
        await onSessionHandoff(env.callbackId, fromBinary(HubSessionHandoffSchema, env.body));
        return;
      default:
        stats.badEnvelope++;
        return;
    }
  }

  /**
   * 收到别人的顶号交接请求（本节点是**属主**）：把实体 rebind 到新连接并重发实体视图。
   *
   * 三条前置都不满足就回 miss，让发起方走重建：
   *   ① 内存里还有这个实体且 id 对得上（已退役 / 进程重启 → 没有）；
   *   ② 有**新会话所在 gate** 的链路（没有就发不出 createPlayerEntity，gate 就不会绑会话）；
   *   ③ 目录重新占位成功（跨节点"不能有两个写者"的前提）。
   */
  async function onSessionHandoff(callbackId: number, m: {
    userId: string; entityId: string; gateName: string; connId: string;
    seq: bigint; fromNode: string; entityType: string; content: Uint8Array;
  }): Promise<void> {
    const reply = (result: { ok: boolean; reason?: string; seq?: bigint }) => {
      if (!opts.bus) return;
      opts.bus.publish(ticketSubject(m.fromNode || opts.nodeId),
        envelopeBytes(MsgType.MSG_RESPONSE, 'hub.sessionHandoff', callbackId, 0,
          toBinary(HubSessionHandoffResultSchema, create(HubSessionHandoffResultSchema, {
            ok: result.ok,
            reason: result.reason ?? '',
            seq: result.seq ?? 0n,
          }))));
    };

    const e = byUser.get(m.userId);
    if (!e) { reply({ ok: false, reason: 'no_entity' }); return; }
    if (e.id !== m.entityId) { reply({ ok: false, reason: 'entity_mismatch' }); return; }
    if (!links.has(m.gateName)) { reply({ ok: false, reason: 'no_gate' }); return; }

    let seq: bigint;
    try {
      seq = (await claimUser(m.userId, e.id, m.gateName, m.connId)).seq;
    } catch {
      reply({ ok: false, reason: 'claim_failed' });
      return;
    }
    sessionSeq.set(m.userId, seq);

    // 旧连接必须踢掉，否则它还在往旧会话里发上行（两个写者）。
    if (e.connId !== undefined && e.gateName !== undefined) {
      kick(e.connId, e.gateName, ERR.DUPLICATE_LOGIN, '该账号已在别处登录');
    }
    cancelGrace(e.id);
    e.rebind(m.connId, m.gateName);
    stats.rebinds++;
    stats.handoffsIn++;
    // 重发实体视图：gate 收到 hub.createPlayerEntity 就把会话绑到**本节点**并回 LoginResult。
    announcePlayer(m.gateName, m.connId, m.userId, e.id, m.entityType || e.type, m.content);
    reply({ ok: true, seq });
  }

  const disposeBus = opts.bus?.subscribe(ticketSubject(nodeId), (body) => {
    void onNodeMessage(body);
  });

  for (const gate of opts.gates) {
    gate.transport.onData((bytes) => {
      void dispatch(bytes, gate.name);
    });
  }

  /** 停机中：拒新登录（幂等，重复调用无事）。 */
  let shuttingDown = false;

  return {
    nodeId,
    stats,
    timers,
    createEntity,
    ensureEntity,
    entityOf,
    entityOfUser,
    destroyEntity,
    createGroup,
    groupOf,
    destroyGroup,
    global: global_,
    kick,
    /** 退订节点总线（测试与优雅退出用）。 */
    dispose: () => disposeBus?.(),
    /**
     * 优雅停机：拒新登录 → 等所有实体在途调用落地（fence）→ **全量落盘**（挂了 document 的
     * 实体全部 `save()`，不等周期）→ 退役全部实体（onPlayerDestroy 钩子照跑）→ 退总线。
     * **不在这里断 gate 链路、不关存储连接**：那两样由调用方（main.ts，握着 socket 与驱动）做。
     * 重复调用幂等。
     */
    shutdown: async (): Promise<void> => {
      if (shuttingDown) return;
      shuttingDown = true;
      // 时钟先停：停机过程中不再有新的定时工作入队（已在队列里的由下面的 fence 兜住）。
      timers.stop();
      // 宽限期计时器全部取消：停机时不再有“稍后退役”，现在就退役。
      for (const id of [...graceTimers.keys()]) cancelGrace(id);
      for (const p of nodePending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('节点停机'));
      }
      nodePending.clear();
      await Promise.allSettled([...entities.values()].map((e) => e.fence()));
      // 先把在途的退役存档等完，再全量落盘（避免两份并发写同一文档撞版本）。
      await Promise.allSettled([...pendingSaves]);
      await Promise.allSettled([...entities.values()].map((e) => trackSaveAndWait(e)));
      for (const e of [...entities.values()]) {
        destroyEntity(e.id, 'disconnect');
      }
      await Promise.allSettled([...pendingSaves]);
      // 先停各 service 的队列消费，再退总线：未 ack 的消息留在队列里，下次启动接着投。
      await Promise.allSettled((opts.services ?? []).map((svc) => svc.stop()));
      disposeBus?.();
    },
  };
}

export type LogicServer = ReturnType<typeof createLogicServer>;
