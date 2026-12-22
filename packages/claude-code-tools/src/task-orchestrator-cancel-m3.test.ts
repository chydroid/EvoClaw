/**
 * M3 回归测试：cancel() 中断执行后不得报告 success=true，
 * 剩余任务必须显式记账（2026-12-21 审计修复）。
 *
 * 根因背景：原实现 cancel() 置 cancelled=true 后主循环退出，但超时记账块
 * 被 `!cancelled` 守卫排除——剩余 pending 任务既不在 completedResults 也不
 * 在 failedTasks，failedTasks 为空 → `success: failedTasks.length === 0`
 * 误报 true，剩余任务静默丢弃。
 *
 * 修复：取消时将剩余 pending 任务记入 failedTasks（"Execution cancelled"，
 * 状态置 cancelled），最终 success 为 `!cancelled && failedTasks.length === 0`。
 *
 * 测试手法：注入假 decomposer/dispatcher（经私有字段注入，仅测试用），
 * 在同步进度回调中调用 cancel()，完全确定性、无时序竞态。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { EventBus, ServiceRegistry } from "@evoclaw/core";
import { TaskOrchestrator } from "./task-orchestrator";
import {
  type TaskPlan,
  type SubTask,
  type SubTaskResult,
  TaskStatus,
  TaskPriority,
  TaskType,
  DecompositionStrategy,
} from "./task-decomposer";

/** 构造 3 个无依赖子任务的计划（t1/t2/t3） */
function createPlan(planId = "plan-m3"): TaskPlan {
  const root: SubTask = {
    id: "root",
    parentId: null,
    rootTaskId: "root",
    name: "根任务",
    description: "测试任务",
    type: TaskType.CODE_GENERATION,
    status: TaskStatus.PENDING,
    priority: TaskPriority.HIGH,
    dependencies: [],
    estimatedComplexity: 3,
    acceptanceCriteria: [],
    context: {},
    retryCount: 0,
    maxRetries: 2,
    createdAt: new Date(),
  };
  const subTasks: SubTask[] = ["t1", "t2", "t3"].map((id) => ({
    id,
    parentId: "root",
    rootTaskId: "root",
    name: `子任务 ${id}`,
    description: `实现 ${id}`,
    type: TaskType.CODE_GENERATION,
    status: TaskStatus.PENDING,
    priority: TaskPriority.HIGH,
    dependencies: [],
    estimatedComplexity: 3,
    acceptanceCriteria: [],
    context: {},
    retryCount: 0,
    maxRetries: 2,
    createdAt: new Date(),
  }));
  return {
    id: planId,
    rootTask: root,
    subTasks,
    strategy: DecompositionStrategy.HYBRID,
    createdAt: new Date(),
    estimatedTotalComplexity: 9,
    criticalPath: ["t1", "t2", "t3"],
    metadata: {},
  };
}

function createSuccessResult(task: SubTask): SubTaskResult {
  return {
    success: true,
    output: `完成 ${task.name}`,
    artifacts: [],
    issues: [],
    suggestions: [],
    tokenUsage: { input: 10, output: 5 },
    durationMs: 1,
    taskType: task.type,
  };
}

describe("M3 — cancel() 中断执行的结果记账（2026-12-21 审计修复）", () => {
  let orchestrator: TaskOrchestrator;
  let registry: ServiceRegistry;

  beforeEach(() => {
    registry = new ServiceRegistry();
    orchestrator = new TaskOrchestrator(registry, new EventBus(), { maxConcurrentTasks: 1 });
  });

  // ── 2026-12-22 审计修复回归 ──
  it("maxConcurrentTasks=0/负值钳制到 1，不空转至 deadline", () => {
    // 修复前 maxConcurrentTasks=0 → 主循环 slice(0,0) 派发空批、
    // Promise.all([]) 立即 resolve，无 sleep 空转 1 小时（100% CPU 零进度）
    for (const bad of [0, -5]) {
      const o = new TaskOrchestrator(registry, new EventBus(), { maxConcurrentTasks: bad });
      const cfg = o as unknown as { config: { maxConcurrentTasks: number } };
      expect(cfg.config.maxConcurrentTasks).toBe(1);
    }
  });

  /** 注入假 decomposer 与假 dispatcher（仅测试用，私有字段注入） */
  function injectFakes(plan: TaskPlan, dispatch: (task: SubTask) => Promise<SubTaskResult>): void {
    const fakeDecomposer = {
      decompose: vi.fn(async () => plan),
      reDecompose: vi.fn(async () => [] as SubTask[]),
    };
    const fakeDispatcher = {
      dispatch: vi.fn(async (req: { task: SubTask }) => dispatch(req.task)),
    };
    (orchestrator as unknown as { decomposer: unknown }).decomposer = fakeDecomposer;
    (orchestrator as unknown as { dispatcher: unknown }).dispatcher = fakeDispatcher;
  }

  it("取消时剩余任务记入 failedTasks 且 success 为 false", async () => {
    const plan = createPlan();
    injectFakes(plan, async (task) => createSuccessResult(task));

    let capturedPlanId = "";
    const promise = orchestrator.execute("测试任务", {
      onProgress: (event) => {
        if (event.phase === "dispatching" && event.planId !== "") {
          capturedPlanId = event.planId;
          // 分解完成后、首个子任务派发前取消——确定性触发取消路径
          orchestrator.cancel(capturedPlanId);
        }
      },
    });
    const result = await promise;

    expect(result.success).toBe(false);
    expect(result.failedTasks).toHaveLength(3);
    expect(result.failedTasks.every((f) => f.error === "Execution cancelled")).toBe(true);
    expect(result.completedTasks).toHaveLength(0);
    // 剩余任务状态置为 cancelled，不再停留在 pending
    expect(plan.subTasks.every((t) => t.status === TaskStatus.CANCELLED)).toBe(true);
  });

  it("部分完成后取消：已完成任务保留，剩余任务记账且 success 为 false", async () => {
    const plan = createPlan();
    injectFakes(plan, async (task) => createSuccessResult(task));

    let capturedPlanId = "";
    const promise = orchestrator.execute("测试任务", {
      onProgress: (event) => {
        if (event.phase === "dispatching" && event.planId !== "") {
          capturedPlanId = event.planId;
        }
        // 首个子任务完成回调中取消：t1 已完成，t2/t3 仍在 pending
        if (event.currentTask === "子任务 t1" && event.message.startsWith("完成:")) {
          orchestrator.cancel(capturedPlanId);
        }
      },
    });
    const result = await promise;

    expect(result.success).toBe(false);
    expect(result.completedTasks).toHaveLength(1);
    expect(result.failedTasks).toHaveLength(2);
    expect(result.failedTasks.every((f) => f.error === "Execution cancelled")).toBe(true);
    expect(plan.subTasks.find((t) => t.id === "t1")?.status).toBe(TaskStatus.COMPLETED);
    expect(plan.subTasks.find((t) => t.id === "t2")?.status).toBe(TaskStatus.CANCELLED);
    expect(plan.subTasks.find((t) => t.id === "t3")?.status).toBe(TaskStatus.CANCELLED);
  });

  it("未取消的正常执行不受影响：全部完成 success 为 true", async () => {
    const plan = createPlan();
    injectFakes(plan, async (task) => createSuccessResult(task));

    const result = await orchestrator.execute("测试任务");

    expect(result.success).toBe(true);
    expect(result.completedTasks).toHaveLength(3);
    expect(result.failedTasks).toHaveLength(0);
  });
});
