/**
 * ★ R27：drainPendingResults 消息边界回投统一收口（pending-results.ts）测试。
 *
 * 覆盖 F1 反双份表的关键行为：
 * - 无待回投内容时 input 逐字节原样返回（缓存安全，不得追加任何文本）
 * - completion 与 watch_match 都回投（A1 watch_patterns 接线后不得吞掉模式命中）
 * - 进程块/子代理块的格式与「以下是用户最新消息」引导句
 * - delegateEngine / takeProcessEvents 缺失时降级不抛错
 */

import { describe, it, expect } from "vitest";
import {
  drainPendingResults,
  formatDelegateResults,
  type PendingProcessEvent,
  type DelegateResultsDrainer,
} from "./pending-results";

function procEvent(p: Partial<PendingProcessEvent> & { sessionId: string; type: string }): PendingProcessEvent {
  return p as PendingProcessEvent;
}

describe("drainPendingResults", () => {
  it("无待回投内容时原样返回 input（缓存安全）", () => {
    const input = "用户原始消息";
    const out = drainPendingResults({}, "s1", input);
    expect(out).toBe(input);
    const out2 = drainPendingResults(
      {
        delegateEngine: { takePendingResults: () => [] } as DelegateResultsDrainer,
        takeProcessEvents: () => [],
      },
      "s1",
      input,
    );
    expect(out2).toBe(input);
  });

  it("completion 与 watch_match 都回投（A1）", () => {
    const out = drainPendingResults(
      {
        takeProcessEvents: () => [
          procEvent({ sessionId: "s1", type: "watch_match", match: "READY", output: "matched", command: "npm run dev" }),
          procEvent({ sessionId: "s1", type: "completion", exitCode: 0, output: "done" }),
        ],
      },
      "s1",
      "hi",
    );
    expect(out).toContain("done");
    expect(out).toContain("matched");
    expect(out).toContain('输出命中模式 "READY"');
    // 只有进程块时补引导句
    expect(out).toContain("以下是用户最新消息");
    expect(out.endsWith("hi")).toBe(true);
  });

  it("子代理结果块 + 进程块同时存在：进程在前，子代理在后", () => {
    const out = drainPendingResults(
      {
        delegateEngine: {
          takePendingResults: () => [{ id: "sub-1", goal: "调研", status: "completed", summary: "结论X" }],
        } as DelegateResultsDrainer,
        takeProcessEvents: () => [procEvent({ sessionId: "s1", type: "completion", exitCode: 1, output: "boom" })],
      },
      "s1",
      "next",
    );
    const procIdx = out.indexOf("后台进程结果");
    const delIdx = out.indexOf("后台子代理结果");
    expect(procIdx).toBeGreaterThanOrEqual(0);
    expect(delIdx).toBeGreaterThan(procIdx);
    expect(out).toContain("结论X");
    expect(out).toContain("退出码 1");
    expect(out.endsWith("next")).toBe(true);
  });

  it("delegateEngine 取走方法缺失（结构化服务引用）时降级跳过", () => {
    const out = drainPendingResults({ delegateEngine: {} as DelegateResultsDrainer }, "s1", "plain");
    expect(out).toBe("plain");
  });

  it("exitCode 缺失显示 unknown；command 摘要入头行", () => {
    const out = drainPendingResults(
      {
        takeProcessEvents: () => [
          procEvent({ sessionId: "s9", type: "completion", output: "o1", command: "node build.js" }),
          procEvent({ sessionId: "s9", type: "completion" }),
        ],
      },
      "s9",
      "q",
    );
    expect(out).toContain("（node build.js）");
    expect(out).toContain("退出码 unknown");
    expect(out).toContain("(无输出)");
  });
});

describe("formatDelegateResults / formatProcessCompletions", () => {
  it("子代理错误结果带「错误:」前缀", () => {
    const out = formatDelegateResults([
      { id: "sub-2", goal: "g", status: "error", summary: "", error: "超时" },
    ]);
    expect(out).toContain("错误: 超时");
    expect(out.startsWith("【后台子代理结果】")).toBe(true);
  });
});
