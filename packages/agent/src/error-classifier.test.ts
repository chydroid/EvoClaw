import { describe, it, expect } from "vitest";
import {
  classifyLLMError,
  isContextOverflowError,
  isRateLimitError,
  isContentPolicyError,
  isSslCertError,
  isModelNotFoundError,
  isUpstreamRateLimitError,
  isOutputCapError,
  parseAvailableOutputTokens,
  estimateTokensFromText,
  estimateMessagesTokens,
  formatClassifiedErrorForUser,
  LLMErrorType,
} from "../src/error-classifier";
import {
  CONTENT_POLICY_BLOCKED_PATTERNS,
  MODEL_NOT_FOUND_PATTERNS as MODEL_NOT_FOUND_PATTERNS_TEXT,
  resolveFailoverReason,
} from "../src/failover-policy";

describe("classifyLLMError", () => {
  describe("HTTP status code classification", () => {
    it("should classify 429 as rate limit", () => {
      const result = classifyLLMError(429);
      expect(result.type).toBe(LLMErrorType.RATE_LIMIT);
      expect(result.retryable).toBe(true);
      expect(result.shouldRotateAuth).toBe(true);
    });

    it("should classify 401 as auth error", () => {
      const result = classifyLLMError(401);
      expect(result.type).toBe(LLMErrorType.AUTH);
      expect(result.retryable).toBe(false);
    });

    it("should classify 403 as auth error", () => {
      const result = classifyLLMError(403);
      expect(result.type).toBe(LLMErrorType.AUTH);
    });

    // ★ v36（对标 hermes `_status_403` / `_V_AUTH_FALLBACK`）：403 三种语义
    //   必须分开处理。此前一律 AUTH + shouldSkipProvider → 健康 provider
    //   被拉黑 300s，且给用户「请检查 API Key」的错误指引。
    describe("403 三分解", () => {
      it("额度墙 → BILLING + 跳过该 provider", () => {
        const r = classifyLLMError(403, "Budget limit exceeded (monthly limit)");
        expect(r.type).toBe(LLMErrorType.BILLING);
        expect(r.reason).toBe("billing");
        expect(r.shouldSkipProvider).toBe(true);
        expect(r.retryable).toBe(false);
      });

      it("WAF/CDN 挑战页 → UPSTREAM_BLOCKED + 换人不熔断", () => {
        const r = classifyLLMError(403, "<html><title>Attention Required! | Cloudflare</title></html>");
        expect(r.type).toBe(LLMErrorType.UPSTREAM_BLOCKED);
        expect(r.reason).toBe("upstream_blocked");
        expect(r.shouldSkipProvider).toBe(false);
        expect(r.shouldFallbackWithoutBench).toBe(true);
        expect(r.shouldRotateAuth).toBe(false);
        expect(r.retryable).toBe(false);
      });

      it("裸 403（含空响应体）→ AUTH 但换人不熔断、不轮换 key", () => {
        const r = classifyLLMError(403);
        expect(r.type).toBe(LLMErrorType.AUTH);
        expect(r.shouldSkipProvider).toBe(false);
        expect(r.shouldFallbackWithoutBench).toBe(true);
        expect(r.shouldRotateAuth).toBe(false);
        expect(r.retryable).toBe(false);
        // 措辞不得谎称凭证问题
        expect(r.message).not.toContain("Authentication failed");
      });

      it("401 仍是确定的凭证失败 → 跳过 + 轮换", () => {
        const r = classifyLLMError(401);
        expect(r.type).toBe(LLMErrorType.AUTH);
        expect(r.shouldSkipProvider).toBe(true);
        expect(r.shouldRotateAuth).toBe(true);
        expect(r.shouldFallbackWithoutBench).toBeUndefined();
      });
    });

    it("should classify 402 as billing error", () => {
      const result = classifyLLMError(402);
      expect(result.type).toBe(LLMErrorType.BILLING);
      expect(result.retryable).toBe(false);
    });
  });

  describe("Context overflow detection", () => {
    it("should detect context length exceeded message", () => {
      const result = classifyLLMError(undefined, "context length exceeded for model gpt-4");
      expect(result.type).toBe(LLMErrorType.CONTEXT_OVERFLOW);
      expect(result.shouldCompact).toBe(true);
    });

    it("should detect input too long message", () => {
      const result = classifyLLMError(undefined, "input is too long, reduce the length");
      expect(result.type).toBe(LLMErrorType.CONTEXT_OVERFLOW);
      expect(result.shouldCompact).toBe(true);
    });

    it("should detect token limit message", () => {
      const result = classifyLLMError(undefined, "input exceeds the maximum number of tokens");
      expect(result.type).toBe(LLMErrorType.CONTEXT_OVERFLOW);
    });

    it("should detect context window error", () => {
      const result = classifyLLMError(undefined, "maximum context length exceeded");
      expect(result.type).toBe(LLMErrorType.CONTEXT_OVERFLOW);
    });

    it("should detect request too large", () => {
      const result = classifyLLMError(undefined, "request_too_large - input token count exceeds limit");
      expect(result.type).toBe(LLMErrorType.CONTEXT_OVERFLOW);
    });
  });

  describe("Rate limit detection", () => {
    it("should detect rate limit in error text", () => {
      const result = classifyLLMError(undefined, "rate limit exceeded, try again in 10s");
      expect(result.type).toBe(LLMErrorType.RATE_LIMIT);
      expect(result.backoffMs).toBeGreaterThan(0);
    });

    it("should detect throttling message", () => {
      const result = classifyLLMError(undefined, "requests too frequent, throttled");
      expect(result.type).toBe(LLMErrorType.RATE_LIMIT);
    });

    it("should detect quota exceeded", () => {
      const result = classifyLLMError(undefined, "quota exceeded for api key");
      expect(result.type).toBe(LLMErrorType.RATE_LIMIT);
    });

    it("should parse retry-after header", () => {
      const result = classifyLLMError(undefined, "retry after 30 seconds");
      expect(result.type).toBe(LLMErrorType.RATE_LIMIT);
      // Retry-After 契约场景下 backoff 不再被 30s 上限截断，
      // 上限提升至 5 分钟以尊重 provider 的 Retry-After 要求。
      // positive jitter 模式会在 base 上增加最多 30%，因此
      // 30s * 1.0 ~ 30s * 1.3 = 30000 ~ 39000
      expect(result.backoffMs).toBeGreaterThanOrEqual(29000);
      expect(result.backoffMs).toBeLessThanOrEqual(40000);
      expect(result.hasRetryAfterContract).toBe(true);
    });
  });

  describe("Auth error detection", () => {
    it("should detect invalid api key", () => {
      const result = classifyLLMError(undefined, "invalid api key provided");
      expect(result.type).toBe(LLMErrorType.AUTH);
    });

    it("should detect unauthorized", () => {
      const result = classifyLLMError(undefined, "unauthorized access denied");
      expect(result.type).toBe(LLMErrorType.AUTH);
    });

    it("should detect authentication failed", () => {
      const result = classifyLLMError(undefined, "authentication failed for this provider");
      expect(result.type).toBe(LLMErrorType.AUTH);
    });
  });

  describe("Billing error detection", () => {
    it("should detect insufficient quota", () => {
      const result = classifyLLMError(undefined, "insufficient_quota for this model");
      expect(result.type).toBe(LLMErrorType.BILLING);
    });

    it("should detect account balance issue", () => {
      const result = classifyLLMError(undefined, "account balance is insufficient");
      expect(result.type).toBe(LLMErrorType.BILLING);
    });

    it("should detect subscription issue", () => {
      const result = classifyLLMError(undefined, "subscription has expired");
      expect(result.type).toBe(LLMErrorType.BILLING);
    });
  });

  describe("Timeout detection", () => {
    it("should detect timeout error", () => {
      const result = classifyLLMError(undefined, "request timed out after 30s");
      expect(result.type).toBe(LLMErrorType.TIMEOUT);
    });

    it("should detect ECONNRESET", () => {
      const result = classifyLLMError(undefined, "ECONNRESET error");
      expect(result.type).toBe(LLMErrorType.TIMEOUT);
    });
  });

  describe("Unknown error", () => {
    it("should classify unrecognizable errors as unknown", () => {
      // 5xx 现在归类为 PROVIDER_ERROR（可重试），不再落入 UNKNOWN
      // 使用无 status code 的不可识别错误测试 UNKNOWN 分支
      const result = classifyLLMError(undefined, "something went wrong");
      expect(result.type).toBe(LLMErrorType.UNKNOWN);
      // ★ v35：对标 hermes `_V_UNKNOWN = _v(_R.unknown)` —— 默认 retryable=True
      //   （"Unclassifiable — retry with backoff"）。此前标 false，caller 却把
      //   UNKNOWN 当成功路径处理（recordProviderSuccess + 空回复），既没退避
      //   也没 failover，整轮空转。
      expect(result.retryable).toBe(true);
    });

    it("should classify 5xx errors as provider_error (retryable)", () => {
      const result = classifyLLMError(500, "internal server error");
      expect(result.type).toBe(LLMErrorType.PROVIDER_ERROR);
      expect(result.retryable).toBe(true);
    });

    it("should classify empty error as unknown", () => {
      const result = classifyLLMError(undefined, "");
      expect(result.type).toBe(LLMErrorType.UNKNOWN);
    });
  });
});

