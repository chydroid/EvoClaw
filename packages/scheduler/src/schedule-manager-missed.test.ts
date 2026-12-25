/**
 * ③ 停机错过账本 + catch_up 三态 + grace 窗口 + 阶梯重试（对标 hermes missed_runs /
 * jobs_tristate / unreachable_retry）。
 *
 * 模拟停机：往 tasks.json 写一个 nextRun 落在过去、无 pendingSlot 的任务，再 start()，
 * reconcileMissedOccurrences 应按宽限窗口 + catch_up 三态处置错过的发生时刻。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ScheduleManager, type ScheduledTask } from "./schedule-manager";
import {
  resolveGraceMs,
  resolveCatchUp,
  countMissedSlots,
  estimatePeriodMs,
  isTransientRunError,
  exprFingerprint,
  MIN_GRACE_MS,
  MAX_GRACE_MS,
} from "./missed-window";
import type { SchedulerExecutionStore, SchedulerExecutionRecord, SchedulerExecutionStats } from "./execution-log-store";

/** 台账测试桩：只记录 status 行（免 SQLite 依赖）。 */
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

describe("③ missed-window 纯函数", () => {
  it("resolveGraceMs：半周期 clamp 到 [120s, 2h]", () => {
    // 周期 1 小时 → 半周期 30min，在区间内
    expect(resolveGraceMs(60 * 60_000)).toBe(30 * 60_000);
    // 周期 1 分钟 → 半周期 30s < 120s，clamp 到下限
    expect(resolveGraceMs(60_000)).toBe(MIN_GRACE_MS);
    // 周期 1 天 → 半周期 12h > 2h，clamp 到上限
    expect(resolveGraceMs(24 * 60 * 60_000)).toBe(MAX_GRACE_MS);
    // 非有限/非正 → 下限
    expect(resolveGraceMs(0)).toBe(MIN_GRACE_MS);
    expect(resolveGraceMs(NaN)).toBe(MIN_GRACE_MS);
  });

  it("resolveCatchUp：三态（任务级优先 > graceMinutes=0 隐含关 > 全局缺省）", () => {
    expect(resolveCatchUp(true, undefined, false)).toBe(true);
    expect(resolveCatchUp(false, undefined, true)).toBe(false);
    // 任务级未设 + graceMinutes=0 → 永不补跑（0 是真值非 unset）
    expect(resolveCatchUp(undefined, 0, true)).toBe(false);
    // 任务级未设 + graceMinutes 未设 → 继承全局
    expect(resolveCatchUp(undefined, undefined, false)).toBe(false);
    expect(resolveCatchUp(undefined, undefined, true)).toBe(true);
    // 任务级未设 + graceMinutes=5（非 0）→ 继承全局
    expect(resolveCatchUp(undefined, 5, false)).toBe(false);
  });

  it("countMissedSlots：含端点计数（首条错过 occurrence = nextRun 计入）", () => {
    // 固定时间戳避免 Date.now() 边界竞态。每分钟任务，锚点 11:55 → 12:00（含端点）
    // 命中的分钟标记：11:55, 11:56, 11:57, 11:58, 11:59, 12:00 = 6 槽
    const base = Date.UTC(2026, 0, 1, 12, 0, 0); // 2026-01-01 12:00:00Z
    const anchor = base - 5 * 60_000; // 11:55:00Z
    const now = base; // 12:00:00Z
    const r = countMissedSlots("* * * * *", anchor, now);
    expect(r.count).toBe(6);
    expect(r.capped).toBe(false);
    expect(r.lastMissedAt).toBe(now);
  });

  it("countMissedSlots：封顶（超长停机 count 为下界并标 capped）", () => {
    // 91 天（> MAX_WALK_MS 90 天）每分钟 → 触及墙钟封顶
    const anchor = Date.now() - 91 * 24 * 60 * 60_000;
    const r = countMissedSlots("* * * * *", anchor, Date.now());
    expect(r.capped).toBe(true);
    expect(r.count).toBeGreaterThan(0);
  });

  it("countMissedSlots：表达式无法解析返回 0", () => {
    const anchor = Date.now() - 10 * 60_000;
    expect(countMissedSlots("bogus expression here", anchor, Date.now()).count).toBe(0);
  });

  it("estimatePeriodMs：常见周期日程", () => {
    const from = new Date();
    // 每 30 分钟 → 周期 30min
    expect(estimatePeriodMs("*/30 * * * *", from)).toBe(30 * 60_000);
    // 每天 9 点 → 周期 24h
    expect(estimatePeriodMs("0 9 * * *", from)).toBe(24 * 60 * 60_000);
    // 表达式异常 → 0
    expect(estimatePeriodMs("not a cron", from)).toBe(0);
  });

  it("isTransientRunError：瞬态网络错误命中，逻辑失败不命中", () => {
    expect(isTransientRunError("fetch failed")).toBe(true);
    expect(isTransientRunError("read ECONNRESET on socket")).toBe(true);
    expect(isTransientRunError("getaddrinfo ENOTFOUND api.example")).toBe(true);
    expect(isTransientRunError("TLS handshake timeout")).toBe(true);
    expect(isTransientRunError("EACCES: permission denied, open")).toBe(false);
    expect(isTransientRunError("command exited with code 1")).toBe(false);
    expect(isTransientRunError(undefined)).toBe(false);
    expect(isTransientRunError("")).toBe(false);
  });

  it("exprFingerprint：同表达式同指纹，改表达式即失效", () => {
    expect(exprFingerprint("0 9 * * *")).toBe(exprFingerprint("0 9 * * *"));
    expect(exprFingerprint("0 9 * * *")).not.toBe(exprFingerprint("0 10 * * *"));
  });
});

