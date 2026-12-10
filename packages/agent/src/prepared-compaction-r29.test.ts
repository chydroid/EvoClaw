/**
 * R29 C9 回归：预压缩命中后，准备阶段之后纯追加的回合不得落入
 * 「摘要未覆盖、tail 也未保留」的空洞。
 *
 * 旧缺陷：takePreparedSummary 只返回摘要字符串，session-persistence 仍按固定
 * tail-6 切分；准备后追加 2 个回合（user+assistant），摘要只覆盖旧前缀，
 * 新回合既不在摘要里也不在 tail 里 → 用户最新消息凭空消失。
 */

import { describe, it, expect } from "vitest";
import {
  compactConversationHistory,
  type SessionPersistenceDeps,
  type SessionHistoryEntry,
} from "./session-persistence";
import { maybePrepareCompaction, discardPreparedCompaction } from "./prepared-compaction";

function makeHistory(turns: number): SessionHistoryEntry[] {
  const h: SessionHistoryEntry[] = [];
  for (let i = 0; i < turns; i++) {
    h.push({ role: "user", content: `问题 ${i}：请记住细节 ${i}` });
    h.push({ role: "assistant", content: `回答 ${i}：细节 ${i} 已记录` });
  }
  return h;
}

function makeDeps(history: SessionHistoryEntry[], sid: string): SessionPersistenceDeps {
  const map = new Map<string, SessionHistoryEntry[]>();
  map.set(sid, history);
  return {
    historyMap: map,
    conversationHistory: map,
    sessionDataDir: "",
    sessionPersistenceEnabled: true,
    autoCompactionEnabled: true,
    compactionTokenThreshold: 100_000,
    compactionManager: null,
    lifecycleManager: null,
    sessionManager: null,
    memoryHub: null,
    llmSummarizer: async () => "后台摘要：旧前缀的结构化总结",
  } as SessionPersistenceDeps;
}

describe("R29 C9：预压缩命中后的追加回合保留", () => {
  it("准备后追加的完整回合原样进入 tail，不再凭空消失", async () => {
    const sid = "c9-prepared-append";
    const history = makeHistory(10);
    const deps = makeDeps(history, sid);
    // 后台摘要 pass（无 CompactionManager → 本地 prompt 路径）
    expect(maybePrepareCompaction(deps, sid, 95_000)).toBe(true);
    await new Promise((r) => setTimeout(r, 20));

    // 准备后追加 2 个完整回合（P0-9 纯追加布局）
    const appendedUser = "追加的用户问题：请执行 X";
    const appendedAssistant = "追加的助手回答：X 已完成";
    history.push({ role: "user", content: appendedUser });
    history.push({ role: "assistant", content: appendedAssistant });

    await compactConversationHistory(deps, sid);
    const after = deps.conversationHistory.get(sid)!;
    // 摘要行 + 8 条保留（原尾 6 + 新增 2）+ 合成 user 行 = 10
    expect(after.length).toBe(10);
    expect(after[0].role).toBe("system");
    const contents = after.map((e) => String(e.content ?? ""));
    expect(contents.some((c) => c.includes(appendedUser))).toBe(true);
    expect(contents.some((c) => c.includes(appendedAssistant))).toBe(true);
    discardPreparedCompaction(sid);
  });

  it("准备后追加多个回合（4 条）也全部保留", async () => {
    const sid = "c9-prepared-multi-append";
    const history = makeHistory(10);
    const deps = makeDeps(history, sid);
    expect(maybePrepareCompaction(deps, sid, 95_000)).toBe(true);
    await new Promise((r) => setTimeout(r, 20));

    for (let i = 0; i < 2; i++) {
      history.push({ role: "user", content: `追加问题 ${i}` });
      history.push({ role: "assistant", content: `追加回答 ${i}` });
    }
    await compactConversationHistory(deps, sid);
    const after = deps.conversationHistory.get(sid)!;
    expect(after.length).toBe(12); // 摘要 + 10 保留 + 合成 user
    const contents = after.map((e) => String(e.content ?? ""));
    expect(contents.some((c) => c.includes("追加问题 0"))).toBe(true);
    expect(contents.some((c) => c.includes("追加回答 1"))).toBe(true);
    discardPreparedCompaction(sid);
  });
});