describe("isContextOverflowError", () => {
  it("should return true for context overflow message", () => {
    expect(isContextOverflowError(undefined, "context length exceeded")).toBe(true);
  });

  it("should return false for non-overflow message", () => {
    expect(isContextOverflowError(undefined, "some other error")).toBe(false);
  });

  it("should return false for empty message", () => {
    expect(isContextOverflowError(undefined, "")).toBe(false);
  });
});

// ── ★ hermes 对齐 R10：output-cap 分类（is_output_cap_error 语义移植）──────
describe("isOutputCapError", () => {
  it("OpenAI 式 max_tokens too large（含 reduce the length 措辞）是 output-cap 而非 overflow", () => {
    // 该文本同时命中 /reduce.the.length/i——若先走 CONTEXT_OVERFLOW 会触发压缩死循环
    const msg = "Invalid request: max_tokens is too large: 1000000. This model supports at most 32768 output tokens. Please reduce the length of max_tokens.";
    expect(isOutputCapError(400, msg)).toBe(true);
  });

  it("max_tokens must be less than N 是 output-cap", () => {
    expect(isOutputCapError(400, "max_tokens must be less than 65536")).toBe(true);
  });

  it("真输入超长不是 output-cap（input overflow 信号优先）", () => {
    expect(isOutputCapError(400, "This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens.")).toBe(false);
  });

  it("非 400/422 状态码不判 output-cap", () => {
    expect(isOutputCapError(500, "max_tokens is too large")).toBe(false);
  });

  it("classifyLLMError 把 output-cap 归为 OUTPUT_CAP（不触发压缩）", () => {
    const r = classifyLLMError(400, "max_tokens is too large: 1000000. Maximum is 32768.");
    expect(r.type).toBe(LLMErrorType.OUTPUT_CAP);
    expect(r.shouldCompact).toBe(false);
    expect(r.retryable).toBe(true);
    expect(r.parsedOutputCap).toBe(32768);
  });
});

