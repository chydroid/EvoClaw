import { describe, it, expect, afterEach } from "vitest";
import { DEFAULT_LLM_REQUEST_TIMEOUT_MS, CONFIG_SCHEMA, resolveEnvInt, DEFAULT_BASE_MAX_TOOL_ROUNDS, DEFAULT_MAX_TOOL_ROUNDS_CAP } from "./config-schema";

describe("v32 LLM 默认超时（防止 UI 旧默认 60s 绕过 reasoning floor）", () => {
  it("默认 1800s（R34 对齐 hermes），schema 上限容纳 600s reasoning floor", () => {
    expect(DEFAULT_LLM_REQUEST_TIMEOUT_MS).toBe(1_800_000);
    const llm = CONFIG_SCHEMA.llm;
    if (llm.type === "object" && llm.properties) {
      expect(llm.properties.timeout?.default).toBe(1_800_000);
      expect(llm.properties.timeout?.max).toBeGreaterThanOrEqual(1_800_000);
    }
  });
});

describe("R34 工具轮次环境配置", () => {
  afterEach(() => {
    delete process.env.EVOCLAW_MAX_TOOL_ROUNDS;
    delete process.env.EVOCLAW_MAX_TOOL_ROUNDS_CAP;
  });

  it("默认 25/120（高于旧 10/40，仍为有限兜底）", () => {
    expect(DEFAULT_BASE_MAX_TOOL_ROUNDS).toBe(25);
    expect(DEFAULT_MAX_TOOL_ROUNDS_CAP).toBe(120);
    const agent = CONFIG_SCHEMA.agent;
    if (agent.type === "object" && agent.properties) {
      expect(agent.properties.maxToolRounds?.default).toBe(25);
      expect(agent.properties.maxToolRoundsCap?.default).toBe(120);
    }
  });

  it("resolveEnvInt 接受合法 env、忽略越界/非法值", () => {
    process.env.EVOCLAW_TEST_ROUNDS = "80";
    expect(resolveEnvInt("EVOCLAW_TEST_ROUNDS", 25, 1, 200)).toBe(80);
    process.env.EVOCLAW_TEST_ROUNDS = "0";
    expect(resolveEnvInt("EVOCLAW_TEST_ROUNDS", 25, 1, 200)).toBe(25);
    process.env.EVOCLAW_TEST_ROUNDS = "abc";
    expect(resolveEnvInt("EVOCLAW_TEST_ROUNDS", 25, 1, 200)).toBe(25);
    delete process.env.EVOCLAW_TEST_ROUNDS;
  });
});
