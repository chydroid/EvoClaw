/**
 * P1-3（2026-12-24 审计）回归：todo_list 会话键恒 "web-ui"。
 *
 * 多处工具面回退 `currentSessionId || "web-ui"`，而 currentSessionId 普通 chat
 * 从不赋值 → 普通会话共享 "web-ui" 存储。修复后优先取 ALS 上下文里的真实
 * sessionId（llm-caller 派发工具时注入），再退回 currentSessionId。
 */
import { describe, it, expect } from "vitest";
import { runWithToolCallContext } from "@evoclaw/agent";
import { resolveToolSessionId } from "../src/tool-session";

describe("resolveToolSessionId（P1-3）", () => {
  it("ALS 上下文存在时优先返回其 sessionId（而非 web-ui 兜底）", () => {
    const sid = runWithToolCallContext(
      { sessionId: "sess-real-42", runId: "run-1" },
      () => resolveToolSessionId({ currentSessionId: undefined }),
    );
    expect(sid).toBe("sess-real-42");
  });

  it("ALS 的 sessionId 优先于 currentSessionId", () => {
    const sid = runWithToolCallContext(
      { sessionId: "als-sess", runId: "run-1" },
      () => resolveToolSessionId({ currentSessionId: "slash-sess" }),
    );
    expect(sid).toBe("als-sess");
  });

  it("无 ALS 上下文时退回 currentSessionId", () => {
    expect(resolveToolSessionId({ currentSessionId: "slash-sess" })).toBe("slash-sess");
  });

  it("都缺失时才用 web-ui 兜底", () => {
    expect(resolveToolSessionId({ currentSessionId: undefined })).toBe("web-ui");
  });
});
