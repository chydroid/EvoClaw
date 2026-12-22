/**
 * ★ M6（2026-12-21 审计）回归：task-decomposer 对 LLM 产出的
 * 自依赖/环依赖直接抛异常。
 *
 * LLM 分解的 JSON 依赖序号可让任务依赖自身或彼此成环，
 * computeCriticalPath 的回溯循环因此永不终止并抛
 * "Circular dependency detected in task graph"，整个分解失败。
 * 修复：构图前 sanitizeDependencies 去自依赖 + 确定性破环。
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { TaskDecomposer, DecompositionStrategy } from "./task-decomposer";
import type { SubTask } from "./task-decomposer";

const originalFetch = globalThis.fetch;

/** 构造注入 LLM 响应的分解器：LLM 返回 8 个子任务（必然多于规则分解） */
function makeDecomposer(llmContent: string): TaskDecomposer {
  const registry = new ServiceRegistry();
  registry.registerService("agentModelExecutor", {
    getProviders: () => [
      {
        id: "fake",
        name: "fake",
        provider: "openai",
        model: "fake-model",
        apiKey: "test-key",
        baseURL: "https://api.example.com/v1",
        enabled: true,
        order: 1,
        maxTokens: 4096,
        temperature: 0.3,
        timeout: 60000,
      },
    ],
  });
  globalThis.fetch = vi.fn(async () =>
    new Response(
      JSON.stringify({ choices: [{ message: { content: llmContent } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    )
  ) as unknown as typeof fetch;
  return new TaskDecomposer(registry, new EventBus());
}

/** 验证依赖图无环：Kahn 拓扑排序能处理全部任务 */
function assertAcyclic(tasks: SubTask[]): void {
  const inDegree = new Map<string, number>();
  for (const t of tasks) inDegree.set(t.id, t.dependencies.length);
  const queue = tasks.filter((t) => inDegree.get(t.id) === 0).map((t) => t.id);
  const visited: string[] = [];
  while (queue.length > 0) {
    const u = queue.shift()!;
    visited.push(u);
    for (const t of tasks) {
      if (t.dependencies.includes(u)) {
        const deg = (inDegree.get(t.id) ?? 1) - 1;
        inDegree.set(t.id, deg);
        if (deg === 0) queue.push(t.id);
      }
    }
  }
  expect(visited.length).toBe(tasks.length);
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.clearAllMocks();
});

describe("TaskDecomposer LLM 依赖环清理（M6 回归）", () => {
  it("LLM 产出自依赖 + 三元环时 decompose 不抛异常且图被清理", async () => {
    // t0→t1→t2→t0 成环；t3 自依赖并依赖 t0
    const llmContent = `
[
  {"name": "t0", "description": "d0", "dependencies": [1]},
  {"name": "t1", "description": "d1", "dependencies": [2]},
  {"name": "t2", "description": "d2", "dependencies": [0]},
  {"name": "t3", "description": "d3", "dependencies": [3, 0]},
  {"name": "t4", "description": "d4", "dependencies": [-1]},
  {"name": "t5", "description": "d5", "dependencies": [-1]},
  {"name": "t6", "description": "d6", "dependencies": [-1]},
  {"name": "t7", "description": "d7", "dependencies": [-1]}
]
`;
    const decomposer = makeDecomposer(llmContent);

    const plan = await decomposer.decompose("实现一个用户管理模块", DecompositionStrategy.HYBRID);

    expect(plan.subTasks.length).toBe(8);
    // 无自依赖
    for (const t of plan.subTasks) {
      expect(t.dependencies).not.toContain(t.id);
    }
    // 无环：拓扑排序可处理全部任务
    assertAcyclic(plan.subTasks);
    // 关键路径为任务子集，长度有限
    expect(plan.criticalPath.length).toBeGreaterThan(0);
    for (const id of plan.criticalPath) {
      expect(plan.subTasks.map((t) => t.id)).toContain(id);
    }
  });

  it("LLM 产出两两互环时 decompose 正常返回", async () => {
    // t0↔t1、t2↔t3 两组互环
    const llmContent = `
[
  {"name": "t0", "description": "d0", "dependencies": [1]},
  {"name": "t1", "description": "d1", "dependencies": [0]},
  {"name": "t2", "description": "d2", "dependencies": [3]},
  {"name": "t3", "description": "d3", "dependencies": [2]},
  {"name": "t4", "description": "d4", "dependencies": [-1]},
  {"name": "t5", "description": "d5", "dependencies": [-1]},
  {"name": "t6", "description": "d6", "dependencies": [-1]},
  {"name": "t7", "description": "d7", "dependencies": [-1]}
]
`;
    const decomposer = makeDecomposer(llmContent);

    const plan = await decomposer.decompose("实现一个订单处理模块", DecompositionStrategy.HYBRID);

    expect(plan.subTasks.length).toBe(8);
    assertAcyclic(plan.subTasks);
  });

  it("无环的合法依赖保持原样不被破坏", async () => {
    const llmContent = `
[
  {"name": "t0", "description": "d0", "dependencies": [-1]},
  {"name": "t1", "description": "d1", "dependencies": [0]},
  {"name": "t2", "description": "d2", "dependencies": [1]},
  {"name": "t3", "description": "d3", "dependencies": [2]},
  {"name": "t4", "description": "d4", "dependencies": [3]},
  {"name": "t5", "description": "d5", "dependencies": [4]},
  {"name": "t6", "description": "d6", "dependencies": [5]},
  {"name": "t7", "description": "d7", "dependencies": [6]}
]
`;
    const decomposer = makeDecomposer(llmContent);

    const plan = await decomposer.decompose("实现一个线性流水线模块", DecompositionStrategy.HYBRID);

    expect(plan.subTasks.length).toBe(8);
    assertAcyclic(plan.subTasks);
    // 线性链语义保持：除首任务外每个任务恰好依赖前一个任务
    const byName = new Map(plan.subTasks.map((t) => [t.name, t]));
    expect(byName.get("t0")!.dependencies).toHaveLength(0);
    for (let i = 1; i <= 7; i++) {
      expect(byName.get(`t${i}`)!.dependencies).toEqual([byName.get(`t${i - 1}`)!.id]);
    }
  });
});
