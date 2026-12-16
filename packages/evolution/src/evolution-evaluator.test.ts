import { describe, it, expect } from "vitest";
import { EventBus, ServiceRegistry, type EvolutionCandidate } from "@evoclaw/core";
import { EvolutionEvaluator } from "./evolution-evaluator";

function candidate(overrides: Partial<EvolutionCandidate> = {}): EvolutionCandidate {
  return {
    id: "eval-1",
    type: "skill_update",
    proposedChanges: { description: "", codeChanges: [], configChanges: {} },
    codeArtifacts: [],
    risk: { level: "low", factors: [], mitigation: "sandbox" },
    generatedAt: new Date(),
    ...overrides,
  };
}

describe("EvolutionEvaluator 可行性门（Hermes is_viable 对齐）", () => {
  const evaluator = new EvolutionEvaluator(new ServiceRegistry(), new EventBus());

  it("空壳候选不得靠默认通过的单测拿满分", async () => {
    const result = await evaluator.evaluate(candidate());
    expect(result.passed).toBe(false);
    expect(result.score).toBe(0);
    expect(result.recommendation).toContain("not viable");
  });

  it("仅有无害代码产物的候选仍按既有评分规则判定", async () => {
    const result = await evaluator.evaluate(
      candidate({
        codeArtifacts: [{ name: "patch.ts", language: "typescript", source: "export const x = 1;", tests: "", dependencies: [] }],
      }),
    );
    expect(result.passed).toBe(true);
    expect(result.score).toBeGreaterThan(0);
  });
});
