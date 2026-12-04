/**
 * 收尾总结文案回归（2026-12-03 用户报告「中途显示任务失败、后来又消失」）。
 *
 * 根因：旧实现只要本轮思考轨迹里出现过一次工具报错（kind==="error"）就判
 * ❌ 任务未完成，把「先报错、后自行修好、最终交付成功」误报成失败。
 * 修复：recovered（过程有波折但末态成功）判 ✅ 并如实交代波折；
 * 只有真失败（ok=false 且未 recovered）才判 ❌。
 */
import { describe, it, expect } from "vitest";
import { buildFinalSummary } from "./final-summary";

describe("buildFinalSummary — 成败判定", () => {
  it("全部成功：✅ 且写明全部执行成功", () => {
    const s = buildFinalSummary({ ok: true, toolCalls: 5, failures: 0 });
    expect(s).toContain("✅ 任务已完成");
    expect(s).toContain("全部执行成功");
    expect(s).not.toContain("❌");
  });

  it("★ 过程有波折但已恢复（recovered）：判 ✅，不出现 ❌", () => {
    const s = buildFinalSummary({ ok: true, toolCalls: 8, failures: 3, recovered: true });
    expect(s).toContain("✅ 任务已完成");
    expect(s).toContain("3 次过程中报错、均已恢复");
    expect(s).not.toContain("❌");
    expect(s).not.toContain("任务未完成");
  });

  it("真失败（ok=false 且未 recovered）：判 ❌ 任务未完成", () => {
    const s = buildFinalSummary({ ok: false, toolCalls: 4, failures: 2 });
    expect(s).toContain("❌ 任务未完成");
    expect(s).toContain("2 次失败");
  });

  it("用户中止：判 ⏹️ 任务已中止", () => {
    const s = buildFinalSummary({ ok: true, toolCalls: 1, failures: 0, aborted: true });
    expect(s).toContain("⏹️ 任务已中止");
  });

  it("纯对话回合（0 次工具）：✅ 且不提工具", () => {
    const s = buildFinalSummary({ ok: true, toolCalls: 0, failures: 0 });
    expect(s).toBe("## ✅ 任务已完成");
  });
});