describe("③ 停机错过账本（ScheduleManager.start）", () => {
  let tmpDir: string;
  let manager: ScheduleManager | null = null;
  let registry: ServiceRegistry;
  let eventBus: EventBus;

  const tasksFile = (): string => path.join(tmpDir, "tasks.json");
  const readTasks = (): ScheduledTask[] => JSON.parse(fs.readFileSync(tasksFile(), "utf-8"));

  const writeTask = (task: Partial<ScheduledTask> & Pick<ScheduledTask, "id">): void => {
    const base: ScheduledTask = {
      name: task.name ?? "missed task",
      cronExpression: task.cronExpression ?? "*/30 * * * *",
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

  const makeManager = async (execStore?: FakeExecStore): Promise<ScheduleManager> => {
    manager = new ScheduleManager(registry, eventBus, {
      dataDir: tmpDir,
      failureNudgeThreshold: 0,
      ...(execStore ? { executionStore: execStore as unknown as SchedulerExecutionStore } : {}),
    });
    await manager.initialize();
    return manager;
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-missed-"));
    registry = new ServiceRegistry();
    eventBus = new EventBus();
    manager = null;
  });

  afterEach(async () => {
    await manager?.stop();
    manager = null;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("catch-up 开（缺省）：停机错过的周期任务补跑一次，其余槽位记账", async () => {
    // 每 30min，nextRun 落在 3 小时前（远超宽限窗口 1h）
    writeTask({
      id: "catchup-on",
      cronExpression: "*/30 * * * *",
      nextRun: new Date(Date.now() - 3 * 60 * 60_000),
      catchUp: true,
    });
    const m = await makeManager();
    const handler = vi.fn(async () => {});
    m.registerHandler("custom", handler);
    m.start();

    // 折叠补跑：恰好 1 次（catch-up run 本身）
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(readTasks()[0].pendingSlot).toBeUndefined());
    await m.stop();
  });

  it("catch-up 关：停机错过的槽位不补跑，仅重锚 nextRun 到 now", async () => {
    writeTask({
      id: "catchup-off",
      cronExpression: "*/30 * * * *",
      nextRun: new Date(Date.now() - 3 * 60 * 60_000),
      catchUp: false,
    });
    const m = await makeManager();
    const handler = vi.fn(async () => {});
    m.registerHandler("custom", handler);
    m.start();
    await new Promise((r) => setTimeout(r, 150));
    // catch-up 关 → 不补跑
    expect(handler).not.toHaveBeenCalled();
    // 但 nextRun 已重锚到 now（不再是 3 小时前；JSON 往返后为 ISO 字符串）
    const reanchored = readTasks()[0].nextRun as string | undefined;
    expect(reanchored).toBeDefined();
    expect(new Date(reanchored as string).getTime()).toBeGreaterThan(Date.now() - 60_000);
    await m.stop();
  });

  it("graceMinutes=0：永不补跑，宽限内也不补", async () => {
    writeTask({
      id: "grace-zero",
      cronExpression: "*/30 * * * *",
      nextRun: new Date(Date.now() - 3 * 60 * 60_000),
      graceMinutes: 0,
    });
    const m = await makeManager();
    const handler = vi.fn(async () => {});
    m.registerHandler("custom", handler);
    m.start();
    await new Promise((r) => setTimeout(r, 150));
    expect(handler).not.toHaveBeenCalled();
    await m.stop();
  });

  it("★ R42 宽限内迟到：补跑一次、不记 missed（hermes fast_forward elapsed<=grace → 继续派发）", async () => {
    // 锚点 = 上一分钟整分槽（elapsed < 120s 宽限下限）。旧实现「宽限内 continue」
    // 把它静默清零——node-cron 只匹配当秒，被事件循环阻塞吞掉的 tick 永久丢失。
    const minuteAgo = Math.floor(Date.now() / 60_000) * 60_000 - 60_000;
    writeTask({
      id: "within-grace",
      cronExpression: "* * * * *",
      nextRun: new Date(minuteAgo),
      catchUp: true,
    });
    const execStore = new FakeExecStore();
    const m = await makeManager(execStore);
    const handler = vi.fn(async () => {});
    m.registerHandler("custom", handler);
    m.start();
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    // 补跑不是「错过」：missed 台账必须为空
    expect(execStore.rows.filter((r) => r.status === "missed")).toHaveLength(0);
    await m.stop();
  });

  it("P7 崩溃恢复与 ③ 不误双跑：带 pendingSlot 的任务只补跑一次", async () => {
    writeTask({
      id: "p7-only",
      cronExpression: "*/30 * * * *",
      nextRun: new Date(Date.now() - 60_000),
      pendingSlot: {
        scheduledAt: iso(-30_000),
        stampedAt: iso(-30_000),
        owner: 999_999, // 死 owner
      },
    });
    const m = await makeManager();
    const handler = vi.fn(async () => {});
    m.registerHandler("custom", handler);
    m.start();
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(readTasks()[0].pendingSlot).toBeUndefined());
    await new Promise((r) => setTimeout(r, 100));
    // 只补跑一次（P7 pendingSlot 恢复路径），③ 因 nextRun 已重锚 not double-run
    expect(handler).toHaveBeenCalledTimes(1);
    await m.stop();
  });
});

describe("③ 阶梯重试（unreachable_retry）", () => {
  let tmpDir: string;
  let registry: ServiceRegistry;
  let eventBus: EventBus;

  const tasksFile = (): string => path.join(tmpDir, "tasks.json");
  const readTasks = (): ScheduledTask[] => JSON.parse(fs.readFileSync(tasksFile(), "utf-8"));

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-retry-"));
    registry = new ServiceRegistry();
    eventBus = new EventBus();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("调度触发撞瞬态失败 → arm 阶梯；表达式变更 → 阶梯失效", async () => {
    fs.writeFileSync(
      tasksFile(),
      JSON.stringify(
        [
          {
            id: "retry-1",
            name: "flaky",
            // ★ R42：用「下一次自然槽位远在阶梯首步（5min）之后」的表达式——hermes
            //   unreachable_retry：自然下一槽 ≤ 重试时刻时不另挂阶梯（那次自然运行本身就是
            //   重试）。旧夹具用 * * * * *（1 分钟后自然重跑）在新语义下正确地不 arm。
            cronExpression: "0 9 * * *",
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
          },
        ],
        null,
        2,
      ),
    );
    const m = new ScheduleManager(registry, eventBus, { dataDir: tmpDir, failureNudgeThreshold: 0 });
    await m.initialize();
    m.registerHandler("custom", async () => {
      throw new Error("fetch failed (ECONNRESET)");
    });

    // 调度触发 → 失败且是瞬态 → 阶梯被 arm（5 步起）
    const r = await m.triggerScheduled("retry-1");
    expect(r.success).toBe(false);
    const armed = readTasks()[0].unreachableRetry;
    expect(armed).toBeDefined();
    expect(armed!.attemptsLeft).toBeGreaterThan(0);
    expect(armed!.exprFingerprint).toBe(exprFingerprint("0 9 * * *"));

    // 改 cron 表达式 → 指纹变化 → 下次 start() 阶梯失效清除
    m.updateTask("retry-1", { cronExpression: "30 9 * * *" });
    m.start(); // 触发 scheduleUnreachableRetries 的指纹检查
    const invalidated = readTasks()[0].unreachableRetry;
    expect(invalidated).toBeUndefined();
  });
});