describe("parseAvailableOutputTokens", () => {
  it("解析 'Maximum is N'", () => {
    expect(parseAvailableOutputTokens("max_tokens is too large: 1000000. Maximum is 32768")).toBe(32768);
  });

  it("解析 'must be less than N'", () => {
    expect(parseAvailableOutputTokens("max_tokens must be less than 65536")).toBe(65536);
  });

  it("解析 'up to N'", () => {
    expect(parseAvailableOutputTokens("max_tokens can be up to 8192")).toBe(8192);
  });

  it("无数字返回 null", () => {
    expect(parseAvailableOutputTokens("something failed")).toBeNull();
  });

  it("滤掉过小数字（HTTP 状态码类）", () => {
    expect(parseAvailableOutputTokens("error 400 near max_tokens")).toBeNull();
  });
});

describe("isRateLimitError", () => {
  it("should return true for 429 status", () => {
    expect(isRateLimitError(429)).toBe(true);
  });

  it("should return true for rate limit message", () => {
    expect(isRateLimitError(undefined, "rate limit exceeded")).toBe(true);
  });

  it("should return false for other error", () => {
    expect(isRateLimitError(500, "server error")).toBe(false);
  });
});

describe("estimateTokensFromText", () => {
  it("should estimate tokens based on character count", () => {
    expect(estimateTokensFromText("hello")).toBe(2);
    expect(estimateTokensFromText("")).toBe(0);
  });

  it("should round up", () => {
    const longText = "x".repeat(100);
    expect(estimateTokensFromText(longText)).toBe(25);
  });
});

describe("estimateMessagesTokens", () => {
  it("should sum tokens across messages", () => {
    const messages = [
      { role: "system", content: "Hello world" },
      { role: "user", content: "How are you?" },
    ];
    expect(estimateMessagesTokens(messages)).toBeGreaterThan(0);
  });

  it("should handle null content", () => {
    const messages = [
      { role: "user", content: "hi" },
      { role: "assistant", content: null },
    ];
    expect(estimateMessagesTokens(messages)).toBeGreaterThan(0);
  });

  it("should return 0 for empty messages", () => {
    expect(estimateMessagesTokens([])).toBe(0);
  });
});

// ── fix-1: 新增错误类型测试 ──

describe("fix-1: SSL certificate errors", () => {
  it("should classify SSL cert error as non-retryable", () => {
    const result = classifyLLMError(undefined, "SSL certificate verify failed");
    expect(result.type).toBe(LLMErrorType.SSL_CERT);
    expect(result.retryable).toBe(false);
    expect(result.shouldSkipProvider).toBe(true);
    expect(result.shouldRotateAuth).toBe(false);
    expect(result.backoffMs).toBe(0);
  });

  it("should detect self-signed certificate", () => {
    const result = classifyLLMError(undefined, "self.signed.certificate in chain");
    expect(result.type).toBe(LLMErrorType.SSL_CERT);
  });

  it("should detect expired certificate", () => {
    const result = classifyLLMError(undefined, "CERT_HAS_EXPIRED");
    expect(result.type).toBe(LLMErrorType.SSL_CERT);
  });

  it("should detect via isSslCertError helper", () => {
    expect(isSslCertError(undefined, "ssl cert verify failed")).toBe(true);
    expect(isSslCertError(undefined, "some other error")).toBe(false);
  });
});

describe("fix-1: Content policy errors", () => {
  it("should classify content policy as non-retryable", () => {
    const result = classifyLLMError(undefined, "content policy violation");
    expect(result.type).toBe(LLMErrorType.CONTENT_POLICY);
    expect(result.retryable).toBe(false);
    expect(result.shouldSkipProvider).toBe(true);
    expect(result.shouldRotateAuth).toBe(false);
  });

  it("should detect content_filter", () => {
    const result = classifyLLMError(undefined, "content_filter triggered");
    expect(result.type).toBe(LLMErrorType.CONTENT_POLICY);
  });

  it("should detect safety flag", () => {
    const result = classifyLLMError(undefined, "flagged by safety filter");
    expect(result.type).toBe(LLMErrorType.CONTENT_POLICY);
  });

  it("should detect ResponsibleAiPolicyViolation", () => {
    const result = classifyLLMError(undefined, "ResponsibleAiPolicyViolation detected");
    expect(result.type).toBe(LLMErrorType.CONTENT_POLICY);
  });

  it("should detect via isContentPolicyError helper", () => {
    expect(isContentPolicyError(undefined, "content policy violation")).toBe(true);
    expect(isContentPolicyError(451, "")).toBe(true);
    expect(isContentPolicyError(500, "server error")).toBe(false);
  });

  it("★ 403 + 「our safety system」必须判 content_policy，不得落到 AUTH", () => {
    // v34 实证（server log）：provider 返回
    //   HTTP 403 {"message":"...rejected as a result of our safety system..."}
    // 旧模式只认 `safety filter`，于是走到 403→AUTH：provider 被 skip 300s、
    // 同一提示词换 provider 再发一次，必然再被拒。hermes 在状态码分类**之前**
    // 判安全拒绝（safety refusal beats status code）。
    const r = classifyLLMError(403, '{"error":{"message":"Your request was rejected as a result of our safety system."}}');
    expect(r.type).toBe(LLMErrorType.CONTENT_POLICY);
    expect(r.retryable).toBe(false);
  });

  it("★ hermes 精选措辞表逐条生效", () => {
    const phrases = [
      "flagged for possible cybersecurity risk",
      "trusted access for cyber",
      "violates our usage policies",
      "your request was flagged by",
      "prompt was flagged by our safety",
      "responses cannot be generated due to safety",
      "data_inspection_failed",
      "new_sensitive",
      "content exists risk",
      "data may contain inappropriate content",
    ];
    for (const p of phrases) {
      expect(isContentPolicyError(400, p), p).toBe(true);
    }
  });

  it("★ 泛化词 'policy' 不得把计费/鉴权误判为内容策略", () => {
    expect(isContentPolicyError(402, "billing policy requires payment")).toBe(false);
    expect(isContentPolicyError(401, "invalid api key")).toBe(false);
  });

  it("★ 451 必须判 content_policy（不得落到 unknown/transient 反复重试）", () => {
    // isContentPolicyError 早已特判 451，主分类器此前没有对应分支 → 451 被
    // 当成 unknown 反复重试 + 换 provider 重发。同一类漂移。
    const r = classifyLLMError(451, "Unavailable For Legal Reasons");
    expect(r.type).toBe(LLMErrorType.CONTENT_POLICY);
    expect(r.shouldSkipProvider).toBe(true);
    expect(r.retryable).toBe(false);
    expect(r.reason).toBe("content_policy_blocked");
    // 两条分类路径对 451 必须一致
    expect(resolveFailoverReason(451, "Unavailable For Legal Reasons")).toBe("content_policy_blocked");
  });

  it("★ 两条分类路径（resolveFailoverReason / classifyLLMError）必须同源", () => {
    // v34 治本回归：content-policy 措辞此前在 failover-policy.ts（子串）与
    // error-classifier.ts（正则）各存一份，已经漂移。现在唯一真相在
    // failover-policy.ts:CONTENT_POLICY_BLOCKED_PATTERNS，两处必须同判。
    for (const p of CONTENT_POLICY_BLOCKED_PATTERNS) {
      const text = `Request refused: ${p}.`;
      // 路径 1：resolveFailoverReason 的 reason 分类
      expect(resolveFailoverReason(400, text), p).toBe("content_policy_blocked");
      // 路径 2：classifyLLMError 的 LLMErrorType 分类
      expect(classifyLLMError(400, text).type, p).toBe(LLMErrorType.CONTENT_POLICY);
    }
  });
});

