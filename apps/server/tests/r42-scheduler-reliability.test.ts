/**
 * R42 调度可靠性回归（对标 hermes）：
 *  - runScriptWithTreeKill：超时/失败语义 + **进程树击杀**（孙进程不遗留，hermes
 *    cron/scheduler_script.py `_terminate_cron_script_tree`）；
 *  - armCronInactivityWatchdog：onProgress 续命 / 静默到期触发 abort（hermes
 *    cron/scheduler_liveness.py `_inactivity_watchdog_loop`）；
 *  - shell handler 端到端：失败/超时落 failed 台账（结果真实性不回退）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ScheduleManager, type ScheduledTask } from "@evoclaw/scheduler";
import { registerSchedulerTools } from "../src/tools/scheduler-tools";
import { runScriptWithTreeKill } from "../src/tools/scheduler-script-runner";
import {
  armCronInactivityWatchdog,
  cronInactivityFailureMessage,
  resolveCronInactivitySeconds,
  DEFAULT_CRON_INACTIVITY_SECONDS,
} from "../src/tools/scheduler-inactivity";

type SchedToolHandler = (params: Record<string, unknown>) => Promise<unknown>;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("R42 runScriptWithTreeKill（cron shell / monitorScript 共用执行器）", () => {
  it("成功：退出码 0 → exitedZero，stdout/stderr 原样", async () => {
    const out = await runScriptWithTreeKill("printf ok; printf warn >&2", { cwd: os.tmpdir(), timeoutMs: 10_000 });
    expect(out).toMatchObject({ exitedZero: true, timedOut: false, stdout: "ok", stderr: "warn" });
  });

  it("非零退出：failed 且 stderr 带退出码兜底（无 stderr 也不退化成空串）", async () => {
    const out = await runScriptWithTreeKill("exit 7", { cwd: os.tmpdir(), timeoutMs: 10_000 });
    expect(out.exitedZero).toBe(false);
    expect(out.timedOut).toBe(false);
    expect(out.stderr).toMatch(/code 7/);
  });

  it("超时：timedOut=true，且**孙进程被一并击杀**（旧 execFile 只杀顶层 sh）", async () => {
    const pidFile = path.join(os.tmpdir(), `r42-tree-${process.pid}-${Date.now()}.pid`);
    // 顶层 sh 起一个后台孙进程（sleep 60），把孙进程 pid 写到文件后自身挂住
    const script = `sleep 60 & echo $! > ${pidFile}; wait`;
    const out = await runScriptWithTreeKill(script, { cwd: os.tmpdir(), timeoutMs: 800 });
    expect(out.timedOut).toBe(true);
    // 等 pid 文件与树杀落定
    for (let i = 0; i < 40 && !fs.existsSync(pidFile); i++) await sleep(50);
    const grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    let alive = true;
    for (let i = 0; i < 60 && alive; i++) {
      alive = pidAlive(grandchildPid);
      if (alive) await sleep(50);
    }
    expect(alive).toBe(false);
    fs.rmSync(pidFile, { force: true });
  });
});

describe("R42 armCronInactivityWatchdog（agent_prompt 不活跃上限）", () => {
  it("limit 解析链：任务级 > env > 600s 缺省；0 = 不限；非法回缺省", () => {
    const saved = process.env.EVOCLAW_CRON_TIMEOUT;
    try {
      delete process.env.EVOCLAW_CRON_TIMEOUT;
      expect(resolveCronInactivitySeconds(undefined)).toBe(DEFAULT_CRON_INACTIVITY_SECONDS);
      expect(resolveCronInactivitySeconds(120)).toBe(120);
      expect(resolveCronInactivitySeconds(0)).toBe(0);
      expect(resolveCronInactivitySeconds("abc")).toBe(DEFAULT_CRON_INACTIVITY_SECONDS);
      process.env.EVOCLAW_CRON_TIMEOUT = "45";
      expect(resolveCronInactivitySeconds(undefined)).toBe(45);
      expect(resolveCronInactivitySeconds(120)).toBe(120); // 任务级优先
    } finally {
      if (saved === undefined) delete process.env.EVOCLAW_CRON_TIMEOUT;
      else process.env.EVOCLAW_CRON_TIMEOUT = saved;
    }
  });

  it("静默超过 limit → 触发 abort（onTrip），tripped=true", async () => {
    const onTrip = vi.fn();
    const wd = armCronInactivityWatchdog({ taskName: "t", limitSeconds: 0.2, onTrip });
    await sleep(400);
    expect(onTrip).toHaveBeenCalledTimes(1);
    expect(wd.tripped()).toBe(true);
    wd.disarm();
  });

  it("onProgress 续命：持续 touch 时不触发；disarm 后不再触发", async () => {
    const onTrip = vi.fn();
    const wd = armCronInactivityWatchdog({ taskName: "t", limitSeconds: 0.2, onTrip });
    for (let i = 0; i < 6; i++) {
      await sleep(80);
      wd.touch();
    }
    expect(onTrip).not.toHaveBeenCalled();
    wd.disarm();
    await sleep(300);
    expect(onTrip).not.toHaveBeenCalled();
  });

  it("limit=0 = 不限：永不触发", async () => {
    const onTrip = vi.fn();
    const wd = armCronInactivityWatchdog({ taskName: "t", limitSeconds: 0, onTrip });
    await sleep(200);
    expect(onTrip).not.toHaveBeenCalled();
    wd.disarm();
  });

  it("失败文案是确定性终局失败（[CRON_FAILURE] 前缀 → 不进瞬态重试阶梯）", () => {
    expect(cronInactivityFailureMessage("job", 600)).toMatch(/^\[CRON_FAILURE\] .*600s/);
  });
});

describe("R42 shell handler 端到端（detached spawn + 树杀后台账仍真实）", () => {
  let tmpDir: string;
  let manager: ScheduleManager;
  let oldWorkspace: string | undefined;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-r42-"));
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

  const create = (config: Record<string, unknown>): ScheduledTask => manager.createTask({
    name: "shell-r42",
    runAt: new Date(Date.now() + 60_000).toISOString(),
    handlerType: "shell",
    handlerConfig: config,
    maxRetries: 0,
    retryDelayMs: 0,
  });

  it("成功：输出与 cwd 结构化返回", async () => {
    const task = create({ command: "printf hello" });
    const result = await manager.executeTask(task.id);
    expect(result.success).toBe(true);
    expect((result.output as { stdout?: string })?.stdout).toBe("hello");
  });

  it("非零退出 → [CRON_FAILURE]，只跑一次（确定性失败不重试）", async () => {
    const task = create({ command: "exit 3" });
    const result = await manager.executeTask(task.id);
    expect(result.success).toBe(false);
    expect(result.error).toContain("[CRON_FAILURE]");
    expect(manager.getTask(task.id)!.runCount).toBe(1);
  });

  it("超时（下限钳 1s）→ [CRON_FAILURE]，且后台孙进程被树杀", async () => {
    const pidFile = path.join(tmpDir, "gc.pid");
    const task = create({ command: `sleep 30 & echo $! > ${pidFile}; wait`, timeout: 1 });
    const result = await manager.executeTask(task.id);
    expect(result.success).toBe(false);
    expect(result.error).toContain("[CRON_FAILURE]");
    expect(result.error).toMatch(/timed out/);
    for (let i = 0; i < 40 && !fs.existsSync(pidFile); i++) await sleep(50);
    const gcPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    let alive = true;
    for (let i = 0; i < 60 && alive; i++) {
      alive = pidAlive(gcPid);
      if (alive) await sleep(50);
    }
    expect(alive).toBe(false);
  });
});
