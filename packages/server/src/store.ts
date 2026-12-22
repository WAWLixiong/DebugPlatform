import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defaultTaskCleanup } from "@platform/shared";
import type {
  AgentSessionView,
  AgentStatus,
  AlertView,
  AttachmentView,
  AuditLogView,
  ExecutionEventView,
  ExecutionResult,
  ExecutionStatus,
  ExecutionView,
  Finding,
  MachineCapabilities,
  MachineStatus,
  MachineView,
  ReportView,
  RepositorySpec,
  TaskCleanupView,
  TaskItemView,
  TaskStatus,
  TaskTelemetryView,
  TaskView,
  UserView,
} from "@platform/shared";
import { jsonParse } from "./util.ts";

type Row = Record<string, unknown>;

export interface UserRecord extends UserView {
  passwordHash: string;
  passwordSalt: string;
}

export interface SessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: number;
  createdAt: number;
  user: UserRecord;
}

export interface NewAttachment {
  id: string;
  tenantId: string;
  taskId: string | null;
  objectKey: string;
  filename: string;
  contentType: string;
  size: number;
  checksum: string;
  scanStatus: string;
  scanDetail: string | null;
  createdAt: number;
}

export interface NewExecution {
  id: string;
  taskId: string;
  tenantId: string;
  machineId: string | null;
  executionType: string;
  agentType: string;
  status: ExecutionStatus;
  round?: number;
  workspace: string | null;
  terminalAddress: string | null;
  attempt: number;
  maxAttempts: number;
  prompt: string | null;
  requirements: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  timeoutSeconds: number;
  schedulerReason: string | null;
  createdAt: number;
}