describe("fix-1: Model not found errors", () => {
  it("should classify 404 with model_not_found pattern", () => {
    const result = classifyLLMError(404, "model gpt-5 does not exist");
    expect(result.type).toBe(LLMErrorType.MODEL_NOT_FOUND);
    expect(result.retryable).toBe(false);
    expect(result.shouldSkipProvider).toBe(true);
  });

  it("should classify 404 without specific text as model_not_found", () => {
    const result = classifyLLMError(404, "model not found");
    expect(result.type).toBe(LLMErrorType.MODEL_NOT_FOUND);
  });

  it("404 措辞不匹配任何模式时仍归 model_not_found（不得落成可重试 provider_error）", () => {
    // ★ v34 实证：OpenRouter 下线 slug 的 404 措辞未命中旧模式表 → 旧实现返回
    //   { type: PROVIDER_ERROR, retryable: true, reason: "model_not_found" }
    //   ——对象自相矛盾，且与 resolveFailoverReason(404) 相反，导致过载阶梯
    //   重试一个已下线的模型 27 次。
    const result = classifyLLMError(404, "some gateway said no");
    expect(result.type).toBe(LLMErrorType.MODEL_NOT_FOUND);
    expect(result.retryable).toBe(false);
    expect(result.isTransient).toBe(false);
    expect(result.shouldSkipProvider).toBe(true);
    expect(result.reason).toBe("model_not_found");
  });

  it("404 两条路径（reason 与 classifier）对下线措辞同判", () => {
    // 实测原文（DOTS3/OpenRouter 网关）
    const text =
      "OpenRouterFree: dots-studio/dots-3-note-preview:free is no longer available on OpenRouter: " +
      "no provider serves this model anymore. See available models at https://openrouter.ai/models";
    expect(resolveFailoverReason(404, text)).toBe("model_not_found");
    const result = classifyLLMError(404, text);
    expect(result.type).toBe(LLMErrorType.MODEL_NOT_FOUND);
    expect(result.reason).toBe("model_not_found");
    expect(result.retryable).toBe(false);
    expect(result.shouldSkipProvider).toBe(true);
  });

  it("MODEL_NOT_FOUND 措辞表逐条：两条路径同判", () => {
    for (const phrase of MODEL_NOT_FOUND_PATTERNS_TEXT) {
      const text = `HTTP 404: ${phrase}`;
      expect(resolveFailoverReason(404, text), phrase).toBe("model_not_found");
      const r = classifyLLMError(404, text);
      expect(r.type, phrase).toBe(LLMErrorType.MODEL_NOT_FOUND);
      expect(r.retryable, phrase).toBe(false);
    }
  });

  it("should detect model_not_found in text without status code", () => {
    const result = classifyLLMError(undefined, "unknown model specified");
    expect(result.type).toBe(LLMErrorType.MODEL_NOT_FOUND);
  });

  it("should detect via isModelNotFoundError helper", () => {
    expect(isModelNotFoundError(404, "model not found")).toBe(true);
    expect(isModelNotFoundError(404)).toBe(true);
    expect(isModelNotFoundError(500, "server error")).toBe(false);
  });
});

describe("fix-1: Payload too large errors", () => {
  it("should classify 413 as payload_too_large (retryable, shouldCompact)", () => {
    const result = classifyLLMError(413, "request entity too large");
    expect(result.type).toBe(LLMErrorType.PAYLOAD_TOO_LARGE);
    expect(result.retryable).toBe(true);
    expect(result.shouldCompact).toBe(true);
    expect(result.shouldSkipProvider).toBe(false);
  });

  it("should detect payload too large in text", () => {
    const result = classifyLLMError(undefined, "payload too large");
    expect(result.type).toBe(LLMErrorType.PAYLOAD_TOO_LARGE);
  });

  // R23D（hermes 45182c70238 同族）：请求体字节数 cap 措辞归 payload_too_large
  it("R23D: 'decoded body exceeds N bytes'（OpenCode Go 400 包壳）归 payload_too_large", () => {
    const result = classifyLLMError(400, "decoded body exceeds 50331648 bytes");
    expect(result.type).toBe(LLMErrorType.PAYLOAD_TOO_LARGE);
    expect(result.shouldCompact).toBe(true);
  });

  it("R23D: 'request body exceeds N bytes' 同归 payload_too_large", () => {
    const result = classifyLLMError(400, "request body exceeds 10485760 bytes");
    expect(result.type).toBe(LLMErrorType.PAYLOAD_TOO_LARGE);
  });

  it("R23D: 裸 'body exceeds' 不得误判 payload cap（可能读响应限制）", () => {
    const result = classifyLLMError(400, "body exceeds limit");
    expect(result.type).not.toBe(LLMErrorType.PAYLOAD_TOO_LARGE);
  });
});

