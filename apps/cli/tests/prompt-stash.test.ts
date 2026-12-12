/** TUI 草稿暂存栈：暂存/取回、去重、上限、预览。 */
import { describe, it, expect } from "vitest";
import { stashPop, stashPreview, stashPush } from "../src/tui/prompt-stash";

describe("prompt stash", () => {
  it("栈顶最新：LIFO", () => {
    let entries = stashPush([], "one", 1);
    entries = stashPush(entries, "two", 2);
    expect(stashPop(entries).text).toBe("two");
    expect(stashPop(entries).entries[0].text).toBe("one");
  });

  it("去重置顶 + 上限 20", () => {
    let entries: ReturnType<typeof stashPush> = [];
    for (let i = 0; i < 25; i++) entries = stashPush(entries, `m${i}`, i);
    expect(entries).toHaveLength(20);
    entries = stashPush(entries, "m0", 99);
    expect(entries[0].text).toBe("m0");
    expect(entries.filter((e) => e.text === "m0")).toHaveLength(1);
  });

  it("空草稿不入栈；空栈取回安全", () => {
    expect(stashPush([], "  ")).toEqual([]);
    expect(stashPop([])).toEqual({ entries: [] });
  });

  it("预览折叠多行与空白", () => {
    expect(stashPreview("a\n  b\t c", 20)).toBe("a ⏎ b c");
    expect(stashPreview("x".repeat(100), 10)).toBe("xxxxxxxxx…");
  });
});
