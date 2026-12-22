/**
 * S1（2026-12-21 审计）：updateTask 对周期任务静默丢弃 runAt。
 *
 * 根因：updateTask 写入 runAt 后 cronExpression 仍在 → isOneShot 判 false →
 * startTask 用 cron 重算 nextRun，runAt 被静默丢弃、一次性时刻永不触发。
 * 修复：runAt 与周期互斥、以 runAt 为准（同 createTask 语义），生效即清空
 * cronExpression（含本次更新带的），转一次性任务。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ScheduleManager } from "./schedule-manager";

describe("S1：updateTask runAt 对周期任务不再被静默丢弃", () => {
  let tmpDir: string;
  let registry: ServiceRegistry;
  let eventBus: EventBus;
  let manager: ScheduleManager | null = null;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-s1-"));
    registry = new ServiceRegistry();
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await manager?.stop();
    manager = null;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("周期任务 updateTask(runAt)：cronExpression 清空、nextRun = runAt（不被 cron 重算）", async () => {
    manager = new ScheduleManager(registry, eventBus, { dataDir: tmpDir });
    const periodic = manager.createTask({
      name: "periodic",
      cronExpression: "0 0 1 1 *", // 每年一次——nextRun 必然 ≠ runAt
      handlerType: "custom",
    });
    expect(periodic.cronExpression).toBe("0 0 1 1 *");

    const runAt = new Date(Date.now() + 60_000).toISOString();
    const updated = manager.updateTask(periodic.id, { runAt })!;

    // ★ 核心断言：转一次性——cronExpression 清空、runAt 生效、nextRun 钉在 runAt
    expect(updated.cronExpression).toBe("");
    expect(updated.runAt).toBe(runAt);
    expect(updated.nextRun?.toISOString()).toBe(runAt);
    // 落盘形态一致
    const stored = JSON.parse(
      fs.readFileSync(path.join(tmpDir, "tasks.json"), "utf-8"),
    ) as Array<{ cronExpression: string; runAt: string }>;
    expect(stored[0].cronExpression).toBe("");
    expect(stored[0].runAt).toBe(runAt);
  });

  it("周期任务 updateTask(runAt) 后到点真实触发一次并自禁用（runAt 未被丢弃）", async () => {
    manager = new ScheduleManager(registry, eventBus, {
      dataDir: tmpDir,
      failureNudgeThreshold: 0,
    });
    await manager.initialize();
    const handler = vi.fn(async () => {});
    manager.registerHandler("custom", handler);
    manager.start();

    const periodic = manager.createTask({
      name: "to-oneshot",
      cronExpression: "0 0 1 1 *",
      handlerType: "custom",
    });
    const runAt = new Date(Date.now() + 150).toISOString();
    manager.updateTask(periodic.id, { runAt });

    // 闭包内 TS 不保留对 manager 的收窄，先取局部引用
    const mgr = manager;
    await vi.waitFor(() => {
      const t = mgr.getTask(periodic.id)!;
      expect(t.runCount).toBe(1);
      expect(t.enabled).toBe(false); // 一次性：跑完自禁用
    }, { timeout: 5_000 });

    // 若 runAt 被丢弃（旧行为），任务会留在 cron 排程上、永不触发、永不自禁用
    const t = mgr.getTask(periodic.id)!;
    expect(t.runAt).toBeUndefined(); // 完成即消耗
    expect(t.nextRun).toBeUndefined();
  });

  it("updateTask 同时给 runAt 与 cronExpression：以 runAt 为准，cron 被丢弃", async () => {
    manager = new ScheduleManager(registry, eventBus, { dataDir: tmpDir });
    const periodic = manager.createTask({
      name: "both",
      cronExpression: "0 0 1 1 *",
      handlerType: "custom",
    });

    const runAt = new Date(Date.now() + 60_000).toISOString();
    const updated = manager.updateTask(periodic.id, {
      runAt,
      cronExpression: "0 30 * * *", // 与 runAt 冲突——按契约以 runAt 为准
    })!;

    expect(updated.cronExpression).toBe("");
    expect(updated.runAt).toBe(runAt);
    expect(updated.nextRun?.toISOString()).toBe(runAt);
  });

  it("一次性任务 updateTask(runAt: \"\") 无 cron 仍明确报错（转回周期需有表达式）", async () => {
    manager = new ScheduleManager(registry, eventBus, { dataDir: tmpDir });
    const oneshot = manager.createTask({
      name: "once",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      handlerType: "custom",
    });
    expect(oneshot.cronExpression).toBe("");

    // 转回周期任务但既没给 cronExpression、任务也没有——明确报错而非静默变僵尸
    // （闭包内 TS 不保留对 manager 的收窄，先取局部引用）
    const mgr = manager;
    expect(() => mgr.updateTask(oneshot.id, { runAt: "" })).toThrow(/cronExpression/);
  });

  it("回归：周期任务仅改描述不触 runAt 路径，cronExpression 保留", async () => {
    manager = new ScheduleManager(registry, eventBus, { dataDir: tmpDir });
    const periodic = manager.createTask({
      name: "desc-only",
      cronExpression: "0 0 1 1 *",
      handlerType: "custom",
    });
    const updated = manager.updateTask(periodic.id, { description: "新描述" })!;
    expect(updated.cronExpression).toBe("0 0 1 1 *");
    expect(updated.runAt).toBeUndefined();
  });

  it("一次性任务 updateTask(cronExpression)：runAt 清空、互斥双向生效（2026-12-22 审计修复）", async () => {
    manager = new ScheduleManager(registry, eventBus, { dataDir: tmpDir });
    const oneshot = manager.createTask({
      name: "oneshot",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      handlerType: "custom",
    });
    expect(oneshot.cronExpression).toBe("");
    expect(oneshot.runAt).toBeDefined();

    // 此前仅处理「给 runAt → 清 cron」，反向（给 cron → 清 runAt）缺失：
    // runAt 残留与 cronExpression 并存，任务记录自相矛盾
    const updated = manager.updateTask(oneshot.id, { cronExpression: "0 9 * * *" })!;
    expect(updated.cronExpression).toBe("0 9 * * *");
    expect(updated.runAt).toBeUndefined();
    expect(updated.nextRun).toBeUndefined();

    const stored = JSON.parse(
      fs.readFileSync(path.join(tmpDir, "tasks.json"), "utf-8"),
    ) as Array<{ cronExpression: string; runAt?: string }>;
    expect(stored[0].cronExpression).toBe("0 9 * * *");
    expect(stored[0].runAt).toBeUndefined();
  });
});
