/**
 * 2026-12-22 审计修复回归：SkillOrchestrator.mergeOutput append 策略。
 * 旧实现 `push(...value)` 对超大数组（约 10 万+ 元素）展开为巨量实参，
 * 触发 RangeError 超栈，该步被记为失败。改为循环逐项 push。
 */
import { describe, it, expect } from "vitest";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { SkillOrchestrator } from "./skill-orchestrator";

function stubSkillManager(outputs: Array<{ success: boolean; output: unknown }>) {
  let i = 0;
  return {
    listSkills: async () => [{ id: "s1", name: "skill-a" }, { id: "s2", name: "skill-b" }],
    executeSkill: async () => {
      const o = outputs[Math.min(i, outputs.length - 1)];
      i += 1;
      return { success: o.success, output: o.output, errors: o.success ? undefined : ["failed"] };
    },
  };
}

describe("SkillOrchestrator mergeOutput append（2026-12-22 审计修复）", () => {
  it("append 合并超大数组不触发 RangeError", async () => {
    const registry = new ServiceRegistry();
    registry.registerService("skillManager", stubSkillManager([
      { success: true, output: { items: Array.from({ length: 120_000 }, (_, i) => i) } },
      { success: true, output: { items: Array.from({ length: 120_000 }, (_, i) => i + 1000) } },
    ]) as never);
    const orch = new SkillOrchestrator(registry, new EventBus());
    const plan = orch.createPlan({
      name: "big-append",
      description: "d",
      steps: [
        { name: "a", skillName: "skill-a", mergeStrategy: "append" },
        { name: "b", skillName: "skill-b", dependsOn: ["step-0-a"], mergeStrategy: "append" },
      ],
    });
    const result = await orch.execute(plan.id);
    expect(result.success).toBe(true);
    const items = result.aggregatedOutput.items as unknown[];
    expect(items).toHaveLength(240_000);
  });
});
