// meter-client：平台无关的核心导出。Node 侧传输在 `meter-client/node`（单独入口，
// 免得 `ws` 进 Cocos 构建）。

export { MeterClient, type MeterClientOptions, type EntityView, type ClientEvent, type ClientEventPayloads, type ServerCallReply } from './client';
export { backoffDelay, type BackoffOptions, type ClientTransport } from './transport';
export { FrameError, encodeFrame, decodeFrames, HEADER_SIZE, MAX_PAYLOAD, FLAG_ZSTD, oneWayDelayMs, type Frame } from './frame';
export { EnvelopeSchema, MsgType } from './gen/envelope_pb';
