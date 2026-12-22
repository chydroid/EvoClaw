import { describe, it, expect } from "vitest";
import { parseMarkdown } from "./markdown";

describe("parseMarkdown fence handling (I8)", () => {
  it("should close a ``` block only with a matching ``` fence", () => {
    // ★ I8（2026-12-21 审计）：旧实现任意 ``` / ~~~ 行都会闭合代码块，
    // 块内的 ~~~ 行会提前截断代码。
    const md = [
      "```",
      "text",
      "~~~",
      "more text",
      "```",
    ].join("\n");
    const parsed = parseMarkdown(md);
    expect(parsed.codeBlocks).toHaveLength(1);
    expect(parsed.codeBlocks[0].code).toBe("text\n~~~\nmore text");
  });

  it("should close a ~~~ block only with a matching ~~~ fence", () => {
    const md = [
      "~~~",
      "text",
      "```",
      "more text",
      "~~~",
    ].join("\n");
    const parsed = parseMarkdown(md);
    expect(parsed.codeBlocks).toHaveLength(1);
    expect(parsed.codeBlocks[0].code).toBe("text\n```\nmore text");
  });

  it("should close a ``` block with a longer ``` fence", () => {
    // 闭合栅栏长度不小于开启长度即可（CommonMark 规则）
    const md = [
      "```",
      "text",
      "````",
    ].join("\n");
    const parsed = parseMarkdown(md);
    expect(parsed.codeBlocks).toHaveLength(1);
    expect(parsed.codeBlocks[0].code).toBe("text");
  });

  it("should not close a ``` block with a shorter fence", () => {
    const md = [
      "````",
      "text",
      "```",
      "more",
      "````",
    ].join("\n");
    const parsed = parseMarkdown(md);
    expect(parsed.codeBlocks).toHaveLength(1);
    expect(parsed.codeBlocks[0].code).toBe("text\n```\nmore");
  });

  it("should keep both fence types in separate blocks", () => {
    const md = [
      "```js",
      "const a = 1;",
      "```",
      "~~~",
      "tilde block",
      "~~~",
    ].join("\n");
    const parsed = parseMarkdown(md);
    expect(parsed.codeBlocks).toHaveLength(2);
    expect(parsed.codeBlocks[0]).toMatchObject({ language: "js", code: "const a = 1;" });
    expect(parsed.codeBlocks[1]).toMatchObject({ language: "", code: "tilde block" });
  });

  it("should still handle unclosed blocks", () => {
    const md = ["```", "unclosed"].join("\n");
    const parsed = parseMarkdown(md);
    expect(parsed.codeBlocks).toHaveLength(1);
    expect(parsed.codeBlocks[0].code).toBe("unclosed");
  });
});
