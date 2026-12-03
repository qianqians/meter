// scripts/e2e.ts
import net2 from "node:net";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { create as create8, toBinary as toBinary8 } from "@bufbuild/protobuf";

// ../client/src/node.ts
import WebSocket from "ws";
function nodeTransport(opts = {}) {
  return () => {
    let ws;
    let openCb;
    let dataCb;
    let closeCb;
    let failCb;
    let userClosed = false;
    return {
      open(url) {
        ws = new WebSocket(url, {
          rejectUnauthorized: opts.rejectUnauthorized ?? true,
          headers: opts.headers
        });
        ws.binaryType = "arraybuffer";
        ws.on("open", () => openCb?.());
        ws.on("message", (data) => {
          const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
          dataCb?.(bytes);
        });
        ws.on("error", (err) => failCb?.(err));
        ws.on("close", () => {
          if (!userClosed) closeCb?.();
          failCb = void 0;
        });
      },
      send(bytes) {
        ws?.send(bytes);
      },
      onOpen(cb) {
        openCb = cb;
      },
      onData(cb) {
        dataCb = cb;
      },
      onClose(cb) {
        closeCb = cb;
      },
      onFailed(cb) {
        failCb = cb;
      },
      close() {
        userClosed = true;
        ws?.close();
      },
      drop() {
        ws?.terminate();
      }
    };
  };
}

// ../client/src/client.ts
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";

// ../client/src/gen/envelope_pb.ts
import { enumDesc, fileDesc, messageDesc } from "@bufbuild/protobuf/codegenv2";
var file_envelope = /* @__PURE__ */ fileDesc("Cg5lbnZlbG9wZS5wcm90bxICZncicgoIRW52ZWxvcGUSHQoIbXNnX3R5cGUYASABKA4yCy5mdy5Nc2dUeXBlEg4KBm1ldGhvZBgCIAEoCRITCgtjYWxsYmFja19pZBgDIAEoDRIOCgZzdGF0dXMYBSABKA0SDAoEYm9keRgEIAEoDEoECAYQECpKCgdNc2dUeXBlEgwKCE1TR19OT05FEAASDwoLTVNHX1JFUVVFU1QQARIQCgxNU0dfUkVTUE9OU0UQAhIOCgpNU0dfTk9USUZZEANCFFoSbWV0ZXIvc2NoZW1hL3BiO3BiYgZwcm90bzM");
var EnvelopeSchema = /* @__PURE__ */ messageDesc(file_envelope, 0);

// ../client/src/gen/gate_pb.ts
import { fileDesc as fileDesc3, messageDesc as messageDesc3 } from "@bufbuild/protobuf/codegenv2";

// ../client/src/gen/common_pb.ts
import { fileDesc as fileDesc2, messageDesc as messageDesc2 } from "@bufbuild/protobuf/codegenv2";
var file_common = /* @__PURE__ */ fileDesc2("Cgxjb21tb24ucHJvdG8SAmZ3IhoKCVNlc3Npb25JZBINCgV2YWx1ZRgBIAEoBCIXCgZOb2RlSWQSDQoFdmFsdWUYASABKAkiFwoJRW50aXR5UmVmEgoKAmlkGAEgASgJIgcKBUVtcHR5IhYKBUJ5dGVzEg0KBXZhbHVlGAEgASgMIjgKCUVycm9yQ29kZRIMCgRjb2RlGAEgASgFEg4KBmRldGFpbBgCIAEoCRINCgVleHRyYRgDIAEoDCIwCgpDYWxsRW50aXR5EhEKCWVudGl0eV9pZBgBIAEoCRIPCgdjb250ZW50GAIgASgMQhRaEm1ldGVyL3NjaGVtYS9wYjtwYmIGcHJvdG8z");
var CallEntitySchema = /* @__PURE__ */ messageDesc2(file_common, 6);

// ../client/src/gen/gate_pb.ts
var file_gate = /* @__PURE__ */ fileDesc3("CgpnYXRlLnByb3RvEgJmdyJPCgVMb2dpbhINCgV0b2tlbhgBIAEoCRIRCglzZXJ2ZXJfaWQYAiABKAkSEgoKY2xpZW50X3ZlchgDIAEoCRIQCghwbGF0Zm9ybRgEIAEoCSJJCglSZWNvbm5lY3QSDwoHY29ubl9pZBgBIAEoCRIUCgxyZXN1bWVfdG9rZW4YAiABKAwSFQoNbGFzdF9yZWN2X3NlcRgDIAEoBCIYCgZMb2dvdXQSDgoGcmVhc29uGAEgASgJIiMKCUhlYXJ0QmVhdBIWCg5jbGllbnRfdGltZV9tcxgBIAEoBCK4AQoMQ2xpZW50VXBsaW5rEhoKBWxvZ2luGAEgASgLMgkuZncuTG9naW5IABIiCglyZWNvbm5lY3QYAiABKAsyDS5mdy5SZWNvbm5lY3RIABIcCgZsb2dvdXQYAyABKAsyCi5mdy5Mb2dvdXRIABIiCgloZWFydGJlYXQYBCABKAsyDS5mdy5IZWFydEJlYXRIABIeCgRjYWxsGAYgASgLMg4uZncuQ2FsbEVudGl0eUgAQgYKBGJvZHlCFFoSbWV0ZXIvc2NoZW1hL3BiO3BiYgZwcm90bzM", [file_common]);
var LoginSchema = /* @__PURE__ */ messageDesc3(file_gate, 0);
var ReconnectSchema = /* @__PURE__ */ messageDesc3(file_gate, 1);
var HeartBeatSchema = /* @__PURE__ */ messageDesc3(file_gate, 3);
var ClientUplinkSchema = /* @__PURE__ */ messageDesc3(file_gate, 4);

// ../client/src/gen/client_pb.ts
import { fileDesc as fileDesc4, messageDesc as messageDesc4 } from "@bufbuild/protobuf/codegenv2";
var file_client = /* @__PURE__ */ fileDesc4("CgxjbGllbnQucHJvdG8SAmZ3In8KDE5vdGlmeUNvbm5JRBIPCgdjb25uX2lkGAEgASgJEhEKCXByb3RvX3ZlchgDIAEoDRIWCg5zZXJ2ZXJfdGltZV9tcxgEIAEoBBIUCgxoZWFydGJlYXRfbXMYBSABKA0SFwoPbWF4X2ZyYW1lX2J5dGVzGAYgASgNSgQIAhADIlwKC0xvZ2luUmVzdWx0Eg8KB3VzZXJfaWQYASABKAkSEQoJZW50aXR5X2lkGAIgASgJEhQKDHJlc3VtZV90b2tlbhgDIAEoDBITCgtmdWxsX3Jlc3luYxgEIAEoCCJNChJDcmVhdGVQbGF5ZXJFbnRpdHkSEQoJZW50aXR5X2lkGAEgASgJEhMKC2VudGl0eV90eXBlGAIgASgJEg8KB2NvbnRlbnQYAyABKAwiTQoSQ3JlYXRlUmVtb3RlRW50aXR5EhEKCWVudGl0eV9pZBgBIAEoCRITCgtlbnRpdHlfdHlwZRgCIAEoCRIPCgdjb250ZW50GAMgASgMIlgKDVJlZnJlc2hFbnRpdHkSEQoJZW50aXR5X2lkGAEgASgJEhMKC2VudGl0eV90eXBlGAIgASgJEg8KB2NvbnRlbnQYAyABKAwSDgoGcmVhc29uGAQgASgNIjEKDERlbGV0ZUVudGl0eRIRCgllbnRpdHlfaWQYASABKAkSDgoGcmVhc29uGAIgASgNIjwKB0tpY2tPZmYSHAoFZXJyb3IYASABKAsyDS5mdy5FcnJvckNvZGUSEwoLcHJvbXB0X2luZm8YAiABKAkiQQoPSGVhcnRCZWF0UmVzdWx0EhYKDmNsaWVudF90aW1lX21zGAEgASgEEhYKDnNlcnZlcl90aW1lX21zGAIgASgEIjcKD1JlY29ubmVjdFJlc3VsdBIPCgdjb25uX2lkGAEgASgJEhMKC2Z1bGxfcmVzeW5jGAIgASgIIjUKCkNhbGxHbG9iYWwSDwoHY29udGVudBgBIAEoDBIWCg5leGNsdWRlX3NvdXJjZRgCIAEoCCJDCgtOb3RpZnlFcnJvchIcCgVlcnJvchgBIAEoCzINLmZ3LkVycm9yQ29kZRIWCg5yZWxhdGVkX21ldGhvZBgCIAEoCSJCCgxTZXJ2ZXJOb3RpY2USDAoEY29kZRgBIAEoDRIMCgR0ZXh0GAIgASgJEhYKDnJldHJ5X2FmdGVyX21zGAMgASgNIogECg5DbGllbnREb3dubGluaxIjCgdjb25uX2lkGAEgASgLMhAuZncuTm90aWZ5Q29ubklESAASIAoFbG9naW4YAiABKAsyDy5mdy5Mb2dpblJlc3VsdEgAEigKCXJlY29ubmVjdBgDIAEoCzITLmZ3LlJlY29ubmVjdFJlc3VsdEgAEigKCWhlYXJ0YmVhdBgEIAEoCzITLmZ3LkhlYXJ0QmVhdFJlc3VsdEgAEi8KDWNyZWF0ZV9wbGF5ZXIYBSABKAsyFi5mdy5DcmVhdGVQbGF5ZXJFbnRpdHlIABIvCg1jcmVhdGVfcmVtb3RlGAYgASgLMhYuZncuQ3JlYXRlUmVtb3RlRW50aXR5SAASJAoHcmVmcmVzaBgHIAEoCzIRLmZ3LlJlZnJlc2hFbnRpdHlIABIiCgZkZWxldGUYCCABKAsyEC5mdy5EZWxldGVFbnRpdHlIABIfCghraWNrX29mZhgJIAEoCzILLmZ3LktpY2tPZmZIABIgCgVlcnJvchgKIAEoCzIPLmZ3Lk5vdGlmeUVycm9ySAASIgoGbm90aWNlGAsgASgLMhAuZncuU2VydmVyTm90aWNlSAASHgoEY2FsbBgMIAEoCzIOLmZ3LkNhbGxFbnRpdHlIABIgCgZnbG9iYWwYDSABKAsyDi5mdy5DYWxsR2xvYmFsSABCBgoEYm9keUIUWhJtZXRlci9zY2hlbWEvcGI7cGJiBnByb3RvMw", [file_common]);
var ClientDownlinkSchema = /* @__PURE__ */ messageDesc4(file_client, 12);

// ../client/src/frame.ts
var HEADER_SIZE = 8;
var MAX_PAYLOAD = 1 << 20;
var FLAG_ZSTD = 1;
var KNOWN_FLAGS = FLAG_ZSTD;
var FrameError = class extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
    this.name = "FrameError";
  }
};
function encodeFrame(frame) {
  const { flags, ts, payload } = frame;
  if ((flags & ~KNOWN_FLAGS) !== 0) {
    throw new FrameError(`\u672A\u77E5 flags \u4F4D: 0b${flags.toString(2)}`, "BAD_FLAGS");
  }
  if (payload.length > MAX_PAYLOAD) {
    throw new FrameError(`payload \u8D85\u8FC7 1 MB: ${payload.length}`, "PAYLOAD_TOO_LARGE");
  }
  const out = new Uint8Array(HEADER_SIZE + payload.length);
  out[0] = flags;
  const len = payload.length;
  out[1] = len & 255;
  out[2] = len >>> 8 & 255;
  out[3] = len >>> 16 & 255;
  out[4] = ts & 255;
  out[5] = ts >>> 8 & 255;
  out[6] = ts >>> 16 & 255;
  out[7] = ts >>> 24 & 255;
  out.set(payload, HEADER_SIZE);
  return out;
}
function decodeFrames(buf, onFrame) {
  let off = 0;
  while (buf.length - off >= HEADER_SIZE) {
    const flags = buf[off];
    if ((flags & ~KNOWN_FLAGS) !== 0) {
      throw new FrameError(`\u672A\u77E5 flags \u4F4D: 0b${flags.toString(2)}`, "BAD_FLAGS");
    }
    const len = buf[off + 1] | buf[off + 2] << 8 | buf[off + 3] << 16;
    if (len > MAX_PAYLOAD) {
      throw new FrameError(`len \u8D85\u8FC7 1 MB: ${len}`, "PAYLOAD_TOO_LARGE");
    }
    if (buf.length - off < HEADER_SIZE + len) break;
    const ts = (buf[off + 4] | buf[off + 5] << 8 | buf[off + 6] << 16 | buf[off + 7] << 24) >>> 0;
    onFrame({ flags, ts, payload: buf.subarray(off + HEADER_SIZE, off + HEADER_SIZE + len) });
    off += HEADER_SIZE + len;
  }
  return off;
}

// ../client/src/transport.ts
function backoffDelay(attempt, opts = {}) {
  const initial = opts.initialMs ?? 500;
  const max = opts.maxMs ?? 1e4;
  const factor = opts.factor ?? 2;
  const ms = Math.min(initial * Math.pow(factor, attempt), max);
  return ms;
}

