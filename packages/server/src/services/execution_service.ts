import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import type {
  AgentSessionView,
  AgentStatus,
  AttachmentView,
  ExecutionResult,
  ExecutionStatus,
  ExecutionView,
  HcRunResult,
  HcStatus,
  HcTerminal,
  MachineView,
  ResolvedRepository,
  TaskCleanupWorkspaceView,
  TaskView,
} from "@platform/shared";
import { getTaskRepositories } from "@platform/shared";
import type { PlatformConfig } from "../config.ts";
import {
  assertCanAccessTask,
  type AuthService,
  type RequestActor,
} from "../auth.ts";
import type { EventBus } from "../bus.ts";
import { normalizeHcStatus, type HcClient } from "../hc/client.ts";
import type { HcEventNotification } from "../hc/connection.ts";
import { log } from "../log.ts";
import type { PlatformStore } from "../store.ts";
import type { ObjectStorage } from "../storage.ts";
import { errorMessage, HttpError, isPathInside, sanitizeFilename, uuid } from "../util.ts";
import {
  createAdapter,
  shellAgentScript,
  type ExecutionContext,
  type ExecutionPaths,
  type ManifestEntry,
} from "../agent/mod.ts";
import { buildExecutionPaths } from "./planner.ts";
import { extractZipArchive, isZipArchiveFile } from "../archive.ts";
import { parseExecutionResultText } from "../result.ts";
import type { MachineService } from "./machine_service.ts";

const ACTIVE_EXECUTION_STATUSES: ExecutionStatus[] = [
  "pending",
  "scheduled",
  "starting",
  "running",
  "waiting_for_user",
  "retrying",
];
const RUNNING_EXECUTION_STATUSES: ExecutionStatus[] = ["starting", "running", "waiting_for_user"];
const TERMINAL_EXECUTION_STATUSES: ExecutionStatus[] = ["completed", "failed", "cancelled"];
const ACTIVE_TASK_STATUSES: TaskView["status"][] = [
  "queued",
  "planning",
  "running",
  "waiting_for_user",
  "aggregating",
];
const ALLOWED_AGENT_STATUS: AgentStatus[] = ["working", "idle", "done", "blocked", "error", "unknown"];
// HC file.write accepts at most 8MB raw per call. Larger attachments are sent
// as smaller parts and concatenated on the target machine.
const HC_FILE_WRITE_MAX_BYTES = 8 * 1024 * 1024;
const ATTACHMENT_CHUNK_BYTES = 4 * 1024 * 1024;
// HC's headless default is 200x120, which is far larger than the platform's
// terminal viewer. Read-only observation cannot resize the remote terminal
// (observe mode never types or resizes), so start platform terminals at a size
// that fits the viewer and lets observers see the whole live screen.
export const PLATFORM_TERMINAL_SIZE = { cols: 120, rows: 30 } as const;

function mapAgentStatus(value: unknown): { status: AgentStatus; raw: HcStatus | null } {
  const normalized = normalizeHcStatus(value);
  if (normalized && (ALLOWED_AGENT_STATUS as string[]).includes(normalized.state)) {
    return { status: normalized.state as AgentStatus, raw: normalized };
  }
  return { status: "unknown", raw: normalized };
}

function shortError(error: unknown): string {
  return errorMessage(error).slice(0, 1000);
}

export interface ExecutionServiceDeps {
  store: PlatformStore;
  config: PlatformConfig;
  hc: HcClient;
  bus: EventBus;
  storage: ObjectStorage;
  machines: MachineService;
  auth: AuthService;
}

export class ExecutionService {
  private readonly store: PlatformStore;
  private readonly config: PlatformConfig;
  private readonly hc: HcClient;
  private readonly bus: EventBus;
  private readonly storage: ObjectStorage;
  private readonly machines: MachineService;
  private readonly auth: AuthService;
  private readonly launching = new Set<string>();
  private readonly checking = new Set<string>();
  private readonly lastInvalidHash = new Map<string, string>();
  onSettled: ((taskId: string) => void) | null = null;

  constructor(deps: ExecutionServiceDeps) {
    this.store = deps.store;
    this.config = deps.config;
    this.hc = deps.hc;
    this.bus = deps.bus;
    this.storage = deps.storage;
    this.machines = deps.machines;
    this.auth = deps.auth;
  }

  private publishExecution(taskId: string, executionId: string, status: string): void {
    this.bus.publish({
      type: "execution.updated",
      ts: Date.now(),
      taskId,
      executionId,
      payload: { executionId, status },
    });
  }

  private publishSession(taskId: string, executionId: string, sessionId: string): void {
    this.bus.publish({
      type: "session.updated",
      ts: Date.now(),
      taskId,
      executionId,
      payload: { sessionId },
    });
  }

  private event(execution: Pick<ExecutionView, "id" | "taskId">, eventType: string, payload?: unknown): void {
    const view = this.store.appendExecutionEvent(execution.id, execution.taskId, eventType, payload);
    this.bus.publish({
      type: "execution.event",
      ts: Date.now(),
      taskId: execution.taskId,
      executionId: execution.id,
      payload: { event: view },
    });
  }

  private notifySettled(taskId: string): void {
    try {
      this.onSettled?.(taskId);
    } catch (error) {
      log.warn(`onSettled 回调失败：${shortError(error)}`);
    }
  }

  private isTaskRoundActive(task: TaskView | null | undefined, exec: Pick<ExecutionView, "round">): boolean {
    if (!task) return false;
    if (!ACTIVE_TASK_STATUSES.includes(task.status)) return false;
    const taskRound = Math.max(1, Math.floor(task.currentRound ?? 1));
    const execRound = Math.max(1, Math.floor(exec.round ?? 1));
    return taskRound === execRound;
  }

  // ------------------------------------------------------------------ launching

  launchScheduled(): void {
    if (!this.hc.connected) return;
    const scheduled = this.store.listActiveExecutions().filter((exec) => exec.status === "scheduled");
    for (const exec of scheduled) {
      if (this.launching.has(exec.id)) continue;
      this.launching.add(exec.id);
      void this.launch(exec.id)
        .catch(async (error) => {
          log.warn(`启动 Execution ${exec.id} 失败：${shortError(error)}`);
          await this.handleLaunchFailure(exec.id, shortError(error)).catch((inner) =>
            log.error(`处理启动失败时出错：${shortError(inner)}`),
          );
        })
        .finally(() => {
          this.launching.delete(exec.id);
        });
    }
  }

  private async cleanupTerminalsByExecution(executionId: string): Promise<void> {
    try {
      const result = await this.hc.listTerminals(true, { issue_platform: "1", execution_id: executionId });
      for (const terminal of result.terminals ?? []) {
        if (terminal.state === "live") {
          await this.hc.killTerminal(terminal.address).catch(() => undefined);
          await this.hc.rmTerminal(terminal.address).catch(() => undefined);
        }
      }
    } catch {
      // best effort
    }
  }

  private async closeTerminal(address: string): Promise<void> {
    try {
      const info = await this.hc.getTerminal(address);
      if (info.state === "live") {
        await this.hc.killTerminal(address).catch(() => undefined);
      }
      await this.hc.rmTerminal(address).catch(() => undefined);
    } catch {
      // already gone
    }
  }

