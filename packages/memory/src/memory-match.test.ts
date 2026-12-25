import { describe, it, expect } from "vitest";
import {
  findUniqueMemoryMatch,
  findNearestMemory,
  countOccurrences,
  memorySimilarity,
  type MemoryMatchTarget,
} from "./memory-match";

/**
 * P4 — 记忆写入闸门匹配器（对标 Hermes memory_tool_store.py）。
 */
describe("findUniqueMemoryMatch", () => {
  const entries: MemoryMatchTarget[] = [
    { id: "a", content: "项目进度：完成登录页" },
    { id: "b", content: "项目进度：完成注册页" },
    { id: "c", content: "季度目标" },
  ];

  it("整条精确匹配优先于子串匹配", () => {
    const list: MemoryMatchTarget[] = [
      { id: "exact", content: "季度目标" },
      { id: "contains", content: "本周季度目标说明" },
    ];
    const outcome = findUniqueMemoryMatch(list, "季度目标");
    expect(outcome.status).toBe("matched");
    if (outcome.status === "matched") {
      expect(outcome.entry.id).toBe("exact");
      expect(outcome.exact).toBe(true);
    }
  });

  it("唯一子串匹配 → matched(exact=false)", () => {
    const outcome = findUniqueMemoryMatch(entries, "季度");
    expect(outcome.status).toBe("matched");
    if (outcome.status === "matched") {
      expect(outcome.entry.id).toBe("c");
      expect(outcome.exact).toBe(false);
    }
  });

  it("跨条目歧义 → ambiguous + 候选（内容截断 200）", () => {
    const outcome = findUniqueMemoryMatch(entries, "项目进度");
    expect(outcome.status).toBe("ambiguous");
    if (outcome.status === "ambiguous") {
      expect(outcome.candidates.map((c) => c.id)).toEqual(["a", "b"]);
      for (const c of outcome.candidates) expect(c.content.length).toBeLessThanOrEqual(201);
    }
  });

  it("无匹配 → not_found + 最近条目", () => {
    const outcome = findUniqueMemoryMatch(entries, "登录页进度");
    expect(outcome.status).toBe("not_found");
    if (outcome.status === "not_found") {
      expect(outcome.nearest?.id).toBe("a");
    }
  });

  it("空 needle → not_found", () => {
    expect(findUniqueMemoryMatch(entries, "").status).toBe("not_found");
  });

  it("多条内容完全相同的精确匹配 → 首条优先 matched", () => {
    const list: MemoryMatchTarget[] = [
      { id: "1", content: "same" },
      { id: "2", content: "same" },
    ];
    // 内容完全相同的首条优先（对齐 Hermes `_find_unique_match`），避免历史重复条目永久不可寻址
    const m = findUniqueMemoryMatch(list, "same");
    expect(m.status).toBe("matched");
    if (m.status === "matched") expect(m.entry.id).toBe("1");
  });
});

describe("findNearestMemory / memorySimilarity", () => {
  it("bigram 相似度：相同文本为 1，完全不相关为 0", () => {
    expect(memorySimilarity("hello world", "hello world")).toBeCloseTo(1);
    expect(memorySimilarity("今天天气不错", "hello")).toBe(0);
  });

  it("空输入返回 undefined", () => {
    expect(findNearestMemory([], "x")).toBeUndefined();
    expect(findNearestMemory([{ id: "a", content: "x" }], "")).toBeUndefined();
  });
});

describe("countOccurrences", () => {
  it("统计出现次数（含重叠，对齐 Hermes _span_occurrences：'aa' 在 'aaaa' 出现 3 次）", () => {
    expect(countOccurrences("a-b-a-b", "a")).toBe(2);
    expect(countOccurrences("aaaa", "aa")).toBe(3);
    expect(countOccurrences("1000", "00")).toBe(2);
    expect(countOccurrences("abc", "z")).toBe(0);
    expect(countOccurrences("abc", "")).toBe(0);
  });
});

describe("排版折叠匹配（Hermes _normalize_for_match 对齐）", () => {
  it("弯引号/长破折号/换行被重打后仍能命中唯一条目", () => {
    const list: MemoryMatchTarget[] = [
      { id: "a", content: "输出要求：必须\u201c严格\u201d \u2014 不能省略" },
      { id: "b", content: "其它无关条目" },
    ];
    const out = findUniqueMemoryMatch(list, '"严格" - 不能省略');
    expect(out.status).toBe("matched");
    if (out.status === "matched") expect(out.entry.id).toBe("a");
    const wrapped = findUniqueMemoryMatch([{ id: "w", content: "第一行说明 第二行续写" }], "第一行说明\\n第二行续写");
    expect(wrapped.status).toBe("matched");
  });

  it("纯标点折叠串不做模糊匹配", () => {
    const out = findUniqueMemoryMatch([{ id: "a", content: "a - b" }], "—");
    expect(out.status).toBe("not_found");
  });
});