// ../client/src/client.ts
var MeterClient = class {
  opts;
  handlers = /* @__PURE__ */ new Map();
  transport;
  buf = new Uint8Array(0);
  nextCallbackId = 1;
  pending = /* @__PURE__ */ new Map();
  /** 当前连接（NotifyConnID 下发）。 */
  connId = "";
  /** 上一条连接：重连的 Reconnect.conn_id 要用**旧**值（新 conn_id 到达时保存）。 */
  lastConnId = "";
  suggestedHeartbeatMs = 3e4;
  heartbeatTimer;
  /** 登录结果（resume_token 在这里，重连要用）。 */
  loginResult;
  loggedIn = false;
  kicked = false;
  userClosed = false;
  reconnectAttempt = 0;
  reconnectTimer;
  /** 实体视图（full_resync 时清空重建）。 */
  entities = /* @__PURE__ */ new Map();
  constructor(opts) {
    this.opts = { callTimeoutMs: 5e3, ...opts };
  }
  // ---------------- 事件 ----------------
  on(event, handler) {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }
  emit(event, payload) {
    for (const h of this.handlers.get(event) ?? []) h(payload);
  }
  // ---------------- 连接与登录 ----------------
  /** 建连 + 等 NotifyConnID + 登录（或重连）。resolve = 登录成功。 */
  async connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (fn) => {
        if (!settled) {
          settled = true;
          fn();
        }
      };
      const onConnected = (hello) => {
        this.emit("connected", hello);
        this.loginOrReconnect().then(resolve, (err) => settle(() => reject(err)));
      };
      const onFailed = (err) => {
        settle(() => reject(err instanceof Error ? err : new Error(String(err))));
      };
      this.transport = this.opts.transport();
      this.buf = new Uint8Array(0);
      this.transport.onOpen(() => {
      });
      this.transport.onFailed(onFailed);
      this.transport.onData((bytes) => this.feed(bytes, onConnected));
      this.transport.onClose(() => this.onClosed());
      this.transport.open(this.opts.url);
    });
  }
  /** 首次连接用 login；重连（有 token + 旧 conn）先试 reconnect，被拒退回 login。 */
  async loginOrReconnect() {
    if (this.loginResult !== void 0 && this.loginResult.resumeToken.length > 0 && this.lastConnId !== "") {
      const oldConn = this.lastConnId;
      const saved = this.loginResult;
      this.entities.clear();
      try {
        const down = await this.requestDownlink("client.reconnect", toBinary(ClientUplinkSchema, create(ClientUplinkSchema, {
          body: { case: "reconnect", value: create(ReconnectSchema, { connId: oldConn, resumeToken: saved.resumeToken }) }
        })));
        if (down.body?.case === "reconnect") {
          this.loggedIn = true;
          this.startHeartbeat();
          this.emit("loggedIn", { result: saved, resumed: true });
          return saved;
        }
      } catch {
        this.opts.log?.("[client] \u91CD\u8FDE\u88AB\u62D2\uFF08\u8D85\u7A97/\u6362\u8282\u70B9\uFF09\uFF0C\u9000\u56DE\u5B8C\u6574\u767B\u5F55");
      }
    }
    return this.login();
  }
  /** 完整登录（login REQUEST → LoginResult）。 */
  async login() {
    this.entities.clear();
    const down = await this.requestDownlink("client.login", toBinary(ClientUplinkSchema, create(ClientUplinkSchema, {
      body: { case: "login", value: create(LoginSchema, {
        token: this.opts.token,
        serverId: this.opts.serverId ?? "",
        clientVer: this.opts.clientVer ?? "",
        platform: this.opts.platform ?? ""
      }) }
    })));
    if (down.body?.case !== "login") throw new Error("\u767B\u5F55\u56DE\u5305\u4E0D\u662F LoginResult");
    this.loginResult = down.body.value;
    this.loggedIn = true;
    this.startHeartbeat();
    this.emit("loggedIn", { result: this.loginResult, resumed: false });
    return this.loginResult;
  }
  // ---------------- 调用 ----------------
  /** 客户端 → 服务端实体调用（REQUEST + 配对 + 超时）。schema 值传参，回包类型自动推。 */
  async callEntity(entityId, method, content, rspSchema) {
    const bytes = await this.callEntityBytes(entityId, method, content);
    return fromBinary(rspSchema, bytes);
  }
  /** 不解包版本（内容不是 protobuf 消息时用）。回包取 ClientDownlink.call.content。 */
  async callEntityBytes(entityId, method, content) {
    const uplink = toBinary(ClientUplinkSchema, create(ClientUplinkSchema, {
      body: { case: "call", value: create(CallEntitySchema, { entityId, content }) }
    }));
    const down = await this.requestDownlink(method, uplink);
    if (down.body?.case === "call") return down.body.value.content;
    throw new Error(`\u8C03\u7528 ${method} \u7684\u56DE\u5305\u5F62\u72B6\u4E0D\u5BF9\uFF08${down.body?.case ?? "\u7A7A"}\uFF09`);
  }
  /** NOTIFY 版（不等回包）。 */
  notifyEntity(entityId, method, content) {
    const uplink = toBinary(ClientUplinkSchema, create(ClientUplinkSchema, {
      body: { case: "call", value: create(CallEntitySchema, { entityId, content }) }
    }));
    this.sendEnvelope(3 /* MSG_NOTIFY */, method, 0, uplink);
  }
  /** 客户端 → 服务端的低层装配（login/reconnect/调用共用：REQUEST + 配对 + 超时）。 */
  requestUplink(method, body) {
    const callbackId = this.nextCallbackId++;
    if (this.nextCallbackId > 4294967295) this.nextCallbackId = 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(callbackId);
        reject(new Error(`\u8C03\u7528 ${method} \u8D85\u65F6\uFF08${this.opts.callTimeoutMs}ms\uFF09`));
      }, this.opts.callTimeoutMs);
      this.pending.set(callbackId, { resolve, reject, timer });
      this.sendEnvelope(1 /* MSG_REQUEST */, method, callbackId, body);
    });
  }
  /** requestUplink 的解包版：回包 body 就是 ClientDownlink（协议形状，见 client.proto）。 */
  async requestDownlink(method, body) {
    return fromBinary(ClientDownlinkSchema, await this.requestUplink(method, body));
  }
  /** 发一条信封（封帧 + 发字节）。 */
  sendEnvelope(msgType, method, callbackId, body) {
    const env = toBinary(EnvelopeSchema, create(EnvelopeSchema, { msgType, method, callbackId, body }));
    this.transport?.send(encodeFrame({
      flags: 0,
      ts: Date.now() & 4294967295,
      payload: env
    }));
  }
  // ---------------- 心跳 ----------------
  startHeartbeat() {
    this.stopHeartbeat();
    const ms = Math.max(this.suggestedHeartbeatMs, 1e3);
    this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), ms);
    this.heartbeatTimer.unref?.();
  }
  stopHeartbeat() {
    if (this.heartbeatTimer !== void 0) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = void 0;
  }
  sendHeartbeat() {
    const body = toBinary(ClientUplinkSchema, create(ClientUplinkSchema, {
      body: { case: "heartbeat", value: create(HeartBeatSchema, { clientTimeMs: BigInt(Date.now()) }) }
    }));
    this.sendEnvelope(1 /* MSG_REQUEST */, "client.heartbeat", 0, body);
  }
  // ---------------- 下行 ----------------
  feed(bytes, onConnected) {
    const merged = new Uint8Array(this.buf.length + bytes.length);
    merged.set(this.buf);
    merged.set(bytes, this.buf.length);
    const consumed = decodeFrames(merged, (f) => {
      if (f.payload.length === 0) return;
      try {
        this.onEnvelope(fromBinary(EnvelopeSchema, f.payload), onConnected);
      } catch {
        this.emit("protocolError", void 0);
      }
    });
    this.buf = merged.slice(consumed);
  }
  onEnvelope(env, onConnected) {
    if (env.msgType === 2 /* MSG_RESPONSE */ && env.callbackId > 0) {
      const p = this.pending.get(env.callbackId);
      if (p) {
        this.pending.delete(env.callbackId);
        clearTimeout(p.timer);
        if (env.status === 0) p.resolve(env.body);
        else p.reject(new Error(`\u8BF7\u6C42 ${env.method} \u5931\u8D25 status=${env.status}`));
      }
      return;
    }
    const down = fromBinary(ClientDownlinkSchema, env.body);
    this.onDownlink(env, down.body, onConnected);
  }
  onDownlink(env, body, onConnected) {
    if (body?.case === void 0) return;
    switch (body.case) {
      case "connId":
        this.lastConnId = this.connId;
        this.connId = body.value.connId;
        this.suggestedHeartbeatMs = body.value.heartbeatMs || 3e4;
        this.reconnectAttempt = 0;
        onConnected(body.value);
        return;
      case "createPlayer":
        this.upsertEntity(body.value, "entityCreate");
        return;
      case "createRemote":
        this.upsertEntity(body.value, "remoteCreate");
        return;
      case "refresh":
        this.upsertEntity(body.value, "entityRefresh");
        return;
      case "delete":
        this.entities.delete(body.value.entityId);
        this.emit("entityDelete", body.value.entityId);
        return;
      case "kickOff":
        this.kicked = true;
        this.stopHeartbeat();
        this.emit("kickOff", body.value.error);
        this.transport?.close();
        return;
      case "call": {
        const call = body.value;
        const reply = env.msgType === 1 /* MSG_REQUEST */ && env.callbackId > 0 ? (content) => {
          const uplink = toBinary(ClientUplinkSchema, create(ClientUplinkSchema, {
            body: { case: "call", value: create(CallEntitySchema, { entityId: call.entityId, content }) }
          }));
          this.sendEnvelope(2 /* MSG_RESPONSE */, env.method, env.callbackId, uplink);
        } : void 0;
        this.emit("serverCall", { method: env.method, content: call.content, reply });
        return;
      }
      case "error":
        this.emit("protocolError", body.value.error);
        return;
      case "global": {
        this.emit("serverCall", { method: env.method, content: body.value.content, reply: void 0 });
        return;
      }
      case "notice":
        return;
      default:
        return;
    }
  }
  upsertEntity(m, event) {
    const view = { entityId: m.entityId, entityType: m.entityType, content: m.content };
    this.entities.set(view.entityId, view);
    this.emit(event, view);
  }
  // ---------------- 掉线与重连 ----------------
  onClosed() {
    this.stopHeartbeat();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("\u8FDE\u63A5\u5DF2\u65AD\u5F00"));
    }
    this.pending.clear();
    this.loggedIn = false;
    if (this.userClosed || this.kicked || this.opts.reconnect === false || this.loginResult === void 0) {
      this.emit("closed", void 0);
      return;
    }
    const backoff = this.opts.reconnect === void 0 ? {} : this.opts.reconnect;
    const delay = backoffDelay(this.reconnectAttempt, backoff);
    this.emit("reconnecting", { attempt: this.reconnectAttempt, delayMs: delay });
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      void this.reconnect();
    }, delay);
  }
  async reconnect() {
    try {
      await this.connect();
      this.opts.log?.(`[client] \u91CD\u8FDE\u6210\u529F\uFF08\u7B2C ${this.reconnectAttempt} \u6B21\uFF09`);
    } catch (err) {
      this.opts.log?.(`[client] \u91CD\u8FDE\u5931\u8D25: ${err instanceof Error ? err.message : String(err)}`);
      this.onClosed();
    }
  }
  /** 模拟网络掉线（测试/诊断用）：走自动重连路径，与用户主动 close() 不同。 */
  simulateDrop() {
    this.transport?.drop?.();
  }
  /** 主动关闭（不重连）。 */
  close() {
    this.userClosed = true;
    if (this.reconnectTimer !== void 0) clearTimeout(this.reconnectTimer);
    this.stopHeartbeat();
    this.transport?.close();
  }
  get isConnected() {
    return this.loggedIn;
  }
  get currentConnId() {
    return this.connId;
  }
};

// src/gen/client_pb.ts
import { fileDesc as fileDesc6, messageDesc as messageDesc6 } from "@bufbuild/protobuf/codegenv2";

// src/gen/common_pb.ts
import { fileDesc as fileDesc5, messageDesc as messageDesc5 } from "@bufbuild/protobuf/codegenv2";
var file_common2 = /* @__PURE__ */ fileDesc5("Cgxjb21tb24ucHJvdG8SAmZ3IhoKCVNlc3Npb25JZBINCgV2YWx1ZRgBIAEoBCIXCgZOb2RlSWQSDQoFdmFsdWUYASABKAkiFwoJRW50aXR5UmVmEgoKAmlkGAEgASgJIgcKBUVtcHR5IhYKBUJ5dGVzEg0KBXZhbHVlGAEgASgMIjgKCUVycm9yQ29kZRIMCgRjb2RlGAEgASgFEg4KBmRldGFpbBgCIAEoCRINCgVleHRyYRgDIAEoDCIwCgpDYWxsRW50aXR5EhEKCWVudGl0eV9pZBgBIAEoCRIPCgdjb250ZW50GAIgASgMQhRaEm1ldGVyL3NjaGVtYS9wYjtwYmIGcHJvdG8z");
var ErrorCodeSchema = /* @__PURE__ */ messageDesc5(file_common2, 5);

// src/gen/client_pb.ts
var file_client2 = /* @__PURE__ */ fileDesc6("CgxjbGllbnQucHJvdG8SAmZ3In8KDE5vdGlmeUNvbm5JRBIPCgdjb25uX2lkGAEgASgJEhEKCXByb3RvX3ZlchgDIAEoDRIWCg5zZXJ2ZXJfdGltZV9tcxgEIAEoBBIUCgxoZWFydGJlYXRfbXMYBSABKA0SFwoPbWF4X2ZyYW1lX2J5dGVzGAYgASgNSgQIAhADIlwKC0xvZ2luUmVzdWx0Eg8KB3VzZXJfaWQYASABKAkSEQoJZW50aXR5X2lkGAIgASgJEhQKDHJlc3VtZV90b2tlbhgDIAEoDBITCgtmdWxsX3Jlc3luYxgEIAEoCCJNChJDcmVhdGVQbGF5ZXJFbnRpdHkSEQoJZW50aXR5X2lkGAEgASgJEhMKC2VudGl0eV90eXBlGAIgASgJEg8KB2NvbnRlbnQYAyABKAwiTQoSQ3JlYXRlUmVtb3RlRW50aXR5EhEKCWVudGl0eV9pZBgBIAEoCRITCgtlbnRpdHlfdHlwZRgCIAEoCRIPCgdjb250ZW50GAMgASgMIlgKDVJlZnJlc2hFbnRpdHkSEQoJZW50aXR5X2lkGAEgASgJEhMKC2VudGl0eV90eXBlGAIgASgJEg8KB2NvbnRlbnQYAyABKAwSDgoGcmVhc29uGAQgASgNIjEKDERlbGV0ZUVudGl0eRIRCgllbnRpdHlfaWQYASABKAkSDgoGcmVhc29uGAIgASgNIjwKB0tpY2tPZmYSHAoFZXJyb3IYASABKAsyDS5mdy5FcnJvckNvZGUSEwoLcHJvbXB0X2luZm8YAiABKAkiQQoPSGVhcnRCZWF0UmVzdWx0EhYKDmNsaWVudF90aW1lX21zGAEgASgEEhYKDnNlcnZlcl90aW1lX21zGAIgASgEIjcKD1JlY29ubmVjdFJlc3VsdBIPCgdjb25uX2lkGAEgASgJEhMKC2Z1bGxfcmVzeW5jGAIgASgIIjUKCkNhbGxHbG9iYWwSDwoHY29udGVudBgBIAEoDBIWCg5leGNsdWRlX3NvdXJjZRgCIAEoCCJDCgtOb3RpZnlFcnJvchIcCgVlcnJvchgBIAEoCzINLmZ3LkVycm9yQ29kZRIWCg5yZWxhdGVkX21ldGhvZBgCIAEoCSJCCgxTZXJ2ZXJOb3RpY2USDAoEY29kZRgBIAEoDRIMCgR0ZXh0GAIgASgJEhYKDnJldHJ5X2FmdGVyX21zGAMgASgNIogECg5DbGllbnREb3dubGluaxIjCgdjb25uX2lkGAEgASgLMhAuZncuTm90aWZ5Q29ubklESAASIAoFbG9naW4YAiABKAsyDy5mdy5Mb2dpblJlc3VsdEgAEigKCXJlY29ubmVjdBgDIAEoCzITLmZ3LlJlY29ubmVjdFJlc3VsdEgAEigKCWhlYXJ0YmVhdBgEIAEoCzITLmZ3LkhlYXJ0QmVhdFJlc3VsdEgAEi8KDWNyZWF0ZV9wbGF5ZXIYBSABKAsyFi5mdy5DcmVhdGVQbGF5ZXJFbnRpdHlIABIvCg1jcmVhdGVfcmVtb3RlGAYgASgLMhYuZncuQ3JlYXRlUmVtb3RlRW50aXR5SAASJAoHcmVmcmVzaBgHIAEoCzIRLmZ3LlJlZnJlc2hFbnRpdHlIABIiCgZkZWxldGUYCCABKAsyEC5mdy5EZWxldGVFbnRpdHlIABIfCghraWNrX29mZhgJIAEoCzILLmZ3LktpY2tPZmZIABIgCgVlcnJvchgKIAEoCzIPLmZ3Lk5vdGlmeUVycm9ySAASIgoGbm90aWNlGAsgASgLMhAuZncuU2VydmVyTm90aWNlSAASHgoEY2FsbBgMIAEoCzIOLmZ3LkNhbGxFbnRpdHlIABIgCgZnbG9iYWwYDSABKAsyDi5mdy5DYWxsR2xvYmFsSABCBgoEYm9keUIUWhJtZXRlci9zY2hlbWEvcGI7cGJiBnByb3RvMw", [file_common2]);
var RefreshEntitySchema = /* @__PURE__ */ messageDesc6(file_client2, 4);

