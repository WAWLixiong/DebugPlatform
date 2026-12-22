import { describe, expect, it } from "vitest";
import type { AttachmentView, RepositorySpec, TaskView } from "@platform/shared";
import { DEFAULT_CONFIG, type PlatformConfig } from "../config.ts";
import { planExecutions, validateRepositories, validateRepository } from "./planner.ts";

function makeConfig(overrides: Partial<PlatformConfig> = {}): PlatformConfig {
  return { ...structuredClone(DEFAULT_CONFIG), ...overrides };
}

function makeTask(
  repository: RepositorySpec | null = null,
  repositories?: RepositorySpec[],
): TaskView {
  const now = Date.now();
  const repos = repositories ?? (repository ? [repository] : []);
  return {
    id: "task-1",
    tenantId: "default",
    title: "502 error",
    description: "desc",
    occurredAt: "2026-12-22T10:00:00.000Z",
    romVersion: null,
    executionTimeoutSeconds: null,
    status: "draft",
    createdBy: "user-1",
    repository: repos[0] ?? null,
    repositories: repos,
    error: null,
    idempotencyKey: null,
    createdAt: now,
    updatedAt: now,
    startedAt: null,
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

function attachment(id: string, filename: string, contentType: string, scanStatus = "clean"): AttachmentView {
  return {
    id,
    taskId: null,
    filename,
    contentType,
    size: 10,
    checksum: "abc",
    scanStatus,
    scanDetail: null,
    createdAt: Date.now(),
  };
}

describe("planExecutions", () => {
  it("plans a log execution for a plain description without attachments", () => {
    const plans = planExecutions({ task: makeTask(), items: [], attachments: [], config: makeConfig() });
    expect(plans.map((p) => p.executionType)).toEqual(["log"]);
    expect(plans[0]!.agentType).toBe("opencode");
    expect(plans[0]!.requirements.agents).toEqual(["opencode"]);
  });

  it("plans image only when only image attachments are present", () => {
    const plans = planExecutions({
      task: makeTask(),
      items: [],
      attachments: [attachment("a1", "shot.png", "image/png")],
      config: makeConfig(),
    });
    expect(plans.map((p) => p.executionType)).toEqual(["image"]);
  });

  it("plans log + image for mixed attachments", () => {
    const plans = planExecutions({
      task: makeTask(),
      items: [],
      attachments: [attachment("a1", "shot.png", "image/png"), attachment("a2", "app.log", "text/plain")],
      config: makeConfig(),
    });
    expect(plans.map((p) => p.executionType)).toEqual(["log", "image"]);
  });

  it("plans code + validation when a repository is provided, requiring git capability", () => {
    const plans = planExecutions({
      task: makeTask({ url: "https://example.com/repo.git", branch: "main", commit: null }),
      items: [],
      attachments: [attachment("a1", "app.log", "text/plain")],
      config: makeConfig(),
    });
    expect(plans.map((p) => p.executionType)).toEqual(["log", "code", "validation"]);
    const code = plans.find((p) => p.executionType === "code")!;
    expect(code.requirements.needsRepository).toBe(true);
    expect(code.requirements.capabilities).toEqual({ git: true });
    expect(code.timeoutSeconds).toBe(DEFAULT_CONFIG.defaultExecutionTimeoutSec);
    expect(DEFAULT_CONFIG.defaultExecutionTimeoutSec).toBe(3600);
    expect(plans.every((p) => p.timeoutSeconds === 3600)).toBe(true);
  });

  it("uses the per-task execution timeout override for every analysis execution", () => {
    const task = { ...makeTask({ url: "https://example.com/repo.git", branch: "main", commit: null }), executionTimeoutSeconds: 900 };
    const plans = planExecutions({
      task,
      items: [],
      attachments: [attachment("a1", "app.log", "text/plain")],
      config: makeConfig({ defaultExecutionTimeoutSec: 3600 }),
    });
    expect(plans.map((p) => p.executionType)).toEqual(["log", "code", "validation"]);
    expect(plans.every((p) => p.timeoutSeconds === 900)).toBe(true);
  });

  it("plans code + validation when multiple repositories are provided", () => {
    const plans = planExecutions({
      task: makeTask(null, [
        { url: "https://example.com/service-a.git", branch: "main", commit: null },
        { url: "https://example.com/service-b.git", branch: "release", commit: "abcdef1" },
      ]),
      items: [],
      attachments: [attachment("a1", "app.log", "text/plain")],
      config: makeConfig(),
    });
    expect(plans.map((p) => p.executionType)).toEqual(["log", "code", "validation"]);
    for (const plan of plans.filter((p) => p.executionType === "code" || p.executionType === "validation")) {
      expect(plan.requirements.needsRepository).toBe(true);
      expect(plan.requirements.capabilities).toEqual({ git: true });
    }
  });

  it("ignores non-clean attachments", () => {
    const plans = planExecutions({
      task: makeTask(),
      items: [],
      attachments: [attachment("a1", "evil.png", "image/png", "rejected")],
      config: makeConfig(),
    });
    expect(plans.map((p) => p.executionType)).toEqual(["log"]);
  });

  it("uses the requested agent type and rejects unknown ones", () => {
    const plans = planExecutions({ task: makeTask(), items: [], attachments: [], config: makeConfig(), agentType: "shell" });
    expect(plans[0]!.agentType).toBe("shell");
    expect(() =>
      planExecutions({ task: makeTask(), items: [], attachments: [], config: makeConfig(), agentType: "nope" }),
    ).toThrow(/Agent/);
  });

  it("caps planned executions by maxTaskExecutionCount and prioritizes log/code/image/validation", () => {
    const plans = planExecutions({
      task: makeTask({ url: "https://example.com/repo.git", branch: null, commit: null }),
      items: [],
      attachments: [attachment("a1", "shot.png", "image/png"), attachment("a2", "app.log", "text/plain")],
      config: makeConfig({ maxTaskExecutionCount: 2, summaryMode: "agent" }),
    });
    expect(plans.map((p) => p.executionType)).toEqual(["log", "code"]);
  });
});

describe("validateRepository", () => {
  it("accepts supported git URL forms and normalizes optional fields", () => {
    expect(validateRepository({ url: "https://example.com/a.git" })).toEqual({
      url: "https://example.com/a.git",
      branch: null,
      commit: null,
    });
    expect(validateRepository({ url: "git@github.com:org/repo.git", branch: "dev", commit: "abc1234" })?.commit).toBe("abc1234");
    expect(validateRepository(null)).toBeNull();
  });

  it("rejects option-like URLs, unsupported schemes and invalid branch/commit", () => {
    expect(() => validateRepository({ url: "--upload-pack=evil" })).toThrow();
    expect(() => validateRepository({ url: "ftp://example.com/repo" })).toThrow();
    expect(() => validateRepository({ url: "https://example.com/a.git", branch: "bad branch" })).toThrow();
    expect(() => validateRepository({ url: "https://example.com/a.git", commit: "not-a-sha" })).toThrow();
    expect(() => validateRepository({ url: "https://example.com/a.git", commit: "abc" })).toThrow();
  });
});

describe("validateRepositories", () => {
  it("validates and normalizes multiple repositories", () => {
    expect(
      validateRepositories([
        { url: "https://example.com/a.git" },
        { url: "git@github.com:org/b.git", branch: "dev", commit: "abc1234" },
      ]),
    ).toEqual([
      { url: "https://example.com/a.git", branch: null, commit: null },
      { url: "git@github.com:org/b.git", branch: "dev", commit: "abc1234" },
    ]);
    expect(validateRepositories(null)).toEqual([]);
    expect(validateRepositories([])).toEqual([]);
  });

  it("rejects non-arrays, duplicates, invalid entries and excessive counts", () => {
    expect(() => validateRepositories({ url: "https://example.com/a.git" })).toThrow(/必须是数组/);
    expect(() => validateRepositories([null])).toThrow(/格式不正确/);
    expect(() =>
      validateRepositories([
        { url: "https://example.com/a.git", branch: "main" },
        { url: "https://example.com/a.git", branch: "main" },
      ]),
    ).toThrow(/重复/);
    expect(() =>
      validateRepositories(Array.from({ length: 11 }, (_, i) => ({ url: `https://example.com/${i}.git` }))),
    ).toThrow(/最多/);
    // Same URL with a different branch/commit is allowed.
    expect(
      validateRepositories([
        { url: "https://example.com/a.git", branch: "main" },
        { url: "https://example.com/a.git", branch: "release" },
      ]),
    ).toHaveLength(2);
  });
});
