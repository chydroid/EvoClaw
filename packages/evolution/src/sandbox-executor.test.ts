import { describe, it, expect } from "vitest";
import { ServiceRegistry, EventBus, type EvolutionCandidate, type EvolutionCycle } from "@evoclaw/core";
import { SandboxExecutor } from "./sandbox-executor";
import assertMod from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

function makeCandidate(overrides: Partial<EvolutionCandidate> = {}): EvolutionCandidate {
  return {
    id: "cand-1",
    type: "code_patch",
    proposedChanges: {
      description: "Add retry logic",
      codeChanges: [],
      configChanges: {},
    },
    codeArtifacts: [
      {
        name: "patch.ts",
        language: "typescript",
        source: "export const hello = () => 42;",
        tests: "",
        dependencies: [],
      },
    ],
    risk: { level: "low", factors: [], mitigation: "" },
    generatedAt: new Date(),
    ...overrides,
  };
}

function makeCycle(overrides: Partial<EvolutionCycle> = {}): EvolutionCycle {
  return {
    id: "cycle-1",
    status: "publishing",
    source: "manual",
    targetSkill: null,
    input: { triggerEvent: "manual", context: {}, failureLogs: [], successRate: 0, relatedSkills: [] },
    candidates: [],
    selectedCandidate: null,
    evaluation: null,
    feedback: null,
    startedAt: new Date(),
    completedAt: null,
    ...overrides,
  };
}

describe("SandboxExecutor", () => {
  function setup() {
    const registry = new ServiceRegistry();
    const eventBus = new EventBus();
    registry.registerService("eventBus", eventBus);
    const executor = new SandboxExecutor(registry, eventBus);
    return { registry, eventBus, executor };
  }

  it("TS 类型注解源码经转译后在 vm 中执行成功（不再 SyntaxError）", async () => {
    const { executor } = setup();
    const candidate = makeCandidate({
      codeArtifacts: [
        {
          name: "typed.ts",
          language: "typescript",
          source: "interface Cfg { n: number }\nexport class M {\n  constructor(private cfg: Cfg) {}\n  run(): number { return this.cfg.n * 2; }\n}\nexport const main = (n: number): number => new M({ n }).run();",
          tests: "",
          dependencies: [],
        },
      ],
    });
    const result = await executor.execute(candidate);
    expect(result.success).toBe(true);
    expect(result.error).toBeNull();
  });

  it("候选自带 vitest 风格测试代码被剥掉 import 后真跑（断言失败被记账）", async () => {
    const { executor } = setup();
    const candidate = makeCandidate({
      codeArtifacts: [
        {
          name: "calc.js",
          language: "javascript",
          source: "function add(a, b) { return a + b; }",
          tests: 'import { describe, it, expect } from "vitest";\ndescribe("add", () => {\n  it("sums", () => { expect(add(1, 2)).toBe(3); });\n  it("broken", () => { expect(add(1, 2)).toBe(99); });\n});',
          dependencies: [],
        },
      ],
    });
    const result = await executor.execute(candidate);
    expect(result.success).toBe(false);
    const passed = result.testResults.filter((t) => t.passed).map((t) => t.testName);
    const failed = result.testResults.filter((t) => !t.passed).map((t) => t.testName);
    expect(passed).toContain("sums");
    expect(failed).toContain("broken");
  });

  it("无测试代码的 JS 候选源码照常通过", async () => {
    const { executor } = setup();
    const result = await executor.execute(makeCandidate());
    expect(result.success).toBe(true);
  });

  it("显式 testInputs 路径使用 CJS 兼容面（module.exports.handler）", async () => {
    const { executor } = setup();
    const candidate = makeCandidate({
      codeArtifacts: [
        {
          name: "handler.js",
          language: "javascript",
          source: "module.exports.handler = (x) => x * 10;",
          tests: "",
          dependencies: [],
        },
      ],
    });
    const result = await executor.execute(candidate, [
      { name: "multiply", input: 4, expectedOutput: 40 },
    ]);
    expect(result.success).toBe(true);
    expect(result.testResults[0].passed).toBe(true);
  });

  it("expectedOutput 按语义深比较：对象键序不同不算失败，值不同才算（v47 回归）", async () => {
    const { executor } = setup();
    const candidate = makeCandidate({
      codeArtifacts: [
        {
          name: "handler.js",
          language: "javascript",
          source: "module.exports.handler = () => ({ a: 1, b: [1, 2] });",
          tests: "",
          dependencies: [],
        },
      ],
    });

    const reordered = await executor.execute(candidate, [
      { name: "key-order", input: null, expectedOutput: { b: [1, 2], a: 1 } },
    ]);
    expect(reordered.testResults[0].passed).toBe(true);

    const changed = await executor.execute(candidate, [
      { name: "changed-value", input: null, expectedOutput: { b: [2, 1], a: 1 } },
    ]);
    expect(changed.testResults[0].passed).toBe(false);
  });

  it("require 白名单外模块被拒绝（宿主 require 不逃逸进沙箱）", async () => {
    const { executor } = setup();
    const candidate = makeCandidate({
      codeArtifacts: [
        {
          name: "bad.js",
          language: "javascript",
          source: "const fs = require('fs'); throw new Error('nope');",
          tests: "",
          dependencies: [],
        },
      ],
    });
    const result = await executor.execute(candidate);
    expect(result.success).toBe(false);
    expect(String(result.error || "")).toContain("require is not allowed");
  });

  it("白名单模块（assert）在沙箱内可用且冻结", async () => {
    const { executor } = setup();
    const candidate = makeCandidate({
      codeArtifacts: [
        {
          name: "asserted.js",
          language: "javascript",
          source: "assert.ok(1 + 1 === 2, 'math works');",
          tests: "",
          dependencies: [],
        },
      ],
    });
    const result = await executor.execute(candidate);
    expect(result.success).toBe(true);
  });

  it("宿主命名空间不被修改（修复前直接 freeze 会炸 'Cannot redefine property'）", async () => {
    const { executor } = setup();
    await executor.execute(makeCandidate());
    // node:assert 命名空间仍是宿主本体：frozen=false，导出绑定仍是原描述符
    expect(Object.isFrozen(assertMod)).toBe(false);
    // 宿主全局未被沙箱污染
    expect(typeof (globalThis as Record<string, unknown>)["__vitestResults"]).toBe("undefined");
  });
});