// src/gatelink.ts
import net from "node:net";
import { create as create2, toBinary as toBinary2, fromBinary as fromBinary2 } from "@bufbuild/protobuf";

// src/gen/envelope_pb.ts
import { enumDesc as enumDesc2, fileDesc as fileDesc7, messageDesc as messageDesc7 } from "@bufbuild/protobuf/codegenv2";
var file_envelope2 = /* @__PURE__ */ fileDesc7("Cg5lbnZlbG9wZS5wcm90bxICZncicgoIRW52ZWxvcGUSHQoIbXNnX3R5cGUYASABKA4yCy5mdy5Nc2dUeXBlEg4KBm1ldGhvZBgCIAEoCRITCgtjYWxsYmFja19pZBgDIAEoDRIOCgZzdGF0dXMYBSABKA0SDAoEYm9keRgEIAEoDEoECAYQECpKCgdNc2dUeXBlEgwKCE1TR19OT05FEAASDwoLTVNHX1JFUVVFU1QQARIQCgxNU0dfUkVTUE9OU0UQAhIOCgpNU0dfTk9USUZZEANCFFoSbWV0ZXIvc2NoZW1hL3BiO3BiYgZwcm90bzM");
var EnvelopeSchema2 = /* @__PURE__ */ messageDesc7(file_envelope2, 0);

// src/gen/gate_logic_pb.ts
import { fileDesc as fileDesc8, messageDesc as messageDesc8 } from "@bufbuild/protobuf/codegenv2";
var file_gate_logic = /* @__PURE__ */ fileDesc8("ChBnYXRlX2xvZ2ljLnByb3RvEgJmdyIxCglHYXRlSGVsbG8SEQoJZ2F0ZV9uYW1lGAEgASgJEhEKCXByb3RvX3ZlchgCIAEoDSJkCg1HYXRlT3duZXJJbmZvEg8KB25vZGVfaWQYASABKAkSEQoJZ2F0ZV9uYW1lGAIgASgJEg8KB2Nvbm5faWQYAyABKAkSEQoJZW50aXR5X2lkGAQgASgJEgsKA3NlcRgFIAEoBCJyChVIdWJDcmVhdGVQbGF5ZXJFbnRpdHkSDwoHY29ubl9pZBgBIAEoCRIPCgd1c2VyX2lkGAIgASgJEhEKCWVudGl0eV9pZBgDIAEoCRITCgtlbnRpdHlfdHlwZRgEIAEoCRIPCgdjb250ZW50GAUgASgMImEKFUh1YkNyZWF0ZVJlbW90ZUVudGl0eRIPCgdjb25uX2lkGAEgASgJEhEKCWVudGl0eV9pZBgCIAEoCRITCgtlbnRpdHlfdHlwZRgDIAEoCRIPCgdjb250ZW50GAQgASgMIjsKFUh1YkRlbGV0ZVJlbW90ZUVudGl0eRIPCgdjb25uX2lkGAEgASgJEhEKCWVudGl0eV9pZBgCIAEoCSJcChBIdWJSZWZyZXNoRW50aXR5Eg8KB2Nvbm5faWQYASABKAkSEQoJZW50aXR5X2lkGAIgASgJEhMKC2VudGl0eV90eXBlGAMgASgJEg8KB2NvbnRlbnQYBCABKAwiVgoQSHViS2lja09mZkNsaWVudBIPCgdjb25uX2lkGAEgASgJEhwKBWVycm9yGAIgASgLMg0uZncuRXJyb3JDb2RlEhMKC3Byb21wdF9pbmZvGAMgASgJIl8KGEdhdGVGb3J3YXJkSHViQ2FsbENsaWVudBIPCgdjb25uX2lkGAEgASgJEhEKCWVudGl0eV9pZBgCIAEoCRIPCgdjb250ZW50GAMgASgMEg4KBm1ldGhvZBgEIAEoCSJeChdHYXRlRm9yd2FyZEh1YkNhbGxHcm91cBIPCgdjb25uX2lkGAEgAygJEhEKCWVudGl0eV9pZBgCIAEoCRIPCgdjb250ZW50GAMgASgMEg4KBm1ldGhvZBgEIAEoCSJOChhHYXRlRm9yd2FyZEh1YkNhbGxHbG9iYWwSEQoJZW50aXR5X2lkGAEgASgJEg8KB2NvbnRlbnQYAiABKAwSDgoGbWV0aG9kGAMgASgJIj4KCUdhdGVEcmFpbhIPCgdnYXRlX2lkGAEgASgJEhAKCGdyYWNlX21zGAIgASgNEg4KBnJlYXNvbhgDIAEoCUIUWhJtZXRlci9zY2hlbWEvcGI7cGJiBnByb3RvMw", [file_common2]);
var GateHelloSchema = /* @__PURE__ */ messageDesc8(file_gate_logic, 0);
var GateOwnerInfoSchema = /* @__PURE__ */ messageDesc8(file_gate_logic, 1);
var HubCreatePlayerEntitySchema = /* @__PURE__ */ messageDesc8(file_gate_logic, 2);
var HubCreateRemoteEntitySchema = /* @__PURE__ */ messageDesc8(file_gate_logic, 3);
var HubDeleteRemoteEntitySchema = /* @__PURE__ */ messageDesc8(file_gate_logic, 4);
var HubRefreshEntitySchema = /* @__PURE__ */ messageDesc8(file_gate_logic, 5);
var HubKickOffClientSchema = /* @__PURE__ */ messageDesc8(file_gate_logic, 6);
var GateForwardHubCallClientSchema = /* @__PURE__ */ messageDesc8(file_gate_logic, 7);
var GateForwardHubCallGroupSchema = /* @__PURE__ */ messageDesc8(file_gate_logic, 8);
var GateForwardHubCallGlobalSchema = /* @__PURE__ */ messageDesc8(file_gate_logic, 9);

// src/frame.ts
var HEADER_SIZE2 = 8;
var MAX_PAYLOAD2 = 1 << 20;
var FLAG_ZSTD2 = 1;
var KNOWN_FLAGS2 = FLAG_ZSTD2;
var FrameError2 = class extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
    this.name = "FrameError";
  }
};
function encodeFrame2(frame) {
  const { flags, ts, payload } = frame;
  if ((flags & ~KNOWN_FLAGS2) !== 0) {
    throw new FrameError2(`\u672A\u77E5 flags \u4F4D: 0b${flags.toString(2)}`, "BAD_FLAGS");
  }
  if (payload.length > MAX_PAYLOAD2) {
    throw new FrameError2(`payload \u8D85\u8FC7 1 MB: ${payload.length}`, "PAYLOAD_TOO_LARGE");
  }
  const out = new Uint8Array(HEADER_SIZE2 + payload.length);
  out[0] = flags;
  const len = payload.length;
  out[1] = len & 255;
  out[2] = len >>> 8 & 255;
  out[3] = len >>> 16 & 255;
  out[4] = ts & 255;
  out[5] = ts >>> 8 & 255;
  out[6] = ts >>> 16 & 255;
  out[7] = ts >>> 24 & 255;
  out.set(payload, HEADER_SIZE2);
  return out;
}
function decodeFrames2(buf, onFrame) {
  let off = 0;
  while (buf.length - off >= HEADER_SIZE2) {
    const flags = buf[off];
    if ((flags & ~KNOWN_FLAGS2) !== 0) {
      throw new FrameError2(`\u672A\u77E5 flags \u4F4D: 0b${flags.toString(2)}`, "BAD_FLAGS");
    }
    const len = buf[off + 1] | buf[off + 2] << 8 | buf[off + 3] << 16;
    if (len > MAX_PAYLOAD2) {
      throw new FrameError2(`len \u8D85\u8FC7 1 MB: ${len}`, "PAYLOAD_TOO_LARGE");
    }
    if (buf.length - off < HEADER_SIZE2 + len) break;
    const ts = (buf[off + 4] | buf[off + 5] << 8 | buf[off + 6] << 16 | buf[off + 7] << 24) >>> 0;
    onFrame({ flags, ts, payload: buf.subarray(off + HEADER_SIZE2, off + HEADER_SIZE2 + len) });
    off += HEADER_SIZE2 + len;
  }
  return off;
}

// src/gatelink.ts
var HELLO_METHOD = "logic.hello";
var HELLO_ACK_METHOD = "logic.hello.ack";
function createLinkTransport(socket, opts) {
  let sink;
  let pending = new Uint8Array(0);
  const link = {
    send(bytes) {
      socket.write(encodeFrame2({ flags: 0, ts: opts.now() & 4294967295, payload: bytes }));
    },
    onData(cb) {
      sink = cb;
    },
    feed(chunk) {
      const merged = new Uint8Array(pending.length + chunk.length);
      merged.set(pending);
      merged.set(chunk, pending.length);
      const consumed = decodeFrames2(merged, (f) => sink?.(f.payload));
      pending = merged.slice(consumed);
    }
  };
  return link;
}
function connectGate(opts) {
  return new Promise((resolve, reject) => {
    const now = opts.now ?? (() => Date.now());
    const timeoutMs = opts.handshakeTimeoutMs ?? 5e3;
    let settled = false;
    let closed = false;
    let sink;
    const buffered = [];
    const socket = net.createConnection({ host: opts.host, port: opts.port }, () => {
      const hello = toBinary2(EnvelopeSchema2, create2(EnvelopeSchema2, {
        msgType: 3 /* MSG_NOTIFY */,
        method: HELLO_METHOD,
        body: new TextEncoder().encode(opts.nodeId)
      }));
      socket.write(encodeFrame2({ flags: 0, ts: now() & 4294967295, payload: hello }));
    });
    const link = createLinkTransport(socket, { now });
    socket.on("data", (chunk) => {
      link.feed(chunk);
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`\u8FDE gate ${opts.host}:${opts.port} \u7B49 hello.ack \u8D85\u65F6\uFF08${timeoutMs}ms\uFF09`));
    }, timeoutMs);
    timer.unref?.();
    const transport = {
      send: (bytes) => link.send(bytes),
      onData: (cb) => {
        sink = cb;
        for (const b of buffered.splice(0)) cb(b);
      }
    };
    link.onData((bytes) => {
      if (!settled) {
        try {
          const env = fromBinary2(EnvelopeSchema2, bytes);
          if (env.method === HELLO_ACK_METHOD) {
            const hello = fromBinary2(GateHelloSchema, env.body);
            if (!hello.gateName) {
              settled = true;
              clearTimeout(timer);
              socket.destroy();
              reject(new Error("gate \u7684 hello.ack \u91CC\u6CA1\u6709 gate_name"));
              return;
            }
            settled = true;
            clearTimeout(timer);
            resolve({ name: hello.gateName, transport, close: () => socket.destroy() });
            return;
          }
        } catch {
        }
        if (!settled) {
          buffered.push(bytes);
          return;
        }
      }
      sink?.(bytes);
    });
    socket.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    socket.on("close", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`\u8FDE gate ${opts.host}:${opts.port} \u5728\u63E1\u624B\u524D\u88AB\u5173\u95ED`));
      }
      if (!closed) {
        closed = true;
        opts.onClose?.(void 0);
      }
    });
  });
}

// src/server.ts
import { create as create5, fromBinary as fromBinary4, toBinary as toBinary5 } from "@bufbuild/protobuf";

// src/gen/gate_pb.ts
import { fileDesc as fileDesc9, messageDesc as messageDesc9 } from "@bufbuild/protobuf/codegenv2";
var file_gate2 = /* @__PURE__ */ fileDesc9("CgpnYXRlLnByb3RvEgJmdyJPCgVMb2dpbhINCgV0b2tlbhgBIAEoCRIRCglzZXJ2ZXJfaWQYAiABKAkSEgoKY2xpZW50X3ZlchgDIAEoCRIQCghwbGF0Zm9ybRgEIAEoCSJJCglSZWNvbm5lY3QSDwoHY29ubl9pZBgBIAEoCRIUCgxyZXN1bWVfdG9rZW4YAiABKAwSFQoNbGFzdF9yZWN2X3NlcRgDIAEoBCIYCgZMb2dvdXQSDgoGcmVhc29uGAEgASgJIiMKCUhlYXJ0QmVhdBIWCg5jbGllbnRfdGltZV9tcxgBIAEoBCK4AQoMQ2xpZW50VXBsaW5rEhoKBWxvZ2luGAEgASgLMgkuZncuTG9naW5IABIiCglyZWNvbm5lY3QYAiABKAsyDS5mdy5SZWNvbm5lY3RIABIcCgZsb2dvdXQYAyABKAsyCi5mdy5Mb2dvdXRIABIiCgloZWFydGJlYXQYBCABKAsyDS5mdy5IZWFydEJlYXRIABIeCgRjYWxsGAYgASgLMg4uZncuQ2FsbEVudGl0eUgAQgYKBGJvZHlCFFoSbWV0ZXIvc2NoZW1hL3BiO3BiYgZwcm90bzM", [file_common2]);
var LoginSchema2 = /* @__PURE__ */ messageDesc9(file_gate2, 0);
var ClientUplinkSchema2 = /* @__PURE__ */ messageDesc9(file_gate2, 4);

// src/gen/logic_gate_pb.ts
import { fileDesc as fileDesc10, messageDesc as messageDesc10 } from "@bufbuild/protobuf/codegenv2";
var file_logic_gate = /* @__PURE__ */ fileDesc10("ChBsb2dpY19nYXRlLnByb3RvEgJmdyJXChBDbGllbnRSZXF1ZXN0SHViEg8KB2Nvbm5faWQYASABKAkSEQoJZW50aXR5X2lkGAIgASgJEg8KB2NvbnRlbnQYAyABKAwSDgoGbWV0aG9kGAQgASgJImUKEUNsaWVudFJlc3BvbnNlSHViEhEKCWVudGl0eV9pZBgBIAEoCRIcCgVlcnJvchgCIAEoCzINLmZ3LkVycm9yQ29kZRIPCgdjb250ZW50GAMgASgMEg4KBm1ldGhvZBgEIAEoCSJWCg9DbGllbnROb3RpZnlIdWISDwoHY29ubl9pZBgBIAEoCRIRCgllbnRpdHlfaWQYAiABKAkSDwoHY29udGVudBgDIAEoDBIOCgZtZXRob2QYBCABKAkiZQoQQ2xpZW50RGlzY29ubmVjdBIPCgdjb25uX2lkGAEgASgJEg8KB3VzZXJfaWQYAiABKAkSEQoJZW50aXR5X2lkGAMgASgJEhwKBWVycm9yGAQgASgLMg0uZncuRXJyb3JDb2RlImkKIUdhdGVGb3J3YXJkQ2xpZW50UmVxdWVzdFJlY29ubmVjdBIRCglnYXRlX25hbWUYASABKAkSDwoHY29ubl9pZBgCIAEoCRIPCgd1c2VyX2lkGAMgASgJEg8KB2NvbnRlbnQYBCABKAwiQwoMSHViQ2xhaW1Vc2VyEg8KB3VzZXJfaWQYASABKAkSEQoJZW50aXR5X2lkGAIgASgJEg8KB2Nvbm5faWQYAyABKAkibAofR2F0ZUZvcndhcmRDbGllbnRSZXF1ZXN0U2VydmljZRIUCgxzZXJ2aWNlX25hbWUYASABKAkSEQoJZ2F0ZV9uYW1lGAIgASgJEg8KB2Nvbm5faWQYAyABKAkSDwoHY29udGVudBgEIAEoDEIUWhJtZXRlci9zY2hlbWEvcGI7cGJiBnByb3RvMw", [file_common2]);
var ClientRequestHubSchema = /* @__PURE__ */ messageDesc10(file_logic_gate, 0);
var ClientResponseHubSchema = /* @__PURE__ */ messageDesc10(file_logic_gate, 1);
var ClientNotifyHubSchema = /* @__PURE__ */ messageDesc10(file_logic_gate, 2);
var ClientDisconnectSchema = /* @__PURE__ */ messageDesc10(file_logic_gate, 3);
var GateForwardClientRequestReconnectSchema = /* @__PURE__ */ messageDesc10(file_logic_gate, 4);
var HubClaimUserSchema = /* @__PURE__ */ messageDesc10(file_logic_gate, 5);
var GateForwardClientRequestServiceSchema = /* @__PURE__ */ messageDesc10(file_logic_gate, 6);

