import path from "node:path";
import { fileURLToPath } from "node:url";
import { AuthService } from "./auth.ts";
import { EventBus } from "./bus.ts";
import { loadConfig } from "./config.ts";
import { attachTerminalGateway } from "./gateway/terminal_gateway.ts";
import { HcClient } from "./hc/client.ts";
import { HcConnection, type HcEventNotification } from "./hc/connection.ts";
import { createPlatformServer } from "./http.ts";
import { log } from "./log.ts";
import { AttachmentService } from "./services/attachment_service.ts";
import { ExecutionService } from "./services/execution_service.ts";
import { MachineService } from "./services/machine_service.ts";
import { Maintenance } from "./services/maintenance.ts";
import { ReportService } from "./services/report_service.ts";
import { Scheduler } from "./services/scheduler.ts";
import { TaskService } from "./services/task_service.ts";
import { ObjectStorage } from "./storage.ts";
import { PlatformStore } from "./store.ts";
import { errorMessage } from "./util.ts";

const VERSION = "0.1.0";
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const loaded = loadConfig(projectRoot);
const config = loaded.config;

log.info(`配置：${loaded.file}${loaded.created ? "（首次启动，已生成默认配置）" : ""}`);
log.info(`数据目录：${config.dataDir}；数据库：${config.dbPath}；对象存储：${config.storageDir}`);

const store = new PlatformStore(config.dbPath);
const bus = new EventBus();
const storage = new ObjectStorage(config.storageDir);
const auth = new AuthService(store, config);
auth.seed();

const connection = new HcConnection({
  hcPath: config.hcPath,
  session: config.hcSession,
  eventLabels: { issue_platform: "1" },
});
const hc = new HcClient(connection);

const attachments = new AttachmentService({ store, config, storage, auth });
const machines = new MachineService({ store, config, hc, bus, auth });
const executions = new ExecutionService({ store, config, hc, bus, storage, machines, auth });
const reports = new ReportService(store);
const tasks = new TaskService({ store, config, bus, auth, executions, reports });
const scheduler = new Scheduler({ store, config, bus, executions });
const maintenance = new Maintenance({ store, config, hc, storage, tasks, executions, bus });

tasks.kickScheduler = () => scheduler.kick();
executions.onSettled = (taskId: string) => tasks.onExecutionSettled(taskId);

// ------------------------------------------------------------------ HC event processing (serial, idempotent)
let hcQueue: Promise<void> = Promise.resolve();
function enqueueHcWork(label: string, work: () => Promise<void>): void {
  hcQueue = hcQueue
    .then(work)
    .catch((error) => log.warn(`${label} 失败：${errorMessage(error)}`));
}

connection.on("hello", (hello) => {
  log.info(
    `HC hello：version=${hello.version} generation=${hello.generation} methods=${hello.methods?.length ?? 0}`,
  );
});

connection.on("up", () => {
  log.info("HC 已连接并订阅事件，开始同步机器与对账 Execution");
  enqueueHcWork("HC up 同步", async () => {
    await machines.refreshAll();
    await executions.reconcile();
    scheduler.kick();
  });
});

connection.on("snapshot", (terminals: unknown[]) => {
  enqueueHcWork("HC snapshot 对账", async () => {
    await machines.refreshAll();
    await executions.handleSnapshot(terminals as Parameters<ExecutionService["handleSnapshot"]>[0]);
  });
});

connection.on("event", (notification: HcEventNotification) => {
  enqueueHcWork("处理 HC 事件", () => executions.handleHcEvent(notification));
});

connection.on("missed", (reason: unknown) => {
  log.warn(`HC 事件可能丢失：${String(reason)}；重新同步机器与 Terminal 快照`);
  enqueueHcWork("HC missed 对账", async () => {
    await machines.refreshAll();
    await executions.reconcile();
  });
});

connection.on("reconnecting", (info: { delay: number; reason: string; attempt: number }) => {
  log.warn(`HC 重连中（第 ${info.attempt} 次，${info.delay}ms 后）：${info.reason}`);
});

connection.on("down", (reason: unknown) => {
  log.warn(`HC 连接断开：${String(reason)}`);
  void machines.refreshAll().catch((error) => log.debug(`标记机器离线失败：${errorMessage(error)}`));
});

// ------------------------------------------------------------------ HTTP + WebSocket
const server = createPlatformServer({
  store,
  config,
  configFile: loaded.file,
  auth,
  bus,
  tasks,
  executions,
  attachments,
  machines,
  maintenance,
  hc,
  webRoot: path.join(projectRoot, "packages", "web", "dist"),
  version: VERSION,
});
// Large attachment uploads (up to 1GB) can legitimately take longer than
// Node's default 5 minute request timeout.
server.requestTimeout = 30 * 60 * 1000;

const wss = attachTerminalGateway(server, { store, config, auth, bus });

// ------------------------------------------------------------------ timers
const machineTimer = setInterval(() => {
  if (!hc.connected) return;
  void machines.refreshAll().catch((error) => log.warn(`刷新机器状态失败：${errorMessage(error)}`));
}, config.machineRefreshIntervalMs);
machineTimer.unref?.();

const maintenanceKick = setTimeout(() => {
  void maintenance.checkOnce();
}, 2500);
maintenanceKick.unref?.();

scheduler.start();
maintenance.start();
connection.start();

server.listen(config.port, config.host, () => {
  log.info(`问题定位平台已启动：http://${config.host}:${config.port}`);
  log.info(`默认 Agent：${config.defaultAgent}；汇总模式：${config.summaryMode}；允许注册：${config.allowRegistration}`);
});

server.on("error", (error) => {
  log.error(`HTTP 服务出错：${errorMessage(error)}`);
});

// ------------------------------------------------------------------ graceful shutdown
let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`收到 ${signal}，正在关闭服务…`);
  scheduler.stop();
  maintenance.stop();
  clearInterval(machineTimer);
  clearTimeout(maintenanceKick);
  connection.stop();
  try {
    wss.close();
  } catch {
    // ignore
  }
  server.close(() => {
    try {
      store.close();
    } catch {
      // ignore
    }
    process.exit(0);
  });
  const force = setTimeout(() => {
    try {
      store.close();
    } catch {
      // ignore
    }
    process.exit(0);
  }, 3000);
  force.unref?.();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("uncaughtException", (error) => {
  log.error(`未捕获异常：${error.stack ?? error.message}`);
});
process.on("unhandledRejection", (reason) => {
  log.error(`未处理的 Promise 拒绝：${errorMessage(reason)}`);
});