describe("fix-1: Provider policy blocked errors", () => {
  it("should classify OpenRouter data policy block as PROVIDER_POLICY", () => {
    const result = classifyLLMError(undefined, "no endpoints available matching your data policy");
    expect(result.type).toBe(LLMErrorType.PROVIDER_POLICY);
    expect(result.retryable).toBe(false);
    expect(result.shouldSkipProvider).toBe(true);
  });

  it("should detect guardrail block", () => {
    const result = classifyLLMError(undefined, "guardrail not allowed for this account");
    expect(result.type).toBe(LLMErrorType.PROVIDER_POLICY);
  });
});

describe("fix-1: OpenRouter upstream 429", () => {
  it("should detect upstream 429 and not rotate auth", () => {
    const result = classifyLLMError(429, "upstream provider 429 rate limited");
    expect(result.type).toBe(LLMErrorType.RATE_LIMIT);
    expect(result.retryable).toBe(true);
    expect(result.shouldRotateAuth).toBe(false); // 不轮换 key
    expect(result.shouldSkipProvider).toBe(false);
    expect(result.backoffMs).toBeGreaterThan(0);
  });

  it("should detect via isUpstreamRateLimitError helper", () => {
    expect(isUpstreamRateLimitError("upstream 429")).toBe(true);
    expect(isUpstreamRateLimitError("normal rate limit")).toBe(false);
  });

  it("normal 429 should still rotate auth", () => {
    const result = classifyLLMError(429, "rate limit exceeded");
    expect(result.type).toBe(LLMErrorType.RATE_LIMIT);
    expect(result.shouldRotateAuth).toBe(true); // 普通 429 仍轮换
  });
});

describe("fix-1: 5xx validation error detection", () => {
  it("should treat 5xx with validation error as non-retryable", () => {
    const result = classifyLLMError(500, "invalid request format");
    expect(result.type).toBe(LLMErrorType.PROVIDER_ERROR);
    expect(result.retryable).toBe(false);
    expect(result.shouldSkipProvider).toBe(true);
  });

  it("should treat 502 with bad request as non-retryable", () => {
    const result = classifyLLMError(502, "malformed request payload");
    expect(result.retryable).toBe(false);
    expect(result.shouldSkipProvider).toBe(true);
  });

  it("should treat 5xx without validation keywords as retryable", () => {
    const result = classifyLLMError(500, "internal server error");
    expect(result.retryable).toBe(true);
    expect(result.shouldSkipProvider).toBe(false);
  });
});

describe("★ 2026-11-27: 4xx 兜底（对标 hermes `_by_status` 默认 format_error）", () => {
  it("未单列的 4xx → 不可重试 + 跳过 provider", () => {
    for (const status of [400, 405, 415, 431]) {
      const result = classifyLLMError(status, "invalid request body");
      expect(result.type).toBe(LLMErrorType.PROVIDER_ERROR);
      expect(result.retryable).toBe(false);
      expect(result.shouldSkipProvider).toBe(true);
      expect(result.reason).toBe("format_error");
    }
  });

  it("4xx 的 reason 透传更精确的恢复路径（不写死 format_error）", () => {
    const image = classifyLLMError(400, "image exceeds 5 MB maximum");
    expect(image.reason).toBe("image_too_large");
    expect(image.shouldSkipProvider).toBe(true);

    const policy = classifyLLMError(403, "rejected as a result of our safety system");
    expect(policy.reason).toBe("content_policy_blocked");
    expect(policy.retryable).toBe(false);
  });

  it("泛泛 4xx + 大 session → CONTEXT_OVERFLOW（压缩才有救）", () => {
    const result = classifyLLMError(400, "error", undefined, { sessionTokens: 150_000 });
    expect(result.type).toBe(LLMErrorType.CONTEXT_OVERFLOW);
    expect(result.retryable).toBe(true);
    expect(result.shouldCompact).toBe(true);
    expect(result.reason).toBe("context_overflow");
  });

  it("泛泛 4xx + 小 session → format_error（不误判溢出）", () => {
    const result = classifyLLMError(400, "error", undefined, { sessionTokens: 5_000 });
    expect(result.reason).toBe("format_error");
    expect(result.retryable).toBe(false);
  });

  it("具体措辞 4xx + 大 session 不被溢出启发式吞掉", () => {
    const result = classifyLLMError(400, "invalid request body: malformed json", undefined, {
      sessionTokens: 150_000,
    });
    expect(result.reason).toBe("format_error");
    expect(result.retryable).toBe(false);
  });
});

describe("fix-1: Server disconnect + large session heuristic", () => {
  it("should heuristically treat disconnect on large session as context overflow", () => {
    const result = classifyLLMError(undefined, "server disconnected", undefined, {
      sessionTokens: 150_000,
    });
    expect(result.type).toBe(LLMErrorType.CONTEXT_OVERFLOW);
    expect(result.shouldCompact).toBe(true);
  });

  it("should not apply heuristic for small session", () => {
    const result = classifyLLMError(undefined, "server disconnected", undefined, {
      sessionTokens: 5000,
    });
    expect(result.type).not.toBe(LLMErrorType.CONTEXT_OVERFLOW);
  });

  it("should detect peer closed connection", () => {
    const result = classifyLLMError(undefined, "peer closed connection unexpectedly", undefined, {
      sessionTokens: 120_000,
    });
    expect(result.type).toBe(LLMErrorType.CONTEXT_OVERFLOW);
  });
});