// src/gen/logic_logic_pb.ts
import { fileDesc as fileDesc11, messageDesc as messageDesc11 } from "@bufbuild/protobuf/codegenv2";
var file_logic_logic = /* @__PURE__ */ fileDesc11("ChFsb2dpY19sb2dpYy5wcm90bxICZnciaQoSSHViU2Vzc2lvblJlcGxhY2VkEg8KB3VzZXJfaWQYASABKAkSEQoJZW50aXR5X2lkGAIgASgJEhEKCWdhdGVfbmFtZRgDIAEoCRIPCgdjb25uX2lkGAQgASgJEgsKA3NlcRgFIAEoBCKhAQoRSHViU2Vzc2lvbkhhbmRvZmYSDwoHdXNlcl9pZBgBIAEoCRIRCgllbnRpdHlfaWQYAiABKAkSEQoJZ2F0ZV9uYW1lGAMgASgJEg8KB2Nvbm5faWQYBCABKAkSCwoDc2VxGAUgASgEEhEKCWZyb21fbm9kZRgGIAEoCRITCgtlbnRpdHlfdHlwZRgHIAEoCRIPCgdjb250ZW50GAggASgMIkIKF0h1YlNlc3Npb25IYW5kb2ZmUmVzdWx0EgoKAm9rGAEgASgIEg4KBnJlYXNvbhgCIAEoCRILCgNzZXEYAyABKAQiaAoUQ2xpZW50UmVxdWVzdFNlcnZpY2USDwoHc2VydmljZRgBIAEoCRIMCgRnYXRlGAIgASgJEg8KB2Nvbm5faWQYAyABKAkSDwoHdXNlcl9pZBgEIAEoCRIPCgdjb250ZW50GAUgASgMIlUKD0Nyb3NzQ2FsbE5vdGlmeRIPCgdzcmNfaHViGAEgASgJEg4KBm1ldGhvZBgCIAEoCRIPCgdjb250ZW50GAMgASgMEhAKCHRyYWNlX2lkGAQgASgJQhRaEm1ldGVyL3NjaGVtYS9wYjtwYmIGcHJvdG8z");
var HubSessionReplacedSchema = /* @__PURE__ */ messageDesc11(file_logic_logic, 0);
var HubSessionHandoffSchema = /* @__PURE__ */ messageDesc11(file_logic_logic, 1);
var HubSessionHandoffResultSchema = /* @__PURE__ */ messageDesc11(file_logic_logic, 2);
var ClientRequestServiceSchema = /* @__PURE__ */ messageDesc11(file_logic_logic, 3);

// src/entity.ts
import {
  create as create3,
  fromBinary as fromBinary3,
  toBinary as toBinary3
} from "@bufbuild/protobuf";

// src/actor.ts
var ActorClosedError = class extends Error {
  constructor() {
    super("actor \u5DF2\u5173\u95ED\uFF1Ajob \u4E0D\u518D\u6267\u884C");
    this.name = "ActorClosedError";
  }
};
var Actor = class {
  /** 待执行区。用 head 下标出队而不是 `shift()`：这是消息热路径，shift 是 O(n)。 */
  q = [];
  head = 0;
  draining = false;
  shutdown = false;
  dropped = 0;
  onError;
  constructor(opts = {}) {
    this.onError = opts.onError ?? (() => {
    });
  }
  get closed() {
    return this.shutdown;
  }
  /** 还没开始执行的 job 数（正在执行的那一条不算，同 abelkhan 的 `PendingCount`）。 */
  get pending() {
    return this.q.length - this.head;
  }
  /** 被 close/丢弃的 job 数（诊断用）。 */
  get droppedCount() {
    return this.dropped;
  }
  /** 入队，不等待。返回 false 表示队列已关闭、这条 job 没有入队。 */
  post(job) {
    return this.push({ run: job });
  }
  /**
   * 入队并拿到这条 job 的结果。
   *
   * job 抛错时**同时**通知调用方（reject）与 `onError`——两者用途不同：调用方要处理失败，
   * onError 负责计数/日志。已关闭时同步 reject（`ActorClosedError`）。
   */
  call(job) {
    return new Promise((resolve, reject) => {
      this.push({
        run: async () => {
          let value;
          try {
            value = await job();
          } catch (err) {
            reject(err);
            throw err;
          }
          resolve(value);
        },
        cancel: reject
      });
    });
  }
  /**
   * 切割点：排在**调用这一刻**已入队的 job 之后，它们全部完成后 resolve。
   *
   * 只能在队列外调用——在 job 里 fence 自己会自锁（它在等包含自己的队列跑空）。
   */
  fence() {
    return this.call(() => {
    });
  }
  /**
   * 关掉队列：不再收新 job，排队中的全部丢弃（`call` 的等待方收到 `ActorClosedError`）。
   * **正在执行的那一条不打断**——JS 没有取消，它会跑完，之后队列才真正空闲。
   */
  close() {
    if (this.shutdown) {
      return;
    }
    this.shutdown = true;
    const rest = this.q.slice(this.head);
    this.q = [];
    this.head = 0;
    this.dropped += rest.length;
    for (const entry of rest) {
      entry.cancel?.(new ActorClosedError());
    }
  }
  // ---------------- 内部 ----------------
  push(entry) {
    if (this.shutdown) {
      entry.cancel?.(new ActorClosedError());
      return false;
    }
    this.q.push(entry);
    if (!this.draining) {
      this.draining = true;
      void this.drain();
    }
    return true;
  }
  async drain() {
    try {
      while (this.head < this.q.length) {
        const entry = this.q[this.head];
        this.head++;
        try {
          await entry.run();
        } catch (err) {
          this.report(err);
        }
      }
      this.q = [];
      this.head = 0;
    } finally {
      this.draining = false;
    }
  }
  report(err) {
    try {
      this.onError(err);
    } catch {
    }
  }
};

// src/entity.ts
var ERR = {
  OK: 0,
  UNKNOWN: 1,
  TIMEOUT: 2,
  /** 未登录 / 会话已失效（重连超窗时用它）。 */
  NOT_AUTHED: 3,
  /** 同账号重复登录：gate 用它踢旧连接，逻辑层用它把这条断开认成“被顶号”。 */
  DUPLICATE_LOGIN: 4,
  NOT_FOUND: 7,
  BAD_FRAME: 10,
  /** 停机/过载拒绝：停机中拒新登录用它（对应 common.proto 的 TARGET_BUSY）。 */
  TARGET_BUSY: 11
};
var RpcError = class extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
    this.name = "RpcError";
  }
};
function envelopeBytes(msgType, method, callbackId, status, body) {
  return toBinary3(EnvelopeSchema2, create3(EnvelopeSchema2, { msgType, method, callbackId, status, body }));
}
function forwardCallClient(msgType, connId, entityId, method, callbackId, content) {
  return envelopeBytes(
    msgType,
    "gate.forwardHubCallClient",
    callbackId,
    0,
    toBinary3(GateForwardHubCallClientSchema, create3(GateForwardHubCallClientSchema, {
      connId,
      entityId,
      method,
      content
    }))
  );
}
var Entity = class {
  id;
  type;
  /** 玩家的连接；怪/NPC 为 undefined。顶号时会换（见 `rebind`），所以不是 readonly。 */
  _connId;
  /** 这条连接在哪台 gate 上（顶号换 gate 时会变，所以不是 readonly）。 */
  _gateName;
  /** 服务端视角的玩家 id（登录时由业务给出）。 */
  userId;
  /** 实体销毁时 Server 调用；业务可以挂清理逻辑（离开场景、存档等）。 */
  onDestroy;
  down;
  actor;
  handlers = /* @__PURE__ */ new Map();
  pending = /* @__PURE__ */ new Map();
  nextCallbackId = 1;
  stats = { unknownMethod: 0, timeout: 0, closed: 0, rebinds: 0 };
  // ---------------- 持久化挂载（见 core/SPEC.md「存储」） ----------------
  // entity 持有 document：登录时业务 load 后挂上，框架在退役/停机时负责 save。
  // server.ts 只通过 persistDocument() 触碰它，不认识 store 的驱动。
  doc;
  /**
   * 挂一份持久化文档（登录 load 之后调）。挂上后：
   * · `touchDocument()` 标脏 → 周期写盘（`startAutoFlush`）会带走它；
   * · 实体退役（掉线超窗 / 被顶 / 停机）时框架自动 `save()`。
   */
  attachDocument(store, doc) {
    this.doc = { store, doc };
  }
  /** 挂的文档（没挂返回 undefined；类型由挂载方窄化）。 */
  get document() {
    return this.doc?.doc;
  }
  /** 业务改完 `document.value` 之后调：标脏 + 登记周期写盘。 */
  touchDocument() {
    if (!this.doc) return;
    this.doc.doc.dirty = true;
    this.doc.store.track(this.doc.doc);
  }
  /** 立即全量落盘（先 PG 后 Redis，版本 CAS）。幂等：不脏就什么都不做。 */
  async persistDocument() {
    if (!this.doc || !this.doc.doc.dirty) return;
    const saved = await this.doc.store.save(this.doc.doc);
    this.doc.doc = saved;
  }
  constructor(id, type, down, opts = {}) {
    this.id = id;
    this.type = type;
    this.down = down;
    this._connId = opts.connId;
    this._gateName = opts.gateName;
    this.userId = opts.userId;
    this.actor = new Actor({ onError: opts.onQueueError });
  }
  /** 队列里还没开始执行的调用数（正在执行的那一条不算）；迁移与诊断用。 */
  get pendingJobs() {
    return this.actor.pending;
  }
  /** 队列是否已关闭（实体已销毁）。 */
  get isClosed() {
    return this.actor.closed;
  }
  get connId() {
    return this._connId;
  }
  get gateName() {
    return this._gateName;
  }
  /** 是否玩家实体（有连接、能主动调客户端）。 */
  get isPlayer() {
    return this._connId !== void 0;
  }
  /**
   * 顶号：把实体重新绑到一条新连接上（**同一个对象**，内存状态不丢）。
   *
   * 旧连接上的在途 `rpcRequest` 一律 reject——它们的回包只会到新连接上，配对号对不上，
   * 留着就是一个永远不 resolve 的 Promise。分派表与队列**不动**：实体还活着。
   */
  rebind(connId, gateName) {
    if (this._connId === void 0) {
      throw new RpcError(`\u5B9E\u4F53 ${this.id}\uFF08${this.type}\uFF09\u6CA1\u6709\u8FDE\u63A5\uFF0C\u4E0D\u80FD\u91CD\u7ED1`, ERR.NOT_FOUND);
    }
    this._connId = connId;
    this._gateName = gateName ?? this._gateName;
    this.stats.rebinds++;
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new RpcError(`\u4F1A\u8BDD\u5DF2\u5207\u6362: ${p.method}`, ERR.NOT_FOUND));
    }
    this.pending.clear();
  }
  // ---------------- 客户端 → 实体（register） ----------------
  /**
   * 注册客户端可调用的方法。同一个方法同时服务 REQUEST（要回包）与 NOTIFY。
   * handler 返回值用 rspSchema 编码后经 RESPONSE 发回（只有 REQUEST 会发）。
   */
  register(method, reqSchema, rspSchema, handler) {
    this.handlers.set(method, async (reqBytes, ctx) => {
      const req = fromBinary3(reqSchema, reqBytes);
      const rsp = await handler(req, ctx);
      return toBinary3(rspSchema, rsp);
    });
  }
  /** 只收 NOTIFY（不回包）的轻量注册（心跳类、操作类上报）。 */
  registerNotify(method, reqSchema, handler) {
    this.handlers.set(method, async (reqBytes, ctx) => {
      const req = fromBinary3(reqSchema, reqBytes);
      await handler(req, ctx);
      return new Uint8Array(0);
    });
  }
  /**
   * 收到一条客户端调用（Server 分派进来）——**只入队**，不当场执行。
   * needsReply：REQUEST 时回包；callbackId 是客户端的配对号，回包原样带回。
   *
   * 返回的 Promise 在这一条 job 跑完后 resolve（调用方可等它，但 Server 不等：顺序由队列保证）。
   * 它**永不 reject**：实体已销毁时静默计数，避免 `void dispatch(...)` 产生未处理拒绝。
   */
  dispatch(method, reqBytes, ctx, needsReply, callbackId = 0) {
    if (this.actor.closed) {
      this.stats.closed++;
      return Promise.resolve();
    }
    return this.actor.call(() => this.runDispatch(method, reqBytes, ctx, needsReply, callbackId)).catch((e) => {
      if (e instanceof ActorClosedError) {
        return;
      }
      throw e;
    });
  }
  /** 切割点：**调用这一刻**已入队的调用全部跑完后 resolve；实体已销毁则 reject。 */
  fence() {
    return this.actor.fence();
  }
  /**
   * 把一段工作放进本实体的串行队列（定时器 / 外部事件用）：与客户端调用共用同一条队列，
   * 所以它读写的状态不会和 handler 交错。返回 false = 队列已关闭（实体销毁）。
   *
   * 定时器服务把它当作 `TimerScope`（见 timers.ts）：`scope.post` 就是这个方法。
   */
  post(job) {
    return this.actor.post(job);
  }
  /** 队列内的真正分派（同一实体串行执行）。 */
  async runDispatch(method, reqBytes, ctx, needsReply, callbackId) {
    const h = this.handlers.get(method);
    if (!h) {
      this.stats.unknownMethod++;
      if (needsReply) {
        this.replyError(ctx.connId, method, callbackId, ERR.NOT_FOUND, `unknown method: ${method}`);
      }
      return;
    }
    try {
      const rspBytes = await h(reqBytes, ctx);
      if (needsReply) {
        this.replyOk(ctx.connId, method, callbackId, rspBytes);
      }
    } catch (e) {
      if (!needsReply) return;
      const detail = e instanceof Error ? e.message : String(e);
      try {
        this.replyError(ctx.connId, method, callbackId, ERR.UNKNOWN, detail);
      } catch {
      }
    }
  }
  // ---------------- 实体 → 客户端（rpcRequest / rpcNotify） ----------------
  /**
   * 服务端调客户端，等回包。返回类型由 RspSchema 推出（同 rpc.ts 的 callEntity）。
   * 只有玩家实体可用（怪没有连接，调了直接拒绝）。
   */
  rpcRequest(method, req, rsp, options = {}) {
    if (this.connId === void 0) {
      return Promise.reject(
        new RpcError(`\u5B9E\u4F53 ${this.id}\uFF08${this.type}\uFF09\u4E0D\u662F\u73A9\u5BB6\uFF0C\u6CA1\u6709\u53EF\u8C03\u7528\u7684\u5BA2\u6237\u7AEF`, ERR.NOT_FOUND)
      );
    }
    const id = this.nextCallbackId++;
    if (this.nextCallbackId > 4294967295) this.nextCallbackId = 1;
    return this.sendRequest(method, req, id, options.timeoutMs ?? 1e4).then((bytes) => fromBinary3(rsp, bytes));
  }
  /** 服务端推客户端，不等回包。 */
  rpcNotify(method, ntf) {
    if (this.connId === void 0) {
      throw new RpcError(`\u5B9E\u4F53 ${this.id}\uFF08${this.type}\uFF09\u4E0D\u662F\u73A9\u5BB6\uFF0C\u6CA1\u6709\u53EF\u63A8\u9001\u7684\u5BA2\u6237\u7AEF`, ERR.NOT_FOUND);
    }
    this.down.send(this._gateName, forwardCallClient(3 /* MSG_NOTIFY */, this.connId, this.id, method, 0, ntf));
  }
  // ---------------- 实体视图同步（组视图的原语） ----------------
  /** 把自己的视图建到某个客户端（组内新成员要看见我）。 */
  createRemoteTo(player, content) {
    if (player.connId === void 0) return;
    this.down.send(player.gateName, envelopeBytes(
      3 /* MSG_NOTIFY */,
      "hub.createRemoteEntity",
      0,
      0,
      toBinary3(HubCreateRemoteEntitySchema, create3(HubCreateRemoteEntitySchema, {
        connId: player.connId,
        entityId: this.id,
        entityType: this.type,
        content
      }))
    ));
  }
  /** 从某个客户端的视图里删掉自己（组内成员离开）。 */
  deleteRemoteFrom(player) {
    if (player.connId === void 0) return;
    this.down.send(player.gateName, envelopeBytes(
      3 /* MSG_NOTIFY */,
      "hub.deleteRemoteEntity",
      0,
      0,
      toBinary3(HubDeleteRemoteEntitySchema, create3(HubDeleteRemoteEntitySchema, {
        connId: player.connId,
        entityId: this.id
      }))
    ));
  }
  /** 给某个客户端刷新自己的视图（属性变化，全量内容）。 */
  refreshTo(player, content) {
    if (player.connId === void 0) return;
    this.down.send(player.gateName, envelopeBytes(
      3 /* MSG_NOTIFY */,
      "hub.refreshEntity",
      0,
      0,
      toBinary3(HubRefreshEntitySchema, create3(HubRefreshEntitySchema, {
        connId: player.connId,
        entityId: this.id,
        entityType: this.type,
        content
      }))
    ));
  }
  // ---------------- 内部 ----------------
  sendRequest(method, body, id, timeout) {
    return new Promise((resolve, reject) => {
      const timer = timeout > 0 ? setTimeout(() => {
        this.pending.delete(id);
        this.stats.timeout++;
        reject(new RpcError(`\u8C03\u7528\u8D85\u65F6: ${method}`, ERR.TIMEOUT));
      }, timeout) : void 0;
      this.pending.set(id, { resolve, reject, timer, method });
      this.down.send(this._gateName, forwardCallClient(1 /* MSG_REQUEST */, this.connId, this.id, method, id, body));
    });
  }
  /** gate.clientResponse 到达（Server 按 entity_id 配对到实体后调用）。 */
  onClientResponse(callbackId, status, body) {
    const p = this.pending.get(callbackId);
    if (!p) return;
    this.pending.delete(callbackId);
    if (p.timer) clearTimeout(p.timer);
    if (status !== ERR.OK) {
      let detail = "";
      try {
        detail = fromBinary3(ErrorCodeSchema, body).detail;
      } catch {
      }
      p.reject(new RpcError(detail || `status=${status}`, status));
    } else {
      p.resolve(body);
    }
  }
  /**
   * 实体销毁：关队列（丢弃排队中的调用、reject 它们）→ reject 在途 rpcRequest → 跑清理钩子。
   * `reason` 原样交给 `onDestroy`，业务据此区分掉线与被顶号。
   */
  destroy(reason = "disconnect") {
    this.actor.close();
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new RpcError(`\u5B9E\u4F53\u9500\u6BC1: ${p.method}`, ERR.NOT_FOUND));
    }
    this.pending.clear();
    this.handlers.clear();
    this.onDestroy?.(reason);
  }
  replyOk(connId, method, callbackId, rspBytes) {
    this.down.send(this._gateName, forwardCallClient(2 /* MSG_RESPONSE */, connId, this.id, method, callbackId, rspBytes));
  }
  replyError(connId, method, callbackId, code, detail) {
    const err = toBinary3(ErrorCodeSchema, create3(ErrorCodeSchema, { code, detail }));
    this.down.send(this._gateName, forwardCallClient(2 /* MSG_RESPONSE */, connId, this.id, method, callbackId, err));
  }
};

