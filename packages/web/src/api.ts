import type {
  AlertView,
  AuditLogView,
  ExecutionEventView,
  ExecutionView,
  MachineView,
  ReportView,
  TaskTelemetryView,
  TaskView,
  UserView,
} from "@platform/shared";

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface RepositoryOption {
  url: string;
  branches: string[];
}

export interface AdminDefaultUser {
  username: string;
  displayName?: string;
  role: "admin" | "member";
  hasPassword: boolean;
}

export interface AdminConfig {
  repositoryOptions: RepositoryOption[];
  defaultUsers: AdminDefaultUser[];
}

export interface DefaultUserSaveInput {
  username: string;
  password?: string;
  displayName?: string;
  role: "admin" | "member";
}

export interface AdminConfigSaveResult {
  config: AdminConfig;
  seed: {
    created: string[];
    skipped: Array<{ username: string; reason: string }>;
  };
}

export interface PublicConfig {
  version: string;
  allowRegistration: boolean;
  defaultAgent: string;
  agents: Record<string, { displayName: string }>;
  repositoryOptions: RepositoryOption[];
  maxAttachmentBytes: number;
  maxTaskExecutionCount: number;
  defaultExecutionTimeoutSec: number;
  summaryMode: "agent" | "deterministic";
  hcExpectedVersion: string;
  leaseSeconds: number;
  retentionDays: number;
  backupIntervalHours: number;
}

export interface AuthConfig {
  allowRegistration: boolean;
  version: string;
}

export interface MeResponse {
  user: UserView;
  config: PublicConfig;
}

export interface TaskEventItem {
  id: number;
  source: "task" | "execution";
  executionId: string | null;
  eventType: string;
  payload: Record<string, unknown> | null;
  createdAt: number;
}

export interface TaskDetail {
  task: TaskView;
  executions: ExecutionView[];
  report: ReportView | null;
  reportHistory: ReportView[];
  events: TaskEventItem[];
  telemetry: TaskTelemetryView;
}

export interface RerunTaskBody {
  supplement?: string;
  attachment_ids?: string[];
  agent_type?: string;
}

export interface HealthResponse {
  ok: boolean;
  version: string;
  time: number;
  hc: { connected: boolean; version: string | null };
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  raw?: BodyInit;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

function emitUnauthorized(): void {
  window.dispatchEvent(new CustomEvent("platform:unauthorized"));
}

export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  let body: BodyInit | undefined;
  if (options.raw !== undefined) {
    body = options.raw;
  } else if (options.body !== undefined) {
    headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
    body = JSON.stringify(options.body);
  }
  const response = await fetch(path, {
    method: options.method ?? (body !== undefined ? "POST" : "GET"),
    credentials: "include",
    headers,
    body,
    signal: options.signal,
  });
  if (!response.ok) {
    let message = `请求失败（HTTP ${response.status}）`;
    try {
      const data = (await response.json()) as { error?: string };
      if (data.error) message = data.error;
    } catch {
      // ignore non-JSON error bodies
    }
    if (response.status === 401 && !path.startsWith("/api/auth/")) emitUnauthorized();
    throw new ApiError(response.status, message);
  }
  const text = await response.text();
  if (!text) return {} as T;
  return JSON.parse(text) as T;
}

export function formatTs(ts: number | null | undefined): string {
  if (!ts) return "-";
  const date = new Date(ts);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes && bytes !== 0) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

// ------------------------------------------------------------------ auth
export const authApi = {
  publicConfig: () => api<AuthConfig>("/api/auth/config"),
  login: (username: string, password: string) =>
    api<{ user: UserView; token: string; expiresAt: number }>("/api/auth/login", {
      body: { username, password },
    }),
  register: (username: string, password: string, displayName?: string) =>
    api<{ user: UserView; token: string; expiresAt: number }>("/api/auth/register", {
      body: { username, password, displayName },
    }),
  logout: () => api<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),
  me: () => api<MeResponse>("/api/auth/me"),
  changePassword: (currentPassword: string, newPassword: string) =>
    api<{ ok: boolean; revokedSessions: number }>("/api/auth/change-password", {
      body: { currentPassword, newPassword },
    }),
};

