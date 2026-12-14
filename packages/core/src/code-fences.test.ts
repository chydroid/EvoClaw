/**
 * 代码围栏闭合工具回归（Hermes `ensure_closed_code_fences` 对齐）。
 * 截断在代码块中间的答复不能把后续正文吞进代码块。
 */
import { describe, it, expect } from "vitest";
import { ensureClosedCodeFences, openCodeFenceSpan, escapeCodeFencesForDisplay } from "./code-fences";

describe("ensureClosedCodeFences", () => {
  it("补上孤儿 ``` 闭合标记", () => {
    const raw = "前半段\n```js\nconst a = 1;\n后半段说明";
    const out = ensureClosedCodeFences(raw);
    expect((out.match(/```/g) || []).length % 2).toBe(0);
    expect(out).toContain("```js\nconst a = 1;");
    expect(out).toContain("后半段说明\n```");
  });

  it("已闭合的代码块与无代码块文本不变", () => {
    const balanced = "文本\n```js\nconst a = 1;\n```\n收尾";
    expect(ensureClosedCodeFences(balanced)).toBe(balanced);
    const plain = "普通中文回复";
    expect(ensureClosedCodeFences(plain)).toBe(plain);
    expect(ensureClosedCodeFences("")).toBe("");
  });

  it("代码块内成对反引号不被误计为孤立", () => {
    const raw = "```js\nconst x = `hi`;\n未闭合后文";
    const out = ensureClosedCodeFences(raw);
    expect((out.match(/```/g) || []).length % 2).toBe(0);
    expect(out).toContain("未闭合后文\n```");
  });

  it("代码块外孤立反引号补闭合", () => {
    expect(ensureClosedCodeFences("这里有个 `unclosed")).toBe("这里有个 `unclosed`");
  });
});

describe("openCodeFenceSpan", () => {
  it("截在语言标签中间时给出围栏整行区间", () => {
    const text = "前文\n```jav\n后续";
    const span = openCodeFenceSpan(text, 10);
    expect(span).not.toBeNull();
    expect(text.slice(span![0], span![1])).toBe("```jav");
  });

  it("围栏已闭合时返回 null", () => {
    expect(openCodeFenceSpan("```js\nx\n```", 11)).toBeNull();
  });
});

describe("escapeCodeFencesForDisplay", () => {
  it("转义嵌入围栏", () => {
    expect(escapeCodeFencesForDisplay("a```b")).toBe("a\\`\\`\\`b");
  });
});
