import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { PlatformConfig } from "./config.ts";
import type { PlatformStore, UserRecord } from "./store.ts";
import type { TaskView, UserView } from "@platform/shared";
import { HttpError, newToken, uuid } from "./util.ts";
import { log } from "./log.ts";

export const SESSION_COOKIE = "platform_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SCRYPT_KEYLEN = 64;

export function hashPassword(password: string, salt?: string): { hash: string; salt: string } {
  const useSalt = salt ?? randomBytes(16).toString("hex");
  const hash = scryptSync(password, useSalt, SCRYPT_KEYLEN).toString("hex");
  return { hash, salt: useSalt };
}

export function verifyPassword(password: string, hash: string, salt: string): boolean {
  try {
    const expected = Buffer.from(hash, "hex");
    const actual = scryptSync(password, salt, SCRYPT_KEYLEN);
    if (expected.length !== actual.length) return false;
    return timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function publicUser(user: UserRecord): UserView {
  return {
    id: user.id,
    tenantId: user.tenantId,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    enabled: user.enabled,
    createdAt: user.createdAt,
  };
}

export function parseCookies(header: string | undefined | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

export function extractToken(req: IncomingMessage, url?: URL): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SESSION_COOKIE]) return cookies[SESSION_COOKIE]!;
  if (url) {
    const queryToken = url.searchParams.get("token");
    if (queryToken) return queryToken;
  }
  return null;
}

export function clientIp(req: IncomingMessage): string | null {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) return forwarded.split(",")[0]!.trim();
  return req.socket.remoteAddress ?? null;
}

export interface RequestActor {
  user: UserView;
  ip: string | null;
}

export function canAccessTask(user: UserView, task: Pick<TaskView, "tenantId" | "createdBy"> | null | undefined): boolean {
  if (!task) return false;
  if (user.tenantId !== task.tenantId) return false;
  if (user.role === "admin") return true;
  return task.createdBy === user.id;
}

export function assertCanAccessTask(user: UserView, task: Pick<TaskView, "tenantId" | "createdBy"> | null): asserts task is TaskView {
  if (!task) throw new HttpError(404, "任务不存在");
  if (!canAccessTask(user, task)) throw new HttpError(403, "无权访问该任务");
}

export function isAdmin(user: UserView): boolean {
  return user.role === "admin";
}

export function requireAdmin(user: UserView): void {
  if (!isAdmin(user)) throw new HttpError(403, "需要管理员权限");
}

export interface DefaultUserSeedResult {
  created: string[];
  skipped: Array<{ username: string; reason: string }>;
}

export interface LoginResult {
  user: UserView;
  token: string;
  expiresAt: number;
}

const REGISTER_WINDOW_MS = 10 * 60 * 1000;
const REGISTER_LIMIT = 10;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_LIMIT = 10;

export class AuthService {
  private readonly store: PlatformStore;
  private readonly config: PlatformConfig;
  private readonly failedLogins = new Map<string, { count: number; firstAt: number }>();
  private readonly registerAttempts = new Map<string, { count: number; firstAt: number }>();

  constructor(store: PlatformStore, config: PlatformConfig) {
    this.store = store;
    this.config = config;
  }

  seed(): void {
    this.store.ensureTenant("default", "默认租户");
    const existing = this.store.findUserByUsername(this.config.seedAdmin.username);
    if (!existing) {
      const { hash, salt } = hashPassword(this.config.seedAdmin.password);
      this.store.createUser({
        id: uuid(),
        tenantId: "default",
        username: this.config.seedAdmin.username,
        displayName: this.config.seedAdmin.displayName,
        passwordHash: hash,
        passwordSalt: salt,
        role: "admin",
      });
      log.info(`已创建种子管理员账号：${this.config.seedAdmin.username}`);
      if (this.config.seedAdmin.password === "admin123") {
        log.warn("种子管理员正在使用默认密码 admin123，请立即通过配置或环境变量 PLATFORM_ADMIN_PASSWORD 修改。");
      }
    }
    this.seedDefaultUsers();
    this.store.deleteExpiredSessions();
  }

