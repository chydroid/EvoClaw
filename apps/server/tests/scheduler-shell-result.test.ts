/**
 * cron shell handler 结果真实性回归（对标 hermes cron 非零退出判定）：
 * shell 命令失败（含被安全拦截/超时/无命令）必须落到失败台账，
 * 禁止旧行为——publish 后 return undefined 被 ScheduleManager 记成 success:true。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ScheduleManager, type ScheduledTask } from "@evoclaw/scheduler";
import { registerSchedulerTools } from "../src/tools/scheduler-tools";

type SchedToolHandler = (params: Record<string, unknown>) => Promise<unknown>;

describe("cron shell handler 失败落 failed 台账", () => {
  let tmpDir: string;
  let manager: ScheduleManager;
  let oldWorkspace: string | undefined;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-shell-"));
    oldWorkspace = process.env.EvoClaw_WORKSPACE;
    process.env.EvoClaw_WORKSPACE = tmpDir;
    const registry = new ServiceRegistry();
    const bus = new EventBus();
    manager = new ScheduleManager(registry, bus, { dataDir: path.join(tmpDir, "cron") });
    await manager.initialize();
    const executor = {
      registerTool: (_n: string, _s: unknown, _h: SchedToolHandler) => {},
      chat: async () => ({ reply: "" }),
    };
    registerSchedulerTools(executor as never, manager, {} as never, bus, {} as never, {} as never, registry);
  });

  afterEach(async () => {
    await manager.stop();
    if (oldWorkspace === undefined) delete process.env.EvoClaw_WORKSPACE;
    else process.env.EvoClaw_WORKSPACE = oldWorkspace;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const create = (command?: string): ScheduledTask => manager.createTask({
    name: "shell-task",
    runAt: new Date(Date.now() + 60_000).toISOString(),
    handlerType: "shell",
    handlerConfig: command ? { command } : {},
    maxRetries: 2,
    retryDelayMs: 0,
  });

  it("非零退出 → failed（仅一次尝试，不重试）", async () => {
    const task = create("exit 3");
    const result = await manager.executeTask(task.id);
    expect(result.success).toBe(false);
    expect(result.error).toContain("[CRON_FAILURE]");
    expect(manager.getTask(task.id)!.runCount).toBe(1);
  });

  it("危险命令拦截 → failed", async () => {
    const task = create("rm -rf /");
    const result = await manager.executeTask(task.id);
    expect(result.success).toBe(false);
    expect(result.error).toContain("blocked by safety filter");
  });

  it("超时 → failed（不再误判为成功，也不重试）", async () => {
    const task = create("sleep 2");
    task.handlerConfig.timeout = 30;
    const result = await manager.executeTask(task.id);
    expect(result.success).toBe(false);
    expect(result.error).toContain("timed out");
    expect(manager.getTask(task.id)!.runCount).toBe(1);
  });

  it("成功命令 → success + output 保留 stderr", async () => {
    const task = create("printf ok");
    const result = await manager.executeTask(task.id);
    expect(result.success).toBe(true);
    expect((result.output as { stdout?: string } | undefined)?.stdout).toBe("ok");
  });

  it("非数字 timeout 回落默认值，不触发 ERR_OUT_OF_RANGE（2026-12-22 审计修复）", async () => {
    // 修复前 Math.max("abc", 1000) → NaN 原样传给 execFile 同步抛
    // ERR_OUT_OF_RANGE，钳制承诺的 [1s,5min] 对 NaN 完全不生效
    const task = create("printf ok");
    task.handlerConfig.timeout = "abc" as unknown as number;
    const result = await manager.executeTask(task.id);
    expect(result.success).toBe(true);
    expect((result.output as { stdout?: string } | undefined)?.stdout).toBe("ok");
  });
});
