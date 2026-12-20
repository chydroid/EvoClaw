/**
 * R29 A4/A5 回归：瞬态失败的 5/15/30min 阶梯必须**运行中即挂活定时器**，
 * 且定时器受生命周期管理（停机/停用/删除/指纹变更即清），不得裸 setTimeout。
 *
 * 旧缺陷：armUnreachableRetry 只写磁盘 → 运行中失败后阶梯永不触发（须等重启）；
 * start() 中的 timer 是局部变量 → stop() 不清理，停机后仍会后台重跑。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ScheduleManager, type ScheduledTask } from "./schedule-manager";
import { UNREACHABLE_RETRY_OFFSETS_MS, exprFingerprint } from "./missed-window";

const SLOW_CRON = "0 0 1 1 *"; // 每年一次——假时钟推进 5min 不会触发 cron tick 污染计数

function makeTaskFile(dir: string, tasks: Partial<ScheduledTask>[]): void {
  fs.writeFileSync(
    path.join(dir, "tasks.json"),
    JSON.stringify(
      tasks.map((t) => ({
        id: "retry-1",
        name: "flaky",
        cronExpression: SLOW_CRON,
        description: "",
        handlerType: "custom",
        handlerConfig: {},
        enabled: true,
        runCount: 0,
        errorCount: 0,
        failureStreak: 0,
        maxRetries: 0,
        retryDelayMs: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...t,
      })),
      null,
      2,
    ),
  );
}

describe("R29 A4/A5：阶梯重试活定时器", () => {
  let tmpDir: string;
  let registry: ServiceRegistry;
  let eventBus: EventBus;

  const readTasks = (): ScheduledTask[] =>
    JSON.parse(fs.readFileSync(path.join(tmpDir, "tasks.json"), "utf-8"));

  beforeEach(() => {
    vi.useFakeTimers();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-r29-retry-"));
    registry = new ServiceRegistry();
    eventBus = new EventBus();
  });

  afterEach(async () => {
    vi.useRealTimers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("运行中失败 → 立即挂活 timer，到 5min 自动重跑（无需重启）", async () => {
    makeTaskFile(tmpDir, [{}]);
    const m = new ScheduleManager(registry, eventBus, { dataDir: tmpDir, failureNudgeThreshold: 0 });
    await m.initialize();
    m.start();
    let calls = 0;
    m.registerHandler("custom", async () => {
      calls++;
      throw new Error("fetch failed (ECONNRESET)");
    });

    const result = await m.triggerScheduled("retry-1");
    expect(result.success).toBe(false);
    expect(calls).toBe(1);
    expect(readTasks()[0].unreachableRetry?.attemptsLeft).toBe(3);

    // 旧实现此步 timer 数 = 0（仅 start() 时挂过，且此时已到期未重挂）
    await vi.advanceTimersByTimeAsync(UNREACHABLE_RETRY_OFFSETS_MS[0] + 1000);
    expect(calls).toBe(2); // 5min 后阶梯重试真触发
    expect(readTasks()[0].unreachableRetry?.attemptsLeft).toBe(2);
    await m.stop();
  });

  it("[CRON_FAILURE] + 瞬态证据文本 → 不得武装阶梯（2026-12-20 审计）", async () => {
    makeTaskFile(tmpDir, [{}]);
    const m = new ScheduleManager(registry, eventBus, { dataDir: tmpDir, failureNudgeThreshold: 0 });
    await m.initialize();
    m.start();
    let calls = 0;
    m.registerHandler("custom", async () => {
      calls++;
      // 终局失败声明，但证据里含 "fetch failed" 这个瞬态标记。
      throw new Error("[CRON_FAILURE] Could not fetch the report: fetch failed");
    });
    const result = await m.triggerScheduled("retry-1");
    expect(result.success).toBe(false);
    expect(readTasks()[0].unreachableRetry).toBeUndefined();
    await vi.advanceTimersByTimeAsync(UNREACHABLE_RETRY_OFFSETS_MS[0] + 1000);
    expect(calls).toBe(1); // 终局失败不重放
    await m.stop();
  });

  it("stop() 清除阶梯 timer：停机后推进时间不重跑", async () => {
    makeTaskFile(tmpDir, [{}]);
    const m = new ScheduleManager(registry, eventBus, { dataDir: tmpDir, failureNudgeThreshold: 0 });
    await m.initialize();
    m.start();
    let calls = 0;
    m.registerHandler("custom", async () => {
      calls++;
      throw new Error("fetch failed");
    });
    await m.triggerScheduled("retry-1");
    expect(calls).toBe(1);

    await m.stop();
    await vi.advanceTimersByTimeAsync(UNREACHABLE_RETRY_OFFSETS_MS[0] + 1000);
    expect(calls).toBe(1); // 停机后无重跑
  });

  it("表达式变更 → 阶梯失效并清 timer，不按旧指纹触发", async () => {
    makeTaskFile(tmpDir, [{}]);
    const m = new ScheduleManager(registry, eventBus, { dataDir: tmpDir, failureNudgeThreshold: 0 });
    await m.initialize();
    m.start();
    let calls = 0;
    m.registerHandler("custom", async () => {
      calls++;
      throw new Error("fetch failed");
    });
    await m.triggerScheduled("retry-1");
    expect(readTasks()[0].unreachableRetry?.exprFingerprint).toBe(exprFingerprint(SLOW_CRON));

    m.updateTask("retry-1", { cronExpression: "0 0 2 1 *" });
    expect(readTasks()[0].unreachableRetry).toBeUndefined();
    await vi.advanceTimersByTimeAsync(UNREACHABLE_RETRY_OFFSETS_MS[0] + 1000);
    expect(calls).toBe(1);
    await m.stop();
  });

  it("删除任务 → 阶梯 timer 清除，不复活已删任务", async () => {
    makeTaskFile(tmpDir, [{}]);
    const m = new ScheduleManager(registry, eventBus, { dataDir: tmpDir, failureNudgeThreshold: 0 });
    await m.initialize();
    m.start();
    let calls = 0;
    m.registerHandler("custom", async () => {
      calls++;
      throw new Error("fetch failed");
    });
    await m.triggerScheduled("retry-1");
    expect(m.deleteTask("retry-1")).toBe(true);
    await vi.advanceTimersByTimeAsync(UNREACHABLE_RETRY_OFFSETS_MS[0] + 1000);
    expect(calls).toBe(1);
    await m.stop();
  });

  it("重启恢复：磁盘未到期阶梯在 start() 挂表，到点重跑", async () => {
    const armedAt = new Date().toISOString();
    makeTaskFile(tmpDir, [{
      unreachableRetry: {
        nextRetryAt: new Date(Date.now() + UNREACHABLE_RETRY_OFFSETS_MS[0]).toISOString(),
        attemptsLeft: 3,
        exprFingerprint: exprFingerprint(SLOW_CRON),
      },
    }]);
    const m = new ScheduleManager(registry, eventBus, { dataDir: tmpDir, failureNudgeThreshold: 0 });
    await m.initialize();
    let calls = 0;
    m.registerHandler("custom", async () => {
      calls++;
      throw new Error("fetch failed");
    });
    m.start();
    expect(calls).toBe(0);
    await vi.advanceTimersByTimeAsync(UNREACHABLE_RETRY_OFFSETS_MS[0] + 1000);
    expect(calls).toBe(1);
    await m.stop();
    expect(armedAt).toBeTruthy();
  });
});
