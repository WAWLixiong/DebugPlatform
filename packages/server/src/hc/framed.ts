import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

/** Frame kinds from the herdr-core framed protocol (schema 0.1.23). */
export const FRAME_DATA = 0;
export const FRAME_CREDIT = 1;
export const FRAME_CLOSE = 2;
export const FRAME_RESIZE = 3;
export const FRAME_FOCUS = 4;
export const FRAME_FACTS = 5;
export const FRAME_AUTOMATIC_INPUT = 6;

export const MAX_FRAME_PAYLOAD = 16 * 1024 * 1024;

export interface Frame {
  channel: number;
  kind: number;
  payload: Buffer;
}

/** [channel u32 LE][kind u8][len u32 LE][payload] */
export function encodeFrame(channel: number, kind: number, payload: Buffer): Buffer {
  const header = Buffer.allocUnsafe(9);
  header.writeUInt32LE(channel >>> 0, 0);
  header[4] = kind & 0xff;
  header.writeUInt32LE(payload.length, 5);
  return Buffer.concat([header, payload], header.length + payload.length);
}

export function splitHandshake(buffer: Buffer): { line: string; rest: Buffer } | null {
  const newline = buffer.indexOf(0x0a);
  if (newline < 0) return null;
  return {
    line: buffer.subarray(0, newline).toString("utf8").replace(/\r$/, ""),
    rest: buffer.subarray(newline + 1),
  };
}

export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Frame[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: Frame[] = [];
    while (this.buffer.length >= 9) {
      const channel = this.buffer.readUInt32LE(0);
      const kind = this.buffer[4]!;
      const length = this.buffer.readUInt32LE(5);
      if (length > MAX_FRAME_PAYLOAD) {
        throw new Error(`frame payload too large: ${length} bytes`);
      }
      if (this.buffer.length < 9 + length) break;
      frames.push({
        channel,
        kind,
        payload: Buffer.from(this.buffer.subarray(9, 9 + length)),
      });
      this.buffer = this.buffer.subarray(9 + length);
    }
    return frames;
  }

  get pendingBytes(): number {
    return this.buffer.length;
  }
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

export interface HcRpcErrorShape {
  code?: number;
  message?: string;
  data?: { kind?: string; hint?: string };
}

export function formatRpcError(error: HcRpcErrorShape, method: string): Error {
  const kind = error.data?.kind ? ` (${error.data.kind})` : "";
  const hint = error.data?.hint ? `: ${error.data.hint}` : "";
  const err = new Error(`${method} failed${kind}: ${error.message ?? "unknown"}${hint}`) as Error & {
    kind?: string;
  };
  err.kind = error.data?.kind;
  return err;
}

export interface HcAttachOptions {
  hcPath: string;
  session?: string | null;
  terminal: string;
  cols: number;
  rows: number;
  history?: number;
  observe?: boolean;
  resizeNotifications?: boolean;
  onData: (data: Buffer) => void;
  onResize?: (cols: number, rows: number) => void;
  onClose?: (reason: string) => void;
  onError?: (error: Error) => void;
}

export interface AttachResult {
  channel: number;
  terminal?: Record<string, unknown>;
  resize_notifications?: boolean;
  automatic_input?: boolean;
}

interface PendingCall {
  method: string;
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface RpcReply {
  id?: number;
  method?: string;
  result?: Record<string, unknown>;
  error?: HcRpcErrorShape;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * One `hc connect` process attached to one live terminal.
 * Framed protocol: channel 0 carries JSON-RPC; the attach channel carries
 * DATA bytes, RESIZE, FOCUS, FACTS, CREDIT and CLOSE frames.
 */
export class HcAttach {
  private readonly options: HcAttachOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly decoder = new FrameDecoder();
  private handshakeBuffer = Buffer.alloc(0);
  private framed = false;
  private channel: number | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private helloResolve: (() => void) | null = null;
  private helloReject: ((error: Error) => void) | null = null;
  private ready = false;
  private closed = false;
  private closing = false;
  private stderrTail = "";
  private lastCols = 0;
  private lastRows = 0;
  private automaticInput = false;

  constructor(options: HcAttachOptions) {
    this.options = options;
  }

  get terminal(): string {
    return this.options.terminal;
  }

  get isReady(): boolean {
    return this.ready && this.channel !== null && !this.closed;
  }

  async open(): Promise<AttachResult> {
    if (this.child) throw new Error("attach already started");
    const env = { ...process.env };
    if (this.options.session) env.HC_SESSION = this.options.session;
    const child = spawn(this.options.hcPath, ["connect"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env,
    });
    this.child = child;

    child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString("utf8")}`.slice(-4000);
    });
    child.on("error", (error) => this.fail(new Error(`cannot start hc connect: ${error.message}`)));
    child.on("exit", (code, signal) => {
      if (this.closed) return;
      this.fail(new Error(this.exitMessage(code, signal)));
    });

    const helloPromise = new Promise<void>((resolve, reject) => {
      this.helloResolve = resolve;
      this.helloReject = reject;
    });

    try {
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: { framed: true } })}\n`,
      );
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }

