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

describe("AuthService password updates", () => {
  it("allows admins to reset another user's password, revokes sessions and never audits plaintext", () => {
    const member = auth.register({ username: "carol", password: "carolPass1" }, "127.0.0.1");
    const secondLogin = auth.login("carol", "carolPass1", "127.0.0.1");
    const admin = auth.login("admin", "admin123", "127.0.0.1");
    const adminActor = { user: admin.user, ip: "127.0.0.1" };
    const previousHash = store.getUserRecord(member.user.id)!.passwordHash;

    const updated = auth.updateUser(
      adminActor,
      member.user.id,
      { password: "brandNewPass9" },
      admin.token,
    );
    expect(updated.id).toBe(member.user.id);
    expect(store.getUserRecord(member.user.id)!.passwordHash).not.toBe(previousHash);
    expect(store.getUserRecord(member.user.id)!.passwordHash).not.toContain("brandNewPass9");

    expect(auth.authenticate(member.token)).toBeNull();
    expect(auth.authenticate(secondLogin.token)).toBeNull();
    expectHttpError(() => auth.login("carol", "carolPass1", "127.0.0.1"), 401);
    expect(auth.login("carol", "brandNewPass9", "127.0.0.1").user.username).toBe("carol");

    const audit = store.listAudit({ action: "user.update" });
    expect(audit).toHaveLength(1);
    expect(audit[0]!.detail).toMatchObject({ passwordChanged: true, revokedSessions: 2 });
    const serialized = JSON.stringify(audit[0]);
    expect(serialized).not.toContain("brandNewPass9");
    expect(serialized).not.toContain("carolPass1");
  });

  it("keeps the current session when an admin changes their own password", () => {
    const current = auth.login("admin", "admin123", "127.0.0.1");
    const other = auth.login("admin", "admin123", "127.0.0.1");
    const adminActor = { user: current.user, ip: "127.0.0.1" };

    auth.updateUser(adminActor, current.user.id, { password: "newAdminPass1" }, current.token);

    expect(auth.authenticate(current.token)?.username).toBe("admin");
    expect(auth.authenticate(other.token)).toBeNull();
    expectHttpError(() => auth.login("admin", "admin123", "127.0.0.1"), 401);
    expect(auth.login("admin", "newAdminPass1", "127.0.0.1").user.role).toBe("admin");
    const audit = store.listAudit({ action: "user.update" });
    expect(audit[0]!.detail).toMatchObject({ passwordChanged: true, revokedSessions: 1 });
    expect(JSON.stringify(audit[0])).not.toContain("newAdminPass1");
  });

  it("rejects weak passwords and non-admin updates, and keeps sessions on profile-only updates", () => {
    const member = auth.register({ username: "dave", password: "davePass12" }, "127.0.0.1");
    const admin = auth.login("admin", "admin123", "127.0.0.1");
    const adminActor = { user: admin.user, ip: null };

    expectHttpError(() => auth.updateUser(adminActor, member.user.id, { password: "1234567" }), 400, "8-128");
    expectHttpError(
      () => auth.updateUser(adminActor, member.user.id, { password: "x".repeat(129) }),
      400,
      "8-128",
    );
    expectHttpError(
      () => auth.updateUser({ user: member.user, ip: null }, member.user.id, { password: "validPass1" }),
      403,
      "管理员",
    );
    expect(auth.authenticate(member.token)?.username).toBe("dave");

    const updated = auth.updateUser(adminActor, member.user.id, { displayName: "Dave" });
    expect(updated.displayName).toBe("Dave");
    expect(auth.authenticate(member.token)?.username).toBe("dave");
    const audit = store.listAudit({ action: "user.update" });
    expect(audit).toHaveLength(1);
    expect(audit[0]!.detail).toEqual({ displayName: "Dave" });
  });
});

