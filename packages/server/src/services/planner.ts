import path from "node:path";
import type {
  AttachmentView,
  RepositorySpec,
  TaskItemView,
  TaskView,
} from "@platform/shared";
import { getTaskRepositories } from "@platform/shared";
import type { PlatformConfig } from "../config.ts";
import { HttpError } from "../util.ts";
import type { ExecutionPaths, ExecutionRole } from "../agent/adapter.ts";

export interface PlannedExecution {
  executionType: ExecutionRole;
  agentType: string;
  requirements: Record<string, unknown>;
  timeoutSeconds: number;
  outputSchema: Record<string, unknown> | null;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|ico|tiff?)$/i;
const IMAGE_MIME = /^image\//i;

export function isImageAttachment(att: Pick<AttachmentView, "contentType" | "filename">): boolean {
  return IMAGE_MIME.test(att.contentType) || IMAGE_EXT.test(att.filename);
}

export function validateRepository(input: unknown, field = "repository"): RepositorySpec | null {
  if (input === null || input === undefined) return null;
  if (typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, `${field} 格式不正确`);
  const record = input as Record<string, unknown>;
  const url = typeof record.url === "string" ? record.url.trim() : "";
  if (!url) throw new HttpError(400, `${field}.url 不能为空`);
  if (url.length > 2000) throw new HttpError(400, `${field}.url 过长`);
  if (url.startsWith("-") || /[\r\n\0]/.test(url)) throw new HttpError(400, `${field}.url 含非法字符`);
  if (!/^(https?:\/\/|ssh:\/\/|git:\/\/|file:\/\/|git@[A-Za-z0-9._-]+:)/.test(url)) {
    throw new HttpError(400, `${field}.url 仅支持 https/ssh/git/file 协议或 git@host:path 形式`);
  }
  const branch = typeof record.branch === "string" && record.branch.trim() ? record.branch.trim() : null;
  const commit = typeof record.commit === "string" && record.commit.trim() ? record.commit.trim() : null;
  if (branch && (branch.length > 255 || branch.startsWith("-") || /[\r\n\0\s]/.test(branch))) {
    throw new HttpError(400, `${field}.branch 不合法`);
  }
  if (commit && !/^[0-9a-fA-F]{7,64}$/.test(commit)) {
    throw new HttpError(400, `${field}.commit 必须是 7-64 位十六进制 SHA`);
  }
  return { url, branch, commit };
}

export const MAX_TASK_REPOSITORIES = 10;

export function validateRepositories(input: unknown, field = "repositories"): RepositorySpec[] {
  if (input === null || input === undefined) return [];
  if (!Array.isArray(input)) throw new HttpError(400, `${field} 必须是数组`);
  if (input.length > MAX_TASK_REPOSITORIES) {
    throw new HttpError(400, `代码仓库数量过多（最多 ${MAX_TASK_REPOSITORIES} 个）`);
  }
  const seen = new Set<string>();
  const out: RepositorySpec[] = [];
  for (let index = 0; index < input.length; index += 1) {
    const repo = validateRepository(input[index], `${field}[${index}]`);
    if (!repo) throw new HttpError(400, `${field}[${index}] 格式不正确`);
    const key = `${repo.url}|${repo.branch ?? ""}|${repo.commit ?? ""}`;
    if (seen.has(key)) throw new HttpError(400, `重复的代码仓库：${repo.url}`);
    seen.add(key);
    out.push(repo);
  }
  return out;
}

export interface PlanInput {
  task: TaskView;
  items: TaskItemView[];
  attachments: AttachmentView[];
  config: PlatformConfig;
  agentType?: string | null;
}

/**
 * Rule-based task decomposition (section 6.2): never let an agent decide the
 * execution graph. Produces log / image / code / validation executions.
 */
