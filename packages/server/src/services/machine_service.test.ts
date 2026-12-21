import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthService, type RequestActor } from "../auth.ts";
import { EventBus } from "../bus.ts";
import { DEFAULT_CONFIG, type PlatformConfig } from "../config.ts";
import type { HcClient } from "../hc/client.ts";
import { PlatformStore } from "../store.ts";
import { HttpError } from "../util.ts";
import { MachineService } from "./machine_service.ts";

let tmpDir = "";
let store: PlatformStore;
let config: PlatformConfig;
let auth: AuthService;
let service: MachineService;
let adminActor: RequestActor;
let memberActor: RequestActor;
let hcMock: {
  connected: boolean;
  machineAdd: ReturnType<typeof vi.fn>;
  machineRm: ReturnType<typeof vi.fn>;
  exec: ReturnType<typeof vi.fn>;
  listMachines: ReturnType<typeof vi.fn>;
};

function probeOutput(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    os: "linux",
    arch: "x86_64",
    home: "/home/tester",
    git: "/usr/bin/git",
    node: "/usr/bin/node",
    sh: "/bin/sh",
    opencode: "/usr/bin/opencode",
    claude: null,
    ...overrides,
  });
}

async function expectHttpError(promise: Promise<unknown>, status: number, messagePart?: string): Promise<HttpError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(HttpError);
  const httpError = caught as HttpError;
  expect(httpError.status).toBe(status);
  if (messagePart) expect(httpError.message).toContain(messagePart);
  return httpError;
}

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "issue-platform-machines-"));
  config = { ...structuredClone(DEFAULT_CONFIG) };
  store = new PlatformStore(path.join(tmpDir, "test.db"));
  store.ensureTenant("t1", "Tenant 1");
  const admin = store.createUser({
    id: "u-admin",
    tenantId: "t1",
    username: "admin",
    displayName: "Admin",
    passwordHash: "x",
    passwordSalt: "y",
    role: "admin",
  });
  const member = store.createUser({
    id: "u-member",
    tenantId: "t1",
    username: "member",
    displayName: "Member",
    passwordHash: "x",
    passwordSalt: "y",
    role: "member",
  });
  adminActor = { user: admin, ip: "127.0.0.1" };
  memberActor = { user: member, ip: "127.0.0.1" };
  auth = new AuthService(store, config);
  hcMock = {
    connected: true,
    machineAdd: vi.fn(async (params: Record<string, unknown>) => ({
      name: (params.name as string | undefined) || "auto-host",
      host: "remote-host",
      id: "hc-id-1",
      target: (params.target as string | undefined) || (params.via as string | undefined) || "",
      version: "0.1.23",
      state: "connected",
    })),
    machineRm: vi.fn(async () => ({ removed: "vps" })),
    exec: vi.fn(async () => ({
      code: 0,
      signal: null,
      ms: 5,
      timed_out: false,
      truncated: false,
      stdout: probeOutput(),
      stderr: "",
    })),
    listMachines: vi.fn(async () => []),
  };
  service = new MachineService({
    store,
    config,
    hc: hcMock as unknown as HcClient,
    bus: new EventBus(),
    auth,
  });
});