describe("AuthService self-service password change", () => {
  it("lets members change their own password, keeps the current session and revokes others", () => {
    const member = auth.register({ username: "erin", password: "erinPass12" }, "127.0.0.1");
    const other = auth.login("erin", "erinPass12", "127.0.0.1");
    const actor = { user: member.user, ip: "127.0.0.1" };

    expectHttpError(
      () => auth.changeOwnPassword(actor, { currentPassword: "wrongPass1", newPassword: "erinNewPass1" }, member.token),
      400,
      "当前密码",
    );
    expectHttpError(
      () => auth.changeOwnPassword(actor, { currentPassword: "erinPass12", newPassword: "short" }, member.token),
      400,
      "8-128",
    );
    expectHttpError(
      () => auth.changeOwnPassword(actor, { currentPassword: "erinPass12", newPassword: "erinPass12" }, member.token),
      400,
      "不能与当前密码相同",
    );

    const result = auth.changeOwnPassword(
      actor,
      { currentPassword: "erinPass12", newPassword: "erinNewPass1" },
      member.token,
    );
    expect(result.revokedSessions).toBe(1);
    expect(auth.authenticate(member.token)?.username).toBe("erin");
    expect(auth.authenticate(other.token)).toBeNull();
    expectHttpError(() => auth.login("erin", "erinPass12", "127.0.0.1"), 401);
    expect(auth.login("erin", "erinNewPass1", "127.0.0.1").user.username).toBe("erin");

    const audit = store.listAudit({ action: "auth.change_password" });
    expect(audit).toHaveLength(1);
    expect(audit[0]!.userId).toBe(member.user.id);
    expect(audit[0]!.detail).toMatchObject({ passwordChanged: true, revokedSessions: 1 });
    const serialized = JSON.stringify(audit[0]);
    expect(serialized).not.toContain("erinPass12");
    expect(serialized).not.toContain("erinNewPass1");
  });

  it("lets admins change their own password through the self-service endpoint", () => {
    const admin = auth.login("admin", "admin123", "127.0.0.1");
    const actor = { user: admin.user, ip: null };
    const result = auth.changeOwnPassword(
      actor,
      { currentPassword: "admin123", newPassword: "adminNewPass1" },
      admin.token,
    );
    expect(result.revokedSessions).toBe(0);
    expect(auth.authenticate(admin.token)?.role).toBe("admin");
    expectHttpError(() => auth.login("admin", "admin123", "127.0.0.1"), 401);
    expect(auth.login("admin", "adminNewPass1", "127.0.0.1").user.role).toBe("admin");
  });
});

describe("AuthService default users seeding", () => {
  it("creates configured default users with roles and skips invalid entries", () => {
    const cfg: PlatformConfig = {
      ...makeConfig(true),
      defaultUsers: [
        { username: "seed_member", password: "seedPass123", displayName: "默认成员", role: "member" },
        { username: "seed_admin", password: "seedAdmin123", role: "admin" },
        { username: "bad", password: "short", role: "member" },
      ],
    };
    const service = new AuthService(store, cfg);
    service.seed();

    const member = store.findUserByUsername("seed_member")!;
    expect(member.role).toBe("member");
    expect(member.displayName).toBe("默认成员");
    expect(member.passwordHash).not.toBe("seedPass123");
    expect(service.login("seed_member", "seedPass123", "127.0.0.1").user.role).toBe("member");

    const admin = store.findUserByUsername("seed_admin")!;
    expect(admin.role).toBe("admin");
    expect(admin.displayName).toBe("seed_admin");
    expect(store.findUserByUsername("bad")).toBeNull();
  });

  it("never overwrites existing users, seedAdmin or passwords changed by users", () => {
    const cfg: PlatformConfig = {
      ...makeConfig(true),
      defaultUsers: [
        { username: "alice", password: "initialPass1", displayName: "Alice", role: "member" },
        { username: "admin", password: "otherAdminPass1", role: "member" },
      ],
    };
    new AuthService(store, cfg).seed();

    const first = auth.login("alice", "initialPass1", "127.0.0.1");
    const actor = { user: first.user, ip: "127.0.0.1" };
    auth.changeOwnPassword(actor, { currentPassword: "initialPass1", newPassword: "changedPass2" }, first.token);

    // Simulate a restart with changed seed config: existing accounts must stay as-is.
    const restartCfg: PlatformConfig = {
      ...makeConfig(true),
      defaultUsers: [
        { username: "alice", password: "anotherSeedPass3", displayName: "New Alice", role: "admin" },
        { username: "admin", password: "otherAdminPass2", role: "member" },
      ],
    };
    new AuthService(store, restartCfg).seed();

    expectHttpError(() => auth.login("alice", "initialPass1", "127.0.0.1"), 401);
    expectHttpError(() => auth.login("alice", "anotherSeedPass3", "127.0.0.1"), 401);
    const relogin = auth.login("alice", "changedPass2", "127.0.0.1");
    expect(relogin.user.displayName).toBe("Alice");
    expect(relogin.user.role).toBe("member");
    const admin = auth.login("admin", "admin123", "127.0.0.1");
    expect(admin.user.role).toBe("admin");
  });
});