export function planExecutions(input: PlanInput): PlannedExecution[] {
  const { task, items, attachments, config } = input;
  const agentType = input.agentType?.trim() || config.defaultAgent;
  if (!config.agents[agentType]) {
    throw new HttpError(400, `不支持的 Agent 类型：${agentType}`);
  }
  const cleanAttachments = attachments.filter((att) => att.scanStatus === "clean");
  const images = cleanAttachments.filter((att) => isImageAttachment(att));
  const nonImages = cleanAttachments.filter((att) => !isImageAttachment(att));
  const hasRepo = getTaskRepositories(task).length > 0;
  const executionTimeout =
    typeof task.executionTimeoutSeconds === "number" && task.executionTimeoutSeconds > 0
      ? task.executionTimeoutSeconds
      : config.defaultExecutionTimeoutSec;

  const plans: PlannedExecution[] = [];
  const baseReq = (extra: Record<string, unknown> = {}) => ({
    agents: [agentType],
    ...extra,
  });

  const addLog = nonImages.length > 0 || images.length === 0;
  if (addLog) {
    plans.push({
      executionType: "log",
      agentType,
      requirements: baseReq({
        attachments: cleanAttachments.map((att) => att.id),
        needsRepository: false,
        description: "日志与问题描述分析",
      }),
      timeoutSeconds: executionTimeout,
      outputSchema: null,
    });
  }
  if (images.length > 0) {
    plans.push({
      executionType: "image",
      agentType,
      requirements: baseReq({
        attachments: images.map((att) => att.id),
        needsRepository: false,
        description: "图片/UI 分析",
      }),
      timeoutSeconds: executionTimeout,
      outputSchema: null,
    });
  }
  if (hasRepo) {
    plans.push({
      executionType: "code",
      agentType,
      requirements: baseReq({
        attachments: cleanAttachments.map((att) => att.id),
        needsRepository: true,
        capabilities: { git: true },
        description: "代码调用链分析",
      }),
      timeoutSeconds: executionTimeout,
      outputSchema: null,
    });
  }
  if (hasRepo && (addLog || images.length > 0)) {
    plans.push({
      executionType: "validation",
      agentType,
      requirements: baseReq({
        attachments: cleanAttachments.map((att) => att.id),
        needsRepository: true,
        capabilities: { git: true },
        description: "交叉验证与证据核对",
      }),
      timeoutSeconds: executionTimeout,
      outputSchema: null,
    });
  }

  // maxTaskExecutionCount caps the analysis executions; the optional summary
  // execution is an additional slot.
  const limit = Math.max(1, config.maxTaskExecutionCount);
  if (plans.length > limit) {
    // Keep the highest-value analyses: log, code, image, validation.
    const priority: Record<string, number> = { log: 0, code: 1, image: 2, validation: 3 };
    plans.sort((a, b) => (priority[a.executionType] ?? 9) - (priority[b.executionType] ?? 9));
    plans.length = limit;
  }
  // Keep a deterministic order for display.
  const order: Record<string, number> = { log: 0, image: 1, code: 2, validation: 3 };
  plans.sort((a, b) => (order[a.executionType] ?? 9) - (order[b.executionType] ?? 9));
  return plans;
}

export interface PathSpec {
  os: string;
  home: string;
}

export function buildExecutionPaths(spec: PathSpec, taskId: string, executionId: string): ExecutionPaths {
  const isWindows = spec.os.toLowerCase().startsWith("win");
  const join = isWindows ? path.win32.join : path.posix.join;
  const root = join(spec.home, ".herdr-issue-platform", "workspaces", taskId, executionId);
  const inputDir = join(root, "input");
  const workspaceDir = join(root, "workspace");
  const reposDir = join(workspaceDir, "repos");
  const outputDir = join(root, "output");
  const binDir = join(root, "bin");
  const templatesDir = isWindows
    ? join(spec.home, "AppData", "Roaming", "herdr-core", "templates")
    : join(spec.home, ".config", "herdr-core", "templates");
  return {
    root,
    inputDir,
    workspaceDir,
    reposDir,
    outputDir,
    resultPath: join(outputDir, "result.json"),
    promptPath: join(root, "prompt.md"),
    manifestPath: join(root, "manifest.json"),
    binDir,
    templatesDir,
  };
}

export function isPosixShellScriptSafe(value: string): boolean {
  return !/[\0\r]/.test(value);
}
