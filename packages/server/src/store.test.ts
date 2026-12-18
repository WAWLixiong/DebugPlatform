import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PlatformStore } from "./store.ts";

let tmpDir = "";
let store: PlatformStore;

function seedTenantAndUsers() {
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
  store.createUser({
    id: "u-member",
    tenantId: "t1",
    username: "member",
    displayName: "Member",
    passwordHash: "x",
    passwordSalt: "y",
    role: "member",
  });
}

function createTask(id: string, createdBy = "u-admin", idempotencyKey: string | null = null) {
  return store.createTask({
    id,
    tenantId: "t1",
    title: `task ${id}`,
    description: "",
    status: "queued",
    createdBy,
    repository: null,
    idempotencyKey,
    items: [],
    attachmentIds: [],
  });
}

function createExecution(id: string, agentType = "shell", requirements: Record<string, unknown> = {}) {
  return store.createExecution({
    id,
    taskId: "task-1",
    tenantId: "t1",
    machineId: null,
    executionType: "log",
    agentType,
    status: "pending",
    workspace: null,
    terminalAddress: null,
    attempt: 0,
    maxAttempts: 2,
    prompt: null,
    requirements: { agents: [agentType], ...requirements },
    outputSchema: null,
    timeoutSeconds: 600,
    schedulerReason: null,
    createdAt: Date.now(),
  });
}

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "issue-platform-store-"));
  store = new PlatformStore(path.join(tmpDir, "test.db"));
  seedTenantAndUsers();
  createTask("task-1");
});

