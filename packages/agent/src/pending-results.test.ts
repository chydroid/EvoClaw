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
  formatProcessEvents,
  type PendingProcessEvent,
  type DelegateResultsDrainer,
} from "./pending-results";

function procEvent(p: Partial<PendingProcessEvent> & { sessionId: string; type: string }): PendingProcessEvent {
  return p as PendingProcessEvent;
}

/** R42：drainPendingResults 返回 { input, ackPendingResults }——只取回投文本。 */
function drainText(deps: Parameters<typeof drainPendingResults>[0], sid: string, input: string): string {
  return drainPendingResults(deps, sid, input).input;
}

describe("drainPendingResults", () => {
  it("无待回投内容时原样返回 input（缓存安全）", () => {
    const input = "用户原始消息";
    const out = drainText({}, "s1", input);
    expect(out).toBe(input);
    const out2 = drainText(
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
    const out = drainText(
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
    const out = drainText(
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
    const out = drainText({ delegateEngine: {} as DelegateResultsDrainer }, "s1", "plain");
    expect(out).toBe("plain");
  });

  it("exitCode 缺失显示 unknown；command 摘要入头行", () => {
    const out = drainText(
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

  it("★ R48：后台进程输出回投前脱敏密钥并剥离 ANSI", () => {
    const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
    const out = formatProcessEvents([
      {
        sessionId: "s1",
        type: "completion",
        exitCode: 0,
        command: `echo ${secret}`,
        output: `\x1b[31mtoken=${secret}\x1b[0m`,
      },
    ]);
    expect(out).not.toContain(secret);
    expect(out).not.toContain("\x1b[31m");
    expect(out).toContain("[REDACTED:");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ★ R42（peek/ack 两段式）：回投结果只在 chat 成功后出队。
// 旧 take 语义在 chat 之前就把子代理结果/进程事件取走——chat 抛错即永久丢失。
// ─────────────────────────────────────────────────────────────────────────────

describe("drainPendingResults — peek/ack（R42）", () => {
  it("peek 模式：drain 只查看不出队；ack 之后才出队", () => {
    let queue = [
      { id: "sub-1", goal: "调研", status: "completed", summary: "结论X" },
    ];
    let processQueue = [procEvent({ sessionId: "s1", type: "completion", exitCode: 0, output: "done" })];
    const acks: string[] = [];
    const deps = {
      delegateEngine: {
        peekPendingResults: () => queue.slice(),
        ackPendingResults: () => {
          acks.push("delegate");
          const taken = queue;
          queue = [];
          return taken;
        },
      },
      peekProcessEvents: () => processQueue.slice(),
      ackProcessEvents: () => {
        acks.push("process");
        processQueue = [];
      },
    };

    const drain = drainPendingResults(deps, "s1", "hi");
    expect(drain.input).toContain("结论X");
    expect(drain.input).toContain("done");
    // chat 之前：队列未动
    expect(queue.length).toBe(1);
    expect(processQueue.length).toBe(1);
    expect(acks).toEqual([]);

    drain.ackPendingResults();
    expect(acks).toEqual(["delegate", "process"]);
    expect(queue.length).toBe(0);
    expect(processQueue.length).toBe(0);
  });

  it("peek 模式但 chat 失败（未 ack）：下条消息仍能重投同一结果", () => {
    const queue = [{ id: "sub-9", goal: "g", status: "completed", summary: "重投结论" }];
    const deps = {
      delegateEngine: {
        peekPendingResults: () => queue.slice(),
        ackPendingResults: () => [],
      },
    };
    const first = drainPendingResults(deps, "s1", "m1"); // chat 抛错 → 不 ack
    expect(first.input).toContain("重投结论");
    const second = drainPendingResults(deps, "s1", "m2");
    expect(second.input).toContain("重投结论");
    expect(second.input.endsWith("m2")).toBe(true);
  });

  it("兼容旧 take 语义：只提供 take* 时 ack 为 no-op，input 不变", () => {
    const out = drainPendingResults(
      {
        delegateEngine: {
          takePendingResults: () => [{ id: "sub-1", goal: "g", status: "completed", summary: "S" }],
        } as DelegateResultsDrainer,
      },
      "s1",
      "x",
    );
    expect(out.input).toContain("S");
    expect(() => out.ackPendingResults()).not.toThrow();
  });

  it("无待回投内容时 ack 也是 no-op（不得误出队后续新到结果）", () => {
    let ackCalled = false;
    const out = drainPendingResults(
      {
        delegateEngine: { peekPendingResults: () => [], ackPendingResults: () => { ackCalled = true; return []; } },
      },
      "s1",
      "plain",
    );
    expect(out.input).toBe("plain");
    out.ackPendingResults();
    expect(ackCalled).toBe(false);
  });
});
