/**
 * ★ 2026-12 R15（hermes 压缩门控族对齐）：
 * - 单飞（idle/overflow 交叠不双跑摘要）；
 * - 跳过门（冷却/反抖期内不重烧 LLM 摘要 + 去重阻塞警告）；
 * - 摘要 LLM 时间预算 + finish_reason=length 截断守卫（截断不入库）；
 * - 失败记账接活（自动路径 recordSummaryFailure → 冷却 arm）；
 * - 提交点防膨胀守卫（salvage → 仍膨胀拒绝 + 无效 strike）；
 * - 末条 assistant 回复锚定拉回（死码接线）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  compactConversationHistory,
  warnBlockedOverThreshold,
  clearCompactionBlockedWarning,
  emitCompactionAttemptRecord,
  type SessionPersistenceDeps,
  type SessionHistoryEntry,
} from "../src/session-persistence";
import { CompactionManager } from "../src/compaction-manager";
import * as fs from "fs";

/** 构造会在 salvage 后仍膨胀的 fixture（F1/F2 回归用）：
 *  被压区含 30000 chars 的末条 assistant（守卫激活 + 锚定拉回），
 *  保留段 6 条各 5000 chars → salvage 摘要预算归零后仍净增 → 守卫拒绝提交。 */
function makeGrowingDeps(extra?: Partial<SessionPersistenceDeps>) {
  const history: SessionHistoryEntry[] = [
    { role: "user", content: "o" },
    { role: "assistant", content: "o" },
    { role: "user", content: "o" },
    { role: "assistant", content: "o" },
    { role: "user", content: "o" },
    { role: "assistant", content: "O".repeat(30000) },
  ];
  for (let i = 0; i < 3; i++) {
    history.push({ role: "user", content: "R".repeat(5000) });
    history.push({ role: "assistant", content: "R".repeat(5000) });
  }
  const deps = makeDeps(history, {
    // 超长摘要触发 salvage；锚定回复 + 合成 user 行令压缩后仍净增 → 守卫拒绝提交。
    llmSummarizerOutcome: async () => ({ text: "Z".repeat(60_000), truncated: false }),
    ...extra,
  });
  return deps;
}

function makeHistory(n: number, padChars = 300): SessionHistoryEntry[] {
  const h: SessionHistoryEntry[] = [];
  for (let i = 0; i < n; i++) {
    h.push({ role: "user", content: `turn ${i} question ${"x".repeat(padChars)}` });
    h.push({ role: "assistant", content: `turn ${i} answer ${"y".repeat(padChars)}` });
  }
  return h;
}

function makeDeps(
  history: SessionHistoryEntry[],
  extra?: Partial<SessionPersistenceDeps>,
): SessionPersistenceDeps & { historyMap: Map<string, SessionHistoryEntry[]> } {
  const historyMap = new Map<string, SessionHistoryEntry[]>();
  historyMap.set("s", history);
  const cm = new CompactionManager({ dataDir: "/tmp/evoclaw-r15-compactions-test" });
  return {
    historyMap,
    sessionDataDir: "",
    sessionPersistenceEnabled: true,
    autoCompactionEnabled: true,
    compactionTokenThreshold: 100_000,
    conversationHistory: historyMap,
    compactionManager: cm,
    lifecycleManager: null,
    sessionManager: null,
    memoryHub: null,
    ...extra,
  };
}

describe("R15: 摘要 finish_reason=length 截断守卫", () => {
  it("截断摘要不入库（回退规则摘要 + transient 记账）", async () => {
    const deps = makeDeps(makeHistory(6), {
      llmSummarizerOutcome: async () => ({ text: "A very long summary that got cut...", truncated: true }),
    });
    await compactConversationHistory(deps, "s");
    const after = deps.historyMap.get("s")!;
    const sys = after[0];
    // 截断 → 规则摘要（CompactionManager.buildSummary 产出），非 LLM 文本
    expect(String(sys.content)).not.toContain("A very long summary that got cut");
    // 冷却 arm（transient）→ 跳过门生效
    expect(deps.compactionManager!.shouldSkipCompaction("s")).toBe(true);
  });

  it("正常摘要入库（无截断）", async () => {
    const deps = makeDeps(makeHistory(6), {
      llmSummarizerOutcome: async () => ({ text: "GOOD SUMMARY", truncated: false }),
    });
    await compactConversationHistory(deps, "s");
    const after = deps.historyMap.get("s")!;
    expect(String(after[0].content)).toContain("GOOD SUMMARY");
  });
});