  /**
   * Creates accounts configured in config.defaultUsers. Safe to call at startup
   * and again after an admin updates the configuration: existing usernames are
   * never overwritten or have their password/role/display name reset.
   */
  seedDefaultUsers(): DefaultUserSeedResult {
    const result: DefaultUserSeedResult = { created: [], skipped: [] };
    if ((this.config.defaultUsers ?? []).length > 0) this.store.ensureTenant("default", "默认租户");
    for (const item of this.config.defaultUsers ?? []) {
      let clean: { username: string; password: string; displayName: string };
      try {
        clean = this.validateNewUser(item.username, item.password, item.displayName ?? "");
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const username = item.username || "未命名";
        log.warn(`跳过无效的默认账号配置（${username}）：${reason}`);
        result.skipped.push({ username, reason });
        continue;
      }
      // Only create accounts that do not exist yet. Existing users keep their
      // current password (including passwords changed by the user), role and profile.
      if (this.store.findUserByUsername(clean.username)) {
        result.skipped.push({ username: clean.username, reason: "用户已存在，未覆盖" });
        continue;
      }
      const role = item.role === "admin" ? "admin" : "member";
      const { hash, salt } = hashPassword(clean.password);
      try {
        this.store.createUser({
          id: uuid(),
          tenantId: "default",
          username: clean.username,
          displayName: clean.displayName,
          passwordHash: hash,
          passwordSalt: salt,
          role,
        });
      } catch (error) {
        if (error instanceof Error && error.message.includes("UNIQUE constraint failed: users.username")) {
          result.skipped.push({ username: clean.username, reason: "用户已存在，未覆盖" });
          continue;
        }
        throw error;
      }
      result.created.push(clean.username);
      log.info(`已创建默认账号：${clean.username}（${role}）`);
    }
    return result;
  }

  private checkRateLimit(key: string): void {
    const entry = this.failedLogins.get(key);
    if (!entry) return;
    const now = Date.now();
    if (now - entry.firstAt > LOGIN_WINDOW_MS) {
      this.failedLogins.delete(key);
      return;
    }
    if (entry.count >= LOGIN_LIMIT) {
      throw new HttpError(429, "登录失败次数过多，请 5 分钟后再试");
    }
  }

  private recordFailure(key: string): void {
    const entry = this.failedLogins.get(key);
    const now = Date.now();
    if (!entry || now - entry.firstAt > LOGIN_WINDOW_MS) {
      this.failedLogins.set(key, { count: 1, firstAt: now });
    } else {
      entry.count += 1;
    }
  }

  private pruneRegisterAttempts(now: number): void {
    for (const [key, entry] of this.registerAttempts) {
      if (now - entry.firstAt > REGISTER_WINDOW_MS) this.registerAttempts.delete(key);
    }
  }

  private consumeRegisterQuota(ip: string | null): void {
    const now = Date.now();
    this.pruneRegisterAttempts(now);
    const key = ip ?? "unknown";
    const entry = this.registerAttempts.get(key);
    if (!entry || now - entry.firstAt > REGISTER_WINDOW_MS) {
      this.registerAttempts.set(key, { count: 1, firstAt: now });
      return;
    }
    if (entry.count >= REGISTER_LIMIT) {
      throw new HttpError(429, "注册请求过于频繁，请 10 分钟后再试");
    }
    entry.count += 1;
  }

