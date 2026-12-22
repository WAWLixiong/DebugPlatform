import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserView } from "@platform/shared";
import { AuthService, type RequestActor } from "../auth.ts";
import { EventBus } from "../bus.ts";
import { DEFAULT_CONFIG, type PlatformConfig } from "../config.ts";
import { PlatformStore } from "../store.ts";
import type { ExecutionService } from "./execution_service.ts";
import { ReportService } from "./report_service.ts";
import { TaskService } from "./task_service.ts";

let tmpDir = "";
let store: PlatformStore;
let config: PlatformConfig;
let tasks: TaskService;
let actor: RequestActor;
let executionsMock: {
  cancelForTask: ReturnType<typeof vi.fn>;
  cleanupTaskResources: ReturnType<typeof vi.fn>;
};

function emptyCleanup() {
  return {
    releasedLeases: 0,
    sessionsClosed: 0,
    terminalsFound: 0,
    terminalsRemoved: 0,
    workspaces: [],
    errors: [],
  };
}

function createAttachment(id: string, overrides: Record<string, unknown> = {}) {
  return store.createAttachment({
    id,
    tenantId: "t1",
    taskId: null,
    objectKey: `attachments/${id}`,
    filename: `${id}.log`,
    contentType: "text/plain",
    size: 10,
    checksum: "abc",
    scanStatus: "clean",
    scanDetail: null,
    createdAt: Date.now(),
    ...overrides,
  });
}

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "issue-platform-tasks-"));
  config = { ...structuredClone(DEFAULT_CONFIG) };
  store = new PlatformStore(path.join(tmpDir, "test.db"));
  store.ensureTenant("t1", "Tenant 1");
  store.createUser({
    id: "u-admin",
    tenantId: "t1",
    username: "admin",
    displayName: "Admin",
    passwordHash: "x",
    passwordSalt: "y",
    role: "admin",
  });
  const auth = new AuthService(store, config);
  executionsMock = {
    cancelForTask: vi.fn(async (taskId: string) => {
      for (const exec of store.listExecutionsByTask(taskId)) {
        if (["pending", "scheduled", "starting", "running", "waiting_for_user", "retrying"].includes(exec.status)) {
          store.updateExecution(exec.id, { status: "cancelled", finishedAt: Date.now(), error: "cancelled for test" });
        }
      }
    }),
    cleanupTaskResources: vi.fn(async () => emptyCleanup()),
  };
  tasks = new TaskService({
    store,
    config,
    bus: new EventBus(),
    auth,
    executions: executionsMock as unknown as ExecutionService,
    reports: new ReportService(store),
  });
  const user: UserView = {
    id: "u-admin",
    tenantId: "t1",
    username: "admin",
    displayName: "Admin",
    role: "admin",
    enabled: true,
    createdAt: Date.now(),
  };
  actor = { user, ip: "127.0.0.1" };
});

