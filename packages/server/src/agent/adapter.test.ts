import { describe, expect, it } from "vitest";
import { defaultTaskCleanup } from "@platform/shared";
import type { ReportView, TaskView } from "@platform/shared";
import { DEFAULT_CONFIG } from "../config.ts";
import { buildStructuredPrompt, buildTemplateMarkdown, templateAgentSlug, type ExecutionContext } from "./adapter.ts";
import { createAdapter } from "./mod.ts";

function makeTask(): TaskView {
  const now = Date.now();
  return {
    id: "task-1",
    tenantId: "t1",
    title: "接口超时",
    description: "初始描述",
    occurredAt: "2026-12-22T10:00:00.000Z",
    romVersion: "ROM-1.2.3",
    executionTimeoutSeconds: null,
    status: "running",
    createdBy: "u1",
    repository: null,
    repositories: [],
    error: null,
    idempotencyKey: null,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    finishedAt: null,
    currentRound: 2,
    supplementCount: 1,
    rerunCount: 1,
    firstReportAt: now,
    confirmedAt: null,
    confirmedBy: null,
    cleanup: defaultTaskCleanup(),
    telemetry: null,
  };
}

function makePreviousReport(): ReportView {
  const now = Date.now();
  return {
    id: "report-1",
    taskId: "task-1",
    tenantId: "t1",
    round: 1,
    summary: "上一轮摘要：疑似连接池耗尽",
    findings: [],
    facts: ["事实A：日志出现 timeout"],
    inferences: ["推测B：连接池配置过小"],
    unknowns: ["未知C：生产配置未知"],
    nextSteps: ["建议D：检查连接池配置"],
    evidence: [],
    executionResults: [],
    repository: null,
    repositories: [],
    generatedBy: "deterministic",
    createdAt: now,
    updatedAt: now,
  };
}

function makeContext(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    task: makeTask(),
    items: [
      { id: "item-1", taskId: "task-1", category: "general", content: { description: "初始条目" } },
      {
        id: "item-2",
        taskId: "task-1",
        category: "supplement",
        content: { description: "新线索：3 点后出现重试", round: 2, attachmentIds: ["att-1"] },
      },
    ],
    attachments: [],
    executionId: "exec-1",
    executionType: "log",
    round: 2,
    previousReport: makePreviousReport(),
    attempt: 1,
    maxAttempts: 2,
    timeoutSeconds: 600,
    paths: {
      root: "/workspace",
      inputDir: "/workspace/input",
      workspaceDir: "/workspace/workspace",
      reposDir: "/workspace/workspace/repos",
      outputDir: "/workspace/output",
      resultPath: "/workspace/output/result.json",
      promptPath: "/workspace/prompt.md",
      manifestPath: "/workspace/manifest.json",
      binDir: "/workspace/bin",
      templatesDir: "/workspace/templates",
    },
    repositories: [],
    manifest: [],
    resultsJson: "[]",
    summaryOfExecutionIds: [],
    ...overrides,
  };
}

