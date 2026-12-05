/**
 * scheduler 工具面 prompt 执行接线测试（治本缺口 2）：
 * custom/agent_prompt handler 带 handlerConfig.prompt 时，到点起独立 agent 会话执行；
 * 无 prompt 的存量 custom 任务维持旧事件行为（不碰 LLM）；失败必须抛出（retry/台账记账）。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ScheduleManager, type ScheduledTask } from "@evoclaw/scheduler";
import { registerSchedulerTools } from "../src/tools/scheduler-tools";

type SchedToolHandler = (params: Record<string, unknown>) => Promise<unknown>;

/** 最小 executor stub：registerTool 捕获工具 handler；chat 是 spy。 */
const makeExecutor = (): {
  executor: { registerTool: (n: string, s: unknown, h: SchedToolHandler) => void; chat: ReturnType<typeof vi.fn> };
  chat: ReturnType<typeof vi.fn>;
} => {
  const chat = vi.fn(async (prompt: string) => ({
    reply: `did: ${prompt}`,
    tokensUsed: 10,
    duration: 1,
    permissionRequests: [],
    toolsExecuted: false,
    files: [],
  }));
  const executor = { registerTool: (_n: string, _s: unknown, _h: SchedToolHandler) => {}, chat };
  return {
    executor: executor as { registerTool: (n: string, s: unknown, h: SchedToolHandler) => void; chat: ReturnType<typeof vi.fn> },
    chat,
  };
};

describe("scheduler 工具：prompt 任务接线（custom/agent_prompt handler）", () => {
  let tmpDir: string;
  let registry: ServiceRegistry;
  let eventBus: EventBus;
  let manager: ScheduleManager;
  let chat: ReturnType<typeof vi.fn>;
  let handlerMap: Map<string, (t: ScheduledTask) => Promise<unknown>>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-tools-"));
    registry = new ServiceRegistry();
    eventBus = new EventBus();
    manager = new ScheduleManager(registry, eventBus, { dataDir: tmpDir });
    const { executor, chat: c } = makeExecutor();
    chat = c;
    // 与生产接线一致：handler（含 prompt 执行分流）挂到 ScheduleManager 上
    registerSchedulerTools(
      { ...executor, chat: c } as never,
      manager,
      {} as never,
      eventBus,
      {} as never,
      {} as never,
      registry,
    );
    handlerMap = (manager as unknown as { handlers: Map<string, (t: ScheduledTask) => Promise<unknown>> }).handlers;
  });

  afterEach(async () => {
    await manager.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("agent_prompt + prompt：起独立会话执行（session id 带任务 id，channel=scheduler）", async () => {
    const h = handlerMap.get("agent_prompt");
    expect(h, "agent_prompt handler 已注册").toBeDefined();

    const task = manager.createTask({
      name: "定时开发",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      handlerType: "agent_prompt",
      handlerConfig: { prompt: "开发一个简单的网页模板" },
    });
    const out = await h!(task);
    expect(chat).toHaveBeenCalledTimes(1);
    const [promptArg, ctx] = chat.mock.calls[0] as [string, Record<string, unknown>];
    // R19C：注入 cron 判定指令（递归门禁/失败标记/静默 token），用户 prompt 保留在后
    expect(promptArg).toContain("开发一个简单的网页模板");
    expect(promptArg).toContain("[CRON_FAILURE]");
    expect(promptArg).toContain("NEVER create or update a cron job");
    expect(String(ctx?.sessionId).startsWith(`sched-${task.id}-`)).toBe(true);
    expect(ctx?.channel).toBe("scheduler");
    expect((out as { reply?: string }).reply).toContain("开发一个简单的网页模板");
  });

  it("custom + prompt：同一执行路径（带 prompt 的 custom 任务也能跑 agent）", async () => {
    const h = handlerMap.get("custom")!;
    const task = manager.createTask({
      name: "custom-prompt",
      cronExpression: "0 0 1 1 *",
      handlerType: "custom",
      handlerConfig: { prompt: "写一首诗" },
    });
    await h(task);
    expect(chat).toHaveBeenCalledTimes(1);
    // R19C：同 agent_prompt 口径——判定指令 + 用户 prompt 保留
    expect(chat.mock.calls[0][0]).toContain("写一首诗");
  });

  it("custom 无 prompt：维持旧事件行为，不碰 LLM（存量任务零变化）", async () => {
    chat.mockClear();
    const h = handlerMap.get("custom")!;
    const task = manager.createTask({
      name: "weekly-retro",
      cronExpression: "0 18 * * 0",
      handlerType: "custom",
      handlerConfig: {},
    });
    await h(task);
    expect(chat).not.toHaveBeenCalled();
  });

  it("agent_prompt 缺 prompt：报错（fail-closed，不静默空转）", async () => {
    const h = handlerMap.get("agent_prompt")!;
    const task = manager.createTask({
      name: "no-prompt",
      cronExpression: "0 0 1 1 *",
      handlerType: "agent_prompt",
      handlerConfig: {},
    });
    await expect(h(task)).rejects.toThrow(/prompt/);
  });

  it("agent_prompt 失败（LLM 抛错）：handler 抛出 → 失败台账/重试可记账", async () => {
    chat.mockRejectedValueOnce(new Error("llm down"));
    const h = handlerMap.get("agent_prompt")!;
    const task = manager.createTask({
      name: "fail",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      handlerType: "agent_prompt",
      handlerConfig: { prompt: "x" },
    });
    await expect(h(task)).rejects.toThrow("llm down");
  });
});
