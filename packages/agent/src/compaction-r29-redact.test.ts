/**
 * R29 C11 回归：压缩派生/持久化/注入全链路确定性脱敏。
 *
 * 治本缺陷：压缩摘要（buildSummary 规则提取逐字复制对话原文）、LLM 摘要 prompt
 * （发给辅助 provider）、successor prompt 注入、长期记忆冲刷、data/compactions/*.json
 * 落盘——此前只有 LLM prompt 里的软性 NEVER-credentials 指令，模型不遵守时凭据
 * 原样进入所有持久化出口。hermes 对位：_redact_compaction_text（redact_derived_text）
 * 在序列化/摘要正文/锚点各点位确定性脱敏，且**先脱敏再截断**（截断先行会把密钥
 * 切成残段逃过正则）。本文件逐出口锁定该纪律。
 */

import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CompactionManager } from "./compaction-manager";
import {
  maybePrepareCompaction,
  discardPreparedCompaction,
} from "./prepared-compaction";
import {
  compactConversationHistory,
  type SessionPersistenceDeps,
  type SessionHistoryEntry,
} from "./session-persistence";

/** 命中 redactSensitiveText openai 模式（sk- + ≥20 字符）的测试凭据。 */
const SECRET = "sk-abcdefghijklmnopqrstuvwxyz123456";
const BODY = SECRET.slice(4); // 脱敏保留前 4 字符（sk-a），身体必须消失

