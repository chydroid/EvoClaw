/**
 * R49 Hermes 对齐回归测试（对照 hermes-agent 2026-12-28 ~ 2027-01-01）：
 *   - 78fc1601b66：400/402/无状态码 usage-limit + 重置信号 = 周期性配额（rate_limit 退避），
 *     无重置信号则仍为计费墙（billing）；结构化 body 字段 / 响应头同样算信号
 *   - 286ec69838d：顶层无真实计数时把 choices[0].usage 提升到顶层（Kimi 兼容网关）
 */

import { describe, it, expect } from "vitest";
import { classifyLLMError, LLMErrorType } from "./error-classifier";
import { resolveFailoverReason, hasUsageLimitTransientSignal } from "./failover-policy";
import { hasChatUsageCounts, hoistChoiceUsage } from "./usage-pricing";

// hermes tests/test_error_classifier.py #181661 原句
const SUBSCRIPTION_SHARING_LIMIT =
  "The ChatGPT user has reached their Subscription Sharing usage limit. "
  + "Ask the user to try again after their usage limit resets.";

describe("R49：400/402 usage-limit 重置窗口拆分为 rate_limit", () => {
  it("400 + usage-limit + prose 重置信号 → rate_limit 且可退避重试（不被 BILLING_PATTERNS 吞掉）", () => {
    for (const status of [400, 402]) {
      const r = classifyLLMError(status, SUBSCRIPTION_SHARING_LIMIT, undefined, {
        responseBody: { error: { message: SUBSCRIPTION_SHARING_LIMIT } },
        responseHeaders: { "retry-after": "60" },
      });
      expect(resolveFailoverReason(status, SUBSCRIPTION_SHARING_LIMIT), `status ${status}`).toBe("rate_limit");
      expect(r.type, `status ${status}`).toBe(LLMErrorType.RATE_LIMIT);
      expect(r.reason, `status ${status}`).toBe("rate_limit");
      expect(r.retryable, `status ${status}`).toBe(true);
      expect(r.isTransient, `status ${status}`).toBe(true);
      expect(r.shouldSkipProvider, `status ${status}`).toBe(false);
      expect(r.shouldRotateAuth, `status ${status}`).toBe(false);
      expect(r.backoffMs, `status ${status}`).toBeGreaterThan(0);
    }
  });

  it("结构化重置字段与响应头（即使文本无重试措辞）也算周期性配额", () => {
    const text = "You have reached your usage limit for this key.";
    expect(hasUsageLimitTransientSignal(text, { error: { resets_in_seconds: 300 } })).toBe(true);
    expect(hasUsageLimitTransientSignal(text, undefined, { "x-ratelimit-reset": "1234567" })).toBe(true);
    expect(hasUsageLimitTransientSignal(text, { reset_at: "2027-01-02T10:05:00Z" }, undefined)).toBe(true);
    for (const opts of [
      { responseBody: { error: { resets_in_seconds: 300 } }, responseHeaders: {} },
      { responseBody: {}, responseHeaders: new Headers({ "Retry-After": "60" }) },
    ]) {
      const r = classifyLLMError(400, text, undefined, opts);
      expect(r.type).toBe(LLMErrorType.RATE_LIMIT);
      expect(r.reason).toBe("rate_limit");
      expect(r.retryable).toBe(true);
    }
  });

  it("负向对照：无重置信号的限额仍是计费墙；裸 402 仍判 billing", () => {
    const bare = "You have exceeded your usage limit.";
    expect(resolveFailoverReason(400, bare)).toBe("billing");
    expect(classifyLLMError(400, bare).type).toBe(LLMErrorType.BILLING);
    expect(resolveFailoverReason(402)).toBe("billing");
    expect(classifyLLMError(402).type).toBe(LLMErrorType.BILLING);
    expect(resolveFailoverReason(400, "Unknown parameter: foo")).toBe("format_error");
  });

  it("请求参数校验错误优先于 usage-limit 拆分（hermes _400_VALIDATION_PATTERNS 在前）", () => {
    for (const msg of [
      "Unknown parameter: max_completion_tokens",
      "unsupported parameter: tools",
      "Unrecognized request argument supplied: foo",
      "unknown_parameter: temperature",
      "unsupported_parameter: top_k",
    ]) {
      // 即使同时出现配额措辞 + Retry-After，参数校验错仍判 format_error（重试无益）
      const text = `${msg}. You have reached your usage limit; try again later.`;
      expect(resolveFailoverReason(400, text, { headers: { "retry-after": "60" } }), msg).toBe("format_error");
      const r = classifyLLMError(400, text, undefined, {
        responseBody: { error: { message: text } },
        responseHeaders: { "retry-after": "60" },
      });
      expect(r.reason, msg).toBe("format_error");
    }
  });

  it("无状态码（SDK 裸异常）同样按 usage-limit + 重置信号拆分为 rate_limit，type 与 reason 一致", () => {
    const r = classifyLLMError(undefined, SUBSCRIPTION_SHARING_LIMIT);
    expect(resolveFailoverReason(undefined, SUBSCRIPTION_SHARING_LIMIT)).toBe("rate_limit");
    expect(r.type).toBe(LLMErrorType.RATE_LIMIT);
    expect(r.reason).toBe("rate_limit");
    expect(r.retryable).toBe(true);
    expect(r.isTransient).toBe(true);
    expect(r.shouldSkipProvider).toBe(false);
    // 结构化 body 字段在无状态码路径同样算信号
    const withBody = classifyLLMError(undefined, "You have reached your usage limit for this key.", undefined, {
      responseBody: { error: { resets_in_seconds: 300 } },
    });
    expect(withBody.type).toBe(LLMErrorType.RATE_LIMIT);
    expect(withBody.reason).toBe("rate_limit");
    // 负向：无重置信号的无状态码限额仍是 billing；auth 措辞不被抢占
    expect(resolveFailoverReason(undefined, "You have exceeded your usage limit.")).toBe("billing");
    expect(resolveFailoverReason(undefined, "invalid api key")).toBe("auth");
  });
});

