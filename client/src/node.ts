// Node 侧传输适配（e2e / 测试 / 工具用）。**Cocos 不要 import 这个文件**——
// `ws` 是 Node 依赖，进 Cocos 构建会炸。Cocos 侧照这个形状包一层自己的 `WebSocket`。

import WebSocket from 'ws';

import type { ClientTransport } from './transport';

export interface NodeTransportOptions {
  /** 自签证书/内网场景跳过证书链校验（生产不要开）。 */
  rejectUnauthorized?: boolean;
  /** 额外 headers（带渠道鉴权时用）。 */
  headers?: Record<string, string>;
}

/** 传输工厂：每次调用给一个**新**连接（ws 的连接是一次性的，重连必须换新实例）。 */
export function nodeTransport(opts: NodeTransportOptions = {}): () => ClientTransport {
  return () => {
    let ws: WebSocket | undefined;
    let openCb: (() => void) | undefined;
    let dataCb: ((bytes: Uint8Array) => void) | undefined;
    let closeCb: (() => void) | undefined;
    let failCb: ((err: unknown) => void) | undefined;
    let userClosed = false;

    return {
      open(url: string): void {
        ws = new WebSocket(url, {
          rejectUnauthorized: opts.rejectUnauthorized ?? true,
          headers: opts.headers,
        });
        ws.binaryType = 'arraybuffer';
        ws.on('open', () => openCb?.());
        ws.on('message', (data) => {
          const bytes = typeof data === 'string'
            ? new TextEncoder().encode(data)
            : new Uint8Array(data as ArrayBuffer);
          dataCb?.(bytes);
        });
        ws.on('error', (err) => failCb?.(err));
        ws.on('close', () => {
          if (!userClosed) closeCb?.();
          failCb = undefined; // 关闭后错误已无意义
        });
      },
      send(bytes: Uint8Array): void {
        ws?.send(bytes);
      },
      onOpen(cb) { openCb = cb; },
      onData(cb) { dataCb = cb; },
      onClose(cb) { closeCb = cb; },
      onFailed(cb) { failCb = cb; },
      close(): void {
        userClosed = true;
        ws?.close();
      },
      drop(): void {
        // terminate：立刻断（不等关闭握手），onClose 的 userClosed=false → 触发重连
        ws?.terminate();
      },
    };
  };
}