afterEach(() => {
  store.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("TaskService repositories", () => {
  it("creates a draft with multiple repositories and keeps the legacy single field in sync", () => {
    const repositories = [
      { url: "https://example.com/service-a.git", branch: "main", commit: null },
      { url: "git@github.com:org/service-b.git", branch: null, commit: "abc1234" },
    ];
    const { task, created } = tasks.create(actor, {
      title: "multi repo issue",
      description: "desc",
      occurredAt: "2026-12-22T10:00:00.000Z",
      repositories,
    });
    expect(created).toBe(true);
    expect(task.repositories).toEqual(repositories);
    expect(task.repository).toEqual(repositories[0]);
  });

  it("still accepts the legacy single repository field on create", () => {
    const { task } = tasks.create(actor, {
      title: "legacy repo issue",
      occurredAt: "2026-12-22T10:00:00.000Z",
      repository: { url: "https://example.com/legacy.git", branch: "main" },
    });
    expect(task.repositories).toEqual([
      { url: "https://example.com/legacy.git", branch: "main", commit: null },
    ]);
    expect(task.repository?.url).toBe("https://example.com/legacy.git");
  });

  it("replaces, adds and clears repositories while editing a draft", () => {
    const { task } = tasks.create(actor, {
      title: "draft",
      occurredAt: "2026-12-22T10:00:00.000Z",
      repositories: [{ url: "https://example.com/a.git" }],
    });
    const added = tasks.updateDraft(actor, task.id, {
      repositories: [
        { url: "https://example.com/a.git", branch: "main" },
        { url: "https://example.com/b.git", branch: "dev", commit: "abcdef1" },
      ],
    });
    expect(added.task.repositories).toHaveLength(2);
    expect(added.task.repository?.url).toBe("https://example.com/a.git");

    const legacyPatch = tasks.updateDraft(actor, task.id, {
      repository: { url: "https://example.com/legacy.git" },
    });
    expect(legacyPatch.task.repositories).toEqual([
      { url: "https://example.com/legacy.git", branch: null, commit: null },
    ]);

    const cleared = tasks.updateDraft(actor, task.id, { repositories: [] });
    expect(cleared.task.repositories).toEqual([]);
    expect(cleared.task.repository).toBeNull();
  });

  it("rejects duplicate or invalid repositories", () => {
    expect(() =>
      tasks.create(actor, {
        title: "bad repos",
        occurredAt: "2026-12-22T10:00:00.000Z",
        repositories: [{ url: "https://example.com/a.git" }, { url: "https://example.com/a.git" }],
      }),
    ).toThrow(/重复/);
    expect(() =>
      tasks.create(actor, {
        title: "bad repo",
        occurredAt: "2026-12-22T10:00:00.000Z",
        repositories: [{ url: "ftp://example.com/a.git" }],
      }),
    ).toThrow(/repositories\[0\]\.url/);
  });
});

describe("TaskService task metadata", () => {
  it("requires a valid occurredAt and validates optional ROM version and timeout", () => {
    expect(() => tasks.create(actor, { title: "no time" })).toThrow(/问题发生时间点/);
    expect(() =>
      tasks.create(actor, { title: "bad time", occurredAt: "not-a-date" }),
    ).toThrow(/问题发生时间点/);
    expect(() =>
      tasks.create(actor, {
        title: "bad rom",
        occurredAt: "2026-12-22T10:00:00.000Z",
        romVersion: "x".repeat(121),
      }),
    ).toThrow(/ROM/);
    expect(() =>
      tasks.create(actor, {
        title: "bad timeout zero",
        occurredAt: "2026-12-22T10:00:00.000Z",
        executionTimeoutSeconds: 0,
      }),
    ).toThrow(/运行执行时长/);
    expect(() =>
      tasks.create(actor, {
        title: "bad timeout max",
        occurredAt: "2026-12-22T10:00:00.000Z",
        executionTimeoutSeconds: 86401,
      }),
    ).toThrow(/运行执行时长/);

    const { task } = tasks.create(actor, {
      title: "metadata",
      occurredAt: "2026-12-22T10:00:00+08:00",
      romVersion: "  HarmonyOS 5.0  ",
      executionTimeoutSeconds: 5400,
    });
    expect(task.occurredAt).toBe("2026-12-22T02:00:00.000Z");
    expect(task.romVersion).toBe("HarmonyOS 5.0");
    expect(task.executionTimeoutSeconds).toBe(5400);

    const updated = tasks.updateDraft(actor, task.id, {
      romVersion: "   ",
      executionTimeoutSeconds: null,
    });
    expect(updated.task.romVersion).toBeNull();
    expect(updated.task.executionTimeoutSeconds).toBeNull();
    expect(() => tasks.updateDraft(actor, task.id, { occurredAt: "" })).toThrow(/问题发生时间点/);
  });

  it("plans executions using the per-task timeout override", async () => {
    const { task } = tasks.create(actor, {
      title: "timeout override",
      occurredAt: "2026-12-22T10:00:00.000Z",
      executionTimeoutSeconds: 720,
    });
    const started = await tasks.start(actor, task.id);
    expect(started.executions.length).toBeGreaterThan(0);
    expect(started.executions.every((exec) => exec.timeoutSeconds === 720)).toBe(true);
  });

  it("uses the 3600s platform default when the task does not specify a timeout", async () => {
    const { task } = tasks.create(actor, {
      title: "default timeout",
      occurredAt: "2026-12-22T10:00:00.000Z",
    });
    const started = await tasks.start(actor, task.id);
    expect(started.executions.length).toBeGreaterThan(0);
    expect(started.executions.every((exec) => exec.timeoutSeconds === 3600)).toBe(true);
  });
});

describe("TaskService multi-round workflow", () => {
  const defaultResult = {
    summary: "默认结论",
    findings: [],
    unknowns: [],
    next_steps: [],
  };

  function settleRound(taskId: string, round: number, result: unknown = defaultResult) {
    for (const exec of store.listExecutionsByTask(taskId)) {
      if (Math.max(1, exec.round ?? 1) !== round) continue;
      if (["pending", "scheduled", "starting", "running", "waiting_for_user", "retrying"].includes(exec.status)) {
        store.updateExecution(exec.id, {
          status: "completed",
          result,
          resultValid: true,
          finishedAt: Date.now(),
        });
      }
    }
  }

  async function startTask(title = "多轮定位") {
    const { task } = tasks.create(actor, {
      title,
      description: "初始描述",
      occurredAt: "2026-12-22T10:00:00.000Z",
      items: [{ category: "general", content: { description: "初始条目" } }],
    });
    await tasks.start(actor, task.id);
    return task;
  }

  it("enters awaiting_confirmation after report generation and completes with cleanup + telemetry", async () => {
    const task = await startTask();
    const started = tasks.getDetail(actor, task.id);
    expect(started.task.status).toBe("running");
    expect(started.executions.length).toBeGreaterThan(0);
    expect(started.executions.every((exec) => exec.round === 1)).toBe(true);
    settleRound(task.id, 1);

    const report = tasks.fallbackDeterministic(task.id, "test");
    expect(report?.round).toBe(1);
    const waiting = tasks.getDetail(actor, task.id);
    expect(waiting.task.status).toBe("awaiting_confirmation");
    expect(waiting.task.finishedAt).toBeNull();
    expect(waiting.task.firstReportAt).toBe(report!.createdAt);
    expect(waiting.report?.id).toBe(report!.id);
    expect(waiting.telemetry.currentRound).toBe(1);
    expect(waiting.telemetry.roundStats[0]).toMatchObject({
      round: 1,
      status: "awaiting_confirmation",
      rerunTriggered: false,
    });
    expect(waiting.events.some((event) => event.eventType === "task.awaiting_confirmation")).toBe(true);

    // Cleanup is only allowed after the task has been marked completed.
    await expect(tasks.cleanup(actor, task.id)).rejects.toMatchObject({ status: 409 });

    executionsMock.cleanupTaskResources.mockResolvedValueOnce({
      releasedLeases: 1,
      sessionsClosed: 2,
      terminalsFound: 1,
      terminalsRemoved: 1,
      workspaces: [
        { machineId: "m1", machineName: "wsl", hcName: "wsl", path: "/w", status: "removed", error: null },
      ],
      errors: [],
    });
    const completed = await tasks.complete(actor, task.id);
    expect(completed.task.status).toBe("completed");
    expect(completed.task.confirmedAt).toBeTypeOf("number");
    expect(completed.task.confirmedBy).toBe("u-admin");
    expect(completed.task.finishedAt).toBeTypeOf("number");
    expect(completed.task.cleanup).toMatchObject({
      status: "completed",
      attempts: 1,
      releasedLeases: 1,
      sessionsClosed: 2,
      terminalsFound: 1,
      terminalsRemoved: 1,
    });
    const eventTypes = completed.events.map((event) => event.eventType);
    expect(eventTypes).toEqual(
      expect.arrayContaining(["task.confirmed", "task.resources_cleaned", "task.telemetry"]),
    );
    expect(completed.telemetry.cleanupStatus).toBe("completed");
    expect(completed.telemetry.timeToConfirmSeconds).not.toBeNull();
    expect(completed.telemetry.eventCounts["task.telemetry"]).toBeGreaterThanOrEqual(1);
    expect(completed.task.telemetry?.cleanupStatus).toBe("completed");
    const auditActions = store.listAudit({ tenantId: "t1" }).map((log) => log.action);
    expect(auditActions).toEqual(expect.arrayContaining(["task.complete", "task.cleanup"]));

    // Completing an already completed & cleaned task is idempotent.
    const calls = executionsMock.cleanupTaskResources.mock.calls.length;
    const again = await tasks.complete(actor, task.id);
    expect(again.task.cleanup.attempts).toBe(1);
    expect(executionsMock.cleanupTaskResources.mock.calls.length).toBe(calls);
  });

  it("records a cleanup failure alert and resolves it on retry", async () => {
    const task = await startTask("清理失败重试");
    settleRound(task.id, 1);
    tasks.fallbackDeterministic(task.id, "test");
    executionsMock.cleanupTaskResources.mockResolvedValueOnce({
      releasedLeases: 0,
      sessionsClosed: 0,
      terminalsFound: 1,
      terminalsRemoved: 0,
      workspaces: [
        { machineId: "m1", machineName: "wsl", hcName: "wsl", path: "/w", status: "failed", error: "permission denied" },
      ],
      errors: ["wsl: permission denied"],
    });
    const failed = await tasks.complete(actor, task.id);
    expect(failed.task.status).toBe("completed");
    expect(failed.task.cleanup.status).toBe("failed");
    expect(failed.task.cleanup.errors).toContain("wsl: permission denied");
    expect(failed.events.some((event) => event.eventType === "task.cleanup_failed")).toBe(true);
    const openAlerts = store.listAlerts("open").filter((alert) => alert.source === "task_cleanup");
    expect(openAlerts).toHaveLength(1);
    expect(openAlerts[0]!.message).toContain(task.id);
    expect(store.metrics().cleanupFailures).toBe(1);

    executionsMock.cleanupTaskResources.mockResolvedValueOnce(emptyCleanup());
    const cleaned = await tasks.cleanup(actor, task.id);
    expect(cleaned.task.cleanup.status).toBe("completed");
    expect(cleaned.task.cleanup.attempts).toBe(2);
    expect(cleaned.task.cleanup.cleanedAt).toBeTypeOf("number");
    expect(cleaned.events.some((event) => event.eventType === "task.resources_cleaned")).toBe(true);
    expect(store.listAlerts("open").filter((alert) => alert.source === "task_cleanup")).toHaveLength(0);
    expect(store.listAlerts("resolved").some((alert) => alert.source === "task_cleanup")).toBe(true);

    // Retrying cleanup after success is a no-op.
    const calls = executionsMock.cleanupTaskResources.mock.calls.length;
    const noop = await tasks.cleanup(actor, task.id);
    expect(noop.task.cleanup.attempts).toBe(2);
    expect(executionsMock.cleanupTaskResources.mock.calls.length).toBe(calls);
  });

  it("reruns with supplement and new attachment, preserving report history and telemetry", async () => {
    const task = await startTask("补充信息重跑");
    const oldResult = {
      summary: "旧结论",
      findings: [
        { title: "旧发现", evidence: [{ source: "old.log", location: "L1" }], confidence: 0.9, kind: "fact" as const },
      ],
      unknowns: [],
      next_steps: [],
    };
    settleRound(task.id, 1, oldResult);
    tasks.fallbackDeterministic(task.id, "round1");
    const round1Execs = store.listExecutionsByTask(task.id);

    createAttachment("att-new");
    createAttachment("att-other");
    createAttachment("att-bad", { scanStatus: "blocked" });
    const { task: other } = tasks.create(actor, {
      title: "other",
      description: "",
      occurredAt: "2026-12-22T10:00:00.000Z",
      items: [{ category: "general", content: { description: "y" } }],
    });
    store.syncTaskAttachments(other.id, "t1", ["att-other"]);
    await expect(
      tasks.rerun(actor, task.id, { supplement: "x", attachment_ids: ["att-other"] }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      tasks.rerun(actor, task.id, { supplement: "x", attachment_ids: ["att-bad"] }),
    ).rejects.toMatchObject({ status: 400 });

    executionsMock.cancelForTask.mockClear();
    const rerun = await tasks.rerun(actor, task.id, {
      supplement: "新线索：查看 3 点后的日志",
      attachment_ids: ["att-new"],
    });
    expect(executionsMock.cancelForTask).toHaveBeenCalledWith(
      task.id,
      actor,
      expect.stringContaining("round 2"),
    );
    expect(rerun.task.status).toBe("running");
    expect(rerun.task.currentRound).toBe(2);
    expect(rerun.task.supplementCount).toBe(1);
    expect(rerun.task.rerunCount).toBe(1);
    expect(rerun.task.cleanup.status).toBe("not_started");
    expect(rerun.task.confirmedAt).toBeNull();
    expect(rerun.task.firstReportAt).not.toBeNull();
    expect(rerun.executions.filter((exec) => exec.round === 1)).toHaveLength(round1Execs.length);
    const round2Execs = rerun.executions.filter((exec) => exec.round === 2);
    expect(round2Execs.length).toBeGreaterThan(0);
    const supplementItem = rerun.task.items!.find((item) => item.category === "supplement")!;
    expect(supplementItem.content).toMatchObject({
      description: "新线索：查看 3 点后的日志",
      round: 2,
      attachmentIds: ["att-new"],
    });
    expect(store.getAttachment("att-new")?.taskId).toBe(task.id);
    expect(rerun.reportHistory.map((item) => item.round)).toEqual([1]);
    const taskEventTypes = rerun.events.map((event) => event.eventType);
    const i1 = taskEventTypes.indexOf("task.supplement_added");
    const i2 = taskEventTypes.indexOf("task.rerun_requested");
    const i3 = taskEventTypes.indexOf("task.rerun_started");
    expect(i1).toBeGreaterThanOrEqual(0);
    expect(i2).toBeGreaterThan(i1);
    expect(i3).toBeGreaterThan(i2);
    expect(store.listAudit({ tenantId: "t1", action: "task.rerun" })).toHaveLength(1);
    expect(rerun.telemetry.currentRound).toBe(2);
    expect(rerun.telemetry.roundStats).toHaveLength(2);

    const newResult = {
      summary: "新结论",
      findings: [
        { title: "新发现", evidence: [{ source: "new.log", location: "L2" }], confidence: 0.8, kind: "fact" as const },
      ],
      unknowns: [],
      next_steps: [],
    };
    settleRound(task.id, 2, newResult);
    const report2 = tasks.fallbackDeterministic(task.id, "round2");
    expect(report2?.round).toBe(2);
    const detail = tasks.getDetail(actor, task.id);
    expect(detail.task.status).toBe("awaiting_confirmation");
    expect(detail.reportHistory.map((item) => item.round)).toEqual([1, 2]);
    expect(detail.report?.id).toBe(report2!.id);
    expect(detail.report?.findings.map((finding) => finding.title)).toContain("新发现");
    expect(detail.report?.findings.map((finding) => finding.title)).not.toContain("旧发现");
    expect(detail.reportHistory[0]!.findings.map((finding) => finding.title)).toContain("旧发现");
    expect(tasks.getReport(actor, task.id, 1).id).toBe(detail.reportHistory[0]!.id);
    expect(tasks.getReport(actor, task.id).id).toBe(report2!.id);
    expect(tasks.getReports(actor, task.id).reportHistory).toHaveLength(2);
    expect(() => tasks.getReport(actor, task.id, 3)).toThrow(/不存在/);
    expect(tasks.getTelemetry(actor, task.id).currentRound).toBe(2);
    expect(detail.telemetry.totalRounds).toBe(2);
    expect(detail.telemetry.roundStats[0]).toMatchObject({
      round: 1,
      status: "superseded",
      rerunTriggered: true,
      reportId: detail.reportHistory[0]!.id,
    });
    expect(detail.telemetry.roundStats[1]).toMatchObject({
      round: 2,
      status: "awaiting_confirmation",
      rerunTriggered: false,
      reportId: report2!.id,
    });
    expect(detail.telemetry.marks.some((mark) => mark.type === "task.supplement_added" && mark.round === 2)).toBe(true);
    expect(detail.telemetry.eventCounts["task.rerun_started"]).toBe(1);
    expect(detail.telemetry.reportCount).toBe(2);
  });

  it("reruns a failed task without supplement or attachments as a new round", async () => {
    const task = await startTask("失败无补充重跑");
    store.updateTask(task.id, {
      status: "failed",
      finishedAt: Date.now(),
      error: "环境问题：agent 命令不存在",
    });
    const round1Execs = store.listExecutionsByTask(task.id);
    executionsMock.cancelForTask.mockClear();

    const rerun = await tasks.rerun(actor, task.id, {});
    expect(executionsMock.cancelForTask).toHaveBeenCalledWith(
      task.id,
      actor,
      expect.stringContaining("round 2"),
    );
    expect(rerun.task.status).toBe("running");
    expect(rerun.task.currentRound).toBe(2);
    expect(rerun.task.supplementCount).toBe(0);
    expect(rerun.task.rerunCount).toBe(1);
    expect(rerun.task.error).toBeNull();
    expect(rerun.task.finishedAt).toBeNull();
    expect((rerun.task.items ?? []).filter((item) => item.category === "supplement")).toHaveLength(0);
    expect(rerun.executions.filter((exec) => exec.round === 1)).toHaveLength(round1Execs.length);
    const round2Execs = rerun.executions.filter((exec) => exec.round === 2);
    expect(round2Execs.length).toBeGreaterThan(0);
    expect(round2Execs.every((exec) => exec.round === 2)).toBe(true);

    const taskEventTypes = rerun.events.filter((event) => event.source === "task").map((event) => event.eventType);
    expect(taskEventTypes).not.toContain("task.supplement_added");
    const requested = rerun.events.find((event) => event.eventType === "task.rerun_requested");
    const started = rerun.events.find((event) => event.eventType === "task.rerun_started");
    expect(requested?.payload).toMatchObject({ round: 2, withoutSupplement: true });
    expect(started?.payload).toMatchObject({ round: 2, withoutSupplement: true });
    expect(requested!.id).toBeLessThan(started!.id);

    const audits = store.listAudit({ tenantId: "t1", action: "task.rerun" });
    expect(audits).toHaveLength(1);
    expect(audits[0]!.detail).toMatchObject({
      round: 2,
      fromRound: 1,
      supplementLength: 0,
      newAttachmentIds: [],
      withoutSupplement: true,
      executionCount: round2Execs.length,
    });
    expect(rerun.telemetry.currentRound).toBe(2);
    expect(rerun.telemetry.roundStats).toHaveLength(2);
    expect(rerun.telemetry.marks.some((mark) => mark.type === "task.rerun_started" && mark.round === 2)).toBe(true);
  });

  it("only allows rerun from awaiting_confirmation or failed and allows cancelling awaiting_confirmation", async () => {
    const { task } = tasks.create(actor, {
      title: "状态限制",
      description: "",
      occurredAt: "2026-12-22T10:00:00.000Z",
      items: [{ category: "general", content: { description: "x" } }],
    });
    await expect(tasks.rerun(actor, task.id, { supplement: "x" })).rejects.toMatchObject({ status: 409 });
    await tasks.start(actor, task.id);
    await expect(tasks.rerun(actor, task.id, { supplement: "x" })).rejects.toMatchObject({ status: 409 });

    store.updateTask(task.id, { status: "failed", finishedAt: Date.now(), error: "boom" });
    const rerun = await tasks.rerun(actor, task.id, { supplement: "失败后补充" });
    expect(rerun.task.currentRound).toBe(2);
    expect(rerun.task.status).toBe("running");
    expect(rerun.task.error).toBeNull();
    expect(rerun.executions.filter((exec) => exec.round === 1).every((exec) => exec.status === "cancelled")).toBe(true);
    settleRound(task.id, 2);

    tasks.fallbackDeterministic(task.id, "round2");
    executionsMock.cleanupTaskResources.mockResolvedValueOnce(emptyCleanup());
    const completed = await tasks.complete(actor, task.id);
    expect(completed.task.status).toBe("completed");
    await expect(tasks.rerun(actor, task.id, { supplement: "again" })).rejects.toMatchObject({ status: 409 });

    const second = await startTask("待确认可取消");
    settleRound(second.id, 1);
    tasks.fallbackDeterministic(second.id, "round1");
    const cancelled = await tasks.cancel(actor, second.id, "user cancelled");
    expect(cancelled.task.status).toBe("cancelled");
    expect(cancelled.task.finishedAt).toBeTypeOf("number");
  });

  it("allows editing and restarting a cancelled draft as round 1", async () => {
    const { task } = tasks.create(actor, {
      title: "取消草稿",
      description: "before",
      occurredAt: "2026-12-22T10:00:00.000Z",
      repositories: [{ url: "https://example.com/a.git" }],
      items: [{ category: "general", content: { description: "x" } }],
    });
    const cancelled = await tasks.cancel(actor, task.id, "cancel draft");
    expect(cancelled.task.status).toBe("cancelled");

    const edited = tasks.updateDraft(actor, task.id, {
      title: "取消草稿已编辑",
      description: "after",
      repositories: [{ url: "https://example.com/b.git", branch: "main" }],
    });
    expect(edited.task.status).toBe("cancelled");
    expect(edited.task.title).toBe("取消草稿已编辑");
    expect(edited.task.repositories?.[0]?.url).toBe("https://example.com/b.git");

    const restarted = await tasks.start(actor, task.id, { agentType: "shell" });
    expect(restarted.task.status).toBe("running");
    expect(restarted.task.currentRound).toBe(1);
    expect(restarted.task.rerunCount).toBe(0);
    expect(restarted.task.supplementCount).toBe(0);
    expect(restarted.task.error).toBeNull();
    expect(restarted.task.finishedAt).toBeNull();
    expect(restarted.executions.length).toBeGreaterThan(0);
    expect(restarted.executions.every((exec) => exec.round === 1 && exec.agentType === "shell")).toBe(true);
    const eventTypes = restarted.events.map((event) => event.eventType);
    expect(eventTypes).toContain("task.planning");
    expect(eventTypes).toContain("task.started");
    const startAudit = store.listAudit({ tenantId: "t1", action: "task.start" });
    expect(startAudit).toHaveLength(1);
    expect(startAudit[0]!.detail).toMatchObject({ restartedFromCancelled: true, round: 1 });

    // Starting an already restarted task stays idempotent.
    const again = await tasks.start(actor, task.id);
    expect(again.task.status).toBe("running");
    expect(again.executions).toHaveLength(restarted.executions.length);
  });

  it("restarts a cancelled running task as the next round and keeps cancelled executions", async () => {
    const task = await startTask("运行中取消后重启");
    const cancelled = await tasks.cancel(actor, task.id, "stop running");
    expect(cancelled.task.status).toBe("cancelled");
    expect(cancelled.executions.every((exec) => exec.status === "cancelled")).toBe(true);

    const restarted = await tasks.start(actor, task.id);
    expect(restarted.task.status).toBe("running");
    expect(restarted.task.currentRound).toBe(2);
    expect(restarted.task.rerunCount).toBe(1);
    expect(restarted.task.supplementCount).toBe(0);
    expect(restarted.executions.filter((exec) => exec.round === 1).every((exec) => exec.status === "cancelled")).toBe(true);
    expect(restarted.executions.filter((exec) => exec.round === 2).length).toBeGreaterThan(0);
    expect(restarted.telemetry.roundStats.map((stat) => [stat.round, stat.status, stat.rerunTriggered])).toEqual([
      [1, "superseded", true],
      [2, "running", false],
    ]);
  });

  it("allows editing and restarting a cancelled task as a new round while preserving report history", async () => {
    const task = await startTask("取消后重启");
    settleRound(task.id, 1, {
      summary: "旧结论",
      findings: [
        {
          title: "旧发现",
          evidence: [{ source: "old.log", location: "L1" }],
          confidence: 0.9,
          kind: "fact",
        },
      ],
      unknowns: [],
      next_steps: [],
    });
    const report1 = tasks.fallbackDeterministic(task.id, "round1");
    expect(report1).not.toBeNull();
    const round1Executions = store.listExecutionsByTask(task.id);
    const cancelled = await tasks.cancel(actor, task.id, "stop awaiting");
    expect(cancelled.task.status).toBe("cancelled");

    const edited = tasks.updateDraft(actor, task.id, {
      title: "取消后重启（已编辑）",
      description: "新描述",
    });
    expect(edited.task.status).toBe("cancelled");
    expect(edited.task.title).toBe("取消后重启（已编辑）");

    executionsMock.cancelForTask.mockClear();
    const restarted = await tasks.start(actor, task.id, { agentType: "shell" });
    expect(executionsMock.cancelForTask).toHaveBeenCalledWith(
      task.id,
      actor,
      expect.stringContaining("restart round 2"),
    );
    expect(restarted.task.status).toBe("running");
    expect(restarted.task.currentRound).toBe(2);
    expect(restarted.task.rerunCount).toBe(1);
    expect(restarted.task.supplementCount).toBe(0);
    expect(restarted.task.finishedAt).toBeNull();
    expect(restarted.task.error).toBeNull();
    expect(restarted.task.firstReportAt).toBe(report1!.createdAt);
    expect(restarted.task.confirmedAt).toBeNull();
    expect(restarted.reportHistory.map((item) => item.round)).toEqual([1]);
    expect(restarted.executions.filter((exec) => exec.round === 1)).toHaveLength(round1Executions.length);
    expect(restarted.executions.filter((exec) => exec.round === 2).length).toBeGreaterThan(0);
    expect(
      restarted.events.some(
        (event) =>
          event.eventType === "task.rerun_requested" &&
          event.payload?.round === 2 &&
          event.payload?.restart === true,
      ),
    ).toBe(true);
    expect(
      restarted.events.some(
        (event) =>
          event.eventType === "task.rerun_started" &&
          event.payload?.round === 2 &&
          event.payload?.restart === true,
      ),
    ).toBe(true);
    expect(restarted.telemetry.currentRound).toBe(2);
    expect(restarted.telemetry.roundStats).toHaveLength(2);
    expect(restarted.telemetry.roundStats[0]).toMatchObject({
      round: 1,
      status: "superseded",
      rerunTriggered: true,
      reportId: report1!.id,
    });
    expect(restarted.telemetry.roundStats[1]).toMatchObject({
      round: 2,
      status: "running",
      rerunTriggered: false,
    });
    const audit = store.listAudit({ tenantId: "t1", action: "task.start" });
    expect(
      audit.some(
        (log) => log.detail?.restartedFromCancelled === true && log.detail?.round === 2,
      ),
    ).toBe(true);

    settleRound(task.id, 2, {
      summary: "第二轮结论",
      findings: [
        {
          title: "新发现",
          evidence: [{ source: "new.log", location: "L2" }],
          confidence: 0.8,
          kind: "fact",
        },
      ],
      unknowns: [],
      next_steps: [],
    });
    const report2 = tasks.fallbackDeterministic(task.id, "round2");
    expect(report2?.round).toBe(2);
    const detail = tasks.getDetail(actor, task.id);
    expect(detail.task.status).toBe("awaiting_confirmation");
    expect(detail.reportHistory.map((item) => item.round)).toEqual([1, 2]);
    expect(detail.reportHistory[0]!.findings.map((finding) => finding.title)).toContain("旧发现");
    expect(detail.reportHistory[1]!.findings.map((finding) => finding.title)).toContain("新发现");
    expect(detail.report?.findings.map((finding) => finding.title)).toContain("新发现");
    expect(detail.report?.findings.map((finding) => finding.title)).not.toContain("旧发现");
  });
});