// src/group.ts
import { create as create4, toBinary as toBinary4 } from "@bufbuild/protobuf";
var Group = class {
  id;
  members = /* @__PURE__ */ new Set();
  view;
  down;
  stats = { broadcasts: 0 };
  constructor(id, down, view) {
    this.id = id;
    this.down = down;
    this.view = view;
  }
  /**
   * 加入：双向视图同步（仿 abelkhan Group.Join）——
   * 新成员看到所有老成员的实体；每个老成员也看到新成员的实体。
   */
  join(e) {
    if (this.members.has(e)) return;
    const others = [...this.members];
    this.members.add(e);
    if (e.isPlayer) {
      for (const o of others) {
        o.createRemoteTo(e, this.view(o));
      }
    }
    for (const o of others) {
      if (o.isPlayer) {
        e.createRemoteTo(o, this.view(e));
      }
    }
  }
  /** 离开：把自己的视图从所有老成员的客户端里删掉。 */
  leave(e) {
    if (!this.members.delete(e)) return;
    for (const o of this.members) {
      if (o.isPlayer) {
        e.deleteRemoteFrom(o);
      }
    }
  }
  /** 组内成员（快照）。 */
  list() {
    return [...this.members];
  }
  get size() {
    return this.members.size;
  }
  /**
   * 广播给组内所有玩家：gate.forwardHubCallGroup（gate 侧按连接去重）。
   * content 是业务消息的编码字节；entityId 填广播的"来源实体"（可为空）。
   *
   * **按 gate 分组**：一条连接名单只对一台 gate 有意义（`conn_id` 是 gate 内唯一的），
   * 所以组内玩家分散在多台 gate 时，一条广播会变成每台 gate 一条消息。
   */
  rpcNotify(method, content, opts = {}) {
    const byGate = /* @__PURE__ */ new Map();
    for (const e of this.members) {
      if (!e.isPlayer || e.gateName === void 0) continue;
      const list = byGate.get(e.gateName) ?? [];
      list.push(e.connId);
      byGate.set(e.gateName, list);
    }
    this.stats.broadcasts++;
    for (const [gateName, connIds] of byGate) {
      this.down.send(gateName, envelopeBytes(
        3 /* MSG_NOTIFY */,
        "gate.forwardHubCallGroup",
        0,
        0,
        toBinary4(GateForwardHubCallGroupSchema, create4(GateForwardHubCallGroupSchema, {
          connId: connIds,
          entityId: opts.from ?? "",
          method,
          content
        }))
      ));
    }
  }
  /** 清空（服务器停机/组销毁时）：所有成员互相删除视图。 */
  clear() {
    const all = [...this.members];
    for (const leaver of all) {
      this.leave(leaver);
    }
  }
};

