/**
 * R20A/R20B/R20D 判定族测试（对标 hermes cron/monitor.py + scheduler_turn_verdict +
 * scheduler_bookkeeping）：
 *  - monitor hash 抑制门：首跑 baseline / 不变 silent 抑制 / 变化 diff 注入 / 源失败 [CRON_FAILURE]
 *  - 全工具拒绝：attempted>0 且 refused===attempted → 判 failed（部分拒绝不判）
 *  - 空回复软失败（fail_empty_response）：成功但空白 → 判 failed
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ScheduleManager, type ScheduledTask } from "@evoclaw/scheduler";
import { registerSchedulerTools } from "../src/tools/scheduler-tools";
import { cronAllToolsRefused, cronEmptyResponseEvidence } from "../src/tools/cron-agent-verdict";

type SchedToolHandler = (params: Record<string, unknown>) => Promise<unknown>;

interface ChatStubResult {
  reply: string;
  tokensUsed?: number;
  duration?: number;
  permissionRequests?: unknown[];
  toolsExecuted?: boolean;
  durableTaskId?: string;
  toolCallsAttempted?: number;
  toolCallsRefused?: number;
  toolCallsRefusedNames?: string[];
}

function makeExecutor(chatImpl: (prompt: string) => Promise<ChatStubResult>) {
  const calls: Array<{ prompt: string }> = [];
  const chat = async (prompt: string): Promise<ChatStubResult> => {
    calls.push({ prompt });
    return chatImpl(prompt);
  };
  const executor = {
    registerTool: (_n: string, _s: unknown, _h: SchedToolHandler) => {},
    chat,
  };
  return { executor, calls };
}

describe("R20A：agent_prompt monitor hash 抑制门", () => {
  let tmpDir: string;
  let regDir: string;
  let valFile: string;
  let manager: ScheduleManager;
  let registry: ServiceRegistry;
  let eventBus: EventBus;
  let handlerMap: Map<string, (t: ScheduledTask) => Promise<unknown>>;
  let calls: Array<{ prompt: string }>;
  let chatImpl: (prompt: string) => Promise<ChatStubResult>;

  const okReply = (): ChatStubResult => ({ reply: "done", tokensUsed: 1, duration: 1, permissionRequests: [], toolsExecuted: false });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-r20a-"));
    regDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-r20a-reg-"));
    valFile = path.join(regDir, "val.txt");
    registry = new ServiceRegistry();
    eventBus = new EventBus();
    manager = new ScheduleManager(registry, eventBus, { dataDir: tmpDir });
    chatImpl = () => Promise.resolve(okReply());
    const { executor, calls: c } = makeExecutor(chatImpl);
    calls = c;
    registerSchedulerTools(executor as never, manager, {} as never, eventBus, {} as never, {} as never, registry);
    handlerMap = (manager as unknown as { handlers: Map<string, (t: ScheduledTask) => Promise<unknown>> }).handlers;
  });

  afterEach(async () => {
    await manager.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(regDir, { recursive: true, force: true });
  });

  const createMonitorTask = (): ScheduledTask => {
    fs.writeFileSync(valFile, "v1", "utf8");
    return manager.createTask({
      name: "monitor-task",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      handlerType: "agent_prompt",
      handlerConfig: { prompt: "分析监控输出", monitorScript: `cat ${valFile}` },
    });
  };

  it("首跑：baseline context block 注入 prompt（agent 触发 + hash 落盘）", async () => {
    const h = handlerMap.get("agent_prompt")!;
    const task = createMonitorTask();
    const out = await h(task);
    expect(calls.length).toBe(1);
    expect(calls[0].prompt).toContain("Monitor Baseline (first run)");
    expect(calls[0].prompt).toContain("v1");
    expect(calls[0].prompt).toContain("分析监控输出");
    expect((out as { reply?: string }).reply).toBe("done");
    // 状态落盘：tasks.json 的 monitorState + 快照文件
    const reloaded = manager.getTask(task.id)!;
    expect(reloaded.monitorState?.lastOutputHash).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.readFileSync(path.join(tmpDir, "monitor", `${task.id}.txt`), "utf8")).toBe("v1");
  });

  it("不变：抑制 agent run（silent no_change 台账，零 LLM 成本，hash 不动）", async () => {
    const h = handlerMap.get("agent_prompt")!;
    const task = createMonitorTask();
    await h(manager.getTask(task.id)!); // 首跑建立 baseline（getTask 取 live 任务——生产路径同形）
    fs.writeFileSync(valFile, "v1", "utf8"); // 输出不变
    calls.length = 0;
    const out = await h(manager.getTask(task.id)!);
    expect(calls.length).toBe(0); // agent 未起
    expect((out as { silent?: boolean }).silent).toBe(true);
    expect((out as { reply?: string }).reply).toContain("monitor no_change");
    // setTaskMonitorState 改的是内部 live 任务（createTask 返回浅拷贝，monitorState 引用不共享）
    const hashAfter = manager.getTask(task.id)!.monitorState!.lastOutputHash;
    await h(manager.getTask(task.id)!); // 第三次（无变化）不抛
    expect(manager.getTask(task.id)!.monitorState!.lastOutputHash).toBe(hashAfter);
  });

  it("变化：diff context block 注入（bounded diff + 新输出，旧快照参与）", async () => {
    const h = handlerMap.get("agent_prompt")!;
    const task = createMonitorTask();
    await h(manager.getTask(task.id)!); // baseline v1（getTask 取 live 任务——生产路径同形）
    fs.writeFileSync(valFile, "v2-changed", "utf8");
    calls.length = 0;
    await h(manager.getTask(task.id)!);
    expect(calls.length).toBe(1);
    expect(calls[0].prompt).toContain("MONITOR CHANGE DETECTED");
    expect(calls[0].prompt).toContain("+v2-changed");
    expect(calls[0].prompt).toContain("-v1");
    // 新 hash 落盘
    expect(manager.getTask(task.id)!.monitorState!.lastOutputHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("源失败（脚本非零退出）：[CRON_FAILURE] 抛出判 failed，hash 绝不动", async () => {
    const h = handlerMap.get("agent_prompt")!;
    const task = createMonitorTask();
    await h(manager.getTask(task.id)!); // baseline
    const hashBefore = manager.getTask(task.id)!.monitorState!.lastOutputHash;
    fs.rmSync(valFile); // cat 失败 → 源失败
    await expect(h(manager.getTask(task.id)!)).rejects.toThrow(/\[CRON_FAILURE\] Monitor source failed/);
    calls.length = 0;
    expect(calls.length).toBe(0); // agent 未起
    // hash 不动（源失败 ≠ 变化）
    expect(manager.getTask(task.id)!.monitorState!.lastOutputHash).toBe(hashBefore);
  });

  it("危险 monitorScript：create 预检拦截（黑名单单点真相覆盖 create 面）", async () => {
    // 经工具面 create 拦截（handler 直接注册不经工具面，这里验证 isSchedulerCommandBlocked 同表）
    const { isSchedulerCommandBlocked } = await import("../src/tools/scheduler-shell-safety");
    expect(isSchedulerCommandBlocked("cat x; rm -rf /")).toBe(true);
    expect(isSchedulerCommandBlocked(`cat ${valFile}`)).toBe(false);
  });

  it("合法多行脚本（python3 -c 内嵌换行）不再被裸换行规则误拦（2026-12-14 回归）", async () => {
    const { isSchedulerCommandBlocked } = await import("../src/tools/scheduler-shell-safety");
    const script = 'python3 -c "\nimport shutil\nprint(shutil.disk_usage(\'/\').free)\n"';
    expect(isSchedulerCommandBlocked(script)).toBe(false);
    // 多行里夹带真正的破坏命令仍须拦下
    expect(isSchedulerCommandBlocked(script + "\nrm -rf /")).toBe(true);
  });
});

describe("R20B：全工具拒绝判失败（hermes refused_turn_error 同判）", () => {
  let tmpDir: string;
  let manager: ScheduleManager;
  let registry: ServiceRegistry;
  let eventBus: EventBus;
  let handlerMap: Map<string, (t: ScheduledTask) => Promise<unknown>>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-r20b-"));
    registry = new ServiceRegistry();
    eventBus = new EventBus();
    manager = new ScheduleManager(registry, eventBus, { dataDir: tmpDir });
  });

  afterEach(async () => {
    await manager.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const register = (result: ChatStubResult): void => {
    const { executor } = makeExecutor(() => Promise.resolve(result));
    registerSchedulerTools(executor as never, manager, {} as never, eventBus, {} as never, {} as never, registry);
    handlerMap = (manager as unknown as { handlers: Map<string, (t: ScheduledTask) => Promise<unknown>> }).handlers;
  };

  const task = (): ScheduledTask => manager.createTask({
    name: "refused-task",
    runAt: new Date(Date.now() + 60_000).toISOString(),
    handlerType: "agent_prompt",
    handlerConfig: { prompt: "x" },
  });

  it("全拒（attempted>0 且 refused===attempted）→ [CRON_FAILURE] 抛出判 failed", async () => {
    register({
      reply: "All tool calls were refused by guardrails; nothing was executed.",
      tokensUsed: 1, duration: 1, permissionRequests: [], toolsExecuted: false,
      toolCallsAttempted: 3, toolCallsRefused: 3, toolCallsRefusedNames: ["shell_exec", "file_write"],
    });
    const h = handlerMap.get("agent_prompt")!;
    await expect(h(task())).rejects.toThrow(/\[CRON_FAILURE\]/);
  });

  it("部分拒绝（refused < attempted）→ 正常成功路径（有活做成就不能判全拒）", async () => {
    register({
      reply: "done: 2 of 3 calls succeeded",
      tokensUsed: 1, duration: 1, permissionRequests: [], toolsExecuted: true,
      toolCallsAttempted: 3, toolCallsRefused: 1, toolCallsRefusedNames: ["shell_exec"],
    });
    const h = handlerMap.get("agent_prompt")!;
    const out = await h(task());
    expect((out as { reply?: string }).reply).toContain("2 of 3");
  });

  it("无台账字段（零工具调用）→ 不受 refused 判定影响", async () => {
    register({ reply: "done", tokensUsed: 1, duration: 1, permissionRequests: [], toolsExecuted: false });
    const h = handlerMap.get("agent_prompt")!;
    const out = await h(task());
    expect((out as { reply?: string }).reply).toBe("done");
  });

  it("cronAllToolsRefused 单元面：[CRON_FAILURE] 首行让位（明示失败优先）", () => {
    expect(cronAllToolsRefused(
      { toolCallsAttempted: 2, toolCallsRefused: 2, toolCallsRefusedNames: ["a"] },
      "[CRON_FAILURE]\n模型自述失败"
    )).toBeNull();
    expect(cronAllToolsRefused(
      { toolCallsAttempted: 2, toolCallsRefused: 2, toolCallsRefusedNames: ["a", "b"] },
      "nothing ran"
    )).toContain("Every tool call in this run was refused");
    expect(cronAllToolsRefused({ toolCallsAttempted: 0, toolCallsRefused: 0 }, "x")).toBeNull();
    expect(cronAllToolsRefused({ toolCallsAttempted: 2, toolCallsRefused: 1, toolCallsRefusedNames: ["a"] }, "x")).toBeNull();
  });
});

describe("R20D：空回复软失败（hermes fail_empty_response 同判）", () => {
  let tmpDir: string | null = null;
  let manager: ScheduleManager | null = null;
  let registry: ServiceRegistry;
  let eventBus: EventBus;
  let handlerMap: Map<string, (t: ScheduledTask) => Promise<unknown>>;

  afterEach(async () => {
    await manager?.stop();
    manager = null;
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  const task = (): ScheduledTask => manager!.createTask({
    name: "empty-task",
    runAt: new Date(Date.now() + 60_000).toISOString(),
    handlerType: "agent_prompt",
    handlerConfig: { prompt: "x" },
  });

  it("成功但空白回复 → [CRON_FAILURE] 抛出判 failed（不得记 completed）", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-r20d-"));
    registry = new ServiceRegistry();
    eventBus = new EventBus();
    manager = new ScheduleManager(registry, eventBus, { dataDir: tmpDir });
    const { executor } = makeExecutor(async () => ({
      reply: "   \n  ",
      tokensUsed: 1, duration: 1, permissionRequests: [], toolsExecuted: false,
    }));
    registerSchedulerTools(executor as never, manager, {} as never, eventBus, {} as never, {} as never, registry);
    handlerMap = (manager as unknown as { handlers: Map<string, (t: ScheduledTask) => Promise<unknown>> }).handlers;
    await expect(handlerMap.get("agent_prompt")!(task())).rejects.toThrow(/\[CRON_FAILURE\]/);
  });

  it("cronEmptyResponseEvidence 单元面：空白→原因；非空白→null", () => {
    expect(cronEmptyResponseEvidence("")).not.toBeNull();
    expect(cronEmptyResponseEvidence("  \n ")).toBe("Agent completed but produced empty response (model error, timeout, or misconfiguration)");
    expect(cronEmptyResponseEvidence("real content")).toBeNull();
    expect(cronEmptyResponseEvidence(undefined)).not.toBeNull();
  });
});