  private async launch(executionId: string): Promise<void> {
    let exec = this.store.getExecution(executionId);
    if (!exec || exec.status !== "scheduled") return;
    const machine = exec.machineId ? this.store.getMachine(exec.machineId) : null;
    if (!machine) {
      await this.handleLaunchFailure(executionId, "assigned machine not found");
      return;
    }
    if (machine.status !== "online") {
      this.requeue(exec, `machine ${machine.displayName} is ${machine.status}`);
      return;
    }
    if (!this.hc.connected) {
      this.requeue(exec, "HC is not connected");
      return;
    }
    const task = this.store.getTask(exec.taskId);
    if (!task) {
      await this.handleLaunchFailure(executionId, "task not found");
      return;
    }
    if (task.status === "cancelled") {
      this.store.updateExecution(exec.id, {
        status: "cancelled",
        finishedAt: Date.now(),
        error: "task cancelled",
      });
      this.notifySettled(task.id);
      return;
    }
    if (!this.isTaskRoundActive(task, exec)) {
      const taskRound = Math.max(1, Math.floor(task.currentRound ?? 1));
      const execRound = Math.max(1, Math.floor(exec.round ?? 1));
      const reason =
        execRound !== taskRound
          ? `superseded by rerun round ${taskRound}`
          : `task status is ${task.status}`;
      await this.cancelInternal(exec, null, reason);
      return;
    }
    const round = Math.max(1, Math.floor(exec.round ?? 1));
    const home = machine.capabilities.home;
    if (!home) {
      await this.handleLaunchFailure(executionId, `machine ${machine.displayName} has no home capability (probe may have failed)`);
      return;
    }
    const os = machine.capabilities.os ?? (process.platform === "win32" ? "windows" : "linux");
    const isWindows = os.toLowerCase().startsWith("win");
    const join = isWindows ? path.win32.join : path.posix.join;
    const on = machine.hcName;
    const attempt = exec.attempt + 1;
    const startedAt = Date.now();
    const paths = buildExecutionPaths({ os, home }, task.id, exec.id);
    const adapter = this.createAdapterForMachine(exec.agentType, machine, isWindows);
    const requirements = { ...exec.requirements };
    const taskRepositories = getTaskRepositories(task);
    const needsRepository = requirements.needsRepository === true && taskRepositories.length > 0;
    const items = this.store.listTaskItems(task.id);
    const attachments = this.store
      .listAttachmentsForExecution(task.id)
      .filter((att) => att.scanStatus === "clean");
    const env: Record<string, string> = {
      IP_WORKSPACE: paths.root,
      IP_PROMPT: paths.promptPath,
      IP_OUTPUT: paths.resultPath,
      IP_TASK_ID: task.id,
      IP_EXECUTION_ID: exec.id,
      IP_EXECUTION_TYPE: exec.executionType,
      IP_ROUND: String(round),
    };

    exec =
      this.store.updateExecution(exec.id, {
        attempt,
        status: "starting",
        startedAt,
        finishedAt: null,
        exitCode: null,
        error: null,
        result: null,
        resultValid: null,
        terminalAddress: null,
        workspace: paths.root,
        requirements: { ...requirements, round },
        outputSchema: exec.outputSchema ?? adapter.outputSchema(),
      }) ?? exec;
    this.lastInvalidHash.delete(exec.id);
    this.event(exec, "launching", {
      attempt,
      round,
      machine: machine.displayName,
      machineId: machine.id,
      os,
    });
    this.publishExecution(task.id, exec.id, "starting");

    let terminalAddress: string | null = null;
    try {
      // 1. Ensure remote workspace directories exist (file.write creates parents).
      await this.hc.writeFile({ on, path: join(paths.outputDir, ".keep"), data: Buffer.alloc(0) });
      await this.hc.writeFile({ on, path: join(paths.workspaceDir, ".keep"), data: Buffer.alloc(0) });
      await this.hc.writeFile({ on, path: join(paths.inputDir, ".keep"), data: Buffer.alloc(0) });

      // 2. Distribute attachments from object storage to the target machine.
      // Zip attachments are safely pre-extracted by the platform into this
      // Execution's isolated input directory before the Agent starts.
      const manifest: ManifestEntry[] = [];
      for (const att of attachments) {
        if (attempt > 1) {
          await this.removeRemoteDir(on, join(paths.inputDir, att.id), isWindows);
        }
        const entry = await this.transferAttachment(on, att, paths, isWindows, join);
        manifest.push(entry);
        if (entry.extracted) {
          this.event(exec, "attachment_extracted", {
            attachmentId: entry.id,
            filename: entry.filename,
            dir: entry.extracted.dir,
            fileCount: entry.extracted.fileCount,
            totalSize: entry.extracted.totalSize,
          });
        }
      }

      // 3. Clone and pin every requested repository when the execution needs code.
      // Each attempt gets a fresh directory tree so retries never reuse a dirty
      // or half-cloned checkout.
      const resolvedRepositories: ResolvedRepository[] = [];
      if (needsRepository) {
        const attemptReposDir = join(paths.reposDir, `attempt-${attempt}`);
        await this.hc.writeFile({ on, path: join(attemptReposDir, ".keep"), data: Buffer.alloc(0) });
        for (let index = 0; index < taskRepositories.length; index += 1) {
          const repo = taskRepositories[index]!;
          const repoLabel = `repository #${index + 1} (${repo.url})`;
          const repoDir = join(attemptReposDir, `repo-${index + 1}`);
          const cloneArgs = ["git", "clone", "--no-tags", "--depth", "1"];
          if (repo.branch) cloneArgs.push("--branch", repo.branch);
          cloneArgs.push("--", repo.url, repoDir);
          const clone = await this.hc.exec({ on, argv: cloneArgs, timeoutSeconds: 300 });
          if (clone.code !== 0) {
            throw new Error(
              `git clone failed for ${repoLabel} (code ${clone.code ?? "?"}): ${(clone.stderr || clone.stdout).trim().slice(0, 500)}`,
            );
          }
          let resolvedCommit: string | null = null;
          if (repo.commit) {
            const fetchCommit = await this.hc.exec({
              on,
              argv: ["git", "-C", repoDir, "fetch", "--depth", "1", "origin", repo.commit],
              timeoutSeconds: 180,
            });
            if (fetchCommit.code !== 0) {
              const fetchAll = await this.hc.exec({
                on,
                argv: ["git", "-C", repoDir, "fetch", "origin"],
                timeoutSeconds: 300,
              });
              if (fetchAll.code !== 0) {
                throw new Error(
                  `git fetch failed for ${repoLabel}: ${(fetchAll.stderr || fetchCommit.stderr).trim().slice(0, 500)}`,
                );
              }
            }
            const checkout = await this.hc.exec({
              on,
              argv: ["git", "-C", repoDir, "checkout", "--detach", repo.commit],
              timeoutSeconds: 120,
            });
            if (checkout.code !== 0) {
              throw new Error(
                `git checkout ${repo.commit} failed for ${repoLabel}: ${(checkout.stderr || checkout.stdout).trim().slice(0, 500)}`,
              );
            }
            resolvedCommit = repo.commit;
          }
          const rev = await this.hc.exec({
            on,
            argv: ["git", "-C", repoDir, "rev-parse", "HEAD"],
            timeoutSeconds: 60,
          });
          const head = rev.code === 0 ? rev.stdout.trim().split(/\s+/)[0] ?? null : null;
          if (head) resolvedCommit = head;
          const resolved: ResolvedRepository = {
            url: repo.url,
            branch: repo.branch ?? null,
            commit: resolvedCommit,
            path: repoDir,
          };
          resolvedRepositories.push(resolved);
          this.event(exec, "repository_ready", { index: index + 1, total: taskRepositories.length, ...resolved });
        }
      }

      // 4. Manifest and prompt.
      const manifestPayload = {
        task_id: task.id,
        execution_id: exec.id,
        round,
        attempt,
        created_at: new Date().toISOString(),
        files: manifest,
        repositories: resolvedRepositories.map((repo) => ({
          url: repo.url,
          branch: repo.branch,
          commit: repo.commit,
          path: repo.path,
        })),
        // Legacy single-repository field for older tooling/agents.
        repository: resolvedRepositories[0]
          ? {
              url: resolvedRepositories[0].url,
              branch: resolvedRepositories[0].branch,
              commit: resolvedRepositories[0].commit,
            }
          : null,
      };
      await this.hc.writeFile({
        on,
        path: paths.manifestPath,
        data: Buffer.from(JSON.stringify(manifestPayload, null, 2), "utf8"),
      });

      let resultsJson: string | null = null;
      let summaryOfExecutionIds: string[] = [];
      if (exec.executionType === "summary") {
        const siblings = this.store
          .listExecutionsByTask(task.id)
          .filter(
            (item) =>
              item.executionType !== "summary" &&
              item.id !== exec!.id &&
              Math.max(1, Math.floor(item.round ?? 1)) === round,
          );
        summaryOfExecutionIds = siblings.map((item) => item.id);
        resultsJson = JSON.stringify(
          siblings.map((item) => ({
            executionId: item.id,
            executionType: item.executionType,
            machine: item.machineName ?? null,
            status: item.status,
            error: item.error,
            result: item.result,
          })),
          null,
          2,
        );
        if (resultsJson.length > 400_000) resultsJson = `${resultsJson.slice(0, 400_000)}\n... (truncated)`;
      }
      const previousReport =
        round > 1
          ? (this.store.getReportByTask(task.id, round - 1) ?? this.store.getReportByTask(task.id))
          : null;
      const context: ExecutionContext = {
        task,
        items,
        attachments,
        executionId: exec.id,
        executionType: exec.executionType,
        round,
        previousReport,
        attempt,
        maxAttempts: exec.maxAttempts,
        timeoutSeconds: exec.timeoutSeconds,
        paths,
        repositories: needsRepository ? resolvedRepositories : [],
        manifest,
        resultsJson,
        summaryOfExecutionIds,
      };
      const prompt = adapter.buildPrompt(context);
      exec = this.store.updateExecution(exec.id, { prompt }) ?? exec;
      await this.hc.writeFile({ on, path: paths.promptPath, data: Buffer.from(prompt, "utf8") });

      // 5. Install the HC template (and deterministic shell helper) on the target machine.
      const templateName = adapter.templateName(exec.executionType);
      const templatePath = join(paths.templatesDir, `${templateName}.md`);
      await this.hc.writeFile({
        on,
        path: templatePath,
        data: Buffer.from(adapter.templateContent(exec.executionType, context), "utf8"),
      });
      if (exec.agentType === "shell") {
        await this.hc.writeFile({
          on,
          path: join(paths.binDir, "shell-agent.sh"),
          data: Buffer.from(shellAgentScript(), "utf8"),
        });
      }

      // 6. Launch the agent terminal: template first, direct launch as fallback.
      const name = `ip-${exec.id.slice(0, 8)}-a${attempt}`.slice(0, 32);
      const labels: Record<string, string> = {
        issue_platform: "1",
        task_id: task.id,
        execution_id: exec.id,
        execution_type: exec.executionType,
        attempt: String(attempt),
        round: String(round),
      };
      let run: HcRunResult | null = null;
      let launchMode: "template" | "direct" = "template";
      let templateError: string | null = null;
      try {
        run = await this.hc.runTerminal({
          argv: [templateName, prompt],
          cwd: paths.root,
          on,
          name,
          labels,
          size: { ...PLATFORM_TERMINAL_SIZE },
          env,
          timeoutSeconds: 100,
        });
      } catch (error) {
        templateError = shortError(error);
        log.warn(`模板启动失败（execution ${exec.id}）：${templateError}；尝试直接启动 Agent`);
      }
      if (!run) {
        launchMode = "direct";
        run = await this.hc.runTerminal({
          argv: adapter.directArgv(),
          cwd: paths.root,
          on,
          name,
          labels,
          size: { ...PLATFORM_TERMINAL_SIZE },
          env,
          timeoutSeconds: 40,
        });
      }
      terminalAddress = run.address;
      const initialStatus = mapAgentStatus(run.status);
      const sessionId = uuid();
      this.store.createAgentSession({
        id: sessionId,
        executionId: exec.id,
        taskId: task.id,
        tenantId: exec.tenantId,
        agentType: exec.agentType,
        terminalAddress: run.address,
        agentStatus: initialStatus.status,
        processState: run.state ?? "live",
        exitCode: run.exit_code ?? null,
      });
      exec =
        this.store.updateExecution(exec.id, {
          status: "running",
          terminalAddress: run.address,
          requirements: {
            ...requirements,
            round,
            resolvedRepositories,
            // Legacy single-repository field kept for older reports/readers.
            resolvedRepository: resolvedRepositories[0] ?? null,
            snapshotKey: null,
            resultKey: null,
            launchMode,
            templateName,
            terminalName: name,
            templateError,
          },
        }) ?? exec;
      this.event(exec, "launched", {
        terminalAddress: run.address,
        machine: machine.displayName,
        machineId: machine.id,
        round,
        attempt,
        launchMode,
        templateName,
        templateError,
        firstMessage: run.first_message ?? null,
      });
      this.publishExecution(task.id, exec.id, "running");
      this.publishSession(task.id, exec.id, sessionId);

      // 7. Make sure the agent actually received its prompt.
      if (launchMode === "direct") {
        await this.sendInitialPromptDirect(exec, run.address, prompt);
      } else if (run.first_message && run.first_message.sent === false) {
        this.event(exec, "first_message_not_sent", {
          reason: run.first_message.reason ?? "unknown",
        });
        try {
          await this.hc.sendText(run.address, prompt, { timeoutSeconds: 30 });
          this.event(exec, "prompt_sent_fallback", { mode: "template-fallback" });
        } catch (error) {
          this.event(exec, "prompt_send_failed", { error: shortError(error) });
        }
      }
    } catch (error) {
      if (terminalAddress) {
        await this.closeTerminal(terminalAddress).catch(() => undefined);
      }
      throw error;
    } finally {
      // Let the polling loop take over even if the launch partially failed.
      void this.checkExecution(executionId).catch(() => undefined);
    }
  }

