import type {
  AttachmentView,
  ExecutionView,
  ReportView,
  RepositorySpec,
  TaskCleanupView,
  TaskItemView,
  TaskRoundStat,
  TaskStatus,
  TaskTelemetryMark,
  TaskTelemetryView,
  TaskView,
} from "@platform/shared";
import { defaultTaskCleanup } from "@platform/shared";
import { assertCanAccessTask, type AuthService, type RequestActor } from "../auth.ts";
import type { EventBus } from "../bus.ts";
import type { PlatformConfig } from "../config.ts";
import { log } from "../log.ts";
import type { PlatformStore } from "../store.ts";
import { errorMessage, HttpError, uuid } from "../util.ts";
import type { ExecutionService } from "./execution_service.ts";
import { planExecutions, validateRepositories, validateRepository } from "./planner.ts";
import type { ReportService } from "./report_service.ts";

const ACTIVE_ANALYSIS_STATUSES = ["pending", "scheduled", "starting", "running", "retrying"];
const ACTIVE_EXECUTION_STATUSES = [
  "pending",
  "scheduled",
  "starting",
  "running",
  "waiting_for_user",
  "retrying",
];
const TERMINAL_TASK_STATUSES: TaskStatus[] = ["completed", "failed", "cancelled"];
const TELEMETRY_NOISE_EVENTS = new Set([
  "agent_status",
  "hc_turn",
  "hc_title",
  "hc_created",
  "hc_restarted",
]);

export interface TaskDetail {
  task: TaskView;
  executions: ExecutionView[];
  report: ReportView | null;
  reportHistory: ReportView[];
  events: ReturnType<PlatformStore["listTaskEvents"]>;
  telemetry: TaskTelemetryView;
}

export interface RerunTaskInput extends CreateTaskInput {
  supplement?: unknown;
  text?: unknown;
  content?: unknown;
  agentType?: unknown;
  agent_type?: unknown;
}

export interface CreateTaskInput {
  title?: unknown;
  description?: unknown;
  occurredAt?: unknown;
  occurred_at?: unknown;
  romVersion?: unknown;
  rom_version?: unknown;
  executionTimeoutSeconds?: unknown;
  execution_timeout_seconds?: unknown;
  executionTimeoutSec?: unknown;
  execution_timeout_sec?: unknown;
  items?: unknown;
  attachmentIds?: unknown;
  attachment_ids?: unknown;
  repositories?: unknown;
  repository?: unknown;
  idempotencyKey?: unknown;
  idempotency_key?: unknown;
}

export interface TaskServiceDeps {
  store: PlatformStore;
  config: PlatformConfig;
  bus: EventBus;
  auth: AuthService;
  executions: ExecutionService;
  reports: ReportService;
}

function normalizeItems(raw: unknown): Array<{ category: string; content: Record<string, unknown> }> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, "items 必须是数组");
  if (raw.length > 50) throw new HttpError(400, "items 最多 50 项");
  const out: Array<{ category: string; content: Record<string, unknown> }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new HttpError(400, "items 的每一项必须是对象");
    }
    const record = entry as Record<string, unknown>;
    const category = typeof record.category === "string" && record.category.trim()
      ? record.category.trim().slice(0, 64)
      : "general";
    let content: Record<string, unknown>;
    if (typeof record.content === "string") {
      content = { description: record.content.trim().slice(0, 4000) };
    } else if (record.content && typeof record.content === "object" && !Array.isArray(record.content)) {
      content = record.content as Record<string, unknown>;
    } else if (typeof record.description === "string") {
      content = { description: record.description.trim().slice(0, 4000) };
    } else {
      content = {};
    }
    if (JSON.stringify(content).length > 16_000) throw new HttpError(400, "items 单项内容过长");
    out.push({ category, content });
  }
  return out;
}

function normalizeAttachmentIds(input: CreateTaskInput): string[] {
  const raw = input.attachmentIds ?? input.attachment_ids ?? [];
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, "attachment_ids 必须是数组");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || !value.trim()) throw new HttpError(400, "attachment_ids 含非法条目");
    const id = value.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  if (out.length > 50) throw new HttpError(400, "附件数量过多（最多 50 个）");
  return out;
}

function resolveRepositoriesInput(source: { repository?: unknown; repositories?: unknown }): RepositorySpec[] {
  if (source.repositories !== undefined) return validateRepositories(source.repositories);
  const single = validateRepository(source.repository);
  return single ? [single] : [];
}

function roundSeconds(ms: number): number {
  return Math.max(0, Math.round(ms / 100) / 10);
}

function numericPayload(payload: Record<string, unknown> | null, key: string): number | null {
  const value = payload?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeOccurredAt(raw: unknown, required: boolean): string | null {
  if (raw === null || raw === undefined || (typeof raw === "string" && !raw.trim())) {
    if (required) throw new HttpError(400, "问题发生时间点不能为空");
    return null;
  }
  if (typeof raw !== "string") throw new HttpError(400, "问题发生时间点格式不正确");
  const text = raw.trim();
  if (text.length > 64) throw new HttpError(400, "问题发生时间点格式不正确");
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw new HttpError(400, "问题发生时间点格式不正确（需为 ISO 8601 时间）");
  return new Date(ms).toISOString();
}

function normalizeRomVersion(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") throw new HttpError(400, "ROM 版本格式不正确");
  const text = raw.trim();
  if (!text) return null;
  if (text.length > 120) throw new HttpError(400, "ROM 版本过长（最多 120 字符）");
  if (/[\r\n\0]/.test(text)) throw new HttpError(400, "ROM 版本含非法字符");
  return text;
}

function normalizeExecutionTimeoutSeconds(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "string" && !raw.trim()) return null;
  const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new HttpError(400, "运行执行时长必须是整数秒");
  }
  if (value < 1 || value > 86400) {
    throw new HttpError(400, "运行执行时长需在 1 到 86400 秒之间");
  }
  return value;
}

function resolveExecutionTimeoutInput(source: {
  executionTimeoutSeconds?: unknown;
  execution_timeout_seconds?: unknown;
  executionTimeoutSec?: unknown;
  execution_timeout_sec?: unknown;
}): unknown {
  for (const raw of [
    source.executionTimeoutSeconds,
    source.execution_timeout_seconds,
    source.executionTimeoutSec,
    source.execution_timeout_sec,
  ]) {
    if (raw !== undefined) return raw;
  }
  return undefined;
}

function normalizeSupplementText(input: RerunTaskInput): string {
  for (const raw of [input.supplement, input.description, input.text, input.content]) {
    if (typeof raw === "string" && raw.trim()) {
      const text = raw.trim();
      if (text.length > 20_000) throw new HttpError(400, "补充信息过长（最多 20000 字符）");
      return text;
    }
  }
  return "";
}

