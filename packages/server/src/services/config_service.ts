import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import type { AuthService, DefaultUserSeedResult } from "../auth.ts";
import type { DefaultUserConfig, PlatformConfig, RepositoryOptionConfig } from "../config.ts";
import { HttpError } from "../util.ts";
import { validateRepository } from "./planner.ts";

export interface AdminDefaultUserView {
  username: string;
  displayName?: string;
  role: "admin" | "member";
  hasPassword: boolean;
}

export interface AdminConfigView {
  repositoryOptions: RepositoryOptionConfig[];
  defaultUsers: AdminDefaultUserView[];
}

export interface AdminConfigUpdateResult {
  config: AdminConfigView;
  seed: DefaultUserSeedResult;
}

export interface AdminConfigInput {
  repositoryOptions?: unknown;
  defaultUsers?: unknown;
}

const MAX_REPOSITORY_OPTIONS = 200;
const MAX_DEFAULT_USERS = 200;

function cloneRepositoryOptions(options: RepositoryOptionConfig[]): RepositoryOptionConfig[] {
  return options.map((item) => ({ url: item.url, branches: [...item.branches] }));
}

function cloneDefaultUsers(users: DefaultUserConfig[]): DefaultUserConfig[] {
  return users.map((item) => ({
    username: item.username,
    password: item.password,
    ...(item.displayName ? { displayName: item.displayName } : {}),
    role: item.role === "admin" ? "admin" : "member",
  }));
}

function validateRepositoryOptionsInput(raw: unknown, current: RepositoryOptionConfig[]): RepositoryOptionConfig[] {
  if (raw === undefined) return cloneRepositoryOptions(current);
  if (!Array.isArray(raw)) throw new HttpError(400, "repositoryOptions 必须是数组");
  if (raw.length > MAX_REPOSITORY_OPTIONS) {
    throw new HttpError(400, `repositoryOptions 最多 ${MAX_REPOSITORY_OPTIONS} 项`);
  }
  const out: RepositoryOptionConfig[] = [];
  const seenUrls = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new HttpError(400, `repositoryOptions[${index}] 格式不正确`);
    }
    const record = entry as Record<string, unknown>;
    const rawUrl = typeof record.url === "string" ? record.url.trim() : "";
    if (!rawUrl) throw new HttpError(400, `repositoryOptions[${index}].url 不能为空`);
    let url: string;
    try {
      const validated = validateRepository({ url: rawUrl }, `repositoryOptions[${index}]`);
      if (!validated) throw new HttpError(400, `repositoryOptions[${index}].url 不能为空`);
      url = validated.url;
    } catch (error) {
      if (error instanceof HttpError) throw new HttpError(400, error.message);
      throw error;
    }
    if (seenUrls.has(url)) throw new HttpError(400, `重复的代码仓库地址：${url}`);
    seenUrls.add(url);

    const branches: string[] = [];
    if (record.branches !== undefined && record.branches !== null) {
      if (!Array.isArray(record.branches)) {
        throw new HttpError(400, `repositoryOptions[${index}].branches 必须是数组`);
      }
      for (const rawBranch of record.branches) {
        if (typeof rawBranch !== "string") {
          throw new HttpError(400, `repositoryOptions[${index}].branches 只能包含字符串`);
        }
        const branch = rawBranch.trim();
        if (!branch) continue;
        try {
          validateRepository({ url, branch }, `repositoryOptions[${index}]`);
        } catch (error) {
          if (error instanceof HttpError) throw new HttpError(400, error.message);
          throw error;
        }
        if (!branches.includes(branch)) branches.push(branch);
      }
    }
    out.push({ url, branches });
  }
  return out;
}

