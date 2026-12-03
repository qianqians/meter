import { AckPolicy } from 'nats';

// 至少一次投递的工作队列：**处理成功才删除消息**。
//
// 为什么不用现有的 `NodeBus`（`natsmq.ts` 的 `Mq`）：它是核心 NATS，at-most-once——断线、
// 消费者崩溃、handler 抛错都会**静默丢消息**。EnterService 扇出的 `ClientRequestService`
// 不能这样：某个 service 没建好对象，玩家就在那个域里"消失"了，而且没人知道。
//
// 契约只有三条：
//   1. `publish(subject, body, { msgId })`：msgId 相同 = 同一条工作（重复发布只留一条）。
//   2. `consume(subject, durable, handler)`：handler **resolve 才 ack**（= 从队列删除）；
//      reject 就不 ack（JetStream 的 ack_wait 到了会重投）。
//   3. 因此 handler 必须**幂等**——重复投递是正常路径，不是异常。
//
// 两个实现：内存（本地/测试，语义一致）与 JetStream（生产）。接口一样，切换不改调用方。

/** 一条工作消息的可选元数据。`msgId` 是幂等键（重复发布只算一条）。 */
export interface WorkPublishOptions {
  msgId?: string;
}

export interface WorkConsumer {
  /** 停止消费（未 ack 的消息留在队列里，下次接着投）。 */
  stop(): Promise<void>;
}

export interface WorkQueue {
  publish(subject: string, body: Uint8Array, opts?: WorkPublishOptions): Promise<void>;
  /**
   * 至少一次消费。`durable` 是消费者名：同一个 durable 再次 consume 是**续传**，
   * 不是从头再放一遍。
   */
  consume(
    subject: string,
    durable: string,
    handler: (body: Uint8Array, msgId: string | undefined) => Promise<void>,
  ): WorkConsumer;
  close(): Promise<void>;
}

// ---------------- 内存实现（测试 / 单节点本地） ----------------

interface PendingItem {
  subject: string;
  body: Uint8Array;
  msgId?: string;
}

interface MemoryConsumer {
  subject: string;
  durable: string;
  handler: (body: Uint8Array, msgId: string | undefined) => Promise<void>;
  stopped: boolean;
}

export interface MemoryWorkQueue extends WorkQueue {
  /**
   * 测试用：把当前排队的消息各投一轮。返回**仍留在队列里**的条数（handler 失败的）。
   * 真实实现里这一步由 JetStream 的 ack_wait 重投完成。
   */
  deliver(): Promise<number>;
  /** 指定 subject（或全部）当前排队的条数。 */
  pending(subject?: string): number;
  /** 已发布过、仍在队列里的 msgId（重复发布不会让这个集合变大）。 */
  pendingMsgIds(): string[];
}

/**
 * 内存版：语义与 JetStream 版一致（成功删除、失败保留、msgId 去重），只是"重投"要手动 `deliver()`。
 */
export function createMemoryWorkQueue(): MemoryWorkQueue {
  const items: PendingItem[] = [];
  const consumers: MemoryConsumer[] = [];

  const sameMsg = (a: PendingItem, subject: string, msgId?: string) =>
    msgId !== undefined && a.subject === subject && a.msgId === msgId;

  const queue: MemoryWorkQueue = {
    async publish(subject, body, opts) {
      // 同一个 msgId 还在队列里：重复发布，忽略（JetStream 的 duplicate window 同效）。
      if (opts?.msgId !== undefined && items.some((it) => sameMsg(it, subject, opts.msgId))) {
        return;
      }
      items.push({ subject, body, msgId: opts?.msgId });
    },

    consume(subject, durable, handler) {
      const c: MemoryConsumer = { subject, durable, handler, stopped: false };
      consumers.push(c);
      return {
        async stop() {
          c.stopped = true;
        },
      };
    },

    async deliver() {
      // 队列语义：一条消息只交给**一个**活着、subject 匹配的消费者（JetStream 的 durable
      // 队列组就是这样）——不是每个消费者都发一份。handler 抛错就留在队列里等重投。
      for (const it of [...items]) {
        const c = consumers.find((x) => !x.stopped && x.subject === it.subject);
        if (!c) continue;
        const idx = items.indexOf(it);
        if (idx < 0) continue;
        try {
          await c.handler(it.body, it.msgId);
        } catch {
          continue; // 失败：留在队列里，等下一次 deliver（= 重投）
        }
        if (items[idx] === it) items.splice(idx, 1); // 成功才删
      }
      return items.length;
    },

    pending(subject) {
      return subject === undefined ? items.length : items.filter((it) => it.subject === subject).length;
    },

    pendingMsgIds() {
      return items.flatMap((it) => (it.msgId === undefined ? [] : [it.msgId]));
    },

    async close() {
      for (const c of consumers) c.stopped = true;
      consumers.length = 0;
    },
  };

  return queue;
}