// ------------------------------------------------------------------ tasks
export const taskApi = {
  list: () => api<{ tasks: TaskView[] }>("/api/tasks"),
  create: (body: Record<string, unknown>, idempotencyKey?: string) =>
    api<{ task: TaskView; task_id: string; id: string; created: boolean }>("/api/tasks", {
      body,
      headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined,
    }),
  get: (id: string) => api<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}`),
  update: (id: string, body: Record<string, unknown>) =>
    api<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}`, { method: "PATCH", body }),
  start: (id: string, agentType?: string) =>
    api<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}/start`, {
      body: agentType ? { agent_type: agentType } : {},
    }),
  cancel: (id: string) =>
    api<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}/cancel`, { body: {} }),
  events: (id: string, limit = 400) =>
    api<{ events: TaskEventItem[] }>(`/api/tasks/${encodeURIComponent(id)}/events?limit=${limit}`),
  report: (id: string, round?: number) =>
    api<{ report: ReportView }>(
      `/api/tasks/${encodeURIComponent(id)}/report${round !== undefined ? `?round=${round}` : ""}`,
    ),
  reports: (id: string) =>
    api<{ reports: ReportView[]; reportHistory: ReportView[] }>(
      `/api/tasks/${encodeURIComponent(id)}/reports`,
    ),
  rerun: (id: string, body: RerunTaskBody) =>
    api<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}/rerun`, { body }),
  complete: (id: string) =>
    api<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}/complete`, { method: "POST", body: {} }),
  cleanup: (id: string) =>
    api<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}/cleanup`, { method: "POST", body: {} }),
  telemetry: (id: string) =>
    api<{ telemetry: TaskTelemetryView }>(`/api/tasks/${encodeURIComponent(id)}/telemetry`),
};

// ------------------------------------------------------------------ executions
export const executionApi = {
  get: (id: string) =>
    api<{ execution: ExecutionView; events: ExecutionEventView[] }>(`/api/executions/${encodeURIComponent(id)}`),
  retry: (id: string) =>
    api<{ execution: ExecutionView }>(`/api/executions/${encodeURIComponent(id)}/retry`, { method: "POST", body: {} }),
  cancel: (id: string) =>
    api<{ execution: ExecutionView }>(`/api/executions/${encodeURIComponent(id)}/cancel`, { method: "POST", body: {} }),
  message: (id: string, text: string) =>
    api<{ result: Record<string, unknown> }>(`/api/executions/${encodeURIComponent(id)}/message`, {
      body: { text },
    }),
  output: (id: string) =>
    api<{ output: { text: string; live: boolean; source: string } }>(
      `/api/executions/${encodeURIComponent(id)}/output`,
    ),
};

// ------------------------------------------------------------------ attachments
export const attachmentApi = {
  upload: async (file: File) => {
    const params = new URLSearchParams({
      filename: file.name,
      content_type: file.type || "application/octet-stream",
    });
    // Pass the File/Blob directly as the fetch body so browsers stream it
    // instead of loading a potentially 1GB attachment into JS memory.
    return api<{ attachment: import("@platform/shared").AttachmentView; id: string }>(
      `/api/attachments?${params.toString()}`,
      {
        method: "POST",
        raw: file,
        headers: { "Content-Type": "application/octet-stream" },
      },
    );
  },
  remove: (id: string) => api<{ ok: boolean }>(`/api/attachments/${encodeURIComponent(id)}`, { method: "DELETE" }),
  downloadUrl: (id: string) => `/api/attachments/${encodeURIComponent(id)}/download`,
};

// ------------------------------------------------------------------ machines
export const machineApi = {
  list: () => api<{ machines: MachineView[] }>("/api/machines"),
  create: (body: Record<string, unknown>) =>
    api<{ machine: MachineView }>("/api/machines", { method: "POST", body }),
  refreshAll: () => api<{ machines: MachineView[] }>("/api/machines/refresh", { method: "POST", body: {} }),
  refresh: (id: string) =>
    api<{ machine: MachineView }>(`/api/machines/${encodeURIComponent(id)}/refresh`, {
      method: "POST",
      body: {},
    }),
  patch: (id: string, body: Record<string, unknown>) =>
    api<{ machine: MachineView }>(`/api/machines/${encodeURIComponent(id)}`, { method: "PATCH", body }),
  remove: (id: string) =>
    api<{ ok: boolean }>(`/api/machines/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