describe("★ 2026-10-30: ABORT classification (deliberate cancellation)", () => {
  it("should classify 'Request aborted' as ABORT, not TIMEOUT", () => {
    // 此前 /abort/i 在 TIMEOUT_PATTERNS 中吞掉 "Request aborted"，
    // 导致 abort 走 overload ladder（6s/14s/27s）+ 熔断器（30s）≈ 50-77s 浪费/次。
    const result = classifyLLMError(undefined, "Request aborted");
    expect(result.type).toBe(LLMErrorType.ABORT);
    expect(result.retryable).toBe(false);
    expect(result.backoffMs).toBe(0);
    expect(result.shouldSkipProvider).toBe(false);
    expect(result.isTransient).toBe(false);
  });

  it("should classify AbortError DOMException as ABORT", () => {
    const result = classifyLLMError(undefined, "AbortError: This operation was aborted");
    expect(result.type).toBe(LLMErrorType.ABORT);
    expect(result.retryable).toBe(false);
  });

  it("should classify 'aborted' reason string as ABORT", () => {
    // controller.abort(new Error("aborted")) → fetch rejects with reason "aborted"
    const result = classifyLLMError(undefined, "aborted");
    expect(result.type).toBe(LLMErrorType.ABORT);
  });

  it("should not classify provider 502 as ABORT", () => {
    // 502 是 provider 错误，不是 abort——确保 ABORT_PATTERNS 不误伤
    const result = classifyLLMError(502, "bad gateway");
    expect(result.type).not.toBe(LLMErrorType.ABORT);
  });

  it("should not classify 'timeout' as ABORT", () => {
    // 真实超时仍归 TIMEOUT——确保 ABORT 检查不抢占超时分类
    const result = classifyLLMError(undefined, "request timed out after 60000ms");
    expect(result.type).toBe(LLMErrorType.TIMEOUT);
  });
});
// ═══════════════════════════════════════════════════════════
// ★ v34 治本：两条失败分类路径的**同判门禁**
//
// 同一个错误文本会经过两条独立实现：
//   - classifyLLMError()   → 决定 type / retryable / shouldSkipProvider（行为）
//   - resolveFailoverReason() → 决定 reason（记账/熔断/文案）
// 二者若对同一输入给出不同 reason，就会出现「记账说不可重试、行为却在重试」
// 这类自相矛盾（v34 实测两例：404 下线 slug、无状态码 model does not exist）。
// 这个门禁把所有已知形态钉死在表里——新增分支必须同时更新两条路径。
// ═══════════════════════════════════════════════════════════
describe("★ 跨模块同判门禁：classifyLLMError.reason === resolveFailoverReason", () => {
  const CASES: Array<[number | undefined, string, string]> = [
    // [status, errorText, 期望 reason]
    [400, "thinking block signature cannot be modified", "thinking_signature"],
    [400, "text is not set", "multimodal_tool_content_unsupported"],
    [400, "invalid request body: malformed json", "format_error"],
    [405, "method not allowed", "format_error"],
    [415, "unsupported media type", "format_error"],
    [431, "request header fields too large", "format_error"],
    [401, "invalid api key", "auth"],
    [402, "insufficient quota", "billing"],
    [403, "forbidden", "auth"],
    [403, "Budget limit exceeded (monthly limit)", "billing"],
    [403, "<html>Attention Required! | Cloudflare</html>", "upstream_blocked"],
    [403, "DOTS3: rejected as a result of our safety system", "content_policy_blocked"],
    [404, "model not found", "model_not_found"],
    [404, "no provider serves this model anymore", "model_not_found"],
    [404, "totally unrecognized 404 body", "model_not_found"],
    [408, "timeout", "timeout"],
    [413, "payload too large", "payload_too_large"],
    [422, "unprocessable entity", "format"],
    [429, "rate limit exceeded", "rate_limit"],
    [451, "unavailable for legal reasons", "content_policy_blocked"],
    [500, "Internal Server Error", "server_error"],
    [502, "Bad Gateway", "server_error"],
    [503, "Service Unavailable", "overloaded"],
    [504, "Gateway Timeout", "timeout"],
    [529, "at capacity", "overloaded"],
    // ── ★ 2026-12 R14（hermes `5a501e5eeb2` 4xx 措辞族）──
    // 400 上的逐 provider 无效-key 措辞 → auth（轮换凭证 + 换人，非 format_error abort）
    [400, "Incorrect API key provided", "auth"],
    [400, "API key not valid", "auth"],
    [400, "No connected db.", "auth"],
    [400, "No api key passed in.", "auth"],
    // 输入溢出逐 provider 措辞（DeepInfra/TGI/DashScope/SiliconFlow/Together）
    // → context_overflow（压缩恢复路径，非 4xx 泛化 format_error）
    [400, "requested input length 135000 exceeds maximum input length 131072", "context_overflow"],
    [422, "`inputs` tokens + `max_new_tokens` must be <= 32768", "context_overflow"],
    [422, "`inputs` must have less than 131072 tokens", "context_overflow"],
    [400, "Range of input length should be [1, 129024]", "context_overflow"],
    [400, "length of prompt_tokens (51353) must be less than max_seq_len (32768)", "context_overflow"],
    [400, "Input length 131393 exceeds the maximum allowed input length of 131040 tokens", "context_overflow"],
    // 无状态码路径：同一措辞表经 MESSAGE_RULES 放行
    [undefined, "Incorrect API key provided", "auth"],
    [undefined, "Range of input length should be [1, 129024]", "context_overflow"],
    [undefined, "context length exceeded", "context_overflow"],
    [undefined, "invalid api key", "auth"],
    [undefined, "your request was rejected as a result of our safety system", "content_policy_blocked"],
    [undefined, "model does not exist", "model_not_found"],
    [undefined, "unknown model specified", "model_not_found"],
    [undefined, "connection reset by peer", "network"],
    [undefined, "overloaded", "overloaded"],
  ];

  for (const [status, text, expected] of CASES) {
    it(`${status ?? "无状态码"} ${text.slice(0, 46)} → ${expected}`, () => {
      const c = classifyLLMError(status, text);
      const r = resolveFailoverReason(status, text);
      expect(c.reason).toBe(r);
      expect(c.reason).toBe(expected);
      // 不可重试的 reason 不得同时标 retryable（反之亦然）
      const nonRetryable = ["model_not_found", "auth", "billing", "content_policy_blocked", "provider_policy_blocked", "format_error", "format", "upstream_blocked"];
      if (nonRetryable.includes(expected)) expect(c.retryable, `${text} 不可重试`).toBe(false);
    });
  }
});