export class TaskService {
  private readonly store: PlatformStore;
  private readonly config: PlatformConfig;
  private readonly bus: EventBus;
  private readonly auth: AuthService;
  private readonly executions: ExecutionService;
  private readonly reports: ReportService;
  kickScheduler: (() => void) | null = null;

  constructor(deps: TaskServiceDeps) {
    this.store = deps.store;
    this.config = deps.config;
    this.bus = deps.bus;
    this.auth = deps.auth;
    this.executions = deps.executions;
    this.reports = deps.reports;
  }

  private publishTask(taskId: string): void {
    const task = this.store.getTask(taskId);
    this.bus.publish({ type: "task.updated", ts: Date.now(), taskId, payload: { task } });
  }

  private event(taskId: string, eventType: string, payload?: unknown): void {
    this.store.appendTaskEvent(taskId, eventType, payload);
    this.bus.publish({
      type: "task.event",
      ts: Date.now(),
      taskId,
      payload: { eventType, payload: payload ?? null },
    });
  }

  private kick(): void {
    try {
      this.kickScheduler?.();
    } catch (error) {
      log.warn(`触发调度器失败：${errorMessage(error)}`);
    }
  }

  detailFor(task: TaskView): TaskDetail {
    const telemetry = this.buildTelemetry(task);
    const taskWithTelemetry: TaskView = { ...task, telemetry };
    return {
      task: taskWithTelemetry,
      executions: this.store.listExecutionsByTask(task.id),
      report: this.store.getReportByTask(task.id),
      reportHistory: this.store.getReportHistory(task.id),
      events: this.store.listTaskEvents(task.id),
      telemetry,
    };
  }

  buildTelemetry(task: TaskView): TaskTelemetryView {
    const now = Date.now();
    const executions = this.store.listExecutionsByTask(task.id);
    const reportHistory = this.store.getReportHistory(task.id);
    const events = this.store.listTaskEvents(task.id, 100_000);
    const items = this.store.listTaskItems(task.id);
    const currentRound = Math.max(1, Math.floor(task.currentRound ?? 1));
    const executionById = new Map(executions.map((exec) => [exec.id, exec]));

    let totalRounds = currentRound;
    for (const exec of executions) totalRounds = Math.max(totalRounds, Math.max(1, Math.floor(exec.round ?? 1)));
    for (const report of reportHistory) totalRounds = Math.max(totalRounds, Math.max(1, Math.floor(report.round ?? 1)));
    for (const item of items) {
      const r = numericPayload(item.content, "round");
      if (r !== null) totalRounds = Math.max(totalRounds, Math.floor(r));
    }
    for (const ev of events) {
      const r = numericPayload(ev.payload, "round");
      if (r !== null) totalRounds = Math.max(totalRounds, Math.floor(r));
    }

    const eventCounts: Record<string, number> = {};
    for (const ev of events) eventCounts[ev.eventType] = (eventCounts[ev.eventType] ?? 0) + 1;

    const roundStarts = new Map<number, number>();
    const considerStart = (round: number, at: number | null | undefined) => {
      if (at === null || at === undefined || !Number.isFinite(at)) return;
      const existing = roundStarts.get(round);
      if (existing === undefined || at < existing) roundStarts.set(round, at);
    };
    if (task.startedAt !== null) considerStart(1, task.startedAt);
    for (const exec of executions) considerStart(Math.max(1, Math.floor(exec.round ?? 1)), exec.createdAt);
    for (const report of reportHistory) considerStart(Math.max(1, Math.floor(report.round ?? 1)), report.createdAt);
    for (const ev of events) {
      if (
        ev.eventType === "task.started" ||
        ev.eventType === "task.supplement_added" ||
        ev.eventType === "task.rerun_requested" ||
        ev.eventType === "task.rerun_started"
      ) {
        const r = numericPayload(ev.payload, "round");
        if (r !== null) considerStart(Math.max(1, Math.floor(r)), ev.createdAt);
      }
    }

    const inferRound = (at: number): number => {
      let result = 1;
      for (const [round, startedAt] of roundStarts) {
        if (round > result && startedAt <= at) result = round;
      }
      return result;
    };

    const marks: TaskTelemetryMark[] = [];
    for (const ev of events) {
      if (ev.eventType === "task.telemetry" || TELEMETRY_NOISE_EVENTS.has(ev.eventType)) continue;
      const payloadRound = numericPayload(ev.payload, "round");
      const execRound = ev.executionId ? Math.max(1, Math.floor(executionById.get(ev.executionId)?.round ?? 1)) : null;
      marks.push({
        at: ev.createdAt,
        type: ev.eventType,
        round: payloadRound !== null ? Math.floor(payloadRound) : (execRound ?? inferRound(ev.createdAt)),
        source: ev.source,
        executionId: ev.executionId,
        payload: ev.payload,
      });
    }

    const reportByRound = new Map(reportHistory.map((report) => [Math.max(1, Math.floor(report.round ?? 1)), report]));
    const supplementByRound = new Map<number, number>();
    for (const ev of events) {
      if (ev.eventType !== "task.supplement_added") continue;
      const r = numericPayload(ev.payload, "round") ?? 1;
      supplementByRound.set(r, (supplementByRound.get(r) ?? 0) + 1);
    }
    const itemSupplementByRound = new Map<number, number>();
    for (const item of items) {
      if (item.category !== "supplement") continue;
      const r = numericPayload(item.content, "round") ?? 1;
      itemSupplementByRound.set(r, (itemSupplementByRound.get(r) ?? 0) + 1);
    }

    const roundStats: TaskRoundStat[] = [];
    for (let round = 1; round <= totalRounds; round += 1) {
      const roundExecs = executions.filter((exec) => Math.max(1, Math.floor(exec.round ?? 1)) === round);
      const report = reportByRound.get(round) ?? null;
      const startedAt = roundStarts.get(round) ?? null;
      const reportAt = report?.createdAt ?? null;
      let completedAt: number | null = null;
      if (round < currentRound) {
        const rerunEvents = events.filter(
          (ev) =>
            ev.source === "task" &&
            (ev.eventType === "task.rerun_requested" ||
              ev.eventType === "task.rerun_started" ||
              ev.eventType === "task.supplement_added") &&
            numericPayload(ev.payload, "round") === round + 1,
        );
        if (rerunEvents.length > 0) completedAt = rerunEvents[0]!.createdAt;
        else {
          const finished = roundExecs
            .map((exec) => exec.finishedAt)
            .filter((value): value is number => typeof value === "number");
          if (finished.length > 0) completedAt = Math.max(...finished);
        }
      } else if (task.confirmedAt !== null) {
        completedAt = task.confirmedAt;
      } else if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
        completedAt = task.finishedAt;
      }
      let endAt: number | null = completedAt;
      if (endAt === null) {
        if (round < currentRound) endAt = reportAt;
        else if (task.status !== "awaiting_confirmation") endAt = now;
        else endAt = reportAt;
      }
      const durationSeconds =
        startedAt !== null && endAt !== null ? roundSeconds(endAt - startedAt) : null;
      roundStats.push({
        round,
        status: round < currentRound ? "superseded" : task.status,
        startedAt,
        reportAt,
        completedAt,
        durationSeconds,
        executionCount: roundExecs.length,
        completedExecutions: roundExecs.filter((exec) => exec.status === "completed").length,
        failedExecutions: roundExecs.filter((exec) => exec.status === "failed").length,
        totalAttempts: roundExecs.reduce((sum, exec) => sum + (exec.attempt ?? 0), 0),
        supplementCount: Math.max(
          supplementByRound.get(round) ?? 0,
          itemSupplementByRound.get(round) ?? 0,
        ),
        rerunTriggered: round < totalRounds,
        reportId: report?.id ?? null,
        generatedBy: report?.generatedBy ?? null,
      });
    }

