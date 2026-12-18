import type http from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { AgentSessionView, TaskView, UserView } from "@platform/shared";
import {
  canAccessTask,
  clientIp,
  extractToken,
  type AuthService,
  type RequestActor,
} from "../auth.ts";
import type { EventBus } from "../bus.ts";
import type { PlatformConfig } from "../config.ts";
import { HcAttach } from "../hc/framed.ts";
import { log } from "../log.ts";
import type { PlatformStore } from "../store.ts";
import { errorMessage } from "../util.ts";

export interface TerminalGatewayDeps {
  store: PlatformStore;
  config: PlatformConfig;
  auth: AuthService;
  bus: EventBus;
}

interface SocketContext {
  session: AgentSessionView;
  task: TaskView;
  user: UserView;
  control: boolean;
  cols: number;
  rows: number;
  leaseMs: number;
  actor: RequestActor;
}

interface TerminalControlMessage {
  type?: string;
  cols?: number;
  rows?: number;
  focused?: boolean;
  keys?: string[];
  id?: number;
}

const STREAM_PATTERN = /^\/api\/agent-sessions\/([^/]+)\/stream$/;

function rejectUpgrade(socket: Duplex, status: number, statusText: string, message?: string): void {
  const body = message ? JSON.stringify({ error: message }) : "";
  socket.write(
    `HTTP/1.1 ${status} ${statusText}\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
  socket.destroy();
}

function parseSize(value: string | null, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

function rawToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export function attachTerminalGateway(server: http.Server, deps: TerminalGatewayDeps): WebSocketServer {
  const { store, config, auth, bus } = deps;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 1024 * 1024,
    perMessageDeflate: false,
  });

  server.on("upgrade", (req, socket: Duplex, head: Buffer) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    const match = STREAM_PATTERN.exec(pathname);
    if (!match) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }
    const token = extractToken(req, url);
    const user = auth.authenticate(token);
    if (!user) {
      rejectUpgrade(socket, 401, "Unauthorized", "未登录或会话已过期");
      return;
    }
    const session = store.getAgentSession(match[1]!);
    if (!session || session.tenantId !== user.tenantId) {
      rejectUpgrade(socket, 404, "Not Found", "Agent Session 不存在");
      return;
    }
    const task = store.getTask(session.taskId);
    if (!task || !canAccessTask(user, task)) {
      rejectUpgrade(socket, 403, "Forbidden", "无权访问该任务的终端");
      return;
    }
    const execution = store.getExecution(session.executionId);
    const executionEnded =
      execution !== null && ["completed", "failed", "cancelled"].includes(execution.status);
    if (session.processState === "finished" || executionEnded) {
      rejectUpgrade(
        socket,
        410,
        "Gone",
        "执行已结束，终端已自动清理；请展开该 Execution 查看“终端输出归档”",
      );
      return;
    }
    const control = url.searchParams.get("control") === "1";
    const leaseMs = Math.max(10, config.leaseSeconds) * 1000;
    if (control) {
      const acquired = store.acquireControl(session.id, user.id, leaseMs);
      if (!acquired.ok) {
        rejectUpgrade(socket, 409, "Conflict", "另一用户正在控制该终端，请先只读观察或稍后重试");
        return;
      }
    }
    const cols = parseSize(url.searchParams.get("cols"), 100, 10, 500);
    const rows = parseSize(url.searchParams.get("rows"), 30, 5, 300);
    const actor: RequestActor = { user, ip: clientIp(req) };
    const freshSession = store.getAgentSession(session.id) ?? session;
    wss.handleUpgrade(req, socket, head, (ws) => {
      auth.audit(actor, "terminal.attach", "agent_session", session.id, {
        control,
        cols,
        rows,
        executionId: session.executionId,
        taskId: session.taskId,
      });
      handleSocket(ws, deps, {
        session: freshSession,
        task,
        user,
        control,
        cols,
        rows,
        leaseMs,
        actor,
      });
    });
  });

  return wss;
}

function handleSocket(ws: WebSocket, deps: TerminalGatewayDeps, ctx: SocketContext): void {
  const { store, config, auth, bus } = deps;
  const { session, user, control, leaseMs, actor } = ctx;
  let attach: HcAttach | null = null;
  let done = false;
  let bytesIn = 0;
  let leaseTimer: NodeJS.Timeout | null = null;
  const startedAt = Date.now();

  const sendText = (payload: Record<string, unknown>): void => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  };

  const cleanupControl = (): void => {
    if (leaseTimer) {
      clearInterval(leaseTimer);
      leaseTimer = null;
    }
    if (control) {
      store.releaseControl(session.id, user.id);
      auth.audit(actor, "terminal.input", "agent_session", session.id, {
        bytesIn,
        control: true,
        durationMs: Date.now() - startedAt,
        executionId: session.executionId,
        taskId: session.taskId,
      });
      auth.audit(actor, "terminal.detach", "agent_session", session.id, {
        reason: "socket closed",
        executionId: session.executionId,
      });
      bus.publish({
        type: "session.updated",
        ts: Date.now(),
        taskId: session.taskId,
        executionId: session.executionId,
        payload: { sessionId: session.id, controllerUserId: null },
      });
    }
  };

  const stop = (closeCode = 1000, closeReason = "terminal closed"): void => {
    if (done) return;
    done = true;
    try {
      attach?.close();
    } catch {
      // best effort
    }
    cleanupControl();
    try {
      ws.close(closeCode, closeReason);
    } catch {
      // already closed
    }
  };

  const failControlLease = (): void => {
    sendText({ type: "error", message: "控制租约已失效，请重新接管", fatal: true, code: "lease_lost" });
    stop(4001, "control lease lost");
  };

  attach = new HcAttach({
    hcPath: config.hcPath,
    session: config.hcSession,
    terminal: session.terminalAddress,
    cols: ctx.cols,
    rows: ctx.rows,
    history: 1000,
    observe: !control,
    resizeNotifications: !control,
    onData: (data) => {
      if (done || ws.readyState !== WebSocket.OPEN) return;
      ws.send(data, { binary: true }, (error) => {
        if (!error) attach?.credit(data.length);
      });
    },
    onResize: (nextCols, nextRows) => {
      sendText({ type: "resize", cols: nextCols, rows: nextRows });
    },
    onClose: (reason) => {
      let parsed: unknown = reason;
      try {
        parsed = reason ? JSON.parse(reason) : null;
      } catch {
        // keep raw string
      }
      sendText({ type: "closed", reason: parsed });
      stop(1000, "terminal ended");
    },
    onError: (error) => {
      log.warn(`终端流 ${session.terminalAddress} 断开：${error.message}`);
      sendText({ type: "error", message: error.message, fatal: true });
      stop(1011, "terminal error");
    },
  });

  if (control) {
    leaseTimer = setInterval(() => {
      if (done) return;
      const ok = store.renewControl(session.id, user.id, leaseMs);
      if (!ok) failControlLease();
      else {
        sendText({
          type: "lease",
          expiresAt: Date.now() + leaseMs,
          leaseSeconds: Math.floor(leaseMs / 1000),
        });
      }
    }, Math.max(2000, Math.floor(leaseMs / 3)));
    leaseTimer.unref?.();
  }

  ws.on("message", (data, isBinary) => {
    const current = attach;
    if (done || !current || !current.isReady) return;
    if (isBinary) {
      if (!control) {
        sendText({ type: "error", message: "终端处于只读观察模式，不能输入；请先申请接管", fatal: false });
        return;
      }
      const input = rawToBuffer(data);
      if (input.length === 0 || input.length > 256 * 1024) return;
      if (current.write(input)) bytesIn += input.length;
      return;
    }
    let message: TerminalControlMessage;
    try {
      message = JSON.parse(rawToBuffer(data).toString("utf8")) as TerminalControlMessage;
    } catch {
      return;
    }
    if (message.type === "resize") {
      if (control) current.resize(Number(message.cols), Number(message.rows));
    } else if (message.type === "focus") {
      if (control) current.focus(message.focused === true);
    } else if (message.type === "key") {
      if (!control) {
        sendText({ type: "error", message: "终端处于只读观察模式，不能输入；请先申请接管", fatal: false });
        return;
      }
      const keys = Array.isArray(message.keys)
        ? message.keys.map((key) => String(key)).filter(Boolean)
        : [];
      if (keys.length > 0) {
        const id = typeof message.id === "number" ? message.id : 0;
        void current
          .call("terminal.keys", { terminal: session.terminalAddress, keys })
          .then(() => sendText({ type: "key-ack", id }))
          .catch((error: unknown) =>
            sendText({ type: "key-error", id, message: `按键发送失败：${errorMessage(error)}` }),
          );
      }
    } else if (message.type === "close" || message.type === "detach") {
      stop(1000, message.type === "detach" ? "detached" : "closed by user");
    } else if (message.type === "ping") {
      sendText({ type: "pong", at: Date.now() });
    }
  });

  ws.on("close", () => {
    done = true;
    try {
      attach?.close();
    } catch {
      // best effort
    }
    cleanupControl();
  });

  ws.on("error", (error) => {
    if (done) return;
    log.warn(`终端 websocket 出错：${error.message}`);
    stop(1011, "socket error");
  });

  void attach
    .open()
    .then((result) => {
      if (done) {
        attach?.close();
        return;
      }
      const terminal = (result.terminal ?? {}) as Record<string, unknown>;
      const fresh = store.getAgentSession(session.id) ?? session;
      sendText({
        type: "ready",
        terminal: session.terminalAddress,
        sessionId: session.id,
        executionId: session.executionId,
        cols: typeof terminal.cols === "number" ? terminal.cols : ctx.cols,
        rows: typeof terminal.rows === "number" ? terminal.rows : ctx.rows,
        observe: !control,
        control,
        automaticInput: result.automatic_input === true,
        resizeNotifications: result.resize_notifications === true,
        controllerUserId: fresh.controllerUserId,
        controllerName: fresh.controllerName ?? null,
        controlExpiresAt: fresh.controlExpiresAt,
        leaseSeconds: Math.floor(leaseMs / 1000),
      });
    })
    .catch((error: unknown) => {
      if (done) return;
      const raw = errorMessage(error);
      const message = /not_found|no terminal|unknown terminal|not found/i.test(raw)
        ? "终端不存在或已被平台清理（执行可能已结束）；请展开该 Execution 查看“终端输出归档”"
        : raw;
      sendText({ type: "error", message, fatal: true });
      stop(1011, "attach failed");
    });
}