    await withTimeout(helloPromise, 15_000, "timeout connecting to hc core");

    const result = await this.rpc("terminal.attach", {
      terminal: this.options.terminal,
      cols: clamp(this.options.cols, 1, 65_535),
      rows: clamp(this.options.rows, 1, 65_535),
      ...(this.options.history !== undefined ? { history: this.options.history } : {}),
      ...(this.options.observe ? { observe: true } : {}),
      ...(this.options.resizeNotifications ? { resize_notifications: true } : {}),
    });

    if (typeof result.channel !== "number") throw new Error("terminal.attach returned no channel");
    this.channel = result.channel;
    this.lastCols = clamp(this.options.cols, 1, 65_535);
    this.lastRows = clamp(this.options.rows, 1, 65_535);
    this.automaticInput = result.automatic_input === true;
    this.ready = true;
    if (this.closing) this.close();

    return {
      channel: result.channel,
      ...(result.terminal && typeof result.terminal === "object"
        ? { terminal: result.terminal as Record<string, unknown> }
        : {}),
      ...(typeof result.resize_notifications === "boolean"
        ? { resize_notifications: result.resize_notifications }
        : {}),
      ...(typeof result.automatic_input === "boolean"
        ? { automatic_input: result.automatic_input }
        : {}),
    };
  }

  call(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.rpc(method, params);
  }

  write(data: Buffer): boolean {
    if (!this.isReady || this.channel === null || data.length === 0) return false;
    this.sendFrame(this.channel, FRAME_DATA, data);
    return true;
  }

  writeAutomatic(data: Buffer): boolean {
    if (!this.isReady || this.channel === null || data.length === 0) return false;
    this.sendFrame(this.channel, this.automaticInput ? FRAME_AUTOMATIC_INPUT : FRAME_DATA, data);
    return true;
  }

  credit(bytes: number): void {
    if (!this.isReady || this.channel === null || bytes <= 0) return;
    const payload = Buffer.allocUnsafe(4);
    payload.writeUInt32LE(Math.min(bytes, 0xffff_ffff) >>> 0, 0);
    this.sendFrame(this.channel, FRAME_CREDIT, payload);
  }

  resize(cols: number, rows: number): void {
    if (!this.isReady || this.channel === null) return;
    const nextCols = clamp(cols, 1, 65_535);
    const nextRows = clamp(rows, 1, 65_535);
    if (nextCols === this.lastCols && nextRows === this.lastRows) return;
    this.lastCols = nextCols;
    this.lastRows = nextRows;
    const payload = Buffer.allocUnsafe(4);
    payload.writeUInt16LE(nextCols, 0);
    payload.writeUInt16LE(nextRows, 2);
    this.sendFrame(this.channel, FRAME_RESIZE, payload);
  }

  focus(focused: boolean): void {
    if (!this.isReady || this.channel === null) return;
    this.sendFrame(this.channel, FRAME_FOCUS, Buffer.from([focused ? 1 : 0]));
  }

  facts(facts: Record<string, unknown>): void {
    if (!this.isReady || this.channel === null) return;
    this.sendFrame(this.channel, FRAME_FACTS, Buffer.from(JSON.stringify(facts)));
  }

  close(): void {
    if (this.closed) return;
    this.closing = true;
    this.ready = false;
    if (this.channel !== null) {
      try {
        this.sendFrame(this.channel, FRAME_CLOSE, Buffer.alloc(0));
      } catch {
        // best effort
      }
    }
    this.channel = null;
    this.closed = true;
    this.rejectPending(new Error("attach closed"));
    const child = this.child;
    if (child) {
      try {
        child.stdin.end();
      } catch {
        // already closed
      }
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // already gone
        }
      }, 300);
      timer.unref?.();
    }
  }

  private onStdout(chunk: Buffer): void {
    if (this.closed) return;
    if (!this.framed) {
      this.handshakeBuffer = Buffer.concat([this.handshakeBuffer, chunk]);
      if (this.handshakeBuffer.length > 1024 * 1024) {
        this.fail(new Error("hc connect handshake data too large"));
        return;
      }
      const split = splitHandshake(this.handshakeBuffer);
      if (!split) return;
      this.handshakeBuffer = Buffer.alloc(0);
      let reply: RpcReply;
      try {
        reply = JSON.parse(split.line) as RpcReply;
      } catch {
        this.fail(new Error(`cannot parse hc connect handshake: ${split.line.slice(0, 200)}`));
        return;
      }
      if (reply.error) {
        this.fail(formatRpcError(reply.error, "hello"));
        return;
      }
      this.framed = true;
      const resolve = this.helloResolve;
      this.helloResolve = null;
      this.helloReject = null;
      resolve?.();
      if (split.rest.length > 0) this.onFrames(split.rest);
      return;
    }
    this.onFrames(chunk);
  }

  private onFrames(chunk: Buffer): void {
    let frames: Frame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    for (const frame of frames) {
      if (this.closed) return;
      if (frame.channel === 0) {
        if (frame.kind === FRAME_DATA) this.onRpcReply(frame.payload);
        continue;
      }
      if (this.channel === null || frame.channel !== this.channel) continue;
      if (frame.kind === FRAME_DATA) {
        try {
          this.options.onData(frame.payload);
        } catch (error) {
          this.fail(error instanceof Error ? error : new Error(String(error)));
          return;
        }
      } else if (frame.kind === FRAME_RESIZE) {
        if (frame.payload.length >= 4) {
          this.options.onResize?.(frame.payload.readUInt16LE(0), frame.payload.readUInt16LE(2));
        }
      } else if (frame.kind === FRAME_CLOSE) {
        const reason = frame.payload.length ? frame.payload.toString("utf8") : "";
        this.finish(reason);
        return;
      }
    }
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
    const result = reply.result ?? {};
    if (pending.method === "terminal.attach" && typeof result.channel === "number") {
      this.channel = result.channel;
      this.automaticInput = result.automatic_input === true;
    }
    pending.resolve(result);
  }

  private rpc(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.framed) return Promise.reject(new Error("hc connect handshake not complete"));
    const id = this.nextId++;
    const request = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, 15_000);
      timer.unref?.();
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.sendFrame(0, FRAME_DATA, request);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private sendFrame(channel: number, kind: number, payload: Buffer): void {
    const child = this.child;
    if (!child || !child.stdin.writable) throw new Error("hc connect disconnected");
    child.stdin.write(encodeFrame(channel, kind, payload));
  }

  private finish(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.channel = null;
    this.rejectPending(new Error(reason || "terminal stream closed"));
    this.killChild();
    this.options.onClose?.(reason);
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.channel = null;
    if (this.helloReject) {
      const reject = this.helloReject;
      this.helloResolve = null;
      this.helloReject = null;
      reject(error);
    }
    this.rejectPending(error);
    this.killChild();
    this.options.onError?.(this.withStderr(error));
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private killChild(): void {
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // already closed
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // already gone
      }
    }, 100);
    timer.unref?.();
  }

  private withStderr(error: Error): Error {
    const tail = this.stderrTail.trim();
    if (!tail) return error;
    return new Error(`${error.message}: ${tail.slice(-800)}`);
  }

  private exitMessage(code: number | null, signal: NodeJS.Signals | null): string {
    return `hc connect exited (${signal ? `signal ${signal}` : `code ${code ?? "?"}`})`;
  }
}
