/**
 * 收尾总结文案回归（2026-12-03 用户报告「中途显示任务失败、后来又消失」）。
 *
 * 根因：旧实现只要本轮思考轨迹里出现过一次工具报错（kind==="error"）就判
 * ❌ 任务未完成，把「先报错、后自行修好、最终交付成功」误报成失败。
 * 修复：recovered（过程有波折但末态成功）判 ✅ 并如实交代波折；
 * 只有真失败（ok=false 且未 recovered）才判 ❌。
 */
import { describe, it, expect } from "vitest";
import { buildFinalSummary, buildInlineCompletionLine } from "./final-summary";

describe("buildInlineCompletionLine — 内联收尾句（不再单独气泡）", () => {
  it("一句话给出调用数与最终完成，不含失败警报/标题", () => {
    const line = buildInlineCompletionLine(17);
    expect(line).toBe("本回合共调用 17 次工具，任务最终完成。");
    expect(line).not.toContain("失败");
    expect(line).not.toContain("##");
  });
});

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

describe("buildFinalSummary — 空洞收尾补交付要点（2026-12-12 用户诉求）", () => {
  it("模型只回「任务已完成」时，用工具记录补一段「本轮完成的工作」", () => {
    const s = buildFinalSummary({
      ok: true, toolCalls: 6, failures: 0,
      reply: "任务已完成",
      toolNames: ["file_write", "shell_exec", "file_read", "file_write", "shell_exec"],
    });
    expect(s).toContain("✅ 任务已完成");
    expect(s).toContain("本轮完成的工作");
    expect(s).toContain("- file_write");
    expect(s).toContain("- shell_exec");
    // toolNames 去重（2 个 file_write 只出现 1 次）
    expect(s.match(/- file_write/g)).toHaveLength(1);
  });

  it("模型有实质回复 → 不追加执行要点（避免噪音）", () => {
    const s = buildFinalSummary({
      ok: true, toolCalls: 6, failures: 0,
      reply: "已创建 report.md 并通过测试。",
      toolNames: ["file_write"],
    });
    expect(s).not.toContain("本轮完成的工作");
  });

  it("纯对话回合不提供工具名 → 保持原样", () => {
    const s = buildFinalSummary({ ok: true, toolCalls: 0, failures: 0, reply: "任务已完成" });
    expect(s).toBe("## ✅ 任务已完成");
  });
});
