// End-to-end smoke test against a real local herdr-core (HC) core and real
// opencode / shell agent runs. Uses an isolated database, object store, backup
// directory and port so it never touches development data.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const smokeDir = path.join(root, ".smoke");
const port = Number(process.env.SMOKE_PORT ?? 8791);
const base = `http://127.0.0.1:${port}`;
const opencodeEnabled = process.env.SMOKE_OPENCODE !== "0";
const isWin = process.platform === "win32";
const hcPath = process.env.PLATFORM_HC_PATH || "hc";

function log(message) {
  console.log(`[smoke] ${message}`);
}

function fail(message) {
  throw new Error(message);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(label, timeoutMs, fn, intervalMs = 1500) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label} after ${timeoutMs}ms${lastError ? `: ${lastError.message}` : ""}`);
}

let cookie = "";
async function api(method, pathname, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  if (cookie) headers.Cookie = cookie;
  let body = options.body;
  if (options.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.json);
  }
  const response = await fetch(`${base}${pathname}`, { method, headers, body });
  const setCookie = response.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!response.ok) {
    const error = new Error(`${method} ${pathname} -> HTTP ${response.status}: ${data?.error ?? text}`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

// ------------------------------------------------------------------ prepare isolated env
rmSync(smokeDir, { recursive: true, force: true });
mkdirSync(path.join(smokeDir, "data"), { recursive: true });
mkdirSync(path.join(smokeDir, "objects"), { recursive: true });
mkdirSync(path.join(smokeDir, "backups"), { recursive: true });
mkdirSync(path.join(smokeDir, "workspaces"), { recursive: true });

const configFile = path.join(smokeDir, "platform.config.json");
writeFileSync(
  configFile,
  JSON.stringify(
    {
      host: "127.0.0.1",
      port,
      hcPath,
      dataDir: ".smoke/data",
      dbPath: ".smoke/data/platform.db",
      storageDir: ".smoke/objects",
      backupDir: ".smoke/backups",
      workspaceRoot: ".smoke/workspaces",
      summaryMode: "deterministic",
      allowRegistration: true,
      seedAdmin: { username: "admin", password: "admin123", displayName: "平台管理员" },
      repositoryOptions: [
        { url: "https://example.com/demo-a.git", branches: ["main", "release"] },
      ],
      defaultUsers: [
        { username: "seeduser", password: "seedPass123", displayName: "默认用户", role: "member" },
      ],
      schedulerIntervalMs: 1000,
      machineRefreshIntervalMs: 5000,
      alertCheckIntervalMs: 5000,
      maxTaskExecutionCount: 4,
      defaultExecutionTimeoutSec: Number(process.env.SMOKE_EXEC_TIMEOUT ?? 240),
      maxAttempts: 2,
    },
    null,
    2,
  ),
  "utf8",
);

const serverLog = path.join(smokeDir, "server.log");
const logFd = openSync(serverLog, "a");
const child = spawn(process.execPath, ["packages/server/src/index.ts"], {
  cwd: root,
  env: {
    ...process.env,
    PLATFORM_CONFIG: configFile,
    PLATFORM_SUMMARY_MODE: "deterministic",
    PLATFORM_PORT: String(port),
  },
  stdio: ["ignore", logFd, logFd],
  windowsHide: true,
});

let childExited = false;
child.on("exit", (code, signal) => {
  childExited = true;
  if (!shuttingDown) log(`server exited unexpectedly (code=${code} signal=${signal})`);
});

let shuttingDown = false;
function stopServer() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (!childExited) {
    try {
      if (isWin) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      else child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
}

function tailServerLog(lines = 30) {
  try {
    const text = readFileSync(serverLog, "utf8");
    return text.split(/\r?\n/).slice(-lines).join("\n");
  } catch {
    return "(no server log)";
  }
}

const smokeLogContent = [
  "2026-12-17T10:00:01Z INFO  server starting on :8080",
  "2026-12-17T10:00:02Z ERROR upstream order-service connection refused (dial tcp 10.0.0.5:9000)",
  "2026-12-17T10:00:02Z ERROR GET /api/orders 502 bad gateway trace=abc123",
  "2026-12-17T10:00:03Z WARN  retry 1/3 failed: connection refused",
].join("\n");

async function expectStatus(label, expected, fn) {
  try {
    await fn();
  } catch (error) {
    if (error.status === expected) return;
    throw new Error(`${label}: expected HTTP ${expected}, got ${error.status ?? "error"}: ${error.message}`);
  }
  fail(`${label}: expected HTTP ${expected}, but request succeeded`);
}

function hcCli(args, timeout = 120_000) {
  const result = spawnSync(hcPath, args, { encoding: "utf8", timeout, windowsHide: true });
  if (result.error) fail(`hc ${args.join(" ")} failed: ${result.error.message}`);
  return result;
}

function listHcTerminals() {
  const result = hcCli(["ls", "--all", "--json"]);
  if (result.status !== 0) fail(`hc ls --all --json failed: ${result.stderr || result.stdout}`);
  const parsed = JSON.parse(result.stdout);
  return parsed.terminals ?? [];
}

/**
 * Checks whether a remote/local workspace path still exists on the machine
 * recorded in the cleanup result. Uses HC exec for remote machines and the
 * local filesystem for the host machine (hcName === null).
 */
function workspacePathExists(workspace, machines) {
  if (!workspace.path) return false;
  const machine = machines.find((m) => m.id === workspace.machineId);
  if (!workspace.hcName) {
    return existsSync(workspace.path);
  }
  const os = String(machine?.capabilities?.os ?? "").toLowerCase();
  if (os.startsWith("win")) {
    const script = `if (Test-Path -LiteralPath '${workspace.path.replace(/'/g, "''")}') { Write-Output 'present' } else { Write-Output 'absent' }`;
    const result = hcCli([
      "exec",
      "--on",
      workspace.hcName,
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ]);
    if (result.status !== 0) fail(`failed to check ${workspace.path} on ${workspace.hcName}: ${result.stderr || result.stdout}`);
    return result.stdout.includes("present");
  }
  const result = hcCli([
    "exec",
    "--on",
    workspace.hcName,
    "sh",
    "-c",
    'if [ -e "$1" ]; then printf present; else printf absent; fi',
    "sh",
    workspace.path,
  ]);
  if (result.status !== 0) fail(`failed to check ${workspace.path} on ${workspace.hcName}: ${result.stderr || result.stdout}`);
  return result.stdout.includes("present");
}

function assertReportShape(report, label) {
  if (!report) fail(`${label}: report missing`);
  if (report.generatedBy !== "deterministic") fail(`${label}: unexpected report generator: ${report.generatedBy}`);
  if (!Array.isArray(report.facts) || !Array.isArray(report.inferences) || !Array.isArray(report.unknowns)) {
    fail(`${label}: report does not separate facts / inferences / unknowns`);
  }
  if (!report.evidence?.length) fail(`${label}: report has no evidence`);
}

async function waitForTaskStatus(taskId, label, timeoutMs) {
  const startedAt = Date.now();
  let detail = null;
  let lastLogAt = 0;
  while (Date.now() - startedAt < timeoutMs) {
    detail = await api("GET", `/api/tasks/${taskId}`);
    if (Date.now() - lastLogAt > 15_000) {
      lastLogAt = Date.now();
      log(
        `  [${label} ${Math.round((Date.now() - startedAt) / 1000)}s] task=${detail.task.status} round=${detail.task.currentRound ?? 1} executions=` +
          detail.executions
            .map((e) => `r${e.round ?? 1}:${e.executionType}:${e.status}${e.error ? `(${e.error.slice(0, 80)})` : ""}`)
            .join(", "),
      );
    }
    if (["awaiting_confirmation", "completed", "failed", "cancelled"].includes(detail.task.status)) break;
    await sleep(1500);
  }
  return detail;
}

async function uploadLog(filename = "smoke.log", content = smokeLogContent) {
  const uploaded = await api(
    "POST",
    `/api/attachments?filename=${encodeURIComponent(filename)}&content_type=${encodeURIComponent("text/plain")}`,
    {
      headers: { "Content-Type": "application/octet-stream" },
      body: content,
    },
  );
  if (!uploaded.attachment?.id || uploaded.attachment.scanStatus !== "clean") {
    fail(`attachment upload failed or not clean: ${JSON.stringify(uploaded)}`);
  }
  return uploaded.attachment;
}

async function uploadLargeLog() {
  const size = Number(process.env.SMOKE_LARGE_BYTES ?? 9 * 1024 * 1024);
  const head = Buffer.from("2026-12-18T10:00:00Z INFO large smoke attachment start\n", "utf8");
  const body = Buffer.alloc(Math.max(0, size - head.length), 0x61);
  const uploaded = await api(
    "POST",
    `/api/attachments?filename=${encodeURIComponent("large-smoke.log")}&content_type=${encodeURIComponent("text/plain")}`,
    {
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.concat([head, body]),
    },
  );
  if (!uploaded.attachment?.id || uploaded.attachment.scanStatus !== "clean") {
    fail(`large attachment upload failed or not clean: ${JSON.stringify(uploaded)}`);
  }
  if (uploaded.attachment.size !== size) fail(`large attachment size mismatch: ${uploaded.attachment.size}`);
  log(`large attachment uploaded: ${uploaded.attachment.id} size=${uploaded.attachment.size}`);
  return uploaded.attachment;
}

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeSmokeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const compressed = deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0014, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += 30 + name.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

