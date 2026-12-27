import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { SessionManager } from "./session-manager";
import { isSyntheticUserRow, SYNTHETIC_USER_ROW_PREFIXES } from "./synthetic-user";
import { clearSessionContext, getUsageAnchorRegistry } from "./session-persistence";
import { discardPreparedCompaction, preparedCompactionStats } from "./prepared-compaction";

describe("R45 Hermes 对齐：合成 user 行 / 会话预览 / 锚清理", () => {
  it("运行时 user 前缀（含 Cronjob Response: 与 LSP 提示）识别为合成行", () => {
    expect(isSyntheticUserRow("Cronjob Response: nightly-ops\n(job_id: j1)\nDeploy finished cleanly.")).toBe(true);
    expect(isSyntheticUserRow("[System note: the language server reported problems in files you edited this turn, ...]")).toBe(true);
    expect(SYNTHETIC_USER_ROW_PREFIXES).toContain("Cronjob Response: ");
    expect(isSyntheticUserRow("请帮我分析一下这份报告")).toBe(false);
    expect(isSyntheticUserRow("Cronjob Response 的原理是什么")).toBe(false);
  });

  it("会话列表预览跳过合成行，取真实用户首条消息", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-r45-preview-"));
    try {
      const mgr = new SessionManager({ sessionsDir: dir });
      mgr.createSession("default", { sessionId: "cron-sess" });
      mgr.appendTurn("default", "cron-sess", { role: "user", content: "Cronjob Response: nightly-ops\nDeploy finished cleanly." });
      mgr.appendTurn("default", "cron-sess", { role: "user", content: "请帮我分析季度报告" });
      const info = mgr.listSessions("default").find((s) => s.sessionId === "cron-sess");
      expect(info?.preview).toContain("请帮我分析季度报告");
      expect(info?.preview).not.toContain("Cronjob Response");
      expect(info?.title).not.toContain("Cronjob Response");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clearSessionContext 清理 usage anchor 与预压缩候选", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-r45-anchor-"));
    const sid = "r45-reset-sess";
    try {
      const history = new Map<string, Array<{ role: string; content: string }>>();
      history.set(sid, [{ role: "user", content: "hello" }]);
      getUsageAnchorRegistry().set(sid, {
        fingerprint: "fp",
        promptTokens: 100,
        messagesHash: "h",
      } as never);
      discardPreparedCompaction(sid);
      const deps = {
        conversationHistory: history,
        sessionDataDir: dir,
        sessionPersistenceEnabled: false,
        autoCompactionEnabled: true,
        compactionTokenThreshold: 10,
        llmSummarizer: async () => "summary",
        compactionManager: null,
        lifecycleManager: null,
        sessionManager: null,
        memoryHub: null,
      } as never;
      clearSessionContext(deps, sid);
      expect(getUsageAnchorRegistry().get(sid)).toBeUndefined();
      expect(preparedCompactionStats(sid).hasEntry).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