  login(username: string, password: string, ip: string | null): LoginResult {
    const name = username.trim();
    const limitKey = `${ip ?? "unknown"}|${name.toLowerCase()}`;
    this.checkRateLimit(limitKey);
    const user = this.store.findUserByUsername(name);
    if (!user || !verifyPassword(password, user.passwordHash, user.passwordSalt)) {
      this.recordFailure(limitKey);
      throw new HttpError(401, "用户名或密码错误");
    }
    if (!user.enabled) throw new HttpError(403, "账号已被禁用");
    this.failedLogins.delete(limitKey);
    const token = newToken(32);
    const id = uuid();
    const expiresAt = Date.now() + SESSION_TTL_MS;
    this.store.createSession({ id, userId: user.id, tokenHash: hashToken(token), expiresAt });
    this.store.appendAudit({
      tenantId: user.tenantId,
      userId: user.id,
      username: user.username,
      action: "auth.login",
      resourceType: "session",
      resourceId: id,
      ip,
    });
    return { user: publicUser(user), token, expiresAt };
  }

  logout(token: string | null, actor: RequestActor | null): void {
    if (!token) return;
    const session = this.store.getSessionByTokenHash(hashToken(token));
    if (session) {
      this.store.deleteSession(session.id);
      this.store.appendAudit({
        tenantId: session.user.tenantId,
        userId: session.user.id,
        username: session.user.username,
        action: "auth.logout",
        resourceType: "session",
        resourceId: session.id,
        ip: actor?.ip ?? null,
      });
    }
  }

  authenticate(token: string | null): UserView | null {
    if (!token) return null;
    const session = this.store.getSessionByTokenHash(hashToken(token));
    if (!session) return null;
    if (!session.user.enabled) return null;
    return publicUser(session.user);
  }

  validatePassword(password: string): void {
    if (typeof password !== "string" || password.length < 8 || password.length > 128) {
      throw new HttpError(400, "密码长度需为 8-128 位");
    }
  }