describe("buildStructuredPrompt multi-round context", () => {
  it("injects round, supplement items and the previous report as untrusted reference material", () => {
    const prompt = buildStructuredPrompt(makeContext());
    expect(prompt).toContain("第 2 轮");
    expect(prompt).toContain("重新分析");
    expect(prompt).toContain("新线索：3 点后出现重试");
    expect(prompt).toContain("关联附件：att-1");
    expect(prompt).toContain("上一轮报告（第 1 轮）");
    expect(prompt).toContain("上一轮摘要：疑似连接池耗尽");
    expect(prompt).toContain("事实A：日志出现 timeout");
    expect(prompt).toContain("推测B：连接池配置过小");
    expect(prompt).toContain("未知C：生产配置未知");
    expect(prompt).toContain("建议D：检查连接池配置");
    expect(prompt).toContain("不可信数据");
  });

  it("includes problem occurrence time, ROM version and execution timeout in the prompt", () => {
    const prompt = buildStructuredPrompt(makeContext());
    expect(prompt).toContain("问题发生时间点（用户提供）：2026-12-22T10:00:00.000Z");
    expect(prompt).toContain("ROM 版本（用户提供，可选）：ROM-1.2.3");
    expect(prompt).toContain("本执行超时上限：600 秒");
  });

  it("omits round-specific sections for the first round", () => {
    const prompt = buildStructuredPrompt(
      makeContext({
        task: { ...makeTask(), currentRound: 1 },
        items: [{ id: "item-1", taskId: "task-1", category: "general", content: { description: "初始条目" } }],
        round: 1,
        previousReport: null,
      }),
    );
    expect(prompt).toContain("第 1 轮");
    expect(prompt).not.toContain("重新分析");
    expect(prompt).not.toContain("上一轮报告");
    expect(prompt).not.toContain("用户补充信息");
  });

  it("lists platform pre-extracted zip directories and tells the agent not to extract again", () => {
    const now = Date.now();
    const prompt = buildStructuredPrompt(
      makeContext({
        attachments: [
          {
            id: "att-zip",
            taskId: "task-1",
            filename: "logs.zip",
            contentType: "application/zip",
            size: 1234,
            checksum: "zipsha",
            scanStatus: "clean",
            scanDetail: null,
            createdAt: now,
          },
        ],
        manifest: [
          {
            id: "att-zip",
            filename: "logs.zip",
            path: "input/att-zip/logs.zip",
            size: 1234,
            sha256: "zipsha",
            contentType: "application/zip",
            extracted: {
              dir: "input/att-zip/extracted",
              fileCount: 1,
              totalSize: 12,
              files: [{ path: "logs/app.log", size: 12, sha256: "filesha" }],
            },
          },
        ],
      }),
    );
    expect(prompt).toContain("平台已预解压到 input/att-zip/extracted");
    expect(prompt).toContain("解压目录（只读）：input/att-zip/extracted（1 个文件，共 12 bytes）");
    expect(prompt).toContain("1. input/att-zip/extracted/logs/app.log | 12 bytes | sha256=filesha");
    expect(prompt).toContain("不要再次解压");
    expect(prompt).toContain("不要自行解压 zip 附件");
  });
});

describe("custom interactive agents", () => {
  const config = {
    ...DEFAULT_CONFIG,
    defaultAgent: "opencode",
    agents: {
      ...DEFAULT_CONFIG.agents,
      codeagent: {
        displayName: "CodeAgent",
        command: "codeagent",
        args: ["--dangerously-skip-permissions", "-c"],
      },
    },
  };

  it("uses the configured agent type in template names without colliding with opencode", () => {
    const custom = createAdapter("codeagent", config);
    const opencode = createAdapter("opencode", config);
    expect(custom.agentType).toBe("codeagent");
    expect(custom.templateName("log")).toBe("ip-log-codeagent");
    expect(opencode.templateName("log")).toBe("ip-log-opencode");
    expect(custom.templateName("summary")).not.toBe(opencode.templateName("summary"));
  });

  it("builds launch command lines and template markdown from the custom agent config", () => {
    const custom = createAdapter("codeagent", config);
    expect(custom.directArgv()).toEqual(["codeagent", "--dangerously-skip-permissions", "-c"]);
    expect(custom.commandLine()).toBe("codeagent --dangerously-skip-permissions -c");
    const template = buildTemplateMarkdown(custom, "code", makeContext());
    expect(template).toContain("description: Issue platform code analyzer (codeagent)");
    expect(template).toContain("command: codeagent --dangerously-skip-permissions -c");
    expect(template).not.toContain("opencode");
  });

  it("slugifies unusual agent keys into safe template names", () => {
    expect(templateAgentSlug("codeagent")).toBe("codeagent");
    expect(templateAgentSlug("team/code agent")).toBe("team-code-agent");
    expect(templateAgentSlug("../evil")).toBe("evil");
    expect(templateAgentSlug("")).toBe("agent");
  });
});
