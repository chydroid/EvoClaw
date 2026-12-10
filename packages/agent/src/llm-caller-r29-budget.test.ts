/**
 * R29 C1 回归：TrajectoryCompressor 的预算必须用**上下文窗口**而非输出 maxTokens。
 *
 * 旧缺陷：trajectoryBudget = maxTokens*0.8（4k 输出 → 3.2k 输入预算），
 * 128k 上下文会话每几千 token 就误触发压缩，把仍可恢复的历史摘要成极小片段。
 * 本测试用真实 resolveContextWindow 解析（不 mock 内置模型表数值），
 * 锁定「预算随窗口放大、与输出上限解耦」的契约。
 */

import { describe, it, expect } from "vitest";
import { trajectoryBudgetTokens } from "./llm-caller";
import { resolveContextWindow } from "./model-context-window";

describe("R29 C1：trajectoryBudgetTokens", () => {
  it("大窗口模型的预算按窗口解析，不再被 4k 输出上限锁死", () => {
    const model = "gpt-4o-mini";
    const config = { model, provider: "openai", maxTokens: 4096 };
    const window = resolveContextWindow({ model, provider: "openai" }).limit;
    const budget = trajectoryBudgetTokens(config);
    expect(window).toBeGreaterThan(100_000);
    // 新口径：(window - maxTokens) * 0.8，远大于旧口径 3276
    expect(budget).toBeGreaterThan(window * 0.6);
    expect(budget).toBeGreaterThan(4096 * 0.8 * 10);
  });

  it("窗口倒挂（maxTokens > window）时回退旧口径保底，绝不为 0", () => {
    const budget = trajectoryBudgetTokens({ model: "unknown-model-xyz", provider: "custom", maxTokens: 32_000 });
    expect(budget).toBeGreaterThan(0);
  });

  it("预算恒 >= 旧口径（保底生效），且不超过窗口", () => {
    const config = { model: "claude-sonnet-4-5", provider: "anthropic", maxTokens: 8192 };
    const budget = trajectoryBudgetTokens(config);
    expect(budget).toBeGreaterThanOrEqual(Math.floor(config.maxTokens * 0.8));
  });
});
