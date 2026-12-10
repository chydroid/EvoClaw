/** A5：运行中定时任务取消（对齐 hermes cronjob action=cancel） */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ScheduleManager, type ScheduledTask } from "./schedule-manager";

class FakeExecStore {
  rows: Array<{ taskId: string; status: string; error?: string }> = [];
  init(): void {}
  recordExecution(opts: { taskId: string; status: string; error?: string }): boolean {
    this.rows.push({ taskId: opts.taskId, status: opts.status, error: opts.error });
    return true;
  }
  query(): never[] { return []; }
  stats(): { total: number; completed: number; failed: number; failedRate: number } {
    return { total: 0, completed: 0, failed: 0, failedRate: 0 };
  }
  prune(): number { return 0; }
}

describe("ScheduleManager 运行中取消（A5）", () => {
  let tmpDir: string;
  let manager: ScheduleManager;
  let store: FakeExecStore;
  let events: string[];
  let release: (() => void) | undefined;
  let blocking = true;

  beforeEach(async () => {
    blocking = true;
    release = undefined;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-cancel-"));
    const registry = new ServiceRegistry();
    const bus = new EventBus();
    events = [];
    bus.subscribe("scheduler.task_cancelled", async () => { events.push("cancelled"); });
    bus.subscribe("scheduler.task_failed", async () => { events.push("failed"); });
    bus.subscribe("scheduler.task_retry", async () => { events.push("retry"); });
    store = new FakeExecStore();
    manager = new ScheduleManager(registry, bus, {
      dataDir: tmpDir,
      executionStore: store as never,
    });
    await manager.initialize();
    manager.registerHandler("custom", async () => {
      if (blocking) {
        await new Promise<void>((resolve) => { release = resolve; });
        blocking = false; // 释放后不再阻塞下一次执行
      }
      return "probe-done";
    });
  });

  afterEach(async () => {
    release?.();
    await manager.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const createTask = (): ScheduledTask => manager.createTask({
    name: "cancel-probe",
    cronExpression: "0 9 * * *",
    handlerType: "custom",
    maxRetries: 2,
    retryDelayMs: 0,
  });

  it("空闲任务取消是幂等 no-op，不动排程", () => {
    const task = createTask();
    expect(manager.cancelRunningTask(task.id)).toBe(false);
    expect(manager.getTask(task.id)?.enabled).toBe(true);
    expect(store.rows).toHaveLength(0);
  });

  it("在飞执行被取消：cancelled 台账 + 事件，无 retry/failed/repeat 消耗", async () => {
    const task = createTask();
    const running = manager.executeTask(task.id);
    await new Promise((r) => setTimeout(r, 10)); // 等 handler 进入
    expect(manager.cancelRunningTask(task.id, "user stopped")).toBe(true);
    expect(manager.cancelRunningTask(task.id, "second reason")).toBe(true);
    release?.();
    const result = await running;
    expect(result.success).toBe(false);
    expect(result.error).toContain("user stopped");
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0].status).toBe("cancelled");
    expect(events).toEqual(["cancelled"]);
    const after = manager.getTask(task.id)!;
    expect(after.enabled).toBe(true);
    expect(after.runCount).toBe(0);
    expect(after.errorCount).toBe(0);
    expect(after.failureStreak).toBe(0);
    expect(after.repeatCompleted).toBeUndefined();
    expect(after.pendingSlot).toBeUndefined();
  });

  it("取消后再触发同一任务仍可正常运行（状态清理）", async () => {
    const task = createTask();
    const running = manager.executeTask(task.id);
    await new Promise((r) => setTimeout(r, 10));
    expect(manager.cancelRunningTask(task.id)).toBe(true);
    const resolver = release;
    release = undefined; // 第二次执行不再阻塞
    resolver?.();
    await running;
    const next = await manager.executeTask(task.id);
    expect(next.success).toBe(true);
    expect(store.rows.map((r) => r.status)).toEqual(["cancelled", "completed"]);
  });
});
