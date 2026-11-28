// 演示桩：main.ts 起的裸逻辑节点没有业务，这里给玩家实体挂最小可用的方法表，
// 让 e2e / 手工连测能跑通"登录 → 调用 → 回包"。正式接入时业务用自己的钩子替换
// （见 main.ts 的注释：main 的职责是"把配置变成进程"，不是"写游戏规则"）。

import { create } from '@bufbuild/protobuf';

import { RefreshEntitySchema } from './gen/client_pb';
import type { Entity } from './entity';

/** 给玩家实体挂演示方法表（main.ts 的 onPlayerCreate 里调用）。目前只有一条：entity.attack 回显。 */
export function attachDemoMethods(player: Entity): void {
  player.register('entity.attack', RefreshEntitySchema, RefreshEntitySchema, (req) =>
    create(RefreshEntitySchema, { entityId: `hit-${req.entityId}`, entityType: 'player', reason: 1 }));
}
