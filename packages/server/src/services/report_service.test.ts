import { describe, expect, it } from "vitest";
import type { ExecutionResult, ExecutionView, RepositorySpec, TaskView } from "@platform/shared";
import { buildDeterministicReport, buildSummaryReport } from "./report_service.ts";

function makeTask(
  repositories: RepositorySpec[] = [
    { url: "https://example.com/repo.git", branch: "main", commit: null },
  ],
): TaskView {
  const now = Date.now();
  return {
    id: "task-1",
    tenantId: "default",
    title: "接口 502",
    description: "desc",
    occurredAt: "2026-12-22T10:00:00.000Z",
    romVersion: null,
    executionTimeoutSeconds: null,
    status: "aggregating",
    createdBy: "u1",
    repository: repositories[0] ?? null,
    repositories,
    error: null,
    idempotencyKey: null,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    finishedAt: null,
    currentRound: 1,
    supplementCount: 0,
    rerunCount: 0,
    firstReportAt: null,
    confirmedAt: null,
    confirmedBy: null,
    cleanup: {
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
    },
    telemetry: null,
  };
}

function makeExecution(id: string, overrides: Partial<ExecutionView> = {}): ExecutionView {
  const now = Date.now();
  return {
    id,
    taskId: "task-1",
    tenantId: "default",
    machineId: "m1",
    machineName: "wsl",
    executionType: "log",
    agentType: "shell",
    status: "completed",
    round: 1,
    workspace: null,
    terminalAddress: null,
    attempt: 1,
    maxAttempts: 2,
    prompt: null,
    requirements: {},
    outputSchema: null,
    timeoutSeconds: 600,
    startedAt: now,
    finishedAt: now,
    exitCode: 0,
    error: null,
    schedulerReason: null,
    result: null,
    resultValid: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

const logResult: ExecutionResult = {
  summary: "日志显示上游连接被拒绝",
  findings: [
    {
      title: "order-service 连接被拒绝",
      evidence: [{ source: "smoke.log", location: "L2", excerpt: "connection refused" }],
      confidence: 0.9,
      kind: "fact",
    },
    {
      title: "可能是上游服务未启动",
      evidence: [{ source: "smoke.log", location: "L2" }],
      confidence: 0.5,
      kind: "inference",
    },
  ],
  unknowns: ["生产环境是否同样配置"],
  next_steps: ["检查 order-service 进程"],
  facts: ["502 出现在 10:00:02"],
  inferences: ["部署变更可能导致上游未启动"],
};

describe("buildDeterministicReport", () => {
  it("aggregates execution results into facts/inferences/unknowns with evidence", () => {
    const exec = makeExecution("exec-1", {
      result: logResult,
      requirements: {
        snapshotKey: "snapshots/task-1/exec-1.txt",
        resultKey: "results/task-1/exec-1.json",
        resolvedRepository: { url: "https://example.com/repo.git", branch: "main", commit: "deadbeef", path: "/repo" },
      },
    });
    const failed = makeExecution("exec-2", {
      executionType: "code",
      status: "failed",
      error: "git clone failed",
      result: null,
      resultValid: false,
    });
    const report = buildDeterministicReport(makeTask(), [exec, failed]);
    expect(report.generatedBy).toBe("deterministic");
    expect(report.findings).toHaveLength(2);
    expect(report.facts).toContain("502 出现在 10:00:02");
    expect(report.facts).toContain("order-service 连接被拒绝");
    expect(report.inferences).toContain("部署变更可能导致上游未启动");
    expect(report.inferences).toContain("可能是上游服务未启动");
    expect(report.unknowns).toContain("生产环境是否同样配置");
    expect(report.unknowns.some((item) => item.includes("exec-2") && item.includes("git clone failed"))).toBe(true);
    expect(report.nextSteps).toContain("检查 order-service 进程");
    expect(report.nextSteps.some((item) => item.includes("exec-2"))).toBe(true);
    expect(report.evidence.some((item) => item.source === "terminal-snapshot" && item.location === "snapshots/task-1/exec-1.txt")).toBe(true);
    expect(report.evidence.some((item) => item.source === "result-json" && item.location === "results/task-1/exec-1.json")).toBe(true);
    expect(report.evidence.some((item) => item.source === "repository" && item.location === "https://example.com/repo.git@deadbeef")).toBe(true);
    expect(report.evidence.some((item) => item.source === "smoke.log" && item.executionId === "exec-1")).toBe(true);
    expect(report.repository?.commit).toBe("deadbeef");
    expect(report.executionResults).toHaveLength(2);
    expect(report.executionResults.find((item) => item.executionId === "exec-2")?.error).toBe("git clone failed");
  });

  it("never includes summary executions in the analysis list", () => {
    const summary = makeExecution("exec-s", { executionType: "summary", result: logResult });
    const report = buildDeterministicReport(makeTask(), [summary]);
    expect(report.findings).toHaveLength(0);
    expect(report.executionResults).toHaveLength(0);
  });

  it("only aggregates executions from the task's current round", () => {
    const oldExec = makeExecution("exec-old", {
      round: 1,
      result: {
        summary: "旧结论",
        findings: [{ title: "旧发现", evidence: [{ source: "old.log", location: "L1" }], confidence: 0.9, kind: "fact" }],
        facts: ["旧事实"],
        unknowns: ["旧未知"],
        next_steps: [],
      },
    });
    const newExec = makeExecution("exec-new", {
      round: 2,
      result: {
        summary: "新结论",
        findings: [{ title: "新发现", evidence: [{ source: "new.log", location: "L2" }], confidence: 0.8, kind: "fact" }],
        facts: ["新事实"],
        unknowns: ["新未知"],
        next_steps: [],
      },
    });
    const task = makeTask();
    task.currentRound = 2;
    const report = buildDeterministicReport(task, [oldExec, newExec]);
    expect(report.findings.map((item) => item.title)).toEqual(["新发现"]);
    expect(report.facts).toContain("新事实");
    expect(report.facts).not.toContain("旧事实");
    expect(report.unknowns).toContain("新未知");
    expect(report.unknowns).not.toContain("旧未知");
    expect(report.executionResults.map((item) => item.executionId)).toEqual(["exec-new"]);
    expect(report.evidence.some((item) => item.source === "old.log")).toBe(false);
  });

  it("resolves commits and emits evidence for every repository", () => {
    const task = makeTask([
      { url: "https://example.com/service-a.git", branch: "main", commit: null },
      { url: "https://example.com/service-b.git", branch: null, commit: null },
    ]);
    const exec = makeExecution("exec-code", {
      executionType: "code",
      result: logResult,
      requirements: {
        resolvedRepositories: [
          { url: "https://example.com/service-a.git", branch: "main", commit: "aaaaaaa", path: "/repos/repo-1" },
          { url: "https://example.com/service-b.git", branch: "release", commit: "bbbbbbb", path: "/repos/repo-2" },
        ],
      },
    });
    const report = buildDeterministicReport(task, [exec]);
    expect(report.repositories).toEqual([
      { url: "https://example.com/service-a.git", branch: "main", commit: "aaaaaaa" },
      { url: "https://example.com/service-b.git", branch: "release", commit: "bbbbbbb" },
    ]);
    expect(report.repository?.url).toBe("https://example.com/service-a.git");
    expect(report.evidence.filter((item) => item.source === "repository")).toHaveLength(2);
    expect(report.evidence.some((item) => item.location === "https://example.com/service-a.git@aaaaaaa")).toBe(true);
    expect(report.evidence.some((item) => item.location === "https://example.com/service-b.git@bbbbbbb")).toBe(true);
  });
});

describe("buildSummaryReport", () => {
  it("uses summary-agent findings but merges evidence from all sub-executions", () => {
    const exec = makeExecution("exec-1", {
      result: logResult,
      requirements: { resultKey: "results/task-1/exec-1.json" },
    });
    const summaryResult: ExecutionResult = {
      summary: "综合结论：上游未启动",
      findings: [
        {
          title: "上游 order-service 不可用",
          evidence: [{ source: "smoke.log", location: "L2", excerpt: "connection refused" }],
          confidence: 0.85,
          kind: "fact",
        },
      ],
      unknowns: ["待确认"],
      next_steps: ["重启上游服务"],
      facts: ["日志有 connection refused"],
      inferences: ["上游未启动"],
    };
    const report = buildSummaryReport(makeTask(), [exec], summaryResult, "exec-summary");
    expect(report.generatedBy).toBe("summary-agent");
    expect(report.summary).toBe("综合结论：上游未启动");
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]!.evidence[0]!.executionId).toBe("exec-summary");
    expect(report.evidence.some((item) => item.source === "smoke.log" && item.executionId === "exec-1")).toBe(true);
    expect(report.evidence.some((item) => item.source === "result-json" && item.location === "results/task-1/exec-1.json")).toBe(true);
    expect(report.facts).toContain("日志有 connection refused");
    expect(report.inferences).toContain("上游未启动");
    expect(report.executionResults.map((item) => item.executionId)).toEqual(["exec-1"]);
  });

  it("only merges sub-executions from the current round", () => {
    const oldExec = makeExecution("exec-old", { round: 1, result: logResult });
    const newExec = makeExecution("exec-new", {
      round: 2,
      result: logResult,
      requirements: { resultKey: "results/task-1/exec-new.json" },
    });
    const task = makeTask();
    task.currentRound = 2;
    const summaryResult: ExecutionResult = {
      summary: "第二轮综合结论",
      findings: [],
      unknowns: [],
      next_steps: [],
    };
    const report = buildSummaryReport(task, [oldExec, newExec], summaryResult, "exec-summary");
    expect(report.executionResults.map((item) => item.executionId)).toEqual(["exec-new"]);
    expect(report.evidence.some((item) => item.location === "results/task-1/exec-new.json")).toBe(true);
    expect(report.evidence.some((item) => item.executionId === "exec-old")).toBe(false);
  });
});
