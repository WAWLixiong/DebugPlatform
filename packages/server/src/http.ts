import { createReadStream, existsSync, statSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import type { AgentSessionView, TaskView, UserView } from "@platform/shared";
import {
  assertCanAccessTask,
  canAccessTask,
  clientIp,
  extractToken,
  isAdmin,
  requireAdmin,
  type AuthService,
  type RequestActor,
} from "./auth.ts";
import type { EventBus } from "./bus.ts";
import type { PlatformConfig } from "./config.ts";
import { streamEvents } from "./gateway/websocket.ts";
import type { HcClient } from "./hc/client.ts";
import { checkHcCompatibility } from "./hc/schema.ts";
import { log } from "./log.ts";
import type { PlatformStore } from "./store.ts";
import { errorMessage, HttpError } from "./util.ts";
import type { AttachmentService } from "./services/attachment_service.ts";
import type { ExecutionService } from "./services/execution_service.ts";
import type { MachineCreateInput, MachinePatch, MachineService } from "./services/machine_service.ts";
import type { Maintenance } from "./services/maintenance.ts";
import { AdminConfigService } from "./services/config_service.ts";
import type { TaskService } from "./services/task_service.ts";

export interface HttpDeps {
  store: PlatformStore;
  config: PlatformConfig;
  configFile: string;
  auth: AuthService;
  bus: EventBus;
  tasks: TaskService;
  executions: ExecutionService;
  attachments: AttachmentService;
  machines: MachineService;
  maintenance: Maintenance;
  hc: HcClient;
  webRoot: string;
  version: string;
}

interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  params: string[];
  url: URL;
  actor: RequestActor | null;
}

interface Route {
  method: string;
  pattern: RegExp;
  public?: boolean;
  handler: (ctx: RouteContext) => Promise<void> | void;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

function sendJson(res: ServerResponse, status: number, data: unknown, extraHeaders: Record<string, string> = {}): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

function fail(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message });
}

function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let finished = false;
    req.on("data", (chunk: Buffer) => {
      if (finished) return;
      size += chunk.length;
      if (size > maxBytes) {
        finished = true;
        chunks.length = 0;
        reject(new HttpError(413, `请求体超过大小限制（最大 ${maxBytes} 字节）`));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (finished) return;
      finished = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (error) => {
      if (finished) return;
      finished = true;
      reject(error);
    });
  });
}