afterEach(() => {
  store.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("MachineService.create", () => {
  it("adds a remote machine through HC, probes it and writes an audit log", async () => {
    const machine = await service.create(adminActor, {
      name: "vps",
      target: "root@10.0.0.7:22",
      session: "ops",
    });

    expect(hcMock.machineAdd).toHaveBeenCalledWith({
      name: "vps",
      target: "root@10.0.0.7:22",
      session: "ops",
    });
    expect(machine).toMatchObject({
      hcName: "vps",
      displayName: "vps",
      status: "online",
      hcState: "connected",
      hcVersion: "0.1.23",
      host: "remote-host",
      healthError: null,
    });
    expect(machine.capabilities.home).toBe("/home/tester");
    expect(machine.capabilities.node).toBe("/usr/bin/node");
    expect(machine.agentTypes).toEqual(["opencode", "shell"]);
    expect(hcMock.exec).toHaveBeenCalledWith(
      expect.objectContaining({ on: "vps", argv: ["sh", "-c", expect.any(String)] }),
    );
    expect(store.getMachineByHcName("vps")?.id).toBe(machine.id);
    expect(store.listAudit({ action: "machine.create" })).toHaveLength(1);
  });

  it("supports adding a machine with a via command and temporary flag", async () => {
    const machine = await service.create(adminActor, {
      name: "wsl2",
      via: "wsl.exe -d Ubuntu -e sh -c",
      temporary: true,
    });

    expect(hcMock.machineAdd).toHaveBeenCalledWith({
      name: "wsl2",
      via: "wsl.exe -d Ubuntu -e sh -c",
      temporary: true,
    });
    expect(machine.hcName).toBe("wsl2");
    expect(machine.status).toBe("online");
  });

  it("keeps the machine record with an offline status when capability probing fails", async () => {
    hcMock.exec.mockRejectedValue(new Error("probe exploded"));

    const machine = await service.create(adminActor, { name: "slow", target: "slow.example" });

    expect(machine.hcName).toBe("slow");
    expect(machine.status).toBe("offline");
    expect(machine.healthError).toContain("能力探测失败");
    expect(store.getMachineByHcName("slow")).not.toBeNull();
  });

  it("validates input, permissions, duplicates and HC connection state", async () => {
    await expectHttpError(service.create(memberActor, { target: "vps" }), 403, "管理员");
    await expectHttpError(service.create(adminActor, {}), 400, "SSH 目标");
    await expectHttpError(
      service.create(adminActor, { target: "vps", via: "wsl.exe -d Ubuntu" }),
      400,
      "不能同时提供",
    );
    await expectHttpError(service.create(adminActor, { via: "wsl.exe -d Ubuntu" }), 400, "机器名称");
    await expectHttpError(
      service.create(adminActor, { name: "bad\nname", target: "vps" }),
      400,
      "控制字符",
    );

    store.upsertMachine({
      id: "existing-vps",
      hcName: "vps",
      displayName: "vps",
      status: "online",
      hcState: "connected",
      hcVersion: "0.1.23",
      host: "vps",
      maxConcurrent: 2,
    });
    await expectHttpError(service.create(adminActor, { name: "vps", target: "vps" }), 409, "已存在");
    expect(hcMock.machineAdd).not.toHaveBeenCalled();

    hcMock.connected = false;
    await expectHttpError(service.create(adminActor, { name: "other", target: "other" }), 503, "未连接");
  });

  it("maps HC machine.add error kinds to clear HTTP errors", async () => {
    const unreachable = Object.assign(new Error("machine.add failed (unreachable): ssh failed"), {
      kind: "unreachable",
    });
    hcMock.machineAdd.mockRejectedValueOnce(unreachable);
    await expectHttpError(
      service.create(adminActor, { name: "vps", target: "root@10.0.0.7" }),
      502,
      "无法连接目标机器",
    );

    const nameTaken = Object.assign(new Error("machine.add failed (name_taken): taken"), {
      kind: "name_taken",
    });
    hcMock.machineAdd.mockRejectedValueOnce(nameTaken);
    await expectHttpError(service.create(adminActor, { name: "vps", target: "root@10.0.0.7" }), 409, "同名");

    const hcMissing = Object.assign(new Error("machine.add failed (hc_missing): missing"), {
      kind: "hc_missing",
    });
    hcMock.machineAdd.mockRejectedValueOnce(hcMissing);
    await expectHttpError(service.create(adminActor, { name: "vps", target: "root@10.0.0.7" }), 422, "hc_missing");

    expect(store.listMachines()).toHaveLength(0);
  });
});

describe("MachineService.remove", () => {
  function seedRemote(id = "m-vps", hcName = "vps") {
    return store.upsertMachine({
      id,
      hcName,
      displayName: hcName,
      status: "online",
      hcState: "connected",
      hcVersion: "0.1.23",
      host: hcName,
      maxConcurrent: 2,
    });
  }

  it("removes a remote machine from HC and the platform with audit", async () => {
    const machine = seedRemote();

    await service.remove(adminActor, machine.id);

    expect(hcMock.machineRm).toHaveBeenCalledWith("vps");
    expect(store.getMachine(machine.id)).toBeNull();
    expect(store.listAudit({ action: "machine.remove" })).toHaveLength(1);
  });

  it("rejects removing the local machine, active machines, and non-admin requests", async () => {
    const local = store.upsertMachine({
      id: "m-local",
      hcName: null,
      displayName: "本机",
      status: "online",
      hcState: "connected",
      hcVersion: "0.1.23",
      host: "local",
      maxConcurrent: 2,
    });
    await expectHttpError(service.remove(adminActor, local.id), 400, "本机");

    const remote = seedRemote();
    await expectHttpError(service.remove(memberActor, remote.id), 403, "管理员");

    const spy = vi.spyOn(store, "countActiveByMachine").mockReturnValueOnce(1);
    await expectHttpError(service.remove(adminActor, remote.id), 409, "活跃执行");
    spy.mockRestore();

    const cleanupSpy = vi.spyOn(store, "hasPendingCleanupOnMachine").mockReturnValueOnce(true);
    await expectHttpError(service.remove(adminActor, remote.id), 409, "未完成清理");
    cleanupSpy.mockRestore();

    expect(hcMock.machineRm).not.toHaveBeenCalled();
    expect(store.getMachine(remote.id)).not.toBeNull();
  });

  it("treats machine_unknown as already forgotten and keeps the record on other HC errors", async () => {
    const machine = seedRemote();
    const unknown = Object.assign(new Error("machine.rm failed (machine_unknown): unknown"), {
      kind: "machine_unknown",
    });
    hcMock.machineRm.mockRejectedValueOnce(unknown);
    await service.remove(adminActor, machine.id);
    expect(store.getMachine(machine.id)).toBeNull();

    const other = seedRemote("m-other", "other");
    hcMock.machineRm.mockRejectedValueOnce(new Error("hc exploded"));
    await expectHttpError(service.remove(adminActor, other.id), 502, "移除机器失败");
    expect(store.getMachine(other.id)).not.toBeNull();
  });
});
