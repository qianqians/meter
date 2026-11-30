// Service 基类：**每个 service 一条自己的消息队列**，收 `ClientRequestService` 并建/rebind 自己的对象。
//
// 与 EnterService 对称：
//   · `EnterService.requestService(req)` 把消息投进 `svc.{service}`（至少一次）；
//   · `Service.attach()` 时在自己的队列上开始消费（同一 service 的多个节点共享同一个 durable =
//     队列组，一条消息只被一个节点处理），处理**成功才 ack**。
//
// 子类只实现一件事：`onRequestService(req)`——建对象 / rebind 已有的 / 判定不需要。
// 基类负责队列订阅与 ack、消息解析、停机停消费，并通过 `this.host` 提供
// `entityOfUser` / `entityOf` / `createPlayer`（**与登录路径共用顶号三条规则**，所以重复投递天然幂等）。
//
// **handler 必须幂等**：JetStream 的重投是正常路径（ack 丢了、节点崩了），同一个请求可能进来两次。
// 幂等键就是消息里的 `user_id`（+ service）——"有这个用户的对象就 rebind，没有就建"。

import { fromBinary } from '@bufbuild/protobuf';

import { ClientRequestServiceSchema, type ClientRequestService } from './gen/logic_logic_pb';
import type { Entity } from './entity';
import type { WorkConsumer, WorkQueue } from './workqueue';

/** 建/复用玩家实体的入参（与登录路径同一套语义）。 */
export interface PlayerInput {
  userId: string;
  entityId: string;
  entityType: string;
  gateName: string;
  connId: string;
  /** 发给客户端的视图内容（`hub.createPlayerEntity.content`）。 */
  content: Uint8Array;
}

/**
 * 基类能用的那部分逻辑服能力：查实体、建/复用玩家实体、踢人。
 * 只暴露这些——service 不该直接摸会话表、组表或其它节点的东西。
 */
export interface ServiceHost {
  readonly nodeId: string;
  /** 这个账号在本节点上的活实体（顶号 / 迁移时判断"新建还是 rebind"）。 */
  entityOfUser(userId: string): Entity | undefined;
  entityOf(entityId: string): Entity | undefined;
  /**
   * 建/复用玩家实体并通知 gate 绑会话（顶号三条规则与登录路径完全一致：
   * 同 user+同 id → rebind；同 user 换 id → 旧的退役；id 被别的账号占 → 旧的退役）。
   */
  createPlayer(input: PlayerInput): Entity;
  /** 踢一条连接（gate 会发 KickOff 并断开）。 */
  kick(connId: string, gateName: string, code: number, detail: string): void;
}

export interface ServiceRuntime {
  nodeId: string;
  queue: WorkQueue;
  host: ServiceHost;
}

export interface ServiceOptions {
  /** 消费的 subject；默认 `svc.{name}`（与 EnterService 的 ServiceTarget.subject 对齐）。 */
  subject?: string;
  /**
   * durable 名；默认 `svc_{name}`（**不能带点**：JetStream 的消费者名不允许 `.`/`*`/`>`）。
   * **同一 service 的多个节点必须用同一个 durable**，它们才是一个队列组（一条消息只处理一次）；
   * 不同的 service 不能重名。
   */
  durable?: string;
}

export abstract class Service {
  private runtime: ServiceRuntime | undefined;
  private consumer: WorkConsumer | undefined;

  /** 基类给子类的能力面（`entityOfUser` / `createPlayer` / `kick`）。 */
  protected get host(): ServiceHost {
    if (!this.runtime) throw new Error(`service ${this.name} 还没挂到逻辑服上`);
    return this.runtime.host;
  }

  constructor(
    /** service 名（与 EnterService 的 targets 里那个名字一致）。 */
    readonly name: string,
    private readonly opts: ServiceOptions = {},
  ) {}

  /**
   * 收到一条 `ClientRequestService`：建对象 / rebind / 判定不需要，**resolve 才算处理完**
   * （基类据此 ack）。抛错 = 不 ack，队列会重投。
   */
  abstract onRequestService(req: ClientRequestService): Promise<void> | void;

  /** 框架用：挂上运行时并开始消费（只能挂一次）。 */
  attach(runtime: ServiceRuntime): void {
    if (this.runtime) throw new Error(`service ${this.name} 已经挂过了`);
    this.runtime = runtime;
    const subject = this.opts.subject ?? `svc.${this.name}`;
    this.consumer = runtime.queue.consume(subject, this.durable, async (body) => {
      // 解不开的消息不 ack（会重投）——但重投也没用；这类问题只能在配置/版本侧修。
      // 记一条日志再由调用方决定要不要 dlq（本轮没有 dlq）。
      const req = fromBinary(ClientRequestServiceSchema, body);
      await this.onRequestService(req);
    });
  }

  /** 停止消费（未 ack 的消息留在队列里，下次启动接着投）。 */
  async stop(): Promise<void> {
    await this.consumer?.stop();
    this.consumer = undefined;
  }

  /** 这个 service 消费的 subject（诊断/日志用）。 */
  get subject(): string {
    return this.opts.subject ?? `svc.${this.name}`;
  }

  /** durable 名（诊断/日志用；同 service 多节点必须一致）。 */
  get durable(): string {
    return this.opts.durable ?? `svc_${this.name}`;
  }
}