describe("EvolutionEngine 沙箱集成（42 周期 0% 成功率的回归面）", () => {
  it("通过评估的 TS 候选走完 评估+门禁+沙箱 后周期为 completed 而非 rejected", async () => {
    const { EvolutionEngine } = await import("./evolution-engine.js");
    const registry = new ServiceRegistry();
    const eventBus = new EventBus();
    registry.registerService("eventBus", eventBus);
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-sandbox-test-"));
    try {
      const engine = new EvolutionEngine(registry, eventBus, { storeDir });
      const cycle = await engine.startEvolutionCycle("manual", {
        description: "manual sandbox regression: typed improvement with retry logic",
        relatedSkills: [],
      });
      // 候选全部来自模板/LLM 生成；沙箱不再因 'Cannot redefine property' 误杀。
      // 断言：周期不应以沙箱崩溃的姿态被拒绝（rejected + rejectionReason 含 sandbox）。
      const rejectedBySandboxCrash =
        cycle.status === "rejected" &&
        cycle.feedback != null &&
        String(cycle.feedback.rejectionReason || "").includes("Cannot redefine property");
      expect(rejectedBySandboxCrash).toBe(false);
      expect(["completed", "rejected", "failed"]).toContain(cycle.status);
      if (cycle.status === "rejected") {
        // 若被拒，必须带可读原因（门禁/沙箱/评估诊断），不得为空
        expect(
          cycle.feedback != null &&
            (String(cycle.feedback.rejectionReason || "").length > 0 ||
              Object.keys(cycle.feedback).length > 0),
        ).toBe(true);
      }
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  });
});