async function readJsonBody(req: IncomingMessage, limit = 2 * 1024 * 1024): Promise<Record<string, unknown>> {
  const buffer = await readRawBody(req, limit);
  const text = buffer.toString("utf8").trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "请求体不是合法 JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "请求体必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

function parsePositiveInt(value: string | null, fallback: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(max, Math.floor(num));
}

function publicConfig(config: PlatformConfig, version: string): Record<string, unknown> {
  const agents: Record<string, { displayName: string }> = {};
  for (const [key, value] of Object.entries(config.agents)) {
    agents[key] = { displayName: value.displayName };
  }
  return {
    version,
    allowRegistration: config.allowRegistration,
    defaultAgent: config.defaultAgent,
    agents,
    repositoryOptions: (config.repositoryOptions ?? []).map((item) => ({
      url: item.url,
      branches: [...item.branches],
    })),
    maxAttachmentBytes: config.maxAttachmentBytes,
    maxTaskExecutionCount: config.maxTaskExecutionCount,
    defaultExecutionTimeoutSec: config.defaultExecutionTimeoutSec,
    summaryMode: config.summaryMode,
    hcExpectedVersion: config.hcExpectedVersion,
    leaseSeconds: config.leaseSeconds,
    retentionDays: config.retentionDays,
    backupIntervalHours: config.backupIntervalHours,
  };
}

export function createPlatformServer(deps: HttpDeps): http.Server {
  const { store, config, auth, bus, tasks, executions, attachments, machines, maintenance, hc } = deps;
  const adminConfig = new AdminConfigService({ config, file: deps.configFile, auth });

  function loadSession(actor: RequestActor, id: string): AgentSessionView {
    const session = store.getAgentSession(id);
    if (!session || session.tenantId !== actor.user.tenantId) throw new HttpError(404, "Agent Session 不存在");
    const task = store.getTask(session.taskId);
    assertCanAccessTask(actor.user, task);
    return session;
  }

  function assertSessionTerminalLive(session: AgentSessionView): void {
    const execution = store.getExecution(session.executionId);
    const executionEnded =
      execution !== null && ["completed", "failed", "cancelled"].includes(execution.status);
    if (session.processState === "finished" || executionEnded) {
      throw new HttpError(409, "执行已结束，终端已自动清理；请展开该 Execution 查看“终端输出归档”");
    }
  }

  function loadExecution(actor: RequestActor, id: string) {
    const execution = store.getExecution(id);
    if (!execution) throw new HttpError(404, "Execution 不存在");
    const task = store.getTask(execution.taskId);
    assertCanAccessTask(actor.user, task);
    return execution;
  }

  const routes: Route[] = [
    // ---------------------------------------------------------------- public
    {
      method: "GET",
      pattern: /^\/api\/health$/,
      public: true,
      handler: ({ res }) => {
        sendJson(res, 200, {
          ok: true,
          version: deps.version,
          time: Date.now(),
          hc: { connected: hc.connected, version: hc.hello?.version ?? null },
        });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/auth\/config$/,
      public: true,
      handler: ({ res }) => {
        sendJson(res, 200, { allowRegistration: config.allowRegistration, version: deps.version });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/auth\/login$/,
      public: true,
      handler: async ({ req, res }) => {
        const body = await readJsonBody(req);
        const result = auth.login(String(body.username ?? ""), String(body.password ?? ""), clientIp(req));
        sendJson(res, 200, result, { "Set-Cookie": auth.sessionCookie(result.token) });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/auth\/register$/,
      public: true,
      handler: async ({ req, res }) => {
        const body = await readJsonBody(req);
        const result = auth.register(
          {
            username: String(body.username ?? ""),
            password: String(body.password ?? ""),
            displayName: body.displayName !== undefined ? String(body.displayName) : body.display_name !== undefined ? String(body.display_name) : undefined,
          },
          clientIp(req),
        );
        sendJson(res, 201, result, { "Set-Cookie": auth.sessionCookie(result.token) });
      },
    },
    // ---------------------------------------------------------------- auth
    {
      method: "POST",
      pattern: /^\/api\/auth\/logout$/,
      handler: ({ req, res, url, actor }) => {
        auth.logout(extractToken(req, url), actor);
        sendJson(res, 200, { ok: true }, { "Set-Cookie": auth.clearCookie() });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/auth\/me$/,
      handler: ({ res, actor }) => {
        sendJson(res, 200, { user: actor!.user, config: publicConfig(config, deps.version) });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/auth\/change-password$/,
      handler: async ({ req, res, url, actor }) => {
        const body = await readJsonBody(req);
        const result = auth.changeOwnPassword(
          actor!,
          {
            currentPassword:
              body.currentPassword !== undefined
                ? String(body.currentPassword)
                : body.current_password !== undefined
                  ? String(body.current_password)
                  : undefined,
            newPassword:
              body.newPassword !== undefined
                ? String(body.newPassword)
                : body.new_password !== undefined
                  ? String(body.new_password)
                  : undefined,
          },
          extractToken(req, url),
        );
        sendJson(res, 200, { ok: true, ...result });
      },
    },
    // ---------------------------------------------------------------- users
    {
      method: "GET",
      pattern: /^\/api\/users$/,
      handler: ({ res, actor }) => {
        sendJson(res, 200, { users: auth.listUsers(actor!) });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/users$/,
      handler: async ({ req, res, actor }) => {
        const body = await readJsonBody(req);
        const user = auth.createUser(actor!, {
          username: String(body.username ?? ""),
          password: String(body.password ?? ""),
          displayName: body.displayName !== undefined ? String(body.displayName) : body.display_name !== undefined ? String(body.display_name) : undefined,
          role: body.role !== undefined ? String(body.role) : undefined,
        });
        sendJson(res, 201, { user });
      },
    },
    {
      method: "PATCH",
      pattern: /^\/api\/users\/([^/]+)$/,
      handler: async ({ req, res, params, url, actor }) => {
        const body = await readJsonBody(req);
        const patch: { enabled?: boolean; role?: "admin" | "member"; displayName?: string; password?: string } = {};
        if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
        if (body.role === "admin" || body.role === "member") patch.role = body.role;
        if (body.displayName !== undefined) patch.displayName = String(body.displayName);
        else if (body.display_name !== undefined) patch.displayName = String(body.display_name);
        if (body.password !== undefined) patch.password = String(body.password);
        const user = auth.updateUser(actor!, params[0]!, patch, extractToken(req, url));
        sendJson(res, 200, { user });
      },
    },
    // ---------------------------------------------------------------- admin config
    {
      method: "GET",
      pattern: /^\/api\/admin\/config$/,
      handler: ({ res, actor }) => {
        requireAdmin(actor!.user);
        sendJson(res, 200, { config: adminConfig.view() });
      },
    },
    {
      method: "PUT",
      pattern: /^\/api\/admin\/config$/,
      handler: async ({ req, res, actor }) => {
        requireAdmin(actor!.user);
        const body = await readJsonBody(req);
        const result = adminConfig.update(body);
        auth.audit(actor!, "config.update", "platform_config", null, {
          repositoryOptions: result.config.repositoryOptions.length,
          repositoryUrls: result.config.repositoryOptions.map((item) => item.url),
          defaultUsers: result.config.defaultUsers.map((item) => ({
            username: item.username,
            role: item.role,
          })),
          createdUsers: result.seed.created,
          skippedUsers: result.seed.skipped,
        });
        sendJson(res, 200, result);
      },
    },
    // ---------------------------------------------------------------- tasks
    {
      method: "GET",
      pattern: /^\/api\/tasks$/,
      handler: ({ res, actor }) => {
        sendJson(res, 200, { tasks: tasks.list(actor!) });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/tasks$/,
      handler: async ({ req, res, actor }) => {
        const body = await readJsonBody(req);
        const headerKey = req.headers["idempotency-key"];
        if (!body.idempotencyKey && !body.idempotency_key && typeof headerKey === "string" && headerKey.trim()) {
          body.idempotencyKey = headerKey.trim();
        }
        const result = tasks.create(actor!, body);
        sendJson(res, result.created ? 201 : 200, {
          task: result.task,
          task_id: result.task.id,
          id: result.task.id,
          created: result.created,
        });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/tasks\/([^/]+)$/,
      handler: ({ res, params, actor }) => {
        sendJson(res, 200, tasks.getDetail(actor!, params[0]!));
      },
    },
    {
      method: "PATCH",
      pattern: /^\/api\/tasks\/([^/]+)$/,
      handler: async ({ req, res, params, actor }) => {
        const body = await readJsonBody(req);
        sendJson(res, 200, tasks.updateDraft(actor!, params[0]!, body));
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/tasks\/([^/]+)\/start$/,
      handler: async ({ req, res, params, actor }) => {
        const body = await readJsonBody(req);
        const agentType = body.agent_type ?? body.agentType;
        sendJson(res, 200, await tasks.start(actor!, params[0]!, { agentType }));
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/tasks\/([^/]+)\/cancel$/,
      handler: async ({ req, res, params, actor }) => {
        const body = await readJsonBody(req);
        const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "cancelled by user";
        sendJson(res, 200, await tasks.cancel(actor!, params[0]!, reason));
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/tasks\/([^/]+)\/executions$/,
      handler: ({ res, params, actor }) => {
        const detail = tasks.getDetail(actor!, params[0]!);
        sendJson(res, 200, { executions: detail.executions });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/tasks\/([^/]+)\/events$/,
      handler: ({ res, params, url, actor }) => {
        const limit = parsePositiveInt(url.searchParams.get("limit"), 400, 1000);
        sendJson(res, 200, { events: tasks.getEvents(actor!, params[0]!, limit) });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/tasks\/([^/]+)\/rerun$/,
      handler: async ({ req, res, params, actor }) => {
        const body = await readJsonBody(req);
        sendJson(res, 200, await tasks.rerun(actor!, params[0]!, body));
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/tasks\/([^/]+)\/complete$/,
      handler: async ({ res, params, actor }) => {
        sendJson(res, 200, await tasks.complete(actor!, params[0]!));
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/tasks\/([^/]+)\/cleanup$/,
      handler: async ({ res, params, actor }) => {
        sendJson(res, 200, await tasks.cleanup(actor!, params[0]!));
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/tasks\/([^/]+)\/telemetry$/,
      handler: ({ res, params, actor }) => {
        sendJson(res, 200, { telemetry: tasks.getTelemetry(actor!, params[0]!) });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/tasks\/([^/]+)\/reports$/,
      handler: ({ res, params, actor }) => {
        sendJson(res, 200, tasks.getReports(actor!, params[0]!));
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/tasks\/([^/]+)\/report$/,
      handler: ({ res, params, url, actor }) => {
        const rawRound = url.searchParams.get("round");
        let round: number | undefined;
        if (rawRound !== null && rawRound !== "") {
          if (!/^\d+$/.test(rawRound) || Number(rawRound) < 1) {
            throw new HttpError(400, "round 必须是正整数");
          }
          round = Number(rawRound);
        }
        sendJson(res, 200, { report: tasks.getReport(actor!, params[0]!, round) });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/tasks\/([^/]+)\/stream$/,
      handler: ({ req, res, params, actor }) => {
        const taskId = params[0]!;
        const detail = tasks.getDetail(actor!, taskId);
        streamEvents(req, res, {
          bus,
          filter: (event) => event.taskId === taskId,
          initial: [{ event: "snapshot", data: { type: "snapshot", ...detail } }],
        });
      },
    },
    // ---------------------------------------------------------------- executions
    {
      method: "GET",
      pattern: /^\/api\/executions\/([^/]+)$/,
      handler: ({ res, params, actor }) => {
        const execution = loadExecution(actor!, params[0]!);
        sendJson(res, 200, {
          execution,
          events: store.listExecutionEvents(execution.id, 300),
        });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/executions\/([^/]+)\/retry$/,
      handler: async ({ res, params, actor }) => {
        const execution = await executions.retry(actor!, params[0]!);
        sendJson(res, 200, { execution });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/executions\/([^/]+)\/cancel$/,
      handler: async ({ res, params, actor }) => {
        const execution = await executions.cancel(actor!, params[0]!);
        sendJson(res, 200, { execution });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/executions\/([^/]+)\/message$/,
      handler: async ({ req, res, params, actor }) => {
        const body = await readJsonBody(req);
        const result = await executions.sendMessage(actor!, params[0]!, String(body.text ?? ""));
        sendJson(res, 200, { result });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/executions\/([^/]+)\/events$/,
      handler: ({ res, params, url, actor }) => {
        const execution = loadExecution(actor!, params[0]!);
        const limit = parsePositiveInt(url.searchParams.get("limit"), 300, 1000);
        sendJson(res, 200, { events: store.listExecutionEvents(execution.id, limit) });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/executions\/([^/]+)\/output$/,
      handler: async ({ res, params, actor }) => {
        const output = await executions.readOutput(actor!, params[0]!);
        sendJson(res, 200, { output });
      },
    },
    // ---------------------------------------------------------------- attachments
    {
      method: "POST",
      pattern: /^\/api\/attachments$/,
      handler: async ({ req, res, url, actor }) => {
        const maxBytes = config.maxAttachmentBytes;
        const contentLength = Number(req.headers["content-length"] ?? 0);
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
          req.resume();
          throw new HttpError(413, `附件超过大小限制（最大 ${maxBytes} 字节）`);
        }
        const filename = url.searchParams.get("filename") ?? "attachment.bin";
        const contentType =
          url.searchParams.get("content_type") ??
          url.searchParams.get("contentType") ??
          (typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "application/octet-stream");
        const attachment = await attachments.uploadStream(actor!, {
          filename,
          contentType,
          stream: req,
          declaredSize: Number.isFinite(contentLength) && contentLength > 0 ? contentLength : undefined,
        });
        sendJson(res, 201, { attachment, id: attachment.id });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/attachments\/([^/]+)\/download$/,
      handler: ({ res, params, actor }) => {
        const { attachment, filePath, size } = attachments.download(actor!, params[0]!);
        const encoded = encodeURIComponent(attachment.filename);
        res.writeHead(200, {
          "Content-Type": attachment.contentType || "application/octet-stream",
          "Content-Length": size,
          "Content-Disposition": `attachment; filename="download"; filename*=UTF-8''${encoded}`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        const stream = createReadStream(filePath);
        stream.on("error", () => {
          try {
            res.destroy();
          } catch {
            // ignore
          }
        });
        res.on("close", () => stream.destroy());
        stream.pipe(res);
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/attachments\/([^/]+)$/,
      handler: ({ res, params, actor }) => {
        sendJson(res, 200, { attachment: attachments.get(actor!, params[0]!) });
      },
    },
    {
      method: "DELETE",
      pattern: /^\/api\/attachments\/([^/]+)$/,
      handler: ({ res, params, actor }) => {
        attachments.remove(actor!, params[0]!);
        sendJson(res, 200, { ok: true });
      },
    },
    // ---------------------------------------------------------------- machines
    {
      method: "GET",
      pattern: /^\/api\/machines$/,
      handler: ({ res }) => {
        sendJson(res, 200, { machines: store.listMachines() });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/machines$/,
      handler: async ({ req, res, actor }) => {
        requireAdmin(actor!.user);
        const body = await readJsonBody(req);
        const input: MachineCreateInput = {};
        if (body.name !== undefined) input.name = String(body.name);
        if (body.target !== undefined) input.target = String(body.target);
        if (body.via !== undefined) input.via = String(body.via);
        if (body.session !== undefined) input.session = String(body.session);
        if (body.temporary !== undefined) input.temporary = body.temporary === true || body.temporary === "true";
        if (body.displayName !== undefined) input.displayName = String(body.displayName);
        else if (body.display_name !== undefined) input.displayName = String(body.display_name);
        if (body.maxConcurrent !== undefined) input.maxConcurrent = Number(body.maxConcurrent);
        else if (body.max_concurrent !== undefined) input.maxConcurrent = Number(body.max_concurrent);
        if (body.enabled !== undefined) input.enabled = body.enabled === true || body.enabled === "true";
        const machine = await machines.create(actor!, input);
        sendJson(res, 201, { machine });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/machines\/refresh$/,
      handler: async ({ res, actor }) => {
        requireAdmin(actor!.user);
        const list = await machines.refreshAll();
        auth.audit(actor!, "machine.refresh_all", "machine", null, { count: list.length });
        sendJson(res, 200, { machines: list });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/machines\/([^/]+)$/,
      handler: ({ res, params }) => {
        const machine = store.getMachine(params[0]!);
        if (!machine) throw new HttpError(404, "机器不存在");
        sendJson(res, 200, { machine });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/machines\/([^/]+)\/refresh$/,
      handler: async ({ res, params, actor }) => {
        requireAdmin(actor!.user);
        const machine = await machines.refreshOne(params[0]!);
        auth.audit(actor!, "machine.refresh", "machine", machine.id, {});
        sendJson(res, 200, { machine });
      },
    },
    {
      method: "PATCH",
      pattern: /^\/api\/machines\/([^/]+)$/,
      handler: async ({ req, res, params, actor }) => {
        const body = await readJsonBody(req);
        const patch: MachinePatch = {};
        if (body.displayName !== undefined) patch.displayName = String(body.displayName);
        else if (body.display_name !== undefined) patch.displayName = String(body.display_name);
        if (body.maxConcurrent !== undefined) patch.maxConcurrent = Number(body.maxConcurrent);
        else if (body.max_concurrent !== undefined) patch.maxConcurrent = Number(body.max_concurrent);
        if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
        if (body.status !== undefined) patch.status = body.status as MachinePatch["status"];
        if (body.agentTypes !== undefined) patch.agentTypes = body.agentTypes as string[];
        else if (body.agent_types !== undefined) patch.agentTypes = body.agent_types as string[];
        if (body.capabilities !== undefined) patch.capabilities = body.capabilities as Record<string, unknown>;
        const machine = machines.patch(actor!, params[0]!, patch);
        sendJson(res, 200, { machine });
      },
    },
    {
      method: "DELETE",
      pattern: /^\/api\/machines\/([^/]+)$/,
      handler: async ({ res, params, actor }) => {
        await machines.remove(actor!, params[0]!);
        sendJson(res, 200, { ok: true });
      },
    },
    // ---------------------------------------------------------------- agent sessions
    {
      method: "GET",
      pattern: /^\/api\/agent-sessions\/([^/]+)$/,
      handler: ({ res, params, actor }) => {
        sendJson(res, 200, { session: loadSession(actor!, params[0]!) });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/agent-sessions\/([^/]+)\/attach$/,
      handler: async ({ req, res, params, actor }) => {
        const session = loadSession(actor!, params[0]!);
        assertSessionTerminalLive(session);
        const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}));
        const control = body.control === true;
        if (control) {
          const acquired = store.acquireControl(session.id, actor!.user.id, config.leaseSeconds * 1000);
          if (!acquired.ok) throw new HttpError(409, acquired.reason ?? "无法获取控制权");
          auth.audit(actor!, "terminal.takeover", "agent_session", session.id, {
            executionId: session.executionId,
            leaseSeconds: config.leaseSeconds,
          });
          bus.publish({
            type: "session.updated",
            ts: Date.now(),
            taskId: session.taskId,
            executionId: session.executionId,
            payload: { sessionId: session.id },
          });
        }
        const fresh = store.getAgentSession(session.id) ?? session;
        const cols = parsePositiveInt(String(body.cols ?? ""), 100, 500);
        const rows = parsePositiveInt(String(body.rows ?? ""), 30, 300);
        sendJson(res, 200, {
          session: fresh,
          leaseSeconds: config.leaseSeconds,
          streamPath: `/api/agent-sessions/${encodeURIComponent(session.id)}/stream?cols=${cols}&rows=${rows}&control=${control ? 1 : 0}`,
        });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/agent-sessions\/([^/]+)\/takeover$/,
      handler: async ({ req, res, params, actor }) => {
        const session = loadSession(actor!, params[0]!);
        assertSessionTerminalLive(session);
        const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}));
        const leaseSeconds =
          typeof body.leaseSeconds === "number" && body.leaseSeconds > 0
            ? Math.min(3600, Math.max(10, Math.floor(body.leaseSeconds)))
            : config.leaseSeconds;
        const acquired = store.acquireControl(session.id, actor!.user.id, leaseSeconds * 1000);
        if (!acquired.ok) throw new HttpError(409, acquired.reason ?? "无法获取控制权");
        auth.audit(actor!, "terminal.takeover", "agent_session", session.id, {
          executionId: session.executionId,
          leaseSeconds,
        });
        bus.publish({
          type: "session.updated",
          ts: Date.now(),
          taskId: session.taskId,
          executionId: session.executionId,
          payload: { sessionId: session.id },
        });
        sendJson(res, 200, { session: acquired.session, leaseSeconds });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/agent-sessions\/([^/]+)\/heartbeat$/,
      handler: ({ res, params, actor }) => {
        const session = loadSession(actor!, params[0]!);
        assertSessionTerminalLive(session);
        const ok = store.renewControl(session.id, actor!.user.id, config.leaseSeconds * 1000);
        if (!ok) throw new HttpError(409, "控制租约已失效或不属于当前用户");
        sendJson(res, 200, { session: store.getAgentSession(session.id), leaseSeconds: config.leaseSeconds });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/agent-sessions\/([^/]+)\/detach$/,
      handler: ({ res, params, actor }) => {
        const session = loadSession(actor!, params[0]!);
        if (isAdmin(actor!.user)) store.releaseControl(session.id);
        else store.releaseControl(session.id, actor!.user.id);
        auth.audit(actor!, "terminal.detach", "agent_session", session.id, { executionId: session.executionId });
        bus.publish({
          type: "session.updated",
          ts: Date.now(),
          taskId: session.taskId,
          executionId: session.executionId,
          payload: { sessionId: session.id },
        });
        sendJson(res, 200, { session: store.getAgentSession(session.id) });
      },
    },
    // ---------------------------------------------------------------- audit / alerts / metrics / backups
    {
      method: "GET",
      pattern: /^\/api\/audit$/,
      handler: ({ res, url, actor }) => {
        requireAdmin(actor!.user);
        const limit = parsePositiveInt(url.searchParams.get("limit"), 300, 1000);
        const action = url.searchParams.get("action");
        const logs = store.listAudit({ tenantId: actor!.user.tenantId, limit, action: action || null });
        sendJson(res, 200, { logs, audit: logs });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/alerts$/,
      handler: ({ res, url, actor }) => {
        requireAdmin(actor!.user);
        const status = url.searchParams.get("status");
        const filter = status === "open" || status === "resolved" ? status : null;
        sendJson(res, 200, { alerts: store.listAlerts(filter) });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/alerts\/([^/]+)\/resolve$/,
      handler: ({ res, params, actor }) => {
        requireAdmin(actor!.user);
        const alert = store.resolveAlert(params[0]!);
        if (!alert) throw new HttpError(404, "告警不存在");
        auth.audit(actor!, "alert.resolve", "alert", alert.id, { source: alert.source });
        sendJson(res, 200, { alert });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/metrics$/,
      handler: ({ res, actor }) => {
        requireAdmin(actor!.user);
        const memory = process.memoryUsage();
        sendJson(res, 200, {
          metrics: {
            ...store.metrics(),
            process: {
              pid: process.pid,
              node: process.version,
              uptimeSec: Math.round(process.uptime()),
              rssBytes: memory.rss,
              heapUsedBytes: memory.heapUsed,
            },
            hc: {
              connected: hc.connected,
              version: hc.hello?.version ?? null,
              generation: hc.hello?.generation ?? null,
              sequence: hc.sequence,
            },
            retention: maintenance.getLastCleanupSummary(),
          },
          machines: store.listMachines(),
          alerts: store.listAlerts("open"),
          backups: store.listBackups(),
        });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/backups$/,
      handler: ({ res, actor }) => {
        requireAdmin(actor!.user);
        sendJson(res, 200, { backups: store.listBackups() });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/backups$/,
      handler: async ({ req, res, actor }) => {
        requireAdmin(actor!.user);
        const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}));
        const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 200) : "manual";
        const backup = maintenance.runBackup(note);
        if (!backup) throw new HttpError(500, "数据库备份失败，请查看服务日志");
        auth.audit(actor!, "backup.trigger", "backup", backup.id, { note });
        sendJson(res, 201, { backup });
      },
    },
    // ---------------------------------------------------------------- HC status
    {
      method: "GET",
      pattern: /^\/api\/hc\/status$/,
      handler: async ({ res, actor }) => {
        requireAdmin(actor!.user);
        const compatibility = checkHcCompatibility(hc.hello, config.hcExpectedVersion, config.hcSchemaPath);
        let status: Record<string, unknown> | null = null;
        let templates: Array<{ name: string; description: string; command: string }> = [];
        if (hc.connected) {
          status = await hc.serverStatus().catch((error: unknown) => ({ error: errorMessage(error) }));
          templates = await hc.templatesList().catch(() => []);
        }
        sendJson(res, 200, {
          connected: hc.connected,
          hello: hc.hello,
          sequence: hc.sequence,
          compatibility,
          status,
          templates,
        });
      },
    },
    // ---------------------------------------------------------------- global events SSE
    {
      method: "GET",
      pattern: /^\/api\/events$/,
      handler: ({ req, res, actor }) => {
        const user = actor!.user;
        const admin = isAdmin(user);
        const taskCache = new Map<string, TaskView | null>();
        const canSeeTask = (taskId: string): boolean => {
          if (admin) return true;
          if (taskCache.has(taskId)) return canAccessTask(user, taskCache.get(taskId) ?? null);
          const task = store.getTask(taskId);
          taskCache.set(taskId, task);
          if (taskCache.size > 500) {
            const first = taskCache.keys().next().value;
            if (first !== undefined) taskCache.delete(first);
          }
          return canAccessTask(user, task);
        };
        streamEvents(req, res, {
          bus,
          filter: (event) => {
            if (admin) return true;
            if (!event.taskId) return false;
            return canSeeTask(event.taskId);
          },
          initial: [{ event: "heartbeat", data: { type: "heartbeat", at: Date.now() } }],
        });
      },
    },
  ];

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    } catch {
      fail(res, 400, "非法请求");
      return;
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      fail(res, 400, "非法路径");
      return;
    }
    if (!pathname.startsWith("/api/")) {
      serveStatic(pathname, req, res);
      return;
    }
    const method = (req.method ?? "GET").toUpperCase();
    // Match route path first so public routes can skip authentication.
    let matched: { route: Route; match: RegExpExecArray } | null = null;
    for (const route of routes) {
      if (route.method !== method) continue;
      const match = route.pattern.exec(pathname);
      if (match) {
        matched = { route, match };
        break;
      }
    }
    if (!matched) {
      fail(res, 404, "接口不存在");
      return;
    }
    let actor: RequestActor | null = null;
    if (!matched.route.public) {
      const token = extractToken(req, url);
      const user = auth.authenticate(token);
      if (!user) {
        fail(res, 401, "未登录或会话已过期");
        return;
      }
      actor = { user, ip: clientIp(req) };
    }
    try {
      await matched.route.handler({ req, res, params: matched.match.slice(1), url, actor });
    } catch (error) {
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // ignore
        }
        return;
      }
      if (error instanceof HttpError) {
        fail(res, error.status, error.message);
        return;
      }
      const message = errorMessage(error);
      const kind = (error as { kind?: string } | null)?.kind;
      if (kind === "not_found") {
        fail(res, 404, message);
        return;
      }
      if (kind === "timeout") {
        fail(res, 504, message);
        return;
      }
      if (/^hc |hc core not connected|failed \(/.test(message) || kind) {
        fail(res, 502, message);
        return;
      }
      log.error(`处理 ${method} ${pathname} 出错：${message}`);
      fail(res, 500, message);
    }
  }

  function serveStatic(pathname: string, req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== "GET" && req.method !== "HEAD") {
      fail(res, 405, "方法不允许");
      return;
    }
    const webRoot = path.resolve(deps.webRoot);
    if (!existsSync(webRoot)) {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Issue Platform API is running.\n前端尚未构建：在项目根目录执行 npm run build，或使用 npm run dev 启动前端开发服务器。\n");
      return;
    }
    const safePath = path.normalize(pathname).replace(/^([/\\])+/, "");
    let filePath = path.resolve(webRoot, safePath);
    if (filePath !== webRoot && !filePath.startsWith(webRoot + path.sep)) {
      res.writeHead(403);
      res.end("forbidden");
      return;
    }
    if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
      const ext = path.extname(filePath);
      if (ext && ext !== ".html") {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      filePath = path.join(webRoot, "index.html");
    }
    if (!existsSync(filePath)) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME[ext] ?? "application/octet-stream",
      "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(filePath).pipe(res);
  }

  return http.createServer((req, res) => {
    void handle(req, res);
  });
}