afterEach(() => {
  store.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("PlatformStore", () => {
  it("enforces idempotency keys per tenant", () => {
    createTask("task-2", "u-admin", "key-1");
    expect(store.findTaskByIdempotency("t1", "key-1")?.id).toBe("task-2");
    expect(store.findTaskByIdempotency("t1", "missing")).toBeNull();
    expect(store.findTaskByIdempotency("t2", "key-1")).toBeNull();
  });

  it("reserves machines atomically honoring agent capability, concurrency and global limits", () => {
    store.upsertMachine({
      id: "m-local",
      hcName: null,
      displayName: "local",
      status: "online",
      hcState: "connected",
      hcVersion: "0.1.23",
      host: "local",
      maxConcurrent: 1,
    });
    store.updateMachine("m-local", { capabilities: { home: "C:/Users/x", git: "git" }, agentTypes: ["opencode"] });
    store.upsertMachine({
      id: "m-wsl",
      hcName: "wsl",
      displayName: "wsl",
      status: "online",
      hcState: "connected",
      hcVersion: "0.1.23",
      host: "wsl-host",
      maxConcurrent: 1,
    });
    store.updateMachine("m-wsl", { capabilities: { home: "/home/x", git: "/usr/bin/git" }, agentTypes: ["shell"] });

    createExecution("e-shell-1", "shell");
    createExecution("e-shell-2", "shell");
    createExecution("e-open-1", "opencode");
    createExecution("e-git-1", "shell", { capabilities: { git: true } });

    const first = store.reserveMachineForExecution("e-shell-1", 10);
    expect(first).toMatchObject({ machineId: "m-wsl", reason: "reserved" });

    // wsl is now full -> second shell execution cannot be scheduled.
    const second = store.reserveMachineForExecution("e-shell-2", 10);
    expect(second.machineId).toBeNull();
    expect(second.reason).toContain("concurrency full");

    // opencode goes to local.
    expect(store.reserveMachineForExecution("e-open-1", 10).machineId).toBe("m-local");

    // Global limit reached (2 active) blocks everything.
    const globalLimited = store.reserveMachineForExecution("e-git-1", 2);
    expect(globalLimited.machineId).toBeNull();
    expect(globalLimited.reason).toContain("global concurrency limit");

    // Already scheduled execution is no longer pending.
    expect(store.reserveMachineForExecution("e-shell-1", 10).reason).toBe("execution is not pending");
  });

  it("excludes machines that lack a required capability", () => {
    store.upsertMachine({
      id: "m-wsl",
      hcName: "wsl",
      displayName: "wsl",
      status: "online",
      hcState: "connected",
      hcVersion: "0.1.23",
      host: "wsl-host",
      maxConcurrent: 2,
    });
    store.updateMachine("m-wsl", { capabilities: { home: "/home/x", git: null }, agentTypes: ["shell"] });
    createExecution("e-git", "shell", { capabilities: { git: true } });
    const result = store.reserveMachineForExecution("e-git", 10);
    expect(result.machineId).toBeNull();
    expect(result.reason).toContain("missing capability git=true");
  });

  it("enforces a single controller per agent session with lease expiry", async () => {
    store.createAgentSession({
      id: "sess-1",
      executionId: "exec-x",
      taskId: "task-1",
      tenantId: "t1",
      agentType: "shell",
      terminalAddress: "abc123",
    });
    expect(store.getAgentSession("sess-1")?.agentStatus).toBe("unknown");
    expect(store.getAgentSession("sess-1")?.interactionMode).toBe("terminal");

    const acquired = store.acquireControl("sess-1", "u-admin", 60_000);
    expect(acquired.ok).toBe(true);
    expect(acquired.session?.controllerUserId).toBe("u-admin");

    // Same user can renew / re-acquire.
    expect(store.acquireControl("sess-1", "u-admin", 60_000).ok).toBe(true);
    expect(store.renewControl("sess-1", "u-admin", 60_000)).toBe(true);

    // Another user is rejected while the lease is active.
    const denied = store.acquireControl("sess-1", "u-member", 60_000);
    expect(denied.ok).toBe(false);
    expect(denied.reason).toContain("another user");
    expect(store.renewControl("sess-1", "u-member", 60_000)).toBe(false);

    // Releasing by a non-controller does nothing.
    store.releaseControl("sess-1", "u-member");
    expect(store.getAgentSession("sess-1")?.controllerUserId).toBe("u-admin");

    // Explicit release frees the lease.
    store.releaseControl("sess-1", "u-admin");
    expect(store.getAgentSession("sess-1")?.controllerUserId).toBeNull();
    expect(store.acquireControl("sess-1", "u-member", 60_000).ok).toBe(true);

    // Expired leases are cleaned up and can be taken over.
    store.releaseControl("sess-1", "u-member");
    store.acquireControl("sess-1", "u-admin", 20);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(store.expireControlLeases()).toBeGreaterThanOrEqual(1);
    expect(store.getAgentSession("sess-1")?.controllerUserId).toBeNull();
    expect(store.acquireControl("sess-1", "u-admin", 60_000).ok).toBe(true);
  });

  it("deduplicates open alerts by source + message", () => {
    const first = store.createAlert({ id: "alert-1", severity: "warning", source: "machine", message: "wsl offline", payload: { id: "m-wsl" } });
    const second = store.createAlert({ id: "alert-2", severity: "warning", source: "machine", message: "wsl offline", payload: { id: "m-wsl" } });
    expect(second.id).toBe(first.id);
    expect(store.listAlerts("open")).toHaveLength(1);
    store.resolveAlert(first.id);
    expect(store.listAlerts("open")).toHaveLength(0);
    const third = store.createAlert({ id: "alert-3", severity: "warning", source: "machine", message: "wsl offline" });
    expect(third.id).not.toBe(first.id);
  });

  it("keeps task listing scoped by tenant and creator", () => {
    createTask("task-2", "u-member");
    expect(store.listTasks({ tenantId: "t1" }).map((t) => t.id).sort()).toEqual(["task-1", "task-2"]);
    expect(store.listTasks({ tenantId: "t1", createdBy: "u-member" }).map((t) => t.id)).toEqual(["task-2"]);
    expect(store.listTasks({ tenantId: "t2" })).toEqual([]);
  });

  it("syncs draft attachments and replaces task items", () => {
    store.createAttachment({
      id: "att-1",
      tenantId: "t1",
      taskId: null,
      objectKey: "attachments/x",
      filename: "app.log",
      contentType: "text/plain",
      size: 10,
      checksum: "abc",
      scanStatus: "clean",
      scanDetail: null,
      createdAt: Date.now(),
    });
    store.syncTaskAttachments("task-1", "t1", ["att-1"]);
    expect(store.listTaskAttachments("task-1").map((a) => a.id)).toEqual(["att-1"]);

    createTask("task-2");
    expect(() => store.syncTaskAttachments("task-2", "t1", ["att-1"])).toThrow(/already linked/);

    store.syncTaskAttachments("task-1", "t1", []);
    expect(store.listTaskAttachments("task-1")).toEqual([]);
    expect(store.getAttachment("att-1")?.taskId).toBeNull();

    store.replaceTaskItems("task-1", [{ id: "item-1", category: "general", content: { description: "hello" } }]);
    expect(store.listTaskItems("task-1")).toMatchObject([{ id: "item-1", category: "general", content: { description: "hello" } }]);
    store.replaceTaskItems("task-1", []);
    expect(store.listTaskItems("task-1")).toEqual([]);
  });

  it("persists multiple repositories and stays compatible with legacy single-repository rows", () => {
    const repoA = { url: "https://example.com/a.git", branch: "main", commit: null };
    const repoB = { url: "https://example.com/b.git", branch: "dev", commit: "abc1234" };
    const created = store.createTask({
      id: "task-multi",
      tenantId: "t1",
      title: "multi repo",
      description: "",
      status: "draft",
      createdBy: "u-admin",
      repositories: [repoA, repoB],
      idempotencyKey: null,
      items: [],
      attachmentIds: [],
    });
    expect(created.repositories).toEqual([repoA, repoB]);
    expect(created.repository).toEqual(repoA);
    expect(store.getTask("task-multi")?.repositories).toEqual([repoA, repoB]);

    const updated = store.updateTask("task-multi", { repositories: [repoB] });
    expect(updated?.repositories).toEqual([repoB]);
    expect(updated?.repository).toEqual(repoB);

    // Legacy single object stored directly in repository_json.
    store.db.prepare("UPDATE tasks SET repository_json = ? WHERE id = ?").run(JSON.stringify(repoA), "task-multi");
    const legacy = store.getTask("task-multi");
    expect(legacy?.repositories).toEqual([repoA]);
    expect(legacy?.repository).toEqual(repoA);

    // Legacy single-field patch still works.
    const legacyPatched = store.updateTask("task-multi", { repository: repoB });
    expect(legacyPatched?.repositories).toEqual([repoB]);

    // Reports persist and read back the repository array.
    const report = store.upsertReport({
      id: "report-multi",
      taskId: "task-multi",
      tenantId: "t1",
      summary: "summary",
      findings: [],
      facts: [],
      inferences: [],
      unknowns: [],
      nextSteps: [],
      evidence: [],
      executionResults: [],
      repositories: [repoA, repoB],
      generatedBy: "deterministic",
    });
    expect(report.repositories).toEqual([repoA, repoB]);
    expect(report.repository).toEqual(repoA);
    expect(store.getReportByTask("task-multi")?.repositories).toEqual([repoA, repoB]);
  });

  it("migrates a legacy database without new columns and backfills report revisions", () => {
    const legacyPath = path.join(tmpDir, "legacy.db");
    const raw = new DatabaseSync(legacyPath);
    const now = Date.now();
    raw.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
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
      CREATE TABLE executions (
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
        timeout_seconds INTEGER NOT NULL DEFAULT 1800,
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
      CREATE TABLE reports (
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
    `);
    raw
      .prepare(
        `INSERT INTO tasks (id, tenant_id, title, description, status, created_by, repository_json, error, idempotency_key,
           created_at, updated_at, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("legacy-task", "t1", "legacy", "", "completed", "u-admin", null, null, null, now, now, now, now);
    raw
      .prepare(
        `INSERT INTO executions (id, task_id, tenant_id, machine_id, execution_type, agent_type, status, workspace, terminal_address,
           attempt, max_attempts, prompt, requirements_json, output_schema_json, timeout_seconds, started_at, finished_at, exit_code,
           error, scheduler_reason, result_json, result_valid, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "legacy-exec",
        "legacy-task",
        "t1",
        null,
        "log",
        "shell",
        "completed",
        null,
        null,
        1,
        2,
        null,
        "{}",
        null,
        600,
        now,
        now,
        0,
        null,
        null,
        null,
        1,
        now,
        now,
      );
    raw
      .prepare(
        `INSERT INTO reports (id, task_id, tenant_id, summary, content_json, repository_json, generated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "legacy-report",
        "legacy-task",
        "t1",
        "legacy summary",
        JSON.stringify({
          findings: [],
          facts: ["legacy fact"],
          inferences: [],
          unknowns: [],
          nextSteps: [],
          evidence: [],
          executionResults: [],
        }),
        null,
        "deterministic",
        now,
        now,
      );
    raw.close();

    const migrated = new PlatformStore(legacyPath);
    try {
      const task = migrated.getTask("legacy-task")!;
      expect(task.currentRound).toBe(1);
      expect(task.supplementCount).toBe(0);
      expect(task.rerunCount).toBe(0);
      expect(task.firstReportAt).toBeNull();
      expect(task.confirmedAt).toBeNull();
      expect(task.confirmedBy).toBeNull();
      expect(task.cleanup.status).toBe("not_started");
      expect(task.telemetry).toBeNull();
      expect(migrated.getExecution("legacy-exec")?.round).toBe(1);

      const current = migrated.getReportByTask("legacy-task")!;
      expect(current.round).toBe(1);
      expect(current.id).toBe("legacy-report");
      const history = migrated.getReportHistory("legacy-task");
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ id: "legacy-report", round: 1, summary: "legacy summary" });
      expect(history[0]!.facts).toEqual(["legacy fact"]);
    } finally {
      migrated.close();
    }
  });

  it("keeps report revisions per round and updates the current report pointer", () => {
    const makeReport = (id: string, round: number, summary: string) =>
      store.upsertReport({
        id,
        taskId: "task-1",
        tenantId: "t1",
        round,
        summary,
        findings: [],
        facts: [],
        inferences: [],
        unknowns: [],
        nextSteps: [],
        evidence: [],
        executionResults: [],
        repositories: [],
        generatedBy: "deterministic",
      });

    const first = makeReport("report-1", 1, "round 1");
    expect(first).toMatchObject({ id: "report-1", round: 1, summary: "round 1" });
    const firstUpdated = makeReport("report-ignored", 1, "round 1 updated");
    expect(firstUpdated.id).toBe("report-1");
    expect(firstUpdated.createdAt).toBe(first.createdAt);
    expect(firstUpdated.summary).toBe("round 1 updated");
    expect(store.getReportHistory("task-1")).toHaveLength(1);

    const second = makeReport("report-2", 2, "round 2");
    expect(second.id).toBe("report-2");
    expect(second.round).toBe(2);
    expect(store.getReportByTask("task-1")?.id).toBe("report-2");
    expect(store.getReportByTask("task-1", 1)?.summary).toBe("round 1 updated");
    expect(store.getReportByTask("task-1", 2)?.summary).toBe("round 2");
    expect(store.getReportByTask("task-1", 3)).toBeNull();
    expect(store.getReportHistory("task-1").map((r) => [r.round, r.id])).toEqual([
      [1, "report-1"],
      [2, "report-2"],
    ]);

    // Updating the current round preserves its id and creation time.
    const secondUpdated = makeReport("report-ignored-2", 2, "round 2 updated");
    expect(secondUpdated.id).toBe("report-2");
    expect(secondUpdated.createdAt).toBe(second.createdAt);
    expect(store.getReportHistory("task-1").map((r) => r.summary)).toEqual(["round 1 updated", "round 2 updated"]);

    // Updating an older revision must not steal the current report pointer.
    const firstBackfill = makeReport("report-ignored-3", 1, "round 1 backfilled");
    expect(firstBackfill.id).toBe("report-1");
    expect(store.getReportByTask("task-1")).toMatchObject({ id: "report-2", round: 2 });
    expect(store.getReportHistory("task-1")[0]!.summary).toBe("round 1 backfilled");
  });

  it("appends task items in order, appends attachments safely and exposes multi-round metrics", () => {
    store.replaceTaskItems("task-1", [{ id: "item-1", category: "general", content: { description: "first" } }]);
    store.appendTaskItem("task-1", { id: "item-2", category: "supplement", content: { description: "second", round: 2 } });
    store.appendTaskItem("task-1", { id: "item-3", category: "supplement", content: { description: "third", round: 2 } });
    expect(store.listTaskItems("task-1").map((item) => item.id)).toEqual(["item-1", "item-2", "item-3"]);

    createTask("task-2");
    const baseAttachment = {
      tenantId: "t1",
      objectKey: "attachments/x",
      filename: "app.log",
      contentType: "text/plain",
      size: 10,
      checksum: "abc",
      scanStatus: "clean" as const,
      scanDetail: null,
      createdAt: Date.now(),
    };
    store.createAttachment({ ...baseAttachment, id: "att-free", taskId: null });
    store.createAttachment({ ...baseAttachment, id: "att-other", taskId: "task-2" });
    store.attachTaskAttachments("task-1", "t1", ["att-free"]);
    expect(store.getAttachment("att-free")?.taskId).toBe("task-1");
    // Re-attaching to the same task is idempotent.
    store.attachTaskAttachments("task-1", "t1", ["att-free"]);
    expect(() => store.attachTaskAttachments("task-1", "t1", ["att-other"])).toThrow(/another task/);
    expect(() => store.attachTaskAttachments("task-1", "t1", ["missing"])).toThrow(/not found/);

    store.updateTask("task-1", {
      status: "awaiting_confirmation",
      supplementCount: 2,
      rerunCount: 2,
    });
    store.updateTask("task-2", {
      status: "completed",
      supplementCount: 1,
      rerunCount: 1,
      cleanup: {
        status: "failed",
        attempts: 1,
        lastAttemptAt: Date.now(),
        cleanedAt: null,
        releasedLeases: 0,
        sessionsClosed: 0,
        terminalsFound: 0,
        terminalsRemoved: 0,
        workspaces: [],
        errors: ["boom"],
      },
    });
    createTask("task-3");
    store.updateTask("task-3", {
      status: "completed",
      cleanup: {
        status: "completed",
        attempts: 1,
        lastAttemptAt: Date.now(),
        cleanedAt: Date.now(),
        releasedLeases: 1,
        sessionsClosed: 1,
        terminalsFound: 1,
        terminalsRemoved: 1,
        workspaces: [],
        errors: [],
      },
    });

    const metrics = store.metrics() as Record<string, number>;
    expect(metrics.awaitingConfirmation).toBe(1);
    expect(metrics.confirmedTasks).toBe(2);
    expect(metrics.totalSupplements).toBe(3);
    expect(metrics.totalReruns).toBe(3);
    expect(metrics.cleanupFailures).toBe(1);
    expect(metrics.cleanupFailedTasks).toBe(1);
  });
});