// ═══════════════════════════════════════════════════════════
// v34 T4：「已自动切换到下一个 provider」必须在真的还有下一个时才说
// 事故：magpie 401 后文案宣称已切换，实际循环直接 break、下一个 provider
// 从未被调用——用户被误导为「已换人重试」。
// ═══════════════════════════════════════════════════════════
describe("formatClassifiedErrorForUser — 切换措辞属实性", () => {
  const auth = classifyLLMError(401, "invalid api key");

  it("还有下一个 provider → 说已切换", () => {
    const msg = formatClassifiedErrorForUser(auth, "magpie", true);
    expect(msg.userMessage).toContain("已自动切换");
  });

  it("没有下一个 provider → 不得说已切换", () => {
    const msg = formatClassifiedErrorForUser(auth, "magpie", false);
    expect(msg.userMessage).not.toContain("已自动切换");
    expect(msg.userMessage).toContain("没有其他可用");
  });

  it("billing / model_not_found 同口径", () => {
    const billing = classifyLLMError(402, "insufficient balance");
    expect(formatClassifiedErrorForUser(billing, "x", false).userMessage).not.toContain("已自动切换");
    const mnf = classifyLLMError(404, "model does not exist");
    expect(formatClassifiedErrorForUser(mnf, "x", false).userMessage).not.toContain("已自动");
    expect(formatClassifiedErrorForUser(mnf, "x", true).userMessage).toContain("已自动");
  });
});

// ═══════════════════════════════════════════════════════════
// ★ v36：403 三分解的用户文案——凭证指控必须与事实一致
// 事故：空响应体 403 被判成 AUTH，用户被要求「检查 API key」，而 key 完全健康，
// 真正的原因是 provider 前方 WAF/CDN 或聚合器策略（hermes #53099 #70566）。
// ═══════════════════════════════════════════════════════════
describe("formatClassifiedErrorForUser — 403 三分解文案", () => {
  it("裸 403：不谎称认证失败、不叫用户改 key", () => {
    const bare = classifyLLMError(403);
    const msg = formatClassifiedErrorForUser(bare, "magpie", true);
    expect(msg.userMessage).toContain("拒绝了本次请求");
    expect(msg.userMessage).not.toContain("认证失败");
    expect(msg.actionableHint).not.toContain("API key");
    expect(msg.actionableHint).not.toContain("API Key");
    // 切换措辞仍属实
    expect(msg.userMessage).toContain("已自动切换");
  });

  it("WAF/CDN 403：点名防火墙、明说凭证大概率没问题", () => {
    const waf = classifyLLMError(403, "<html>Attention Required! | Cloudflare</html>");
    const msg = formatClassifiedErrorForUser(waf, "magpie", false);
    expect(msg.userMessage).toContain("防火墙/CDN");
    expect(msg.actionableHint).toContain("凭证通常没问题");
    expect(msg.userMessage).not.toContain("已自动切换");
    expect(msg.userMessage).toContain("没有其他可用");
  });

  it("额度墙 403 仍走 billing 文案（换人不适用）", () => {
    const wall = classifyLLMError(403, "insufficient credits");
    const msg = formatClassifiedErrorForUser(wall, "magpie", false);
    expect(msg.userMessage).toContain("余额不足");
    expect(msg.userMessage).not.toContain("防火墙");
  });

  it("401 仍如实指控凭证（两类不混淆）", () => {
    const auth = classifyLLMError(401);
    const msg = formatClassifiedErrorForUser(auth, "magpie", true);
    expect(msg.userMessage).toContain("认证失败");
    expect(msg.actionableHint).toContain("API key");
  });
});

