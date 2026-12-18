import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthService } from "../auth.ts";
import { EventBus } from "../bus.ts";
import { DEFAULT_CONFIG, type PlatformConfig } from "../config.ts";
import type { HcClient } from "../hc/client.ts";
import type { ObjectStorage } from "../storage.ts";
import { PlatformStore } from "../store.ts";
import { ExecutionService } from "./execution_service.ts";
import type { MachineService } from "./machine_service.ts";

let tmpDir = "";
let store: PlatformStore;
let config: PlatformConfig;
let service: ExecutionService;
let hcMock: {
  connected: boolean;
  listTerminals: ReturnType<typeof vi.fn>;
  getTerminal: ReturnType<typeof vi.fn>;
  killTerminal: ReturnType<typeof vi.fn>;
  rmTerminal: ReturnType<typeof vi.fn>;
  exec: ReturnType<typeof vi.fn>;
};

function execResult(stdout = "removed", code = 0, stderr = "") {
  return { code, signal: null, ms: 1, timed_out: false, truncated: false, stdout, stderr };
}

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "issue-platform-exec-"));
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
  store.updateMachine("m-wsl", {
    capabilities: { home: "/home/u", os: "linux", git: "/usr/bin/git" },
    agentTypes: ["shell", "opencode"],
  });
  store.createTask({
    id: "task-1",
    tenantId: "t1",
    title: "cleanup task",
    description: "",
    status: "completed",
    createdBy: "u-admin",
    repository: null,
    idempotencyKey: null,
    items: [],
    attachmentIds: [],
  });
  store.createExecution({
    id: "exec-1",
    taskId: "task-1",
    tenantId: "t1",
    machineId: "m-wsl",
    executionType: "log",
    agentType: "shell",
    status: "completed",
    round: 1,
    workspace: "/home/u/.herdr-issue-platform/workspaces/task-1",
    terminalAddress: "t-old",
    attempt: 1,
    maxAttempts: 2,
    prompt: null,
    requirements: {},
    outputSchema: null,
    timeoutSeconds: 600,
    schedulerReason: null,
    createdAt: Date.now(),
  });
  store.createAgentSession({
    id: "sess-1",
    executionId: "exec-1",
    taskId: "task-1",
    tenantId: "t1",
    agentType: "shell",
    terminalAddress: "t-old",
    processState: "live",
  });
  store.acquireControl("sess-1", "u-admin", 60_000);

  hcMock = {
    connected: true,
    listTerminals: vi.fn(async () => ({ terminals: [{ address: "t-label", state: "live" }] })),
    getTerminal: vi.fn(async (address: string) => ({ address, state: "live" })),
    killTerminal: vi.fn(async () => undefined),
    rmTerminal: vi.fn(async () => undefined),
    exec: vi.fn(async () => execResult()),
  };
  service = new ExecutionService({
    store,
    config,
    hc: hcMock as unknown as HcClient,
    bus: new EventBus(),
    storage: {} as ObjectStorage,
    machines: {} as MachineService,
    auth: new AuthService(store, config),
  });
});

afterEach(() => {
  store.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("ExecutionService.cleanupTaskResources", () => {
  it("releases leases, closes sessions, removes task terminals and deletes remote workspaces", async () => {
    const task = store.getTask("task-1")!;
    const result = await service.cleanupTaskResources(task);
    expect(result).toMatchObject({
      releasedLeases: 1,
      sessionsClosed: 1,
      terminalsFound: 2,
      terminalsRemoved: 2,
      errors: [],
    });
    expect(result.workspaces).toEqual([
      {
        machineId: "m-wsl",
        machineName: "wsl",
        hcName: "wsl",
        path: "/home/u/.herdr-issue-platform/workspaces/task-1",
        status: "removed",
        error: null,
      },
    ]);
    expect(hcMock.killTerminal).toHaveBeenCalledWith("t-old");
    expect(hcMock.killTerminal).toHaveBeenCalledWith("t-label");
    expect(hcMock.rmTerminal).toHaveBeenCalledWith("t-old");
    expect(hcMock.rmTerminal).toHaveBeenCalledWith("t-label");
    expect(hcMock.exec).toHaveBeenCalledWith(
      expect.objectContaining({ on: "wsl", argv: expect.arrayContaining(["sh", "-c"]) }),
    );
    const session = store.getAgentSession("sess-1")!;
    expect(session.processState).toBe("finished");
    expect(session.controllerUserId).toBeNull();
  });

  it("reports skipped workspace when the directory no longer exists", async () => {
    hcMock.listTerminals.mockResolvedValueOnce({ terminals: [] });
    hcMock.getTerminal.mockRejectedValueOnce(new Error("terminal not_found"));
    hcMock.exec.mockResolvedValueOnce(execResult("absent"));
    const result = await service.cleanupTaskResources(store.getTask("task-1")!);
    expect(result.terminalsFound).toBe(0);
    expect(result.terminalsRemoved).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.workspaces[0]).toMatchObject({
      status: "skipped",
      path: "/home/u/.herdr-issue-platform/workspaces/task-1",
    });
  });

  it("reports workspace removal failures as cleanup errors", async () => {
    hcMock.listTerminals.mockResolvedValueOnce({ terminals: [] });
    hcMock.exec.mockResolvedValueOnce(execResult("", 1, "permission denied"));
    const result = await service.cleanupTaskResources(store.getTask("task-1")!);
    expect(result.workspaces[0]).toMatchObject({ status: "failed" });
    expect(result.workspaces[0]!.error).toContain("permission denied");
    expect(result.errors.some((item) => item.includes("permission denied"))).toBe(true);
  });

  it("fails gracefully when HC is disconnected", async () => {
    hcMock.connected = false;
    const result = await service.cleanupTaskResources(store.getTask("task-1")!);
    expect(hcMock.killTerminal).not.toHaveBeenCalled();
    expect(hcMock.rmTerminal).not.toHaveBeenCalled();
    expect(hcMock.exec).not.toHaveBeenCalled();
    expect(result.errors.some((item) => item.includes("HC 未连接"))).toBe(true);
    expect(result.workspaces[0]).toMatchObject({ status: "failed", path: "" });
    expect(result.releasedLeases).toBe(1);
    expect(result.sessionsClosed).toBe(1);
  });
});
