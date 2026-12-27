/**
 * R46 Hermes 对齐回归：
 *   1. 压缩摘要 chronology（对标 813306f5737 / bda91c0c28a）；
 *   2. 派生文本精确密钥脱敏 + 规则代失效（对标 2e349e556ac）。
 */
import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  CompactionManager,
  registerDerivedExactSecrets,
  redactDerivedText,
  getDerivedRedactionGeneration,
} from "./compaction-manager";

describe("R46：压缩摘要 chronology", () => {
  const dirs: string[] = [];
  function manager(): CompactionManager {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compact-r46-"));
    dirs.push(dir);
    return new CompactionManager({ dataDir: dir });
  }
  afterEach(() => {
    registerDerivedExactSecrets([]);
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("上次摘要前的旧轮标注 [SENT BEFORE AN EARLIER SUMMARY]，并声明冲突优先级", () => {
    const cm = manager();
    const prior = cm.buildSummary("s1", [
      { role: "user", content: "始终使用端口 8080" },
      { role: "assistant", content: "已记录" },
    ]);
    const prompt = cm.buildLLMSummaryPrompt(
      [
        { role: "user", content: "始终使用端口 8080" },
        { role: "assistant", content: "已记录" },
        { role: "user", content: prior.summary },
        { role: "user", content: "改用端口 9090" },
        { role: "assistant", content: "已切换" },
      ],
      prior.summary,
    );
    expect(prompt).toContain("[SENT BEFORE AN EARLIER SUMMARY]\n始终使用端口 8080");
    expect(prompt).toContain("where it conflicts with the previous summary or a later turn, it loses");
    expect(prompt).not.toContain("[SENT BEFORE AN EARLIER SUMMARY]\n改用端口 9090");
  });

  it("无上次摘要时行为不变（不引入旧轮标注）", () => {
    const cm = manager();
    const prompt = cm.buildLLMSummaryPrompt([
      { role: "user", content: "做 A" },
      { role: "assistant", content: "完成" },
    ]);
    expect(prompt).not.toContain("SENT BEFORE AN EARLIER SUMMARY");
  });

  it("summary 内容不经精确密钥值泄漏（派生文本强制脱敏）", () => {
    const cm = manager();
    registerDerivedExactSecrets(["my-secret-value-1234"]);
    const compaction = cm.buildSummary("s2", [
      { role: "user", content: "token=my-secret-value-1234 请部署" },
      { role: "assistant", content: "好的" },
    ]);
    expect(compaction.summary).not.toContain("my-secret-value-1234");
    expect(compaction.summary).toContain("[REDACTED]");
  });
});

describe("R46：派生文本精确密钥脱敏", () => {
  afterEach(() => registerDerivedExactSecrets([]));
  it("登记精确密钥后实时脱敏，规则代随注册表变化递增", () => {
    const g0 = getDerivedRedactionGeneration();
    expect(redactDerivedText("value=my-secret-value-1234")).toContain("my-secret-value-1234");
    registerDerivedExactSecrets(["my-secret-value-1234"]);
    expect(getDerivedRedactionGeneration()).toBeGreaterThan(g0);
    expect(redactDerivedText("value=my-secret-value-1234")).toBe("value=[REDACTED]");
  });
});