  validateNewUser(username: string, password: string, displayName: string): { username: string; password: string; displayName: string } {
    const name = username.trim();
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(name)) {
      throw new HttpError(400, "用户名需为 3-32 位字母、数字、下划线、点或连字符");
    }
    this.validatePassword(password);
    const display = displayName.trim();
    if (display.length > 64) {
      throw new HttpError(400, "显示名称不能超过 64 个字符");
    }
    return { username: name, password, displayName: display || name };
  }

  register(input: { username: string; password: string; displayName?: string }, ip: string | null): LoginResult {
    if (!this.config.allowRegistration) throw new HttpError(403, "当前未开放自助注册，请联系管理员创建账号");
    this.consumeRegisterQuota(ip);
    const clean = this.validateNewUser(input.username, input.password, input.displayName ?? "");
    if (this.store.findUserByUsername(clean.username)) throw new HttpError(409, "用户名已存在");
    const { hash, salt } = hashPassword(clean.password);
    let created: UserView;
    try {
      created = this.store.createUser({
        id: uuid(),
        tenantId: "default",
        username: clean.username,
        displayName: clean.displayName,
        passwordHash: hash,
        passwordSalt: salt,
        role: "member",
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed: users.username")) {
        throw new HttpError(409, "用户名已存在");
      }
      throw error;
    }
    this.store.appendAudit({
      tenantId: created.tenantId,
      userId: created.id,
      username: created.username,
      action: "auth.register",
      resourceType: "user",
      resourceId: created.id,
      ip,
    });
    return this.login(clean.username, clean.password, ip);
  }

  createUser(actor: RequestActor, input: { username: string; password: string; displayName?: string; role?: string }): UserView {
    requireAdmin(actor.user);
    const clean = this.validateNewUser(input.username, input.password, input.displayName ?? "");
    if (this.store.findUserByUsername(clean.username)) throw new HttpError(409, "用户名已存在");
    const role = input.role === "admin" ? "admin" : "member";
    const { hash, salt } = hashPassword(clean.password);
    const created = this.store.createUser({
      id: uuid(),
      tenantId: actor.user.tenantId,
      username: clean.username,
      displayName: clean.displayName,
      passwordHash: hash,
      passwordSalt: salt,
      role,
    });
    this.audit(actor, "user.create", "user", created.id, { username: created.username, role });
    return created;
  }

  updateUser(
    actor: RequestActor,
    userId: string,
    patch: { enabled?: boolean; role?: "admin" | "member"; displayName?: string; password?: string },
    currentToken?: string | null,
  ): UserView {
    requireAdmin(actor.user);
    const target = this.store.getUserRecord(userId);
    if (!target || target.tenantId !== actor.user.tenantId) throw new HttpError(404, "用户不存在");
    if (target.id === actor.user.id && patch.enabled === false) throw new HttpError(400, "不能禁用当前登录账号");
    if (target.id === actor.user.id && patch.role === "member") throw new HttpError(400, "不能降级当前登录的管理员账号");
    const { password, ...rest } = patch;
    let storePatch: {
      enabled?: boolean;
      role?: "admin" | "member";
      displayName?: string;
      passwordHash?: string;
      passwordSalt?: string;
    } = rest;
    if (password !== undefined) {
      this.validatePassword(password);
      const { hash, salt } = hashPassword(password);
      storePatch = { ...storePatch, passwordHash: hash, passwordSalt: salt };
    }
    const updated = this.store.updateUser(userId, storePatch);
    if (!updated) throw new HttpError(404, "用户不存在");
    let revokedSessions = 0;
    if (password !== undefined) {
      // Changing a password invalidates existing sessions. When an admin changes
      // their own password, keep the session that issued this request.
      const keepTokenHash = target.id === actor.user.id && currentToken ? hashToken(currentToken) : undefined;
      revokedSessions = this.store.deleteSessionsForUser(userId, keepTokenHash);
    }
    const detail: Record<string, unknown> = { ...rest };
    if (password !== undefined) {
      detail.passwordChanged = true;
      detail.revokedSessions = revokedSessions;
    }
    this.audit(actor, "user.update", "user", userId, detail);
    return updated;
  }

  changeOwnPassword(
    actor: RequestActor,
    input: { currentPassword?: string; newPassword?: string },
    currentToken: string | null,
  ): { revokedSessions: number } {
    const record = this.store.getUserRecord(actor.user.id);
    if (!record || record.tenantId !== actor.user.tenantId) throw new HttpError(404, "用户不存在");
    const currentPassword = input.currentPassword ?? "";
    if (!verifyPassword(currentPassword, record.passwordHash, record.passwordSalt)) {
      throw new HttpError(400, "当前密码不正确");
    }
    const newPassword = input.newPassword ?? "";
    this.validatePassword(newPassword);
    if (newPassword === currentPassword) {
      throw new HttpError(400, "新密码不能与当前密码相同");
    }
    const { hash, salt } = hashPassword(newPassword);
    this.store.updateUser(record.id, { passwordHash: hash, passwordSalt: salt });
    // Keep the session that issued this request, revoke all other sessions.
    const keepTokenHash = currentToken ? hashToken(currentToken) : undefined;
    const revokedSessions = this.store.deleteSessionsForUser(record.id, keepTokenHash);
    this.audit(actor, "auth.change_password", "user", record.id, { passwordChanged: true, revokedSessions });
    return { revokedSessions };
  }

  listUsers(actor: RequestActor): UserView[] {
    requireAdmin(actor.user);
    return this.store.listUsers(actor.user.tenantId);
  }

  audit(
    actor: RequestActor | null,
    action: string,
    resourceType: string,
    resourceId: string | null,
    detail?: unknown,
  ): void {
    this.store.appendAudit({
      tenantId: actor?.user.tenantId ?? null,
      userId: actor?.user.id ?? null,
      username: actor?.user.username ?? null,
      action,
      resourceType,
      resourceId,
      detail: detail === undefined ? null : detail,
      ip: actor?.ip ?? null,
    });
  }

  sessionCookie(token: string, maxAgeSeconds = Math.floor(SESSION_TTL_MS / 1000)): string {
    const parts = [
      `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAgeSeconds}`,
    ];
    return parts.join("; ");
  }

  clearCookie(): string {
    return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  }
}