// ------------------------------------------------------------------ agent sessions
export const sessionApi = {
  takeover: (id: string) =>
    api<{ session: import("@platform/shared").AgentSessionView; leaseSeconds: number }>(
      `/api/agent-sessions/${encodeURIComponent(id)}/takeover`,
      { body: {} },
    ),
  detach: (id: string) =>
    api<{ session: import("@platform/shared").AgentSessionView }>(
      `/api/agent-sessions/${encodeURIComponent(id)}/detach`,
      { body: {} },
    ),
  heartbeat: (id: string) =>
    api<{ session: import("@platform/shared").AgentSessionView; leaseSeconds: number }>(
      `/api/agent-sessions/${encodeURIComponent(id)}/heartbeat`,
      { body: {} },
    ),
};

// ------------------------------------------------------------------ users / audit / ops
export const userApi = {
  list: () => api<{ users: UserView[] }>("/api/users"),
  create: (body: Record<string, unknown>) => api<{ user: UserView }>("/api/users", { body }),
  update: (id: string, body: Record<string, unknown>) =>
    api<{ user: UserView }>(`/api/users/${encodeURIComponent(id)}`, { method: "PATCH", body }),
};

export const adminConfigApi = {
  get: () => api<{ config: AdminConfig }>("/api/admin/config"),
  update: (body: { repositoryOptions: RepositoryOption[]; defaultUsers: DefaultUserSaveInput[] }) =>
    api<AdminConfigSaveResult>("/api/admin/config", { method: "PUT", body }),
};

export const auditApi = {
  list: (action?: string, limit = 300) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (action) params.set("action", action);
    return api<{ logs: AuditLogView[] }>(`/api/audit?${params.toString()}`);
  },
};

export interface MetricsResponse {
  metrics: Record<string, unknown> & {
    tasksByStatus?: Record<string, number>;
    executionsByStatus?: Record<string, number>;
    machinesByStatus?: Record<string, number>;
    openAlerts?: number;
    activeExecutions?: number;
    totalTasks?: number;
    totalExecutions?: number;
    totalUsers?: number;
    totalAttachments?: number;
    awaitingConfirmation?: number;
    confirmedTasks?: number;
    totalSupplements?: number;
    totalReruns?: number;
    cleanupFailures?: number;
    cleanupFailedTasks?: number;
    process?: { pid: number; node: string; uptimeSec: number; rssBytes: number; heapUsedBytes: number };
    hc?: { connected: boolean; version: string | null; generation: number | null; sequence: number | null };
    retention?: Record<string, unknown> | null;
  };
  machines: MachineView[];
  alerts: AlertView[];
  backups: Array<{ id: string; path: string; size: number; note: string | null; createdAt: number }>;
}

export interface HcStatusResponse {
  connected: boolean;
  hello: Record<string, unknown> | null;
  sequence: number | null;
  compatibility: {
    ok: boolean;
    version: string;
    expectedVersion: string;
    generation: number | null;
    missingMethods: string[];
    schemaBaselineVersion: string | null;
    warnings: string[];
  };
  status: Record<string, unknown> | null;
  templates: Array<{ name: string; description: string; command: string }>;
}

export const opsApi = {
  metrics: () => api<MetricsResponse>("/api/metrics"),
  alerts: (status?: "open" | "resolved") =>
    api<{ alerts: AlertView[] }>(`/api/alerts${status ? `?status=${status}` : ""}`),
  resolveAlert: (id: string) =>
    api<{ alert: AlertView }>(`/api/alerts/${encodeURIComponent(id)}/resolve`, { body: {} }),
  backups: () => api<{ backups: Array<{ id: string; path: string; size: number; note: string | null; createdAt: number }> }>("/api/backups"),
  createBackup: (note?: string) =>
    api<{ backup: { id: string; path: string; size: number; note: string | null; createdAt: number } }>("/api/backups", {
      body: note ? { note } : {},
    }),
  hcStatus: () => api<HcStatusResponse>("/api/hc/status"),
  health: () => api<HealthResponse>("/api/health"),
};

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
