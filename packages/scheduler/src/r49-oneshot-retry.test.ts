/**
 * R49 Hermes 对齐回归（对标 hermes def13255247 `cron/oneshot_retry.py` + 21414942ea2）：
 * 一次性任务在 provider 不可用（瞬态失败）且 catch_up 允许迟到时，复用周期任务的
 * 5/15/30min 阶梯重试，而不是一次失败就耗尽唯一机会。
 * 重试期间任务保持 enabled + 保留 runAt，由阶梯定时器独占排程——重启/改名不得
 * 让 armOneShot 以 delay=0 提前重发（hermes park() 重写 run_at 的等价语义）。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ScheduleManager, type ScheduledTask } from "./schedule-manager";
import { UNREACHABLE_RETRY_OFFSETS_MS } from "./missed-window";

describe("R49：一次性任务瞬态失败阶梯重试", () => {
  let tmpDir: string;
  let registry: ServiceRegistry;
  let bus: EventBus;

  const readTasks = (): ScheduledTask[] =>
    JSON.parse(fs.readFileSync(path.join(tmpDir, "tasks.json"), "utf-8"));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-02T10:00:00.000Z"));
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-r49-oneshot-"));
    registry = new ServiceRegistry();
    bus = new EventBus();
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("瞬态失败 → 挂阶梯且不停用；5min 后阶梯重试成功 → 停用并消耗 runAt", async () => {
    const m = new ScheduleManager(registry, bus, { dataDir: tmpDir, failureNudgeThreshold: 0 });
    let calls = 0;
    m.registerHandler("custom", async () => {
      calls++;
      if (calls === 1) throw new Error("fetch failed");
      return "ok";
    });
    await m.initialize();
    m.start();
    const runAt = new Date(Date.now() + 1000).toISOString();
    m.createTask({ name: "once-flaky", runAt, handlerType: "custom", catchUp: true, maxRetries: 0 });

    await vi.advanceTimersByTimeAsync(1100);
    expect(calls).toBe(1);
    const parked = readTasks()[0];
    expect(parked.enabled).toBe(true);
    expect(parked.runAt).toBe(runAt);
    expect(parked.unreachableRetry?.oneShotRunAt).toBe(runAt);
    expect(parked.unreachableRetry?.attemptsLeft).toBe(UNREACHABLE_RETRY_OFFSETS_MS.length);

    await vi.advanceTimersByTimeAsync(UNREACHABLE_RETRY_OFFSETS_MS[0] + 100);
    expect(calls).toBe(2);
    const done = readTasks()[0];
    expect(done.enabled).toBe(false);
    expect(done.runAt).toBeUndefined();
    expect(done.unreachableRetry).toBeUndefined();
    m.stop();
  });

  it("catchUp=false：不挂阶梯，首跑失败即终态", async () => {
    const m = new ScheduleManager(registry, bus, { dataDir: tmpDir, failureNudgeThreshold: 0 });
    let calls = 0;
    m.registerHandler("custom", async () => {
      calls++;
      throw new Error("fetch failed");
    });
    await m.initialize();
    m.start();
    m.createTask({ name: "once-no-catchup", runAt: new Date(Date.now() + 1000).toISOString(), handlerType: "custom", catchUp: false, maxRetries: 0 });
    await vi.advanceTimersByTimeAsync(1100);
    expect(calls).toBe(1);
    const t = readTasks()[0];
    expect(t.enabled).toBe(false);
    expect(t.unreachableRetry).toBeUndefined();
    m.stop();
  });

  it("★ 重启/改名不得提前重发（armOneShot 在挂有阶梯时让位给阶梯定时器）", async () => {
    const m = new ScheduleManager(registry, bus, { dataDir: tmpDir, failureNudgeThreshold: 0 });
    let calls = 0;
    m.registerHandler("custom", async () => {
      calls++;
      throw new Error("fetch failed");
    });
    await m.initialize();
    m.start();
    m.createTask({ name: "once-restart", runAt: new Date(Date.now() + 1000).toISOString(), handlerType: "custom", catchUp: true, maxRetries: 0 });
    await vi.advanceTimersByTimeAsync(1100);
    expect(calls).toBe(1);
    m.stop();

    // 重启：loadTasks 恢复挂着的阶梯
    const m2 = new ScheduleManager(registry, bus, { dataDir: tmpDir, failureNudgeThreshold: 0 });
    m2.registerHandler("custom", async () => {
      calls++;
      return "ok";
    });
    await m2.initialize();
    m2.start();
    await vi.advanceTimersByTimeAsync(200);
    expect(calls, "重启后不得以 delay=0 提前重发").toBe(1);

    // 只改名字：updateTask 重挂定时器同样不得重发
    const id = readTasks()[0].id;
    m2.updateTask(id, { name: "renamed" });
    await vi.advanceTimersByTimeAsync(200);
    expect(calls, "改名后不得提前重发").toBe(1);

    // 到 5min 阶梯时刻才重试
    await vi.advanceTimersByTimeAsync(UNREACHABLE_RETRY_OFFSETS_MS[0]);
    expect(calls).toBe(2);
    expect(readTasks()[0].enabled).toBe(false);
    m2.stop();
  });

  it("重试期间改 runAt → 旧阶梯作废（hermes 新时刻不匹配 at）", async () => {
    const m = new ScheduleManager(registry, bus, { dataDir: tmpDir, failureNudgeThreshold: 0 });
    let calls = 0;
    m.registerHandler("custom", async () => {
      calls++;
      throw new Error("fetch failed");
    });
    await m.initialize();
    m.start();
    m.createTask({ name: "once-moved", runAt: new Date(Date.now() + 1000).toISOString(), handlerType: "custom", catchUp: true, maxRetries: 0 });
    await vi.advanceTimersByTimeAsync(1100);
    expect(calls).toBe(1);
    const id = readTasks()[0].id;
    const newRunAt = new Date(Date.now() + 600_000).toISOString();
    const updated = m.updateTask(id, { runAt: newRunAt });
    expect(updated?.unreachableRetry).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(calls, "旧阶梯不得在新时刻前重发").toBe(1);
    m.stop();
  });

  it("★ 手动 run-now 不得挂阶梯也不得清阶梯（extra_fire 不占后台重放预算）", async () => {
    const m = new ScheduleManager(registry, bus, { dataDir: tmpDir, failureNudgeThreshold: 0 });
    let calls = 0;
    m.registerHandler("custom", async () => {
      calls++;
      throw new Error("fetch failed");
    });
    await m.initialize();
    m.start();
    const runAt = new Date(Date.now() + 600_000).toISOString();
    const created = m.createTask({ name: "once-manual", runAt, handlerType: "custom", catchUp: true, maxRetries: 0 });
    const id = created.id;

    // 手动 run-now 失败 → 不得挂阶梯（否则测试触发的失败会在后台重放 3 次）
    await m.executeTask(id);
    expect(calls).toBe(1);
    expect(readTasks()[0].unreachableRetry, "手动 run-now 不得挂阶梯").toBeUndefined();

    // 把 runAt 拉到眼前，让定时触发挂上阶梯
    m.updateTask(id, { runAt: new Date(Date.now() + 1000).toISOString() });
    await vi.advanceTimersByTimeAsync(1100);
    expect(calls).toBe(2);
    const armed = readTasks()[0].unreachableRetry;
    expect(armed, "定时触发失败应挂阶梯").toBeDefined();

    // 手动 run-now 也不得清掉已存在的阶梯（阶梯归定时触发所有）
    await m.executeTask(id);
    expect(calls).toBe(3);
    expect(readTasks()[0].unreachableRetry, "手动 run-now 不得清阶梯").toEqual(armed);
    await vi.advanceTimersByTimeAsync(200);
    expect(calls, "手动 run-now 不得触发阶梯重放").toBe(3);

    // 阶梯仍按 5min 时刻重试
    await vi.advanceTimersByTimeAsync(UNREACHABLE_RETRY_OFFSETS_MS[0]);
    expect(calls).toBe(4);
    m.stop();
  });

  it("★ 阶梯续期必须保留 oneShotRunAt 指纹（否则改 runAt 作废旧阶梯的保护失效）", async () => {
    const m = new ScheduleManager(registry, bus, { dataDir: tmpDir, failureNudgeThreshold: 0 });
    let calls = 0;
    m.registerHandler("custom", async () => {
      calls++;
      throw new Error("fetch failed");
    });
    await m.initialize();
    m.start();
    const runAt = new Date(Date.now() + 1000).toISOString();
    m.createTask({ name: "once-renew", runAt, handlerType: "custom", catchUp: true, maxRetries: 0 });
    await vi.advanceTimersByTimeAsync(1100);
    expect(calls).toBe(1);
    expect(readTasks()[0].unreachableRetry?.oneShotRunAt).toBe(runAt);

    // 5min 阶梯重试再次失败 → 阶梯续期（attemptsLeft 3 → 2），指纹必须仍在
    await vi.advanceTimersByTimeAsync(UNREACHABLE_RETRY_OFFSETS_MS[0] + 100);
    expect(calls).toBe(2);
    const renewed = readTasks()[0].unreachableRetry;
    expect(renewed?.oneShotRunAt, "续期阶梯必须保留 oneShotRunAt 指纹").toBe(runAt);
    expect(renewed?.attemptsLeft).toBe(2);

    // 指纹在 → 改 runAt 能作废阶梯（无指纹则旧阶梯会继续重放）
    const id = readTasks()[0].id;
    const moved = m.updateTask(id, { runAt: new Date(Date.now() + 900_000).toISOString() });
    expect(moved?.unreachableRetry, "改 runAt 必须作废阶梯").toBeUndefined();
    m.stop();
  });

  it("★ 重试 in-flight 期间用户改 runAt → 新时刻必须重新挂上（不得变成僵尸任务）", async () => {
    const m = new ScheduleManager(registry, bus, { dataDir: tmpDir, failureNudgeThreshold: 0 });
    let calls = 0;
    let id = "";
    let newRunAt = "";
    const callTimes: number[] = [];
    // 阶梯重试期间把任务改到新时刻（模拟 in-flight 时的用户重排）
    m.registerHandler("custom", async () => {
      calls++;
      callTimes.push(Date.now());
      if (calls === 2 && id) m.updateTask(id, { runAt: newRunAt });
      throw new Error("fetch failed");
    });
    await m.initialize();
    m.start();
    const runAt = new Date(Date.now() + 1000).toISOString();
    const created = m.createTask({ name: "once-inflight-move", runAt, handlerType: "custom", catchUp: true, maxRetries: 0 });
    id = created.id;
    await vi.advanceTimersByTimeAsync(1100);
    expect(calls).toBe(1);

    // 阶梯重试（5min）期间 handler 会改 runAt
    newRunAt = new Date(Date.now() + 900_000).toISOString();
    const newRunAtMs = Date.parse(newRunAt);
    await vi.advanceTimersByTimeAsync(UNREACHABLE_RETRY_OFFSETS_MS[0] + 100);
    expect(calls).toBe(2);
    const t = readTasks()[0];
    expect(t.enabled, "重排后任务不得被停用").toBe(true);
    expect(t.runAt, "重排后的新时刻必须保留").toBe(newRunAt);
    expect(t.unreachableRetry, "旧阶梯必须作废（不得续期写回旧指纹）").toBeUndefined();

    // 新时刻必须真的被挂上定时器（到点即触发）——僵尸任务的核心判据
    await vi.advanceTimersByTimeAsync(900_000 + 100);
    expect(calls, "重排后的新时刻必须触发").toBeGreaterThanOrEqual(3);
    expect(callTimes[2], "第 3 次调用必须落在重排后的新时刻").toBeGreaterThanOrEqual(newRunAtMs);
    m.stop();
  });
});
