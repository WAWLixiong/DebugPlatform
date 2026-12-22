export type TaskStatus =
  | "draft"
  | "queued"
  | "planning"
  | "running"
  | "waiting_for_user"
  | "aggregating"
  | "awaiting_confirmation"
  | "completed"
  | "failed"
  | "cancelled";

export type ExecutionStatus =
  | "pending"
  | "scheduled"
  | "starting"
  | "running"
  | "waiting_for_user"
  | "completed"
  | "failed"
  | "cancelled"
  | "retrying";

export type AgentStatus = "working" | "idle" | "done" | "blocked" | "error" | "unknown";

export type MachineStatus = "online" | "offline" | "maintenance";

export type ExecutionType = "log" | "image" | "code" | "validation" | "summary";

export type AgentType = "opencode" | "claude" | "shell";

export type HcAgentStatus = "working" | "idle" | "done" | "blocked" | "error";

export interface HcStatus {
  state: HcAgentStatus | string;
  app?: string;
  kind?: string | null;
  msg?: string;
  progress?: number | null;
  title?: string;
}

export interface HcMachineView {
  name: string;
  host: string;
  id: string;
  target: string;
  version: string;
  state: string;
  why?: string | null;
  session?: string | null;
  since_ms?: number | null;
  via?: boolean;
  temporary?: boolean;
  keeps_running_after_logout?: boolean | null;
  logout_linger_user?: string | null;
}

export interface HcTerminal {
  address: string;
  name?: string | null;
  labels?: Record<string, string>;
  argv?: string[];
  cwd?: string;
  state?: string;
  status?: HcStatus | string | null;
  turn?: number;
  exit_code?: number | null;
  signal?: number | null;
  reason?: string | null;
  pid?: number | null;
  title?: string;
  cols?: number;
  rows?: number;
  finished_ms?: number | null;
  created_ms?: number;
  template?: string | null;
  first_message?: { sent: boolean; reason?: string | null } | null;
}

export interface MachineCapabilities {
  os?: "windows" | "linux" | "darwin" | string;
  arch?: string;
  home?: string;
  node?: string | null;
  git?: string | null;
  shell?: string | null;
  agents?: Record<string, boolean>;
  labels?: string[];
  [key: string]: unknown;
}