  private async removeRemoteDir(on: string | null, remoteDir: string, isWindows: boolean): Promise<void> {
    if (isWindows) {
      const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
      const script = [
        "$ErrorActionPreference = 'Stop'",
        `if (Test-Path -LiteralPath ${quote(remoteDir)}) { Remove-Item -LiteralPath ${quote(remoteDir)} -Recurse -Force }`,
      ].join("; ");
      const result = await this.hc.exec({
        on,
        argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
        timeoutSeconds: 120,
      });
      if (result.code !== 0) {
        throw new Error(
          `failed to clean old attachment directory ${remoteDir}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`,
        );
      }
      return;
    }
    const result = await this.hc.exec({
      on,
      argv: ["sh", "-c", 'rm -rf -- "$1"', "sh", remoteDir],
      timeoutSeconds: 120,
    });
    if (result.code !== 0) {
      throw new Error(
        `failed to clean old attachment directory ${remoteDir}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`,
      );
    }
  }

  private async transferLocalFile(
    on: string | null,
    sourcePath: string,
    remotePath: string,
    expectedSize: number,
    expectedSha256: string,
    chunkDir: string,
    isWindows: boolean,
    join: (...parts: string[]) => string,
    label: string,
  ): Promise<void> {
    let size: number;
    try {
      size = statSync(sourcePath).size;
    } catch {
      throw new Error(`attachment object missing in object storage: ${label}`);
    }
    if (size !== expectedSize) {
      throw new Error(`attachment object size mismatch for ${label}: expected ${expectedSize}, got ${size}`);
    }
    if (size <= HC_FILE_WRITE_MAX_BYTES) {
      const data = readFileSync(sourcePath);
      await this.hc.writeFile({ on, path: remotePath, data });
      return;
    }
    const handle = await open(sourcePath, "r");
    let parts = 0;
    try {
      const buffer = Buffer.allocUnsafe(ATTACHMENT_CHUNK_BYTES);
      let offset = 0;
      while (offset < size) {
        const want = Math.min(ATTACHMENT_CHUNK_BYTES, size - offset);
        const { bytesRead } = await handle.read(buffer, 0, want, offset);
        if (bytesRead <= 0) throw new Error(`unexpected EOF while reading attachment ${label}`);
        await this.hc.writeFile({
          on,
          path: join(chunkDir, `part-${String(parts).padStart(6, "0")}`),
          data: buffer.subarray(0, bytesRead),
        });
        offset += bytesRead;
        parts += 1;
      }
      if (isWindows) {
        await this.concatChunksWindows(on, chunkDir, remotePath, size, expectedSha256);
      } else {
        await this.concatChunksPosix(on, chunkDir, remotePath, size, expectedSha256);
      }
    } finally {
      await handle.close();
    }
    log.info(`已分块分发大附件 ${label}（${size} 字节，${parts} 块）到 ${remotePath}`);
  }

