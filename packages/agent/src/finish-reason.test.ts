/**
 * finish-reason.test — R19A finish_reason wire 归一化（对标 hermes normalize_finish_reason）。
 * 关键回归：Gemini 前缀 OpenAI 兼容网关的大写 MAX_TOKENS 必须折成 "length"，
 * 否则 llm-caller 的 `=== "length"` 截断恢复链对这些网关静默失效。
 */
import { describe, it, expect } from "vitest";
import { normalizeFinishReason } from "./finish-reason";

describe("normalizeFinishReason（hermes _FINISH_REASON_ALIASES 同款契约）", () => {
  it("大写 MAX_TOKENS → length（Gemini 前缀兼容网关）", () => {
    expect(normalizeFinishReason("MAX_TOKENS")).toBe("length");
    expect(normalizeFinishReason("Max_Tokens")).toBe("length");
  });

  it("大写 STOP / end → stop", () => {
    expect(normalizeFinishReason("STOP")).toBe("stop");
    expect(normalizeFinishReason("end")).toBe("stop");
    expect(normalizeFinishReason("END")).toBe("stop");
  });

  it("旧拼写 function_call → tool_calls", () => {
    expect(normalizeFinishReason("function_call")).toBe("tool_calls");
    expect(normalizeFinishReason("FUNCTION_CALL")).toBe("tool_calls");
  });

  it("契约值原样字节返回（缓存安全）", () => {
    expect(normalizeFinishReason("length")).toBe("length");
    expect(normalizeFinishReason("stop")).toBe("stop");
    expect(normalizeFinishReason("tool_calls")).toBe("tool_calls");
    expect(normalizeFinishReason("content_filter")).toBe("content_filter");
  });

  it("未知小写值透传（不误折）", () => {
    expect(normalizeFinishReason("unknown_reason")).toBe("unknown_reason");
  });

  it("非字符串（Poolside 整数）先转字符串再归一；空值透传", () => {
    expect(normalizeFinishReason(2)).toBe("2");
    expect(normalizeFinishReason(null)).toBe(null);
    expect(normalizeFinishReason(undefined)).toBe(undefined);
    expect(normalizeFinishReason("")).toBe("");
  });
});
