/**
 * R25（对标 hermes parse_schedule）：scheduler 复合工具的 NL schedule 参数接线测试。
 * 模型把自然语言原话原样传给 schedule，服务端解析落回既有原语：
 *  周期 → cronExpression；一次性延迟 → runAt（delayMs 服务端算）；一次性定点 → runAt。
 * 显式原语（cronExpression/runAt/delayMs）优先，schedule 补位；repeatCount 周期任务生效、
 * 一次性任务忽略。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ScheduleManager, type ScheduledTask } from "@evoclaw/scheduler";
import { registerSchedulerTools } from "../src/tools/scheduler-tools";

type SchedToolHandler = (params: Record<string, unknown>) => Promise<unknown>;

/** 最小 executor stub：registerTool 经闭包捕获工具 handler 与 spec（注册后读取）。 */
const makeExecutor = (): {
  executor: { registerTool: (n: string, s: Record<string, unknown>, h: SchedToolHandler) => void; chat: ReturnType<typeof vi.fn> };
  tool: () => SchedToolHandler;
  spec: () => Record<string, unknown>;
} => {
  const captured: { tool: SchedToolHandler; spec: Record<string, unknown> } = {
    tool: () => Promise.resolve({}),
    spec: {},
  };
  const executor = {
    registerTool: (_n: string, s: Record<string, unknown>, h: SchedToolHandler) => {
      captured.tool = h;
      captured.spec = s;
    },
    chat: vi.fn(),
  };
  return {
    executor,
    tool: () => captured.tool,
    spec: () => captured.spec,
  };
};

