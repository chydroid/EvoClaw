/**
 * R47 Hermes 对齐回归测试（对照 hermes-agent 2026-12-24 ~ 12-27 修复）：
 *   - f661cf7f186 / 77a075a54ef：401 包装上游 429/5xx/连接失败不判 auth
 *   - f9d3f71b0bb：控制码/不可见字符拆分密钥按人眼视图脱敏
 */

import { describe, it, expect } from "vitest";
import { classifyLLMError, LLMErrorType } from "./error-classifier";
import { resolveFailoverReason, classifyWrapped401Reason } from "./failover-policy";
import { redactSensitiveText } from "@evoclaw/security";

const TOKEN = "ghp_Q7wE9rT2yU5iO8pA3sD6fG1hJ4kL0zXcVbNm";

describe("R47：401 包装上游故障不误判凭证失效", () => {
  const cases = [
    ["authentication failed (status=503): upstream connect error", "overloaded"],
    ["401 authentication failed (status=429): {\"error\":\"Too many concurrent requests\"}", "rate_limit"],
    ["authentication failed (status=529): overloaded", "overloaded"],
    ["authentication failed (status=504): gateway timeout", "timeout"],
    ["authentication failed (status=502): bad gateway", "server_error"],
    ["Authentication Error, All connection attempts failed", "timeout"],
    ["401: authentication failed (status=503): too many concurrent requests", "overloaded"],
  ] as const;

  for (const [text, expected] of cases) {
    it(`包装 401 → ${expected} 且不轮换/不熔断`, () => {
      expect(classifyWrapped401Reason(text)).toBe(expected);
      expect(resolveFailoverReason(401, text)).toBe(expected);
      const r = classifyLLMError(401, text);
      expect(r.reason).toBe(expected);
      expect(r.shouldRotateAuth).toBe(false);
      expect(r.shouldSkipProvider).toBe(false);
      expect(r.shouldFallbackWithoutBench).toBe(true);
      expect([LLMErrorType.RATE_LIMIT, LLMErrorType.TIMEOUT, LLMErrorType.PROVIDER_ERROR]).toContain(r.type);
    });
  }

  it("真实凭证失效措辞仍判 auth + 轮换 + 熔断", () => {
    for (const text of [
      "401 invalid api key",
      "authentication failed (status=503): token revoked",
      "authentication failed (status=429): expired token",
    ]) {
      expect(resolveFailoverReason(401, text), text).toBe("auth");
      const r = classifyLLMError(401, text);
      expect(r.type, text).toBe(LLMErrorType.AUTH);
      expect(r.shouldRotateAuth, text).toBe(true);
      expect(r.shouldSkipProvider, text).toBe(true);
    }
  });

  it("裸 401 仍判 auth（不改变既有行为）", () => {
    const r = classifyLLMError(401);
    expect(r.type).toBe(LLMErrorType.AUTH);
    expect(r.shouldRotateAuth).toBe(true);
    expect(r.shouldSkipProvider).toBe(true);
  });
});

describe("R47：控制码拆分的密钥按人眼视图脱敏", () => {
  it("ANSI 颜色 / 零宽字符插进密钥仍能脱敏", () => {
    const split = `${TOKEN.slice(0, 8)}${String.fromCharCode(27)}[31m${String.fromCharCode(8203)}${TOKEN.slice(8)}`;
    const r = redactSensitiveText(`token=${split}`, { preservePrefix: false });
    expect(r.redacted).not.toContain(TOKEN.slice(0, 8));
    expect(r.redacted).not.toContain(TOKEN.slice(-8));
    expect(r.redacted).toContain("[REDACTED:");
  });

  it("控制码插进 key= 名称仍能脱敏", () => {
    const r = redactSensitiveText(`api_${String.fromCharCode(8203)}key=${TOKEN}`, { preservePrefix: false });
    expect(r.redacted).not.toContain(TOKEN);
    expect(r.redacted).toContain("[REDACTED:");
  });

  it("无密钥的控制码文本保留原样", () => {
    const text = `hello ${String.fromCharCode(27)}[31mworld${String.fromCharCode(8203)}!`;
    expect(redactSensitiveText(text, { preservePrefix: false }).redacted).toBe(text);
  });
});