  private async transferAttachment(
    on: string | null,
    att: AttachmentView & { objectKey: string },
    paths: ExecutionPaths,
    isWindows: boolean,
    join: (...parts: string[]) => string,
  ): Promise<ManifestEntry> {
    const safeName = sanitizeFilename(att.filename);
    const attachmentDir = join(paths.inputDir, att.id);
    const remotePath = join(attachmentDir, safeName);
    if (!isPathInside(paths.inputDir, remotePath)) {
      throw new Error(`attachment path escapes input directory: ${att.filename}`);
    }
    const sourcePath = this.storage.pathOf(att.objectKey);
    await this.transferLocalFile(
      on,
      sourcePath,
      remotePath,
      att.size,
      att.checksum,
      join(attachmentDir, ".chunks"),
      isWindows,
      join,
      att.filename,
    );
    const entry: ManifestEntry = {
      id: att.id,
      filename: safeName,
      path: `input/${att.id}/${safeName}`,
      size: att.size,
      sha256: att.checksum,
      contentType: att.contentType,
    };

    if (isZipArchiveFile(sourcePath, att.filename, att.contentType)) {
      const tempDir = mkdtempSync(path.join(this.storage.tmpDir, "extract-"));
      try {
        const extraction = await extractZipArchive(sourcePath, tempDir);
        if (extraction.files.length > 0) {
          const remoteExtractedDir = join(attachmentDir, "extracted");
          if (!isPathInside(paths.inputDir, remoteExtractedDir)) {
            throw new Error(`extracted directory escapes input directory: ${att.filename}`);
          }
          for (let index = 0; index < extraction.files.length; index += 1) {
            const file = extraction.files[index]!;
            const localFile = path.join(tempDir, ...file.path.split("/"));
            const segments = file.path.split("/");
            const remoteFile = join(remoteExtractedDir, ...segments);
            if (!isPathInside(remoteExtractedDir, remoteFile)) {
              throw new Error(`extracted file path escapes directory: ${file.path}`);
            }
            const remoteParent = join(remoteExtractedDir, ...segments.slice(0, -1));
            await this.transferLocalFile(
              on,
              localFile,
              remoteFile,
              file.size,
              file.sha256,
              join(remoteParent, `.chunks-extracted-${index}`),
              isWindows,
              join,
              `${att.filename}:${file.path}`,
            );
          }
          entry.extracted = {
            dir: `input/${att.id}/extracted`,
            fileCount: extraction.files.length,
            totalSize: extraction.totalSize,
            files: extraction.files,
          };
          log.info(
            `已预解压附件 ${safeName} 到 Execution 输入目录（${extraction.files.length} 个文件，${extraction.totalSize} 字节）`,
          );
        }
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
    return entry;
  }

  private async concatChunksPosix(
    on: string | null,
    chunkDir: string,
    remotePath: string,
    expectedSize: number,
    expectedSha256: string,
  ): Promise<void> {
    const script = [
      'cat "$1"/part-* > "$2" || exit 1',
      '[ "$(wc -c < "$2")" -eq "$3" ] || exit 2',
      "if command -v sha256sum >/dev/null 2>&1; then",
      '  [ "$(sha256sum "$2" | cut -d\' \' -f1)" = "$4" ] || exit 3',
      "elif command -v shasum >/dev/null 2>&1; then",
      '  [ "$(shasum -a 256 "$2" | cut -d\' \' -f1)" = "$4" ] || exit 4',
      "fi",
      'rm -rf "$1"',
    ].join("\n");
    const result = await this.hc.exec({
      on,
      argv: ["sh", "-c", script, "sh", chunkDir, remotePath, String(expectedSize), expectedSha256],
      timeoutSeconds: 600,
    });
    if (result.code !== 0) {
      throw new Error(
        `concat attachment chunks failed (code ${result.code ?? "?"}): ${(result.stderr || result.stdout).trim().slice(0, 500)}`,
      );
    }
  }

  private async concatChunksWindows(
    on: string | null,
    chunkDir: string,
    remotePath: string,
    expectedSize: number,
    expectedSha256: string,
  ): Promise<void> {
    const q = (value: string) => `'${value.replace(/'/g, "''")}'`;
    const script = [
      "$ErrorActionPreference = 'Stop'",
      `$out = [System.IO.File]::Create(${q(remotePath)})`,
      "try {",
      `  Get-ChildItem -LiteralPath ${q(chunkDir)} -Filter 'part-*' | Sort-Object Name | ForEach-Object {`,
      "    $src = [System.IO.File]::OpenRead($_.FullName)",
      "    try { $src.CopyTo($out) } finally { $src.Dispose() }",
      "  }",
      "} finally { $out.Dispose() }",
      `if ((Get-Item -LiteralPath ${q(remotePath)}).Length -ne ${expectedSize}) { throw 'attachment size mismatch after concat' }`,
      `if ((Get-FileHash -LiteralPath ${q(remotePath)} -Algorithm SHA256).Hash.ToLowerInvariant() -ne ${q(expectedSha256)}) { throw 'attachment checksum mismatch after concat' }`,
      `Remove-Item -LiteralPath ${q(chunkDir)} -Recurse -Force`,
    ].join("; ");
    const result = await this.hc.exec({
      on,
      argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
      timeoutSeconds: 600,
    });
    if (result.code !== 0) {
      throw new Error(
        `concat attachment chunks failed (code ${result.code ?? "?"}): ${(result.stderr || result.stdout).trim().slice(0, 500)}`,
      );
    }
  }

  private createAdapterForMachine(agentType: string, machine: { capabilities: Record<string, unknown> }, isWindows: boolean) {
    const agentConfig = this.config.agents[agentType];
    if (!agentConfig || isWindows) return createAdapter(agentType, this.config);
    const baseCommand = agentConfig.command.trim().split(/\s+/)[0] ?? "";
    const resolved = machine.capabilities?.commands as Record<string, string | null> | undefined;
    const resolvedPath = baseCommand ? resolved?.[baseCommand] : null;
    if (!resolvedPath || typeof resolvedPath !== "string" || !resolvedPath.trim()) {
      return createAdapter(agentType, this.config);
    }
    // Remote shells started by HC may not inherit fnm/nvm/volta PATH entries,
    // so launch the Agent by the absolute path discovered during probing.
    return createAdapter(agentType, {
      ...this.config,
      agents: {
        ...this.config.agents,
        [agentType]: { ...agentConfig, command: resolvedPath.trim() },
      },
    });
  }

  private async sendInitialPromptDirect(exec: ExecutionView, address: string, prompt: string): Promise<void> {
    let lastError = "unknown error";
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, i === 0 ? 2500 : 2500));
      try {
        const info = await this.hc.getTerminal(address);
        if (info.state === "finished") {
          throw new Error(
            `agent exited before the prompt was sent (exit code ${info.exit_code ?? "?"}, reason ${info.reason ?? "unknown"})`,
          );
        }
        await this.hc.sendText(address, prompt, { timeoutSeconds: 30 });
        this.event(exec, "prompt_sent", { mode: "direct", attempts: i + 1 });
        return;
      } catch (error) {
        lastError = shortError(error);
        if (/exited before the prompt/.test(lastError)) break;
      }
    }
    throw new Error(`failed to send prompt to agent terminal ${address}: ${lastError}`);
  }

  private requeue(exec: ExecutionView, reason: string): void {
    this.store.updateExecution(exec.id, {
      status: "pending",
      machineId: null,
      terminalAddress: null,
      schedulerReason: `requeued: ${reason}`,
    });
    this.event(exec, "requeued", { reason });
    this.publishExecution(exec.taskId, exec.id, "pending");
  }

  private async handleLaunchFailure(executionId: string, reason: string): Promise<void> {
    const exec = this.store.getExecution(executionId);
    if (!exec) return;
    if (exec.status === "cancelled" || exec.status === "completed" || exec.status === "failed") return;
    await this.cleanupTerminalsByExecution(exec.id);
    if (exec.session && exec.session.processState !== "finished") {
      this.store.releaseControl(exec.session.id);
      this.store.updateAgentSession(exec.session.id, { processState: "finished" });
    }
    const task = this.store.getTask(exec.taskId);
    if (this.isTaskRoundActive(task, exec) && exec.attempt < exec.maxAttempts) {
      this.store.updateExecution(exec.id, {
        status: "pending",
        machineId: null,
        terminalAddress: null,
        error: reason,
        finishedAt: null,
        schedulerReason: `auto-retry after attempt ${exec.attempt}: ${reason}`.slice(0, 500),
      });
      this.event(exec, "auto_retry", { attempt: exec.attempt, maxAttempts: exec.maxAttempts, reason });
      this.publishExecution(exec.taskId, exec.id, "pending");
      return;
    }
    this.failFinal(exec, reason, null, null);
  }

  private failFinal(exec: ExecutionView, reason: string, exitCode: number | null, session: AgentSessionView | null): void {
    const current = this.store.getExecution(exec.id) ?? exec;
    if (current.status === "cancelled" || current.status === "completed" || current.status === "failed") return;
    this.store.updateExecution(exec.id, {
      status: "failed",
      finishedAt: Date.now(),
      error: reason.slice(0, 2000),
      exitCode,
      resultValid: false,
    });
    const sess = session ?? current.session ?? null;
    if (sess) {
      this.store.releaseControl(sess.id);
      this.store.updateAgentSession(sess.id, { processState: "finished", exitCode });
    }
    this.event(current, "failed", { error: reason, exitCode, attempt: current.attempt });
    this.publishExecution(current.taskId, current.id, "failed");
    if (sess) this.publishSession(current.taskId, current.id, sess.id);
    this.notifySettled(current.taskId);
  }

  private async failOrRetry(
    exec: ExecutionView,
    reason: string,
    options: { retryable: boolean; exitCode: number | null; session?: AgentSessionView | null; closeAddress?: string | null },
  ): Promise<void> {
    const fresh = this.store.getExecution(exec.id) ?? exec;
    if (TERMINAL_EXECUTION_STATUSES.includes(fresh.status)) return;
    const session = options.session ?? fresh.session ?? null;
    if (session) {
      this.store.releaseControl(session.id);
      this.store.updateAgentSession(session.id, {
        processState: "finished",
        exitCode: options.exitCode ?? session.exitCode ?? null,
      });
      this.publishSession(fresh.taskId, fresh.id, session.id);
    }
    if (options.closeAddress) {
      await this.closeTerminal(options.closeAddress).catch(() => undefined);
    }
    const task = this.store.getTask(fresh.taskId);
    if (options.retryable && this.isTaskRoundActive(task, fresh) && fresh.attempt < fresh.maxAttempts) {
      this.store.updateExecution(fresh.id, {
        status: "pending",
        machineId: null,
        terminalAddress: null,
        finishedAt: null,
        exitCode: options.exitCode ?? null,
        error: reason.slice(0, 2000),
        resultValid: false,
        schedulerReason: `auto-retry after attempt ${fresh.attempt}: ${reason}`.slice(0, 500),
      });
      this.event(fresh, "auto_retry", {
        attempt: fresh.attempt,
        maxAttempts: fresh.maxAttempts,
        reason: reason.slice(0, 1000),
      });
      this.publishExecution(fresh.taskId, fresh.id, "pending");
      return;
    }
    this.failFinal(fresh, reason, options.exitCode ?? null, session);
  }

  // ------------------------------------------------------------------ polling / events

  pollActive(): void {
    if (!this.hc.connected) return;
    const active = this.store.listActiveExecutions().filter((exec) => RUNNING_EXECUTION_STATUSES.includes(exec.status));
    for (const exec of active) {
      if (this.checking.has(exec.id)) continue;
      this.checking.add(exec.id);
      void this.checkExecutionInternal(exec.id)
        .catch((error) => log.debug(`检查 Execution ${exec.id} 出错：${shortError(error)}`))
        .finally(() => this.checking.delete(exec.id));
    }
  }

  async checkExecution(executionId: string): Promise<void> {
    if (this.checking.has(executionId)) return;
    this.checking.add(executionId);
    try {
      await this.checkExecutionInternal(executionId);
    } finally {
      this.checking.delete(executionId);
    }
  }

  private async checkExecutionInternal(executionId: string): Promise<void> {
    const exec = this.store.getExecution(executionId);
    if (!exec) return;
    if (!RUNNING_EXECUTION_STATUSES.includes(exec.status)) return;
    if (!this.hc.connected) return;
    const task = this.store.getTask(exec.taskId);
    if (!this.isTaskRoundActive(task, exec)) {
      const taskRound = Math.max(1, Math.floor(task?.currentRound ?? 1));
      const execRound = Math.max(1, Math.floor(exec.round ?? 1));
      const reason = !task
        ? "task not found"
        : execRound !== taskRound
          ? `superseded by rerun round ${taskRound}`
          : `task status is ${task.status}`;
      await this.cancelInternal(exec, null, reason);
      return;
    }
    const session = exec.session;
    const address = exec.terminalAddress;
    if (!address || !session) {
      if (Date.now() - exec.updatedAt > 120_000) {
        await this.failOrRetry(exec, "terminal address was never recorded", { retryable: true, exitCode: null });
      }
      return;
    }
    const machine = exec.machineId ? this.store.getMachine(exec.machineId) : null;
    const home = machine?.capabilities.home;
    const os = machine?.capabilities.os ?? (process.platform === "win32" ? "windows" : "linux");
    const on = machine?.hcName ?? null;

    let terminal: HcTerminal;
    try {
      terminal = await this.hc.getTerminal(address);
    } catch (error) {
      const message = shortError(error);
      if (/not_found|unknown terminal|no such terminal|not found/i.test(message)) {
        this.event(exec, "terminal_lost", { reason: message });
        await this.failOrRetry(exec, `terminal lost: ${message}`, {
          retryable: true,
          exitCode: null,
          session,
          closeAddress: null,
        });
      }
      return;
    }

    // 1. Sync process state and OSC 7501 agent status (never guess from screen text).
    const mapped = mapAgentStatus(terminal.status);
    const agentStatus: AgentStatus = mapped.status;
    const processState = terminal.state ?? session.processState;
    const exitCode = terminal.exit_code ?? session.exitCode;
    const statusChanged =
      agentStatus !== session.agentStatus ||
      processState !== session.processState ||
      exitCode !== session.exitCode;
    if (statusChanged) {
      this.store.updateAgentSession(session.id, {
        agentStatus,
        processState,
        exitCode: exitCode ?? null,
      });
      this.event(exec, "agent_status", {
        agentStatus,
        processState,
        exitCode: exitCode ?? null,
        status: mapped.raw,
      });
      this.publishSession(exec.taskId, exec.id, session.id);
    }

    if (exec.status === "waiting_for_user" && ["working", "idle", "done"].includes(agentStatus)) {
      this.store.updateExecution(exec.id, { status: "running" });
      this.event(exec, "resumed", { agentStatus });
      this.publishExecution(exec.taskId, exec.id, "running");
      this.notifySettled(exec.taskId);
    } else if (agentStatus === "blocked" && exec.status !== "waiting_for_user") {
      this.store.updateExecution(exec.id, { status: "waiting_for_user" });
      this.event(exec, "waiting_for_user", { status: mapped.raw });
      this.publishExecution(exec.taskId, exec.id, "waiting_for_user");
      this.notifySettled(exec.taskId);
    }

    // 2. Collect the structured result file when available.
    let invalidErrors: string[] = [];
    if (home) {
      const paths = buildExecutionPaths({ os, home }, exec.taskId, exec.id);
      let resultText: string | null = null;
      try {
        const file = await this.hc.readFile({ on, path: paths.resultPath, limit: 20000 });
        resultText = file.text;
      } catch {
        resultText = null;
      }
      if (resultText !== null && resultText.trim().length > 0) {
        const validation = parseExecutionResultText(resultText);
        if (validation.valid && validation.result) {
          await this.completeExecution(exec, session, terminal, validation.result, resultText, paths);
          return;
        }
        invalidErrors = validation.errors;
        const hash = createHash("sha1").update(resultText).digest("hex");
        if (this.lastInvalidHash.get(exec.id) !== hash) {
          this.lastInvalidHash.set(exec.id, hash);
          this.event(exec, "result_invalid", { errors: validation.errors });
        }
      }
    }

    // 3. Process exit handling.
    if (terminal.state === "finished") {
      const code = terminal.exit_code ?? null;
      const detail =
        invalidErrors.length > 0
          ? `result.json 不合法：${invalidErrors.join("; ")}`
          : "未生成 result.json";
      const reason = `agent 进程已退出（exit code ${code ?? "?"}，reason ${terminal.reason ?? "unknown"}），但${detail}`;
      this.event(exec, "process_finished", {
        exitCode: code,
        signal: terminal.signal ?? null,
        reason: terminal.reason ?? null,
      });
      await this.failOrRetry(exec, reason, {
        retryable: true,
        exitCode: code,
        session,
        closeAddress: address,
      });
      return;
    }

    // 4. Timeout.
    if (exec.startedAt && Date.now() - exec.startedAt > exec.timeoutSeconds * 1000) {
      this.event(exec, "timeout", { timeoutSeconds: exec.timeoutSeconds, attempt: exec.attempt });
      await this.failOrRetry(exec, `execution timed out after ${exec.timeoutSeconds}s`, {
        retryable: false,
        exitCode: terminal.exit_code ?? null,
        session,
        closeAddress: address,
      });
    }
  }

  private async completeExecution(
    exec: ExecutionView,
    session: AgentSessionView,
    terminal: HcTerminal,
    result: ExecutionResult,
    resultText: string,
    paths: ExecutionPaths,
  ): Promise<void> {
    const address = exec.terminalAddress ?? "";
    let snapshotKey: string | null = null;
    let resultKey: string | null = null;
    try {
      resultKey = this.storage.put(
        `results/${exec.taskId}/${exec.id}-a${exec.attempt}.json`,
        Buffer.from(resultText, "utf8"),
      ).key;
    } catch (error) {
      log.warn(`保存结果对象失败：${shortError(error)}`);
    }
    try {
      let snapshot = "";
      try {
        const read = await this.hc.readTerminal(address, 2000);
        snapshot = read.text ?? "";
      } catch {
        snapshot = "";
      }
      snapshotKey = this.storage.put(
        `snapshots/${exec.taskId}/${exec.id}-a${exec.attempt}.txt`,
        Buffer.from(snapshot, "utf8"),
      ).key;
    } catch (error) {
      log.warn(`保存终端快照失败：${shortError(error)}`);
    }
    const current = this.store.getExecution(exec.id);
    if (!current || current.status === "cancelled") return;
    this.store.releaseControl(session.id);
    this.store.updateAgentSession(session.id, {
      processState: "finished",
      exitCode: terminal.exit_code ?? session.exitCode ?? 0,
    });
    this.store.updateExecution(exec.id, {
      status: "completed",
      finishedAt: Date.now(),
      exitCode: terminal.exit_code ?? 0,
      error: null,
      result,
      resultValid: true,
      requirements: {
        ...current.requirements,
        snapshotKey,
        resultKey,
        completedFrom: "result-file",
      },
    });
    this.event(current, "result_collected", {
      resultKey,
      snapshotKey,
      findings: result.findings.length,
      summary: result.summary.slice(0, 300),
    });
    this.event(current, "completed", { attempt: current.attempt });
    this.publishExecution(current.taskId, current.id, "completed");
    this.publishSession(current.taskId, current.id, session.id);
    await this.closeTerminal(address).catch(() => undefined);
    this.notifySettled(current.taskId);
  }

  async handleHcEvent(notification: HcEventNotification): Promise<void> {
    const params = notification.params ?? {};
    const terminalAddress = typeof params.terminal === "string" ? params.terminal : null;
    const type = typeof params.type === "string" ? params.type : "";
    const data = (params.data ?? {}) as Record<string, unknown>;
    if (!terminalAddress || !type) return;
    const session = this.store.getAgentSessionByTerminal(terminalAddress);
    if (!session) return;
    const exec = this.store.getExecution(session.executionId);
    if (!exec || TERMINAL_EXECUTION_STATUSES.includes(exec.status)) return;

    if (type === "status") {
      const mapped = mapAgentStatus(data);
      if (mapped.status !== session.agentStatus) {
        this.store.updateAgentSession(session.id, { agentStatus: mapped.status });
        this.event(exec, "agent_status", {
          agentStatus: mapped.status,
          processState: session.processState,
          status: mapped.raw,
          source: "hc-event",
        });
        this.publishSession(exec.taskId, exec.id, session.id);
      }
    } else if (type === "turn" || type === "title" || type === "created" || type === "restarted") {
      this.event(exec, `hc_${type}`, data);
    } else if (type === "finished") {
      this.event(exec, "process_finished", data);
    } else if (type === "lost") {
      this.event(exec, "terminal_lost", { reason: data.reason ?? "lost event", source: "hc-event" });
    } else if (type === "removed") {
      if (!TERMINAL_EXECUTION_STATUSES.includes(exec.status)) {
        this.event(exec, "terminal_lost", { reason: "terminal removed", source: "hc-event" });
      }
    }
    if (["status", "finished", "lost", "removed", "turn"].includes(type)) {
      await this.checkExecution(exec.id);
    }
  }

  async handleSnapshot(terminals: HcTerminal[]): Promise<void> {
    const addresses = new Set(terminals.map((terminal) => terminal.address));
    const active = this.store.listActiveExecutions().filter((exec) => RUNNING_EXECUTION_STATUSES.includes(exec.status));
    for (const exec of active) {
      if (exec.terminalAddress && !addresses.has(exec.terminalAddress)) {
        await this.checkExecution(exec.id).catch(() => undefined);
      } else {
        await this.checkExecution(exec.id).catch(() => undefined);
      }
    }
  }

  async reconcile(): Promise<void> {
    const active = this.store.listActiveExecutions().filter((exec) => RUNNING_EXECUTION_STATUSES.includes(exec.status));
    for (const exec of active) {
      await this.checkExecution(exec.id).catch((error) => log.debug(`对账 Execution ${exec.id} 失败：${shortError(error)}`));
    }
  }

  // ------------------------------------------------------------------ manual operations

  private async removeRemoteTaskWorkspace(
    machine: MachineView,
    taskId: string,
  ): Promise<{ path: string; status: TaskCleanupWorkspaceView["status"]; error: string | null }> {
    const home = machine.capabilities.home;
    if (!home) {
      return { path: "", status: "failed", error: "machine has no home capability (probe may have failed)" };
    }
    const os = machine.capabilities.os ?? (process.platform === "win32" ? "windows" : "linux");
    const isWindows = os.toLowerCase().startsWith("win");
    const join = isWindows ? path.win32.join : path.posix.join;
    const workspacePath = join(home, ".herdr-issue-platform", "workspaces", taskId);
    const on = machine.hcName;
    try {
      let result;
      if (isWindows) {
        const q = (value: string) => `'${value.replace(/'/g, "''")}'`;
        const script = [
          `if (Test-Path -LiteralPath ${q(workspacePath)})`,
          `{ Remove-Item -LiteralPath ${q(workspacePath)} -Recurse -Force; Write-Output 'removed' }`,
          `else { Write-Output 'absent' }`,
        ].join(" ");
        result = await this.hc.exec({
          on,
          argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
          timeoutSeconds: 120,
        });
      } else {
        const script = 'if [ -e "$1" ]; then rm -rf -- "$1" && printf removed || exit 1; else printf absent; fi';
        result = await this.hc.exec({
          on,
          argv: ["sh", "-c", script, "sh", workspacePath],
          timeoutSeconds: 120,
        });
      }
      const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
      if (result.code !== 0) {
        return {
          path: workspacePath,
          status: "failed",
          error: `exit code ${result.code ?? "?"}: ${output.slice(0, 500)}`,
        };
      }
      if (output.includes("removed")) return { path: workspacePath, status: "removed", error: null };
      if (output.includes("absent")) return { path: workspacePath, status: "skipped", error: null };
      return { path: workspacePath, status: "failed", error: `unexpected output: ${output.slice(0, 500)}` };
    } catch (error) {
      return { path: workspacePath, status: "failed", error: shortError(error) };
    }
  }

  async cleanupTaskResources(task: TaskView): Promise<{
    releasedLeases: number;
    sessionsClosed: number;
    terminalsFound: number;
    terminalsRemoved: number;
    workspaces: TaskCleanupWorkspaceView[];
    errors: string[];
  }> {
    const sessions = this.store.listAgentSessionsByTask(task.id);
    let releasedLeases = 0;
    let sessionsClosed = 0;
    for (const session of sessions) {
      if (session.controllerUserId !== null || session.controlExpiresAt !== null) {
        this.store.releaseControl(session.id);
        releasedLeases += 1;
      }
      if (session.processState !== "finished") {
        this.store.updateAgentSession(session.id, { processState: "finished" });
        sessionsClosed += 1;
      }
    }

    const errors: string[] = [];
    const workspaces: TaskCleanupWorkspaceView[] = [];
    let terminalsFound = 0;
    let terminalsRemoved = 0;
    const executions = this.store.listExecutionsByTask(task.id);
    const candidateAddresses = new Set<string>();
    for (const session of sessions) {
      if (session.terminalAddress) candidateAddresses.add(session.terminalAddress);
    }
    const machineIds: string[] = [];
    for (const exec of executions) {
      if (exec.machineId && !machineIds.includes(exec.machineId)) machineIds.push(exec.machineId);
    }

    if (!this.hc.connected) {
      if (candidateAddresses.size > 0) {
        errors.push(`HC 未连接，无法确认并清理任务终端（候选 ${candidateAddresses.size} 个）`);
      }
      for (const machineId of machineIds) {
        const machine = this.store.getMachine(machineId);
        const error = "HC 未连接，无法删除远端工作目录";
        workspaces.push({
          machineId,
          machineName: machine?.displayName ?? machineId,
          hcName: machine?.hcName ?? null,
          path: "",
          status: "failed",
          error,
        });
        errors.push(`${machine?.displayName ?? machineId}: ${error}`);
      }
      return { releasedLeases, sessionsClosed, terminalsFound, terminalsRemoved, workspaces, errors };
    }

    try {
      const listed = await this.hc.listTerminals(true, { issue_platform: "1", task_id: task.id });
      for (const terminal of listed.terminals ?? []) {
        if (terminal.address) candidateAddresses.add(terminal.address);
      }
    } catch (error) {
      errors.push(`列出任务终端失败：${shortError(error)}`);
    }

    for (const address of candidateAddresses) {
      let info: HcTerminal;
      try {
        info = await this.hc.getTerminal(address);
      } catch (error) {
        const message = shortError(error);
        if (/not_found|unknown terminal|no such terminal|not found/i.test(message)) continue;
        errors.push(`查询终端 ${address} 失败：${message}`);
        continue;
      }
      terminalsFound += 1;
      if (info.state === "live") {
        try {
          await this.hc.killTerminal(address);
        } catch (error) {
          const message = shortError(error);
          if (!/not_found|unknown terminal|no such terminal|not found/i.test(message)) {
            errors.push(`终止终端 ${address} 失败：${message}`);
          }
        }
      }
      let removed = false;
      try {
        await this.hc.rmTerminal(address);
        removed = true;
      } catch (error) {
        const message = shortError(error);
        if (/not_found|unknown terminal|no such terminal|not found/i.test(message)) {
          removed = true;
        } else {
          errors.push(`移除终端 ${address} 失败：${message}`);
        }
      }
      if (removed) terminalsRemoved += 1;
    }

    for (const machineId of machineIds) {
      const machine = this.store.getMachine(machineId);
      if (!machine) {
        const error = "assigned machine not found";
        workspaces.push({
          machineId,
          machineName: machineId,
          hcName: null,
          path: "",
          status: "failed",
          error,
        });
        errors.push(`${machineId}: ${error}`);
        continue;
      }
      const removed = await this.removeRemoteTaskWorkspace(machine, task.id);
      workspaces.push({
        machineId: machine.id,
        machineName: machine.displayName,
        hcName: machine.hcName,
        path: removed.path,
        status: removed.status,
        error: removed.error,
      });
      if (removed.status === "failed") {
        errors.push(`${machine.displayName}: ${removed.error ?? "删除工作目录失败"}`);
      }
    }

    return { releasedLeases, sessionsClosed, terminalsFound, terminalsRemoved, workspaces, errors };
  }

  async retry(actor: RequestActor, executionId: string): Promise<ExecutionView> {
    const exec = this.store.getExecution(executionId);
    if (!exec) throw new HttpError(404, "Execution 不存在");
    const task = this.store.getTask(exec.taskId);
    assertCanAccessTask(actor.user, task);
    if (task!.status === "cancelled") throw new HttpError(409, "任务已取消，不能重试单个执行");
    if (task!.status === "completed" || task!.status === "failed" || task!.status === "awaiting_confirmation") {
      throw new HttpError(409, "任务已结束或待确认，不能重试单个执行");
    }
    if (Math.max(1, Math.floor(exec.round ?? 1)) !== Math.max(1, Math.floor(task!.currentRound ?? 1))) {
      throw new HttpError(409, "只能重试当前轮次的执行");
    }
    if (ACTIVE_EXECUTION_STATUSES.includes(exec.status)) {
      throw new HttpError(409, exec.status === "pending" ? "执行已在等待调度" : "执行仍在进行中，请先取消后再重试");
    }
    if (exec.status === "completed") throw new HttpError(409, "已完成的执行不能重试；如需重跑请创建新任务");
    if (exec.attempt >= exec.maxAttempts) {
      throw new HttpError(409, `已达到最大尝试次数（${exec.maxAttempts}）`);
    }
    // Never allow two live terminals for the same execution.
    if (exec.terminalAddress) {
      try {
        const info = await this.hc.getTerminal(exec.terminalAddress);
        if (info.state === "live") {
          throw new HttpError(409, "原 Terminal 仍在运行，请先取消该执行后再重试");
        }
      } catch (error) {
        if (error instanceof HttpError) throw error;
      }
    }
    if (this.hc.connected) {
      try {
        const listed = await this.hc.listTerminals(true, { issue_platform: "1", execution_id: executionId });
        const live = (listed.terminals ?? []).find((terminal) => terminal.state === "live");
        if (live) throw new HttpError(409, `原 Terminal ${live.address} 仍在运行，请先取消该执行后再重试`);
      } catch (error) {
        if (error instanceof HttpError) throw error;
      }
    }
    const oldSession = exec.session;
    if (oldSession) {
      this.store.releaseControl(oldSession.id);
      this.store.updateAgentSession(oldSession.id, { processState: "finished" });
    }
    this.store.updateExecution(exec.id, {
      status: "pending",
      machineId: null,
      terminalAddress: null,
      workspace: null,
      finishedAt: null,
      exitCode: null,
      error: null,
      result: null,
      resultValid: null,
      startedAt: null,
      schedulerReason: `manual retry by ${actor.user.username}`,
    });
    this.lastInvalidHash.delete(exec.id);
    this.store.updateTask(task!.id, { status: "running", finishedAt: null, error: null });
    this.event(exec, "retry_requested", { by: actor.user.username, attempt: exec.attempt, maxAttempts: exec.maxAttempts });
    this.store.appendTaskEvent(task!.id, "execution.retry_requested", {
      executionId: exec.id,
      by: actor.user.username,
    });
    this.auth.audit(actor, "execution.retry", "execution", exec.id, { taskId: task!.id });
    this.publishExecution(task!.id, exec.id, "pending");
    this.bus.publish({ type: "task.updated", ts: Date.now(), taskId: task!.id, payload: { task: this.store.getTask(task!.id) } });
    return this.store.getExecution(exec.id)!;
  }

  async cancel(actor: RequestActor, executionId: string): Promise<ExecutionView> {
    const exec = this.store.getExecution(executionId);
    if (!exec) throw new HttpError(404, "Execution 不存在");
    const task = this.store.getTask(exec.taskId);
    assertCanAccessTask(actor.user, task);
    if (TERMINAL_EXECUTION_STATUSES.includes(exec.status)) return exec;
    await this.cancelInternal(exec, actor, "cancelled by user");
    this.auth.audit(actor, "execution.cancel", "execution", exec.id, { taskId: exec.taskId });
    return this.store.getExecution(executionId)!;
  }

  async cancelInternal(exec: ExecutionView, actor: RequestActor | null, reason: string): Promise<void> {
    const fresh = this.store.getExecution(exec.id) ?? exec;
    if (TERMINAL_EXECUTION_STATUSES.includes(fresh.status)) return;
    const address = fresh.terminalAddress;
    const session = fresh.session;
    this.store.updateExecution(fresh.id, {
      status: "cancelled",
      finishedAt: Date.now(),
      error: reason,
      resultValid: fresh.resultValid ?? false,
    });
    if (session) {
      this.store.releaseControl(session.id);
      this.store.updateAgentSession(session.id, { processState: "finished" });
      this.publishSession(fresh.taskId, fresh.id, session.id);
    }
    this.event(fresh, "cancelled", { reason, by: actor?.user.username ?? "system" });
    this.publishExecution(fresh.taskId, fresh.id, "cancelled");
    if (address) await this.closeTerminal(address).catch(() => undefined);
    await this.cleanupTerminalsByExecution(fresh.id).catch(() => undefined);
    this.notifySettled(fresh.taskId);
  }

  async cancelForTask(taskId: string, actor: RequestActor | null, reason: string): Promise<void> {
    const pending = this.store.listPendingExecutions().filter((exec) => exec.taskId === taskId);
    const active = this.store.listActiveExecutions().filter((exec) => exec.taskId === taskId);
    const seen = new Set<string>();
    for (const exec of [...pending, ...active]) {
      if (seen.has(exec.id)) continue;
      seen.add(exec.id);
      await this.cancelInternal(exec, actor, reason).catch((error) =>
        log.warn(`取消 Execution ${exec.id} 失败：${shortError(error)}`),
      );
    }
  }

  async sendMessage(actor: RequestActor, executionId: string, text: string): Promise<Record<string, unknown>> {
    const exec = this.store.getExecution(executionId);
    if (!exec) throw new HttpError(404, "Execution 不存在");
    const task = this.store.getTask(exec.taskId);
    assertCanAccessTask(actor.user, task);
    const content = text.trim();
    if (!content) throw new HttpError(400, "消息内容不能为空");
    if (content.length > 8000) throw new HttpError(400, "消息内容过长（最多 8000 字符）");
    if (!exec.terminalAddress || !RUNNING_EXECUTION_STATUSES.includes(exec.status)) {
      throw new HttpError(409, "执行当前没有可交互的运行中终端");
    }
    if (!this.hc.connected) throw new HttpError(502, "HC 未连接");
    const result = await this.hc.sendText(exec.terminalAddress, content, { timeoutSeconds: 30 });
    this.event(exec, "human_message", {
      userId: actor.user.id,
      username: actor.user.username,
      length: content.length,
    });
    this.auth.audit(actor, "execution.message", "execution", exec.id, {
      taskId: exec.taskId,
      length: content.length,
    });
    return result;
  }

  async readOutput(actor: RequestActor, executionId: string): Promise<{ text: string; live: boolean; source: string }> {
    const exec = this.store.getExecution(executionId);
    if (!exec) throw new HttpError(404, "Execution 不存在");
    const task = this.store.getTask(exec.taskId);
    assertCanAccessTask(actor.user, task);
    if (exec.terminalAddress && this.hc.connected) {
      try {
        const result = await this.hc.readTerminal(exec.terminalAddress, 1000);
        return { text: result.text ?? "", live: true, source: "hc.terminal.read" };
      } catch {
        // fall through to snapshot
      }
    }
    const snapshotKey = typeof exec.requirements.snapshotKey === "string" ? exec.requirements.snapshotKey : null;
    if (snapshotKey && this.storage.exists(snapshotKey)) {
      return { text: this.storage.getText(snapshotKey), live: false, source: snapshotKey };
    }
    throw new HttpError(409, "终端输出不可用（终端可能已结束且没有快照）");
  }
}
