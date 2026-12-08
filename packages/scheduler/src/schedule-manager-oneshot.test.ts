/**
 * 一次性任务原语（runAt/delayMs 治本）测试：
 * 「20 秒后做 X」不再被硬凑成周期任务 + sleep——到点触发一次后自动停用。
 *
 * R23A 增量：naive（无偏移）runAt 按任务时区解释（对齐 hermes 480722fe98d
 * jobs_time.zone_for_job），落盘钉死为绝对 Z 形，重启重挂不再二次解释。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ScheduleManager, resolveOneShotRunAtMs, type ScheduledTask } from "./schedule-manager";

describe("resolveOneShotRunAtMs（R23A：naive 一次性戳按任务时区解释）", () => {
  const savedTz = process.env.EVOCLAW_TIMEZONE;
  afterEach(() => {
    if (savedTz === undefined) delete process.env.EVOCLAW_TIMEZONE;
    else process.env.EVOCLAW_TIMEZONE = savedTz;
  });

  it("绝对戳（Z 尾）不受时区影响", () => {
    const ms = resolveOneShotRunAtMs("2026-12-04T09:00:00Z", "Asia/Hong_Kong");
    expect(ms).toBe(Date.parse("2026-12-04T09:00:00Z"));
  });

  it("显式 ±偏移戳原样 parse", () => {
    expect(resolveOneShotRunAtMs("2026-12-04T09:00:00+08:00", "America/Los_Angeles")).toBe(
      Date.parse("2026-12-04T09:00:00+08:00"),
    );
  });

  it("naive 戳按指定时区解释（HK +08，冬令 UTC+8）", () => {
    expect(resolveOneShotRunAtMs("2026-12-04T09:00:00", "Asia/Hong_Kong")).toBe(
      Date.parse("2026-12-04T01:00:00Z"),
    );
    expect(resolveOneShotRunAtMs("2026-12-04T09:00:00", "America/Los_Angeles")).toBe(
      Date.parse("2026-12-04T17:00:00Z"), // PST = UTC-8
    );
  });

  it("naive 戳回落链：无 task 时区 → EVOCLAW_TIMEZONE → Asia/Shanghai", () => {
    const shanghai = resolveOneShotRunAtMs("2026-12-04T09:00:00");
    expect(shanghai).toBe(Date.parse("2026-12-04T01:00:00Z")); // 默认 Asia/Shanghai +08
    process.env.EVOCLAW_TIMEZONE = "America/New_York";
    const ny = resolveOneShotRunAtMs("2026-12-04T09:00:00");
    expect(ny).toBe(Date.parse("2026-12-04T14:00:00Z")); // EST = UTC-5
  });

  it("DST 边界收敛：naive 02:30 在跳过该墙上钟的时区仍给出确定时刻", () => {
    // 2026-03-08 美国春季拨钟：02:00–03:00 墙上钟不存在（gap）
    // 单偏移求值在 gap 处 = 按后段偏移平移（ZonedDateTime gap-shift）→ 03:30 EDT = 07:30Z
    const ms = resolveOneShotRunAtMs("2026-03-08T02:30:00", "America/New_York");
    expect(Number.isFinite(ms)).toBe(true);
    expect(ms).toBe(Date.parse("2026-03-08T07:30:00Z"));
  });

  it("fall-back 歧义墙上钟取较早一次（fold=0）", () => {
    // 2026-11-01 美国秋季拨钟：01:30 墙上钟出现两次（05:30Z EDT 与 06:30Z EST）
    // 单偏移求值在 fall-back 处收敛到较早一次 → 05:30Z
    const ms = resolveOneShotRunAtMs("2026-11-01T01:30:00", "America/New_York");
    expect(ms).toBe(Date.parse("2026-11-01T05:30:00Z"));
  });

  it("不可解析输入返回 NaN", () => {
    expect(Number.isNaN(resolveOneShotRunAtMs("not-a-date"))).toBe(true);
  });
});

describe("ScheduleManager 一次性任务 runAt 时区落盘（R23A）", () => {
  let tmpDir: string;
  let registry: ServiceRegistry;
  let eventBus: EventBus;

  const tasksFile = (): string => path.join(tmpDir, "tasks.json");

  const readTasks = (): ScheduledTask[] =>
    JSON.parse(fs.readFileSync(tasksFile(), "utf-8")) as ScheduledTask[];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-oneshot-"));
    registry = new ServiceRegistry();
    eventBus = new EventBus();
  });

  it("naive runAt + task.timezone：落盘钉死为 Z 形（重启重挂不二次解释）", () => {
    const m = new ScheduleManager(registry, eventBus, { dataDir: tmpDir });
    const task = m.createTask({
      name: "tz-once",
      runAt: "2026-12-04T09:00:00",
      timezone: "Asia/Hong_Kong",
      handlerType: "custom",
    });
    expect(task.runAt).toBe("2026-12-04T01:00:00.000Z");
    expect(task.nextRun?.toISOString()).toBe("2026-12-04T01:00:00.000Z");
    expect(readTasks()[0].runAt).toBe("2026-12-04T01:00:00.000Z");
  });

  it("绝对 runAt 原样落盘（Z 形不变形）", () => {
    const m = new ScheduleManager(registry, eventBus, { dataDir: tmpDir });
    const abs = "2026-12-04T09:00:00Z";
    const task = m.createTask({ name: "abs-once", runAt: abs, handlerType: "custom" });
    expect(task.runAt).toBe("2026-12-04T09:00:00.000Z");
  });

  it("updateTask naive runAt 按「本次有效时区」钉死落盘", () => {
    const m = new ScheduleManager(registry, eventBus, { dataDir: tmpDir });
    m.createTask({ name: "rec", cronExpression: "0 0 1 1 *", handlerType: "custom" });
    const task = m.listTasks()[0]!;
    const updated = m.updateTask(task.id, {
      runAt: "2026-12-04T09:00:00",
      timezone: "America/Los_Angeles",
    })!;
    expect(updated.runAt).toBe("2026-12-04T17:00:00.000Z");
    // 落盘即 Z 形，重启读盘不再解释
    expect(readTasks()[0].runAt).toBe("2026-12-04T17:00:00.000Z");
  });
});

describe("ScheduleManager 一次性任务（runAt 原语）", () => {
  let tmpDir: string;
  let manager: ScheduleManager | null = null;
  let registry: ServiceRegistry;
  let eventBus: EventBus;

  const tasksFile = (): string => path.join(tmpDir, "tasks.json");

  const readTasks = (): ScheduledTask[] =>
    JSON.parse(fs.readFileSync(tasksFile(), "utf-8")) as ScheduledTask[];

  const writeTask = (task: Partial<ScheduledTask> & Pick<ScheduledTask, "id">): void => {
    const base: ScheduledTask = {
      name: task.name ?? "oneshot task",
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-oneshot-"));
    registry = new ServiceRegistry();
    eventBus = new EventBus();
    manager = null;
  });

  afterEach(async () => {
    await manager?.stop();
    manager = null;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("createTask 给 runAt 无需 cronExpression（存 ''），nextRun = runAt", () => {
    const m = new ScheduleManager(registry, eventBus, { dataDir: tmpDir });
    const runAt = new Date(Date.now() + 20_000).toISOString();
    const task = m.createTask({
      name: "20秒后开发网页模板",
      runAt,
      handlerType: "agent_prompt",
      handlerConfig: { prompt: "开发一个简单的网页模板" },
    });
    expect(task.cronExpression).toBe("");
    expect(task.runAt).toBe(runAt);
    expect(task.nextRun?.toISOString()).toBe(runAt);
    // 周期任务仍要求合法表达式
    expect(() => m.createTask({ name: "x", handlerType: "custom" })).toThrow(/Invalid cron/);
    expect(() => m.createTask({ name: "x", cronExpression: "0 0 1 1 *", runAt: "not-a-date", handlerType: "custom" })).toThrow(/Invalid runAt/);
  });

  it("runAt 在未来：到点触发一次后自动停用", async () => {
    const m = await makeManager();
    m.registerHandler("agent_prompt", async () => {});
    m.start();

    const runAt = new Date(Date.now() + 150).toISOString();
    const created = m.createTask({ name: "soon-once", runAt, handlerType: "agent_prompt", handlerConfig: {} });
    expect(created.runAt).toBe(runAt);

    await vi.waitFor(() => {
      const t = m.getTask(created.id)!;
      expect(t.runCount).toBe(1);
      expect(t.enabled).toBe(false); // 一次性：跑完自禁用
    }, { timeout: 5_000 });

    // 不再排程：nextRun 为 undefined、无 cron job 悬挂
    const t = m.getTask(created.id)!;
    expect(t.nextRun).toBeUndefined();
  });

  it("runAt 在过去：start() 恢复后立即补跑一次（错过的「20 秒后」不丢）", async () => {
    const past = new Date(Date.now() - 5_000).toISOString();
    writeTask({
      id: "past-once",
      cronExpression: "",
      runAt: past,
      handlerType: "agent_prompt",
    });

    const m = await makeManager();
    const handler = vi.fn(async () => {});
    m.registerHandler("agent_prompt", handler);
    m.start();

    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    expect(readTasks()[0].enabled).toBe(false);
  });

  it("已停用的一次性任务不触发", async () => {
    const future = new Date(Date.now() + 200).toISOString();
    writeTask({
      id: "disabled-once",
      cronExpression: "",
      runAt: future,
      enabled: false,
      handlerType: "agent_prompt",
    });

    const m = await makeManager();
    const handler = vi.fn(async () => {});
    m.registerHandler("agent_prompt", handler);
    m.start();
    await new Promise((r) => setTimeout(r, 400));
    expect(handler).not.toHaveBeenCalled();
  });

  it("updateTask 改 runAt 重排；deleteTask 清定时器不泄漏触发", async () => {
    const m = await makeManager();
    m.registerHandler("agent_prompt", async () => {});
    m.start();

    let created = m.createTask({
      name: "resched",
      runAt: new Date(Date.now() + 50).toISOString(),
      handlerType: "agent_prompt",
      handlerConfig: {},
    });
    // 改到 1s 后——原 50ms 的定时器必须被清掉
    created = m.updateTask(created.id, {
      runAt: new Date(Date.now() + 1_000).toISOString(),
    })!;
    expect(created.runAt).toBeTypeOf("string");

    const handler = vi.fn(async () => {});
    m.registerHandler("agent_prompt", handler);
    await new Promise((r) => setTimeout(r, 300));
    expect(handler).not.toHaveBeenCalled(); // 原 50ms 未误触发

    m.deleteTask(created.id);
    await new Promise((r) => setTimeout(r, 900));
    expect(handler).not.toHaveBeenCalled(); // 删除后 1s 定时器也不触发
  });

  it("loadTasks 恢复 runAt 字段（跨重启存活）", async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    writeTask({
      id: "restart-once",
      cronExpression: "",
      runAt: future,
      handlerType: "agent_prompt",
    });
    const m = await makeManager();
    expect(m.getTask("restart-once")?.runAt).toBe(future);
  });
});
