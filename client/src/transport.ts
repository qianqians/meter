// 传输抽象：SDK 核心不认识 socket——Cocos 用它自己的 `WebSocket`，Node 用 `node.ts` 的 ws 适配，
// e2e/单测用假实现。字节怎么到对端是平台的事；帧与信封是 SDK 的事。

/** 一个能收发字节流的双向通道（实现方负责把 message 事件切成字节回调）。 */
export interface ClientTransport {
  /** 开始连接（异步：成败通过 onOpen / onFailed 回调）。 */
  open(url: string): void;
  /** 发一段字节（SDK 已封好帧）。 */
  send(bytes: Uint8Array): void;
  onOpen(cb: () => void): void;
  onData(cb: (bytes: Uint8Array) => void): void;
  onClose(cb: () => void): void;
  onFailed(cb: (err: unknown) => void): void;
  /** 主动关闭（不触发重连：用户登出走这条）。 */
  close(): void;
  /**
   * 模拟网络掉线（硬断，走重连路径）。**可选**：测试/诊断用；
   * 没有实现时调用方无法区分“用户关”与“网络断”。
   */
  drop?(): void;
}

/** 重连退避参数。 */
export interface BackoffOptions {
  /** 第一次重连前等多久（默认 500ms）。 */
  initialMs?: number;
  /** 上限（默认 10s）。 */
  maxMs?: number;
  /** 倍率（默认 2）。 */
  factor?: number;
}

export function backoffDelay(attempt: number, opts: BackoffOptions = {}): number {
  const initial = opts.initialMs ?? 500;
  const max = opts.maxMs ?? 10_000;
  const factor = opts.factor ?? 2;
  const ms = Math.min(initial * Math.pow(factor, attempt), max);
  return ms;
}