describe("R49：choices[0].usage 提升到顶层", () => {
  it("hasChatUsageCounts 只认真实数值计数", () => {
    expect(hasChatUsageCounts({})).toBe(false);
    expect(hasChatUsageCounts({ prompt_tokens: null, completion_tokens: "12" })).toBe(false);
    expect(hasChatUsageCounts({ prompt_tokens: 0 })).toBe(true);
    expect(hasChatUsageCounts({ input_tokens: 42, output_tokens: 7 })).toBe(true);
  });

  it("顶层无计数而 choice 有计数 → 提升 choice.usage", () => {
    const inner = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
    expect(hoistChoiceUsage({}, [{ usage: inner }])).toBe(inner);
    expect(hoistChoiceUsage(null, [{ usage: inner }])).toBe(inner);
    expect(hoistChoiceUsage(undefined, [{ usage: inner }])).toBe(inner);
  });

  it("顶层已有真值或 choice 无真值 → 保留顶层，不被空快照覆盖", () => {
    const top = { prompt_tokens: 10, completion_tokens: 5 };
    expect(hoistChoiceUsage(top, [{ usage: { prompt_tokens: 99 } }])).toBe(top);
    expect(hoistChoiceUsage({}, [{ usage: {} }])).toEqual({});
  });

  it("顶层只有 total_tokens 占位（无 prompt/completion 计数）→ 仍提升 choice 真值；浮点不算计数", () => {
    const inner = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
    expect(hasChatUsageCounts({ total_tokens: 0 })).toBe(false);
    expect(hasChatUsageCounts({ prompt_tokens: 1.5, completion_tokens: 2 })).toBe(false);
    expect(hoistChoiceUsage({ total_tokens: 0 }, [{ usage: inner }])).toBe(inner);
  });
});
