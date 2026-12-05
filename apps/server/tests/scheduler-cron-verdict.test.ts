/**
 * R19C cron 判定族测试：
 *  - runPromptTask：[CRON_FAILURE] 首行 → handler 抛出（ScheduleManager 走失败台账）；
 *    [SILENT] 回复 → 返回 silent 标记（学习闭环据此跳过）；正常回复 → 原样返回。
 *  - ScheduleManager：[CRON_FAILURE] 抛错短路重试环（不烧 maxRetries）。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ScheduleManager, type ScheduledTask } from "@evoclaw/scheduler";
import { registerSchedulerTools } from "../src/tools/scheduler-tools";

type SchedToolHandler = (params: Record<string, unknown>) => Promise<unknown>;

const makeExecutor = (chatImpl: (prompt: string) => Promise<unknown>): {
  executor: { registerTool: (n: string, s: unknown, h: SchedToolHandler) => void; chat: (p: string, c?: Record<string, unknown>) => Promise<unknown> };
  chat: (p: string, c?: Record<string, unknown>) => Promise<unknown>;
} => {
  const chat = (async (prompt: string) => chatImpl(prompt)) as typeof chatImpl extends (p: infer P) => infer R ? (p: P) => R : never;
  const executor = {
    registerTool: (_n: string, _s: unknown, _h: SchedToolHandler) => {},
    chat,
  };
  return { executor, chat };
};

describe("R19C：agent_prompt 判定族", () => {
  let tmpDir: string;
  let registry: ServiceRegistry;
  let eventBus: EventBus;
  let manager: ScheduleManager;
  let handlerMap: Map<string, (t: ScheduledTask) => Promise<unknown>>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-cron-verdict-"));
    registry = new ServiceRegistry();
    eventBus = new EventBus();
    manager = new ScheduleManager(registry, eventBus, { dataDir: tmpDir });
  });

  afterEach(async () => {
    await manager.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const registerWith = (chatImpl: (prompt: string) => Promise<unknown>): void => {
    const { executor } = makeExecutor(chatImpl);
    registerSchedulerTools(
      executor as never,
      manager,
      {} as never,
      eventBus,
      {} as never,
      {} as never,
      registry,
    );
    handlerMap = (manager as unknown as { handlers: Map<string, (t: ScheduledTask) => Promise<unknown>> }).handlers;
  };

  it("[CRON_FAILURE] 独占首行 → handler 抛出（走失败台账/事件），证据保留在消息里", async () => {
    registerWith(async (prompt) => ({
      // hermes 规则：marker 必须独占首行（句中提及不算）——测试载荷同口径
      reply: `[CRON_FAILURE]\n子代理调用全部被护栏拒绝，任务未完成（prompt: ${prompt.slice(0, 32)}）`,
      tokensUsed: 5,
      duration: 1,
      permissionRequests: [],
      toolsExecuted: true,
    }));
    const h = handlerMap.get("agent_prompt")!;
    const task = manager.createTask({
      name: "cron-fail",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      handlerType: "agent_prompt",
      handlerConfig: { prompt: "跑一个会失败的任务" },
    });
    await expect(h(task)).rejects.toThrow(/\[CRON_FAILURE\]/);
    await expect(h(task)).rejects.toThrow("子代理调用全部被护栏拒绝");
  });

  it("非首行提及 [CRON_FAILURE] 不算判定（句中提及照常成功返回）", async () => {
    registerWith(async () => ({
      reply: "任务完成。备注：若下次失败请输出 [CRON_FAILURE] 标记。",
      tokensUsed: 5, duration: 1, permissionRequests: [], toolsExecuted: true,
    }));
    const h = handlerMap.get("agent_prompt")!;
    const task = manager.createTask({
      name: "mid-mention",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      handlerType: "agent_prompt",
      handlerConfig: { prompt: "x" },
    });
    const out = await h(task);
    expect((out as { reply?: string }).reply).toContain("任务完成");
  });

  it("[SILENT] 静默 tick → 返回 silent 标记（学习闭环据此跳过）", async () => {
    registerWith(async () => ({
      reply: "[SILENT]",
      tokensUsed: 2, duration: 1, permissionRequests: [], toolsExecuted: false,
    }));
    const h = handlerMap.get("agent_prompt")!;
    const task = manager.createTask({
      name: "silent-tick",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      handlerType: "agent_prompt",
      handlerConfig: { prompt: "检查有无新动态" },
    });
    const out = await h(task);
    expect((out as { silent?: boolean }).silent).toBe(true);
  });

  it("正常回复 → 无 silent 标记", async () => {
    registerWith(async () => ({
      reply: "今日简报：3 条新动态",
      tokensUsed: 5, duration: 1, permissionRequests: [], toolsExecuted: false,
    }));
    const h = handlerMap.get("agent_prompt")!;
    const task = manager.createTask({
      name: "normal",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      handlerType: "agent_prompt",
      handlerConfig: { prompt: "x" },
    });
    const out = await h(task);
    expect((out as { silent?: boolean }).silent).toBeUndefined();
  });
});

describe("R19C：ScheduleManager 对 [CRON_FAILURE] 的短路（不烧重试环）", () => {
  let tmpDir: string;
  let registry: ServiceRegistry;
  let eventBus: EventBus;
  let manager: ScheduleManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-cron-shortcircuit-"));
    registry = new ServiceRegistry();
    eventBus = new EventBus();
    manager = new ScheduleManager(registry, eventBus, { dataDir: tmpDir });
  });

  afterEach(async () => {
    await manager.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("agent 明示失败（[CRON_FAILURE] 前缀）→ 首次尝试即跳出重试环，终态 failed", async () => {
    const calls = { n: 0 };
    manager.registerHandler("agent_prompt", async () => {
      calls.n++;
      throw new Error("[CRON_FAILURE] 任务验证失败：断言 2/3 未通过");
    });
    const task = manager.createTask({
      name: "shortcircuit",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      handlerType: "agent_prompt",
      handlerConfig: { prompt: "x" },
      maxRetries: 3,
    });
    const result = await manager.executeTask(task.id);
    expect(result.success).toBe(false);
    expect(result.error).toContain("[CRON_FAILURE]");
    // 明示失败是终局裁决：只尝试 1 次（不烧 maxRetries=3 的重试环）
    expect(calls.n).toBe(1);
  });

  it("普通失败（无 [CRON_FAILURE] 前缀）→ 仍按 maxRetries 重试（行为不变）", async () => {
    const calls = { n: 0 };
    manager.registerHandler("agent_prompt", async () => {
      calls.n++;
      throw new Error("ECONNREFUSED");
    });
    const task = manager.createTask({
      name: "plain-fail",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      handlerType: "agent_prompt",
      handlerConfig: { prompt: "x" },
      maxRetries: 2,
      retryDelayMs: 0,
    });
    const result = await manager.executeTask(task.id);
    expect(result.success).toBe(false);
    // 瞬态/普通失败照旧重试 1 + 2 = 3 次
    expect(calls.n).toBe(3);
  });
});