function validateDefaultUsersInput(
  raw: unknown,
  current: DefaultUserConfig[],
  auth: AuthService,
): DefaultUserConfig[] {
  if (raw === undefined) return cloneDefaultUsers(current);
  if (!Array.isArray(raw)) throw new HttpError(400, "defaultUsers 必须是数组");
  if (raw.length > MAX_DEFAULT_USERS) {
    throw new HttpError(400, `defaultUsers 最多 ${MAX_DEFAULT_USERS} 项`);
  }
  const existingByUsername = new Map(current.map((item) => [item.username, item]));
  const seenUsernames = new Set<string>();
  const out: DefaultUserConfig[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new HttpError(400, `defaultUsers[${index}] 格式不正确`);
    }
    const record = entry as Record<string, unknown>;
    const username = typeof record.username === "string" ? record.username.trim() : "";
    if (!username) throw new HttpError(400, `defaultUsers[${index}].username 不能为空`);
    if (seenUsernames.has(username)) throw new HttpError(400, `defaultUsers 中用户名重复：${username}`);
    seenUsernames.add(username);

    const existing = existingByUsername.get(username);
    const rawPassword = record.password;
    let password: string;
    if (rawPassword === undefined || rawPassword === null || rawPassword === "") {
      if (!existing) throw new HttpError(400, `defaultUsers[${index}]（${username}）缺少密码`);
      password = existing.password;
    } else if (typeof rawPassword === "string") {
      password = rawPassword;
    } else {
      throw new HttpError(400, `defaultUsers[${index}]（${username}）的密码必须是字符串`);
    }

    const rawDisplayName =
      record.displayName !== undefined
        ? record.displayName
        : record.display_name !== undefined
          ? record.display_name
          : undefined;
    if (rawDisplayName !== undefined && typeof rawDisplayName !== "string") {
      throw new HttpError(400, `defaultUsers[${index}]（${username}）的显示名称必须是字符串`);
    }
    const displayName = typeof rawDisplayName === "string" ? rawDisplayName.trim() : "";

    let role: "admin" | "member" = "member";
    if (record.role !== undefined && record.role !== null && record.role !== "") {
      if (record.role === "admin") role = "admin";
      else if (record.role === "member") role = "member";
      else throw new HttpError(400, `defaultUsers[${index}]（${username}）的角色只能是 admin 或 member`);
    }

    let clean: { username: string; password: string; displayName: string };
    try {
      clean = auth.validateNewUser(username, password, displayName);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new HttpError(400, `defaultUsers[${index}]（${username}）：${message}`);
    }
    out.push({
      username: clean.username,
      password: clean.password,
      ...(displayName ? { displayName: clean.displayName } : {}),
      role,
    });
  }
  return out;
}

function writeConfigSections(
  file: string,
  repositoryOptions: RepositoryOptionConfig[],
  defaultUsers: DefaultUserConfig[],
): void {
  let raw: Record<string, unknown> = {};
  if (existsSync(file)) {
    const text = readFileSync(file, "utf8");
    if (text.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new HttpError(500, "platform.config.json 不是合法 JSON，无法保存配置");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new HttpError(500, "platform.config.json 必须是 JSON 对象");
      }
      raw = parsed as Record<string, unknown>;
    }
  }
  raw.repositoryOptions = repositoryOptions;
  raw.defaultUsers = defaultUsers;
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(temp, JSON.stringify(raw, null, 2) + "\n", "utf8");
    renameSync(temp, file);
  } catch (error) {
    try {
      if (existsSync(temp)) unlinkSync(temp);
    } catch {
      // ignore cleanup failure
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new HttpError(500, `保存配置文件失败：${message}`);
  }
}

export class AdminConfigService {
  private readonly config: PlatformConfig;
  private readonly file: string;
  private readonly auth: AuthService;

  constructor(deps: { config: PlatformConfig; file: string; auth: AuthService }) {
    this.config = deps.config;
    this.file = deps.file;
    this.auth = deps.auth;
  }

  view(): AdminConfigView {
    return {
      repositoryOptions: cloneRepositoryOptions(this.config.repositoryOptions ?? []),
      defaultUsers: (this.config.defaultUsers ?? []).map((item) => ({
        username: item.username,
        ...(item.displayName ? { displayName: item.displayName } : {}),
        role: item.role === "admin" ? "admin" : "member",
        hasPassword: typeof item.password === "string" && item.password.length > 0,
      })),
    };
  }

  update(input: AdminConfigInput): AdminConfigUpdateResult {
    const repositoryOptions = validateRepositoryOptionsInput(
      input.repositoryOptions,
      this.config.repositoryOptions ?? [],
    );
    const defaultUsers = validateDefaultUsersInput(input.defaultUsers, this.config.defaultUsers ?? [], this.auth);
    writeConfigSections(this.file, repositoryOptions, defaultUsers);
    this.config.repositoryOptions = repositoryOptions;
    this.config.defaultUsers = defaultUsers;
    const seed = this.auth.seedDefaultUsers();
    return { config: this.view(), seed };
  }
}