describe("R15: 摘要失败记账接活（自动路径）", () => {
  it("llmSummarizer 抛错 → 回退规则摘要 + 冷却 arm（下轮不再重烧）", async () => {
    const deps = makeDeps(makeHistory(6), {
      llmSummarizer: async () => {
        throw new Error("provider down");
      },
    });
    await compactConversationHistory(deps, "s");
    // 自动路径的失败现在记账（此前只有 idle 路径调 recordSummaryFailure）
    expect(deps.compactionManager!.shouldSkipCompaction("s")).toBe(true);
  });
});

describe("R15: 跳过门（冷却/反抖 + 去重警告）", () => {
  beforeEach(() => clearCompactionBlockedWarning("s"));
  afterEach(() => clearCompactionBlockedWarning("s"));

  it("冷却期内不重烧 LLM 摘要，且按会话去重阻塞警告（仅一次）", async () => {
    const cm = new CompactionManager({ dataDir: "/tmp/evoclaw-r15-compactions-test" });
    // 制造一个已 arm 的冷却（模拟上一次摘要失败）
    cm.recordSummaryFailure("transient", "s");
    const deps = makeDeps(makeHistory(6), {
      compactionManager: cm,
      llmSummarizer: vi.fn(async () => "should not be called"),
    });
    const warnSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await compactConversationHistory(deps, "s");
    // 冷却中 → 未触发新压缩（history 长度不变：仍是原始 12 条）
    expect(deps.historyMap.get("s")!.length).toBe(12);
    // 去重警告只发一次（第二次不重发）
    const warnCallsBefore = warnSpy.mock.calls.length;
    await compactConversationHistory(deps, "s");
    const secondBlocked = warnSpy.mock.calls.slice(warnCallsBefore).filter((c) =>
      String(c[0]).includes("blocked"),
    );
    // 第一次阻塞已发（被前一次调用发出）；第二次去重 → 无新增 blocked 警告
    expect(secondBlocked.length).toBe(0);
    warnSpy.mockRestore();
  });
});

describe("R15: 提交点防膨胀守卫", () => {
  /** hermes 核心契约：大被压区上，超长的 LLM 摘要被 salvage 截到预算内，
   *  已提交的压缩后 transcript 不净增（净增长被挡下）。 */
  it("大被压区 + 超长 LLM 摘要 → salvage 截断，提交后 token 不净增", async () => {
    const { estimateMessagesTokens } = await import("../src/error-classifier");
    const history: SessionHistoryEntry[] = [];
    // 被压区（older）大：6 条各 5000 chars ≈ 7500 tokens（> 4096 → 守卫激活）
    for (let i = 0; i < 3; i++) {
      history.push({ role: "user", content: "O".repeat(5000) });
      history.push({ role: "assistant", content: "O".repeat(5000) });
    }
    // 保留段（recent，keepRecentTurns=3 → 最后 6 条）小
    for (let i = 0; i < 3; i++) {
      history.push({ role: "user", content: `q${i}` });
      history.push({ role: "assistant", content: `a${i}` });
    }
    const beforeTokens = estimateMessagesTokens(history.map((h) => ({ role: h.role, content: h.content })));

    const deps = makeDeps(history, {
      llmSummarizer: vi.fn(async () => "S".repeat(40000)), // 摘要(10000 tokens) > 被压区(7500) → 不 salvage 会净增
    });
    await compactConversationHistory(deps, "s");
    const after = deps.historyMap.get("s")!;
    const afterTokens = estimateMessagesTokens(after.map((h) => ({ role: h.role, content: h.content })));
    // 关键不变量：提交后 token 不净增（salvage 把摘要砍到预算内）
    expect(afterTokens).toBeLessThanOrEqual(beforeTokens);
    // 摘要确实被截断并打上 salvage 标记
    expect(String(after[0].content)).toContain("[summary salvaged to fit]");
  });

  it("小被压区（< 4096 tokens）→ 守卫休眠，小会话压缩照常提交（不回退 R11 行为）", async () => {
    const { estimateMessagesTokens } = await import("../src/error-classifier");
    // 被压区 6 条各 20 chars ≈ 30 tokens（< 4096）→ 守卫休眠
    const history: SessionHistoryEntry[] = [];
    for (let i = 0; i < 3; i++) {
      history.push({ role: "user", content: `u${i} ${"x".repeat(20)}` });
      history.push({ role: "assistant", content: `a${i} ${"y".repeat(20)}` });
    }
    for (let i = 0; i < 3; i++) {
      history.push({ role: "user", content: `u${i}` });
      history.push({ role: "assistant", content: `a${i}` });
    }
    const beforeLen = history.length;
    const deps = makeDeps(history, {});
    await compactConversationHistory(deps, "s");
    const after = deps.historyMap.get("s")!;
    // 休眠守卫 → 压缩照常提交（被压区进摘要，历史变短）
    expect(after.length).toBeLessThan(beforeLen);
    expect(after[0].role).toBe("system");
    // 估算仅用于校验守卫休眠不误伤提交（这里不净增也无妨）
    void estimateMessagesTokens;
  });
});