async function uploadZip(filename = "logs.zip") {
  const zip = makeSmokeZip([
    { name: "logs/nested/zip-app.log", data: Buffer.from(`${smokeLogContent}\n`, "utf8") },
  ]);
  const uploaded = await api(
    "POST",
    `/api/attachments?filename=${encodeURIComponent(filename)}&content_type=${encodeURIComponent("application/zip")}`,
    {
      headers: { "Content-Type": "application/octet-stream" },
      body: zip,
    },
  );
  if (!uploaded.attachment?.id || uploaded.attachment.scanStatus !== "clean") {
    fail(`zip attachment upload failed or not clean: ${JSON.stringify(uploaded)}`);
  }
  if (!String(uploaded.attachment.scanDetail ?? "").includes("zip archive validated")) {
    fail(`zip attachment was not validated: ${JSON.stringify(uploaded.attachment.scanDetail)}`);
  }
  log(`zip attachment uploaded: ${uploaded.attachment.id} size=${uploaded.attachment.size}`);
  return uploaded.attachment;
}

function toWslPath(winPath) {
  const abs = path.resolve(winPath);
  return `/mnt/${abs[0].toLowerCase()}/${abs.slice(3).replace(/\\/g, "/")}`;
}

/**
 * Creates two throw-away git repositories inside WSL so the real shell Agent
 * machine can clone them via file:// URLs and pin a commit for each.
 */
function setupMultiRepoFixtures() {
  const fixtureDir = path.join(smokeDir, "fixtures");
  mkdirSync(fixtureDir, { recursive: true });
  const script = path.join(fixtureDir, "setup-repos.sh");
  const base = `/tmp/ip-smoke-repos-${Date.now()}`;
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      "set -eu",
      'base="$1"',
      'mkdir -p "$base"',
      'out=""',
      "for name in repo-a repo-b; do",
      '  dir="$base/$name"',
      '  rm -rf "$dir"',
      '  mkdir -p "$dir"',
      '  cd "$dir"',
      "  git init -q -b main",
      "  git config user.name smoke",
      "  git config user.email smoke@example.com",
      '  printf "%s\\n" "$name" > README.md',
      "  git add README.md",
      '  git commit -q -m "init $name"',
      "  commit=$(git rev-parse HEAD)",
      '  entry="{\\"url\\":\\"file://$dir\\",\\"branch\\":\\"main\\",\\"commit\\":\\"$commit\\"}"',
      '  if [ -z "$out" ]; then out="$entry"; else out="$out,$entry"; fi',
      "done",
      'printf "[%s]\\n" "$out"',
      "",
    ].join("\n"),
    "utf8",
  );
  const result = spawnSync("wsl", ["bash", toWslPath(script), base], { encoding: "utf8" });
  if (result.status !== 0) {
    fail(`failed to create WSL git fixtures: ${result.stderr || result.stdout}`);
  }
  const lines = (result.stdout ?? "").trim().split(/\r?\n/).filter(Boolean);
  const repos = JSON.parse(lines[lines.length - 1] ?? "[]");
  if (!Array.isArray(repos) || repos.length !== 2) fail(`unexpected WSL fixture repos: ${result.stdout}`);
  return { base, repos };
}

async function runTaskFlow(label, agentType, attachments, extra = {}) {
  log(`--- ${label} (agent_type=${agentType}) ---`);
  if (attachments.length === 0) attachments = [await uploadLog()];
  const idempotencyKey = `smoke-${label}-${Date.now()}`;
  const payload = {
    title: `${label}：服务启动后接口 502`,
    description:
      "服务启动后访问 /api/orders 返回 502，日志中出现 connection refused。请分析日志并给出可追溯证据。",
    occurredAt: new Date(Date.now() - 3600_000).toISOString(),
    attachmentIds: attachments.map((a) => a.id),
    idempotencyKey,
    ...extra,
  };
  const created = await api("POST", "/api/tasks", { json: payload });
  if (!created.task?.id) fail("create task did not return task id");
  if (!created.task.occurredAt) fail("create task did not persist occurredAt");
  if (extra.romVersion && created.task.romVersion !== extra.romVersion) fail("create task did not persist romVersion");
  if (
    extra.executionTimeoutSeconds &&
    created.task.executionTimeoutSeconds !== extra.executionTimeoutSeconds
  ) {
    fail("create task did not persist executionTimeoutSeconds");
  }
  const again = await api("POST", "/api/tasks", { json: payload });
  if (again.task.id !== created.task.id || again.created !== false) fail("task create is not idempotent");
  log(`task created: ${created.task.id} (idempotent replay ok)`);

  const started = await api("POST", `/api/tasks/${created.task.id}/start`, { json: { agent_type: agentType } });
  if (!started.executions?.length) fail("start did not plan executions");
  const expectedExecutionTimeout =
    created.task.executionTimeoutSeconds ?? Number(process.env.SMOKE_EXEC_TIMEOUT ?? 240);
  if (started.executions.some((exec) => exec.timeoutSeconds !== expectedExecutionTimeout)) {
    fail(
      `unexpected execution timeout: ${started.executions.map((exec) => exec.timeoutSeconds).join(",")} (expected ${expectedExecutionTimeout})`,
    );
  }
  log(`planned executions: ${started.executions.map((e) => `${e.executionType}:${e.agentType}`).join(", ")}`);
  const againStart = await api("POST", `/api/tasks/${created.task.id}/start`, { json: { agent_type: agentType } });
  if (againStart.executions.length !== started.executions.length) fail("start is not idempotent");

  const timeoutMs = Number(process.env.SMOKE_TASK_TIMEOUT ?? 300_000);
  const startedAt = Date.now();
  const detail = await waitForTaskStatus(created.task.id, label, timeoutMs);
  writeFileSync(path.join(smokeDir, `task-${label}.json`), JSON.stringify(detail, null, 2), "utf8");
  if (detail.task.status !== "awaiting_confirmation") {
    const errors = detail.executions.map((e) => `${e.executionType}: ${e.status} ${e.error ?? ""}`).join(" | ");
    fail(`${label} task ended with status ${detail.task.status}: ${detail.task.error ?? ""} (${errors})`);
  }
  if (detail.task.currentRound !== 1) fail(`${label} expected round 1, got ${detail.task.currentRound}`);
  if (detail.task.finishedAt !== null) fail(`${label} awaiting_confirmation task should not have finishedAt`);
  if (detail.task.cleanup?.status !== "not_started") fail(`${label} cleanup should not start before completion`);
  assertReportShape(detail.report, label);
  if (detail.report.round !== 1) fail(`${label} expected round 1 report, got ${detail.report.round}`);
  const history = detail.reportHistory ?? [];
  if (history.length !== 1 || history[0].id !== detail.report.id || history[0].round !== 1) {
    fail(`${label} reportHistory mismatch: ${JSON.stringify(history.map((r) => [r.round, r.id]))}`);
  }
  const telemetry = detail.telemetry;
  if (!telemetry) fail(`${label} telemetry missing`);
  if (telemetry.currentRound !== 1 || telemetry.totalRounds !== 1 || telemetry.reportCount !== 1) {
    fail(`${label} unexpected telemetry rounds: ${JSON.stringify({ currentRound: telemetry.currentRound, totalRounds: telemetry.totalRounds, reportCount: telemetry.reportCount })}`);
  }
  if (telemetry.cleanupStatus !== "not_started" || telemetry.cleanupAttempts !== 0) {
    fail(`${label} unexpected telemetry cleanup: ${telemetry.cleanupStatus}/${telemetry.cleanupAttempts}`);
  }
  if (telemetry.timeToFirstReportSeconds === null) fail(`${label} telemetry missing timeToFirstReportSeconds`);
  if (telemetry.roundStats.length !== 1 || telemetry.roundStats[0].status !== "awaiting_confirmation") {
    fail(`${label} unexpected roundStats: ${JSON.stringify(telemetry.roundStats.map((r) => [r.round, r.status]))}`);
  }
  if (!(telemetry.eventCounts["task.awaiting_confirmation"] >= 1)) fail(`${label} telemetry missing task.awaiting_confirmation count`);
  if (!telemetry.marks.some((m) => m.type === "task.awaiting_confirmation" && m.round === 1)) {
    fail(`${label} telemetry marks missing task.awaiting_confirmation for round 1`);
  }
  const nonSummary = detail.executions.filter((e) => e.executionType !== "summary");
  if (nonSummary.length === 0 || nonSummary.some((e) => e.status !== "completed" || !e.resultValid)) {
    fail("not all analysis executions completed with valid results");
  }
  log(
    `task reached awaiting_confirmation in ${Math.round((Date.now() - startedAt) / 1000)}s: report=${detail.report.id} ` +
      `generatedBy=${detail.report.generatedBy} findings=${detail.report.findings.length} evidence=${detail.report.evidence.length} ` +
      `telemetry(reportCount=${telemetry.reportCount}, marks=${telemetry.marks.length})`,
  );

  // Verify the terminal cleanup event and the archived execution output.
  for (const exec of nonSummary) {
    const execDetail = await api("GET", `/api/executions/${exec.id}`);
    const types = execDetail.events.map((e) => e.eventType);
    if (!types.includes("terminal_cleaned") && !types.includes("cleaned")) {
      // event naming is informative only; live terminal check below is authoritative
      log(`  note: execution ${exec.id.slice(0, 8)} events: ${types.join(",")}`);
    }
  }
  const health = await api("GET", "/api/health");
  if (!health.ok) fail("health check failed after task reached awaiting_confirmation");
  return detail;
}

