/**
 * R28 回归：一次性任务长延迟定时器溢出族 + 执行台账错误脱敏。
 *
 * Node setTimeout 的 delay 超过 2^31-1ms（~24.85 天）会溢出成 1ms；
 * createTask 允许 runAt 距今 30 天，旧 armOneShot 直接把整段 delay 交给
 * setTimeout，导致 26–30 天的一次性任务创建成功却立刻触发并被消耗。
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ScheduleManager } from "./schedule-manager";
import { redactErrorText } from "./sanitize-persisted-error";

describe("ScheduleManager R28（长延迟一次性任务 + 台账脱敏）", () => {
  let tmpDir: string;
  let manager: ScheduleManager;
  let runs: number;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-r28-"));
    runs = 0;
    manager = new ScheduleManager(new ServiceRegistry(), new EventBus(), { dataDir: tmpDir });
    await manager.initialize();
    manager.registerHandler("custom", async () => { runs++; return "ok"; });
  });

  afterEach(async () => {
    await manager.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("26 天后的一次性任务不因 setTimeout 32 位溢出而立即触发", async () => {
    const runAt = new Date(Date.now() + 26 * 24 * 60 * 60_000).toISOString();
    const task = manager.createTask({ name: "far-future", cronExpression: "", handlerType: "custom", runAt });
    // 触发几轮事件循环：溢出实现会在 ~1ms 内跑 handler，正确实现不会。
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 10));
    expect(runs).toBe(0);
    expect(manager.getTask(task.id)?.runCount).toBe(0);
    expect(manager.getTask(task.id)?.enabled).toBe(true);
  });

  it("持久化错误脱敏：Bearer / sk-* 不进执行台账", async () => {
    const rows: Array<{ error?: string }> = [];
    const store = {
      init: () => {},
      recordExecution: (o: { error?: string }) => { rows.push({ error: o.error }); return true; },
      query: () => rows,
      stats: () => ({ total: 0, completed: 0, failed: 0, missed: 0, failureRate: 0 }),
      prune: () => 0,
    };
    const m = new ScheduleManager(new ServiceRegistry(), new EventBus(), {
      dataDir: tmpDir, executionStore: store as never,
    });
    await m.initialize();
    m.registerHandler("custom", async () => { throw new Error("Authorization: Bearer sk-abcdefgh12345678 leaked"); });
    const task = m.createTask({ name: "leaky", cronExpression: "0 9 * * *", handlerType: "custom", maxRetries: 0 });
    const result = await m.executeTask(task.id);
    expect(result.success).toBe(false);
    expect(rows).toHaveLength(1);
    expect(rows[0].error).not.toContain("sk-abcdefgh12345678");
    expect(rows[0].error).toContain("***");
    await m.stop();
  });

  it("redactErrorText 幂等且覆盖裸 sk-* 前缀", () => {
    const once = redactErrorText("failed: sk-abcdefgh12345678 and Bearer: token12345678");
    expect(once).not.toContain("sk-abcdefgh12345678");
    expect(redactErrorText(once)).toBe(once);
  });
});