describe("R15: 单飞（idle/overflow 交叠不双跑摘要）", () => {
  it("交叠调用共享一次摘要（LLM 只调一次）", async () => {
    const deps = makeDeps(makeHistory(10), {
      llmSummarizer: vi.fn(async () => "summary-x"),
    });
    // 两个并发调用（模拟 idle 与 overflow 交叠）
    await Promise.all([
      compactConversationHistory(deps, "s"),
      compactConversationHistory(deps, "s"),
    ]);
    expect((deps.llmSummarizer as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });
});

describe("R15: 末条 assistant 回复锚定拉回", () => {
  it("刚交付的回复落在被压区时，按时间序拉回（摘要之后、保留段之前）", async () => {
    // 7 条：u0 a0 u1 a1 u2 a2 u3（末尾是 user，无 assistant 收尾）
    // keepRecentTurns=1 → 保留段 = 最后 2 条 [a2, u3]；被压区 = [u0,a0,u1,a1,u2]
    // 被压区最后一条可见 assistant = "a1"，不在保留段内 → 应被 splice 到 index 1
    const history: SessionHistoryEntry[] = [];
    for (let i = 0; i < 3; i++) {
      history.push({ role: "user", content: `q${i}` });
      history.push({ role: "assistant", content: `a${i}` });
    }
    history.push({ role: "user", content: "q3" });
    const deps = makeDeps(history, {});
    await compactConversationHistory(deps, "s", 1);
    const after = deps.historyMap.get("s")!;
    // "a1"（被压区最后一条可见 assistant）被拉回
    const hasReanchored = after.some((m) => m.role === "assistant" && m.content === "a1");
    expect(hasReanchored).toBe(true);
  });

  it("刚交付的回复已在保留段内时，不重复插入", async () => {
    const history: SessionHistoryEntry[] = [];
    for (let i = 0; i < 4; i++) {
      history.push({ role: "user", content: `q${i}` });
      history.push({ role: "assistant", content: `a${i}` });
    }
    // keepRecentTurns=1 → 保留段 [a3, q3]；被压区最后 assistant = "a2"
    // 末条回复 a3 已在保留段（不重复插）
    const deps = makeDeps(history, {});
    await compactConversationHistory(deps, "s", 1);
    const after = deps.historyMap.get("s")!;
    const count = after.filter((m) => m.role === "assistant" && m.content === "a3").length;
    expect(count).toBe(1);
  });
});

describe("R15: 内容无关遥测行", () => {
  it("emitCompactionAttemptRecord 输出单行 JSON（不含摘要正文）", () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    emitCompactionAttemptRecord({
      sessionId: "s",
      trigger: "auto",
      outcome: "committed",
      method: "llm",
      tokensBefore: 100,
      tokensAfter: 40,
    });
    const emitted = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("compaction_attempt"));
    expect(emitted.length).toBe(1);
    const record = JSON.parse(emitted[0]);
    expect(record.event).toBe("compaction_attempt");
    expect(record.tokens_before).toBe(100);
    expect(record.tokens_after).toBe(40);
    spy.mockRestore();
  });
});