describe("scheduler 工具：NL schedule 参数（R25，hermes parse_schedule 对齐）", () => {
  let tmpDir: string;
  let registry: ServiceRegistry;
  let eventBus: EventBus;
  let manager: ScheduleManager;
  let tool: SchedToolHandler;
  let spec: Record<string, unknown>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-nl-"));
    registry = new ServiceRegistry();
    eventBus = new EventBus();
    manager = new ScheduleManager(registry, eventBus, { dataDir: tmpDir });
    const { executor, tool: getTool, spec: getSpec } = makeExecutor();
    registerSchedulerTools(
      executor as never,
      manager,
      {} as never,
      eventBus,
      {} as never,
      {} as never,
      registry,
    );
    // tool/spec 由 registerTool 捕获——注册后读取
    tool = getTool();
    spec = getSpec();
  });

  afterEach(async () => {
    await manager.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("工具 schema 暴露 schedule / repeatCount 参数（create / update 可传）", () => {
    const params = spec.parameters as Record<string, { description?: string }>;
    expect(params.schedule, "schedule 参数已注册").toBeDefined();
    expect(params.schedule.description).toContain("不要手算");
    expect(params.repeatCount, "repeatCount 参数已注册").toBeDefined();
  });

  it("周期：schedule=「每周一上午9点」→ cronExpression 0 9 * * 1（模型原话直传）", async () => {
    const out = (await tool({
      action: "create",
      name: "nl-weekly",
      schedule: "每周一上午9点",
      handlerType: "custom",
      handlerConfig: "{}",
    })) as Record<string, unknown>;
    expect(out.success, JSON.stringify(out)).toBe(true);
    const task = manager.getTask(String(out.taskId))!;
    expect(task.cronExpression).toBe("0 9 * * 1");
    expect(task.runAt).toBeUndefined();
  });

  it("一次性延迟：schedule=「30秒后」→ 服务端算 runAt（≈now+30s，oneShot，sub-minute 精确到秒）", async () => {
    const t0 = Date.now();
    const out = (await tool({
      action: "create",
      name: "nl-delay",
      schedule: "30秒后",
      handlerType: "custom",
      handlerConfig: "{}",
    })) as Record<string, unknown>;
    expect(out.success, JSON.stringify(out)).toBe(true);
    expect(out.oneShot).toBe(true);
    const task = manager.getTask(String(out.taskId))!;
    expect(task.runAt, "runAt 已落盘").toBeTruthy();
    const delta = Date.parse(task.runAt!) - t0;
    expect(delta).toBeGreaterThan(25_000);
    expect(delta).toBeLessThan(45_000);
  });

  it("一次性延迟：schedule=「30分钟后」→ 30 分钟（中文量词「分钟」= m，非秒）", async () => {
    const t0 = Date.now();
    const out = (await tool({
      action: "create",
      name: "nl-delay-min",
      schedule: "30分钟后",
      handlerType: "custom",
      handlerConfig: "{}",
    })) as Record<string, unknown>;
    expect(out.success, JSON.stringify(out)).toBe(true);
    const task = manager.getTask(String(out.taskId))!;
    const delta = Date.parse(task.runAt!) - t0;
    expect(delta).toBeGreaterThan(25 * 60_000);
    expect(delta).toBeLessThan(35 * 60_000);
  });

  it("一次性定点：schedule=「明天上午9点半」→ runAt = 明天 09:30（任务时区墙上钟）", async () => {
    const out = (await tool({
      action: "create",
      name: "nl-tomorrow",
      schedule: "明天上午9点半",
      handlerType: "email_check",
      handlerConfig: "{}",
    })) as Record<string, unknown>;
    expect(out.success, JSON.stringify(out)).toBe(true);
    const task = manager.getTask(String(out.taskId))!;
    expect(out.oneShot).toBe(true);
    // 解析器 naive 墙上钟按 EVOCLAW_TIMEZONE / Asia/Shanghai 钉死——用同一回落链取墙上钟核对
    const zone = process.env.EVOCLAW_TIMEZONE || "Asia/Shanghai";
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date(task.runAt!));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const nowParts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date());
    const nowDay = Date.UTC(get("year"), get("month") - 1, get("day"));
    const todayDay = Date.UTC(
      Number(nowParts.find((p) => p.type === "year")?.value),
      Number(nowParts.find((p) => p.type === "month")?.value) - 1,
      Number(nowParts.find((p) => p.type === "day")?.value),
    );
    expect(nowDay).toBe(todayDay + 86_400_000); // 明天
    expect(task.cronExpression).toBe("");
  });

  it("周期 + repeatCount=3（「每周提醒 3 次就停」）→ 预算落盘、计数 0", async () => {
    const out = (await tool({
      action: "create",
      name: "nl-repeat",
      schedule: "每周一上午9点",
      repeatCount: 3,
      handlerType: "custom",
      handlerConfig: "{}",
    })) as Record<string, unknown>;
    expect(out.success, JSON.stringify(out)).toBe(true);
    const task = manager.getTask(String(out.taskId))!;
    expect(task.repeatCount).toBe(3);
    expect(task.repeatCompleted).toBe(0);
  });

  it("一次性任务给 repeatCount → 忽略（天然一次，不落盘）", async () => {
    const out = (await tool({
      action: "create",
      name: "nl-once-rc",
      schedule: "30分钟后",
      repeatCount: 5,
      handlerType: "custom",
      handlerConfig: "{}",
    })) as Record<string, unknown>;
    expect(out.success, JSON.stringify(out)).toBe(true);
    const task = manager.getTask(String(out.taskId))!;
    expect(task.repeatCount).toBeUndefined();
  });

  it("显式原语优先：cronExpression + schedule 同传 → 按 cronExpression 建（schedule 不介入）", async () => {
    const out = (await tool({
      action: "create",
      name: "nl-explicit",
      schedule: "每周一上午9点",
      cronExpression: "0 9 * * *",
      handlerType: "custom",
      handlerConfig: "{}",
    })) as Record<string, unknown>;
    expect(out.success, JSON.stringify(out)).toBe(true);
    const task = manager.getTask(String(out.taskId))!;
    expect(task.cronExpression).toBe("0 9 * * *");
  });

  it("schedule 非法（硬凑不出的间隔）→ 报错并给出替代原语提示（fail-closed）", async () => {
    const out = (await tool({
      action: "create",
      name: "nl-bad",
      schedule: "每 45 分钟",
      handlerType: "custom",
      handlerConfig: "{}",
    })) as Record<string, unknown>;
    expect(out.success).toBe(false);
    expect(String(out.error)).toContain("schedule 解析失败");
    expect(manager.listTasks()).toHaveLength(0);
  });

  it("update：repeatCount=5 改动 → 计数重置（hermes re-arm 语义）", async () => {
    const created = (await tool({
      action: "create",
      name: "nl-update",
      schedule: "每天上午9点",
      repeatCount: 1,
      handlerType: "custom",
      handlerConfig: "{}",
    })) as Record<string, unknown>;
    const taskId = String(created.taskId);
    manager.updateTask(taskId, {}); // no-op 保持任务
    // 消耗一次预算
    await manager.triggerScheduled(taskId);
    expect(manager.getTask(taskId)!.repeatCompleted).toBe(1);
    expect(manager.getTask(taskId)!.enabled).toBe(false); // 预算 1 耗尽 → 终态停用

    const out = (await tool({
      action: "update",
      taskId,
      repeatCount: 5,
    })) as Record<string, unknown>;
    expect(out.success, JSON.stringify(out)).toBe(true);
    const task = manager.getTask(taskId)!;
    expect(task.repeatCount).toBe(5);
    expect(task.repeatCompleted).toBe(0);
  });

  it("update + 自然语言 schedule（R28）：「改成每周三上午9点」真的改排程", async () => {
    const created = (await tool({
      action: "create", name: "nl-update-schedule", schedule: "每天上午9点", handlerType: "custom",
    })) as Record<string, unknown>;
    const taskId = String(created.taskId);
    expect(manager.getTask(taskId)!.cronExpression).toBe("0 9 * * *");

    const out = (await tool({ action: "update", taskId, schedule: "每周三上午9点" })) as Record<string, unknown>;
    expect(out.success, JSON.stringify(out)).toBe(true);
    expect(manager.getTask(taskId)!.cronExpression).toBe("0 9 * * 3");

    // 显式 cronExpression 优先于 schedule
    await tool({ action: "update", taskId, schedule: "每周五上午9点", cronExpression: "0 10 * * *" });
    expect(manager.getTask(taskId)!.cronExpression).toBe("0 10 * * *");

    // 非法 schedule fail-closed，不静默成功
    const bad = (await tool({ action: "update", taskId, schedule: "每 45 分钟" })) as Record<string, unknown>;
    expect(bad.success).toBe(false);
    expect(String(bad.error)).toContain("schedule 解析失败");
    expect(manager.getTask(taskId)!.cronExpression).toBe("0 10 * * *");
  });
});
