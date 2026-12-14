/**
 * 显示层工具 XML 清洗回归（2026-12-13 dots3-note-prev 事故）。
 * 历史落盘会话里残留的 `<dots_function_call>` 不能被渲染给用户。
 */
import { describe, it, expect } from "vitest";
import { stripProviderToolMarkupForDisplay, renderMarkdown } from "./markdown-renderer";

describe("stripProviderToolMarkupForDisplay", () => {
  it("剥掉落盘会话里的空 DOTS 包装", () => {
    const raw = "<dots_function_call>\n\n</dots_function_call>\n---\n📋 **任务状态汇报**";
    const cleaned = stripProviderToolMarkupForDisplay(raw);
    expect(cleaned).not.toContain("dots_function_call");
    expect(cleaned).toContain("📋 **任务状态汇报**");
  });

  it("剥掉 DOTS 包裹的完整调用", () => {
    const raw = "开始\n<dots_function_call><invoke name=\"x\"><parameter name=\"a\">b</parameter></invoke></dots_function_call>\n完成";
    const cleaned = stripProviderToolMarkupForDisplay(raw);
    expect(cleaned).not.toMatch(/dots|invoke|parameter/);
    expect(cleaned).toBe("开始\n完成");
  });

  it("renderMarkdown 输出不含工具标签", () => {
    const html = renderMarkdown("<dots_function_call>\n\n</dots_function_call>\n正常文本");
    expect(html).not.toContain("dots_function_call");
    expect(html).toContain("正常文本");
  });

  it("合法 HTML 细节标签不受影响", () => {
    expect(stripProviderToolMarkupForDisplay("<details>内容</details>")).toBe("<details>内容</details>");
  });
});

describe("renderMarkdown — 代码围栏闭合", () => {
  it("截断在代码块中间时补齐闭合，后续正文不再被吞进代码", () => {
    const html = renderMarkdown("前文\n```js\nconst a = 1;\n收尾说明");
    const fences = html.match(/```/g) || [];
    expect(fences.length % 2).toBe(0);
    expect(html).toContain("收尾说明");
  });

  it("已闭合的代码块不被改动", () => {
    const html = renderMarkdown("```js\nconst a = 1;\n```");
    expect((html.match(/```/g) || []).length % 2).toBe(0);
  });
});
