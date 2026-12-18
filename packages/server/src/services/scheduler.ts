import type { PlatformConfig } from "../config.ts";
import type { EventBus } from "../bus.ts";
import { log } from "../log.ts";
import type { PlatformStore } from "../store.ts";
import { errorMessage } from "../util.ts";
import type { ExecutionService } from "./execution_service.ts";

/**
 * Rule-based scheduler. Reservation is done inside a SQLite transaction in
 * PlatformStore.reserveMachineForExecution so two pending executions can never
 * claim the same last concurrency slot.
 */
export class Scheduler {
  private readonly store: PlatformStore;
  private readonly config: PlatformConfig;
  private readonly bus: EventBus;
  private readonly executions: ExecutionService;
  private running = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(deps: {
    store: PlatformStore;
    config: PlatformConfig;
    bus: EventBus;
    executions: ExecutionService;
  }) {
    this.store = deps.store;
    this.config = deps.config;
    this.bus = deps.bus;
    this.executions = deps.executions;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.config.schedulerIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  kick(): void {
    void this.tick();
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const pending = this.store.listPendingExecutions();
      for (const exec of pending) {
        const result = this.store.reserveMachineForExecution(exec.id, this.config.maxActiveExecutions);
        if (result.machineId) {
          this.store.appendExecutionEvent(exec.id, exec.taskId, "scheduled", {
            machineId: result.machineId,
            reason: result.reason,
          });
          this.bus.publish({
            type: "execution.updated",
            ts: Date.now(),
            taskId: exec.taskId,
            executionId: exec.id,
            payload: { executionId: exec.id, status: "scheduled", machineId: result.machineId },
          });
        } else if (result.reason !== "execution is not pending") {
          const reason = result.reason.slice(0, 500);
          if (exec.schedulerReason !== reason) {
            this.store.updateExecution(exec.id, { schedulerReason: reason });
            this.store.appendExecutionEvent(exec.id, exec.taskId, "waiting_for_capacity", { reason });
            this.bus.publish({
              type: "execution.updated",
              ts: Date.now(),
              taskId: exec.taskId,
              executionId: exec.id,
              payload: { executionId: exec.id, status: "pending", schedulerReason: reason },
            });
          }
        }
      }
      this.executions.launchScheduled();
      this.executions.pollActive();
    } catch (error) {
      log.warn(`调度器 tick 出错：${errorMessage(error)}`);
    } finally {
      this.running = false;
    }
  }
}
