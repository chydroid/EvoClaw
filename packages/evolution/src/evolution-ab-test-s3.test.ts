import { describe, it, expect } from "vitest";
import { EvolutionABTest } from "./evolution-ab-test";

/**
 * ★ S3（2026-12-21 审计）回归：recordSkillResult 应归因到**最新**的
 * 未结束测试。旧实现按 Map 插入序命中第一个（最旧）匹配测试，同一技能
 * 在飞多个测试时，新测试永远收不到结果。
 */
describe("EvolutionABTest recordSkillResult (S3)", () => {
  it("should attribute results to the newest active test, not the oldest", () => {
    const ab = new EvolutionABTest();
    const oldTestId = ab.startTest("ev-1", "a", "b", "skill-x");
    const newTestId = ab.startTest("ev-2", "a", "b", "skill-x");

    // 两次归因都应落在新测试上
    expect(ab.recordSkillResult("skill-x", true)).toBe(true);
    expect(ab.recordSkillResult("skill-x", false)).toBe(true);

    const oldStatus = ab.getTestStatus(oldTestId);
    const newStatus = ab.getTestStatus(newTestId);

    expect(oldStatus.variantB.successes).toBe(0);
    expect(oldStatus.variantB.failures).toBe(0);
    expect(newStatus.variantB.successes).toBe(1);
    expect(newStatus.variantB.failures).toBe(1);
  });

  it("should still attribute to the only active test when just one exists", () => {
    const ab = new EvolutionABTest();
    const testId = ab.startTest("ev-1", "a", "b", "skill-y");
    expect(ab.recordSkillResult("skill-y", true)).toBe(true);
    const status = ab.getTestStatus(testId);
    expect(status.variantB.successes).toBe(1);
  });

  it("should skip concluded tests when attributing results", () => {
    const ab = new EvolutionABTest();
    // 先造一个已结束的旧测试：A 组 10 次全成功、B 组 10 次全失败 → 差异 > 20% 自动结论
    const oldTestId = ab.startTest("ev-1", "a", "b", "skill-z");
    for (let i = 0; i < 10; i++) {
      ab.recordResult(oldTestId, "A", true);
      ab.recordResult(oldTestId, "B", false);
    }
    expect(ab.getTestStatus(oldTestId).winner).toBeDefined();

    // 再开一个新测试：归因应落到新测试，旧测试不再接收
    const newTestId = ab.startTest("ev-2", "a", "b", "skill-z");
    expect(ab.recordSkillResult("skill-z", true)).toBe(true);

    expect(ab.getTestStatus(oldTestId).variantB.successes).toBe(0);
    expect(ab.getTestStatus(newTestId).variantB.successes).toBe(1);
  });
});