/**
 * 单节点本地队列的**投递泵**。
 *
 * 内存实现没有服务端自动投递（`deliver()` 由调用方驱动，测试因此能精确控制"什么时候重投"）。
 * 真实进程里得有东西把 `publish` 的消息交给 `consume`——就是它。JetStream 实现不需要，
 * 它自己会推。返回停止函数。
 *
 * 丢给 `deliver()` 的异常不打断泵：单条消息处理失败会被留在队列里等下一轮（与 JetStream 的
 * ack_wait 重投同语义），泵本身挂掉才是事故。
 */
export function startMemoryWorkQueuePump(queue: MemoryWorkQueue, intervalMs = 50): () => void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError(`pump 间隔必须大于 0: ${intervalMs}`);
  }
  const timer = setInterval(() => {
    void queue.deliver().catch((err: unknown) => {
      console.error?.('[workqueue] 内存队列投递失败:', err);
    });
  }, intervalMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}

// ---------------- JetStream 实现（生产） ----------------

export interface JetStreamQueueOptions {
  /** stream 名（不存在会自动建）。 */
  stream: string;
  /** stream 覆盖的 subject（例如 ["svc.>"]）。 */
  subjects: string[];
  /** 等 ack 的时长，默认 30s：handler 跑得比这久就会重投（所以 handler 要幂等且快）。 */
  ackWaitMs?: number;
  /** 最多投几次，默认 -1（不设上限，坏消息会一直重试——必须靠幂等 + 修代码解决）。 */
  maxDeliver?: number;
}

/**
 * JetStream 版。调用方持有 `NatsConnection`（本函数不关它）。
 *
 * 关键点：
 *   · stream 是**持久**的：消息进 stream 才算"没丢"；
 *   · 消费者用 explicit ack：handler 成功才 `ack()`，失败 `nak()`（JetStream 按 ack_wait 重投）；
 *   · `publish` 带 `msgID` 时，JetStream 在 duplicate window 内只保留一条——同一个 msgId
 *     重复发不会让接收方处理两次。
 */
export async function createJetStreamWorkQueue(
  nc: { jetstream(): unknown; jetstreamManager(): Promise<unknown> },
  opts: JetStreamQueueOptions,
): Promise<WorkQueue> {
  // 类型在这里收窄：`nats` 的 JetStream API 形状稳定，但我们只用到下面这几个方法，
  // 用最小结构描述它，测试可以注入假实现。
  const js = nc.jetstream() as {
    publish(subject: string, body: Uint8Array, opts?: { msgID?: string }): Promise<unknown>;
    consumers: { get(stream: string, durable: string): Promise<JsConsumer> };
  };
  const jsm = (await nc.jetstreamManager()) as {
    streams: { info(name: string): Promise<unknown>; add(cfg: unknown): Promise<unknown> };
    consumers: {
      info(stream: string, durable: string): Promise<unknown>;
      add(stream: string, cfg: unknown): Promise<unknown>;
    };
  };

  const ackWaitMs = opts.ackWaitMs ?? 30_000;
  const maxDeliver = opts.maxDeliver ?? -1;

  const ensureStream = async () => {
    try {
      await jsm.streams.info(opts.stream);
    } catch {
      await jsm.streams.add({ name: opts.stream, subjects: opts.subjects });
    }
  };
  await ensureStream();

  const consumers: Array<{ stop(): void }> = [];

  return {
    async publish(subject, body, publishOpts) {
      await js.publish(subject, body, publishOpts?.msgId ? { msgID: publishOpts.msgId } : undefined);
    },

    consume(subject, durable, handler) {
      const state = { stop: () => {} };
      consumers.push(state);
      void (async () => {
        // 消费者不存在就建（filter_subject 限定到本 subject，durable 决定续传位置）。
        try {
          await jsm.consumers.info(opts.stream, durable);
        } catch {
          await jsm.consumers.add(opts.stream, {
            durable_name: durable,
            ack_policy: AckPolicy.Explicit,
            ack_wait: ackWaitMs * 1_000_000, // 纳秒
            max_deliver: maxDeliver,
            filter_subject: subject,
          });
        }
        const consumer = await js.consumers.get(opts.stream, durable);
        const iter = await consumer.consume();
        state.stop = () => void iter.stop();
        for await (const m of iter) {
          try {
            await handler((m as JsMessage).data, (m as JsMessage).headers?.get?.('nats-msg-id') ?? undefined);
            (m as JsMessage).ack();
          } catch {
            (m as JsMessage).nak(); // 不删消息：等 ack_wait 到点重投
          }
        }
      })().catch(() => {
        // 消费循环自己结束了（连接断开 / stream 被删）：未 ack 的消息仍在 stream 里，
        // 下次 consume 会续上。这里不做重连——连接归调用方管。
      });
      return {
        async stop() {
          state.stop();
        },
      };
    },

    async close() {
      for (const c of consumers) c.stop();
      consumers.length = 0;
    },
  };
}

/** JetStream 消息里我们用到的部分（避免把 nats 的完整类型泄漏到调用方）。 */
interface JsMessage {
  data: Uint8Array;
  headers?: { get(key: string): string | undefined };
  ack(): void;
  nak(): void;
}

interface JsConsumer {
  consume(): Promise<AsyncIterable<unknown> & { stop(): void }>;
}