    const firstReportAt = task.firstReportAt ?? reportHistory[0]?.createdAt ?? null;
    const confirmedAt = task.confirmedAt ?? null;
    const startAt = task.startedAt;
    const currentReport = reportByRound.get(currentRound) ?? null;
    const currentRoundStart = roundStarts.get(currentRound) ?? startAt;
    const currentRoundEnd =
      task.status === "awaiting_confirmation"
        ? (currentReport?.createdAt ?? now)
        : (task.confirmedAt ?? task.finishedAt ?? now);
    const cleanup = task.cleanup ?? defaultTaskCleanup();
    return {
      computedAt: now,
      currentRound,
      totalRounds,
      supplementCount: task.supplementCount ?? 0,
      rerunCount: task.rerunCount ?? 0,
      firstReportAt,
      confirmedAt,
      totalSeconds:
        startAt !== null && task.finishedAt !== null ? roundSeconds(task.finishedAt - startAt) : null,
      elapsedSeconds:
        startAt !== null ? roundSeconds((task.finishedAt ?? now) - startAt) : null,
      timeToFirstReportSeconds:
        startAt !== null && firstReportAt !== null ? roundSeconds(firstReportAt - startAt) : null,
      timeToConfirmSeconds:
        startAt !== null && confirmedAt !== null ? roundSeconds(confirmedAt - startAt) : null,
      currentRoundSeconds:
        currentRoundStart !== null ? roundSeconds(currentRoundEnd - currentRoundStart) : null,
      cleanupStatus: cleanup.status,
      cleanupAttempts: cleanup.attempts,
      cleanupErrors: cleanup.errors,
      reportCount: reportHistory.length,
      eventCounts,
      roundStats,
      marks,
    };
  }

  refreshTelemetry(taskId: string, options: { emitEvent?: boolean } = {}): TaskTelemetryView | null {
    let task = this.store.getTask(taskId);
    if (!task) return null;
    let telemetry = this.buildTelemetry(task);
    if (options.emitEvent) {
      this.event(taskId, "task.telemetry", {
        round: telemetry.currentRound,
        totalRounds: telemetry.totalRounds,
        supplementCount: telemetry.supplementCount,
        rerunCount: telemetry.rerunCount,
        reportCount: telemetry.reportCount,
        cleanupStatus: telemetry.cleanupStatus,
        elapsedSeconds: telemetry.elapsedSeconds,
        currentRoundSeconds: telemetry.currentRoundSeconds,
        totalSeconds: telemetry.totalSeconds,
        firstReportAt: telemetry.firstReportAt,
        confirmedAt: telemetry.confirmedAt,
      });
      task = this.store.getTask(taskId) ?? task;
      telemetry = this.buildTelemetry(task);
    }
    this.store.updateTask(taskId, { telemetry });
    return telemetry;
  }

  create(actor: RequestActor, input: CreateTaskInput): { task: TaskView; created: boolean } {
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title) throw new HttpError(400, "问题标题不能为空");
    if (title.length > 200) throw new HttpError(400, "问题标题过长（最多 200 字符）");
    const description = typeof input.description === "string" ? input.description.trim() : "";
    if (description.length > 20_000) throw new HttpError(400, "问题描述过长（最多 20000 字符）");
    const occurredAt = normalizeOccurredAt(input.occurredAt ?? input.occurred_at, true)!;
    const romVersion = normalizeRomVersion(input.romVersion ?? input.rom_version);
    const executionTimeoutSeconds = normalizeExecutionTimeoutSeconds(
      resolveExecutionTimeoutInput(input),
    );
    const rawKey = input.idempotencyKey ?? input.idempotency_key;
    const idempotencyKey =
      typeof rawKey === "string" && rawKey.trim() ? rawKey.trim().slice(0, 200) : null;
    if (idempotencyKey) {
      const existing = this.store.findTaskByIdempotency(actor.user.tenantId, idempotencyKey);
      if (existing) return { task: existing, created: false };
    }
    const items = normalizeItems(input.items);
    const attachmentIds = normalizeAttachmentIds(input);
    for (const id of attachmentIds) {
      const attachment = this.store.getAttachment(id);
      if (!attachment || attachment.tenantId !== actor.user.tenantId) {
        throw new HttpError(400, `附件不存在：${id}`);
      }
      if (attachment.taskId) throw new HttpError(409, `附件已被其他任务使用：${id}`);
    }
    const repositories = resolveRepositoriesInput(input);
    const taskId = uuid();
    let task: TaskView;
    try {
      task = this.store.createTask({
        id: taskId,
        tenantId: actor.user.tenantId,
        title,
        description,
        occurredAt,
        romVersion,
        executionTimeoutSeconds,
        status: "draft",
        createdBy: actor.user.id,
        repositories,
        idempotencyKey,
        items: items.map((item) => ({ id: uuid(), category: item.category, content: item.content })),
        attachmentIds,
      });
    } catch (error) {
      const message = errorMessage(error);
      if (/UNIQUE constraint failed/i.test(message) && idempotencyKey) {
        const existing = this.store.findTaskByIdempotency(actor.user.tenantId, idempotencyKey);
        if (existing) return { task: existing, created: false };
      }
      throw new HttpError(400, message);
    }
    this.auth.audit(actor, "task.create", "task", task.id, {
      title: task.title,
      attachments: attachmentIds.length,
      hasRepository: repositories.length > 0,
      repositoryCount: repositories.length,
      occurredAt,
      romVersion,
      executionTimeoutSeconds,
    });
    this.event(task.id, "task.created", { by: actor.user.username, title: task.title });
    this.publishTask(task.id);
    return { task: this.store.getTask(task.id, true) ?? task, created: true };
  }

  list(actor: RequestActor): TaskView[] {
    if (actor.user.role === "admin") {
      return this.store.listTasks({ tenantId: actor.user.tenantId });
    }
    return this.store.listTasks({ tenantId: actor.user.tenantId, createdBy: actor.user.id });
  }

  getDetail(actor: RequestActor, taskId: string): TaskDetail {
    const task = this.store.getTask(taskId, true);
    assertCanAccessTask(actor.user, task);
    return this.detailFor(task);
  }

  updateDraft(actor: RequestActor, taskId: string, patch: Record<string, unknown>): TaskDetail {
    const task = this.store.getTask(taskId, true);
    assertCanAccessTask(actor.user, task);
    if (task.status !== "draft" && task.status !== "cancelled") {
      throw new HttpError(409, "只有草稿或已取消状态的任务可以修改");
    }
    const update: Record<string, unknown> = {};
    const changedFields: string[] = [];
    if (patch.title !== undefined) {
      const title = typeof patch.title === "string" ? patch.title.trim() : "";
      if (!title) throw new HttpError(400, "问题标题不能为空");
      if (title.length > 200) throw new HttpError(400, "问题标题过长（最多 200 字符）");
      update.title = title;
      changedFields.push("title");
    }
    if (patch.description !== undefined) {
      const description = typeof patch.description === "string" ? patch.description.trim() : "";
      if (description.length > 20_000) throw new HttpError(400, "问题描述过长（最多 20000 字符）");
      update.description = description;
      changedFields.push("description");
    }
    if (patch.occurredAt !== undefined || patch.occurred_at !== undefined) {
      update.occurredAt = normalizeOccurredAt(patch.occurredAt ?? patch.occurred_at, true);
      changedFields.push("occurredAt");
    }
    if (patch.romVersion !== undefined || patch.rom_version !== undefined) {
      update.romVersion = normalizeRomVersion(patch.romVersion ?? patch.rom_version);
      changedFields.push("romVersion");
    }
    const timeoutPatch = resolveExecutionTimeoutInput(patch);
    if (timeoutPatch !== undefined) {
      update.executionTimeoutSeconds = normalizeExecutionTimeoutSeconds(timeoutPatch);
      changedFields.push("executionTimeoutSeconds");
    }
    if (patch.repositories !== undefined) {
      update.repositories = validateRepositories(patch.repositories);
      changedFields.push("repositories");
    } else if (patch.repository !== undefined) {
      const single = validateRepository(patch.repository);
      update.repositories = single ? [single] : [];
      changedFields.push("repository");
    }
    let attachmentIds: string[] | null = null;
    if (patch.attachmentIds !== undefined || patch.attachment_ids !== undefined) {
      attachmentIds = normalizeAttachmentIds(patch);
      for (const id of attachmentIds) {
        const attachment = this.store.getAttachment(id);
        if (!attachment || attachment.tenantId !== actor.user.tenantId) {
          throw new HttpError(400, `附件不存在：${id}`);
        }
        if (attachment.taskId && attachment.taskId !== taskId) {
          throw new HttpError(409, `附件已被其他任务使用：${id}`);
        }
      }
      changedFields.push("attachmentIds");
    }
    let items: Array<{ id: string; category: string; content: Record<string, unknown> }> | null = null;
    if (patch.items !== undefined) {
      items = normalizeItems(patch.items).map((item) => ({ id: uuid(), category: item.category, content: item.content }));
      changedFields.push("items");
    }
    const updated = this.store.updateTask(taskId, update);
    if (!updated) throw new HttpError(404, "任务不存在");
    if (attachmentIds !== null) {
      try {
        this.store.syncTaskAttachments(taskId, actor.user.tenantId, attachmentIds);
      } catch (error) {
        throw new HttpError(409, errorMessage(error));
      }
    }
    if (items !== null) this.store.replaceTaskItems(taskId, items);
    this.auth.audit(actor, "task.update", "task", taskId, { fields: changedFields });
    this.event(taskId, "task.updated", { by: actor.user.username, fields: changedFields });
    this.publishTask(taskId);
    return this.getDetail(actor, taskId);
  }

  async start(actor: RequestActor, taskId: string, options: { agentType?: unknown } = {}): Promise<TaskDetail> {
    const task = this.store.getTask(taskId, true);
    assertCanAccessTask(actor.user, task);
    const current = task!;
    const restartingCancelled = current.status === "cancelled";
    // Idempotent start: active, awaiting-confirmation, completed and failed tasks
    // keep their current state. Drafts start round 1; cancelled tasks restart as
    // a fresh round without overwriting historical executions or report revisions.
    if (current.status !== "draft" && !restartingCancelled) {
      return this.detailFor(current);
    }
    const executionsBefore = restartingCancelled ? this.store.listExecutionsByTask(taskId) : [];
    const reportsBefore = restartingCancelled ? this.store.getReportHistory(taskId) : [];
    const neverStarted =
      restartingCancelled &&
      current.startedAt === null &&
      executionsBefore.length === 0 &&
      reportsBefore.length === 0;
    const freshStart = !restartingCancelled || neverStarted;
    const maxRoundUsed = Math.max(
      1,
      Math.floor(current.currentRound ?? 1),
      ...executionsBefore.map((exec) => Math.max(1, Math.floor(exec.round ?? 1))),
      ...reportsBefore.map((report) => Math.max(1, Math.floor(report.round ?? 1))),
    );
    const round = freshStart ? 1 : maxRoundUsed + 1;
    const agentTypeRaw = options.agentType;
    let agentType = typeof agentTypeRaw === "string" && agentTypeRaw.trim() ? agentTypeRaw.trim() : "";
    if (!agentType) {
      if (!freshStart) {
        const previousRound = Math.max(1, Math.floor(current.currentRound ?? 1));
        const previousAnalyses = executionsBefore.filter(
          (exec) =>
            exec.executionType !== "summary" &&
            Math.max(1, Math.floor(exec.round ?? 1)) === previousRound,
        );
        agentType = previousAnalyses[previousAnalyses.length - 1]?.agentType ?? this.config.defaultAgent;
      } else {
        agentType = this.config.defaultAgent;
      }
    }
    const items: TaskItemView[] = current.items ?? this.store.listTaskItems(taskId);
    const attachments: AttachmentView[] =
      current.attachments ?? this.store.listTaskAttachments(taskId);
    const plans = planExecutions({ task: current, items, attachments, config: this.config, agentType });
    if (plans.length === 0) throw new HttpError(400, "无法为该任务生成任何分析执行");
    const now = Date.now();
    this.store.updateTask(taskId, {
      status: "planning",
      startedAt: freshStart ? now : (current.startedAt ?? now),
      finishedAt: null,
      error: null,
      currentRound: round,
      supplementCount: freshStart ? 0 : (current.supplementCount ?? 0),
      rerunCount: freshStart ? 0 : (current.rerunCount ?? 0) + 1,
      firstReportAt: freshStart ? null : (current.firstReportAt ?? null),
      confirmedAt: null,
      confirmedBy: null,
      cleanup: defaultTaskCleanup(),
      telemetry: null,
    });
    if (!freshStart) {
      const previousReport = this.store.getReportByTask(taskId);
      this.event(taskId, "task.rerun_requested", {
        round,
        fromRound: Math.max(1, Math.floor(current.currentRound ?? 1)),
        agentType,
        previousReportId: previousReport?.id ?? null,
        by: actor.user.username,
        restart: true,
      });
      // Cancel leftovers only after currentRound has advanced so settled callbacks
      // from the old round cannot affect the new round.
      await this.executions.cancelForTask(taskId, actor, `superseded by restart round ${round}`);
    } else {
      this.event(taskId, "task.planning", {
        agentType,
        executionCount: plans.length,
        round,
        ...(restartingCancelled ? { restart: true } : {}),
      });
    }
    const created: ExecutionView[] = [];
    for (const plan of plans) {
      created.push(
        this.store.createExecution({
          id: uuid(),
          taskId,
          tenantId: current.tenantId,
          machineId: null,
          executionType: plan.executionType,
          agentType: plan.agentType,
          status: "pending",
          round,
          workspace: null,
          terminalAddress: null,
          attempt: 0,
          maxAttempts: this.config.maxAttempts,
          prompt: null,
          requirements: { ...plan.requirements, round },
          outputSchema: plan.outputSchema,
          timeoutSeconds: plan.timeoutSeconds,
          schedulerReason: null,
          createdAt: Date.now(),
        }),
      );
    }
    this.store.updateTask(taskId, { status: "running" });
    const executionPayload = created.map((exec) => ({
      id: exec.id,
      executionType: exec.executionType,
      agentType: exec.agentType,
      round: exec.round,
    }));
    if (!freshStart) {
      this.event(taskId, "task.rerun_started", {
        round,
        agentType,
        executions: executionPayload,
        restart: true,
      });
    } else {
      this.event(taskId, "task.started", {
        by: actor.user.username,
        agentType,
        round,
        executions: executionPayload,
        ...(restartingCancelled ? { restart: true } : {}),
      });
    }
    this.auth.audit(actor, "task.start", "task", taskId, {
      agentType,
      round,
      executions: created.map((exec) => ({ id: exec.id, type: exec.executionType })),
      ...(restartingCancelled ? { restartedFromCancelled: true } : {}),
    });
    this.refreshTelemetry(taskId, { emitEvent: false });
    this.publishTask(taskId);
    for (const exec of created) {
      this.bus.publish({
        type: "execution.updated",
        ts: Date.now(),
        taskId,
        executionId: exec.id,
        payload: { executionId: exec.id, status: exec.status, round: exec.round },
      });
    }
    this.kick();
    return this.getDetail(actor, taskId);
  }

  async rerun(actor: RequestActor, taskId: string, input: RerunTaskInput = {}): Promise<TaskDetail> {
    const task = this.store.getTask(taskId, true);
    assertCanAccessTask(actor.user, task);
    const current = task!;
    if (current.status !== "awaiting_confirmation" && current.status !== "failed") {
      throw new HttpError(409, "只有待确认或失败的任务可以补充信息后重新运行");
    }
    const supplementText = normalizeSupplementText(input);
    const attachmentIds = normalizeAttachmentIds(input);
    const existingAttachments = this.store.listTaskAttachments(taskId);
    const existingIds = new Set(existingAttachments.map((att) => att.id));
    const newAttachmentIds: string[] = [];
    const newAttachments: AttachmentView[] = [];
    for (const id of attachmentIds) {
      const attachment = this.store.getAttachment(id);
      if (!attachment || attachment.tenantId !== current.tenantId) {
        throw new HttpError(400, `附件不存在：${id}`);
      }
      if (attachment.taskId && attachment.taskId !== taskId) {
        throw new HttpError(409, `附件已被其他任务使用：${id}`);
      }
      if (attachment.scanStatus !== "clean") {
        throw new HttpError(400, `附件未通过安全扫描：${id}`);
      }
      if (!attachment.taskId && !newAttachmentIds.includes(id)) {
        newAttachmentIds.push(id);
        if (!existingIds.has(id)) newAttachments.push(attachment);
      }
    }
    const hasSupplement = Boolean(supplementText) || newAttachmentIds.length > 0;
    const nextRound = Math.max(1, Math.floor(current.currentRound ?? 1)) + 1;
    const rawAgent = input.agentType ?? input.agent_type;
    let agentType =
      typeof rawAgent === "string" && rawAgent.trim() ? rawAgent.trim() : "";
    if (!agentType) {
      const previousAnalyses = this.store
        .listExecutionsByTask(taskId)
        .filter(
          (exec) =>
            exec.executionType !== "summary" &&
            Math.max(1, Math.floor(exec.round ?? 1)) === Math.max(1, Math.floor(current.currentRound ?? 1)),
        );
      agentType = previousAnalyses[previousAnalyses.length - 1]?.agentType ?? this.config.defaultAgent;
    }
    const existingItems = current.items ?? this.store.listTaskItems(taskId);
    const supplementDescription = hasSupplement ? supplementText || "用户上传了新的补充附件" : null;
    const supplementContent: Record<string, unknown> | null = supplementDescription
      ? {
          description: supplementDescription,
          round: nextRound,
          attachmentIds,
        }
      : null;
    const itemsForPlan: TaskItemView[] = supplementContent
      ? [...existingItems, { id: "pending-supplement", taskId, category: "supplement", content: supplementContent }]
      : existingItems;
    const attachmentsForPlan: AttachmentView[] = [...existingAttachments, ...newAttachments];
    const plans = planExecutions({
      task: current,
      items: itemsForPlan,
      attachments: attachmentsForPlan,
      config: this.config,
      agentType,
    });
    if (plans.length === 0) throw new HttpError(400, "无法为该任务生成任何分析执行");

    if (newAttachmentIds.length > 0) {
      try {
        this.store.attachTaskAttachments(taskId, current.tenantId, newAttachmentIds);
      } catch (error) {
        throw new HttpError(409, errorMessage(error));
      }
    }
    if (supplementContent) {
      this.store.appendTaskItem(taskId, {
        id: uuid(),
        category: "supplement",
        content: supplementContent,
      });
    }
    const previousReport = this.store.getReportByTask(taskId);
    this.store.updateTask(taskId, {
      status: "planning",
      currentRound: nextRound,
      supplementCount: hasSupplement ? (current.supplementCount ?? 0) + 1 : (current.supplementCount ?? 0),
      rerunCount: (current.rerunCount ?? 0) + 1,
      finishedAt: null,
      error: null,
      confirmedAt: null,
      confirmedBy: null,
      cleanup: defaultTaskCleanup(),
      telemetry: null,
    });
    if (supplementContent) {
      this.event(taskId, "task.supplement_added", {
        round: nextRound,
        description: supplementDescription,
        attachmentIds,
        newAttachmentIds,
        by: actor.user.username,
      });
    }
    this.event(taskId, "task.rerun_requested", {
      round: nextRound,
      fromRound: Math.max(1, Math.floor(current.currentRound ?? 1)),
      agentType,
      previousReportId: previousReport?.id ?? null,
      by: actor.user.username,
      ...(hasSupplement ? {} : { withoutSupplement: true }),
    });
    // Update the task to the new round before cancelling old executions so
    // their settled callbacks cannot mark the new round as failed.
    await this.executions.cancelForTask(taskId, actor, `superseded by rerun round ${nextRound}`);
    const created: ExecutionView[] = [];
    for (const plan of plans) {
      created.push(
        this.store.createExecution({
          id: uuid(),
          taskId,
          tenantId: current.tenantId,
          machineId: null,
          executionType: plan.executionType,
          agentType: plan.agentType,
          status: "pending",
          round: nextRound,
          workspace: null,
          terminalAddress: null,
          attempt: 0,
          maxAttempts: this.config.maxAttempts,
          prompt: null,
          requirements: { ...plan.requirements, round: nextRound },
          outputSchema: plan.outputSchema,
          timeoutSeconds: plan.timeoutSeconds,
          schedulerReason: null,
          createdAt: Date.now(),
        }),
      );
    }
    this.store.updateTask(taskId, { status: "running" });
    this.event(taskId, "task.rerun_started", {
      round: nextRound,
      agentType,
      executions: created.map((exec) => ({
        id: exec.id,
        executionType: exec.executionType,
        agentType: exec.agentType,
        round: exec.round,
      })),
      ...(hasSupplement ? {} : { withoutSupplement: true }),
    });
    this.auth.audit(actor, "task.rerun", "task", taskId, {
      round: nextRound,
      fromRound: Math.max(1, Math.floor(current.currentRound ?? 1)),
      agentType,
      supplementLength: supplementText.length,
      attachmentIds,
      newAttachmentIds,
      ...(hasSupplement ? {} : { withoutSupplement: true }),
      executionCount: created.length,
    });
    this.refreshTelemetry(taskId, { emitEvent: false });
    this.publishTask(taskId);
    for (const exec of created) {
      this.bus.publish({
        type: "execution.updated",
        ts: Date.now(),
        taskId,
        executionId: exec.id,
        payload: { executionId: exec.id, status: exec.status, round: exec.round },
      });
    }
    this.kick();
    return this.getDetail(actor, taskId);
  }

  private resolveTaskCleanupAlerts(taskId: string): void {
    for (const alert of this.store.listAlerts("open")) {
      if (alert.source !== "task_cleanup") continue;
      const alertTaskId = alert.payload?.taskId;
      if (alertTaskId === taskId || alert.message.includes(taskId)) {
        this.store.resolveAlert(alert.id);
      }
    }
  }

  private async runTaskCleanup(actor: RequestActor, taskId: string): Promise<TaskDetail> {
    const task = this.store.getTask(taskId, true);
    if (!task) throw new HttpError(404, "任务不存在");
    const result = await this.executions.cleanupTaskResources(task);
    const errors = result.errors ?? [];
    const workspaces = result.workspaces ?? [];
    const now = Date.now();
    const status: TaskCleanupView["status"] = errors.length === 0 ? "completed" : "failed";
    const cleanup: TaskCleanupView = {
      status,
      attempts: (task.cleanup?.attempts ?? 0) + 1,
      lastAttemptAt: now,
      cleanedAt: status === "completed" ? now : (task.cleanup?.cleanedAt ?? null),
      releasedLeases: result.releasedLeases ?? 0,
      sessionsClosed: result.sessionsClosed ?? 0,
      terminalsFound: result.terminalsFound ?? 0,
      terminalsRemoved: result.terminalsRemoved ?? 0,
      workspaces,
      errors,
    };
    this.store.updateTask(taskId, { cleanup });
    const round = Math.max(1, Math.floor(task.currentRound ?? 1));
    const summary = {
      round,
      attempts: cleanup.attempts,
      releasedLeases: cleanup.releasedLeases,
      sessionsClosed: cleanup.sessionsClosed,
      terminalsFound: cleanup.terminalsFound,
      terminalsRemoved: cleanup.terminalsRemoved,
      workspaceCount: workspaces.length,
      workspaces: workspaces.map((workspace) => ({
        machineId: workspace.machineId,
        path: workspace.path,
        status: workspace.status,
        error: workspace.error ?? null,
      })),
    };
    if (status === "completed") {
      this.event(taskId, "task.resources_cleaned", {
        ...summary,
        cleanedAt: now,
        by: actor.user.username,
      });
      this.resolveTaskCleanupAlerts(taskId);
      this.auth.audit(actor, "task.cleanup", "task", taskId, {
        status: "completed",
        ...summary,
      });
    } else {
      this.event(taskId, "task.cleanup_failed", {
        ...summary,
        errors,
        by: actor.user.username,
      });
      this.store.createAlert({
        id: uuid(),
        severity: "warning",
        source: "task_cleanup",
        message: `任务 ${taskId} 资源清理失败`,
        payload: {
          taskId,
          attempts: cleanup.attempts,
          errors,
          workspaces: workspaces.filter((workspace) => workspace.status === "failed"),
        },
      });
      this.auth.audit(actor, "task.cleanup", "task", taskId, {
        status: "failed",
        ...summary,
        errors,
      });
    }
    this.refreshTelemetry(taskId, { emitEvent: true });
    this.publishTask(taskId);
    return this.detailFor(this.store.getTask(taskId, true)!);
  }

  async complete(actor: RequestActor, taskId: string): Promise<TaskDetail> {
    const task = this.store.getTask(taskId, true);
    assertCanAccessTask(actor.user, task);
    const current = task!;
    if (current.status === "completed") {
      if (current.cleanup.status === "completed") return this.detailFor(current);
      return this.runTaskCleanup(actor, taskId);
    }
    if (current.status !== "awaiting_confirmation") {
      throw new HttpError(409, "只有待确认的任务可以标记完成");
    }
    const executions = this.store.listExecutionsByTask(taskId);
    if (executions.some((exec) => ACTIVE_EXECUTION_STATUSES.includes(exec.status))) {
      throw new HttpError(409, "仍有执行进行中，不能标记完成");
    }
    const now = Date.now();
    const report = this.store.getReportByTask(taskId);
    const round = Math.max(1, Math.floor(current.currentRound ?? 1));
    this.store.updateTask(taskId, {
      status: "completed",
      confirmedAt: now,
      confirmedBy: actor.user.id,
      finishedAt: now,
      error: null,
    });
    this.event(taskId, "task.confirmed", {
      round,
      by: actor.user.username,
      userId: actor.user.id,
      reportId: report?.id ?? null,
      confirmedAt: now,
    });
    this.auth.audit(actor, "task.complete", "task", taskId, {
      round,
      reportId: report?.id ?? null,
      by: actor.user.username,
    });
    this.publishTask(taskId);
    return this.runTaskCleanup(actor, taskId);
  }

  async cleanup(actor: RequestActor, taskId: string): Promise<TaskDetail> {
    const task = this.store.getTask(taskId, true);
    assertCanAccessTask(actor.user, task);
    const current = task!;
    if (current.status !== "completed") {
      throw new HttpError(409, "只有已完成的任务可以清理资源");
    }
    if (current.cleanup.status === "completed") return this.detailFor(current);
    return this.runTaskCleanup(actor, taskId);
  }

  async cancel(actor: RequestActor, taskId: string, reason = "cancelled by user"): Promise<TaskDetail> {
    const task = this.store.getTask(taskId, true);
    assertCanAccessTask(actor.user, task);
    if (task.status === "cancelled") return this.detailFor(task);
    if (task.status === "completed" || task.status === "failed") {
      throw new HttpError(409, "任务已结束，不能取消");
    }
    this.store.updateTask(taskId, {
      status: "cancelled",
      finishedAt: Date.now(),
      error: reason,
    });
    this.event(taskId, "task.cancelled", {
      by: actor.user.username,
      reason,
      round: task.currentRound ?? 1,
    });
    this.auth.audit(actor, "task.cancel", "task", taskId, { reason, round: task.currentRound ?? 1 });
    this.publishTask(taskId);
    if (task.status !== "draft") {
      await this.executions.cancelForTask(taskId, actor, reason);
    }
    this.refreshTelemetry(taskId, { emitEvent: false });
    this.publishTask(taskId);
    return this.detailFor(this.store.getTask(taskId, true) ?? task);
  }

  getReport(actor: RequestActor, taskId: string, round?: number): ReportView {
    const task = this.store.getTask(taskId);
    assertCanAccessTask(actor.user, task);
    const report = round === undefined
      ? this.store.getReportByTask(taskId)
      : this.store.getReportByTask(taskId, round);
    if (!report) throw new HttpError(404, round === undefined ? "报告尚未生成" : `第 ${round} 轮报告不存在`);
    return report;
  }

  getReports(actor: RequestActor, taskId: string): { reports: ReportView[]; reportHistory: ReportView[] } {
    const task = this.store.getTask(taskId);
    assertCanAccessTask(actor.user, task);
    const history = this.store.getReportHistory(taskId);
    return { reports: history, reportHistory: history };
  }

  getTelemetry(actor: RequestActor, taskId: string): TaskTelemetryView {
    const task = this.store.getTask(taskId);
    assertCanAccessTask(actor.user, task);
    return this.buildTelemetry(task!);
  }

  getEvents(actor: RequestActor, taskId: string, limit = 400): ReturnType<PlatformStore["listTaskEvents"]> {
    const task = this.store.getTask(taskId);
    assertCanAccessTask(actor.user, task);
    return this.store.listTaskEvents(taskId, Math.max(1, Math.min(1000, limit)));
  }

  private setTaskStatus(task: TaskView, status: TaskStatus, patch: Record<string, unknown> = {}): void {
    const current = this.store.getTask(task.id);
    if (!current || current.status === "cancelled") return;
    if (TERMINAL_TASK_STATUSES.includes(current.status)) return;
    if (current.status === "awaiting_confirmation") return;
    if (current.status === status && Object.keys(patch).length === 0) return;
    this.store.updateTask(task.id, { status, ...patch });
    this.publishTask(task.id);
  }

  private findSummaryAgent(analyses: ExecutionView[]): string | null {
    const candidates: string[] = [this.config.defaultAgent];
    for (const exec of analyses) {
      if (!candidates.includes(exec.agentType)) candidates.push(exec.agentType);
    }
    const machines = this.store.listMachines();
    for (const agentType of candidates) {
      const eligible = machines.some(
        (machine) =>
          machine.enabled &&
          machine.status === "online" &&
          machine.agentTypes.includes(agentType) &&
          machine.activeCount < machine.maxConcurrent,
      );
      if (eligible) return agentType;
    }
    return null;
  }

  fallbackDeterministic(taskId: string, reason: string): ReportView | null {
    const task = this.store.getTask(taskId);
    if (!task) return null;
    if (TERMINAL_TASK_STATUSES.includes(task.status) || task.status === "awaiting_confirmation") {
      return this.store.getReportByTask(taskId);
    }
    const executions = this.store.listExecutionsByTask(taskId);
    const round = Math.max(1, Math.floor(task.currentRound ?? 1));
    let report: ReportView;
    try {
      report = this.reports.generateDeterministic(task, executions);
    } catch (error) {
      log.error(`生成确定性报告失败（task ${taskId}）：${errorMessage(error)}`);
      this.store.updateTask(taskId, {
        status: "failed",
        finishedAt: Date.now(),
        error: `生成报告失败：${errorMessage(error)}`,
      });
      this.event(taskId, "task.failed", { error: errorMessage(error), round });
      this.refreshTelemetry(taskId, { emitEvent: false });
      this.publishTask(taskId);
      return null;
    }
    this.store.updateTask(taskId, {
      status: "awaiting_confirmation",
      finishedAt: null,
      error: null,
      firstReportAt: task.firstReportAt ?? report.createdAt,
    });
    this.event(taskId, "report.generated", {
      reportId: report.id,
      generatedBy: report.generatedBy,
      reason,
      round,
    });
    this.event(taskId, "task.awaiting_confirmation", {
      round,
      reportId: report.id,
      generatedBy: report.generatedBy,
      reason,
    });
    this.store.appendAudit({
      tenantId: task.tenantId,
      userId: null,
      username: "system",
      action: "report.generated",
      resourceType: "report",
      resourceId: report.id,
      detail: { taskId, generatedBy: report.generatedBy, reason, round },
    });
    this.refreshTelemetry(taskId, { emitEvent: false });
    this.publishTask(taskId);
    this.bus.publish({
      type: "report.generated",
      ts: Date.now(),
      taskId,
      payload: { reportId: report.id, generatedBy: report.generatedBy, round },
    });
    log.info(`任务 ${taskId} 已生成确定性报告（${reason}），等待用户确认`);
    return report;
  }

  private finishWithSummary(
    task: TaskView,
    executions: ExecutionView[],
    summaryExec: ExecutionView,
  ): void {
    if (!summaryExec.result) {
      this.fallbackDeterministic(task.id, "summary execution has no valid result");
      return;
    }
    const round = Math.max(1, Math.floor(task.currentRound ?? 1));
    const report = this.reports.generateFromSummary(task, executions, summaryExec.result, summaryExec.id);
    this.store.updateTask(task.id, {
      status: "awaiting_confirmation",
      finishedAt: null,
      error: null,
      firstReportAt: task.firstReportAt ?? report.createdAt,
    });
    this.event(task.id, "report.generated", {
      reportId: report.id,
      generatedBy: report.generatedBy,
      summaryExecutionId: summaryExec.id,
      round,
    });
    this.event(task.id, "task.awaiting_confirmation", {
      round,
      reportId: report.id,
      generatedBy: report.generatedBy,
      summaryExecutionId: summaryExec.id,
    });
    this.store.appendAudit({
      tenantId: task.tenantId,
      userId: null,
      username: "system",
      action: "report.generated",
      resourceType: "report",
      resourceId: report.id,
      detail: { taskId: task.id, generatedBy: report.generatedBy, summaryExecutionId: summaryExec.id, round },
    });
    this.refreshTelemetry(task.id, { emitEvent: false });
    this.publishTask(task.id);
    this.bus.publish({
      type: "report.generated",
      ts: Date.now(),
      taskId: task.id,
      payload: { reportId: report.id, generatedBy: report.generatedBy, round },
    });
  }

  /**
   * Called by ExecutionService whenever an execution reaches a settled or
   * waiting state. Drives task status, summary creation and deterministic
   * fallback. Must be safe to call repeatedly.
   */
  onExecutionSettled(taskId: string): void {
    const task = this.store.getTask(taskId);
    if (!task) return;
    if (TERMINAL_TASK_STATUSES.includes(task.status)) return;
    if (task.status === "awaiting_confirmation") return;
    const round = Math.max(1, Math.floor(task.currentRound ?? 1));
    const executions = this.store.listExecutionsByTask(taskId);
    const roundExecutions = executions.filter(
      (exec) => Math.max(1, Math.floor(exec.round ?? 1)) === round,
    );
    const analyses = roundExecutions.filter((exec) => exec.executionType !== "summary");
    const summaryExec = roundExecutions.find((exec) => exec.executionType === "summary") ?? null;
    if (analyses.length === 0) return;

    if (analyses.some((exec) => ACTIVE_ANALYSIS_STATUSES.includes(exec.status))) {
      const next: TaskStatus = analyses.some((exec) => exec.status === "waiting_for_user")
        ? "waiting_for_user"
        : "running";
      this.setTaskStatus(task, next);
      return;
    }
    if (analyses.some((exec) => exec.status === "waiting_for_user")) {
      this.setTaskStatus(task, "waiting_for_user");
      return;
    }

    // All analyses have settled.
    const succeeded = analyses.filter(
      (exec) => exec.status === "completed" && exec.resultValid !== false && exec.result,
    );
    if (succeeded.length === 0) {
      const message = "所有分析执行均未成功，无法生成报告";
      this.store.updateTask(taskId, { status: "failed", finishedAt: Date.now(), error: message });
      this.event(taskId, "task.failed", { error: message, round });
      this.store.appendAudit({
        tenantId: task.tenantId,
        userId: null,
        username: "system",
        action: "task.failed",
        resourceType: "task",
        resourceId: taskId,
        detail: { reason: message, round },
      });
      this.refreshTelemetry(taskId, { emitEvent: false });
      this.publishTask(taskId);
      return;
    }

    if (summaryExec) {
      if (["pending", "scheduled", "starting", "running", "waiting_for_user", "retrying"].includes(summaryExec.status)) {
        this.setTaskStatus(task, "aggregating");
        return;
      }
      if (summaryExec.status === "completed" && summaryExec.resultValid !== false && summaryExec.result) {
        this.finishWithSummary(task, executions, summaryExec);
      } else {
        this.fallbackDeterministic(
          taskId,
          `summary execution ${summaryExec.id} ended with status ${summaryExec.status}${summaryExec.error ? `: ${summaryExec.error}` : ""}`,
        );
      }
      return;
    }

    if (this.config.summaryMode === "agent") {
      const agentType = this.findSummaryAgent(analyses);
      if (agentType) {
        const summaryId = uuid();
        const summary = this.store.createExecution({
          id: summaryId,
          taskId,
          tenantId: task.tenantId,
          machineId: null,
          executionType: "summary",
          agentType,
          status: "pending",
          round,
          workspace: null,
          terminalAddress: null,
          attempt: 0,
          maxAttempts: 1,
          prompt: null,
          requirements: {
            agents: [agentType],
            summaryOf: succeeded.map((exec) => exec.id),
            capabilities: {},
            description: "汇总各子分析结果并生成最终报告",
            round,
          },
          outputSchema: null,
          timeoutSeconds: this.config.summaryTimeoutSec,
          schedulerReason: null,
          createdAt: Date.now(),
        });
        this.setTaskStatus(task, "aggregating");
        this.event(taskId, "summary.queued", {
          executionId: summary.id,
          agentType,
          round,
          summaryOf: succeeded.map((exec) => exec.id),
        });
        this.bus.publish({
          type: "execution.updated",
          ts: Date.now(),
          taskId,
          executionId: summary.id,
          payload: { executionId: summary.id, status: "pending" },
        });
        this.kick();
        return;
      }
      this.fallbackDeterministic(taskId, "no eligible machine for summary agent");
      return;
    }

    this.fallbackDeterministic(taskId, "summaryMode=deterministic");
  }
}
