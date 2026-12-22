import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthService } from "../auth.ts";
import { DEFAULT_CONFIG, type PlatformConfig } from "../config.ts";
import { PlatformStore } from "../store.ts";
import { HttpError } from "../util.ts";
import { AdminConfigService } from "./config_service.ts";

let tmpDir = "";
let store: PlatformStore;
let config: PlatformConfig;
let configFile: string;
let auth: AuthService;
let service: AdminConfigService;

function expectHttpError(fn: () => unknown, status: number, messagePart?: string): HttpError {
  let caught: unknown;
  try {
    fn();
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
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "issue-platform-config-"));
  configFile = path.join(tmpDir, "platform.config.json");
  writeFileSync(
    configFile,
    JSON.stringify(
      {
        host: "127.0.0.1",
        customField: "keep-me",
        repositoryOptions: [{ url: "https://example.com/a.git", branches: ["main"] }],
        defaultUsers: [
          { username: "alice", password: "alicePass1", displayName: "Alice", role: "member" },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );
  config = {
    ...DEFAULT_CONFIG,
    dbPath: path.join(tmpDir, "test.db"),
    repositoryOptions: [{ url: "https://example.com/a.git", branches: ["main"] }],
    defaultUsers: [{ username: "alice", password: "alicePass1", displayName: "Alice", role: "member" }],
  };
  store = new PlatformStore(config.dbPath);
  auth = new AuthService(store, config);
  auth.seed();
  service = new AdminConfigService({ config, file: configFile, auth });
});

afterEach(() => {
  store.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("AdminConfigService", () => {
  it("hides passwords in views and updates config immediately while preserving other file fields", () => {
    const initial = service.view();
    expect(initial.repositoryOptions).toEqual([{ url: "https://example.com/a.git", branches: ["main"] }]);
    expect(initial.defaultUsers).toEqual([
      { username: "alice", displayName: "Alice", role: "member", hasPassword: true },
    ]);
    expect(JSON.stringify(initial)).not.toContain("alicePass1");

    const result = service.update({
      repositoryOptions: [
        { url: " https://example.com/b.git ", branches: ["main", " main ", "release"] },
        { url: "git@example.com:team/c.git", branches: [] },
      ],
      defaultUsers: [
        { username: "alice", password: "newSeedPass3", displayName: "New Alice", role: "admin" },
        { username: "bob", password: "bobPass123", displayName: "Bob", role: "admin" },
      ],
    });

    expect(result.seed.created).toEqual(["bob"]);
    expect(result.seed.skipped).toEqual([{ username: "alice", reason: "用户已存在，未覆盖" }]);
    expect(result.config.repositoryOptions).toEqual([
      { url: "https://example.com/b.git", branches: ["main", "release"] },
      { url: "git@example.com:team/c.git", branches: [] },
    ]);
    expect(result.config.defaultUsers).toEqual([
      { username: "alice", displayName: "New Alice", role: "admin", hasPassword: true },
      { username: "bob", displayName: "Bob", role: "admin", hasPassword: true },
    ]);
    expect(JSON.stringify(result)).not.toContain("newSeedPass3");
    expect(JSON.stringify(result)).not.toContain("bobPass123");

    // In-memory config is updated for publicConfig()/AuthService immediately.
    expect(config.repositoryOptions).toEqual(result.config.repositoryOptions);
    expect(config.defaultUsers.map((item) => item.username)).toEqual(["alice", "bob"]);

    // Existing accounts keep their password, role and display name.
    const alice = auth.login("alice", "alicePass1", "127.0.0.1");
    expect(alice.user.role).toBe("member");
    expect(alice.user.displayName).toBe("Alice");
    expectHttpError(() => auth.login("alice", "newSeedPass3", "127.0.0.1"), 401);
    const bob = auth.login("bob", "bobPass123", "127.0.0.1");
    expect(bob.user.role).toBe("admin");
    expect(bob.user.displayName).toBe("Bob");

    // File keeps unrelated fields and persists the edited sections.
    const onDisk = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>;
    expect(onDisk.host).toBe("127.0.0.1");
    expect(onDisk.customField).toBe("keep-me");
    expect(onDisk.repositoryOptions).toEqual(result.config.repositoryOptions);
    expect(onDisk.defaultUsers).toEqual([
      { username: "alice", password: "newSeedPass3", displayName: "New Alice", role: "admin" },
      { username: "bob", password: "bobPass123", displayName: "Bob", role: "admin" },
    ]);
  });

  it("keeps stored passwords when existing default users are saved with a blank password", () => {
    service.update({
      defaultUsers: [
        { username: "alice", displayName: "Alice 2", role: "member" },
        { username: "carol", password: "carolPass123", role: "member" },
      ],
    });
    const result = service.update({
      defaultUsers: [
        { username: "alice", displayName: "Alice 3", role: "admin" },
        { username: "carol", displayName: "Carol", role: "admin" },
      ],
    });
    expect(config.defaultUsers).toEqual([
      { username: "alice", password: "alicePass1", displayName: "Alice 3", role: "admin" },
      { username: "carol", password: "carolPass123", displayName: "Carol", role: "admin" },
    ]);
    expect(result.seed.created).toEqual([]);
    expect(result.seed.skipped.map((item) => item.username)).toEqual(["alice", "carol"]);
    expect(auth.login("carol", "carolPass123", "127.0.0.1").user.role).toBe("member");
  });

  it("rejects invalid repository options and default users without mutating state", () => {
    const before = JSON.stringify(config.repositoryOptions);
    expectHttpError(
      () => service.update({ repositoryOptions: "not-array" }),
      400,
      "repositoryOptions 必须是数组",
    );
    expectHttpError(
      () => service.update({ repositoryOptions: [{ url: "https://example.com/a.git" }, { url: "https://example.com/a.git" }] }),
      400,
      "重复的代码仓库地址",
    );
    expectHttpError(
      () => service.update({ repositoryOptions: [{ url: "ftp://example.com/a.git" }] }),
      400,
      "仅支持",
    );
    expectHttpError(
      () => service.update({ repositoryOptions: [{ url: "https://example.com/a.git", branches: ["bad branch"] }] }),
      400,
      "branch 不合法",
    );
    expectHttpError(
      () => service.update({ defaultUsers: [{ username: "newuser", role: "member" }] }),
      400,
      "缺少密码",
    );
    expectHttpError(
      () => service.update({ defaultUsers: [{ username: "newuser", password: "short", role: "member" }] }),
      400,
      "8-128",
    );
    expectHttpError(
      () => service.update({ defaultUsers: [{ username: "alice", role: "member" }, { username: "alice", role: "member" }] }),
      400,
      "用户名重复",
    );
    expectHttpError(
      () => service.update({ defaultUsers: [{ username: "newuser", password: "validPass1", role: "owner" }] }),
      400,
      "角色只能是",
    );
    expectHttpError(
      () => service.update({ defaultUsers: [{ username: "ab", password: "validPass1", role: "member" }] }),
      400,
      "用户名",
    );
    expect(JSON.stringify(config.repositoryOptions)).toBe(before);
    expect(config.defaultUsers.map((item) => item.username)).toEqual(["alice"]);
    expect(store.findUserByUsername("newuser")).toBeNull();
  });

  it("reports a clear error when the config file cannot be parsed and leaves memory untouched", () => {
    writeFileSync(configFile, "{ not json", "utf8");
    expectHttpError(
      () =>
        service.update({
          repositoryOptions: [{ url: "https://example.com/new.git", branches: ["main"] }],
        }),
      500,
      "不是合法 JSON",
    );
    expect(config.repositoryOptions).toEqual([{ url: "https://example.com/a.git", branches: ["main"] }]);
  });
});
