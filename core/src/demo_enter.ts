// EnterService / Service 的**端到端样板**（演示与 e2e 用，不是业务实现）。
//
// 分工（对应 core/SPEC.md「多 service 扇出」）：
//
//   gate.clientLogin ──► DemoEnterService.login()         认证：token → user_id
//                    └─► DemoEnterService.enterService() 编排：逐个 requestService()
//                          └─► WorkQueue `svc.scene`（至少一次 + 幂等键）
//                                └─► SceneService.onRequestService()
//                                      └─► host.createPlayer() → hub.createPlayerEntity
//                                            └─► gate 把会话绑上，回 LoginResult
//
// **入口节点不建实体**：LoginResult 是场景 service 发 `createPlayerEntity` 之后由 gate 回的。
// 这也是为什么"场景先行"是自然的——谁先建好实体，谁就先让客户端拿到 LoginResult。
//
// 单进程 / 多进程是同一份代码：
//   · 单进程样板（main 的 demo.mode=enter、e2e）：入口与 scene 在同一个 createLogicServer 里；
//   · 多进程：入口节点只挂 enterService，scene 节点只挂 services（各自的 nodeId 不同），
//     workQueue 换成 JetStream、serviceState 换成 Redis（见 main.ts 注释）。
//
// ⚠️ 已知边界（不是这个样板能解决的）：service 侧 `createPlayer` 走本地三条顶号规则，
// **没有再向会话目录 claim**。单进程/单 gate 下没问题；跨节点部署时"同一用户由哪个节点写"
// 仍要靠后续的顶号/迁移扇出补（core/SPEC「多 service 扇出」末段）。

import { create, fromBinary, toBinary } from '@bufbuild/protobuf';

import { LoginSchema, type Login } from './gen/gate_pb';
import { ClientRequestServiceSchema, type ClientRequestService } from './gen/logic_logic_pb';
import { RefreshEntitySchema } from './gen/client_pb';
import { EnterService, type LoginContext, type ServiceTarget } from './enter_service';
import { Service, type ServiceOptions } from './service';

/** 玩家的实体 id 约定：`e-{userId}`（单实体登录与 service 建实体共用，客户端/日志看得懂）。 */
export function demoEntityId(userId: string): string {
  return `e-${userId}`;
}

/** 玩家的 user id 约定：token 非空就是 `u-{token}`（与 main.ts 的演示桩一致）。 */
export function demoUserId(login: Login): string | null {
  return login.token ? `u-${login.token}` : null;
}

export interface DemoEnterServiceOptions {
  /** 本入口节点的 id（单进程样板 = 目标 service 所在节点）。 */
  nodeId: string;
  /** 扇出的 service 名（默认 `['scene']`）。 */
  services?: string[];
}

/**
 * 入口服务样板：**认证 + 编排**，不做别的。
 *
 * 真实业务把 `login()` 换成 token 校验/封号/灰度，把 `enterService()` 换成"按玩家状态决定
 * 扇出哪些 service"即可；投递、幂等、在线表都在基类里。
 */
export class DemoEnterService extends EnterService {
  constructor(opts: DemoEnterServiceOptions) {
    const services = opts.services ?? ['scene'];
    const targets: ServiceTarget[] = services.map((name) => ({ name, node: opts.nodeId }));
    super(targets);
  }

  /** 认证：登录消息解不开或没有 token → null（gate 会踢线并回 NOT_AUTHED）。 */
  login(ctx: LoginContext): string | null {
    let login: Login;
    try {
      login = fromBinary(LoginSchema, ctx.content);
    } catch {
      return null;
    }
    return demoUserId(login);
  }

  /** 编排：当前只有一个场景 service，逐个投出去（每个 service 一条消息）。 */
  async enterService(userId: string, ctx: LoginContext): Promise<void> {
    for (const target of this.targets) {
      await this.requestService(create(ClientRequestServiceSchema, {
        service: target.name,
        gate: ctx.gateName,
        connId: ctx.connId,
        userId,
        content: ctx.content,
      }));
    }
  }
}

/**
 * 场景 service 样板：收到 `ClientRequestService` 就建/复用玩家实体。
 *
 * `createPlayer` 自带顶号三条规则（同 user+同 id → rebind；换 id / id 被占 → 旧的退役），
 * 而队列又是"至少一次"投递，所以**重复投递天然幂等**，这里不需要自己判重。
 */
export class SceneService extends Service {
  constructor(opts: ServiceOptions = {}) {
    super('scene', opts);
  }

  onRequestService(req: ClientRequestService): void {
    const entityId = demoEntityId(req.userId);
    this.host.createPlayer({
      userId: req.userId,
      entityId,
      entityType: 'player',
      gateName: req.gate,
      connId: req.connId,
      // 初始视图：样例用 RefreshEntity 当"玩家信息"的编码；content 对框架是不透明字节，
      // 业务换成自己的 PlayerInfo 即可（客户端按约定的 schema 解）。
      content: toBinary(RefreshEntitySchema, create(RefreshEntitySchema, {
        entityId,
        entityType: 'player',
        reason: 0,
      })),
    });
  }
}