describe("F1/F2（2026-12-23 审计）：反膨胀拒绝时不产生副作用且回报 false", () => {
  it("守卫拒绝提交 → 返回 false，history 原样，before_compaction / compacted / 长期记忆均不触发", async () => {
    const hookRun = vi.fn(async () => undefined);
    const compacted = vi.fn();
    const store = vi.fn(async () => undefined);
    const deps = makeGrowingDeps({
      pluginManager: { hasHooks: (t: string) => t === "before_compaction", runHooks: hookRun } as any,
      lifecycleManager: { compacted } as any,
      memoryHub: { getLongTerm: () => ({ store }) } as any,
    });
    const before = deps.historyMap.get("s")!;
    const snapshot = before.map((m) => m.content);

    const committed = await compactConversationHistory(deps, "s");
    expect(committed).toBe(false);
    expect(deps.historyMap.get("s")!.map((m) => m.content)).toEqual(snapshot);
    expect(hookRun).not.toHaveBeenCalled();
    expect(compacted).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
  });

  it("正常提交 → 返回 true 且触发 before_compaction / compacted / 长期记忆", async () => {
    const hookRun = vi.fn(async () => undefined);
    const compacted = vi.fn();
    const store = vi.fn(async () => undefined);
    const deps = makeDeps(makeHistory(6), {
      pluginManager: { hasHooks: (t: string) => t === "before_compaction", runHooks: hookRun } as any,
      lifecycleManager: { compacted } as any,
      memoryHub: { getLongTerm: () => ({ store }) } as any,
    });

    const committed = await compactConversationHistory(deps, "s");
    expect(committed).toBe(true);
    expect(hookRun).toHaveBeenCalledTimes(1);
    expect(compacted).toHaveBeenCalledTimes(1);
    expect(store).toHaveBeenCalledTimes(1);
  });
});

describe("审计 Q3: 反抖/失败冷却不跨会话传染", () => {
  it("A 会话两次无效压缩熔断后，B 会话仍可压缩", () => {
    const cm = new CompactionManager({ dataDir: "/tmp/evoclaw-q3-compactions-test" });
    cm.recordCompressionEffect(1000, 1000, "sessA");
    cm.recordCompressionEffect(1000, 1000, "sessA");
    expect(cm.shouldSkipCompaction("sessA")).toBe(true);
    expect(cm.shouldSkipCompaction("sessB")).toBe(false);
  });
  it("A 会话摘要失败冷却不影响 B 会话", () => {
    const cm = new CompactionManager({ dataDir: "/tmp/evoclaw-q3-compactions-test" });
    cm.recordSummaryFailure("no_provider", "sessA");
    expect(cm.shouldSkipCompaction("sessA")).toBe(true);
    expect(cm.shouldSkipCompaction("sessB")).toBe(false);
  });
});

describe("审计 Q7: 守卫拒绝提交时不留摘要链/落盘记录", () => {
  it("压缩被防膨胀守卫拒绝 → getCompactionChain 为空且 dataDir 无该会话文件", () => {
    const dataDir = `/tmp/evoclaw-q7-compactions-${Date.now()}`;
    const cm = new CompactionManager({ dataDir });
    const deps = makeGrowingDeps({ compactionManager: cm });
    return compactConversationHistory(deps, "s").then((committed) => {
      expect(committed).toBe(false);
      expect(cm.getCompactionChain("s")).toEqual([]);
      expect(fs.existsSync(`${dataDir}/s.json`)).toBe(false);
    });
  });
  it("压缩提交成功 → 摘要链恰好一条", async () => {
    const dataDir = `/tmp/evoclaw-q7-compactions-${Date.now()}`;
    const cm = new CompactionManager({ dataDir });
    const deps = makeDeps(makeHistory(6), {
      compactionManager: cm,
      llmSummarizerOutcome: async () => ({ text: "GOOD SUMMARY", truncated: false }),
    });
    expect(await compactConversationHistory(deps, "s")).toBe(true);
    expect(cm.getCompactionChain("s")).toHaveLength(1);
  });
});
