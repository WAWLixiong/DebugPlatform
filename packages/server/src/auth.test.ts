import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthService, hashToken } from "./auth.ts";
import { DEFAULT_CONFIG, type PlatformConfig } from "./config.ts";
import { PlatformStore } from "./store.ts";
import { HttpError } from "./util.ts";

let tmpDir = "";
let store: PlatformStore;
let auth: AuthService;

function makeConfig(allowRegistration = true): PlatformConfig {
  return {
    ...DEFAULT_CONFIG,
    allowRegistration,
    seedAdmin: { username: "admin", password: "admin123", displayName: "平台管理员" },
  };
}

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
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "issue-platform-auth-"));
  store = new PlatformStore(path.join(tmpDir, "test.db"));
  auth = new AuthService(store, makeConfig(true));
  auth.seed();
});

afterEach(() => {
  store.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("AuthService registration", () => {
  it("registers a member, auto-logs in, persists the session and writes audit logs", () => {
    const result = auth.register(
      { username: "alice", password: "alicePass1", displayName: "  爱丽丝  " },
      "127.0.0.1",
    );

    expect(result.user.username).toBe("alice");
    expect(result.user.displayName).toBe("爱丽丝");
    expect(result.user.role).toBe("member");
    expect(result.user.tenantId).toBe("default");
    expect(result.user.enabled).toBe(true);
    expect(result.token).toBeTruthy();
    expect(result.expiresAt).toBeGreaterThan(Date.now());

    const stored = store.findUserByUsername("alice");
    expect(stored).not.toBeNull();
    expect(stored!.role).toBe("member");
    expect(stored!.passwordHash).not.toBe("alicePass1");

    const session = store.getSessionByTokenHash(hashToken(result.token));
    expect(session?.user.username).toBe("alice");
    expect(auth.authenticate(result.token)?.username).toBe("alice");

    const registerAudit = store.listAudit({ action: "auth.register" });
    expect(registerAudit).toHaveLength(1);
    const registerEntry = registerAudit[0]!;
    expect(registerEntry.username).toBe("alice");
    expect(registerEntry.userId).toBe(result.user.id);
    expect(registerEntry.ip).toBe("127.0.0.1");
    expect(registerEntry.resourceType).toBe("user");

    const loginAudit = store.listAudit({ action: "auth.login" });
    expect(loginAudit.some((entry) => entry.username === "alice")).toBe(true);
  });

  it("falls back to the username when displayName is blank and enforces the 64-char limit", () => {
    const result = auth.register({ username: "bob_1", password: "12345678", displayName: "   " }, null);
    expect(result.user.displayName).toBe("bob_1");

    expectHttpError(
      () => auth.register({ username: "bob_2", password: "12345678", displayName: "x".repeat(65) }, null),
      400,
      "显示名称",
    );
    expect(store.findUserByUsername("bob_2")).toBeNull();

    const max = auth.register({ username: "bob_3", password: "12345678", displayName: "x".repeat(64) }, null);
    expect(max.user.displayName).toHaveLength(64);
  });

  it("rejects registration when allowRegistration is disabled", () => {
    const closed = new AuthService(store, makeConfig(false));
    expectHttpError(
      () => closed.register({ username: "closed", password: "12345678" }, "10.0.0.1"),
      403,
      "未开放自助注册",
    );
    expect(store.findUserByUsername("closed")).toBeNull();
    expect(store.listAudit({ action: "auth.register" })).toHaveLength(0);
  });

  it("rejects duplicate usernames with HTTP 409", () => {
    auth.register({ username: "carol", password: "carolPass1" }, "10.0.0.2");
    expectHttpError(() => auth.register({ username: "carol", password: "anotherPass1" }, "10.0.0.2"), 409, "用户名已存在");
    expect(store.listUsers("default").filter((user) => user.username === "carol")).toHaveLength(1);
  });

  it("validates username, password length (8-128) and displayName", () => {
    expectHttpError(() => auth.register({ username: "ab", password: "12345678" }, "10.0.0.3"), 400, "用户名");
    expectHttpError(() => auth.register({ username: "bad name", password: "12345678" }, "10.0.0.3"), 400, "用户名");
    expectHttpError(() => auth.register({ username: "shortpw", password: "1234567" }, "10.0.0.3"), 400, "8-128");
    expectHttpError(
      () => auth.register({ username: "longpw", password: "x".repeat(129) }, "10.0.0.3"),
      400,
      "8-128",
    );

    const boundary = auth.register({ username: "eightchars", password: "12345678" }, "10.0.0.3");
    expect(boundary.user.username).toBe("eightchars");
    const longBoundary = auth.register({ username: "maxchars", password: "x".repeat(128) }, "10.0.0.3");
    expect(longBoundary.user.username).toBe("maxchars");
  });

  it("rate limits registration attempts per IP (10 per 10 minutes)", () => {
    const ip = "10.0.0.4";
    for (let i = 0; i < 10; i += 1) {
      expectHttpError(() => auth.register({ username: "rate", password: "bad" }, ip), 400, "8-128");
    }
    expectHttpError(
      () => auth.register({ username: "rate11", password: "12345678" }, ip),
      429,
      "过于频繁",
    );
    // Other IPs are unaffected.
    const other = auth.register({ username: "rateother", password: "12345678" }, "10.0.0.5");
    expect(other.user.username).toBe("rateother");
  });

  it("applies the same password policy to admin-created users", () => {
    const admin = store.findUserByUsername("admin")!;
    const actor = {
      user: {
        id: admin.id,
        tenantId: admin.tenantId,
        username: admin.username,
        displayName: admin.displayName,
        role: admin.role,
        enabled: admin.enabled,
        createdAt: admin.createdAt,
      },
      ip: "127.0.0.1",
    };
    expectHttpError(
      () => auth.createUser(actor, { username: "weakuser", password: "1234567" }),
      400,
      "8-128",
    );
    const created = auth.createUser(actor, { username: "weakuser", password: "12345678" });
    expect(created.role).toBe("member");
  });
});
