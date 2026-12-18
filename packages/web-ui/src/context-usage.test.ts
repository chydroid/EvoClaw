import { describe, it, expect } from "vitest";
import { positiveTokenCount } from "./context-usage";

describe("positiveTokenCount — 上下文用量分母「?词元」回归守护", () => {
  it("接受正整数（usage/done 事件上报的分子与分母）", () => {
    expect(positiveTokenCount(128_000)).toBe(128_000);
    expect(positiveTokenCount(1)).toBe(1);
    expect(positiveTokenCount(24_500.9)).toBe(24_500);
  });

  it("拒绝缺失 / 0 / 负数 / NaN / Infinity / 字符串——避免写入非法分母", () => {
    for (const bad of [undefined, null, 0, -1, NaN, Infinity, "128000", {}, true]) {
      expect(positiveTokenCount(bad)).toBeUndefined();
    }
  });

  it("usage 事件带上 contextLimit 时，分母字段合法可达", () => {
    // 模拟 agent usage 事件：分子与分母同帧到达
    const usageEvent = { promptTokens: 24_000, contextLimit: 128_000 };
    expect(positiveTokenCount(usageEvent.promptTokens)).toBe(24_000);
    expect(positiveTokenCount(usageEvent.contextLimit)).toBe(128_000);
  });

  it("旧版 usage 事件不带 contextLimit 时不影响分子、分母保持 unknown", () => {
    const legacyUsageEvent = { promptTokens: 24_000 };
    expect(positiveTokenCount(legacyUsageEvent.promptTokens)).toBe(24_000);
    expect(positiveTokenCount((legacyUsageEvent as Record<string, unknown>).contextLimit)).toBeUndefined();
  });
});