export interface MachineView {
  id: string;
  hcName: string | null;
  displayName: string;
  status: MachineStatus;
  hcState: string;
  hcVersion: string | null;
  host: string | null;
  capabilities: MachineCapabilities;
  agentTypes: string[];
  maxConcurrent: number;
  enabled: boolean;
  activeCount: number;
  lastSeenAt: number | null;
  lastHealthAt: number | null;
  healthError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TaskItemView {
  id: string;
  taskId: string;
  category: string;
  content: Record<string, unknown>;
}

export interface AttachmentView {
  id: string;
  taskId: string | null;
  filename: string;
  contentType: string;
  size: number;
  checksum: string;
  scanStatus: string;
  scanDetail: string | null;
  createdAt: number;
}

export interface RepositorySpec {
  url: string;
  branch?: string | null;
  commit?: string | null;
}

export interface ResolvedRepository {
  url: string;
  branch: string | null;
  commit: string | null;
  path: string;
}

export function getTaskRepositories(task: {
  repository?: RepositorySpec | null;
  repositories?: RepositorySpec[] | null;
}): RepositorySpec[] {
  if (Array.isArray(task.repositories) && task.repositories.length > 0) return task.repositories;
  if (task.repository) return [task.repository];
  return [];
}

export type TaskCleanupStatus = "not_started" | "completed" | "failed";

export interface TaskCleanupWorkspaceView {
  machineId: string;
  machineName: string;
  hcName: string | null;
  path: string;
  status: "removed" | "failed" | "skipped";
  error?: string | null;
}

export interface TaskCleanupView {
  status: TaskCleanupStatus;
  attempts: number;
  lastAttemptAt: number | null;
  cleanedAt: number | null;
  releasedLeases: number;
  sessionsClosed: number;
  terminalsFound: number;
  terminalsRemoved: number;
  workspaces: TaskCleanupWorkspaceView[];
  errors: string[];
}

export function defaultTaskCleanup(): TaskCleanupView {
  return {
    status: "not_started",
    attempts: 0,
    lastAttemptAt: null,
    cleanedAt: null,
    releasedLeases: 0,
    sessionsClosed: 0,
    terminalsFound: 0,
    terminalsRemoved: 0,
    workspaces: [],
    errors: [],
  };
}

export interface TaskRoundStat {
  round: number;
  status: string;
  startedAt: number | null;
  reportAt: number | null;
  completedAt: number | null;
  durationSeconds: number | null;
  executionCount: number;
  completedExecutions: number;
  failedExecutions: number;
  totalAttempts: number;
  supplementCount: number;
  rerunTriggered: boolean;
  reportId: string | null;
  generatedBy: string | null;
}

export interface TaskTelemetryMark {
  at: number;
  type: string;
  round: number;
  source: "task" | "execution";
  executionId: string | null;
  payload: Record<string, unknown> | null;
}

export interface TaskTelemetryView {
  computedAt: number;
  currentRound: number;
  totalRounds: number;
  supplementCount: number;
  rerunCount: number;
  firstReportAt: number | null;
  confirmedAt: number | null;
  totalSeconds: number | null;
  elapsedSeconds: number | null;
  timeToFirstReportSeconds: number | null;
  timeToConfirmSeconds: number | null;
  currentRoundSeconds: number | null;
  cleanupStatus: TaskCleanupStatus;
  cleanupAttempts: number;
  cleanupErrors: string[];
  reportCount: number;
  eventCounts: Record<string, number>;
  roundStats: TaskRoundStat[];
  marks: TaskTelemetryMark[];
}

export interface TaskView {
  id: string;
  tenantId: string;
  title: string;
  description: string;
  /** Problem occurrence time (ISO 8601). Required for newly created tasks. */
  occurredAt: string | null;
  /** Optional ROM/build version where the problem occurred. */
  romVersion: string | null;
  /** Optional per-task execution timeout override in seconds; null uses platform default. */
  executionTimeoutSeconds: number | null;
  status: TaskStatus;
  createdBy: string;
  createdByName?: string;
  repository: RepositorySpec | null;
  repositories: RepositorySpec[];
  error: string | null;
  idempotencyKey: string | null;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  currentRound: number;
  supplementCount: number;
  rerunCount: number;
  firstReportAt: number | null;
  confirmedAt: number | null;
  confirmedBy: string | null;
  cleanup: TaskCleanupView;
  telemetry: TaskTelemetryView | null;
  items?: TaskItemView[];
  attachments?: AttachmentView[];
}

export interface ExecutionEventView {
  id: number;
  executionId: string;
  taskId: string;
  eventType: string;
  payload: Record<string, unknown> | null;
  createdAt: number;
}

export interface AgentSessionView {
  id: string;
  executionId: string;
  taskId: string;
  tenantId: string;
  agentType: string;
  terminalAddress: string;
  interactionMode: string;
  agentStatus: AgentStatus;
  processState: string | null;
  exitCode: number | null;
  controllerUserId: string | null;
  controllerName: string | null;
  controlExpiresAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ExecutionView {
  id: string;
  taskId: string;
  tenantId: string;
  machineId: string | null;
  machineName?: string | null;
  executionType: ExecutionType | string;
  agentType: string;
  status: ExecutionStatus;
  round: number;
  workspace: string | null;
  terminalAddress: string | null;
  attempt: number;
  maxAttempts: number;
  prompt: string | null;
  requirements: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  timeoutSeconds: number;
  startedAt: number | null;
  finishedAt: number | null;
  exitCode: number | null;
  error: string | null;
  schedulerReason: string | null;
  result: ExecutionResult | null;
  resultValid: boolean | null;
  createdAt: number;
  updatedAt: number;
  session?: AgentSessionView | null;
}

export interface EvidenceItem {
  source: string;
  location?: string;
  excerpt?: string;
  executionId?: string;
}

export interface Finding {
  title: string;
  description?: string;
  evidence: EvidenceItem[];
  confidence: number;
  kind?: "fact" | "inference" | "unverified";
}

export interface ExecutionResult {
  summary: string;
  findings: Finding[];
  unknowns: string[];
  next_steps: string[];
  facts?: string[];
  inferences?: string[];
  evidence?: EvidenceItem[];
}

export interface ReportView {
  id: string;
  taskId: string;
  tenantId: string;
  round: number;
  summary: string;
  findings: Finding[];
  facts: string[];
  inferences: string[];
  unknowns: string[];
  nextSteps: string[];
  evidence: EvidenceItem[];
  executionResults: Array<{
    executionId: string;
    executionType: string;
    machine: string | null;
    status: string;
    result: ExecutionResult | null;
    error: string | null;
  }>;
  repository: RepositorySpec | null;
  repositories: RepositorySpec[];
  generatedBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface AuditLogView {
  id: number;
  tenantId: string | null;
  userId: string | null;
  username: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  detail: Record<string, unknown> | null;
  ip: string | null;
  createdAt: number;
}

export interface AlertView {
  id: string;
  severity: "info" | "warning" | "critical";
  source: string;
  message: string;
  payload: Record<string, unknown> | null;
  status: "open" | "resolved";
  createdAt: number;
  resolvedAt: number | null;
}

export interface UserView {
  id: string;
  tenantId: string;
  username: string;
  displayName: string;
  role: "admin" | "member";
  enabled: boolean;
  createdAt: number;
}

export interface PlatformEvent {
  type: string;
  ts: number;
  taskId?: string;
  executionId?: string;
  payload?: Record<string, unknown>;
}

export interface HcRunResult extends HcTerminal {
  output?: string | null;
}

export const TASK_TERMINAL_STATUSES: TaskStatus[] = ["completed", "failed", "cancelled"];
export const EXECUTION_ACTIVE_STATUSES: ExecutionStatus[] = [
  "pending",
  "scheduled",
  "starting",
  "running",
  "waiting_for_user",
  "retrying",
];