function s(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function n(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

function ns(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function mapUser(row: Row): UserRecord {
  return {
    id: s(row.id),
    tenantId: s(row.tenant_id),
    username: s(row.username),
    displayName: s(row.display_name),
    role: row.role === "admin" ? "admin" : "member",
    enabled: Number(row.enabled) === 1,
    createdAt: n(row.created_at),
    passwordHash: s(row.password_hash),
    passwordSalt: s(row.password_salt),
  };
}

function publicUser(user: UserRecord): UserView {
  return {
    id: user.id,
    tenantId: user.tenantId,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    enabled: user.enabled,
    createdAt: user.createdAt,
  };
}

/**
 * repository_json historically stored a single object; new writes store an
 * array. Accept both so existing databases keep working.
 */
function parseStoredRepositories(raw: unknown): RepositorySpec[] {
  const parsed = typeof raw === "string" ? jsonParse<unknown>(raw, null) : raw;
  if (Array.isArray(parsed)) {
    return parsed.filter(
      (item): item is RepositorySpec =>
        Boolean(item) && typeof item === "object" && typeof (item as RepositorySpec).url === "string",
    );
  }
  if (parsed && typeof parsed === "object" && typeof (parsed as RepositorySpec).url === "string") {
    return [parsed as RepositorySpec];
  }
  return [];
}

function serializeRepositories(repositories: RepositorySpec[]): string | null {
  return repositories.length > 0 ? JSON.stringify(repositories) : null;
}

function parseStoredCleanup(raw: unknown): TaskCleanupView {
  const fallback = defaultTaskCleanup();
  const parsed = typeof raw === "string" ? jsonParse<unknown>(raw, null) : raw;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fallback;
  const value = parsed as Partial<TaskCleanupView>;
  const status =
    value.status === "completed" || value.status === "failed" || value.status === "not_started"
      ? value.status
      : "not_started";
  return {
    status,
    attempts: typeof value.attempts === "number" ? value.attempts : 0,
    lastAttemptAt: typeof value.lastAttemptAt === "number" ? value.lastAttemptAt : null,
    cleanedAt: typeof value.cleanedAt === "number" ? value.cleanedAt : null,
    releasedLeases: typeof value.releasedLeases === "number" ? value.releasedLeases : 0,
    sessionsClosed: typeof value.sessionsClosed === "number" ? value.sessionsClosed : 0,
    terminalsFound: typeof value.terminalsFound === "number" ? value.terminalsFound : 0,
    terminalsRemoved: typeof value.terminalsRemoved === "number" ? value.terminalsRemoved : 0,
    workspaces: Array.isArray(value.workspaces) ? value.workspaces : [],
    errors: Array.isArray(value.errors) ? value.errors.filter((item): item is string => typeof item === "string") : [],
  };
}

function mapTask(row: Row): TaskView {
  const repositories = parseStoredRepositories(row.repository_json);
  const telemetry =
    typeof row.telemetry_json === "string" && row.telemetry_json
      ? jsonParse<TaskTelemetryView | null>(row.telemetry_json, null)
      : null;
  return {
    id: s(row.id),
    tenantId: s(row.tenant_id),
    title: s(row.title),
    description: s(row.description),
    occurredAt: typeof row.occurred_at === "string" && row.occurred_at ? row.occurred_at : null,
    romVersion: typeof row.rom_version === "string" && row.rom_version ? row.rom_version : null,
    executionTimeoutSeconds: ns(row.execution_timeout_seconds),
    status: s(row.status) as TaskStatus,
    createdBy: s(row.created_by),
    createdByName: typeof row.created_by_name === "string" ? row.created_by_name : undefined,
    repository: repositories[0] ?? null,
    repositories,
    error: typeof row.error === "string" ? row.error : null,
    idempotencyKey: typeof row.idempotency_key === "string" ? row.idempotency_key : null,
    createdAt: n(row.created_at),
    updatedAt: n(row.updated_at),
    startedAt: ns(row.started_at),
    finishedAt: ns(row.finished_at),
    currentRound: Math.max(1, n(row.current_round) || 1),
    supplementCount: Math.max(0, n(row.supplement_count)),
    rerunCount: Math.max(0, n(row.rerun_count)),
    firstReportAt: ns(row.first_report_at),
    confirmedAt: ns(row.confirmed_at),
    confirmedBy: typeof row.confirmed_by === "string" ? row.confirmed_by : null,
    cleanup: parseStoredCleanup(row.cleanup_json),
    telemetry,
  };
}

function mapAttachment(row: Row): AttachmentView {
  return {
    id: s(row.id),
    taskId: typeof row.task_id === "string" ? row.task_id : null,
    filename: s(row.filename),
    contentType: s(row.content_type),
    size: n(row.size),
    checksum: s(row.checksum),
    scanStatus: s(row.scan_status),
    scanDetail: typeof row.scan_detail === "string" ? row.scan_detail : null,
    createdAt: n(row.created_at),
  };
}

function mapMachine(row: Row, activeCount = 0): MachineView {
  return {
    id: s(row.id),
    hcName: typeof row.hc_name === "string" && row.hc_name ? row.hc_name : null,
    displayName: s(row.display_name),
    status: s(row.status) as MachineStatus,
    hcState: s(row.hc_state),
    hcVersion: typeof row.hc_version === "string" ? row.hc_version : null,
    host: typeof row.host === "string" ? row.host : null,
    capabilities: jsonParse<MachineCapabilities>(row.capabilities_json as string | null, {}),
    agentTypes: jsonParse<string[]>(row.agent_types_json as string | null, []),
    maxConcurrent: n(row.max_concurrent),
    enabled: Number(row.enabled) === 1,
    activeCount,
    lastSeenAt: ns(row.last_seen_at),
    lastHealthAt: ns(row.last_health_at),
    healthError: typeof row.health_error === "string" ? row.health_error : null,
    createdAt: n(row.created_at),
    updatedAt: n(row.updated_at),
  };
}

function mapExecution(row: Row): ExecutionView {
  const result = jsonParse<ExecutionResult | null>(row.result_json as string | null, null);
  return {
    id: s(row.id),
    taskId: s(row.task_id),
    tenantId: s(row.tenant_id),
    machineId: typeof row.machine_id === "string" ? row.machine_id : null,
    machineName: typeof row.machine_name === "string" ? row.machine_name : null,
    executionType: s(row.execution_type),
    agentType: s(row.agent_type),
    status: s(row.status) as ExecutionStatus,
    round: Math.max(1, n(row.round) || 1),
    workspace: typeof row.workspace === "string" ? row.workspace : null,
    terminalAddress: typeof row.terminal_address === "string" ? row.terminal_address : null,
    attempt: n(row.attempt),
    maxAttempts: n(row.max_attempts),
    prompt: typeof row.prompt === "string" ? row.prompt : null,
    requirements: jsonParse<Record<string, unknown>>(row.requirements_json as string | null, {}),
    outputSchema: jsonParse<Record<string, unknown> | null>(row.output_schema_json as string | null, null),
    timeoutSeconds: n(row.timeout_seconds),
    startedAt: ns(row.started_at),
    finishedAt: ns(row.finished_at),
    exitCode: ns(row.exit_code),
    error: typeof row.error === "string" ? row.error : null,
    schedulerReason: typeof row.scheduler_reason === "string" ? row.scheduler_reason : null,
    result,
    resultValid:
      row.result_valid === null || row.result_valid === undefined ? null : Number(row.result_valid) === 1,
    createdAt: n(row.created_at),
    updatedAt: n(row.updated_at),
  };
}

function mapSession(row: Row): AgentSessionView {
  return {
    id: s(row.id),
    executionId: s(row.execution_id),
    taskId: s(row.task_id),
    tenantId: s(row.tenant_id),
    agentType: s(row.agent_type),
    terminalAddress: s(row.terminal_address),
    interactionMode: s(row.interaction_mode),
    agentStatus: s(row.agent_status) as AgentStatus,
    processState: typeof row.process_state === "string" ? row.process_state : null,
    exitCode: ns(row.exit_code),
    controllerUserId: typeof row.controller_user_id === "string" ? row.controller_user_id : null,
    controllerName: typeof row.controller_name === "string" ? row.controller_name : null,
    controlExpiresAt: ns(row.control_expires_at),
    createdAt: n(row.created_at),
    updatedAt: n(row.updated_at),
  };
}

function mapReport(row: Row): ReportView {
  const content = jsonParse<Record<string, unknown>>(row.content_json as string | null, {});
  const repositories = parseStoredRepositories(row.repository_json);
  return {
    id: s(row.id),
    taskId: s(row.task_id),
    tenantId: s(row.tenant_id),
    round: Math.max(1, n(row.round) || 1),
    summary: s(row.summary),
    findings: Array.isArray(content.findings) ? (content.findings as Finding[]) : [],
    facts: Array.isArray(content.facts) ? (content.facts as string[]) : [],
    inferences: Array.isArray(content.inferences) ? (content.inferences as string[]) : [],
    unknowns: Array.isArray(content.unknowns) ? (content.unknowns as string[]) : [],
    nextSteps: Array.isArray(content.nextSteps) ? (content.nextSteps as string[]) : [],
    evidence: Array.isArray(content.evidence) ? (content.evidence as ReportView["evidence"]) : [],
    executionResults: Array.isArray(content.executionResults)
      ? (content.executionResults as ReportView["executionResults"])
      : [],
    repository: repositories[0] ?? null,
    repositories,
    generatedBy: s(row.generated_by),
    createdAt: n(row.created_at),
    updatedAt: n(row.updated_at),
  };
}

export class PlatformStore {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tenants (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        occurred_at TEXT,
        rom_version TEXT,
        execution_timeout_seconds INTEGER,
        status TEXT NOT NULL,
        created_by TEXT NOT NULL,
        repository_json TEXT,
        error TEXT,
        idempotency_key TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS task_items (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        category TEXT NOT NULL,
        content_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        task_id TEXT,
        object_key TEXT NOT NULL,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        checksum TEXT NOT NULL,
        scan_status TEXT NOT NULL DEFAULT 'clean',
        scan_detail TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS machines (
        id TEXT PRIMARY KEY,
        hc_name TEXT,
        display_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'offline',
        hc_state TEXT NOT NULL DEFAULT 'unknown',
        hc_version TEXT,
        host TEXT,
        capabilities_json TEXT NOT NULL DEFAULT '{}',
        agent_types_json TEXT NOT NULL DEFAULT '[]',
        max_concurrent INTEGER NOT NULL DEFAULT 2,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_seen_at INTEGER,
        last_health_at INTEGER,
        health_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS executions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        machine_id TEXT,
        execution_type TEXT NOT NULL,
        agent_type TEXT NOT NULL,
        status TEXT NOT NULL,
        workspace TEXT,
        terminal_address TEXT,
        attempt INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 2,
        prompt TEXT,
        requirements_json TEXT NOT NULL DEFAULT '{}',
        output_schema_json TEXT,
        timeout_seconds INTEGER NOT NULL DEFAULT 3600,
        started_at INTEGER,
        finished_at INTEGER,
        exit_code INTEGER,
        error TEXT,
        scheduler_reason TEXT,
        result_json TEXT,
        result_valid INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_sessions (
        id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        agent_type TEXT NOT NULL,
        terminal_address TEXT NOT NULL,
        interaction_mode TEXT NOT NULL DEFAULT 'terminal',
        agent_status TEXT NOT NULL DEFAULT 'unknown',
        process_state TEXT,
        exit_code INTEGER,
        controller_user_id TEXT,
        control_expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS execution_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        execution_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reports (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL UNIQUE,
        tenant_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        content_json TEXT NOT NULL,
        repository_json TEXT,
        generated_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT,
        user_id TEXT,
        username TEXT,
        action TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT,
        detail_json TEXT,
        ip TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS alerts (
        id TEXT PRIMARY KEY,
        severity TEXT NOT NULL,
        source TEXT NOT NULL,
        message TEXT NOT NULL,
        payload_json TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS backups (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        size INTEGER NOT NULL,
        note TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS tasks_idem_idx
        ON tasks(tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS tasks_tenant_idx ON tasks(tenant_id, created_at);
      CREATE INDEX IF NOT EXISTS task_items_task_idx ON task_items(task_id);
      CREATE INDEX IF NOT EXISTS attachments_task_idx ON attachments(task_id);
      CREATE INDEX IF NOT EXISTS executions_task_idx ON executions(task_id);
      CREATE INDEX IF NOT EXISTS executions_status_idx ON executions(status);
      CREATE INDEX IF NOT EXISTS executions_machine_idx ON executions(machine_id, status);
      CREATE INDEX IF NOT EXISTS sessions_exec_idx ON agent_sessions(execution_id);
      CREATE INDEX IF NOT EXISTS sessions_terminal_idx ON agent_sessions(terminal_address);
      CREATE INDEX IF NOT EXISTS execution_events_exec_idx ON execution_events(execution_id, id);
      CREATE INDEX IF NOT EXISTS execution_events_task_idx ON execution_events(task_id, id);
      CREATE INDEX IF NOT EXISTS task_events_task_idx ON task_events(task_id, id);
      CREATE INDEX IF NOT EXISTS audit_tenant_idx ON audit_logs(tenant_id, id);
      CREATE INDEX IF NOT EXISTS alerts_status_idx ON alerts(status, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS sessions_token_idx ON sessions(token_hash);
    `);

    // Idempotent additive migrations for databases created by older builds.
    const ensureColumn = (table: string, column: string, definition: string) => {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
      if (!columns.some((row) => s(row.name) === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      }
    };
    ensureColumn("tasks", "current_round", "INTEGER NOT NULL DEFAULT 1");
    ensureColumn("tasks", "supplement_count", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("tasks", "rerun_count", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("tasks", "first_report_at", "INTEGER");
    ensureColumn("tasks", "confirmed_at", "INTEGER");
    ensureColumn("tasks", "confirmed_by", "TEXT");
    ensureColumn("tasks", "cleanup_json", "TEXT");
    ensureColumn("tasks", "telemetry_json", "TEXT");
    ensureColumn("tasks", "occurred_at", "TEXT");
    ensureColumn("tasks", "rom_version", "TEXT");
    ensureColumn("tasks", "execution_timeout_seconds", "INTEGER");
    ensureColumn("executions", "round", "INTEGER NOT NULL DEFAULT 1");
    ensureColumn("reports", "round", "INTEGER NOT NULL DEFAULT 1");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS report_revisions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        round INTEGER NOT NULL DEFAULT 1,
        summary TEXT NOT NULL,
        content_json TEXT NOT NULL,
        repository_json TEXT,
        generated_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(task_id, round)
      );
      CREATE INDEX IF NOT EXISTS report_revisions_task_idx ON report_revisions(task_id, round);
    `);
    this.db.exec(`
      INSERT OR IGNORE INTO report_revisions
        (id, task_id, tenant_id, round, summary, content_json, repository_json, generated_by, created_at, updated_at)
      SELECT id, task_id, tenant_id, round, summary, content_json, repository_json, generated_by, created_at, updated_at
      FROM reports
    `);
  }

  // ---------------------------------------------------------------- tenants/users/sessions
  ensureTenant(id: string, name: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO tenants (id, name, created_at) VALUES (?, ?, ?)")
      .run(id, name, Date.now());
  }

  getTenant(id: string): { id: string; name: string; createdAt: number } | null {
    const row = this.db.prepare("SELECT * FROM tenants WHERE id = ?").get(id) as Row | undefined;
    return row ? { id: s(row.id), name: s(row.name), createdAt: n(row.created_at) } : null;
  }

  createUser(input: {
    id: string;
    tenantId: string;
    username: string;
    displayName: string;
    passwordHash: string;
    passwordSalt: string;
    role: "admin" | "member";
  }): UserView {
    this.db
      .prepare(
        `INSERT INTO users (id, tenant_id, username, display_name, password_hash, password_salt, role, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(
        input.id,
        input.tenantId,
        input.username,
        input.displayName,
        input.passwordHash,
        input.passwordSalt,
        input.role,
        Date.now(),
      );
    return publicUser(this.getUserRecord(input.id)!);
  }

  getUserRecord(id: string): UserRecord | null {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as Row | undefined;
    return row ? mapUser(row) : null;
  }

  findUserByUsername(username: string): UserRecord | null {
    const row = this.db.prepare("SELECT * FROM users WHERE username = ?").get(username) as Row | undefined;
    return row ? mapUser(row) : null;
  }

  listUsers(tenantId?: string | null): UserView[] {
    const rows = tenantId
      ? (this.db.prepare("SELECT * FROM users WHERE tenant_id = ? ORDER BY created_at ASC").all(tenantId) as Row[])
      : (this.db.prepare("SELECT * FROM users ORDER BY created_at ASC").all() as Row[]);
    return rows.map((row) => publicUser(mapUser(row)));
  }

  updateUser(
    id: string,
    patch: {
      enabled?: boolean;
      role?: "admin" | "member";
      displayName?: string;
      passwordHash?: string;
      passwordSalt?: string;
    },
  ): UserView | null {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (patch.enabled !== undefined) {
      sets.push("enabled = ?");
      values.push(patch.enabled ? 1 : 0);
    }
    if (patch.role !== undefined) {
      sets.push("role = ?");
      values.push(patch.role);
    }
    if (patch.displayName !== undefined) {
      sets.push("display_name = ?");
      values.push(patch.displayName);
    }
    if (patch.passwordHash !== undefined) {
      sets.push("password_hash = ?");
      values.push(patch.passwordHash);
    }
    if (patch.passwordSalt !== undefined) {
      sets.push("password_salt = ?");
      values.push(patch.passwordSalt);
    }
    if (sets.length > 0) {
      values.push(id);
      this.db.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).run(...(values as never[]));
    }
    const record = this.getUserRecord(id);
    return record ? publicUser(record) : null;
  }

  createSession(input: { id: string; userId: string; tokenHash: string; expiresAt: number }): void {
    this.db
      .prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(input.id, input.userId, input.tokenHash, input.expiresAt, Date.now());
  }

  getSessionByTokenHash(tokenHash: string): SessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT s.id AS session_id, s.user_id, s.token_hash, s.expires_at, s.created_at AS session_created_at, u.*
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ?`,
      )
      .get(tokenHash, Date.now()) as Row | undefined;
    if (!row) return null;
    return {
      id: s(row.session_id),
      userId: s(row.user_id),
      tokenHash: s(row.token_hash),
      expiresAt: n(row.expires_at),
      createdAt: n(row.session_created_at),
      user: mapUser(row),
    };
  }

  deleteSession(id: string): void {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  deleteSessionsForUser(userId: string, exceptTokenHash?: string): number {
    if (exceptTokenHash) {
      const result = this.db
        .prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
        .run(userId, exceptTokenHash);
      return Number(result.changes ?? 0);
    }
    const result = this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
    return Number(result.changes ?? 0);
  }

  deleteExpiredSessions(): number {
    const result = this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
    return Number(result.changes ?? 0);
  }

  // ---------------------------------------------------------------- tasks/items/attachments
  createTask(input: {
    id: string;
    tenantId: string;
    title: string;
    description: string;
    occurredAt?: string | null;
    romVersion?: string | null;
    executionTimeoutSeconds?: number | null;
    status: TaskStatus;
    createdBy: string;
    /** New multi-repository field. */
    repositories?: RepositorySpec[];
    /** Legacy single-repository field, still accepted by callers/tests. */
    repository?: RepositorySpec | null;
    idempotencyKey: string | null;
    items: Array<{ id: string; category: string; content: Record<string, unknown> }>;
    attachmentIds: string[];
  }): TaskView {
    const repositories = input.repositories ?? (input.repository ? [input.repository] : []);
    const ts = Date.now();
    return this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO tasks (id, tenant_id, title, description, occurred_at, rom_version, execution_timeout_seconds, status, created_by, repository_json, idempotency_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.tenantId,
          input.title,
          input.description,
          input.occurredAt ?? null,
          input.romVersion ?? null,
          input.executionTimeoutSeconds ?? null,
          input.status,
          input.createdBy,
          serializeRepositories(repositories),
          input.idempotencyKey,
          ts,
          ts,
        );
      const insertItem = this.db.prepare(
        "INSERT INTO task_items (id, task_id, category, content_json, created_at) VALUES (?, ?, ?, ?, ?)",
      );
      for (const item of input.items) {
        insertItem.run(item.id, input.id, item.category, JSON.stringify(item.content ?? {}), ts);
      }
      const link = this.db.prepare(
        "UPDATE attachments SET task_id = ? WHERE id = ? AND tenant_id = ? AND (task_id IS NULL OR task_id = ?)",
      );
      for (const attachmentId of input.attachmentIds) {
        const result = link.run(input.id, attachmentId, input.tenantId, input.id);
        if (Number(result.changes ?? 0) === 0) {
          throw new Error(`attachment not found or already linked: ${attachmentId}`);
        }
      }
      return this.getTask(input.id)!;
    });
  }

  findTaskByIdempotency(tenantId: string, key: string): TaskView | null {
    const row = this.db
      .prepare("SELECT t.*, u.display_name AS created_by_name FROM tasks t LEFT JOIN users u ON u.id = t.created_by WHERE t.tenant_id = ? AND t.idempotency_key = ? LIMIT 1")
      .get(tenantId, key) as Row | undefined;
    return row ? mapTask(row) : null;
  }

  getTask(id: string, withRelations = false): TaskView | null {
    const row = this.db
      .prepare(
        `SELECT t.*, u.display_name AS created_by_name
         FROM tasks t LEFT JOIN users u ON u.id = t.created_by WHERE t.id = ?`,
      )
      .get(id) as Row | undefined;
    if (!row) return null;
    const task = mapTask(row);
    if (withRelations) {
      task.items = this.listTaskItems(id);
      task.attachments = this.listTaskAttachments(id);
    }
    return task;
  }

  listTasks(options: { tenantId?: string | null; createdBy?: string | null; limit?: number } = {}): TaskView[] {
    const where: string[] = [];
    const values: unknown[] = [];
    if (options.tenantId) {
      where.push("t.tenant_id = ?");
      values.push(options.tenantId);
    }
    if (options.createdBy) {
      where.push("t.created_by = ?");
      values.push(options.createdBy);
    }
    const sql = `SELECT t.*, u.display_name AS created_by_name FROM tasks t LEFT JOIN users u ON u.id = t.created_by
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY t.created_at DESC LIMIT ?`;
    values.push(options.limit ?? 200);
    const rows = this.db.prepare(sql).all(...(values as never[])) as Row[];
    return rows.map(mapTask);
  }

  updateTask(id: string, patch: Record<string, unknown>): TaskView | null {
    const columns: Record<string, string> = {
      title: "title",
      description: "description",
      occurredAt: "occurred_at",
      romVersion: "rom_version",
      executionTimeoutSeconds: "execution_timeout_seconds",
      status: "status",
      repository: "repository_json",
      repositories: "repository_json",
      error: "error",
      startedAt: "started_at",
      finishedAt: "finished_at",
      currentRound: "current_round",
      supplementCount: "supplement_count",
      rerunCount: "rerun_count",
      firstReportAt: "first_report_at",
      confirmedAt: "confirmed_at",
      confirmedBy: "confirmed_by",
      cleanup: "cleanup_json",
      telemetry: "telemetry_json",
    };
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const col = columns[key];
      if (!col || value === undefined) continue;
      sets.push(`${col} = ?`);
      if (key === "repository") values.push(value ? JSON.stringify(value) : null);
      else if (key === "repositories") {
        values.push(serializeRepositories(Array.isArray(value) ? (value as RepositorySpec[]) : []));
      } else if (key === "cleanup" || key === "telemetry") {
        values.push(value === null ? null : JSON.stringify(value));
      } else values.push(value);
    }
    if (sets.length > 0) {
      sets.push("updated_at = ?");
      values.push(Date.now(), id);
      this.db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...(values as never[]));
    }
    return this.getTask(id);
  }

  listTaskItems(taskId: string): TaskItemView[] {
    const rows = this.db
      .prepare("SELECT * FROM task_items WHERE task_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(taskId) as Row[];
    return rows.map((row) => ({
      id: s(row.id),
      taskId: s(row.task_id),
      category: s(row.category),
      content: jsonParse<Record<string, unknown>>(row.content_json as string | null, {}),
    }));
  }

  appendTaskItem(taskId: string, item: { id: string; category: string; content: Record<string, unknown> }): void {
    this.db
      .prepare("INSERT INTO task_items (id, task_id, category, content_json, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(item.id, taskId, item.category, JSON.stringify(item.content ?? {}), Date.now());
  }

  replaceTaskItems(
    taskId: string,
    items: Array<{ id: string; category: string; content: Record<string, unknown> }>,
  ): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM task_items WHERE task_id = ?").run(taskId);
      const insert = this.db.prepare(
        "INSERT INTO task_items (id, task_id, category, content_json, created_at) VALUES (?, ?, ?, ?, ?)",
      );
      const ts = Date.now();
      for (const item of items) {
        insert.run(item.id, taskId, item.category, JSON.stringify(item.content ?? {}), ts);
      }
    });
  }

  /**
   * Replace the attachment set linked to a task. Attachments removed from the
   * task are unlinked (never deleted) so drafts can drop or reorder files;
   * attachments owned by another task are rejected.
   */
  syncTaskAttachments(taskId: string, tenantId: string, attachmentIds: string[]): void {
    this.transaction(() => {
      const keep = new Set(attachmentIds);
      const existing = this.db.prepare("SELECT id FROM attachments WHERE task_id = ?").all(taskId) as Row[];
      const unlink = this.db.prepare("UPDATE attachments SET task_id = NULL WHERE id = ? AND task_id = ?");
      for (const row of existing) {
        const id = s(row.id);
        if (!keep.has(id)) unlink.run(id, taskId);
      }
      const get = this.db.prepare("SELECT id, tenant_id, task_id FROM attachments WHERE id = ?");
      const link = this.db.prepare("UPDATE attachments SET task_id = ? WHERE id = ? AND tenant_id = ?");
      for (const id of attachmentIds) {
        const row = get.get(id) as Row | undefined;
        if (!row || s(row.tenant_id) !== tenantId) throw new Error(`attachment not found: ${id}`);
        const currentTaskId = row.task_id === null || row.task_id === undefined ? null : s(row.task_id);
        if (currentTaskId && currentTaskId !== taskId) {
          throw new Error(`attachment already linked to another task: ${id}`);
        }
        link.run(taskId, id, tenantId);
      }
    });
  }

  /**
   * Append (never unlink) attachments to a task. Attachments owned by another
   * task or tenant are rejected.
   */
  attachTaskAttachments(taskId: string, tenantId: string, attachmentIds: string[]): void {
    this.transaction(() => {
      const get = this.db.prepare("SELECT id, tenant_id, task_id FROM attachments WHERE id = ?");
      const link = this.db.prepare("UPDATE attachments SET task_id = ? WHERE id = ? AND tenant_id = ?");
      for (const id of attachmentIds) {
        const row = get.get(id) as Row | undefined;
        if (!row || s(row.tenant_id) !== tenantId) throw new Error(`attachment not found: ${id}`);
        const currentTaskId = row.task_id === null || row.task_id === undefined ? null : s(row.task_id);
        if (currentTaskId && currentTaskId !== taskId) {
          throw new Error(`attachment already linked to another task: ${id}`);
        }
        link.run(taskId, id, tenantId);
      }
    });
  }

  createAttachment(input: NewAttachment): AttachmentView {
    this.db
      .prepare(
        `INSERT INTO attachments (id, tenant_id, task_id, object_key, filename, content_type, size, checksum, scan_status, scan_detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.tenantId,
        input.taskId,
        input.objectKey,
        input.filename,
        input.contentType,
        input.size,
        input.checksum,
        input.scanStatus,
        input.scanDetail,
        input.createdAt,
      );
    return this.getAttachment(input.id)!;
  }

  getAttachment(id: string): (AttachmentView & { tenantId: string; objectKey: string }) | null {
    const row = this.db.prepare("SELECT * FROM attachments WHERE id = ?").get(id) as Row | undefined;
    if (!row) return null;
    return {
      ...mapAttachment(row),
      tenantId: s(row.tenant_id),
      objectKey: s(row.object_key),
    };
  }

  listTaskAttachments(taskId: string): AttachmentView[] {
    const rows = this.db
      .prepare("SELECT * FROM attachments WHERE task_id = ? ORDER BY created_at ASC")
      .all(taskId) as Row[];
    return rows.map(mapAttachment);
  }

  listAttachmentsForExecution(taskId: string): Array<AttachmentView & { objectKey: string }> {
    const rows = this.db
      .prepare("SELECT * FROM attachments WHERE task_id = ? ORDER BY created_at ASC")
      .all(taskId) as Row[];
    return rows.map((row) => ({ ...mapAttachment(row), objectKey: s(row.object_key) }));
  }

  // ---------------------------------------------------------------- machines
  upsertMachine(input: {
    id: string;
    hcName: string | null;
    displayName: string;
    status: MachineStatus;
    hcState: string;
    hcVersion: string | null;
    host: string | null;
    maxConcurrent: number;
    enabled?: boolean;
  }): MachineView {
    const existing = input.hcName === null ? this.findLocalMachineRow() : this.findMachineRowByHcName(input.hcName);
    const ts = Date.now();
    if (existing) {
      this.db
        .prepare(
          `UPDATE machines SET display_name = COALESCE(?, display_name), status = ?, hc_state = ?, hc_version = ?,
             host = ?, last_seen_at = ?, updated_at = ? WHERE id = ?`,
        )
        .run(input.displayName, input.status, input.hcState, input.hcVersion, input.host, ts, ts, s(existing.id));
      return this.getMachine(s(existing.id))!;
    }
    this.db
      .prepare(
        `INSERT INTO machines (id, hc_name, display_name, status, hc_state, hc_version, host, capabilities_json, agent_types_json,
           max_concurrent, enabled, last_seen_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '{}', '[]', ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.hcName,
        input.displayName,
        input.status,
        input.hcState,
        input.hcVersion,
        input.host,
        input.maxConcurrent,
        input.enabled === false ? 0 : 1,
        ts,
        ts,
        ts,
      );
    return this.getMachine(input.id)!;
  }

  private findMachineRowByHcName(hcName: string): Row | undefined {
    return this.db.prepare("SELECT * FROM machines WHERE hc_name = ?").get(hcName) as Row | undefined;
  }

  private findLocalMachineRow(): Row | undefined {
    return this.db.prepare("SELECT * FROM machines WHERE hc_name IS NULL ORDER BY created_at ASC LIMIT 1").get() as Row | undefined;
  }

  getMachine(id: string): MachineView | null {
    const row = this.db.prepare("SELECT * FROM machines WHERE id = ?").get(id) as Row | undefined;
    if (!row) return null;
    return mapMachine(row, this.countActiveByMachine(id));
  }

  getMachineByHcName(hcName: string | null): MachineView | null {
    const row = hcName === null ? this.findLocalMachineRow() : this.findMachineRowByHcName(hcName);
    return row ? mapMachine(row, this.countActiveByMachine(s(row.id))) : null;
  }

  listMachines(): MachineView[] {
    const rows = this.db.prepare("SELECT * FROM machines ORDER BY created_at ASC").all() as Row[];
    return rows.map((row) => mapMachine(row, this.countActiveByMachine(s(row.id))));
  }

  updateMachine(
    id: string,
    patch: {
      displayName?: string;
      status?: MachineStatus;
      hcState?: string;
      hcVersion?: string | null;
      host?: string | null;
      capabilities?: MachineCapabilities;
      agentTypes?: string[];
      maxConcurrent?: number;
      enabled?: boolean;
      lastSeenAt?: number | null;
      lastHealthAt?: number | null;
      healthError?: string | null;
    },
  ): MachineView | null {
    const sets: string[] = [];
    const values: unknown[] = [];
    const add = (col: string, value: unknown) => {
      sets.push(`${col} = ?`);
      values.push(value);
    };
    if (patch.displayName !== undefined) add("display_name", patch.displayName);
    if (patch.status !== undefined) add("status", patch.status);
    if (patch.hcState !== undefined) add("hc_state", patch.hcState);
    if (patch.hcVersion !== undefined) add("hc_version", patch.hcVersion);
    if (patch.host !== undefined) add("host", patch.host);
    if (patch.capabilities !== undefined) add("capabilities_json", JSON.stringify(patch.capabilities));
    if (patch.agentTypes !== undefined) add("agent_types_json", JSON.stringify(patch.agentTypes));
    if (patch.maxConcurrent !== undefined) add("max_concurrent", Math.max(1, Math.floor(patch.maxConcurrent)));
    if (patch.enabled !== undefined) add("enabled", patch.enabled ? 1 : 0);
    if (patch.lastSeenAt !== undefined) add("last_seen_at", patch.lastSeenAt);
    if (patch.lastHealthAt !== undefined) add("last_health_at", patch.lastHealthAt);
    if (patch.healthError !== undefined) add("health_error", patch.healthError);
    if (sets.length > 0) {
      add("updated_at", Date.now());
      values.push(id);
      this.db.prepare(`UPDATE machines SET ${sets.join(", ")} WHERE id = ?`).run(...(values as never[]));
    }
    return this.getMachine(id);
  }

  deleteMachine(id: string): boolean {
    const result = this.db.prepare("DELETE FROM machines WHERE id = ?").run(id);
    return Number(result.changes) > 0;
  }

  hasPendingCleanupOnMachine(machineId: string): boolean {
    const rows = this.db
      .prepare(
        `SELECT t.status, t.cleanup_json
         FROM tasks t
         WHERE EXISTS (SELECT 1 FROM executions e WHERE e.task_id = t.id AND e.machine_id = ?)`,
      )
      .all(machineId) as Row[];
    return rows.some(
      (row) => s(row.status) !== "completed" || parseStoredCleanup(row.cleanup_json).status !== "completed",
    );
  }

  countActiveByMachine(machineId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM executions WHERE machine_id = ? AND status IN ('scheduled','starting','running','waiting_for_user')",
      )
      .get(machineId) as Row;
    return n(row?.n);
  }

  countActiveExecutions(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM executions WHERE status IN ('scheduled','starting','running','waiting_for_user')",
      )
      .get() as Row;
    return n(row?.n);
  }

  machineRecentFailureRate(machineId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
         FROM executions WHERE machine_id = ? AND status IN ('completed','failed')`,
      )
      .get(machineId) as Row;
    const total = n(row?.total);
    return total === 0 ? 0 : n(row?.failed) / total;
  }

  // ---------------------------------------------------------------- executions
  createExecution(input: NewExecution): ExecutionView {
    this.db
      .prepare(
        `INSERT INTO executions (id, task_id, tenant_id, machine_id, execution_type, agent_type, status, round, workspace, terminal_address,
           attempt, max_attempts, prompt, requirements_json, output_schema_json, timeout_seconds, scheduler_reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.taskId,
        input.tenantId,
        input.machineId,
        input.executionType,
        input.agentType,
        input.status,
        Math.max(1, Math.floor(input.round ?? 1)),
        input.workspace,
        input.terminalAddress,
        input.attempt,
        input.maxAttempts,
        input.prompt,
        JSON.stringify(input.requirements ?? {}),
        input.outputSchema ? JSON.stringify(input.outputSchema) : null,
        input.timeoutSeconds,
        input.schedulerReason,
        input.createdAt,
        input.createdAt,
      );
    return this.getExecution(input.id)!;
  }

  getExecution(id: string): ExecutionView | null {
    const row = this.db
      .prepare(
        `SELECT e.*, m.display_name AS machine_name
         FROM executions e LEFT JOIN machines m ON m.id = e.machine_id WHERE e.id = ?`,
      )
      .get(id) as Row | undefined;
    if (!row) return null;
    const execution = mapExecution(row);
    const sessionRow = this.db
      .prepare(
        `SELECT s.*, u.display_name AS controller_name FROM agent_sessions s
         LEFT JOIN users u ON u.id = s.controller_user_id
         WHERE s.execution_id = ? ORDER BY s.created_at DESC LIMIT 1`,
      )
      .get(id) as Row | undefined;
    execution.session = sessionRow ? mapSession(sessionRow) : null;
    return execution;
  }

  listExecutionsByTask(taskId: string): ExecutionView[] {
    const rows = this.db
      .prepare(
        `SELECT e.*, m.display_name AS machine_name
         FROM executions e LEFT JOIN machines m ON m.id = e.machine_id
         WHERE e.task_id = ? ORDER BY e.created_at ASC`,
      )
      .all(taskId) as Row[];
    return rows.map((row) => {
      const execution = mapExecution(row);
      const sessionRow = this.db
        .prepare(
          `SELECT s.*, u.display_name AS controller_name FROM agent_sessions s
           LEFT JOIN users u ON u.id = s.controller_user_id
           WHERE s.execution_id = ? ORDER BY s.created_at DESC LIMIT 1`,
        )
        .get(execution.id) as Row | undefined;
      execution.session = sessionRow ? mapSession(sessionRow) : null;
      return execution;
    });
  }

  listPendingExecutions(): ExecutionView[] {
    const rows = this.db
      .prepare(
        `SELECT e.*, m.display_name AS machine_name FROM executions e LEFT JOIN machines m ON m.id = e.machine_id
         WHERE e.status = 'pending' ORDER BY e.created_at ASC`,
      )
      .all() as Row[];
    return rows.map(mapExecution);
  }

  listActiveExecutions(): ExecutionView[] {
    const rows = this.db
      .prepare(
        `SELECT e.*, m.display_name AS machine_name FROM executions e LEFT JOIN machines m ON m.id = e.machine_id
         WHERE e.status IN ('scheduled','starting','running','waiting_for_user','retrying') ORDER BY e.created_at ASC`,
      )
      .all() as Row[];
    return rows.map(mapExecution);
  }

  updateExecution(id: string, patch: Record<string, unknown>): ExecutionView | null {
    const columns: Record<string, string> = {
      machineId: "machine_id",
      status: "status",
      workspace: "workspace",
      terminalAddress: "terminal_address",
      attempt: "attempt",
      maxAttempts: "max_attempts",
      prompt: "prompt",
      requirements: "requirements_json",
      outputSchema: "output_schema_json",
      timeoutSeconds: "timeout_seconds",
      startedAt: "started_at",
      finishedAt: "finished_at",
      exitCode: "exit_code",
      error: "error",
      schedulerReason: "scheduler_reason",
      result: "result_json",
      resultValid: "result_valid",
      agentType: "agent_type",
    };
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const col = columns[key];
      if (!col || value === undefined) continue;
      sets.push(`${col} = ?`);
      if (key === "requirements" || key === "outputSchema" || key === "result") {
        values.push(value === null ? null : JSON.stringify(value));
      } else if (key === "resultValid") {
        values.push(value === null ? null : value ? 1 : 0);
      } else {
        values.push(value);
      }
    }
    if (sets.length > 0) {
      sets.push("updated_at = ?");
      values.push(Date.now(), id);
      this.db.prepare(`UPDATE executions SET ${sets.join(", ")} WHERE id = ?`).run(...(values as never[]));
    }
    return this.getExecution(id);
  }

  /**
   * Atomically pick and reserve a machine for an execution. Returns the chosen
   * machine id and explanation, or null with a reason when no capacity exists.
   */
  reserveMachineForExecution(
    executionId: string,
    globalLimit: number,
  ): { machineId: string | null; reason: string } {
    return this.transaction(() => {
      const executionRow = this.db
        .prepare("SELECT * FROM executions WHERE id = ? AND status = 'pending'")
        .get(executionId) as Row | undefined;
      if (!executionRow) return { machineId: null, reason: "execution is not pending" };
      const requirements = jsonParse<Record<string, unknown>>(
        executionRow.requirements_json as string | null,
        {},
      );
      const agentType = s(executionRow.agent_type);
      const requiredAgents = Array.isArray(requirements.agents)
        ? (requirements.agents as string[])
        : agentType
          ? [agentType]
          : [];
      const requiredCaps = (requirements.capabilities ?? {}) as Record<string, unknown>;
      const activeGlobal = this.countActiveExecutions();
      if (activeGlobal >= globalLimit) {
        return { machineId: null, reason: `global concurrency limit reached (${activeGlobal}/${globalLimit})` };
      }
      const rows = this.db.prepare("SELECT * FROM machines WHERE enabled = 1").all() as Row[];
      const excluded: string[] = [];
      const candidates: Array<{ machine: MachineView; load: number; failureRate: number; score: number }> = [];
      for (const row of rows) {
        const machine = mapMachine(row, this.countActiveByMachine(s(row.id)));
        if (machine.status !== "online") {
          excluded.push(`${machine.displayName}: offline`);
          continue;
        }
        const agentTypes = machine.agentTypes;
        const missingAgent = requiredAgents.find((a) => !agentTypes.includes(a));
        if (missingAgent) {
          excluded.push(`${machine.displayName}: missing agent ${missingAgent}`);
          continue;
        }
        const missingCap = Object.entries(requiredCaps).find(([key, value]) => {
          const actual = (machine.capabilities as Record<string, unknown>)[key];
          if (Array.isArray(actual)) return !actual.includes(value);
          if (typeof value === "boolean") return Boolean(actual) !== value;
          return actual !== value;
        });
        if (missingCap) {
          excluded.push(`${machine.displayName}: missing capability ${missingCap[0]}=${String(missingCap[1])}`);
          continue;
        }
        if (machine.activeCount >= machine.maxConcurrent) {
          excluded.push(`${machine.displayName}: concurrency full (${machine.activeCount}/${machine.maxConcurrent})`);
          continue;
        }
        const load = machine.activeCount / Math.max(1, machine.maxConcurrent);
        const failureRate = this.machineRecentFailureRate(machine.id);
        const score = load * 100 + failureRate * 20 + machine.activeCount;
        candidates.push({ machine, load, failureRate, score });
      }
      if (candidates.length === 0) {
        return {
          machineId: null,
          reason: `no eligible machine; excluded: ${excluded.join("; ") || "none configured"}`,
        };
      }
      candidates.sort((a, b) => a.score - b.score || a.machine.activeCount - b.machine.activeCount);
      const chosen = candidates[0]!;
      const ts = Date.now();
      this.db
        .prepare(
          "UPDATE executions SET machine_id = ?, status = 'scheduled', scheduler_reason = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
        )
        .run(
          chosen.machine.id,
          `selected ${chosen.machine.displayName}: load ${chosen.machine.activeCount}/${chosen.machine.maxConcurrent}, failureRate ${chosen.failureRate.toFixed(2)}`,
          ts,
          executionId,
        );
      return { machineId: chosen.machine.id, reason: "reserved" };
    });
  }

  // ---------------------------------------------------------------- agent sessions
  createAgentSession(input: {
    id: string;
    executionId: string;
    taskId: string;
    tenantId: string;
    agentType: string;
    terminalAddress: string;
    interactionMode?: string;
    agentStatus?: AgentStatus;
    processState?: string | null;
    exitCode?: number | null;
  }): AgentSessionView {
    const ts = Date.now();
    this.db
      .prepare(
        `INSERT INTO agent_sessions (id, execution_id, task_id, tenant_id, agent_type, terminal_address, interaction_mode,
           agent_status, process_state, exit_code, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.executionId,
        input.taskId,
        input.tenantId,
        input.agentType,
        input.terminalAddress,
        input.interactionMode ?? "terminal",
        input.agentStatus ?? "unknown",
        input.processState ?? "live",
        input.exitCode ?? null,
        ts,
        ts,
      );
    return this.getAgentSession(input.id)!;
  }

  getAgentSession(id: string): AgentSessionView | null {
    const row = this.db
      .prepare(
        `SELECT s.*, u.display_name AS controller_name FROM agent_sessions s
         LEFT JOIN users u ON u.id = s.controller_user_id WHERE s.id = ?`,
      )
      .get(id) as Row | undefined;
    return row ? mapSession(row) : null;
  }

  getAgentSessionByTerminal(terminalAddress: string): AgentSessionView | null {
    const row = this.db
      .prepare(
        `SELECT s.*, u.display_name AS controller_name FROM agent_sessions s
         LEFT JOIN users u ON u.id = s.controller_user_id
         WHERE s.terminal_address = ? ORDER BY s.created_at DESC LIMIT 1`,
      )
      .get(terminalAddress) as Row | undefined;
    return row ? mapSession(row) : null;
  }

  listAgentSessionsByTask(taskId: string): AgentSessionView[] {
    const rows = this.db
      .prepare(
        `SELECT s.*, u.display_name AS controller_name FROM agent_sessions s
         LEFT JOIN users u ON u.id = s.controller_user_id WHERE s.task_id = ? ORDER BY s.created_at ASC`,
      )
      .all(taskId) as Row[];
    return rows.map(mapSession);
  }

  updateAgentSession(id: string, patch: Record<string, unknown>): AgentSessionView | null {
    const columns: Record<string, string> = {
      agentStatus: "agent_status",
      processState: "process_state",
      exitCode: "exit_code",
      controllerUserId: "controller_user_id",
      controlExpiresAt: "control_expires_at",
      interactionMode: "interaction_mode",
      terminalAddress: "terminal_address",
    };
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const col = columns[key];
      if (!col || value === undefined) continue;
      sets.push(`${col} = ?`);
      values.push(value);
    }
    if (sets.length > 0) {
      sets.push("updated_at = ?");
      values.push(Date.now(), id);
      this.db.prepare(`UPDATE agent_sessions SET ${sets.join(", ")} WHERE id = ?`).run(...(values as never[]));
    }
    return this.getAgentSession(id);
  }

  acquireControl(sessionId: string, userId: string, leaseMs: number): { ok: boolean; reason?: string; session?: AgentSessionView } {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM agent_sessions WHERE id = ?").get(sessionId) as Row | undefined;
      if (!row) return { ok: false, reason: "session not found" };
      const now = Date.now();
      const controller = typeof row.controller_user_id === "string" ? row.controller_user_id : null;
      const expires = ns(row.control_expires_at);
      if (controller && controller !== userId && expires !== null && expires > now) {
        return { ok: false, reason: "another user holds control" };
      }
      const nextExpires = now + leaseMs;
      this.db
        .prepare("UPDATE agent_sessions SET controller_user_id = ?, control_expires_at = ?, updated_at = ? WHERE id = ?")
        .run(userId, nextExpires, now, sessionId);
      return { ok: true, session: this.getAgentSession(sessionId)! };
    });
  }

  renewControl(sessionId: string, userId: string, leaseMs: number): boolean {
    const result = this.db
      .prepare(
        "UPDATE agent_sessions SET control_expires_at = ?, updated_at = ? WHERE id = ? AND controller_user_id = ?",
      )
      .run(Date.now() + leaseMs, Date.now(), sessionId, userId);
    return Number(result.changes ?? 0) > 0;
  }

  releaseControl(sessionId: string, userId?: string): void {
    if (userId) {
      this.db
        .prepare(
          "UPDATE agent_sessions SET controller_user_id = NULL, control_expires_at = NULL, updated_at = ? WHERE id = ? AND controller_user_id = ?",
        )
        .run(Date.now(), sessionId, userId);
    } else {
      this.db
        .prepare(
          "UPDATE agent_sessions SET controller_user_id = NULL, control_expires_at = NULL, updated_at = ? WHERE id = ?",
        )
        .run(Date.now(), sessionId);
    }
  }

  expireControlLeases(): number {
    const result = this.db
      .prepare(
        "UPDATE agent_sessions SET controller_user_id = NULL, control_expires_at = NULL, updated_at = ? WHERE control_expires_at IS NOT NULL AND control_expires_at <= ?",
      )
      .run(Date.now(), Date.now());
    return Number(result.changes ?? 0);
  }

  // ---------------------------------------------------------------- events
  appendExecutionEvent(executionId: string, taskId: string, eventType: string, payload?: unknown): ExecutionEventView {
    const ts = Date.now();
    const result = this.db
      .prepare(
        "INSERT INTO execution_events (execution_id, task_id, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(executionId, taskId, eventType, payload === undefined ? null : JSON.stringify(payload), ts);
    return {
      id: Number(result.lastInsertRowid),
      executionId,
      taskId,
      eventType,
      payload: (payload ?? null) as Record<string, unknown> | null,
      createdAt: ts,
    };
  }

  appendTaskEvent(taskId: string, eventType: string, payload?: unknown): void {
    this.db
      .prepare("INSERT INTO task_events (task_id, event_type, payload_json, created_at) VALUES (?, ?, ?, ?)")
      .run(taskId, eventType, payload === undefined ? null : JSON.stringify(payload), Date.now());
  }

  listExecutionEvents(executionId: string, limit = 300): ExecutionEventView[] {
    const rows = this.db
      .prepare("SELECT * FROM execution_events WHERE execution_id = ? ORDER BY id DESC LIMIT ?")
      .all(executionId, limit) as Row[];
    return rows.reverse().map((row) => ({
      id: n(row.id),
      executionId: s(row.execution_id),
      taskId: s(row.task_id),
      eventType: s(row.event_type),
      payload: jsonParse<Record<string, unknown> | null>(row.payload_json as string | null, null),
      createdAt: n(row.created_at),
    }));
  }

  listTaskEvents(taskId: string, limit = 400): Array<{
    id: number;
    source: "task" | "execution";
    executionId: string | null;
    eventType: string;
    payload: Record<string, unknown> | null;
    createdAt: number;
  }> {
    const taskRows = this.db
      .prepare("SELECT * FROM task_events WHERE task_id = ? ORDER BY id DESC LIMIT ?")
      .all(taskId, limit) as Row[];
    const execRows = this.db
      .prepare("SELECT * FROM execution_events WHERE task_id = ? ORDER BY id DESC LIMIT ?")
      .all(taskId, limit) as Row[];
    const combined = [
      ...taskRows.map((row) => ({
        id: n(row.id),
        source: "task" as const,
        executionId: null,
        eventType: s(row.event_type),
        payload: jsonParse<Record<string, unknown> | null>(row.payload_json as string | null, null),
        createdAt: n(row.created_at),
      })),
      ...execRows.map((row) => ({
        id: n(row.id),
        source: "execution" as const,
        executionId: s(row.execution_id),
        eventType: s(row.event_type),
        payload: jsonParse<Record<string, unknown> | null>(row.payload_json as string | null, null),
        createdAt: n(row.created_at),
      })),
    ];
    combined.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
    return combined.slice(-limit);
  }

  // ---------------------------------------------------------------- reports
  upsertReport(input: {
    id: string;
    taskId: string;
    tenantId: string;
    round?: number;
    summary: string;
    findings: Finding[];
    facts: string[];
    inferences: string[];
    unknowns: string[];
    nextSteps: string[];
    evidence: ReportView["evidence"];
    executionResults: ReportView["executionResults"];
    /** New multi-repository field. */
    repositories?: RepositorySpec[];
    /** Legacy single-repository field. */
    repository?: RepositorySpec | null;
    generatedBy: string;
  }): ReportView {
    const repositories = input.repositories ?? (input.repository ? [input.repository] : []);
    const repositoryJson = serializeRepositories(repositories);
    const round = Math.max(1, Math.floor(input.round ?? 1));
    const ts = Date.now();
    const content = JSON.stringify({
      findings: input.findings,
      facts: input.facts,
      inferences: input.inferences,
      unknowns: input.unknowns,
      nextSteps: input.nextSteps,
      evidence: input.evidence,
      executionResults: input.executionResults,
    });
    this.transaction(() => {
      const existingReport = this.db
        .prepare("SELECT id, round, created_at FROM reports WHERE task_id = ?")
        .get(input.taskId) as Row | undefined;
      const existingRevision = this.db
        .prepare("SELECT id, created_at FROM report_revisions WHERE task_id = ? AND round = ?")
        .get(input.taskId, round) as Row | undefined;
      const sameRound = existingReport !== undefined && n(existingReport.round) === round;
      const reportId = existingRevision
        ? s(existingRevision.id)
        : sameRound && existingReport
          ? s(existingReport.id)
          : input.id;
      const revisionId = existingRevision ? s(existingRevision.id) : reportId;
      const createdAt = existingRevision
        ? n(existingRevision.created_at)
        : sameRound && existingReport
          ? n(existingReport.created_at)
          : ts;

      if (existingRevision) {
        this.db
          .prepare(
            `UPDATE report_revisions SET summary = ?, content_json = ?, repository_json = ?, generated_by = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(input.summary, content, repositoryJson, input.generatedBy, ts, revisionId);
      } else {
        this.db
          .prepare(
            `INSERT INTO report_revisions (id, task_id, tenant_id, round, summary, content_json, repository_json, generated_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            revisionId,
            input.taskId,
            input.tenantId,
            round,
            input.summary,
            content,
            repositoryJson,
            input.generatedBy,
            createdAt,
            ts,
          );
      }

      if (existingReport) {
        const existingRound = Math.max(1, n(existingReport.round) || 1);
        if (round < existingRound) {
          // Never let a backfill/update of an older round overwrite the current report pointer.
        } else if (sameRound) {
          this.db
            .prepare(
              `UPDATE reports SET id = ?, summary = ?, content_json = ?, repository_json = ?, generated_by = ?, updated_at = ?
               WHERE task_id = ?`,
            )
            .run(reportId, input.summary, content, repositoryJson, input.generatedBy, ts, input.taskId);
        } else {
          this.db
            .prepare(
              `UPDATE reports SET id = ?, round = ?, summary = ?, content_json = ?, repository_json = ?, generated_by = ?,
                 created_at = ?, updated_at = ? WHERE task_id = ?`,
            )
            .run(reportId, round, input.summary, content, repositoryJson, input.generatedBy, createdAt, ts, input.taskId);
        }
      } else {
        this.db
          .prepare(
            `INSERT INTO reports (id, task_id, tenant_id, round, summary, content_json, repository_json, generated_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            reportId,
            input.taskId,
            input.tenantId,
            round,
            input.summary,
            content,
            repositoryJson,
            input.generatedBy,
            createdAt,
            ts,
          );
      }
    });
    return this.getReportByTask(input.taskId, round)!;
  }

  getReportByTask(taskId: string, round?: number): ReportView | null {
    if (round !== undefined) {
      const row = this.db
        .prepare("SELECT * FROM report_revisions WHERE task_id = ? AND round = ?")
        .get(taskId, round) as Row | undefined;
      return row ? mapReport(row) : null;
    }
    const row = this.db.prepare("SELECT * FROM reports WHERE task_id = ?").get(taskId) as Row | undefined;
    return row ? mapReport(row) : null;
  }

  getReportHistory(taskId: string): ReportView[] {
    const rows = this.db
      .prepare("SELECT * FROM report_revisions WHERE task_id = ? ORDER BY round ASC")
      .all(taskId) as Row[];
    return rows.map(mapReport);
  }

  // ---------------------------------------------------------------- audit/alerts/backups
  appendAudit(input: {
    tenantId: string | null;
    userId: string | null;
    username: string | null;
    action: string;
    resourceType: string;
    resourceId: string | null;
    detail?: unknown;
    ip?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO audit_logs (tenant_id, user_id, username, action, resource_type, resource_id, detail_json, ip, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.tenantId,
        input.userId,
        input.username,
        input.action,
        input.resourceType,
        input.resourceId,
        input.detail === undefined ? null : JSON.stringify(input.detail),
        input.ip ?? null,
        Date.now(),
      );
  }

  listAudit(options: { tenantId?: string | null; limit?: number; action?: string | null } = {}): AuditLogView[] {
    const where: string[] = [];
    const values: unknown[] = [];
    if (options.tenantId) {
      where.push("tenant_id = ?");
      values.push(options.tenantId);
    }
    if (options.action) {
      where.push("action = ?");
      values.push(options.action);
    }
    values.push(options.limit ?? 300);
    const rows = this.db
      .prepare(
        `SELECT * FROM audit_logs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`,
      )
      .all(...(values as never[])) as Row[];
    return rows.map((row) => ({
      id: n(row.id),
      tenantId: typeof row.tenant_id === "string" ? row.tenant_id : null,
      userId: typeof row.user_id === "string" ? row.user_id : null,
      username: typeof row.username === "string" ? row.username : null,
      action: s(row.action),
      resourceType: s(row.resource_type),
      resourceId: typeof row.resource_id === "string" ? row.resource_id : null,
      detail: jsonParse<Record<string, unknown> | null>(row.detail_json as string | null, null),
      ip: typeof row.ip === "string" ? row.ip : null,
      createdAt: n(row.created_at),
    }));
  }

  createAlert(input: {
    id: string;
    severity: AlertView["severity"];
    source: string;
    message: string;
    payload?: Record<string, unknown> | null;
  }): AlertView {
    const existing = this.db
      .prepare("SELECT * FROM alerts WHERE source = ? AND message = ? AND status = 'open' LIMIT 1")
      .get(input.source, input.message) as Row | undefined;
    if (existing) return this.mapAlert(existing);
    const ts = Date.now();
    this.db
      .prepare(
        "INSERT INTO alerts (id, severity, source, message, payload_json, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)",
      )
      .run(
        input.id,
        input.severity,
        input.source,
        input.message,
        input.payload ? JSON.stringify(input.payload) : null,
        ts,
      );
    return this.mapAlert(this.db.prepare("SELECT * FROM alerts WHERE id = ?").get(input.id) as Row);
  }

  private mapAlert(row: Row): AlertView {
    return {
      id: s(row.id),
      severity: s(row.severity) as AlertView["severity"],
      source: s(row.source),
      message: s(row.message),
      payload: jsonParse<Record<string, unknown> | null>(row.payload_json as string | null, null),
      status: s(row.status) === "resolved" ? "resolved" : "open",
      createdAt: n(row.created_at),
      resolvedAt: ns(row.resolved_at),
    };
  }

  listAlerts(status?: "open" | "resolved" | null): AlertView[] {
    const rows = status
      ? (this.db.prepare("SELECT * FROM alerts WHERE status = ? ORDER BY created_at DESC LIMIT 300").all(status) as Row[])
      : (this.db.prepare("SELECT * FROM alerts ORDER BY created_at DESC LIMIT 300").all() as Row[]);
    return rows.map((row) => this.mapAlert(row));
  }

  resolveAlert(id: string): AlertView | null {
    this.db.prepare("UPDATE alerts SET status = 'resolved', resolved_at = ? WHERE id = ?").run(Date.now(), id);
    const row = this.db.prepare("SELECT * FROM alerts WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapAlert(row) : null;
  }

  recordBackup(input: { id: string; path: string; size: number; note: string | null }): void {
    this.db
      .prepare("INSERT INTO backups (id, path, size, note, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(input.id, input.path, input.size, input.note, Date.now());
  }

  listBackups(): Array<{ id: string; path: string; size: number; note: string | null; createdAt: number }> {
    const rows = this.db.prepare("SELECT * FROM backups ORDER BY created_at DESC LIMIT 100").all() as Row[];
    return rows.map((row) => ({
      id: s(row.id),
      path: s(row.path),
      size: n(row.size),
      note: typeof row.note === "string" ? row.note : null,
      createdAt: n(row.created_at),
    }));
  }

  backupDatabase(targetPath: string): void {
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    const escaped = targetPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}';`);
  }

  // ---------------------------------------------------------------- metrics helpers
  metrics(): Record<string, unknown> {
    const groupCount = (sql: string) => {
      const rows = this.db.prepare(sql).all() as Row[];
      const out: Record<string, number> = {};
      for (const row of rows) out[s(row.k)] = n(row.n);
      return out;
    };
    const taskRows = this.db.prepare("SELECT status, cleanup_json FROM tasks").all() as Row[];
    const awaitingConfirmation = taskRows.filter((row) => s(row.status) === "awaiting_confirmation").length;
    const confirmedTasks = taskRows.filter((row) => s(row.status) === "completed").length;
    const cleanupFailures = taskRows.filter((row) => parseStoredCleanup(row.cleanup_json).status === "failed").length;
    const cleanupFailedTasks = taskRows.filter(
      (row) => s(row.status) === "completed" && parseStoredCleanup(row.cleanup_json).status !== "completed",
    ).length;
    const totals = this.db
      .prepare(
        "SELECT COALESCE(SUM(supplement_count), 0) AS supplements, COALESCE(SUM(rerun_count), 0) AS reruns FROM tasks",
      )
      .get() as Row;
    return {
      tasksByStatus: groupCount("SELECT status AS k, COUNT(*) AS n FROM tasks GROUP BY status"),
      executionsByStatus: groupCount("SELECT status AS k, COUNT(*) AS n FROM executions GROUP BY status"),
      machinesByStatus: groupCount("SELECT status AS k, COUNT(*) AS n FROM machines GROUP BY status"),
      openAlerts: n(
        (this.db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE status = 'open'").get() as Row)?.n,
      ),
      activeExecutions: this.countActiveExecutions(),
      totalTasks: n((this.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as Row)?.n),
      totalExecutions: n((this.db.prepare("SELECT COUNT(*) AS n FROM executions").get() as Row)?.n),
      totalUsers: n((this.db.prepare("SELECT COUNT(*) AS n FROM users").get() as Row)?.n),
      totalAttachments: n((this.db.prepare("SELECT COUNT(*) AS n FROM attachments").get() as Row)?.n),
      awaitingConfirmation,
      confirmedTasks,
      totalSupplements: n(totals.supplements),
      totalReruns: n(totals.reruns),
      cleanupFailures,
      cleanupFailedTasks,
    };
  }

  cleanupOldData(cutoffMs: number): { tasks: number; attachments: number; audit: number } {
    return this.transaction(() => {
      const oldTaskRows = this.db
        .prepare("SELECT id FROM tasks WHERE status IN ('completed','failed','cancelled') AND finished_at IS NOT NULL AND finished_at < ?")
        .all(cutoffMs) as Row[];
      const taskIds = oldTaskRows.map((row) => s(row.id));
      let tasks = 0;
      let attachments = 0;
      for (const taskId of taskIds) {
        const attachmentRows = this.db.prepare("SELECT id FROM attachments WHERE task_id = ?").all(taskId) as Row[];
        attachments += attachmentRows.length;
        this.db.prepare("DELETE FROM attachments WHERE task_id = ?").run(taskId);
        this.db.prepare("DELETE FROM task_items WHERE task_id = ?").run(taskId);
        this.db.prepare("DELETE FROM report_revisions WHERE task_id = ?").run(taskId);
        this.db.prepare("DELETE FROM reports WHERE task_id = ?").run(taskId);
        this.db.prepare("DELETE FROM execution_events WHERE task_id = ?").run(taskId);
        this.db.prepare("DELETE FROM task_events WHERE task_id = ?").run(taskId);
        const execRows = this.db.prepare("SELECT id FROM executions WHERE task_id = ?").all(taskId) as Row[];
        for (const exec of execRows) {
          this.db.prepare("DELETE FROM agent_sessions WHERE execution_id = ?").run(s(exec.id));
        }
        this.db.prepare("DELETE FROM executions WHERE task_id = ?").run(taskId);
        this.db.prepare("DELETE FROM tasks WHERE id = ?").run(taskId);
        tasks += 1;
      }
      const auditResult = this.db.prepare("DELETE FROM audit_logs WHERE created_at < ?").run(cutoffMs);
      return { tasks, attachments, audit: Number(auditResult.changes ?? 0) };
    });
  }
}
