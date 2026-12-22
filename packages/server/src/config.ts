import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface AgentConfig {
  displayName: string;
  command: string;
  args: string[];
}

export interface RepositoryOptionConfig {
  url: string;
  branches: string[];
}

export interface DefaultUserConfig {
  username: string;
  password: string;
  displayName?: string;
  role?: "admin" | "member";
}

export interface PlatformConfig {
  host: string;
  port: number;
  hcPath: string;
  hcSession: string | null;
  hcSchemaPath: string;
  hcExpectedVersion: string;
  dataDir: string;
  dbPath: string;
  storageDir: string;
  backupDir: string;
  workspaceRoot: string;
  defaultAgent: string;
  agents: Record<string, AgentConfig>;
  maxAttachmentBytes: number;
  maxActiveExecutions: number;
  defaultExecutionTimeoutSec: number;
  maxAttempts: number;
  leaseSeconds: number;
  summaryMode: "agent" | "deterministic";
  summaryTimeoutSec: number;
  allowRegistration: boolean;
  seedAdmin: { username: string; password: string; displayName: string };
  repositoryOptions: RepositoryOptionConfig[];
  defaultUsers: DefaultUserConfig[];
  retentionDays: number;
  backupIntervalHours: number;
  schedulerIntervalMs: number;
  machineRefreshIntervalMs: number;
  alertCheckIntervalMs: number;
  maxTaskExecutionCount: number;
}

export const DEFAULT_CONFIG: PlatformConfig = {
  host: "127.0.0.1",
  port: 8790,
  hcPath: "hc",
  hcSession: null,
  hcSchemaPath: "hc-schema.json",
  hcExpectedVersion: "0.1.23",
  dataDir: "data",
  dbPath: "data/platform.db",
  storageDir: "data/objects",
  backupDir: "data/backups",
  workspaceRoot: ".herdr-issue-platform/workspaces",
  defaultAgent: "opencode",
  agents: {
    opencode: { displayName: "OpenCode", command: "opencode", args: [] },
    claude: { displayName: "Claude Code", command: "claude", args: [] },
    shell: { displayName: "Shell Agent", command: "sh", args: [] },
  },
  maxAttachmentBytes: 1024 * 1024 * 1024,
  maxActiveExecutions: 16,
  defaultExecutionTimeoutSec: 3600,
  maxAttempts: 2,
  leaseSeconds: 120,
  summaryMode: "agent",
  summaryTimeoutSec: 180,
  allowRegistration: true,
  seedAdmin: { username: "admin", password: "admin123", displayName: "平台管理员" },
  repositoryOptions: [],
  defaultUsers: [],
  retentionDays: 30,
  backupIntervalHours: 24,
  schedulerIntervalMs: 2000,
  machineRefreshIntervalMs: 30000,
  alertCheckIntervalMs: 15000,
  maxTaskExecutionCount: 6,
};

export interface LoadedConfig {
  config: PlatformConfig;
  file: string;
  created: boolean;
  projectRoot: string;
}

function normalizeRepositoryOptions(value: unknown): RepositoryOptionConfig[] {
  if (!Array.isArray(value)) return [];
  const out: RepositoryOptionConfig[] = [];
  const seenUrls = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const url = typeof record.url === "string" ? record.url.trim() : "";
    if (!url || seenUrls.has(url)) continue;
    seenUrls.add(url);
    const branches: string[] = [];
    if (Array.isArray(record.branches)) {
      for (const rawBranch of record.branches) {
        if (typeof rawBranch !== "string") continue;
        const branch = rawBranch.trim();
        if (branch && !branches.includes(branch)) branches.push(branch);
      }
    }
    out.push({ url, branches });
  }
  return out;
}

function normalizeDefaultUsers(value: unknown): DefaultUserConfig[] {
  if (!Array.isArray(value)) return [];
  const out: DefaultUserConfig[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const username = typeof record.username === "string" ? record.username.trim() : "";
    const password = typeof record.password === "string" ? record.password : "";
    if (!username || !password) continue;
    const displayName = typeof record.displayName === "string" ? record.displayName.trim() : undefined;
    const role = record.role === "admin" ? "admin" : "member";
    out.push({ username, password, ...(displayName ? { displayName } : {}), role });
  }
  return out;
}

function mergeDeep<T extends Record<string, unknown>>(base: T, override: Record<string, unknown>): T {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      base[key] &&
      typeof base[key] === "object" &&
      !Array.isArray(base[key])
    ) {
      out[key] = mergeDeep(base[key] as Record<string, unknown>, value as Record<string, unknown>);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out as T;
}

export function loadConfig(projectRoot: string): LoadedConfig {
  const file = process.env.PLATFORM_CONFIG
    ? path.resolve(process.env.PLATFORM_CONFIG)
    : path.join(projectRoot, "platform.config.json");
  let created = false;
  let raw: Record<string, unknown> = {};
  if (existsSync(file)) {
    raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } else {
    raw = {};
    if (!process.env.PLATFORM_CONFIG) {
      writeFileSync(file, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n", "utf8");
      created = true;
    }
  }
  let config = mergeDeep(
    DEFAULT_CONFIG as unknown as Record<string, unknown>,
    raw,
  ) as unknown as PlatformConfig;
  config.repositoryOptions = normalizeRepositoryOptions(
    (config as unknown as Record<string, unknown>).repositoryOptions,
  );
  config.defaultUsers = normalizeDefaultUsers(
    (config as unknown as Record<string, unknown>).defaultUsers,
  );

  // Environment overrides used by tests and smoke scripts.
  if (process.env.PLATFORM_PORT) config.port = Number(process.env.PLATFORM_PORT);
  if (process.env.PLATFORM_HOST) config.host = process.env.PLATFORM_HOST;
  if (process.env.PLATFORM_DB) config.dbPath = process.env.PLATFORM_DB;
  if (process.env.PLATFORM_DATA_DIR) config.dataDir = process.env.PLATFORM_DATA_DIR;
  if (process.env.PLATFORM_STORAGE_DIR) config.storageDir = process.env.PLATFORM_STORAGE_DIR;
  if (process.env.PLATFORM_BACKUP_DIR) config.backupDir = process.env.PLATFORM_BACKUP_DIR;
  if (process.env.PLATFORM_HC_PATH) config.hcPath = process.env.PLATFORM_HC_PATH;
  if (process.env.PLATFORM_SUMMARY_MODE) {
    config.summaryMode = process.env.PLATFORM_SUMMARY_MODE === "deterministic" ? "deterministic" : "agent";
  }
  if (process.env.PLATFORM_DEFAULT_AGENT) config.defaultAgent = process.env.PLATFORM_DEFAULT_AGENT;
  if (process.env.PLATFORM_ADMIN_PASSWORD) config.seedAdmin.password = process.env.PLATFORM_ADMIN_PASSWORD;
  if (process.env.PLATFORM_ALLOW_REGISTRATION) config.allowRegistration = process.env.PLATFORM_ALLOW_REGISTRATION === "1";

  const resolvePath = (value: string) => (path.isAbsolute(value) ? value : path.join(projectRoot, value));
  config.dataDir = resolvePath(config.dataDir);
  config.dbPath = resolvePath(config.dbPath);
  config.storageDir = resolvePath(config.storageDir);
  config.backupDir = resolvePath(config.backupDir);
  config.hcSchemaPath = resolvePath(config.hcSchemaPath);

  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(config.storageDir, { recursive: true });
  mkdirSync(config.backupDir, { recursive: true });
  mkdirSync(path.dirname(config.dbPath), { recursive: true });

  return { config, file, created, projectRoot };
}