function withTmpDir<T>(fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-r29-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 含凭据的对话夹具：user 触发 keyFacts（"是"），assistant 触发 decisions（"决定"）+ pending（"接下来"）。 */
function credentialTurns(): Array<{ role: string; content: string }> {
  return [
    { role: "user", content: `我的测试密钥是 ${SECRET}，请帮我配置到环境变量` },
    { role: "assistant", content: `已收到，决定使用 ${SECRET} 完成配置` },
    { role: "assistant", content: `接下来还需验证 ${SECRET} 是否生效` },
  ];
}

function makeDeps(
  history: SessionHistoryEntry[],
  extra: Partial<SessionPersistenceDeps>,
  sid: string,
): SessionPersistenceDeps {
  const historyMap = new Map<string, SessionHistoryEntry[]>();
  historyMap.set(sid, history);
  return {
    historyMap,
    sessionDataDir: "",
    sessionPersistenceEnabled: true,
    autoCompactionEnabled: false,
    compactionTokenThreshold: 100_000,
    conversationHistory: historyMap,
    compactionManager: null,
    lifecycleManager: null,
    sessionManager: null,
    memoryHub: null,
    ...extra,
  } as SessionPersistenceDeps;
}

describe("R29 C11：buildSummary 先脱敏再截断", () => {
  it("summary/keyFacts/decisions/pendingItems 全部不含凭据身体", () => {
    withTmpDir((dir) => {
      const cm = new CompactionManager({ dataDir: dir });
      const compaction = cm.buildSummary("r29-c11-summary", credentialTurns());
      expect(compaction.summary).toContain("[REDACTED:");
      expect(compaction.summary).not.toContain(BODY);
      for (const arr of [compaction.keyFacts, compaction.decisions, compaction.pendingItems]) {
        expect(arr.length).toBeGreaterThan(0); // 夹具确实触发了规则提取
        for (const item of arr) expect(item).not.toContain(BODY);
      }
      // 三个数组至少各有一条被脱敏（证明 map 接线而非空数组假绿）
      expect(compaction.keyFacts.some((s) => s.includes("[REDACTED:"))).toBe(true);
      expect(compaction.decisions.some((s) => s.includes("[REDACTED:"))).toBe(true);
      expect(compaction.pendingItems.some((s) => s.includes("[REDACTED:"))).toBe(true);
    });
  });

  it("截断先行会切出残段的场景：maxSummaryLength 很小时凭据仍被完整脱敏", () => {
    withTmpDir((dir) => {
      // 截断点落在密钥身体中间——若先截断再脱敏，残段（无完整前缀+长度门槛）逃过正则
      const cm = new CompactionManager({ dataDir: dir, maxSummaryLength: 120 });
      const compaction = cm.buildSummary("r29-c11-cut", [
        { role: "user", content: `密钥是 ${SECRET}` },
        { role: "assistant", content: `已保存 ${SECRET} 到配置` },
      ]);
      expect(compaction.summary.length).toBeLessThanOrEqual(120);
      expect(compaction.summary).not.toContain(BODY);
      // 密钥身体任何 ≥8 字符连续残段都不得出现
      for (let i = 0; i + 8 <= BODY.length; i++) {
        expect(compaction.summary).not.toContain(BODY.slice(i, i + 8));
      }
    });
  });
});

describe("R29 C11：buildLLMSummaryPrompt 出境脱敏", () => {
  it("对话原文先脱敏再截断，凭据不随 prompt 发给辅助 provider", () => {
    withTmpDir((dir) => {
      const cm = new CompactionManager({ dataDir: dir });
      const prompt = cm.buildLLMSummaryPrompt(credentialTurns());
      expect(prompt).toContain("[REDACTED:");
      expect(prompt).not.toContain(BODY);
      // GAP-11 定界不被破坏
      expect(prompt).toContain("<real_user_turn>");
      expect(prompt).toContain("<assistant_turn>");
    });
  });

  it("截断点落在密钥身体中间时残段不逃逸（slice(0,500) 在脱敏之后）", () => {
    withTmpDir((dir) => {
      const cm = new CompactionManager({ dataDir: dir });
      // 前缀填充把密钥推到 500 字符截断边界上
      const filler = "x".repeat(490);
      const prompt = cm.buildLLMSummaryPrompt([
        { role: "user", content: `${filler} ${SECRET}` },
      ]);
      for (let i = 0; i + 8 <= BODY.length; i++) {
        expect(prompt).not.toContain(BODY.slice(i, i + 8));
      }
    });
  });
});

describe("R29 C11：LLM/prepared 替换后的兜底（successor prompt / 记忆 / 落盘）", () => {
  it("buildSuccessorPrompt 对替换后的 summary/keyFacts/pendingItems 统一脱敏", () => {
    withTmpDir((dir) => {
      const cm = new CompactionManager({ dataDir: dir });
      const base = cm.buildSummary("r29-c11-succ", [
        { role: "user", content: "普通问题" },
        { role: "assistant", content: "普通回答" },
      ]);
      // 模拟 LLM 摘要替换：模型无视 NEVER-credentials 软规则，把凭据写进摘要
      const prompt = cm.buildSuccessorPrompt({
        ...base,
        summary: `用户提供了密钥 ${SECRET}，已配置完成`,
        keyFacts: [`密钥是 ${SECRET}`],
        pendingItems: [`接下来验证 ${SECRET}`],
      });
      expect(prompt).toContain("[REDACTED:");
      expect(prompt).not.toContain(BODY);
      // R28 边界语义不被破坏
      expect(prompt).toContain("[CONTEXT COMPACTION — REFERENCE ONLY]");
    });
  });

  it("buildMemoryEntry 的 content 与 metadata 三数组全部脱敏", () => {
    withTmpDir((dir) => {
      const cm = new CompactionManager({ dataDir: dir });
      const base = cm.buildSummary("r29-c11-mem", [
        { role: "user", content: "普通问题" },
        { role: "assistant", content: "普通回答" },
      ]);
      const entry = cm.buildMemoryEntry({
        ...base,
        summary: `摘要含密钥 ${SECRET}`,
        keyFacts: [`事实 ${SECRET}`],
        decisions: [`决定 ${SECRET}`],
        pendingItems: [`待办 ${SECRET}`],
      });
      expect(entry.content).not.toContain(BODY);
      expect(entry.content).toContain("[REDACTED:");
      for (const arr of [entry.metadata.keyFacts, entry.metadata.decisions, entry.metadata.pendingItems]) {
        expect(arr[0]).toContain("[REDACTED:");
        expect(arr[0]).not.toContain(BODY);
      }
    });
  });

  it("persistCompaction 落盘兜底：替换后的凭据不进 data/compactions/*.json", () => {
    withTmpDir((dir) => {
      const cm = new CompactionManager({ dataDir: dir });
      const sid = "r29-c11-disk";
      const base = cm.buildSummary(sid, [
        { role: "user", content: "普通问题" },
        { role: "assistant", content: "普通回答" },
      ]);
      // ★ 审计 Q7：buildSummary 不再隐式落盘，此处显式提交一次作为基线
      cm.commitSummary(base);
      // 直接调私有落盘口（磁盘是泄漏终点站，必须独立兜底）
      (cm as unknown as { persistCompaction(c: typeof base): void }).persistCompaction({
        ...base,
        summary: `LLM 摘要泄漏 ${SECRET}`,
        keyFacts: [`泄漏事实 ${SECRET}`],
        decisions: [`泄漏决定 ${SECRET}`],
        pendingItems: [`泄漏待办 ${SECRET}`],
      });
      const raw = fs.readFileSync(path.join(dir, `${sid}.json`), "utf-8");
      expect(raw).toContain("[REDACTED:");
      expect(raw).not.toContain(BODY);
      const parsed = JSON.parse(raw) as Array<{ summary: string }>;
      expect(parsed.length).toBe(2); // buildSummary 一次 + 替换落盘一次
    });
  });
});

describe("R29 C11：prepared-compaction 本地回退 prompt 脱敏", () => {
  it("无 CompactionManager 的后台 pass：prompt 先脱敏再截断", async () => {
    const sid = "r29-c11-prep-fallback";
    const history: SessionHistoryEntry[] = [];
    for (let i = 0; i < 10; i++) {
      history.push({ role: "user", content: `问题 ${i} 密钥是 ${SECRET} 请配置` });
      history.push({ role: "assistant", content: `回答 ${i} 已保存 ${SECRET}` });
    }
    let capturedPrompt = "";
    const deps = makeDeps(history, {
      autoCompactionEnabled: true,
      llmSummarizer: async (p: string) => {
        capturedPrompt = p;
        return "后台摘要";
      },
    }, sid);
    try {
      expect(maybePrepareCompaction(deps, sid, 95_000)).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(capturedPrompt).toContain("[REDACTED:");
      expect(capturedPrompt).not.toContain(BODY);
      expect(capturedPrompt).toContain("<real_user_turn>");
    } finally {
      discardPreparedCompaction(sid);
    }
  });
});

describe("R29 C11：session-persistence 无 CompactionManager 回退摘要脱敏", () => {
  it("compactConversationHistory 回退路径：凭据不进 successor 摘要行", async () => {
    const sid = "r29-c11-sp-fallback";
    const history: SessionHistoryEntry[] = [];
    for (let i = 0; i < 8; i++) {
      history.push({ role: "user", content: `问题 ${i}：密钥是 ${SECRET}，请配置` });
      history.push({ role: "assistant", content: `回答 ${i}：已保存 ${SECRET} 到配置` });
    }
    const deps = makeDeps(history, {}, sid);
    await compactConversationHistory(deps, sid);
    const after = deps.conversationHistory.get(sid)!;
    expect(after[0].role).toBe("system");
    const summaryLine = String(after[0].content);
    expect(summaryLine).toContain("[Compacted");
    expect(summaryLine).toContain("[REDACTED:");
    expect(summaryLine).not.toContain(BODY);
  });
});