/**
 * Verifies the completion + resource cleanup contract shared by every flow.
 */
async function verifyCompletion(taskId, completed, machines, { expectRerun = false, label = "" } = {}) {
  const tag = label ? `${label}: ` : "";
  const task = completed.task;
  if (task.status !== "completed") fail(`${tag}expected completed, got ${task.status}`);
  if (typeof task.confirmedAt !== "number" || task.confirmedAt <= 0) fail(`${tag}confirmedAt missing`);
  if (!task.confirmedBy) fail(`${tag}confirmedBy missing`);
  if (typeof task.finishedAt !== "number") fail(`${tag}finishedAt missing`);
  const cleanup = task.cleanup;
  if (cleanup.status !== "completed") fail(`${tag}cleanup failed: ${JSON.stringify(cleanup.errors)}`);
  if (cleanup.attempts !== 1) fail(`${tag}unexpected cleanup attempts: ${cleanup.attempts}`);
  if (typeof cleanup.cleanedAt !== "number") fail(`${tag}cleanedAt missing`);
  if (cleanup.errors.length !== 0) fail(`${tag}cleanup errors present: ${cleanup.errors.join("; ")}`);
  if (cleanup.terminalsRemoved !== cleanup.terminalsFound) {
    fail(`${tag}terminalsRemoved (${cleanup.terminalsRemoved}) != terminalsFound (${cleanup.terminalsFound})`);
  }
  if (typeof cleanup.sessionsClosed !== "number" || typeof cleanup.releasedLeases !== "number") {
    fail(`${tag}cleanup session/lease counters missing`);
  }
  if (cleanup.workspaces.length === 0) fail(`${tag}cleanup recorded no workspaces`);
  for (const ws of cleanup.workspaces) {
    if (ws.status !== "removed" && ws.status !== "skipped") {
      fail(`${tag}workspace cleanup not successful: ${JSON.stringify(ws)}`);
    }
    if (!ws.path) fail(`${tag}workspace path missing in cleanup result`);
    if (!ws.path.endsWith(taskId)) fail(`${tag}unexpected workspace cleanup path: ${ws.path}`);
    if (workspacePathExists(ws, machines)) fail(`${tag}workspace still exists after cleanup: ${ws.path}`);
  }
  if (!cleanup.workspaces.some((ws) => ws.status === "removed")) {
    fail(`${tag}expected at least one removed workspace, got ${JSON.stringify(cleanup.workspaces.map((w) => w.status))}`);
  }

  // Every platform terminal created for this task must be gone from HC.
  const platformAddresses = new Set();
  for (const exec of completed.executions) {
    if (exec.terminalAddress) platformAddresses.add(exec.terminalAddress);
    const execDetail = await api("GET", `/api/executions/${exec.id}`);
    for (const ev of execDetail.events) {
      if (ev.payload && typeof ev.payload.terminalAddress === "string") platformAddresses.add(ev.payload.terminalAddress);
    }
  }
  if (platformAddresses.size === 0) fail(`${tag}no platform terminal addresses recorded`);
  const hcTerminals = listHcTerminals();
  const liveAddresses = new Set(hcTerminals.map((t) => t.address));
  for (const address of platformAddresses) {
    if (liveAddresses.has(address)) fail(`${tag}platform terminal still exists in HC: ${address}`);
  }
  const labeled = hcCli([
    "ls",
    "--all",
    "--json",
    "--label",
    "issue_platform=1",
    "--label",
    `task_id=${taskId}`,
  ]);
  if (labeled.status !== 0) fail(`${tag}hc ls by task label failed: ${labeled.stderr || labeled.stdout}`);
  const leftover = JSON.parse(labeled.stdout).terminals ?? [];
  if (leftover.length > 0) fail(`${tag}task still has HC terminals: ${leftover.map((t) => t.address).join(", ")}`);

  // Telemetry contract.
  const telemetry = completed.telemetry;
  if (!telemetry) fail(`${tag}telemetry missing from completed task detail`);
  if (telemetry.cleanupStatus !== "completed") fail(`${tag}telemetry cleanupStatus=${telemetry.cleanupStatus}`);
  if (telemetry.cleanupAttempts !== 1) fail(`${tag}telemetry cleanupAttempts=${telemetry.cleanupAttempts}`);
  if (telemetry.confirmedAt !== task.confirmedAt) fail(`${tag}telemetry confirmedAt mismatch`);
  if (telemetry.totalSeconds === null) fail(`${tag}telemetry totalSeconds missing`);
  if (telemetry.timeToConfirmSeconds === null) fail(`${tag}telemetry timeToConfirmSeconds missing`);
  if (telemetry.timeToFirstReportSeconds === null) fail(`${tag}telemetry timeToFirstReportSeconds missing`);
  if (telemetry.reportCount !== (completed.reportHistory?.length ?? 0)) fail(`${tag}telemetry reportCount mismatch`);
  for (const eventType of ["task.confirmed", "task.resources_cleaned", "task.telemetry"]) {
    if (!(telemetry.eventCounts[eventType] >= 1)) fail(`${tag}telemetry missing event count for ${eventType}`);
  }
  for (const markType of ["task.confirmed", "task.resources_cleaned"]) {
    if (!telemetry.marks.some((mark) => mark.type === markType)) fail(`${tag}telemetry marks missing ${markType}`);
  }
  if (telemetry.marks.some((mark) => mark.type === "task.telemetry")) {
    fail(`${tag}telemetry marks should exclude self-referential task.telemetry events`);
  }
  const currentRoundStat = telemetry.roundStats.find((stat) => stat.round === telemetry.currentRound);
  if (!currentRoundStat || currentRoundStat.status !== "completed" || currentRoundStat.completedAt === null) {
    fail(`${tag}unexpected current round stat: ${JSON.stringify(currentRoundStat)}`);
  }
  if (task.telemetry?.cleanupStatus !== "completed") fail(`${tag}persisted task.telemetry missing cleanupStatus`);
  const telemetryApi = await api("GET", `/api/tasks/${taskId}/telemetry`);
  if (
    telemetryApi.telemetry.currentRound !== telemetry.currentRound ||
    telemetryApi.telemetry.cleanupStatus !== "completed"
  ) {
    fail(`${tag}GET /telemetry mismatch`);
  }

  // Audit trail.
  const audit = await api("GET", "/api/audit?limit=1000");
  const taskAudit = audit.logs.filter((log) => log.resourceId === taskId);
  const actions = new Set(taskAudit.map((log) => log.action));
  const expectedActions = ["task.complete", "task.cleanup", ...(expectRerun ? ["task.rerun"] : [])];
  for (const action of expectedActions) {
    if (!actions.has(action)) fail(`${tag}missing audit action ${action} for task ${taskId}`);
  }
  const cleanupAudit = taskAudit.find((log) => log.action === "task.cleanup");
  if (cleanupAudit?.detail?.status !== "completed") {
    fail(`${tag}task.cleanup audit detail status=${cleanupAudit?.detail?.status}`);
  }

  // No open cleanup alert for this task.
  const alerts = await api("GET", "/api/alerts?status=open");
  if (
    alerts.alerts.some(
      (alert) =>
        alert.source === "task_cleanup" &&
        (alert.message.includes(taskId) || alert.payload?.taskId === taskId),
    )
  ) {
    fail(`${tag}open task_cleanup alert remains for ${taskId}`);
  }

  // New multi-round metrics.
  const metrics = (await api("GET", "/api/metrics")).metrics;
  if (!(metrics.confirmedTasks >= 1)) fail(`${tag}metrics.confirmedTasks=${metrics.confirmedTasks}`);
  if (typeof metrics.awaitingConfirmation !== "number") fail(`${tag}metrics.awaitingConfirmation missing`);
  if (typeof metrics.cleanupFailures !== "number") fail(`${tag}metrics.cleanupFailures missing`);
  if (typeof metrics.cleanupFailedTasks !== "number") fail(`${tag}metrics.cleanupFailedTasks missing`);
  if (typeof metrics.totalSupplements !== "number") fail(`${tag}metrics.totalSupplements missing`);
  if (typeof metrics.totalReruns !== "number") fail(`${tag}metrics.totalReruns missing`);
  if (metrics.cleanupFailures !== 0 || metrics.cleanupFailedTasks !== 0) {
    fail(`${tag}unexpected cleanup failures in metrics: failures=${metrics.cleanupFailures} tasks=${metrics.cleanupFailedTasks}`);
  }
  if (expectRerun && (metrics.totalSupplements < 1 || metrics.totalReruns < 1)) {
    fail(`${tag}metrics did not count supplements/reruns: ${metrics.totalSupplements}/${metrics.totalReruns}`);
  }
  log(
    `${tag}completion + cleanup verified: cleanup attempts=${cleanup.attempts} sessionsClosed=${cleanup.sessionsClosed} ` +
      `workspaces=${cleanup.workspaces.map((w) => w.status).join(",")} terminalsGone=${platformAddresses.size} ` +
      `reportCount=${telemetry.reportCount} totalSeconds=${telemetry.totalSeconds}`,
  );
}

