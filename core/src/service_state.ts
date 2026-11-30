// EnterService 的"多 service 在线表"：一个玩家在哪些 service 上有对象、分别落在哪个节点。
//
// 形状：`svc:{userId}` = 一整份 JSON（`{ service: { node, ... } }`），不是 Redis hash。
// 为什么整份存：读写的永远是**整张表**（登录时读旧集合 → 扇出 → 写新集合），
// 一份 JSON 正好一次 GET/SET，也复用了 `CacheClient`（只有 get/set/del 三条命令），
// 不必为它再引一套 hash 接口。
//
// 唯一写者是 EnterService：同一时刻每个玩家只该有一个 EnterService 在写（顶号由会话
// 目录的占位保证），所以整份覆盖写是安全的。跨节点并发写会丢更新——这是已知取舍，
// 真要做多写者，再换成 hash + 字段级更新。

/** 某个 service 上的对象落在哪个节点。其余字段留给接管/迁移用（今天只填 node）。 */
export interface ServiceEntry {
  /** 持有该 service 对象的逻辑节点 id。 */
  node: string;
  /** 会话序号：与 `session:{userId}` 同一套语义，用来挡迟到的接管通知。 */
  seq?: number;
  gate?: string;
  conn?: string;
  entity?: string;
}

export type ServiceMap = Record<string, ServiceEntry>;

export interface ServiceState {
  /** 没有记录（或记录坏了）时返回空对象——"没对象"和"读不到"对调用方是同一种处理：全扇一遍。 */
  load(userId: string): Promise<ServiceMap>;
  /** 整份覆盖写（只带 `node` 也合法）。 */
  save(userId: string, entries: ServiceMap, opts?: { ttlMs?: number }): Promise<void>;
  /** 玩家彻底离线：整条删掉。 */
  remove(userId: string): Promise<void>;
}

export interface ServiceStateOptions {
  /** 键前缀，默认 `svc:`。 */
  keyPrefix?: string;
  /** 记录存活时间，默认 15 分钟：比逻辑层的会话宽限期长得多（宽限期是"实体还在多久"，
   *  这张表是"这个人在哪些域待过"，离线回收由调用方 `remove`）。 */
  ttlMs?: number;
}

const DEFAULT_PREFIX = 'svc:';
const DEFAULT_TTL_MS = 15 * 60_000;

function keyOf(prefix: string, userId: string): string {
  return `${prefix}${userId}`;
}

function parse(raw: string | null): ServiceMap {
  if (raw === null) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: ServiceMap = {};
    for (const [service, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof entry !== 'object' || entry === null) continue;
      const e = entry as Partial<ServiceEntry>;
      if (typeof e.node !== 'string' || e.node === '') continue;
      out[service] = {
        node: e.node,
        ...(typeof e.seq === 'number' ? { seq: e.seq } : {}),
        ...(typeof e.gate === 'string' ? { gate: e.gate } : {}),
        ...(typeof e.conn === 'string' ? { conn: e.conn } : {}),
        ...(typeof e.entity === 'string' ? { entity: e.entity } : {}),
      };
    }
    return out;
  } catch {
    // 坏数据当作"没有记录"：最坏结果是全扇一遍，而 ClientRequestService 是幂等的。
    return {};
  }
}

/** 一层深拷贝：条目是对象，浅拷会让调用方改到存储里的那一份。 */
function cloneMap(m: ServiceMap): ServiceMap {
  return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { ...v }]));
}

/** 内存实现：单节点本地/测试用（没有 TTL 淘汰，靠调用方 `remove`）。 */
export function createMemoryServiceState(): ServiceState {
  const maps = new Map<string, ServiceMap>();
  return {
    async load(userId) {
      return cloneMap(maps.get(userId) ?? {});
    },
    async save(userId, entries) {
      maps.set(userId, cloneMap(entries));
    },
    async remove(userId) {
      maps.delete(userId);
    },
  };
}

/** Redis 实现：复用 `CacheClient`（GET / SET PX / DEL），整份 JSON 存一个键。 */
export function createRedisServiceState(
  cache: { get(key: string): Promise<string | null>; set(key: string, value: string, opts: { PX: number }): Promise<unknown>; del(key: string): Promise<unknown> },
  opts: ServiceStateOptions = {},
): ServiceState {
  const prefix = opts.keyPrefix ?? DEFAULT_PREFIX;
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  return {
    async load(userId) {
      return parse(await cache.get(keyOf(prefix, userId)));
    },
    async save(userId, entries, saveOpts) {
      const ttl = saveOpts?.ttlMs ?? ttlMs;
      await cache.set(keyOf(prefix, userId), JSON.stringify(entries), { PX: ttl });
    },
    async remove(userId) {
      await cache.del(keyOf(prefix, userId));
    },
  };
}
