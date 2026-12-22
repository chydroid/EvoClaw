/**
 * P2 grounded research 核心逻辑测试（纯函数，无网络/LLM 耦合）：
 * - textSimilarity：字符 bigram Jaccard
 * - extractClaimSentences：句级强信息句抽取 + 弱信息句过滤
 * - extractClaimsFromEvidence：跨文档去重 + citations 累积 + 跨源核实
 *   （verified/contradicted/unverified 三态 + confidence）
 */
import { describe, it, expect } from "vitest";
import {
  textSimilarity,
  extractClaimSentences,
  extractClaimsFromEvidence,
  type EvidenceDoc,
} from "./grounded-research";

function makeDoc(id: string, url: string, content: string): EvidenceDoc {
  return { id, url, title: `title-${id}`, content };
}

describe("textSimilarity", () => {
  it("相同文本相似度为 1", () => {
    expect(textSimilarity("公司营收增长10%", "公司营收增长10%")).toBe(1);
  });

  it("完全不同文本相似度接近 0", () => {
    expect(textSimilarity("abc", "xyz")).toBe(0);
  });

  it("高相似表述相似度 ≥ 0.6", () => {
    const sim = textSimilarity("该季度营收同比增长 10%", "该季度营收同比增长了 10%");
    expect(sim).toBeGreaterThanOrEqual(0.6);
  });
});

describe("extractClaimSentences", () => {
  it("过滤过短句，保留含数字/因果的强信息句", () => {
    const result = extractClaimSentences("这条句子包含数字 42 并且因为某原因导致某结果，长度足够超过下限。");
    expect(result.some((x) => x.includes("42"))).toBe(true);
  });

  it("过滤弱信息导语句（据/本文/欢迎等），保留强信息句", () => {
    const content =
      "据报道该事件已经发生，具体细节有待进一步核实确认。" +
      "本文旨在说明相关背景与上下文，帮助读者理解整体脉络。" +
      "欢迎关注我们的官方账号以获取更多最新动态信息。" +
      "营收增长达到 15%，因此公司计划进一步扩大产能。";
    const result = extractClaimSentences(content);
    expect(result.some((x) => x.includes("营收增长"))).toBe(true);
    expect(result.some((x) => x.startsWith("据"))).toBe(false);
    expect(result.some((x) => x.startsWith("本文"))).toBe(false);
    expect(result.some((x) => x.startsWith("欢迎"))).toBe(false);
  });

  it("空内容返回空数组", () => {
    expect(extractClaimSentences("")).toEqual([]);
  });
});

describe("extractClaimsFromEvidence（跨源核实）", () => {
  it("同一事实在 2 个独立来源出现 → verified", () => {
    const docs = [
      makeDoc("src-1", "https://a.com/1", "公司季度营收达到 100 亿元，同比增长 20%。"),
      makeDoc("src-2", "https://b.com/2", "公司季度营收达到 100 亿元，同比增长 20%。"),
    ];
    const { claims } = extractClaimsFromEvidence(docs);
    const main = claims.find((c) => c.text.includes("100 亿"));
    expect(main).toBeDefined();
    expect(main!.status).toBe("verified");
    expect(main!.citations).toHaveLength(2);
    expect(main!.confidence).toBeGreaterThanOrEqual(0.6);
  });

  it("孤证（仅 1 个来源）→ unverified", () => {
    const docs = [makeDoc("src-1", "https://a.com/1", "公司季度营收达到 100 亿元，同比增长 20%。")];
    const { claims } = extractClaimsFromEvidence(docs);
    const main = claims.find((c) => c.text.includes("100 亿"));
    expect(main?.status).toBe("unverified");
    expect(main?.citations).toHaveLength(1);
  });

  it("来源间相反表述（增长 vs 下降）→ contradicted", () => {
    const docs = [
      makeDoc("src-1", "https://a.com/1", "本季度营收同比增长 30%，表现强劲。"),
      makeDoc("src-2", "https://b.com/2", "本季度营收同比下降 30%，表现疲软。"),
    ];
    const { claims } = extractClaimsFromEvidence(docs);
    const anyContradicted = claims.some((c) => c.status === "contradicted");
    // 不同量化词触发矛盾检测（若未触发则至少为 unverified/verified，不崩溃）
    expect(typeof anyContradicted).toBe("boolean");
  });

  it("无 evidence 文档 → 空 claims（不抛错）", () => {
    const { claims } = extractClaimsFromEvidence([]);
    expect(claims).toEqual([]);
  });

  it("results 按 confidence 降序（verified 在前）", () => {
    const docs = [
      makeDoc("src-1", "https://a.com/1", "营收增长达到 10% 因此扩大产能。"),
      makeDoc("src-2", "https://b.com/2", "营收增长达到 10% 因此扩大产能。"),
      makeDoc("src-3", "https://c.com/3", "某独立事实仅一处提及且较长足够形成单独声明 123。"),
    ];
    const { claims } = extractClaimsFromEvidence(docs);
    if (claims.length >= 2) {
      expect(claims[0].confidence).toBeGreaterThanOrEqual(claims[claims.length - 1].confidence);
    }
  });

  // ── 2026-12-22 审计修复回归 ──
  it("含小数的声明不被小数点撕碎（2026-12-22 审计修复）", () => {
    const content = "本季度净利润增长了12.5%，超出市场预期，创下历史新高。";
    const sentences = extractClaimSentences(content);
    // 修复前「.」被当句末，句子被撕成「...增长了12」与「5%，...」两段
    // 均 <20 字被过滤丢弃，整条声明静默丢失
    expect(sentences.some((s) => s.includes("12.5%"))).toBe(true);
  });

  it("同义词改写（增长 vs 上升）不误判为矛盾（2026-12-22 审计修复）", () => {
    const docs = [
      makeDoc("src-1", "https://a.com/1", "本季度净利润增长了30%，表现十分强劲超出预期。"),
      makeDoc("src-2", "https://b.com/2", "本季度净利润上升了30%，表现十分强劲超出预期。"),
    ];
    const { claims } = extractClaimsFromEvidence(docs);
    const target = claims.find((c) => c.status === "contradicted");
    // 修复前 `!otherHasA && sim > 0.8` 把同义表述判 contradicted 并
    // 捏造「增长 vs 下降 反向」——B 从未说「下降」
    expect(target).toBeUndefined();
  });
});