async function completeAndVerifyCleanup(detail, machines, label) {
  const taskId = detail.task.id;
  const completed = await api("POST", `/api/tasks/${taskId}/complete`, { json: {} });
  await verifyCompletion(taskId, completed, machines, { label });
  return completed;
}

async function runRerunAndCompleteFlow(initialDetail, machines, agentType) {
  const taskId = initialDetail.task.id;
  const tag = `${agentType}-rerun`;
  log(`--- ${agentType} multi-round rerun + confirm + cleanup (${taskId}) ---`);
  const round1Report = initialDetail.report;
  if (!round1Report) fail(`${tag}: initial detail missing round 1 report`);
  const round1ReportId = round1Report.id;
  const round1Summary = round1Report.summary;
  const round1Executions = initialDetail.executions.filter((e) => e.round === 1);
  if (round1Executions.length === 0) fail(`${tag}: round 1 executions missing`);
  const originalAttachmentIds = (initialDetail.task.attachments ?? []).map((a) => a.id);
  if (originalAttachmentIds.length === 0) fail(`${tag}: initial task attachments missing`);

  // Cleanup is not allowed before the task is marked completed.
  await expectStatus(`${tag}: cleanup on awaiting_confirmation`, 409, () =>
    api("POST", `/api/tasks/${taskId}/cleanup`, { json: {} }),
  );

  const supplementAttachment = await uploadLog(
    "smoke-supplement.log",
    [
      "2026-12-17T10:05:00Z INFO  retry 2/3 failed: connection refused",
      "2026-12-17T10:05:01Z ERROR circuit breaker opened for order-service",
    ].join("\n"),
  );
  log(`supplement attachment uploaded: ${supplementAttachment.id}`);
  const supplementText = "补充线索：请重点核查 3 点之后的重试日志，并说明新上传附件中的 circuit breaker 记录。";
  const rerun = await api("POST", `/api/tasks/${taskId}/rerun`, {
    json: { supplement: supplementText, attachment_ids: [supplementAttachment.id] },
  });

  if (rerun.task.status !== "running") fail(`${tag}: rerun status=${rerun.task.status}`);
  if (rerun.task.currentRound !== 2) fail(`${tag}: currentRound=${rerun.task.currentRound}`);
  if (rerun.task.supplementCount !== 1 || rerun.task.rerunCount !== 1) {
    fail(`${tag}: supplementCount/rerunCount=${rerun.task.supplementCount}/${rerun.task.rerunCount}`);
  }
  if (rerun.task.cleanup.status !== "not_started") fail(`${tag}: rerun cleanup should reset to not_started`);
  if (rerun.task.confirmedAt !== null) fail(`${tag}: rerun should clear confirmedAt`);
  if (rerun.task.finishedAt !== null) fail(`${tag}: rerun should clear finishedAt`);
  if (rerun.task.firstReportAt !== initialDetail.task.firstReportAt) fail(`${tag}: rerun changed firstReportAt`);

  const supplementItem = (rerun.task.items ?? []).find((item) => item.category === "supplement");
  if (!supplementItem) fail(`${tag}: supplement item missing`);
  if (supplementItem.content?.description !== supplementText) fail(`${tag}: supplement item description mismatch`);
  if (supplementItem.content?.round !== 2) fail(`${tag}: supplement item round=${supplementItem.content?.round}`);
  const linkedIds = Array.isArray(supplementItem.content?.attachmentIds)
    ? supplementItem.content.attachmentIds
    : [];
  if (!linkedIds.includes(supplementAttachment.id)) fail(`${tag}: supplement item missing attachment link`);
  const attachmentIdsAfter = (rerun.task.attachments ?? []).map((a) => a.id);
  for (const id of [...originalAttachmentIds, supplementAttachment.id]) {
    if (!attachmentIdsAfter.includes(id)) fail(`${tag}: attachment ${id} not linked to task after rerun`);
  }
  if ((rerun.task.attachments ?? []).find((a) => a.id === supplementAttachment.id)?.taskId !== taskId) {
    fail(`${tag}: supplement attachment taskId not set`);
  }

  const rerunRound1 = rerun.executions.filter((e) => e.round === 1);
  const rerunRound2 = rerun.executions.filter((e) => e.round === 2);
  if (rerunRound1.length !== round1Executions.length) {
    fail(`${tag}: round 1 execution history changed (${rerunRound1.length} != ${round1Executions.length})`);
  }
  if (rerunRound2.length === 0) fail(`${tag}: round 2 executions not planned`);
  if (rerunRound2.some((e) => e.round !== 2)) fail(`${tag}: round 2 execution has wrong round`);

  const taskEventTypes = rerun.events.filter((e) => e.source === "task").map((e) => e.eventType);
  const iAdded = taskEventTypes.indexOf("task.supplement_added");
  const iRequested = taskEventTypes.indexOf("task.rerun_requested");
  const iStarted = taskEventTypes.indexOf("task.rerun_started");
  if (!(iAdded >= 0 && iAdded < iRequested && iRequested < iStarted)) {
    fail(`${tag}: rerun event order mismatch: ${taskEventTypes.join(",")}`);
  }

  // Current report pointer stays on round 1 until round 2 produces its report.
  if (rerun.report?.id !== round1ReportId) fail(`${tag}: current report pointer changed too early`);
  if (rerun.reportHistory.length !== 1 || rerun.reportHistory[0].round !== 1) {
    fail(`${tag}: reportHistory after rerun=${JSON.stringify(rerun.reportHistory.map((r) => [r.round, r.id]))}`);
  }
  const reportsAfterRerun = await api("GET", `/api/tasks/${taskId}/reports`);
  if (reportsAfterRerun.reports.length !== 1 || reportsAfterRerun.reportHistory.length !== 1) {
    fail(`${tag}: GET /reports should return 1 historical report during round 2`);
  }
  const r1 = await api("GET", `/api/tasks/${taskId}/report?round=1`);
  if (r1.report.id !== round1ReportId || r1.report.summary !== round1Summary) {
    fail(`${tag}: GET /report?round=1 mismatch`);
  }
  const rLatest = await api("GET", `/api/tasks/${taskId}/report`);
  if (rLatest.report.id !== round1ReportId) fail(`${tag}: GET /report should return round 1 during round 2`);
  await expectStatus(`${tag}: missing round report`, 404, () =>
    api("GET", `/api/tasks/${taskId}/report?round=99`),
  );
  await expectStatus(`${tag}: invalid round query`, 400, () =>
    api("GET", `/api/tasks/${taskId}/report?round=abc`),
  );

  const midTelemetry = (await api("GET", `/api/tasks/${taskId}/telemetry`)).telemetry;
  if (midTelemetry.currentRound !== 2 || midTelemetry.totalRounds !== 2) {
    fail(`${tag}: mid telemetry rounds=${midTelemetry.currentRound}/${midTelemetry.totalRounds}`);
  }
  if (midTelemetry.roundStats.length !== 2) fail(`${tag}: mid telemetry roundStats=${midTelemetry.roundStats.length}`);
  if (
    midTelemetry.roundStats[0].status !== "superseded" ||
    midTelemetry.roundStats[0].rerunTriggered !== true ||
    midTelemetry.roundStats[0].reportId !== round1ReportId
  ) {
    fail(`${tag}: round 1 stat mismatch: ${JSON.stringify(midTelemetry.roundStats[0])}`);
  }
  if (midTelemetry.roundStats[1].status !== "running" || midTelemetry.roundStats[1].rerunTriggered !== false) {
    fail(`${tag}: round 2 mid stat mismatch: ${JSON.stringify(midTelemetry.roundStats[1])}`);
  }
  if (
    midTelemetry.eventCounts["task.supplement_added"] !== 1 ||
    midTelemetry.eventCounts["task.rerun_requested"] !== 1 ||
    midTelemetry.eventCounts["task.rerun_started"] !== 1
  ) {
    fail(`${tag}: rerun event counts mismatch: ${JSON.stringify(midTelemetry.eventCounts)}`);
  }
  if (!midTelemetry.marks.some((mark) => mark.type === "task.supplement_added" && mark.round === 2)) {
    fail(`${tag}: telemetry marks missing round 2 supplement`);
  }
  log(`${tag}: rerun accepted (round=2, events ordered, supplement item + attachment linked, report history kept)`);

  const round2Detail = await waitForTaskStatus(taskId, tag, Number(process.env.SMOKE_TASK_TIMEOUT ?? 300_000));
  writeFileSync(path.join(smokeDir, `task-${tag}.json`), JSON.stringify(round2Detail, null, 2), "utf8");
  if (round2Detail.task.status !== "awaiting_confirmation") {
    const errors = round2Detail.executions
      .map((e) => `r${e.round ?? 1}:${e.executionType}: ${e.status} ${e.error ?? ""}`)
      .join(" | ");
    fail(`${tag}: round 2 ended with status ${round2Detail.task.status}: ${round2Detail.task.error ?? ""} (${errors})`);
  }
  if (round2Detail.task.currentRound !== 2) fail(`${tag}: round 2 currentRound=${round2Detail.task.currentRound}`);
  if (round2Detail.task.finishedAt !== null) fail(`${tag}: round 2 awaiting_confirmation should not have finishedAt`);
  if (round2Detail.task.cleanup.status !== "not_started") fail(`${tag}: round 2 cleanup should still be not_started`);
  const round2Report = round2Detail.report;
  assertReportShape(round2Report, tag);
  if (round2Report.round !== 2) fail(`${tag}: round 2 report round=${round2Report.round}`);
  if (round2Report.id === round1ReportId) fail(`${tag}: round 2 report reused round 1 id`);
  const history = round2Detail.reportHistory ?? [];
  if (history.length !== 2) fail(`${tag}: reportHistory length=${history.length}`);
  if (history[0].round !== 1 || history[0].id !== round1ReportId || history[0].summary !== round1Summary) {
    fail(`${tag}: round 1 historical report was not preserved`);
  }
  if (history[1].round !== 2 || history[1].id !== round2Report.id) {
    fail(`${tag}: round 2 report missing from history`);
  }
  const r1Again = await api("GET", `/api/tasks/${taskId}/report?round=1`);
  if (r1Again.report.id !== round1ReportId || r1Again.report.summary !== round1Summary) {
    fail(`${tag}: historical report changed after round 2`);
  }
  const r2 = await api("GET", `/api/tasks/${taskId}/report?round=2`);
  if (r2.report.id !== round2Report.id) fail(`${tag}: GET /report?round=2 mismatch`);
  const reportsNow = await api("GET", `/api/tasks/${taskId}/reports`);
  if (reportsNow.reportHistory.length !== 2 || reportsNow.reports.length !== 2) {
    fail(`${tag}: GET /reports after round 2 mismatch`);
  }

  const round2Analyses = round2Detail.executions.filter(
    (e) => e.round === 2 && e.executionType !== "summary",
  );
  if (
    round2Analyses.length === 0 ||
    round2Analyses.some((e) => e.status !== "completed" || !e.resultValid)
  ) {
    fail(`${tag}: not all round 2 analysis executions completed with valid results`);
  }
  for (const exec of round2Analyses) {
    if (!exec.prompt) fail(`${tag}: round 2 execution ${exec.id} missing persisted prompt`);
    if (!exec.prompt.includes("第 2 轮")) fail(`${tag}: round 2 prompt missing round marker`);
    if (!exec.prompt.includes(supplementText)) fail(`${tag}: round 2 prompt missing supplement text`);
    if (!exec.prompt.includes("上一轮报告")) fail(`${tag}: round 2 prompt missing previous report context`);
    if (!exec.prompt.includes("用户补充信息")) fail(`${tag}: round 2 prompt missing supplement section`);
  }
  for (const exec of round2Detail.executions.filter((e) => e.round === 1)) {
    if (exec.prompt && (exec.prompt.includes(supplementText) || exec.prompt.includes("上一轮报告"))) {
      fail(`${tag}: round 1 prompt unexpectedly contains round 2 context`);
    }
  }

  const t2 = round2Detail.telemetry;
  if (!t2) fail(`${tag}: round 2 telemetry missing`);
  if (t2.currentRound !== 2 || t2.totalRounds !== 2) fail(`${tag}: round 2 telemetry rounds=${t2.currentRound}/${t2.totalRounds}`);
  if (t2.reportCount !== 2) fail(`${tag}: round 2 telemetry reportCount=${t2.reportCount}`);
  if (t2.supplementCount !== 1 || t2.rerunCount !== 1) {
    fail(`${tag}: round 2 telemetry supplement/rerun=${t2.supplementCount}/${t2.rerunCount}`);
  }
  if (t2.cleanupStatus !== "not_started" || t2.cleanupAttempts !== 0) {
    fail(`${tag}: round 2 telemetry cleanup=${t2.cleanupStatus}/${t2.cleanupAttempts}`);
  }
  if (t2.timeToFirstReportSeconds === null) fail(`${tag}: telemetry missing timeToFirstReportSeconds`);
  if (t2.timeToConfirmSeconds !== null || t2.totalSeconds !== null) {
    fail(`${tag}: unconfirmed task should not have confirm/total seconds`);
  }
  if (t2.eventCounts["task.awaiting_confirmation"] !== 2) {
    fail(`${tag}: awaiting_confirmation count=${t2.eventCounts["task.awaiting_confirmation"]}`);
  }
  if (
    t2.eventCounts["task.supplement_added"] !== 1 ||
    t2.eventCounts["task.rerun_requested"] !== 1 ||
    t2.eventCounts["task.rerun_started"] !== 1
  ) {
    fail(`${tag}: round 2 rerun event counts mismatch: ${JSON.stringify(t2.eventCounts)}`);
  }
  if (t2.roundStats.length !== 2) fail(`${tag}: round 2 telemetry roundStats=${t2.roundStats.length}`);
  if (
    t2.roundStats[0].status !== "superseded" ||
    t2.roundStats[0].rerunTriggered !== true ||
    t2.roundStats[0].reportId !== round1ReportId
  ) {
    fail(`${tag}: round 1 telemetry stat mismatch: ${JSON.stringify(t2.roundStats[0])}`);
  }
  if (
    t2.roundStats[1].status !== "awaiting_confirmation" ||
    t2.roundStats[1].rerunTriggered !== false ||
    t2.roundStats[1].reportId !== round2Report.id ||
    t2.roundStats[1].supplementCount !== 1
  ) {
    fail(`${tag}: round 2 telemetry stat mismatch: ${JSON.stringify(t2.roundStats[1])}`);
  }
  if (!t2.marks.some((mark) => mark.type === "task.rerun_started" && mark.round === 2)) {
    fail(`${tag}: telemetry marks missing round 2 rerun_started`);
  }
  if (!t2.marks.some((mark) => mark.type === "task.awaiting_confirmation" && mark.round === 2)) {
    fail(`${tag}: telemetry marks missing round 2 awaiting_confirmation`);
  }
  log(
    `${tag}: round 2 awaiting_confirmation reached: report=${round2Report.id} history=${history.map((r) => r.round).join(",")} ` +
      `marks=${t2.marks.length} executions=${round2Analyses.length}`,
  );

  // Mark completed: cleanup + telemetry + audit + alerts + metrics.
  const completed = await api("POST", `/api/tasks/${taskId}/complete`, { json: {} });
  await verifyCompletion(taskId, completed, machines, { expectRerun: true, label: tag });
  if (completed.task.cleanup.attempts !== 1) fail(`${tag}: cleanup attempts=${completed.task.cleanup.attempts}`);

  // Complete and cleanup are idempotent once finished.
  const againComplete = await api("POST", `/api/tasks/${taskId}/complete`, { json: {} });
  if (againComplete.task.cleanup.attempts !== 1 || againComplete.task.cleanup.status !== "completed") {
    fail(`${tag}: complete is not idempotent`);
  }
  const againCleanup = await api("POST", `/api/tasks/${taskId}/cleanup`, { json: {} });
  if (againCleanup.task.cleanup.attempts !== 1 || againCleanup.task.cleanup.status !== "completed") {
    fail(`${tag}: cleanup after completion is not idempotent`);
  }
  await expectStatus(`${tag}: rerun on completed task`, 409, () =>
    api("POST", `/api/tasks/${taskId}/rerun`, { json: { supplement: "again" } }),
  );

  // Reports, evidence and archived terminal output survive resource cleanup.
  const reportAfterCleanup = await api("GET", `/api/tasks/${taskId}/report?round=2`);
  if (reportAfterCleanup.report.id !== round2Report.id) fail(`${tag}: round 2 report lost after cleanup`);
  if (!reportAfterCleanup.report.evidence?.length) fail(`${tag}: report evidence lost after cleanup`);
  const output = await api("GET", `/api/executions/${round2Analyses[0].id}/output`);
  if (!output.output?.text || output.output.live !== false) {
    fail(`${tag}: archived output unavailable after cleanup: ${JSON.stringify(output.output)}`);
  }
  log(`${tag}: rerun + complete + cleanup + telemetry + audit + metrics all verified`);
  return completed;
}

