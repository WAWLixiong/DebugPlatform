import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  encodeFrame,
  formatRpcError,
  FRAME_CLOSE,
  FRAME_CREDIT,
  FRAME_DATA,
  FrameDecoder,
  splitHandshake,
  type Frame,
  type HcRpcErrorShape,
} from "./framed.ts";
import type { HcTerminal } from "@platform/shared";

export interface HcHello {
  generation: number;
  version: string;
  core: { id: string; name: string };
  framed: boolean;
  methods: string[];
  features: string[];
  keeps_running_after_logout?: boolean | null;
  logout_linger_user?: string | null;
}

export interface HcEventNotification {
  jsonrpc?: "2.0";
  method: string;
  params: {
    seq?: number;
    terminal?: string;
    type?: string;
    data?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

export interface HcSubscribeResult {
  channel?: number;
  seq: number;
  terminals: HcTerminal[];
}

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface RpcReply {
  id?: number;
  result?: unknown;
  error?: HcRpcErrorShape;
  method?: string;
  params?: Record<string, unknown>;
}

const BACKOFF_MS = [1000, 2000, 5000, 10_000, 20_000, 30_000];

export interface HcConnectionOptions {
  hcPath: string;
  session?: string | null;
  eventLabels?: Record<string, string>;
  autoSubscribeEvents?: boolean;
}

/**
 * Persistent JSON-RPC 2.0 connection to the central HC core through
 * `hc connect`, switched to framed mode by `hello {framed: true}`.
 *
 * Channel 0 carries request/response JSON-RPC. The events.subscribe channel
 * carries JSON-line notifications and is flow-controlled with CREDIT frames.
 */
export class HcConnection extends EventEmitter {
  readonly hcPath: string;
  readonly session: string | null;
  private readonly eventLabels: Record<string, string>;
  private readonly autoSubscribeEvents: boolean;
  private child: ChildProcessWithoutNullStreams | null = null;
  private decoder = new FrameDecoder();
  private handshakeBuffer = Buffer.alloc(0);
  private framed = false;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private eventChannel: number | null = null;
  private channelBuffers = new Map<number, Buffer>();
  private helloInfo: HcHello | null = null;
  private stopped = true;
  private attempt = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private stderrTail = "";
  private connected = false;
  private lastSeq: number | null = null;

  constructor(options: HcConnectionOptions) {
    super();
    this.hcPath = options.hcPath;
    this.session = options.session ?? null;
    this.eventLabels = options.eventLabels ?? { issue_platform: "1" };
    this.autoSubscribeEvents = options.autoSubscribeEvents !== false;
  }

  get isConnected(): boolean {
    return this.connected && this.framed;
  }

  get hello(): HcHello | null {
    return this.helloInfo;
  }

  get sequence(): number | null {
    return this.lastSeq;
  }

  start(): void {
    this.stopped = false;
    this.spawnConnection();
  }

  stop(): void {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.connected = false;
    this.framed = false;
    this.eventChannel = null;
    this.channelBuffers.clear();
    const child = this.child;
    this.child = null;
    if (child) {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    this.rejectAll(new Error("hc connection stopped"));
  }

  async rpc<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<T> {
    if (!this.connected || !this.framed) {
      throw new Error(`hc core not connected (method ${method})`);
    }
    const id = this.nextId++;
    const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.sendFrame(0, FRAME_DATA, payload);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private spawnConnection(): void {
    if (this.stopped) return;
    this.stderrTail = "";
    this.decoder = new FrameDecoder();
    this.handshakeBuffer = Buffer.alloc(0);
    this.framed = false;
    this.connected = false;
    this.eventChannel = null;
    this.channelBuffers.clear();
    const env = { ...process.env };
    if (this.session) env.HC_SESSION = this.session;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.hcPath, ["connect"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env,
      });
    } catch (error) {
      this.scheduleRestart((error as Error).message);
      return;
    }
    this.child = child;
    child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString("utf8")}`.slice(-4000);
    });
    child.on("error", (error) => {
      this.emit("down", `hc connect error: ${error.message}`);
    });
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      const wasConnected = this.connected;
      this.connected = false;
      this.framed = false;
      this.eventChannel = null;
      const detail = signal ? `signal ${signal}` : `code ${code ?? "?"}`;
      const reason = `hc connect exited (${detail})${this.stderrTail.trim() ? `: ${this.stderrTail.trim().slice(-500)}` : ""}`;
      this.rejectAll(new Error(reason));
      if (wasConnected) this.emit("down", reason);
      this.scheduleRestart(reason);
    });

    try {
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "hello", params: { framed: true } })}\n`,
      );
    } catch (error) {
      this.emit("down", (error as Error).message);
    }
  }

  private scheduleRestart(reason: string): void {
    if (this.stopped || this.restartTimer) return;
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]!;
    this.attempt += 1;
    this.emit("reconnecting", { delay, reason, attempt: this.attempt });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.spawnConnection();
    }, delay);
    this.restartTimer.unref?.();
  }

  private onStdout(chunk: Buffer): void {
    if (!this.framed) {
      this.handshakeBuffer = Buffer.concat([this.handshakeBuffer, chunk]);
      if (this.handshakeBuffer.length > 1024 * 1024) {
        this.emit("down", "hc connect handshake data too large");
        this.child?.kill();
        return;
      }
      const split = splitHandshake(this.handshakeBuffer);
      if (!split) return;
      this.handshakeBuffer = Buffer.alloc(0);
      let reply: RpcReply;
      try {
        reply = JSON.parse(split.line) as RpcReply;
      } catch {
        this.emit("down", `cannot parse hc hello: ${split.line.slice(0, 200)}`);
        this.child?.kill();
        return;
      }
      if (reply.error) {
        this.emit("down", formatRpcError(reply.error, "hello").message);
        this.child?.kill();
        return;
      }
      const hello = reply.result as HcHello;
      this.helloInfo = hello;
      this.framed = true;
      this.connected = true;
      this.attempt = 0;
      this.emit("hello", hello);
      void this.onConnected();
      if (split.rest.length > 0) this.onFrames(split.rest);
      return;
    }
    this.onFrames(chunk);
  }

  private async onConnected(): Promise<void> {
    try {
      if (this.autoSubscribeEvents) {
        const result = await this.rpc<HcSubscribeResult>("events.subscribe", {
          labels: this.eventLabels,
        });
        if (!this.connected) return;
        this.eventChannel = typeof result.channel === "number" ? result.channel : null;
        this.lastSeq = result.seq;
        this.emit("snapshot", result.terminals ?? [], result.seq);
      }
      this.emit("up", this.helloInfo);
    } catch (error) {
      this.emit("down", `subscribe events failed: ${(error as Error).message}`);
      this.child?.kill();
    }
  }

  private onFrames(chunk: Buffer): void {
    let frames: Frame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (error) {
      this.emit("down", (error as Error).message);
      this.child?.kill();
      return;
    }
    for (const frame of frames) {
      if (frame.channel === 0) {
        if (frame.kind === FRAME_DATA) this.onRpcReply(frame.payload);
        continue;
      }
      if (this.eventChannel !== null && frame.channel === this.eventChannel) {
        if (frame.kind === FRAME_DATA) {
          this.onEventPayload(frame.payload);
          // Consume credit for the bytes processed so HC keeps the stream flowing.
          const credit = Buffer.allocUnsafe(4);
          credit.writeUInt32LE(Math.min(frame.payload.length, 0xffff_ffff) >>> 0, 0);
          try {
            this.sendFrame(frame.channel, FRAME_CREDIT, credit);
          } catch {
            // connection is going away
          }
        } else if (frame.kind === FRAME_CLOSE) {
          const reason = frame.payload.length ? frame.payload.toString("utf8") : "events channel closed";
          this.emit("missed", reason);
          this.child?.kill();
        }
        continue;
      }
      if (frame.kind === FRAME_CLOSE) continue;
    }
  }

  private onEventPayload(payload: Buffer): void {
    const channel = this.eventChannel ?? 0;
    const prev = this.channelBuffers.get(channel) ?? Buffer.alloc(0);
    const combined = prev.length ? Buffer.concat([prev, payload]) : payload;
    let start = 0;
    for (let i = 0; i < combined.length; i += 1) {
      if (combined[i] !== 0x0a) continue;
      const line = combined.subarray(start, i).toString("utf8").trim();
      start = i + 1;
      if (!line) continue;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const method = typeof message.method === "string" ? message.method : "";
      const params = (message.params ?? {}) as Record<string, unknown>;
      if (method === "event") {
        const seq = typeof params.seq === "number" ? params.seq : null;
        if (seq !== null) {
          if (this.lastSeq !== null && seq > this.lastSeq + 1) {
            this.emit("missed", `event sequence gap ${this.lastSeq} -> ${seq}`);
          }
          this.lastSeq = seq;
        }
        this.emit("event", message as unknown as HcEventNotification);
      } else if (method === "missed") {
        this.emit("missed", "hc reported missed events");
      } else if (method === "heartbeat") {
        this.emit("heartbeat", params);
      }
    }
    const tail = combined.subarray(start);
    if (tail.length > 1024 * 1024) this.channelBuffers.set(channel, Buffer.alloc(0));
    else this.channelBuffers.set(channel, Buffer.from(tail));
  }

  private onRpcReply(payload: Buffer): void {
    let reply: RpcReply;
    try {
      reply = JSON.parse(payload.toString("utf8")) as RpcReply;
    } catch {
      return;
    }
    if (reply.id === undefined) return;
    const pending = this.pending.get(reply.id);
    if (!pending) return;
    this.pending.delete(reply.id);
    clearTimeout(pending.timer);
    if (reply.error) {
      pending.reject(formatRpcError(reply.error, pending.method));
      return;
    }
    pending.resolve(reply.result ?? {});
  }

  private sendFrame(channel: number, kind: number, payload: Buffer): void {
    const child = this.child;
    if (!child || !child.stdin.writable) throw new Error("hc connect disconnected");
    child.stdin.write(encodeFrame(channel, kind, payload));
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
