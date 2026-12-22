/**
 * ★ S6（2026-12-21 审计）回归：SemanticEmbedder 缓存键碰撞防护。
 *
 * 旧缓存键 = `emb_${simpleHash(text)}_${text.length}`：仅 32 位哈希 + 长度，
 * 同长度文本约 6.5 万个即出现生日碰撞，碰撞时缓存返回**另一段文本**的嵌入。
 * 修复后键 = 双独立哈希（simpleHash + simpleHash2）+ 长度，碰撞概率 2^-64。
 */
import { describe, it, expect } from "vitest";
import { SemanticEmbedder } from "./semantic-embedder";

/** 窄类型断言：缓存键计算是 private，测试直接验证其结构，不新增生产面接口。 */
function computeCacheKey(embedder: SemanticEmbedder, text: string): string {
  return (embedder as unknown as { computeCacheKey: (t: string) => string }).computeCacheKey(text);
}

describe("SemanticEmbedder 缓存键碰撞防护（S6）", () => {
  function makeEmbedder(): SemanticEmbedder {
    // apiEnabled: false → 走哈希降级路径，无需网络与 LLM 执行器
    return new SemanticEmbedder(undefined, { apiEnabled: false, dimension: 8 });
  }

  it("缓存键应包含双哈希分量（旧实现只有单哈希+长度）", () => {
    const embedder = makeEmbedder();
    const key = computeCacheKey(embedder, "一段用于测试的中文文本内容");
    // 修复后格式：emb_<hash1>_<hash2>_<length>，三段数字
    expect(key).toMatch(/^emb_\d+_\d+_\d+$/);
    const parts = key.split("_");
    // 旧实现仅两段数字（emb_<hash>_<length>），此处必须为三段
    expect(parts.length).toBe(4);
    expect(parts[3]).toBe(String("一段用于测试的中文文本内容".length));
  });

  it("同长度不同文本的缓存键互不相同", () => {
    const embedder = makeEmbedder();
    // 构造 60 段长度相同的不同文本（旧 32 位键空间下存在生日碰撞风险）
    const texts: string[] = [];
    const base = "semantic-embedder-cache-key-collision-probe-";
    for (let i = 0; i < 60; i++) {
      texts.push(`${base}${String(i).padStart(4, "0")}`);
    }
    const lengths = new Set(texts.map((t) => t.length));
    expect(lengths.size).toBe(1);

    const keys = texts.map((t) => computeCacheKey(embedder, t));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("同文本多次嵌入命中缓存，不同文本互不串扰（S6）", async () => {
    const embedder = makeEmbedder();
    const textA = "text-a-for-semantic-embedding-cache-test";
    const textB = "text-b-for-semantic-embedding-cache-test";
    // 两段文本长度相同——正是旧单哈希键的碰撞高危场景
    expect(textA.length).toBe(textB.length);

    const embA1 = await embedder.embed(textA);
    const embB = await embedder.embed(textB);
    const embA2 = await embedder.embed(textA);

    // 两条不同文本各占一个缓存条目，未发生键碰撞串扰
    expect(embedder.getStats().cacheSize).toBe(2);
    // 仅第二次 textA 命中缓存；textB 未被 textA 的缓存污染
    expect(embedder.getStats().cacheHits).toBe(1);
    expect(embA1).not.toEqual(embB);
    expect(embA1).toEqual(embA2);
  });
});
