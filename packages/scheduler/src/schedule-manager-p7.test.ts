/**
 * P7 cron 持久化 pendingSlot + 配额测试。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn, type ChildProcess } from "child_process";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ScheduleManager, type ScheduledTask } from "./schedule-manager";
import type { SchedulerExecutionStore, SchedulerExecutionRecord, SchedulerExecutionStats } from "./execution-log-store";

/** R24S/S6 测试桩：记录台账写入（免 SQLite 依赖，行为面等价） */
class FakeExecStore {
  rows: Array<{ taskId: string; status: "completed" | "failed" | "missed"; error?: string }> = [];
  init(): void {}
  recordExecution(opts: { taskId: string; status: "completed" | "failed" | "missed"; error?: string }): boolean {
    this.rows.push({ taskId: opts.taskId, status: opts.status, error: opts.error });
    return true;
  }
  query(): SchedulerExecutionRecord[] { return []; }
  stats(): SchedulerExecutionStats { return { total: 0, completed: 0, failed: 0, missed: 0, failureRate: 0 }; }
  prune(): number { return 0; }
}

const iso = (offsetMs = 0): string => new Date(Date.now() + offsetMs).toISOString();

describe("ScheduleManager P7（pendingSlot/配额/恢复）", () => {
  let tmpDir: string;
  let manager: ScheduleManager | null = null;
  let registry: ServiceRegistry;
  let eventBus: EventBus;

  const tasksFile = (): string => path.join(tmpDir, "tasks.json");

  const readTasks = (): ScheduledTask[] =>
    JSON.parse(fs.readFileSync(tasksFile(), "utf-8")) as ScheduledTask[];

  const writeTask = (task: Partial<ScheduledTask> & Pick<ScheduledTask, "id">): void => {
    const base: ScheduledTask = {
      name: task.name ?? "test task",
      cronExpression: "0 0 1 1 *",
      description: "",
      handlerType: "custom",
      handlerConfig: {},
      enabled: true,
      runCount: 0,
      errorCount: 0,
      failureStreak: 0,
      maxRetries: 0,
      retryDelayMs: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...task,
    };
    fs.writeFileSync(tasksFile(), JSON.stringify([base], null, 2));
  };

  const makeManager = async (): Promise<ScheduleManager> => {
    manager = new ScheduleManager(registry, eventBus, {
      dataDir: tmpDir,
      failureNudgeThreshold: 0,
    });
    await manager.initialize();
    return manager;
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-p7-"));
    registry = new ServiceRegistry();
    eventBus = new EventBus();
    manager = null;
  });

  afterEach(async () => {
    await manager?.stop();
    manager = null;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("崩溃后重启只补跑一次，随后窗口清除", async () => {
    writeTask({
      id: "crash-1",
      pendingSlot: { scheduledAt: iso(-60_000), stampedAt: iso(-30_000), owner: 999_999 },
    });

    const first = await makeManager();
    const handler = vi.fn(async () => {});
    first.registerHandler("custom", handler);
    first.start();

    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(readTasks()[0].pendingSlot).toBeUndefined());
    await first.stop();

    // 第二次启动：没有 pendingSlot，不应再补跑
    manager = null;
    const second = await makeManager();
    const handler2 = vi.fn(async () => {});
    second.registerHandler("custom", handler2);
    second.start();
    await new Promise((r) => setTimeout(r, 150));
    expect(handler2).not.toHaveBeenCalled();
  });

  it("owner 存活且窗口新鲜时不恢复（不抢占）", async () => {
    // ★ R42：owner 必须是**另一个真实存活**的进程——旧夹具用 process.pid 兼作「活 owner」
    //   和「死 owner」，而 process.pid 恰是 PID 复用场景（见下一条），不能代表外部存活 owner。
    const live: ChildProcess = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    try {
      writeTask({
        id: "live-1",
        pendingSlot: { scheduledAt: iso(-10_000), stampedAt: iso(-1_000), owner: live.pid! },
      });

      const m = await makeManager();
      const handler = vi.fn(async () => {});
      m.registerHandler("custom", handler);
      m.start();

      await new Promise((r) => setTimeout(r, 150));
      expect(handler).not.toHaveBeenCalled();
      expect(readTasks()[0].pendingSlot).toMatchObject({ owner: live.pid, stampedAt: expect.any(String) });
    } finally {
      live.kill("SIGKILL");
    }
  });

  it("★ R42（PID 复用）：戳记 owner === 本进程 pid 且窗口新鲜 → 仍恢复一次", async () => {
    // 容器重启后新进程常复用旧 PID（PID 1/低号段）；loadTasks 阶段 runningTasks 必为空，
    // 这种戳属于上一个进程的孤儿，不是「本进程正在跑」。
    writeTask({
      id: "reused-1",
      pendingSlot: { scheduledAt: iso(-10_000), stampedAt: iso(-1_000), owner: process.pid },
    });

    const m = await makeManager();
    const handler = vi.fn(async () => {});
    m.registerHandler("custom", handler);
    m.start();

    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
  });

  it("owner 不存活且超过 TTL 时恢复一次", async () => {
    writeTask({
      id: "stale-1",
      pendingSlot: { scheduledAt: iso(-600_000), stampedAt: iso(-400_000), owner: process.pid },
    });

    const m = await makeManager();
    const handler = vi.fn(async () => {});
    m.registerHandler("custom", handler);
    m.start();

    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
  });

  it("停用任务只清窗口、不补跑", async () => {
    writeTask({
      id: "disabled-1",
      enabled: false,
      pendingSlot: { scheduledAt: iso(-60_000), stampedAt: iso(-30_000), owner: 999_999 },
    });

    const m = await makeManager();
    const handler = vi.fn(async () => {});
    m.registerHandler("custom", handler);
    m.start();
    await new Promise((r) => setTimeout(r, 100));

    expect(handler).not.toHaveBeenCalled();
    expect(readTasks()[0].pendingSlot).toBeUndefined();
  });

  it("派发前同步落盘 pendingSlot，完成后清除（调度触发语义）", async () => {
    const m = await makeManager();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const handler = vi.fn(async () => { await gate; });
    m.registerHandler("custom", handler);

    const task = m.createTask({
      name: "stamp",
      cronExpression: "0 0 1 1 *",
      handlerType: "custom",
      enabled: false,
    });

    // 批次①：pendingSlot 属「调度触发」分支（extra_fire 语义下手动 run-now 不写认领窗口）
    const running = m.triggerScheduled(task.id);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));

    const during = readTasks().find((t) => t.id === task.id);
    expect(during?.pendingSlot).toMatchObject({
      owner: process.pid,
      scheduledAt: expect.any(String),
      stampedAt: expect.any(String),
    });

    release();
    await running;

    const after = readTasks().find((t) => t.id === task.id);
    expect(after?.pendingSlot).toBeUndefined();
    expect(after?.runCount).toBe(1);
  });

  it("配额窗口：limit 用尽后调度触发跳过且不调用 handler", async () => {
    const m = await makeManager();
    const handler = vi.fn(async () => {});
    m.registerHandler("custom", handler);

    const task = m.createTask({
      name: "quota",
      cronExpression: "0 0 1 1 *",
      handlerType: "custom",
      enabled: false,
      quota: { windowMs: 60_000, limit: 1 },
    });

    // 批次①：配额门属「调度触发」分支（对标 hermes extra_fire：手动 run-now 不耗配额）
    const first = await m.triggerScheduled(task.id);
    expect(first.success).toBe(true);

    const second = await m.triggerScheduled(task.id);
    expect(second.success).toBe(false);
    expect(second.error).toBe("Quota exceeded");

    expect(handler).toHaveBeenCalledTimes(1);
    const persisted = readTasks().find((t) => t.id === task.id);
    expect(persisted?.quota?.used).toBe(1);
    expect(persisted?.quota?.windowStart).toBeTruthy();

    // 批次①新语义守护：手动 run-now 是 EXTRA fire——配额用尽仍可运行，且不烧配额
    const manual = await m.executeTask(task.id);
    expect(manual.success).toBe(true);
    expect(handler).toHaveBeenCalledTimes(2);
    const afterManual = readTasks().find((t) => t.id === task.id);
    expect(afterManual?.quota?.used).toBe(1);
    expect(afterManual?.pendingSlot).toBeUndefined();
  });

  it("配额窗口滚动后恢复可用", async () => {
    const m = await makeManager();
    const handler = vi.fn(async () => {});
    m.registerHandler("custom", handler);

    const task = m.createTask({
      name: "quota-roll",
      cronExpression: "0 0 1 1 *",
      handlerType: "custom",
      enabled: false,
      quota: { windowMs: 60_000, limit: 1 },
    });

    // 手动把窗口推到过去
    const persisted = readTasks();
    persisted[0].quota = { windowMs: 60_000, limit: 1, windowStart: iso(-120_000), used: 1 };
    fs.writeFileSync(tasksFile(), JSON.stringify(persisted, null, 2));

    // 重新加载任务定义（配额来自磁盘）
    const m2 = new ScheduleManager(registry, eventBus, { dataDir: tmpDir, failureNudgeThreshold: 0 });
    await m2.initialize();
    m2.registerHandler("custom", handler);
    // 批次①：窗口滚动属「调度触发」分支语义，用 triggerScheduled 驱动（manual run-now 不过配额门）
    const result = await m2.triggerScheduled(task.id);

    expect(result.success).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
    await m2.stop();
  });

  it("时区字段随任务持久化", async () => {
    const m = await makeManager();
    const task = m.createTask({
      name: "tz",
      cronExpression: "0 0 1 1 *",
      handlerType: "custom",
      timezone: "America/New_York",
      enabled: false,
    });

    expect(task.timezone).toBe("America/New_York");
    expect(readTasks().find((t) => t.id === task.id)?.timezone).toBe("America/New_York");
  });

  it("R25：repeatCount 耗尽即终态停用（hermes repeat 预算门，成功/失败都计数）", async () => {
    const m = await makeManager();
    const handler = vi.fn(async () => {});
    m.registerHandler("custom", handler);

    const task = m.createTask({
      name: "repeat",
      cronExpression: "0 0 1 1 *",
      handlerType: "custom",
      enabled: false,
      repeatCount: 2,
      maxRetries: 0, // 失败路径不重试（默认 3 次 × 60s 退避会把测试拖到超时）
      retryDelayMs: 1,
    });

    // 调度触发两次（成功/失败各一次——失败也烧预算，hermes _advance_after_run 语义）
    const r1 = await m.triggerScheduled(task.id);
    expect(r1.success).toBe(true);
    const failer = vi.fn(async () => { throw new Error("boom"); });
    m.registerHandler("custom", failer);
    const r2 = await m.triggerScheduled(task.id);
    expect(r2.success).toBe(false);

    const after = m.getTask(task.id)!;
    expect(after.repeatCompleted).toBe(2);
    expect(after.enabled).toBe(false); // 预算耗尽 → 终态停用（记录保留）
    expect(after.runCount).toBe(2);

    // 预算耗尽后的调度 tick：不再执行 handler（预算门前置短路）
    const r3 = await m.triggerScheduled(task.id);
    expect(r3.success).toBe(false);
    expect(r3.error).toBe("Repeat budget exhausted");
    expect(failer).toHaveBeenCalledTimes(1);
    expect(m.getTask(task.id)!.runCount).toBe(2);
    await m.stop();
  });

  it("R25：手动 executeTask（extra fire）不烧 repeat 预算（hermes 手动 extra fire 语义）", async () => {
    const m = await makeManager();
    const handler = vi.fn(async () => {});
    m.registerHandler("custom", handler);

    const task = m.createTask({
      name: "repeat-extra",
      cronExpression: "0 0 1 1 *",
      handlerType: "custom",
      enabled: true, // manager 未 start()，不挂 cron；语义 = 活任务
      repeatCount: 1,
    });

    // 手动 run-now 两次：extra fire，不占预算
    const manual1 = await m.executeTask(task.id);
    expect(manual1.success).toBe(true);
    const manual2 = await m.executeTask(task.id);
    expect(manual2.success).toBe(true);
    expect(m.getTask(task.id)!.repeatCompleted).toBe(0);
    expect(m.getTask(task.id)!.enabled).toBe(true); // 任务仍活（预算未动）

    // 调度触发才烧预算
    const sched = await m.triggerScheduled(task.id);
    expect(sched.success).toBe(true);
    const after = m.getTask(task.id)!;
    expect(after.repeatCompleted).toBe(1);
    expect(after.enabled).toBe(false); // 一次调度运行 = 预算 1 耗尽 → 停用
    await m.stop();
  });

  it("R25：repeatCount 改动/重新启用重置计数（hermes re-arm 语义）", async () => {
    const m = await makeManager();
    m.registerHandler("custom", vi.fn(async () => {}));

    const task = m.createTask({
      name: "repeat-readjust",
      cronExpression: "0 0 1 1 *",
      handlerType: "custom",
      enabled: false,
      repeatCount: 1,
    });
    await m.triggerScheduled(task.id);
    expect(m.getTask(task.id)!.enabled).toBe(false);

    // 停用→重新启用 = 重新排程，计数重置
    const reEnabled = m.updateTask(task.id, { enabled: true });
    expect(reEnabled?.enabled).toBe(true);
    expect(m.getTask(task.id)!.repeatCompleted).toBe(0);

    // 改 repeatCount 同样重置
    const bumped = m.updateTask(task.id, { repeatCount: 5 });
    expect(bumped?.repeatCount).toBe(5);
    expect(m.getTask(task.id)!.repeatCompleted).toBe(0);

    // 非法值拒绝
    expect(() => m.updateTask(task.id, { repeatCount: 0 })).toThrow(/Invalid repeatCount/);
    await m.stop();
  });

  it("S6：配额跳过的 tick 落台账（missed 行）——运维可见静默缺口", async () => {
    const store = new FakeExecStore();
    const m = new ScheduleManager(registry, eventBus, {
      dataDir: tmpDir,
      failureNudgeThreshold: 0,
      executionStore: store as unknown as SchedulerExecutionStore,
    });
    const handler = vi.fn(async () => {});
    m.registerHandler("custom", handler);

    const task = m.createTask({
      name: "quota-ledger",
      cronExpression: "0 0 1 1 *",
      handlerType: "custom",
      enabled: false,
      quota: { windowMs: 60_000, limit: 1 },
    });

    const first = await m.triggerScheduled(task.id);
    expect(first.success).toBe(true);
    const second = await m.triggerScheduled(task.id);
    expect(second.success).toBe(false);
    expect(second.error).toBe("Quota exceeded");

    // 台账：成功行 completed + 跳过行 missed（旧代码跳过路径不落台账 → 缺口不可见）
    expect(store.rows).toEqual([
      { taskId: task.id, status: "completed", error: undefined },
      { taskId: task.id, status: "missed", error: "Quota exceeded" },
    ]);
    // 跳过不碰失败计数（不是 handler 失败）
    expect(m.getTask(task.id)!.failureStreak).toBe(0);
    await m.stop();
  });
});
