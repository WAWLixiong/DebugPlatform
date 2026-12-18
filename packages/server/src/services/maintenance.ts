import { mkdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { AlertView, ExecutionView } from "@platform/shared";
import type { EventBus } from "../bus.ts";
import type { PlatformConfig } from "../config.ts";
import type { HcClient } from "../hc/client.ts";
import { checkHcCompatibility } from "../hc/schema.ts";
import { log } from "../log.ts";
import type { PlatformStore } from "../store.ts";
import type { ObjectStorage } from "../storage.ts";
import { errorMessage, uuid } from "../util.ts";
import type { ExecutionService } from "./execution_service.ts";
import type { TaskService } from "./task_service.ts";

const MAX_BACKUPS = 10;

export class Maintenance {
  private readonly store: PlatformStore;
  private readonly config: PlatformConfig;
  private readonly hc: HcClient;
  private readonly storage: ObjectStorage;
  private readonly tasks: TaskService;
  private readonly executions: ExecutionService;
  private readonly bus: EventBus;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastRetentionAt = 0;
  private lastCleanupSummary: Record<string, unknown> | null = null;

  constructor(deps: {
    store: PlatformStore;
    config: PlatformConfig;
    hc: HcClient;
    storage: ObjectStorage;
    tasks: TaskService;
    executions: ExecutionService;
    bus: EventBus;
  }) {
    this.store = deps.store;
    this.config = deps.config;
    this.hc = deps.hc;
    this.storage = deps.storage;
    this.tasks = deps.tasks;
    this.executions = deps.executions;
    this.bus = deps.bus;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.checkOnce(), this.config.alertCheckIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private resolveAlerts(source: string, predicate?: (alert: AlertView) => boolean): void {
    for (const alert of this.store.listAlerts("open")) {
      if (alert.source !== source) continue;
      if (predicate && !predicate(alert)) continue;
      this.store.resolveAlert(alert.id);
    }
  }

  async checkOnce(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      this.store.expireControlLeases();
      this.store.deleteExpiredSessions();
      this.checkHc();
      this.checkMachines();
      this.checkPendingExecutions();
      await this.checkAggregationTimeouts();
      this.maybeRetention();
      this.maybeBackup();
    } catch (error) {
      log.warn(`维护任务出错：${errorMessage(error)}`);
    } finally {
      this.running = false;
    }
  }

  private checkHc(): void {
    if (!this.hc.connected) {
      this.store.createAlert({
        id: uuid(),
        severity: "critical",
        source: "hc",
        message: "HC 核心连接已断开",
        payload: { at: Date.now() },
      });
      this.resolveAlerts("hc_compat");
      return;
    }
    this.resolveAlerts("hc", (alert) => alert.message === "HC 核心连接已断开");
    const report = checkHcCompatibility(this.hc.hello, this.config.hcExpectedVersion, this.config.hcSchemaPath);
    const issues: string[] = [...report.warnings];
    if (report.missingMethods.length > 0) {
      issues.push(`missing methods: ${report.missingMethods.join(", ")}`);
    }
    if (issues.length > 0) {
      this.store.createAlert({
        id: uuid(),
        severity: report.ok ? "warning" : "critical",
        source: "hc_compat",
        message: "HC 版本或 Schema 与基线不一致",
        payload: { issues, report },
      });
    } else {
      this.resolveAlerts("hc_compat");
    }
  }

  private checkMachines(): void {
    const machines = this.store.listMachines();
    for (const machine of machines) {
      const unhealthy = machine.enabled && (machine.status === "offline" || machine.healthError !== null);
      if (unhealthy) {
        this.store.createAlert({
          id: uuid(),
          severity: "warning",
          source: "machine",
          message: `机器 ${machine.displayName} 不可用`,
          payload: {
            machineId: machine.id,
            status: machine.status,
            hcState: machine.hcState,
            healthError: machine.healthError,
          },
        });
      } else {
        this.resolveAlerts("machine", (alert) => alert.payload?.machineId === machine.id);
      }

      // Recent failure-rate alerting (only when there is enough history).
      const row = this.store.db
        .prepare(
          "SELECT COUNT(*) AS total FROM executions WHERE machine_id = ? AND status IN ('completed','failed')",
        )
        .get(machine.id) as { total?: number } | undefined;
      const total = Number(row?.total ?? 0);
      const failureRate = total > 0 ? this.store.machineRecentFailureRate(machine.id) : 0;
      if (total >= 4 && failureRate > 0.5) {
        this.store.createAlert({
          id: uuid(),
          severity: "warning",
          source: "machine_health",
          message: `机器 ${machine.displayName} 最近失败率过高`,
          payload: { machineId: machine.id, failureRate, total },
        });
      } else {
        this.resolveAlerts("machine_health", (alert) => alert.payload?.machineId === machine.id);
      }
    }
  }

  private checkPendingExecutions(): void {
    const cutoff = Date.now() - 5 * 60 * 1000;
    const stalled = this.store
      .listPendingExecutions()
      .filter((exec) => exec.createdAt < cutoff);
    if (stalled.length > 0) {
      this.store.createAlert({
        id: uuid(),
        severity: "warning",
        source: "scheduler",
        message: "存在等待调度超过 5 分钟的 Execution",
        payload: {
          count: stalled.length,
          executionIds: stalled.slice(0, 20).map((exec) => exec.id),
          reasons: stalled.slice(0, 5).map((exec) => exec.schedulerReason),
        },
      });
    } else {
      this.resolveAlerts("scheduler");
    }
  }

  private async checkAggregationTimeouts(): Promise<void> {
    const aggregating = this.store
      .listTasks({ limit: 1000 })
      .filter((task) => task.status === "aggregating");
    for (const task of aggregating) {
      const round = Math.max(1, Math.floor(task.currentRound ?? 1));
      const executions = this.store.listExecutionsByTask(task.id);
      const summary = executions.find(
        (exec) =>
          exec.executionType === "summary" &&
          Math.max(1, Math.floor(exec.round ?? 1)) === round,
      );
      if (!summary) {
        this.tasks.fallbackDeterministic(task.id, "aggregating task has no summary execution");
        continue;
      }
      if (!["pending", "scheduled", "starting", "running", "waiting_for_user", "retrying"].includes(summary.status)) {
        continue;
      }
      const startedAt = summary.startedAt ?? summary.createdAt;
      if (Date.now() - startedAt <= this.config.summaryTimeoutSec * 1000) continue;
      log.warn(`汇总执行 ${summary.id}（task ${task.id}）超时，回退到确定性聚合`);
      const fresh = this.store.getExecution(summary.id) ?? summary;
      await this.executions.cancelInternal(fresh, null, `summary timed out after ${this.config.summaryTimeoutSec}s`);
      const current = this.store.getTask(task.id);
      if (current && current.status === "aggregating") {
        this.tasks.fallbackDeterministic(task.id, "summary timeout");
      }
    }
  }

  private maybeRetention(): void {
    if (this.config.retentionDays <= 0) return;
    const now = Date.now();
    if (this.lastRetentionAt && now - this.lastRetentionAt < 60 * 60 * 1000) return;
    this.lastRetentionAt = now;
    const cutoff = now - this.config.retentionDays * 24 * 60 * 60 * 1000;
    const oldTasks = this.store
      .listTasks({ limit: 10_000 })
      .filter(
        (task) =>
          ["completed", "failed", "cancelled"].includes(task.status) &&
          task.finishedAt !== null &&
          task.finishedAt < cutoff,
      );
    if (oldTasks.length === 0) return;
    const objectKeys = new Set<string>();
    for (const task of oldTasks) {
      for (const attachment of this.store.listTaskAttachments(task.id)) {
        const record = this.store.getAttachment(attachment.id);
        if (record) objectKeys.add(record.objectKey);
      }
    }
    const removed = this.store.cleanupOldData(cutoff);
    for (const key of objectKeys) {
      const ref = this.store.db
        .prepare("SELECT COUNT(*) AS n FROM attachments WHERE object_key = ?")
        .get(key) as { n?: number } | undefined;
      if (Number(ref?.n ?? 0) === 0) {
        try {
          this.storage.delete(key);
        } catch {
          // best effort
        }
      }
    }
    let objects = 0;
    for (const task of oldTasks) {
      try {
        objects += this.storage.deletePrefix(`results/${task.id}`);
        objects += this.storage.deletePrefix(`snapshots/${task.id}`);
      } catch {
        // best effort
      }
    }
    this.lastCleanupSummary = { ...removed, objects, cutoff, at: now };
    this.store.appendAudit({
      tenantId: null,
      userId: null,
      username: "system",
      action: "maintenance.retention",
      resourceType: "maintenance",
      resourceId: null,
      detail: this.lastCleanupSummary,
    });
    if (removed.tasks > 0 || removed.attachments > 0 || removed.audit > 0) {
      log.info(
        `保留策略清理完成：tasks=${removed.tasks}, attachments=${removed.attachments}, audit=${removed.audit}, objects=${objects}`,
      );
    }
  }

  runBackup(note: string | null = "manual"): { id: string; path: string; size: number; note: string | null; createdAt: number } | null {
    try {
      mkdirSync(this.config.backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const target = path.join(this.config.backupDir, `platform-${stamp}.db`);
      this.store.backupDatabase(target);
      const size = statSync(target).size;
      const id = uuid();
      this.store.recordBackup({ id, path: target, size, note });
      this.store.appendAudit({
        tenantId: null,
        userId: null,
        username: "system",
        action: "backup.create",
        resourceType: "backup",
        resourceId: id,
        detail: { path: target, size, note },
      });
      const backups = this.store.listBackups();
      for (const old of backups.slice(MAX_BACKUPS)) {
        try {
          rmSync(old.path, { force: true });
        } catch {
          // best effort
        }
        this.store.db.prepare("DELETE FROM backups WHERE id = ?").run(old.id);
      }
      const created = this.store.listBackups().find((backup) => backup.id === id) ?? {
        id,
        path: target,
        size,
        note,
        createdAt: Date.now(),
      };
      this.bus.publish({ type: "backup.created", ts: Date.now(), payload: { backupId: id, path: target, size } });
      log.info(`数据库备份完成：${target} (${size} bytes)`);
      return created;
    } catch (error) {
      log.error(`数据库备份失败：${errorMessage(error)}`);
      this.store.createAlert({
        id: uuid(),
        severity: "critical",
        source: "backup",
        message: "数据库备份失败",
        payload: { error: errorMessage(error) },
      });
      return null;
    }
  }

  private maybeBackup(): void {
    const backups = this.store.listBackups();
    if (backups.length === 0) {
      this.runBackup("initial");
      return;
    }
    const intervalMs = this.config.backupIntervalHours * 60 * 60 * 1000;
    if (intervalMs <= 0) return;
    const latest = backups[0]!;
    if (Date.now() - latest.createdAt >= intervalMs) {
      this.runBackup("scheduled");
    }
  }

  getLastCleanupSummary(): Record<string, unknown> | null {
    return this.lastCleanupSummary;
  }
}
