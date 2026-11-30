// EnterService 的基类：**入口节点只做三件事**——认证、编排、把 ClientRequestService 投出去。
//
// 分工（对应 abelkhan 的 `Service` 抽象类）：
//   · 子类实现 `login()`（认证 → user_id）与 `enterService()`（决定扇出到哪些 service）；
//   · 基类实现 `requestService()`（怎么把一条 `ClientRequestService` 投出去、怎么记账）。
// 子类不碰队列、不开连接、不拼 NATS subject——那些是框架的事。
//
// 为什么不把它做成回调（`onLogin` 那种）：入口节点的状态（目标 service 表、工作队列、在线表）
// 天然属于"一个对象"，回调会把它们散成闭包变量；而且要继承扩展时，回调没有地方挂。

import { create, toBinary } from '@bufbuild/protobuf';

import { ClientRequestServiceSchema, type ClientRequestService } from './gen/logic_logic_pb';
import type { ServiceMap, ServiceState } from './service_state';
import type { WorkQueue } from './workqueue';

/** 一次登录的上下文：客户端在哪台 gate 的哪条连接上，以及请求的原始字节。 */
export interface LoginContext {
  readonly gateName: string;
  readonly connId: string;
  /** 客户端登录请求的原始字节（业务自己解；框架不解释）。 */
  readonly content: Uint8Array;
}

/** 基类要用的运行时（由 `createLogicServer` 注入，子类不关心）。 */
export interface EnterServiceRuntime {
  nodeId: string;
  queue: WorkQueue;
  state: ServiceState;
}

/** 一个目标 service：名字 + 持有它对象的节点 + 投递的 subject（默认 `svc.{name}`）。 */
export interface ServiceTarget {
  name: string;
  node: string;
  /** NATS subject；默认 `svc.{name}`。 */
  subject?: string;
}

/**
 * 基类。子类只实现两个方法：
 *
 * ```ts
 * class MyEnterService extends EnterService {
 *   async login(ctx: LoginContext): Promise<string | null> {
 *     const token = decodeToken(ctx.content);          // 业务自己解
 *     return token ? await verify(token) : null;       // null = 拒绝
 *   }
 *   async enterService(userId: string, ctx: LoginContext): Promise<void> {
 *     for (const svc of ['scene', 'guild', 'rank']) {
 *       await this.requestService(create(ClientRequestServiceSchema, {
 *         service: svc, gate: ctx.gateName, connId: ctx.connId, userId, content: ctx.content,
 *       }));
 *     }
 *   }
 * }
 * ```
 */
export abstract class EnterService {
  private runtime: EnterServiceRuntime | undefined;
  /** 每个玩家最近一次占位用的序号（只增；接管的幂等键会带它）。 */
  private readonly lastSeq = new Map<string, number>();

  constructor(protected readonly targets: ServiceTarget[] = []) {}

  /**
   * 认证：返回 `user_id`；返回 `null`/`undefined` 或抛错 = 拒绝登录（gate 会踢线并回错误码）。
   * 框架不猜业务语义（token 校验、封号、灰度全在这里）。
   */
  abstract login(ctx: LoginContext): Promise<string | null | undefined> | string | null | undefined;

  /**
   * 入口编排：认证通过后调用。通常是"逐个 service 调 `this.requestService()`"，
   * 也可以按玩家状态只扇一部分（场景先行、其余懒加载）。
   */
  abstract enterService(userId: string, ctx: LoginContext): Promise<void> | void;

  /**
   * **基类实现**：把一条 `ClientRequestService` 投给它的 service（至少一次）。
   *
   * - 幂等键 `{user}:{service}:{conn}`：同一次登录重复投不会让接收方处理两次；
   * - 目标 service 必须在构造时给的 `targets` 里（缺失 = 配置错了，直接抛，别静默丢）；
   * - 投出去**之后**才记在线表：没投出去就不该声称"这个人在这个 service 上有对象"。
   */
  async requestService(req: ClientRequestService): Promise<void> {
    const rt = this.runtime;
    if (!rt) {
      throw new Error('EnterService 还没挂到逻辑服上（createLogicServer 忘了传 enterService？）');
    }
    const target = this.targets.find((t) => t.name === req.service);
    if (!target) {
      throw new Error(`EnterService 不认识 service "${req.service}"（请写进 targets 配置）`);
    }

    const subject = target.subject ?? `svc.${req.service}`;
    const msgId = `${req.userId}:${req.service}:${req.connId}`;
    await rt.queue.publish(subject, toBinary(ClientRequestServiceSchema, create(ClientRequestServiceSchema, {
      service: req.service,
      gate: req.gate,
      connId: req.connId,
      userId: req.userId,
      content: req.content,
    })), { msgId });

    // 记进"这个人在哪些 service 有对象"。整份读改写：唯一写者是 EnterService（见 service_state）。
    const map: ServiceMap = await rt.state.load(req.userId);
    const seq = (this.lastSeq.get(req.userId) ?? 0) + 1;
    this.lastSeq.set(req.userId, seq);
    map[req.service] = { node: target.node, seq, gate: req.gate, conn: req.connId };
    await rt.state.save(req.userId, map);
  }

  /** 上次登录时这个玩家在哪些 service 有对象（子类编排时用）。 */
  async previousServices(userId: string): Promise<ServiceMap> {
    if (!this.runtime) throw new Error('EnterService 还没挂到逻辑服上');
    return this.runtime.state.load(userId);
  }

  /** 玩家彻底离线时清掉在线表（子类在业务判定"不再回来"时调）。 */
  async forget(userId: string): Promise<void> {
    if (!this.runtime) throw new Error('EnterService 还没挂到逻辑服上');
    this.lastSeq.delete(userId);
    await this.runtime.state.remove(userId);
  }

  /** 框架用：挂上运行时。只能挂一次。 */
  attach(runtime: EnterServiceRuntime): void {
    if (this.runtime) throw new Error('EnterService 已经挂过了');
    this.runtime = runtime;
  }
}
