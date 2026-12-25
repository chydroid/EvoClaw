import { describe, it, expect } from "vitest";
import { classifyLLMError, LLMErrorType } from "./error-classifier";
import { resolveFailoverReason, classify413Reason, is413ByteCapText } from "./failover-policy";

/**
 * R41 回归：413 只说明「某个尺寸超了」，必须按措辞分流。
 * hermes ee8a1cb534 / e0bd134b98 同族——旧实现一律 payload_too_large，
 * 限流（Groq 413 TPM）压完重试仍 413，字节上限走 token 压缩也压不下来。
 */
describe("R41 413 分类：按措辞分流", () => {
  const cases: Array<[string, string, LLMErrorType]> = [
    // Groq 用 413 表达 TPM 限流 → 退避，不压缩
    ["Request too large on TPM: Limit 6000, Requested 36000. Please reduce tokens", "rate_limit", LLMErrorType.RATE_LIMIT],
    ["413: tokens per minute limit reached, retry after 20s", "rate_limit", LLMErrorType.RATE_LIMIT],
    // token 窗口溢出 → 压缩对话
    ["413 Maximum context length is 8192 tokens, however you requested 12000", "context_overflow", LLMErrorType.CONTEXT_OVERFLOW],
    ["prompt is too long: 210000 tokens > 200000 maximum", "context_overflow", LLMErrorType.CONTEXT_OVERFLOW],
    // 请求体字节上限 → 缩附件/字节压缩
    ["413 Request Entity Too Large: request body exceeds 5242880 bytes", "payload_too_large", LLMErrorType.PAYLOAD_TOO_LARGE],
    ["decoded body exceeds 50331648 bytes", "payload_too_large", LLMErrorType.PAYLOAD_TOO_LARGE],
    // 无任何措辞 → 保守默认字节上限（保留原恢复路径）
    ["413 error", "payload_too_large", LLMErrorType.PAYLOAD_TOO_LARGE],
  ];

  it.each(cases)("failover-policy 与 error-classifier 同判：%s", (text, reason, type) => {
    expect(resolveFailoverReason(413, text)).toBe(reason);
    const c = classifyLLMError(413, text);
    expect(c.reason).toBe(reason);
    expect(c.type).toBe(type);
    expect(c.retryable).toBe(true);
  });

  it("限流 413 不压缩（shouldCompact=false），窗口/字节 413 才压缩", () => {
    expect(classifyLLMError(413, "Request too large on TPM: Limit 6000").shouldCompact).toBe(false);
    expect(classifyLLMError(413, "maximum context length is 8192 tokens").shouldCompact).toBe(true);
    expect(classifyLLMError(413, "request body exceeds 1000000 bytes").shouldCompact).toBe(true);
  });

  it("classify413Reason 默认字节上限", () => {
    expect(classify413Reason("")).toBe("payload_too_large");
    expect(classify413Reason(undefined)).toBe("payload_too_large");
    expect(is413ByteCapText("request body exceeds 10 MB")).toBe(true);
    expect(is413ByteCapText("tokens per minute")).toBe(false);
  });
});

describe("R41 hosted 400 字节上限（hermes ee8a1cb534 同族）", () => {
  it("message size (N bytes) 走字节压缩而非 format_error", () => {
    const c = classifyLLMError(400, "The message size (40000000 bytes) exceeds 30.000MB limit.");
    expect(c.reason).toBe("payload_too_large");
    expect(c.type).toBe(LLMErrorType.PAYLOAD_TOO_LARGE);
    expect(c.retryable).toBe(true);
  });

  it("NVIDIA NIM 'make sure your payload is below' 走字节压缩", () => {
    const c = classifyLLMError(400, "Please make sure your payload is below 26214400 bytes in size");
    expect(c.reason).toBe("payload_too_large");
  });
});

describe("R41 收窄误判：TPM / 字节措辞不再当成窗口溢出", () => {
  it("裸 'token limit' + TPM 措辞不判 context_overflow", () => {
    expect(resolveFailoverReason(undefined, "Request too large on TPM: Limit 6000")).not.toBe("context_overflow");
    expect(resolveFailoverReason(400, "rate limit: token limit reached for this minute")).not.toBe("context_overflow");
  });

  it("request_too_large 无 token 措辞不判 context_overflow", () => {
    // policy 层（400 兜底保持 format_error 旧口径，但绝不能再当窗口溢出）；
    // classifier 层给出字节超限恢复。
    expect(resolveFailoverReason(400, "request_too_large: Request exceeds the maximum size")).not.toBe("context_overflow");
    const c = classifyLLMError(400, "request_too_large: Request exceeds the maximum size");
    expect(c.reason).toBe("payload_too_large");
    expect(c.retryable).toBe(true);
  });

  it("token 计数式超限仍判 context_overflow", () => {
    expect(resolveFailoverReason(400, "token limit exceeded for input")).toBe("context_overflow");
    expect(resolveFailoverReason(undefined, "request_too_large - input token count exceeds limit")).toBe("context_overflow");
  });
});