async function main() {
  log(`starting platform server on ${base} (config ${configFile})`);
  await waitFor(
    "server health + HC connected",
    45_000,
    async () => {
      if (childExited) throw new Error(`server exited early:\n${tailServerLog(20)}`);
      try {
        const health = await api("GET", "/api/health");
        return health.ok && health.hc?.connected;
      } catch {
        return false;
      }
    },
    1000,
  );
  log("server healthy and HC connected");

  const authConfig = await api("GET", "/api/auth/config");
  if (authConfig.allowRegistration !== true) {
    fail(`expected /api/auth/config allowRegistration=true, got ${JSON.stringify(authConfig)}`);
  }
  await expectStatus("register weak password", 400, () =>
    api("POST", "/api/auth/register", { json: { username: "smoke_member", password: "short" } }),
  );
  const registered = await api("POST", "/api/auth/register", {
    json: { username: "smoke_member", password: "smokePass123", displayName: "冒烟成员" },
  });
  if (registered.user?.role !== "member" || registered.user?.username !== "smoke_member") {
    fail(`unexpected register response: ${JSON.stringify(registered)}`);
  }
  if (!registered.token) fail("register did not return token");
  const memberMe = await api("GET", "/api/auth/me");
  if (memberMe.user.role !== "member" || memberMe.user.displayName !== "冒烟成员") {
    fail("registered user /api/auth/me mismatch");
  }
  await expectStatus("duplicate registration", 409, () =>
    api("POST", "/api/auth/register", { json: { username: "smoke_member", password: "smokePass123" } }),
  );
  await expectStatus("member users list forbidden", 403, () => api("GET", "/api/users"));
  const memberTasks = await api("GET", "/api/tasks");
  if (memberTasks.tasks.length !== 0) fail("new member should not see admin tasks");
  await expectStatus("member machine add forbidden", 403, () =>
    api("POST", "/api/machines", { json: { name: "smoke-vps", target: "smoke@127.0.0.1" } }),
  );
  await api("POST", "/api/auth/logout", { json: {} });
  const memberLogin = await api("POST", "/api/auth/login", {
    json: { username: "smoke_member", password: "smokePass123" },
  });
  if (memberLogin.user?.role !== "member") fail("registered member login failed");
  let memberCookie = cookie;
  log("registration ok: weak 400, duplicate 409, member 201 + auto-login, login works, /api/users 403");

  const seededLogin = await api("POST", "/api/auth/login", {
    json: { username: "seeduser", password: "seedPass123" },
  });
  if (seededLogin.user?.role !== "member" || seededLogin.user?.displayName !== "默认用户") {
    fail(`defaultUsers account login mismatch: ${JSON.stringify(seededLogin)}`);
  }
  log("defaultUsers seeding ok: configured account created and can log in");

  const login = await api("POST", "/api/auth/login", { json: { username: "admin", password: "admin123" } });
  if (!login.token) fail("login did not return token");
  const adminCookie = cookie;
  const me = await api("GET", "/api/auth/me");
  if (me.user.username !== "admin" || me.user.role !== "admin") fail("unexpected /api/auth/me");
  const repoOption = (me.config.repositoryOptions ?? []).find(
    (item) => item.url === "https://example.com/demo-a.git",
  );
  if (!repoOption || repoOption.branches?.join(",") !== "main,release") {
    fail(`repositoryOptions not exposed in /api/auth/me: ${JSON.stringify(me.config.repositoryOptions)}`);
  }
  log(`logged in as ${me.user.username} (${me.user.role}), summaryMode=${me.config.summaryMode}`);

  // Admin platform config management (repositoryOptions + defaultUsers) takes effect immediately.
  cookie = memberCookie;
  await expectStatus("member cannot read admin config", 403, () => api("GET", "/api/admin/config"));
  await expectStatus("member cannot update admin config", 403, () =>
    api("PUT", "/api/admin/config", { json: { repositoryOptions: [] } }),
  );
  cookie = adminCookie;
  const adminConfigBefore = await api("GET", "/api/admin/config");
  if (JSON.stringify(adminConfigBefore).includes("seedPass123")) {
    fail("admin config GET leaked default user password");
  }
  if (adminConfigBefore.config.defaultUsers.some((item) => "password" in item)) {
    fail("admin config GET returned password field");
  }
  if (!adminConfigBefore.config.defaultUsers.some((item) => item.username === "seeduser" && item.hasPassword === true)) {
    fail(`admin config GET missing seeduser hasPassword: ${JSON.stringify(adminConfigBefore)}`);
  }
  await expectStatus("admin config invalid repo URL", 400, () =>
    api("PUT", "/api/admin/config", {
      json: { repositoryOptions: [{ url: "ftp://example.com/bad.git", branches: [] }] },
    }),
  );
  await expectStatus("admin config duplicate repo URL", 400, () =>
    api("PUT", "/api/admin/config", {
      json: {
        repositoryOptions: [
          { url: "https://example.com/dup.git", branches: ["main"] },
          { url: "https://example.com/dup.git", branches: ["dev"] },
        ],
      },
    }),
  );
  await expectStatus("admin config weak new default user password", 400, () =>
    api("PUT", "/api/admin/config", {
      json: { defaultUsers: [{ username: "page_seed", password: "short", role: "member" }] },
    }),
  );
  const savedConfig = await api("PUT", "/api/admin/config", {
    json: {
      repositoryOptions: [
        { url: "https://example.com/demo-a.git", branches: ["main", "release", "hotfix"] },
        { url: "https://example.com/demo-b.git", branches: ["main"] },
      ],
      defaultUsers: [
        { username: "seeduser", password: "shouldNotApply123", displayName: "默认用户", role: "member" },
        { username: "page_seed", password: "pageSeedPass123", displayName: "页面默认用户", role: "admin" },
      ],
    },
  });
  if (!savedConfig.seed?.created?.includes("page_seed")) {
    fail(`config update did not report created page_seed: ${JSON.stringify(savedConfig.seed)}`);
  }
  if (!savedConfig.seed?.skipped?.some((item) => item.username === "seeduser")) {
    fail(`config update did not report skipped seeduser: ${JSON.stringify(savedConfig.seed)}`);
  }
  if (
    JSON.stringify(savedConfig).includes("shouldNotApply123") ||
    JSON.stringify(savedConfig).includes("pageSeedPass123")
  ) {
    fail("config update response leaked plaintext password");
  }
  const meAfterConfig = await api("GET", "/api/auth/me");
  const updatedRepo = (meAfterConfig.config.repositoryOptions ?? []).find(
    (item) => item.url === "https://example.com/demo-b.git",
  );
  if (!updatedRepo || updatedRepo.branches?.join(",") !== "main") {
    fail(`repositoryOptions not refreshed immediately in /api/auth/me: ${JSON.stringify(meAfterConfig.config.repositoryOptions)}`);
  }
  const onDiskConfig = JSON.parse(readFileSync(configFile, "utf8"));
  if (onDiskConfig.port !== port || onDiskConfig.summaryMode !== "deterministic") {
    fail("saving admin config did not preserve unrelated config fields");
  }
  if (onDiskConfig.repositoryOptions?.length !== 2 || onDiskConfig.defaultUsers?.length !== 2) {
    fail("saving admin config did not persist sections to platform.config.json");
  }
  const configAudit = await api("GET", "/api/audit?action=config.update&limit=50");
  const configAuditEntry = configAudit.logs.find((entry) => entry.action === "config.update");
  if (!configAuditEntry) fail("config.update audit entry missing");
  if (
    JSON.stringify(configAuditEntry).includes("shouldNotApply123") ||
    JSON.stringify(configAuditEntry).includes("pageSeedPass123")
  ) {
    fail("config.update audit leaked plaintext password");
  }
  cookie = "";
  const pageSeedLogin = await api("POST", "/api/auth/login", {
    json: { username: "page_seed", password: "pageSeedPass123" },
  });
  if (pageSeedLogin.user?.role !== "admin" || pageSeedLogin.user?.displayName !== "页面默认用户") {
    fail(`new default user login mismatch: ${JSON.stringify(pageSeedLogin)}`);
  }
  cookie = "";
  const seedExistingLogin = await api("POST", "/api/auth/login", {
    json: { username: "seeduser", password: "seedPass123" },
  });
  if (seedExistingLogin.user?.username !== "seeduser") fail("existing default user password was changed unexpectedly");
  await expectStatus("existing default user password not overwritten", 401, () =>
    api("POST", "/api/auth/login", { json: { username: "seeduser", password: "shouldNotApply123" } }),
  );
  cookie = memberCookie;
  const memberMeAfterConfig = await api("GET", "/api/auth/me");
  if (!memberMeAfterConfig.config.repositoryOptions.some((item) => item.url === "https://example.com/demo-b.git")) {
    fail("member /api/auth/me did not receive updated repositoryOptions");
  }
  cookie = adminCookie;
  log(
    "admin config ok: 403 member, validation 400, immediate repositoryOptions + default user seeding, " +
      "existing account untouched, file persisted, audit redacted",
  );

  // Admin password reset: permissions, validation, session revocation, audit redaction.
  cookie = memberCookie;
  await expectStatus("member cannot change passwords", 403, () =>
    api("PATCH", `/api/users/${registered.user.id}`, { json: { password: "hackedPass1" } }),
  );
  cookie = adminCookie;
  await expectStatus("weak reset password rejected", 400, () =>
    api("PATCH", `/api/users/${registered.user.id}`, { json: { password: "short" } }),
  );
  const reset = await api("PATCH", `/api/users/${registered.user.id}`, {
    json: { password: "smokeNewPass456" },
  });
  if (reset.user?.id !== registered.user.id) fail("password reset returned wrong user");
  cookie = memberCookie;
  await expectStatus("member session revoked after password reset", 401, () => api("GET", "/api/auth/me"));
  await expectStatus("old password rejected after reset", 401, () =>
    api("POST", "/api/auth/login", { json: { username: "smoke_member", password: "smokePass123" } }),
  );
  const memberRelogin = await api("POST", "/api/auth/login", {
    json: { username: "smoke_member", password: "smokeNewPass456" },
  });
  if (memberRelogin.user?.role !== "member") fail("member login with reset password failed");
  memberCookie = cookie;
  cookie = adminCookie;
  const updateAudit = await api("GET", "/api/audit?action=user.update&limit=50");
  const resetAudit = updateAudit.logs.find(
    (entry) => entry.action === "user.update" && entry.resourceId === registered.user.id,
  );
  if (!resetAudit?.detail?.passwordChanged) fail("password reset audit missing passwordChanged");
  if (JSON.stringify(resetAudit).includes("smokeNewPass456")) fail("audit leaked plaintext password");
  log("password reset ok: 403/400 guards, sessions revoked, old password rejected, new login works, audit redacted");

  // Member self-service password change.
  cookie = memberCookie;
  await expectStatus("member self change wrong current password", 400, () =>
    api("POST", "/api/auth/change-password", {
      json: { currentPassword: "wrongPass1", newPassword: "smokeSelfPass789" },
    }),
  );
  await expectStatus("member self change weak new password", 400, () =>
    api("POST", "/api/auth/change-password", {
      json: { currentPassword: "smokeNewPass456", newPassword: "short" },
    }),
  );
  const selfChange = await api("POST", "/api/auth/change-password", {
    json: { currentPassword: "smokeNewPass456", newPassword: "smokeSelfPass789" },
  });
  if (selfChange.ok !== true) fail("member self password change failed");
  const memberStill = await api("GET", "/api/auth/me");
  if (memberStill.user.username !== "smoke_member") fail("member session should stay logged in after self change");
  await expectStatus("old member password rejected after self change", 401, () =>
    api("POST", "/api/auth/login", { json: { username: "smoke_member", password: "smokeNewPass456" } }),
  );
  const memberFinal = await api("POST", "/api/auth/login", {
    json: { username: "smoke_member", password: "smokeSelfPass789" },
  });
  if (memberFinal.user?.role !== "member") fail("member login with self-changed password failed");
  memberCookie = cookie;
  cookie = adminCookie;
  const selfAudit = await api("GET", "/api/audit?action=auth.change_password&limit=50");
  const selfEntry = selfAudit.logs.find(
    (entry) => entry.action === "auth.change_password" && entry.userId === registered.user.id,
  );
  if (!selfEntry?.detail?.passwordChanged) fail("self password change audit missing passwordChanged");
  if (JSON.stringify(selfEntry).includes("smokeSelfPass789")) fail("self password audit leaked plaintext");
  log("member self-service password change ok: wrong/weak 400, current session kept, old password rejected, new login works, audit redacted");

  // Wait for machine capability probing.
  let machines = [];
  await waitFor(
    "machines probed",
    40_000,
    async () => {
      const data = await api("GET", "/api/machines");
      machines = data.machines;
      return machines.length >= 2 && machines.every((m) => m.capabilities?.home && m.lastHealthAt);
    },
    1500,
  );
  log(`machines: ${machines.map((m) => `${m.displayName}[${m.agentTypes.join("|") || "none"}]`).join(", ")}`);

  // Machine add/remove endpoint guards (without mutating the real HC machine list).
  await expectStatus("empty machine add rejected", 400, () => api("POST", "/api/machines", { json: {} }));
  const remoteMachine = machines.find((m) => m.hcName);
  if (remoteMachine) {
    await expectStatus("duplicate machine name rejected", 409, () =>
      api("POST", "/api/machines", { json: { name: remoteMachine.hcName, target: "smoke@127.0.0.1" } }),
    );
  }
  const localMachine = machines.find((m) => m.hcName === null);
  if (localMachine) {
    await expectStatus("local machine removal rejected", 400, () =>
      api("DELETE", `/api/machines/${localMachine.id}`),
    );
  }
  log("machine add/remove guards ok: empty 400, duplicate 409, local removal 400, member 403");

  // Attachment upload (raw body) + unsafe attachment rejection.
  const uploaded = { attachment: await uploadLog() };
  log(`attachment uploaded: ${uploaded.attachment.id} sha256=${uploaded.attachment.checksum.slice(0, 12)} scan=${uploaded.attachment.scanStatus}`);

  try {
    await api(
      "POST",
      `/api/attachments?filename=${encodeURIComponent("evil.bin")}&content_type=application/octet-stream`,
      { headers: { "Content-Type": "application/octet-stream" }, body: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]) },
    );
    fail("ELF attachment was not rejected by security scan");
  } catch (error) {
    if (error.status !== 400 && error.status !== 422) throw error;
    log(`unsafe attachment rejected as expected: HTTP ${error.status}`);
  }

  // Draft editing: PATCH replaces fields, swaps attachments (unlinking the old
  // one without deleting it), edits the repository list (add/remove/legacy)
  // and replaces items; non-drafts reject PATCH.
  {
    log("--- draft edit (PATCH /api/tasks/:id) ---");
    const draft = await api("POST", "/api/tasks", {
      json: {
        title: "draft title",
        description: "before",
        occurredAt: "2026-12-22T10:00:00.000Z",
        romVersion: "ROM-SMOKE-1",
        executionTimeoutSeconds: 900,
        attachmentIds: [uploaded.attachment.id],
        repository: { url: "https://example.com/legacy-draft.git", branch: "main", commit: null },
      },
    });
    if (draft.task.repositories?.length !== 1 || draft.task.repository?.url !== "https://example.com/legacy-draft.git") {
      fail("draft create with legacy repository field was not normalized to repositories");
    }
    if (
      draft.task.occurredAt !== "2026-12-22T10:00:00.000Z" ||
      draft.task.romVersion !== "ROM-SMOKE-1" ||
      draft.task.executionTimeoutSeconds !== 900
    ) {
      fail(`draft create metadata mismatch: ${JSON.stringify({ occurredAt: draft.task.occurredAt, romVersion: draft.task.romVersion, timeout: draft.task.executionTimeoutSeconds })}`);
    }
    await expectStatus("task create without occurredAt", 400, () =>
      api("POST", "/api/tasks", { json: { title: "missing occurrence time" } }),
    );
    const draftId = draft.task.id;
    const replacement = await uploadLog();
    const repoA = { url: "https://example.com/demo-a.git", branch: "main", commit: null };
    const repoB = { url: "https://example.com/demo-b.git", branch: "release", commit: "abcdef1" };
    const patched = await api("PATCH", `/api/tasks/${draftId}`, {
      json: {
        title: "draft title updated",
        description: "after",
        occurredAt: "2026-12-22T11:30:00.000Z",
        romVersion: "ROM-SMOKE-2",
        executionTimeoutSeconds: 1200,
        repositories: [repoA, repoB],
        attachmentIds: [replacement.id],
        items: [{ category: "note", content: { text: "edited" } }],
      },
    });
    if (patched.task.title !== "draft title updated" || patched.task.description !== "after") {
      fail("draft edit did not update title/description");
    }
    if (
      patched.task.occurredAt !== "2026-12-22T11:30:00.000Z" ||
      patched.task.romVersion !== "ROM-SMOKE-2" ||
      patched.task.executionTimeoutSeconds !== 1200
    ) {
      fail("draft edit did not update task metadata");
    }
    if (patched.task.repositories?.length !== 2) fail(`draft edit repositories mismatch: ${JSON.stringify(patched.task.repositories)}`);
    if (patched.task.repositories[0].url !== repoA.url || patched.task.repositories[1].url !== repoB.url) {
      fail("draft edit did not replace the full repository list");
    }
    if (patched.task.repository?.url !== repoA.url) fail("draft edit did not keep legacy repository alias in sync");
    const linkedIds = (patched.task.attachments ?? []).map((a) => a.id);
    if (linkedIds.length !== 1 || linkedIds[0] !== replacement.id) fail(`draft attachments mismatch: ${linkedIds.join(",")}`);
    if (patched.task.items?.[0]?.content?.text !== "edited") fail("draft edit did not replace items");
    // Remove one repository while editing the draft.
    const removed = await api("PATCH", `/api/tasks/${draftId}`, { json: { repositories: [repoB] } });
    if (removed.task.repositories?.length !== 1 || removed.task.repositories[0].url !== repoB.url) {
      fail("draft edit did not support removing a repository");
    }
    if (removed.task.repository?.url !== repoB.url) fail("draft edit legacy repository alias not updated after removal");
    // Legacy single-repository PATCH remains supported.
    const legacyPatched = await api("PATCH", `/api/tasks/${draftId}`, {
      json: { repository: { url: "https://example.com/legacy-patch.git", branch: "dev", commit: null } },
    });
    if (
      legacyPatched.task.repositories?.length !== 1 ||
      legacyPatched.task.repositories[0].url !== "https://example.com/legacy-patch.git"
    ) {
      fail("legacy repository PATCH was not normalized to repositories");
    }
    // The removed attachment is unlinked (not deleted) and can now be deleted explicitly.
    await api("DELETE", `/api/attachments/${uploaded.attachment.id}`);
    log(`draft edit ok: ${draftId} (multi-repo add/remove/legacy, attachments swapped, items replaced)`);
  }

  const shellAvailable = machines.some((m) => m.agentTypes.includes("shell") && m.status === "online");
  const opencodeAvailable = machines.some((m) => m.agentTypes.includes("opencode") && m.status === "online");

  // Multi-round state guards on a fresh draft task.
  {
    const draft = await api("POST", "/api/tasks", {
      json: {
        title: "state guard",
        description: "",
        occurredAt: "2026-12-22T10:00:00.000Z",
        items: [{ category: "general", content: { description: "guard" } }],
      },
    });
    const guardId = draft.task.id;
    cookie = memberCookie;
    await expectStatus("member cannot access admin task", 403, () => api("GET", `/api/tasks/${guardId}`));
    const memberVisible = await api("GET", "/api/tasks");
    if (memberVisible.tasks.some((task) => task.id === guardId)) fail("member task list leaked admin task");
    cookie = adminCookie;
    await expectStatus("complete on draft", 409, () => api("POST", `/api/tasks/${guardId}/complete`, { json: {} }));
    await expectStatus("rerun on draft", 409, () =>
      api("POST", `/api/tasks/${guardId}/rerun`, { json: { supplement: "x" } }),
    );
    await expectStatus("cleanup on draft", 409, () => api("POST", `/api/tasks/${guardId}/cleanup`, { json: {} }));
    log("multi-round state guards verified: draft rejects complete/rerun/cleanup with HTTP 409");
  }

  if (shellAvailable) {
    const shellDetail = await runTaskFlow("shell", "shell", []);
    try {
      await api("PATCH", `/api/tasks/${shellDetail.task.id}`, { json: { title: "should fail" } });
      fail("non-draft task edit was not rejected");
    } catch (error) {
      if (error.status !== 409) throw error;
      log("non-draft edit rejected as expected: HTTP 409");
    }
    await runRerunAndCompleteFlow(shellDetail, machines, "shell");
  } else {
    log("no machine with shell agent capability; skipping shell agent flow");
  }

  if (shellAvailable) {
    // > 8MB attachment exercises chunked HC file.write + remote concat + checksum.
    const largeDetail = await runTaskFlow("shell-large", "shell", [await uploadLargeLog()], {
      romVersion: "ROM-SMOKE-LARGE",
      executionTimeoutSeconds: 420,
    });
    await completeAndVerifyCleanup(largeDetail, machines, "shell-large");
  }

  if (shellAvailable) {
    // Zip attachments are validated at upload and safely pre-extracted by the
    // platform into each Execution's isolated input directory before the Agent runs.
    const zipAttachment = await uploadZip("logs.zip");
    const evilZip = makeSmokeZip([{ name: "../escape.log", data: Buffer.from("x") }]);
    try {
      await api(
        "POST",
        `/api/attachments?filename=${encodeURIComponent("evil.zip")}&content_type=${encodeURIComponent("application/zip")}`,
        {
          headers: { "Content-Type": "application/octet-stream" },
          body: evilZip,
        },
      );
      fail("zip path traversal attachment was not rejected");
    } catch (error) {
      if (error.status !== 400 && error.status !== 422) throw error;
      log(`unsafe zip rejected as expected: HTTP ${error.status}`);
    }
    const zipDetail = await runTaskFlow("shell-zip", "shell", [zipAttachment]);
    const zipExec = zipDetail.executions.find((e) => e.executionType === "log");
    if (!zipExec) fail("shell-zip: log execution missing");
    const extractedDir = `input/${zipAttachment.id}/extracted`;
    if (!zipExec.prompt?.includes(extractedDir)) fail(`shell-zip: prompt missing extracted dir ${extractedDir}`);
    if (!zipExec.prompt.includes("logs/nested/zip-app.log")) fail("shell-zip: prompt missing extracted file list");
    if (!zipExec.prompt.includes("不要再次解压")) fail("shell-zip: prompt missing no-re-extract instruction");
    const zipExecDetail = await api("GET", `/api/executions/${zipExec.id}`);
    const extractedEvent = zipExecDetail.events.find((e) => e.eventType === "attachment_extracted");
    if (
      !extractedEvent ||
      extractedEvent.payload?.fileCount !== 1 ||
      extractedEvent.payload?.dir !== extractedDir
    ) {
      fail(`shell-zip: attachment_extracted event mismatch: ${JSON.stringify(extractedEvent)}`);
    }
    log(`zip pre-extraction ok: ${zipAttachment.id} extracted to ${extractedDir}`);
    await completeAndVerifyCleanup(zipDetail, machines, "shell-zip");
  }

  if (shellAvailable) {
    const wslMachine = machines.find(
      (m) =>
        m.agentTypes.includes("shell") &&
        !String(m.capabilities?.os ?? "").toLowerCase().startsWith("win"),
    );
    if (wslMachine) {
      const { base, repos } = setupMultiRepoFixtures();
      const multiDetail = await runTaskFlow("shell-multirepo", "shell", [], { repositories: repos });
      if (multiDetail.task.repositories?.length !== 2) fail("multi-repo task did not preserve both repositories");
      if (multiDetail.task.repository?.url !== repos[0].url) fail("multi-repo task legacy repository alias mismatch");
      const report = multiDetail.report;
      if (report.repositories?.length !== 2) fail("multi-repo report did not include both repositories");
      for (const repo of repos) {
        const resolved = report.repositories.find((item) => item.url === repo.url);
        if (!resolved) fail(`multi-repo report missing repository ${repo.url}`);
        if (resolved.commit !== repo.commit) {
          fail(`multi-repo report commit mismatch for ${repo.url}: ${resolved.commit} != ${repo.commit}`);
        }
      }
      const repoEvidence = report.evidence.filter((item) => item.source === "repository");
      for (const repo of repos) {
        const location = `${repo.url}@${repo.commit}`;
        if (!repoEvidence.some((item) => item.location === location)) {
          fail(`multi-repo report missing repository evidence ${location}`);
        }
      }
      const repoExecutions = multiDetail.executions.filter(
        (exec) => exec.executionType === "code" || exec.executionType === "validation",
      );
      if (repoExecutions.length < 2) {
        fail(`multi-repo task did not plan code + validation: ${multiDetail.executions.map((e) => e.executionType).join(",")}`);
      }
      for (const exec of repoExecutions) {
        const resolved = exec.requirements?.resolvedRepositories;
        if (!Array.isArray(resolved) || resolved.length !== 2) {
          fail(`execution ${exec.id} did not resolve both repositories`);
        }
        if (
          !String(resolved[0].path).includes(`attempt-${exec.attempt}`) ||
          !String(resolved[0].path).endsWith("repo-1") ||
          !String(resolved[1].path).endsWith("repo-2")
        ) {
          fail(`unexpected multi-repo checkout paths: ${resolved.map((r) => r.path).join(", ")}`);
        }
      }
      log(`multi-repo flow ok: ${repos.length} repositories cloned/pinned, report commits and evidence verified (${base})`);
      await completeAndVerifyCleanup(multiDetail, machines, "shell-multirepo");
    } else {
      log("no non-Windows shell machine; skipping multi-repository flow");
    }
  }

  if (!opencodeEnabled) {
    log("SMOKE_OPENCODE=0: skipping real opencode agent flow");
  } else if (!opencodeAvailable) {
    log("no machine with opencode capability; skipping opencode agent flow");
  } else {
    const targetName = process.env.SMOKE_OPENCODE_MACHINE;
    if (targetName) {
      const target = machines.find((m) => m.hcName === targetName || m.displayName === targetName);
      if (!target) fail(`SMOKE_OPENCODE_MACHINE=${targetName} not found`);
      if (!target.agentTypes.includes("opencode")) fail(`machine ${target.displayName} has no opencode capability`);
      for (const machine of machines) {
        if (machine.id !== target.id && machine.status === "online") {
          await api("PATCH", `/api/machines/${machine.id}`, { json: { status: "maintenance" } });
        }
      }
      log(`opencode flow pinned to machine: ${target.displayName}`);
    }
    const opencodeDetail = await runTaskFlow("opencode", "opencode", []);
    await completeAndVerifyCleanup(opencodeDetail, machines, "opencode");
  }

  // Verify a report can be fetched explicitly.
  const tasks = await api("GET", "/api/tasks");
  log(`tasks in smoke DB: ${tasks.tasks.length}`);
  log("SMOKE OK");
}

try {
  await main();
} catch (error) {
  console.error(`[smoke] FAILED: ${error instanceof Error ? error.message : String(error)}`);
  console.error(`[smoke] server log tail:\n${tailServerLog(40)}`);
  process.exitCode = 1;
} finally {
  stopServer();
  await sleep(600);
  process.exit(process.exitCode ?? 0);
}
