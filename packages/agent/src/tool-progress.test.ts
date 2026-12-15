/**
 * tool.progress 上报器回归（Hermes tool_progress_relay 对齐）。
 *
 * 缺陷：MCP notifications/progress 被 SDK 丢弃，长时工具调用数分钟无反馈。
 * 修复：每次工具调用绑定节流上报器（首条必发、终态必发、500ms 节流），
 * 通过工具调用 ALS 上下文传给 MCP transport。
 */

import { describe, it, expect, vi } from "vitest";
import { createToolProgressReporter, TOOL_PROGRESS_EVENT } from "./tool-progress";
import { getCurrentToolProgress, runWithToolCallContext } from "./tool-call-context";

describe("createToolProgressReporter（Hermes 节流对齐）", () => {
  it("首条必发、500ms 内的中间更新丢弃、到达 total 的终态必发", () => {
    let clock = 1000;
    const seen: number[] = [];
    const report = createToolProgressReporter(
      (ev) => { seen.push(ev.toolProgress ?? -1); expect(ev.type).toBe(TOOL_PROGRESS_EVENT); },
      { toolName: "mcp__srv__long", toolCallId: "c1", now: () => clock },
    );
    report(1, 10);     // 首条必发
    clock += 100;
    report(2, 10);     // 节流丢弃
    clock += 500;
    report(5, 10);     // 窗口后放行
    report(10, 10);    // 终态必发（无时间间隔要求）
    expect(seen).toEqual([1, 5, 10]);
  });

  it("无 total 时 percent 为 undefined，detail 用原始进度", () => {
    const cb = vi.fn();
    const report = createToolProgressReporter(cb, { toolName: "t" });
    report(42, null, "编译中");
    const ev = cb.mock.calls[0][0];
    expect(ev.toolProgressPercent).toBeUndefined();
    expect(ev.toolProgress).toBe(42);
    expect(ev.detail).toBe("编译中");
  });

  it("UI sink 抛错不影响工具调用", () => {
    const report = createToolProgressReporter(() => { throw new Error("UI gone"); }, { toolName: "t" });
    expect(() => report(1, 2)).not.toThrow();
  });

  it("无回调时返回 no-op", () => {
    const report = createToolProgressReporter(undefined, { toolName: "t" });
    expect(() => report(1, 2)).not.toThrow();
  });
});

describe("工具调用 ALS 上下文", () => {
  it("上下文内可取到 reporter，上下文外为 null", () => {
    const report = createToolProgressReporter(vi.fn(), { toolName: "t" });
    expect(getCurrentToolProgress()).toBeNull();
    runWithToolCallContext({ sessionId: "s", runId: "r", reportProgress: report }, () => {
      expect(getCurrentToolProgress()).toBe(report);
    });
    expect(getCurrentToolProgress()).toBeNull();
  });
});