// ═══════════════════════════════════════════════════════════
// ★ 2026-11-29（v33–v36 归族复盘 F1/F3 治本）：
//   「reason 判定」与「行为标志（type/retryable/shouldCompact/shouldSkipProvider）」
//   必须一致。此前模式表漏措辞导致 reason 与行为相反：
//   - 400 "prompt is too long"（Anthropic 真实措辞）reason=context_overflow
//     却 shouldCompact=false/skip=true → 丢掉压缩恢复路径，单 provider 必败；
//   - "token expired" reason=auth 却 type=unknown/retryable=true（无限重试）；
//   - "resource exhausted" reason=rate_limit 却 type=unknown。
// ═══════════════════════════════════════════════════════════
describe("★ F1/F3 归族：reason 与行为标志必须一致", () => {
  it("400 + 'prompt is too long' → 压缩恢复（不跳过 provider）", () => {
    const r = classifyLLMError(400, "prompt is too long");
    expect(r.reason).toBe("context_overflow");
    expect(r.shouldCompact).toBe(true);
    expect(r.retryable).toBe(true);
    expect(r.shouldSkipProvider).toBe(false);
  });

  it("400 + 'max_model_len' → 压缩恢复", () => {
    const r = classifyLLMError(400, "This model's max_model_len exceeded");
    expect(r.reason).toBe("context_overflow");
    expect(r.shouldCompact).toBe(true);
  });

  it("确定性 reason（auth/billing）未命中模式表时仍跳过 provider 且不可重试", () => {
    for (const [text, reason] of [
      ["token expired", "auth"],
      ["token revoked", "auth"],
      ["out of funds", "billing"],
      ["balance depleted", "billing"],
    ] as const) {
      const r = classifyLLMError(undefined, text);
      expect(r.reason, text).toBe(reason);
      expect(r.retryable, text).toBe(false);
      expect(r.shouldSkipProvider, text).toBe(true);
    }
  });

  it("瞬时 reason 未命中模式表时 type 如实反映（不再 UNKNOWN）", () => {
    const rate = classifyLLMError(undefined, "resource exhausted");
    expect(rate.reason).toBe("rate_limit");
    expect(rate.type).toBe(LLMErrorType.RATE_LIMIT);
    expect(rate.retryable).toBe(true);

    const timeout = classifyLLMError(undefined, "deadline exceeded");
    expect(timeout.reason).toBe("timeout");
    expect(timeout.type).toBe(LLMErrorType.TIMEOUT);
  });

  it("provider_policy 措辞两路径同判（第三张表已并入单一真相）", () => {
    for (const text of [
      "data policy not allowed",
      "guardrail not allowed for this account",
      "no endpoints available matching your data policy",
    ]) {
      expect(resolveFailoverReason(undefined, text), text).toBe("provider_policy_blocked");
      const r = classifyLLMError(undefined, text);
      expect(r.reason, text).toBe("provider_policy_blocked");
      expect(r.type, text).toBe(LLMErrorType.PROVIDER_POLICY);
      expect(r.shouldSkipProvider, text).toBe(true);
    }
  });

  // 永久防线：每一类典型措辞，reason 判定的「是否确定性」必须与行为标志一致。
  // 这比逐条精选 CASES 更能拦住「新增措辞只补一侧」的漂移。
  it("422 带可精化措辞：reason 不被粗粒度 format 覆盖（与行为一致）", () => {
    const rate = classifyLLMError(422, "rate limit exceeded");
    expect(rate.reason).toBe("rate_limit");
    expect(rate.retryable).toBe(true);

    const ctx = classifyLLMError(422, "context length exceeded");
    expect(ctx.reason).toBe("context_overflow");

    // 无精化措辞时仍归 format（不可重试）
    const plain = classifyLLMError(422, "unprocessable entity");
    expect(plain.reason).toBe("format");
    expect(plain.retryable).toBe(false);
  });

  it("典型措辞：非瞬时 reason 必 skip+不可重试，瞬时 reason 必 retry+不 skip", () => {
    const definitive = [
      "invalid api key", "authentication failed", "token expired",
      "insufficient_quota", "billing issue", "out of funds",
      "model not found", "data policy not allowed",
    ];
    for (const text of definitive) {
      const r = classifyLLMError(undefined, text);
      expect(r.retryable, `${text} 应不可重试`).toBe(false);
      expect(r.shouldSkipProvider, `${text} 应跳过 provider`).toBe(true);
    }
    const transient = [
      "rate limit exceeded", "resource exhausted", "deadline exceeded",
      "connection reset by peer", "overloaded", "empty response",
    ];
    for (const text of transient) {
      const r = classifyLLMError(undefined, text);
      expect(r.retryable, `${text} 应可重试`).toBe(true);
      expect(r.shouldSkipProvider, `${text} 不应跳过 provider`).toBe(false);
    }
  });
});

// ═══════════════════════════════════════════════════════════
// ★ 审计 2026-12-24（P1-7）：5xx 路由先于 4xx 措辞表 / 裸数字模式。
// 旧实现里 RATE_LIMIT/BILLING/PAYLOAD_TOO_LARGE 的措辞表（含裸 402/413/429）
// 在 5xx 分支之前命中，把瞬时 5xx 判成确定性失败：健康 provider 被拉黑、
// 502 触发压缩、503 overloaded 判 model_not_found。
// ═══════════════════════════════════════════════════════════
describe("5xx 不污染为 4xx 语义（P1-7）", () => {
  const is5xxTransient = (r: ReturnType<typeof classifyLLMError>) => {
    expect(r.retryable).toBe(true);
    expect(r.shouldSkipProvider).toBe(false);
    expect(r.shouldCompact).toBe(false);
  };

  it("500 文本含裸 402（trace id 片段）不判 billing", () => {
    const r = classifyLLMError(500, "Error 500 trace=ab402cd upstream failed");
    expect(r.type).not.toBe("billing");
    is5xxTransient(r);
  });

  it("500 文本含裸 429（request id 片段）仍按 5xx 处理", () => {
    const r = classifyLLMError(500, "request 1429 failed");
    is5xxTransient(r);
  });

  it("503 overloaded 不判 model_not_found", () => {
    const r = classifyLLMError(503, "Service temporarily unavailable: model is currently not available, overloaded");
    expect(r.type).not.toBe("model_not_found");
    expect(r.reason).toBe("overloaded");
    is5xxTransient(r);
  });

  it("502 文本含裸 413（proxy error 413 bytes）不判 payload_too_large/不压缩", () => {
    const r = classifyLLMError(502, "Bad Gateway 502: proxy error 413 bytes");
    expect(r.type).not.toBe("payload_too_large");
    expect(r.shouldCompact).toBe(false);
    is5xxTransient(r);
  });

  it("5xx 壳内的上下文超长措辞仍判 context_overflow 并压缩", () => {
    const r = classifyLLMError(500, "Bad Gateway: maximum context length is 128000 tokens, context_length_exceeded");
    expect(r.type).toBe("context_overflow");
    expect(r.shouldCompact).toBe(true);
  });

  it("真正的 429 仍判 rate_limit（4xx 分支不受影响）", () => {
    const r = classifyLLMError(429, "Rate limit reached for requests");
    expect(r.type).toBe("rate_limit");
    expect(r.retryable).toBe(true);
  });

  it("真正的 402 仍判 billing（4xx 分支不受影响）", () => {
    const r = classifyLLMError(402, "Payment required");
    expect(r.type).toBe("billing");
  });
});