// src/timers.ts
var DEFAULT_TICK_MS = 100;
var EntryHeap = class {
  a = [];
  get size() {
    return this.a.length;
  }
  peek() {
    return this.a[0];
  }
  push(e) {
    this.a.push(e);
    this.siftUp(this.a.length - 1);
  }
  pop() {
    if (this.a.length === 0) return void 0;
    const top = this.a[0];
    const last = this.a.pop();
    if (this.a.length > 0) {
      this.a[0] = last;
      this.siftDown(0);
    }
    return top;
  }
  /** 按 scope 扫描（取消时用）。返回命中的条目。 */
  all() {
    return this.a;
  }
  clear() {
    this.a = [];
  }
  less(x, y) {
    return x.due < y.due || x.due === y.due && x.seq < y.seq;
  }
  siftUp(i) {
    while (i > 0) {
      const parent = i - 1 >> 1;
      if (!this.less(this.a[i], this.a[parent])) return;
      [this.a[i], this.a[parent]] = [this.a[parent], this.a[i]];
      i = parent;
    }
  }
  siftDown(i) {
    const n = this.a.length;
    for (; ; ) {
      const l = i * 2 + 1;
      const r = l + 1;
      let smallest = i;
      if (l < n && this.less(this.a[l], this.a[smallest])) smallest = l;
      if (r < n && this.less(this.a[r], this.a[smallest])) smallest = r;
      if (smallest === i) return;
      [this.a[i], this.a[smallest]] = [this.a[smallest], this.a[i]];
      i = smallest;
    }
  }
};
var formatters = /* @__PURE__ */ new Map();
function formatterFor(timeZone) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23"
    });
    formatters.set(timeZone, f);
  }
  return f;
}
function partsOf(ms, fmt) {
  const out = {};
  for (const p of fmt.formatToParts(new Date(ms))) {
    if (p.type === "year" || p.type === "month" || p.type === "day" || p.type === "hour" || p.type === "minute" || p.type === "second") {
      out[p.type] = Number(p.value);
    }
  }
  return out;
}
function zonedToEpoch(year, month, day, hour, minute, second, tz) {
  const fmt = formatterFor(tz);
  const want = Date.UTC(year, month - 1, day, hour, minute, second);
  let ts = want;
  for (let i = 0; i < 3; i++) {
    const p = partsOf(ts, fmt);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = want - asUtc;
    if (diff === 0) break;
    ts += diff;
  }
  return ts;
}
function nextDaily(from, spec, tz, graceMs) {
  const p = partsOf(from, formatterFor(tz));
  let due = zonedToEpoch(p.year, p.month, p.day, spec.hour, spec.minute, spec.second, tz);
  if (due + graceMs <= from) {
    due = zonedToEpoch(p.year, p.month, p.day + 1, spec.hour, spec.minute, spec.second, tz);
  }
  return due;
}
function nextWeekly(from, spec, tz, graceMs) {
  const p = partsOf(from, formatterFor(tz));
  const base = Date.UTC(p.year, p.month - 1, p.day);
  const cur = new Date(base).getUTCDay();
  const delta = (spec.weekday - cur + 7) % 7;
  let due = zonedToEpoch(p.year, p.month, p.day + delta, spec.hour, spec.minute, spec.second, tz);
  if (due + graceMs <= from) {
    due = zonedToEpoch(p.year, p.month, p.day + delta + 7, spec.hour, spec.minute, spec.second, tz);
  }
  return due;
}
function checkInt(name, value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} \u8D8A\u754C: ${value}\uFF08\u5E94\u5728 ${min}..${max}\uFF09`);
  }
}
function createTimerService(opts = {}) {
  const nowFn = opts.now ?? Date.now;
  const timeZone = opts.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  formatterFor(timeZone);
  const defaultTickMs = opts.tickMs ?? DEFAULT_TICK_MS;
  const onError = opts.onError ?? ((err, name) => {
    console.error?.(`[timers] \u5B9A\u65F6\u5668 ${name ?? ""} \u56DE\u8C03\u5931\u8D25:`, err);
  });
  const heap = new EntryHeap();
  const byScope = /* @__PURE__ */ new Map();
  const stats = { fired: 0, errors: 0, skipped: 0, cancelled: 0 };
  let live = 0;
  let seq = 0;
  let driver;
  function untrack(e) {
    const scope = e.opts.scope;
    if (!scope) return;
    const set = byScope.get(scope);
    if (!set) return;
    set.delete(e);
    if (set.size === 0) byScope.delete(scope);
  }
  function track(e) {
    const scope = e.opts.scope;
    if (!scope) return;
    let set = byScope.get(scope);
    if (!set) {
      set = /* @__PURE__ */ new Set();
      byScope.set(scope, set);
    }
    set.add(e);
  }
  function cancelEntry(e) {
    if (e.cancelled) return;
    e.cancelled = true;
    untrack(e);
    if (live > 0) live--;
    stats.cancelled++;
  }
  function report(err, name) {
    stats.errors++;
    try {
      onError(err, name);
    } catch {
    }
  }
  function fire(e) {
    stats.fired++;
    const invoke = () => {
      try {
        const r = e.fn();
        if (typeof r?.then === "function") {
          void r.catch((err) => report(err, e.opts.name));
        }
      } catch (err) {
        report(err, e.opts.name);
      }
    };
    if (e.opts.scope) {
      const ok = e.opts.scope.post(invoke);
      if (!ok) cancelEntry(e);
      return;
    }
    invoke();
  }
  function schedule(e) {
    const handle = {
      get cancelled() {
        return e.cancelled;
      },
      get due() {
        return e.due;
      },
      cancel() {
        cancelEntry(e);
      }
    };
    live++;
    heap.push(e);
    track(e);
    return handle;
  }
  function add(template, due) {
    return schedule({ ...template, due, seq: seq++, cancelled: false });
  }
  const service = {
    after(ms, fn, opts2 = {}) {
      if (!Number.isFinite(ms) || ms < 0) throw new RangeError(`after \u7684\u6BEB\u79D2\u6570\u975E\u6CD5: ${ms}`);
      return add({ fn, opts: opts2 }, nowFn() + ms);
    },
    every(ms, fn, opts2 = {}) {
      if (!Number.isFinite(ms) || ms <= 0) throw new RangeError(`every \u7684\u95F4\u9694\u5FC5\u987B\u5927\u4E8E 0: ${ms}`);
      const due = nowFn() + (opts2.immediate ? 0 : ms);
      return add({ fn, opts: opts2, intervalMs: ms }, due);
    },
    daily(hour, minute, second, fn, opts2 = {}) {
      checkInt("daily.hour", hour, 0, 23);
      checkInt("daily.minute", minute, 0, 59);
      checkInt("daily.second", second, 0, 59);
      const spec = { hour, minute, second };
      return add({ fn, opts: opts2, daily: spec }, nextDaily(nowFn(), spec, timeZone, 1e3));
    },
    weekly(weekday, hour, minute, second, fn, opts2 = {}) {
      checkInt("weekly.weekday", weekday, 0, 6);
      checkInt("weekly.hour", hour, 0, 23);
      checkInt("weekly.minute", minute, 0, 59);
      checkInt("weekly.second", second, 0, 59);
      const spec = { weekday, hour, minute, second };
      return add({ fn, opts: opts2, weekly: spec }, nextWeekly(nowFn(), spec, timeZone, 1e3));
    },
    cancelScope(scope) {
      const set = byScope.get(scope);
      if (!set) return 0;
      const entries = [...set];
      for (const e of entries) cancelEntry(e);
      return entries.length;
    },
    poll(now = nowFn()) {
      let fired = 0;
      for (; ; ) {
        const top = heap.peek();
        if (!top || top.due > now) break;
        heap.pop();
        if (top.cancelled) continue;
        fire(top);
        fired++;
        if (top.cancelled) continue;
        if (top.intervalMs !== void 0) {
          let due = top.due + top.intervalMs;
          if (due <= now) {
            const missed = Math.floor((now - due) / top.intervalMs) + 1;
            due += missed * top.intervalMs;
            stats.skipped += missed;
          }
          top.due = due;
          heap.push(top);
        } else if (top.daily) {
          top.due = nextDaily(now, top.daily, timeZone, 0);
          heap.push(top);
        } else if (top.weekly) {
          top.due = nextWeekly(now, top.weekly, timeZone, 0);
          heap.push(top);
        } else {
          untrack(top);
          if (live > 0) live--;
        }
      }
      return fired;
    },
    start(tickMs = defaultTickMs) {
      if (driver !== void 0) return;
      if (!Number.isFinite(tickMs) || tickMs <= 0) throw new RangeError(`tickMs \u5FC5\u987B\u5927\u4E8E 0: ${tickMs}`);
      driver = setInterval(() => {
        service.poll();
      }, tickMs);
      driver.unref?.();
    },
    stop() {
      if (driver !== void 0) {
        clearInterval(driver);
        driver = void 0;
      }
      for (const e of heap.all()) cancelEntry(e);
      heap.clear();
      byScope.clear();
      live = 0;
    },
    get running() {
      return driver !== void 0;
    },
    get size() {
      return live;
    },
    get stats() {
      return stats;
    },
    get timeZone() {
      return timeZone;
    }
  };
  return service;
}

// src/server.ts
function ticketSubject(nodeId) {
  return `hub_${nodeId}_mq`;
}
function createLogicServer(opts) {
  const { nodeId } = opts;
  const onLogin = opts.onLogin;
  if (opts.enterService) {
    if (!opts.workQueue || !opts.serviceState) {
      throw new Error("enterService \u9700\u8981 workQueue \u4E0E serviceState\uFF08\u57FA\u7C7B\u7528\u5B83\u4EEC\u6295\u9012\u4E0E\u8BB0\u8D26\uFF09");
    }
    opts.enterService.attach({ nodeId, queue: opts.workQueue, state: opts.serviceState });
  }
  if (opts.services && opts.services.length > 0) {
    if (!opts.workQueue) {
      throw new Error("services \u9700\u8981 workQueue\uFF08\u6BCF\u4E2A service \u5728\u81EA\u5DF1\u7684\u961F\u5217\u4E0A\u6D88\u8D39\uFF09");
    }
    const host = { nodeId, entityOf, entityOfUser, createPlayer: attachPlayer, kick };
    for (const svc of opts.services) {
      svc.attach({ nodeId, queue: opts.workQueue, host });
    }
  }
  const view = opts.view ?? (() => new Uint8Array(0));
  const timers = opts.timers ?? createTimerService();
  const entities = /* @__PURE__ */ new Map();
  const byUser = /* @__PURE__ */ new Map();
  const groups = /* @__PURE__ */ new Map();
  const stats = {
    logins: 0,
    enterFannedOut: 0,
    rebinds: 0,
    loginRejected: 0,
    unknownEntity: 0,
    badEnvelope: 0,
    disconnects: 0,
    unknownGate: 0,
    claimFailed: 0,
    replacedByOther: 0,
    reconnects: 0,
    reconnectMissed: 0,
    handoffs: 0,
    handoffsIn: 0,
    handoffMissed: 0,
    nodeTimeouts: 0
  };
  const links = new Map(opts.gates.map((g) => [g.name, g.transport]));
  function sendToGate(gateName, bytes) {
    if (gateName === void 0) {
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
  const claimPending = /* @__PURE__ */ new Map();
  let nextClaimId = 1;
  const sessionSeq = /* @__PURE__ */ new Map();
  function claimUser(userId, entityId, gateName, connId) {
    return new Promise((resolve, reject) => {
      const link = links.get(gateName);
      if (!link) {
        reject(new Error(`\u4F1A\u8BDD\u76EE\u5F55\u5360\u4F4D\u5931\u8D25\uFF1A\u4E0D\u8BA4\u8BC6\u7684 gate ${gateName}`));
        return;
      }
      const id = nextClaimId++;
      if (nextClaimId > 4294967295) nextClaimId = 1;
      const timer = setTimeout(() => {
        claimPending.delete(id);
        reject(new Error("\u4F1A\u8BDD\u76EE\u5F55\u5360\u4F4D\u8D85\u65F6\uFF08gate \u6CA1\u56DE gate.ownerInfo\uFF09"));
      }, 3e3);
      claimPending.set(id, { resolve, reject, timer });
      link.send(envelopeBytes(
        1 /* MSG_REQUEST */,
        "hub.claimUser",
        id,
        0,
        toBinary5(HubClaimUserSchema, create5(HubClaimUserSchema, { userId, entityId, connId }))
      ));
    });
  }
  const nodePending = /* @__PURE__ */ new Map();
  let nextNodeCallback = 1;
  const nodeRequestMs = opts.nodeRequestMs ?? 2e3;
  function requestNode(target, method, body, timeoutMs = nodeRequestMs) {
    if (!opts.bus) return Promise.reject(new Error("\u6CA1\u6709\u8282\u70B9\u603B\u7EBF"));
    const bus = opts.bus;
    const callbackId = nextNodeCallback++;
    if (nextNodeCallback > 4294967295) nextNodeCallback = 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        nodePending.delete(callbackId);
        stats.nodeTimeouts++;
        reject(new Error(`\u8282\u70B9 ${target} \u6CA1\u5728 ${timeoutMs}ms \u5185\u56DE ${method}`));
      }, timeoutMs);
      nodePending.set(callbackId, { resolve, reject, timer });
      bus.publish(
        ticketSubject(target),
        envelopeBytes(1 /* MSG_REQUEST */, method, callbackId, 0, body)
      );
    });
  }
  async function handoffToOwner(ownerNode, m) {
    try {
      const rsp = await requestNode(
        ownerNode,
        "hub.sessionHandoff",
        toBinary5(HubSessionHandoffSchema, create5(HubSessionHandoffSchema, {
          userId: m.userId,
          entityId: m.entityId,
          gateName: m.gateName,
          connId: m.connId,
          seq: m.seq,
          fromNode: nodeId,
          entityType: m.entityType,
          content: m.content
        }))
      );
      if (rsp.status !== 0) return void 0;
      const result = fromBinary4(HubSessionHandoffResultSchema, rsp.body);
      if (!result.ok) {
        stats.handoffMissed++;
        return void 0;
      }
      return { seq: result.seq };
    } catch {
      stats.handoffMissed++;
      return void 0;
    }
  }
  function onOwnerInfo(callbackId, status, body) {
    const p = claimPending.get(callbackId);
    if (!p) return;
    claimPending.delete(callbackId);
    if (p.timer) clearTimeout(p.timer);
    if (status !== 0) {
      p.reject(new RpcError("\u4F1A\u8BDD\u76EE\u5F55\u4E0D\u53EF\u7528", status));
      return;
    }
    const info = fromBinary4(GateOwnerInfoSchema, body);
    p.resolve({
      prev: info.nodeId ? { nodeId: info.nodeId, gateName: info.gateName, connId: info.connId, entityId: info.entityId } : void 0,
      seq: info.seq
    });
  }
  function createEntity(id, type) {
    const e = new Entity(id, type, down);
    entities.set(id, e);
    return e;
  }
  function entityOf(id) {
    return entities.get(id);
  }
  function ensureEntity(id, type) {
    return entities.get(id) ?? createEntity(id, type);
  }
  function entityOfUser(userId) {
    return byUser.get(userId);
  }
  function destroyEntity(id, reason = "disconnect") {
    const e = entities.get(id);
    if (!e) return false;
    cancelGrace(id);
    timers.cancelScope(e);
    for (const g of groups.values()) {
      g.leave(e);
    }
    opts.onPlayerDestroy?.(e, reason);
    trackSave(e);
    e.destroy(reason);
    entities.delete(id);
    if (e.userId !== void 0 && byUser.get(e.userId) === e) {
      byUser.delete(e.userId);
    }
    return true;
  }
  const pendingSaves = /* @__PURE__ */ new Set();
  function trackSave(e) {
    const p = e.persistDocument().catch((err) => {
      console.error?.(`[core] \u5B9E\u4F53 ${e.id} \u5B58\u6863\u5931\u8D25:`, err);
    });
    pendingSaves.add(p);
    void p.finally(() => pendingSaves.delete(p));
  }
  async function trackSaveAndWait(e) {
    try {
      await e.persistDocument();
    } catch (err) {
      console.error?.(`[core] \u5B9E\u4F53 ${e.id} \u505C\u673A\u5B58\u6863\u5931\u8D25:`, err);
    }
  }
  const graceTimers = /* @__PURE__ */ new Map();
  const graceMs = opts.graceMs ?? 3e4;
  function cancelGrace(entityId) {
    const t = graceTimers.get(entityId);
    if (t !== void 0) {
      clearTimeout(t);
      graceTimers.delete(entityId);
    }
  }
  function onDisconnected(entityId) {
    if (graceMs <= 0) {
      destroyEntity(entityId, "disconnect");
      return;
    }
    cancelGrace(entityId);
    const t = setTimeout(() => {
      graceTimers.delete(entityId);
      destroyEntity(entityId, "disconnect");
    }, graceMs);
    t.unref?.();
    graceTimers.set(entityId, t);
  }
  function announcePlayer(gateName, connId, userId, entityId, entityType, content) {
    down.send(gateName, envelopeBytes(
      3 /* MSG_NOTIFY */,
      "hub.createPlayerEntity",
      0,
      0,
      toBinary5(HubCreatePlayerEntitySchema, create5(HubCreatePlayerEntitySchema, {
        connId,
        userId,
        entityId,
        entityType,
        content
      }))
    ));
  }
  function attachPlayer(input) {
    const { userId, entityId, entityType, gateName, connId, content } = input;
    const sameId = entities.get(entityId);
    if (sameId && sameId.userId === userId) {
      cancelGrace(entityId);
      sameId.rebind(connId, gateName);
      stats.rebinds++;
      announcePlayer(gateName, connId, userId, sameId.id, sameId.type, content);
      stats.logins++;
      return sameId;
    }
    const sameUser = byUser.get(userId);
    if (sameUser && sameUser.id !== entityId) {
      destroyEntity(sameUser.id, "replaced");
    }
    if (sameId && sameId.userId !== userId) {
      destroyEntity(sameId.id, "replaced");
    }
    const player = new Entity(entityId, entityType, down, { connId, gateName, userId });
    entities.set(entityId, player);
    byUser.set(userId, player);
    opts.onPlayerCreate?.(player);
    announcePlayer(gateName, connId, userId, entityId, entityType, content);
    stats.logins++;
    return player;
  }
  function createGroup(id) {
    const existing = groups.get(id);
    if (existing) return existing;
    const g = new Group(id, down, view);
    groups.set(id, g);
    return g;
  }
  function groupOf(id) {
    return groups.get(id);
  }
  function destroyGroup(id) {
    groups.get(id)?.clear();
    groups.delete(id);
  }
  const global_ = {
    /**
     * 广播给整个游戏服所有玩家：gate.forwardHubCallGlobal。
     * gate 只把它发给**自己**的全部客户端连接，所以这里要对每台 gate 各发一条。
     */
    rpcNotify(method, content, from = "") {
      const bytes = envelopeBytes(
        3 /* MSG_NOTIFY */,
        "gate.forwardHubCallGlobal",
        0,
        0,
        toBinary5(GateForwardHubCallGlobalSchema, create5(GateForwardHubCallGlobalSchema, {
          entityId: from,
          method,
          content
        }))
      );
      for (const gateName of links.keys()) {
        down.send(gateName, bytes);
      }
    }
  };
  function kick(connId, gateName, code, detail) {
    down.send(gateName, envelopeBytes(
      3 /* MSG_NOTIFY */,
      "hub.kickOffClient",
      0,
      0,
      toBinary5(HubKickOffClientSchema, create5(HubKickOffClientSchema, {
        connId,
        error: create5(ErrorCodeSchema, { code, detail }),
        promptInfo: detail
      }))
    ));
  }
  async function dispatch(bytes, fromGate) {
    let env;
    try {
      env = fromBinary4(EnvelopeSchema2, bytes);
    } catch {
      stats.badEnvelope++;
      return;
    }
    if (env.msgType === 2 /* MSG_RESPONSE */ && env.method === "gate.ownerInfo") {
      onOwnerInfo(env.callbackId, env.status, env.body);
      return;
    }
    switch (env.method) {
      case "gate.clientLogin": {
        const fwd = fromBinary4(GateForwardClientRequestServiceSchema, env.body);
        let login;
        try {
          login = fromBinary4(LoginSchema2, fwd.content);
        } catch {
          stats.badEnvelope++;
          kick(fwd.connId, fwd.gateName || fromGate, ERR.BAD_FRAME, "login body \u89E3\u4E0D\u5F00");
          return;
        }
        const gateName = fwd.gateName || fromGate;
        if (shuttingDown) {
          stats.loginRejected++;
          kick(fwd.connId, gateName, ERR.TARGET_BUSY, "\u8282\u70B9\u6B63\u5728\u505C\u673A");
          return;
        }
        if (opts.enterService) {
          const ctx = { gateName, connId: fwd.connId, content: fwd.content };
          let userId;
          try {
            userId = await opts.enterService.login(ctx);
          } catch (e) {
            stats.loginRejected++;
            kick(fwd.connId, gateName, ERR.NOT_AUTHED, e instanceof Error ? e.message : String(e));
            return;
          }
          if (!userId) {
            stats.loginRejected++;
            kick(fwd.connId, gateName, ERR.NOT_AUTHED, "\u8BA4\u8BC1\u5931\u8D25");
            return;
          }
          try {
            await opts.enterService.enterService(userId, ctx);
          } catch (e) {
            stats.loginRejected++;
            kick(fwd.connId, gateName, ERR.UNKNOWN, e instanceof Error ? e.message : String(e));
            return;
          }
          stats.enterFannedOut++;
          return;
        }
        if (!onLogin) {
          stats.loginRejected++;
          kick(fwd.connId, gateName, ERR.NOT_FOUND, "\u672C\u8282\u70B9\u4E0D\u662F\u5165\u53E3\u670D\u52A1\uFF0C\u767B\u5F55\u8BF7\u6295\u7ED9 EnterService");
          return;
        }
        const decision = onLogin(login, { connId: fwd.connId, gateName });
        if (!decision.ok) {
          stats.loginRejected++;
          kick(fwd.connId, gateName, decision.code, decision.detail);
          return;
        }
        let claim;
        try {
          claim = await claimUser(decision.userId, decision.entityId, gateName, fwd.connId);
          sessionSeq.set(decision.userId, claim.seq);
        } catch (e) {
          stats.claimFailed++;
          kick(fwd.connId, gateName, ERR.UNKNOWN, e instanceof Error ? e.message : String(e));
          return;
        }
        const prev = claim.prev;
        if (prev && prev.nodeId !== nodeId && opts.bus) {
          const handoff = await handoffToOwner(prev.nodeId, {
            userId: decision.userId,
            entityId: decision.entityId,
            // 与属主内存里的不一致时它会回 miss
            gateName,
            connId: fwd.connId,
            seq: claim.seq,
            entityType: decision.entityType,
            content: decision.content
          });
          if (handoff) {
            sessionSeq.set(decision.userId, handoff.seq);
            stats.handoffs++;
            return;
          }
          opts.bus.publish(ticketSubject(prev.nodeId), envelopeBytes(
            3 /* MSG_NOTIFY */,
            "hub.sessionReplaced",
            0,
            0,
            toBinary5(HubSessionReplacedSchema, create5(HubSessionReplacedSchema, {
              userId: decision.userId,
              entityId: prev.entityId,
              gateName: prev.gateName,
              connId: prev.connId,
              seq: claim.seq
            }))
          ));
        }
        attachPlayer({
          userId: decision.userId,
          entityId: decision.entityId,
          entityType: decision.entityType,
          gateName,
          connId: fwd.connId,
          content: decision.content
        });
        return;
      }
      case "gate.clientRequest": {
        const needsReply = env.msgType === 1 /* MSG_REQUEST */;
        const body = needsReply ? fromBinary4(ClientRequestHubSchema, env.body) : fromBinary4(ClientNotifyHubSchema, env.body);
        const e = entities.get(body.entityId);
        if (!e) {
          stats.unknownEntity++;
          if (needsReply) {
            const err = toBinary5(ErrorCodeSchema, create5(ErrorCodeSchema, {
              code: ERR.NOT_FOUND,
              detail: `unknown entity: ${body.entityId}`
            }));
            down.send(fromGate, forwardCallClient(2 /* MSG_RESPONSE */, body.connId, body.entityId, body.method, env.callbackId, err));
          }
          return;
        }
        const ctx = { connId: body.connId, gateName: fromGate };
        void e.dispatch(body.method, body.content, ctx, needsReply, env.callbackId);
        return;
      }
      case "gate.clientResponse": {
        const body = fromBinary4(ClientResponseHubSchema, env.body);
        const e = entities.get(body.entityId);
        if (!e) {
          stats.unknownEntity++;
          return;
        }
        const status = body.error ? body.error.code : ERR.OK;
        e.onClientResponse(env.callbackId, status, body.content);
        return;
      }
      case "gate.clientDisconnect": {
        const body = fromBinary4(ClientDisconnectSchema, env.body);
        stats.disconnects++;
        if (body.entityId) {
          if (body.error?.code === ERR.DUPLICATE_LOGIN) {
            destroyEntity(body.entityId, "replaced");
          } else {
            onDisconnected(body.entityId);
          }
        }
        return;
      }
      case "gate.clientUplink": {
        try {
          const up = fromBinary4(ClientUplinkSchema2, env.body);
          if (up.body?.case === "logout") {
            opts.onLogout?.(up.body.value.reason);
          }
        } catch {
          stats.badEnvelope++;
        }
        return;
      }
      case "gate.clientReconnect": {
        const fwd = fromBinary4(GateForwardClientRequestReconnectSchema, env.body);
        const gateName = fwd.gateName || fromGate;
        const e = fwd.userId ? byUser.get(fwd.userId) : void 0;
        if (!e || e.connId === void 0) {
          stats.reconnectMissed++;
          kick(fwd.connId, gateName, ERR.NOT_AUTHED, "\u4F1A\u8BDD\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55");
          return;
        }
        try {
          const claim = await claimUser(e.userId, e.id, gateName, fwd.connId);
          sessionSeq.set(e.userId, claim.seq);
        } catch (err) {
          stats.claimFailed++;
          kick(fwd.connId, gateName, ERR.UNKNOWN, err instanceof Error ? err.message : String(err));
          return;
        }
        cancelGrace(e.id);
        e.rebind(fwd.connId, gateName);
        stats.reconnects++;
        announcePlayer(gateName, fwd.connId, e.userId, e.id, e.type, opts.view ? opts.view(e) : new Uint8Array(0));
        for (const g of groups.values()) {
          if (!g.list().includes(e)) continue;
          for (const o of g.list()) {
            if (o !== e) o.createRemoteTo(e, opts.view ? opts.view(o) : new Uint8Array(0));
          }
        }
        return;
      }
      default:
        stats.badEnvelope++;
        return;
    }
  }
  function onSessionReplaced(m) {
    const local = sessionSeq.get(m.userId) ?? 0n;
    if (m.seq <= local) return;
    sessionSeq.set(m.userId, m.seq);
    const e = entities.get(m.entityId) ?? byUser.get(m.userId);
    if (!e) return;
    stats.replacedByOther++;
    if (e.connId !== void 0 && e.gateName !== void 0) {
      kick(e.connId, e.gateName, ERR.DUPLICATE_LOGIN, "\u8BE5\u8D26\u53F7\u5DF2\u5728\u522B\u5904\u767B\u5F55");
    }
    destroyEntity(e.id, "replaced");
  }
  async function onNodeMessage(body) {
    let env;
    try {
      env = fromBinary4(EnvelopeSchema2, body);
    } catch {
      stats.badEnvelope++;
      return;
    }
    if (env.msgType === 2 /* MSG_RESPONSE */) {
      const p = nodePending.get(env.callbackId);
      if (!p) {
        stats.badEnvelope++;
        return;
      }
      nodePending.delete(env.callbackId);
      clearTimeout(p.timer);
      p.resolve({ status: env.status, body: env.body });
      return;
    }
    switch (env.method) {
      case "hub.sessionReplaced":
        onSessionReplaced(fromBinary4(HubSessionReplacedSchema, env.body));
        return;
      case "hub.sessionHandoff":
        await onSessionHandoff(env.callbackId, fromBinary4(HubSessionHandoffSchema, env.body));
        return;
      default:
        stats.badEnvelope++;
        return;
    }
  }
  async function onSessionHandoff(callbackId, m) {
    const reply = (result) => {
      if (!opts.bus) return;
      opts.bus.publish(
        ticketSubject(m.fromNode || opts.nodeId),
        envelopeBytes(
          2 /* MSG_RESPONSE */,
          "hub.sessionHandoff",
          callbackId,
          0,
          toBinary5(HubSessionHandoffResultSchema, create5(HubSessionHandoffResultSchema, {
            ok: result.ok,
            reason: result.reason ?? "",
            seq: result.seq ?? 0n
          }))
        )
      );
    };
    const e = byUser.get(m.userId);
    if (!e) {
      reply({ ok: false, reason: "no_entity" });
      return;
    }
    if (e.id !== m.entityId) {
      reply({ ok: false, reason: "entity_mismatch" });
      return;
    }
    if (!links.has(m.gateName)) {
      reply({ ok: false, reason: "no_gate" });
      return;
    }
    let seq;
    try {
      seq = (await claimUser(m.userId, e.id, m.gateName, m.connId)).seq;
    } catch {
      reply({ ok: false, reason: "claim_failed" });
      return;
    }
    sessionSeq.set(m.userId, seq);
    if (e.connId !== void 0 && e.gateName !== void 0) {
      kick(e.connId, e.gateName, ERR.DUPLICATE_LOGIN, "\u8BE5\u8D26\u53F7\u5DF2\u5728\u522B\u5904\u767B\u5F55");
    }
    cancelGrace(e.id);
    e.rebind(m.connId, m.gateName);
    stats.rebinds++;
    stats.handoffsIn++;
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
    shutdown: async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      timers.stop();
      for (const id of [...graceTimers.keys()]) cancelGrace(id);
      for (const p of nodePending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error("\u8282\u70B9\u505C\u673A"));
      }
      nodePending.clear();
      await Promise.allSettled([...entities.values()].map((e) => e.fence()));
      await Promise.allSettled([...pendingSaves]);
      await Promise.allSettled([...entities.values()].map((e) => trackSaveAndWait(e)));
      for (const e of [...entities.values()]) {
        destroyEntity(e.id, "disconnect");
      }
      await Promise.allSettled([...pendingSaves]);
      await Promise.allSettled((opts.services ?? []).map((svc) => svc.stop()));
      disposeBus?.();
    }
  };
}

// src/demo_enter.ts
import { create as create7, fromBinary as fromBinary6, toBinary as toBinary7 } from "@bufbuild/protobuf";

// src/enter_service.ts
import { create as create6, toBinary as toBinary6 } from "@bufbuild/protobuf";
var EnterService = class {
  constructor(targets = []) {
    this.targets = targets;
  }
  runtime;
  /** 每个玩家最近一次占位用的序号（只增；接管的幂等键会带它）。 */
  lastSeq = /* @__PURE__ */ new Map();
  /**
   * **基类实现**：把一条 `ClientRequestService` 投给它的 service（至少一次）。
   *
   * - 幂等键 `{user}:{service}:{conn}`：同一次登录重复投不会让接收方处理两次；
   * - 目标 service 必须在构造时给的 `targets` 里（缺失 = 配置错了，直接抛，别静默丢）；
   * - 投出去**之后**才记在线表：没投出去就不该声称"这个人在这个 service 上有对象"。
   */
  async requestService(req) {
    const rt = this.runtime;
    if (!rt) {
      throw new Error("EnterService \u8FD8\u6CA1\u6302\u5230\u903B\u8F91\u670D\u4E0A\uFF08createLogicServer \u5FD8\u4E86\u4F20 enterService\uFF1F\uFF09");
    }
    const target = this.targets.find((t) => t.name === req.service);
    if (!target) {
      throw new Error(`EnterService \u4E0D\u8BA4\u8BC6 service "${req.service}"\uFF08\u8BF7\u5199\u8FDB targets \u914D\u7F6E\uFF09`);
    }
    const subject = target.subject ?? `svc.${req.service}`;
    const msgId = `${req.userId}:${req.service}:${req.connId}`;
    await rt.queue.publish(subject, toBinary6(ClientRequestServiceSchema, create6(ClientRequestServiceSchema, {
      service: req.service,
      gate: req.gate,
      connId: req.connId,
      userId: req.userId,
      content: req.content
    })), { msgId });
    const map = await rt.state.load(req.userId);
    const seq = (this.lastSeq.get(req.userId) ?? 0) + 1;
    this.lastSeq.set(req.userId, seq);
    map[req.service] = { node: target.node, seq, gate: req.gate, conn: req.connId };
    await rt.state.save(req.userId, map);
  }
  /** 上次登录时这个玩家在哪些 service 有对象（子类编排时用）。 */
  async previousServices(userId) {
    if (!this.runtime) throw new Error("EnterService \u8FD8\u6CA1\u6302\u5230\u903B\u8F91\u670D\u4E0A");
    return this.runtime.state.load(userId);
  }
  /** 玩家彻底离线时清掉在线表（子类在业务判定"不再回来"时调）。 */
  async forget(userId) {
    if (!this.runtime) throw new Error("EnterService \u8FD8\u6CA1\u6302\u5230\u903B\u8F91\u670D\u4E0A");
    this.lastSeq.delete(userId);
    await this.runtime.state.remove(userId);
  }
  /** 框架用：挂上运行时。只能挂一次。 */
  attach(runtime) {
    if (this.runtime) throw new Error("EnterService \u5DF2\u7ECF\u6302\u8FC7\u4E86");
    this.runtime = runtime;
  }
};

// src/service.ts
import { fromBinary as fromBinary5 } from "@bufbuild/protobuf";
var Service = class {
  constructor(name, opts = {}) {
    this.name = name;
    this.opts = opts;
  }
  runtime;
  consumer;
  /** 基类给子类的能力面（`entityOfUser` / `createPlayer` / `kick`）。 */
  get host() {
    if (!this.runtime) throw new Error(`service ${this.name} \u8FD8\u6CA1\u6302\u5230\u903B\u8F91\u670D\u4E0A`);
    return this.runtime.host;
  }
  /** 框架用：挂上运行时并开始消费（只能挂一次）。 */
  attach(runtime) {
    if (this.runtime) throw new Error(`service ${this.name} \u5DF2\u7ECF\u6302\u8FC7\u4E86`);
    this.runtime = runtime;
    const subject = this.opts.subject ?? `svc.${this.name}`;
    this.consumer = runtime.queue.consume(subject, this.durable, async (body) => {
      const req = fromBinary5(ClientRequestServiceSchema, body);
      await this.onRequestService(req);
    });
  }
  /** 停止消费（未 ack 的消息留在队列里，下次启动接着投）。 */
  async stop() {
    await this.consumer?.stop();
    this.consumer = void 0;
  }
  /** 这个 service 消费的 subject（诊断/日志用）。 */
  get subject() {
    return this.opts.subject ?? `svc.${this.name}`;
  }
  /** durable 名（诊断/日志用；同 service 多节点必须一致）。 */
  get durable() {
    return this.opts.durable ?? `svc_${this.name}`;
  }
};

// src/demo_enter.ts
function demoEntityId(userId) {
  return `e-${userId}`;
}
function demoUserId(login) {
  return login.token ? `u-${login.token}` : null;
}
var DemoEnterService = class extends EnterService {
  constructor(opts) {
    const services = opts.services ?? ["scene"];
    const targets = services.map((name) => ({ name, node: opts.nodeId }));
    super(targets);
  }
  /** 认证：登录消息解不开或没有 token → null（gate 会踢线并回 NOT_AUTHED）。 */
  login(ctx) {
    let login;
    try {
      login = fromBinary6(LoginSchema2, ctx.content);
    } catch {
      return null;
    }
    return demoUserId(login);
  }
  /** 编排：当前只有一个场景 service，逐个投出去（每个 service 一条消息）。 */
  async enterService(userId, ctx) {
    for (const target of this.targets) {
      await this.requestService(create7(ClientRequestServiceSchema, {
        service: target.name,
        gate: ctx.gateName,
        connId: ctx.connId,
        userId,
        content: ctx.content
      }));
    }
  }
};
var SceneService = class extends Service {
  constructor(opts = {}) {
    super("scene", opts);
  }
  onRequestService(req) {
    const entityId = demoEntityId(req.userId);
    this.host.createPlayer({
      userId: req.userId,
      entityId,
      entityType: "player",
      gateName: req.gate,
      connId: req.connId,
      // 初始视图：样例用 RefreshEntity 当"玩家信息"的编码；content 对框架是不透明字节，
      // 业务换成自己的 PlayerInfo 即可（客户端按约定的 schema 解）。
      content: toBinary7(RefreshEntitySchema, create7(RefreshEntitySchema, {
        entityId,
        entityType: "player",
        reason: 0
      }))
    });
  }
};

// src/service_state.ts
var DEFAULT_TTL_MS = 15 * 6e4;
function cloneMap(m) {
  return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { ...v }]));
}
function createMemoryServiceState() {
  const maps = /* @__PURE__ */ new Map();
  return {
    async load(userId) {
      return cloneMap(maps.get(userId) ?? {});
    },
    async save(userId, entries) {
      maps.set(userId, cloneMap(entries));
    },
    async remove(userId) {
      maps.delete(userId);
    }
  };
}

// src/workqueue.ts
import { AckPolicy } from "nats";
function createMemoryWorkQueue() {
  const items = [];
  const consumers = [];
  const sameMsg = (a, subject, msgId) => msgId !== void 0 && a.subject === subject && a.msgId === msgId;
  const queue = {
    async publish(subject, body, opts) {
      if (opts?.msgId !== void 0 && items.some((it) => sameMsg(it, subject, opts.msgId))) {
        return;
      }
      items.push({ subject, body, msgId: opts?.msgId });
    },
    consume(subject, durable, handler) {
      const c = { subject, durable, handler, stopped: false };
      consumers.push(c);
      return {
        async stop() {
          c.stopped = true;
        }
      };
    },
    async deliver() {
      for (const it of [...items]) {
        const c = consumers.find((x) => !x.stopped && x.subject === it.subject);
        if (!c) continue;
        const idx = items.indexOf(it);
        if (idx < 0) continue;
        try {
          await c.handler(it.body, it.msgId);
        } catch {
          continue;
        }
        if (items[idx] === it) items.splice(idx, 1);
      }
      return items.length;
    },
    pending(subject) {
      return subject === void 0 ? items.length : items.filter((it) => it.subject === subject).length;
    },
    pendingMsgIds() {
      return items.flatMap((it) => it.msgId === void 0 ? [] : [it.msgId]);
    },
    async close() {
      for (const c of consumers) c.stopped = true;
      consumers.length = 0;
    }
  };
  return queue;
}
function startMemoryWorkQueuePump(queue, intervalMs = 50) {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError(`pump \u95F4\u9694\u5FC5\u987B\u5927\u4E8E 0: ${intervalMs}`);
  }
  const timer = setInterval(() => {
    void queue.deliver().catch((err) => {
      console.error?.("[workqueue] \u5185\u5B58\u961F\u5217\u6295\u9012\u5931\u8D25:", err);
    });
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

// scripts/e2e.ts
var DIRECT = { logic: 19501, client: 19502 };
var ENTER = { logic: 19511, client: 19512 };
var GATE_BIN = process.env.GATE_BIN ?? join(fileURLToPath(new URL(".", import.meta.url)), "gate-e2e.exe");
var GENCERT_BIN = process.env.GENCERT_BIN ?? join(fileURLToPath(new URL(".", import.meta.url)), "gencert-e2e.exe");
var log = (...a) => console.log("[e2e]", ...a);
var fail = (msg) => {
  console.error("[e2e] \u2717 " + msg);
  process.exitCode = 1;
  throw new Error(msg);
};
async function waitPort(port, timeoutMs = 15e3) {
  const deadline = Date.now() + timeoutMs;
  for (; ; ) {
    try {
      await new Promise((resolve, reject) => {
        const s = net2.createConnection({ host: "127.0.0.1", port }, () => {
          s.destroy();
          resolve();
        });
        s.on("error", reject);
      });
      return;
    } catch {
      if (Date.now() > deadline) fail(`\u7AEF\u53E3 ${port} \u7B49\u4E0D\u5230 gate \u8D77\u6765`);
      await sleep(150);
    }
  }
}
function waitFor(client, event, timeoutMs, pred) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`\u7B49 ${String(event)} \u4E8B\u4EF6\u8D85\u65F6`)), timeoutMs);
    client.on(event, (payload) => {
      if (pred && !pred(payload)) return;
      clearTimeout(timer);
      resolve(payload);
    });
  });
}
async function startGate(ports, enterService) {
  const dir = mkdtempSync(join(tmpdir(), "gate-e2e-"));
  const cfg = join(dir, "config.json");
  const config = {
    listen: {
      logic_port: ports.logic,
      client_port: ports.client,
      read_timeout_s: 6,
      // NotifyConnID 建议心跳 = 6/3 = 2s
      tls_cert_file: join(dir, "cert.pem").replaceAll("\\", "/"),
      tls_key_file: join(dir, "key.pem").replaceAll("\\", "/")
    }
  };
  if (enterService) config.client = { enter_service: enterService };
  writeFileSync(cfg, JSON.stringify(config));
  await new Promise((resolve, reject) => {
    const g = spawn(GENCERT_BIN, ["-out", dir], { stdio: ["ignore", "pipe", "pipe"] });
    g.on("error", reject);
    g.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`gencert \u9000\u51FA\u7801 ${code}`)));
  });
  const proc = spawn(GATE_BIN, ["-config", cfg], { stdio: ["ignore", "pipe", "pipe"] });
  proc.on("error", (e) => fail(`\u8D77\u4E0D\u4E86 gate\uFF08${GATE_BIN}\uFF09: ${e.message}`));
  await waitPort(ports.logic);
  await waitPort(ports.client);
  log(`gate \u8D77\u6765\u4E86\uFF08logic :${ports.logic} / wss :${ports.client}${enterService ? ` / enter_service=${enterService}` : ""}\uFF09`);
  return { proc, dir };
}
async function stopGate(gate) {
  gate.proc.kill();
  await sleep(100);
  try {
    rmSync(gate.dir, { recursive: true, force: true });
  } catch {
  }
}
async function runDirect() {
  const gate = await startGate(DIRECT);
  try {
    const gateLink = await connectGate({ host: "127.0.0.1", port: DIRECT.logic, nodeId: "n-e2e-logic" });
    log(`\u903B\u8F91\u670D\u5DF2\u8FDE\u4E0A gate\uFF1A${gateLink.name}`);
    const ENTITY_ID = "e-e2e-player";
    let player;
    const server = createLogicServer({
      gates: [gateLink],
      nodeId: "n-e2e-logic",
      graceMs: 1e4,
      // ⑧ 断线重连：掉线后实体保留，窗口内重连无感续玩
      onLogin: (login) => {
        if (!login.token) return { ok: false, code: 4, detail: "no token" };
        return { ok: true, userId: "u-e2e", entityId: ENTITY_ID, entityType: "player", content: new Uint8Array([9]) };
      },
      onPlayerCreate: (p) => {
        player = p;
        p.register("entity.attack", RefreshEntitySchema, RefreshEntitySchema, (req) => create8(RefreshEntitySchema, { entityId: `hit-${req.entityId}`, entityType: "player", reason: 1 }));
      }
    });
    const client = new MeterClient({
      url: `wss://127.0.0.1:${DIRECT.client}/ws`,
      transport: nodeTransport({ rejectUnauthorized: false }),
      // 自签证书
      token: "e2e-token",
      reconnect: { initialMs: 200 },
      log: (m) => log("[sdk]", m)
    });
    const created = waitFor(client, "entityCreate", 5e3);
    const result = await client.connect();
    const view = await created;
    if (result.userId !== "u-e2e" || result.entityId !== ENTITY_ID) fail(`LoginResult \u5B57\u6BB5\u4E0D\u5BF9: ${result.userId}/${result.entityId}`);
    if (result.resumeToken.length === 0) fail("LoginResult \u6CA1\u5E26 resume_token");
    if (view.entityId !== ENTITY_ID) fail(`\u5B9E\u4F53\u89C6\u56FE\u4E0D\u5BF9: ${view.entityId}`);
    if (client.entities.get(ENTITY_ID) === void 0) fail("SDK \u5B9E\u4F53\u8868\u6CA1\u8BB0\u73A9\u5BB6");
    if (server.entityOf(ENTITY_ID) !== player) fail("\u903B\u8F91\u670D\u6CA1\u5EFA\u73A9\u5BB6\u5B9E\u4F53");
    log(`\u2460\u2461 \u63E1\u624B+\u767B\u5F55 \u2705  NotifyConnID \u2192 LoginResult{u=${result.userId}, e=${result.entityId}, token=${result.resumeToken.length}B} + entityCreate`);
    const atkReq = create8(RefreshEntitySchema, { entityId: "m1", entityType: "monster", reason: 2 });
    const rsp = await client.callEntity(ENTITY_ID, "entity.attack", toBinary8(RefreshEntitySchema, atkReq), RefreshEntitySchema);
    if (rsp.entityId !== "hit-m1") fail(`\u56DE\u5305\u5185\u5BB9\u4E0D\u5BF9: ${rsp.entityId}`);
    log("\u2462 callEntity \u95ED\u73AF \u2705  attack(m1) \u2192 hit-m1\uFF08SDK \u89E3\u5305\uFF09");
    const callP = waitFor(
      client,
      "serverCall",
      5e3,
      (p) => p.method === "entity.query"
    );
    const queried = player.rpcRequest("entity.query", new Uint8Array(0), RefreshEntitySchema);
    const call = await callP;
    if (call.reply === void 0) fail("serverCall REQUEST \u5E94\u5E26 reply");
    call.reply(toBinary8(RefreshEntitySchema, create8(RefreshEntitySchema, { entityId: "client-side", entityType: "player" })));
    if ((await queried).entityId !== "client-side") fail("rpcRequest \u56DE\u5305\u4E0D\u5BF9");
    log("\u2463 entity.rpcRequest \u95ED\u73AF \u2705  query \u2192 client-side");
    const group = server.createGroup("scene-e2e");
    group.join(player);
    const chatP = waitFor(client, "serverCall", 5e3, (p) => p.method === "scene.chat");
    group.rpcNotify("scene.chat", toBinary8(RefreshEntitySchema, create8(RefreshEntitySchema, { entityId: "scene" })), { from: ENTITY_ID });
    const chat = await chatP;
    if (chat.reply !== void 0) fail("NOTIFY \u4E0D\u8BE5\u5E26 reply");
    const noticeP = waitFor(client, "serverCall", 5e3, (p) => p.method === "server.notice");
    server.global.rpcNotify("server.notice", new Uint8Array([1, 2]), ENTITY_ID);
    await noticeP;
    log("\u2464\u2465 group/global.rpcNotify \u2705");
    await sleep(2500);
    if (!client.isConnected) fail("\u5FC3\u8DF3\u671F\u95F4\u8FDE\u63A5\u6389\u4E86");
    log("\u2466 \u5FC3\u8DF3\u81EA\u52A8\u4FDD\u6D3B \u2705\uFF08\u5EFA\u8BAE\u95F4\u9694 2s\uFF09");
    const reConnected = waitFor(client, "loggedIn", 1e4, (p) => p.resumed);
    const reCreate = waitFor(client, "entityCreate", 1e4);
    client.simulateDrop();
    const resumed = await reConnected;
    if (!resumed.resumed) fail("\u5E94\u8D70\u91CD\u8FDE\uFF08resumed=true\uFF09\uFF0C\u4E0D\u662F\u91CD\u65B0\u767B\u5F55");
    const reView = await reCreate;
    if (reView.entityId !== ENTITY_ID) fail(`\u91CD\u8FDE\u540E\u5B9E\u4F53\u89C6\u56FE\u4E0D\u5BF9: ${reView.entityId}`);
    if (server.entityOf(ENTITY_ID) !== player) fail("\u91CD\u8FDE\u540E\u903B\u8F91\u670D\u5B9E\u4F53\u5E94\u662F\u540C\u4E00\u4E2A\u5BF9\u8C61");
    if (server.stats.reconnects !== 1) fail(`reconnects \u8BA1\u6570\u4E0D\u5BF9: ${server.stats.reconnects}`);
    const rsp2 = await client.callEntity(ENTITY_ID, "entity.attack", toBinary8(RefreshEntitySchema, atkReq), RefreshEntitySchema);
    if (rsp2.entityId !== "hit-m1") fail(`\u91CD\u8FDE\u540E\u7684\u8C03\u7528\u95ED\u73AF\u4E0D\u5BF9: ${rsp2.entityId}`);
    log(`\u2467 \u65AD\u7EBF\u91CD\u8FDE \u2705  ${client.currentConnId}\uFF08\u590D\u7528\u5B9E\u4F53 + \u89C6\u56FE\u91CD\u5EFA + \u8C03\u7528\u95ED\u73AF\uFF09`);
    client.close();
    await server.shutdown();
    gateLink.close();
    await sleep(100);
  } finally {
    await stopGate(gate);
  }
}
var ENTER_NODE = "n-e2e-enter";
async function runEnter() {
  const gate = await startGate(ENTER, ENTER_NODE);
  try {
    const gateLink = await connectGate({ host: "127.0.0.1", port: ENTER.logic, nodeId: ENTER_NODE });
    const queue = createMemoryWorkQueue();
    const state = createMemoryServiceState();
    let player;
    const server = createLogicServer({
      gates: [gateLink],
      nodeId: ENTER_NODE,
      graceMs: 1e4,
      workQueue: queue,
      serviceState: state,
      enterService: new DemoEnterService({ nodeId: ENTER_NODE }),
      services: [new SceneService()],
      onPlayerCreate: (p) => {
        player = p;
        p.register("entity.attack", RefreshEntitySchema, RefreshEntitySchema, (req) => create8(RefreshEntitySchema, { entityId: `hit-${req.entityId}`, entityType: "player" }));
      }
    });
    const stopPump = startMemoryWorkQueuePump(queue, 10);
    try {
      const client = new MeterClient({
        url: `wss://127.0.0.1:${ENTER.client}/ws`,
        transport: nodeTransport({ rejectUnauthorized: false }),
        token: "enter-token",
        log: (m) => log("[sdk-enter]", m)
      });
      const expectedEntity = demoEntityId("u-enter-token");
      const created = waitFor(client, "entityCreate", 5e3);
      const result = await client.connect();
      const view = await created;
      if (result.userId !== "u-enter-token") fail(`EnterService \u767B\u5F55 user_id \u4E0D\u5BF9: ${result.userId}`);
      if (result.entityId !== expectedEntity) fail(`EnterService \u767B\u5F55 entity_id \u4E0D\u5BF9: ${result.entityId}`);
      if (view.entityId !== expectedEntity) fail(`\u591A service \u5B9E\u4F53\u89C6\u56FE\u4E0D\u5BF9: ${view.entityId}`);
      if (server.entityOf(expectedEntity) !== player) fail("scene service \u6CA1\u5EFA\u51FA\u73A9\u5BB6\u5B9E\u4F53");
      const svcMap = await state.load("u-enter-token");
      if (svcMap.scene?.node !== ENTER_NODE) fail(`svc \u5728\u7EBF\u8868\u4E0D\u5BF9: ${JSON.stringify(svcMap)}`);
      const atk = create8(RefreshEntitySchema, { entityId: "m-enter", entityType: "monster" });
      const rsp = await client.callEntity(expectedEntity, "entity.attack", toBinary8(RefreshEntitySchema, atk), RefreshEntitySchema);
      if (rsp.entityId !== "hit-m-enter") fail(`\u591A service \u8C03\u7528\u95ED\u73AF\u4E0D\u5BF9: ${rsp.entityId}`);
      log(`\u2468 EnterService \u7AEF\u5230\u7AEF \u2705  gate(enter_service) \u2192 DemoEnterService \u2192 svc.scene \u2192 SceneService \u2192 ${result.entityId}\uFF1B\u8C03\u7528\u95ED\u73AF`);
      client.close();
    } finally {
      stopPump();
      await server.shutdown();
      gateLink.close();
      await queue.close();
      await sleep(100);
    }
  } finally {
    await stopGate(gate);
  }
}
async function main() {
  await runDirect();
  await runEnter();
  console.log("\ne2e \u5168\u94FE\u8DEF\u901A\u8FC7 \u2705");
}
main().catch((e) => {
  console.error("[e2e] \u5931\u8D25:", e);
  process.exit(1);
});
