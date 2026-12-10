/**
 * R28 回归：压缩交接前缀不得在 successor prompt 中被剥掉，
 * 摘要结束标记必须是最后一行；摘要里的 pending 项不能被当成当前指令。
 */

import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CompactionManager } from "./compaction-manager";

describe("CompactionManager R28（摘要交接边界）", () => {
  it("buildSuccessorPrompt 始终恢复强 REFERENCE ONLY 前缀，结束标记在最后", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compact-r28-"));
    try {
      const manager = new CompactionManager({ dataDir: dir, maxSummaryLength: 2000 });
      const older = [
        { role: "user", content: "审查 PR #123 并报告阻塞项" },
        { role: "assistant", content: "已审查，阻塞项是 A、B" },
      ];
      const compaction = manager.buildSummary("s1", older);
      // 模拟 LLM 摘要替换（无前缀、pending 项在末尾）
      const prompt = manager.buildSuccessorPrompt({
        ...compaction,
        summary: "Pending: 审查 PR #123 并报告阻塞项",
      });
      expect(prompt).toContain("[CONTEXT COMPACTION — REFERENCE ONLY]");
      expect(prompt).toContain("If no user message appears AFTER this summary, do nothing");
      expect(prompt).toContain("tools remain fully active");
      expect(prompt.trimEnd().split("\n").at(-1)).toContain("END OF CONTEXT SUMMARY");
      // 前缀必须在摘要正文之前——否则 pending 项落在「摘要之前」位置
      expect(prompt.indexOf("REFERENCE ONLY")).toBeLessThan(prompt.indexOf("Pending:"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
