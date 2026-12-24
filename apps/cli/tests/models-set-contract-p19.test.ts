/**
 * P1-9（2026-12-24 审计）回归：`models set` 契约错位静默无效。
 *
 * PUT /api/config/llm 只处理 providers 数组，顶层 defaultModel/defaultProvider
 * 被丢弃——旧实现 PUT 后打印「set」成功却毫无效果。修复后改走真正生效的
 * POST /api/models/switch（取裸模型名），并如实透传服务端 404。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Command } from "commander";
import { checkServer } from "../src/utils/api";

const apiRequestMock = vi.fn();
vi.mock("../src/utils/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/api")>();
  return {
    ...actual,
    checkServer: vi.fn().mockResolvedValue(true),
    apiRequest: (...args: unknown[]) => apiRequestMock(...args),
  };
});

import { register } from "../src/commands/models";

function buildProgram(): Command {
  const program = new Command();
  program.exitOverride();
  register(program, (c: Command) => c, () => undefined);
  return program;
}

beforeEach(() => {
  apiRequestMock.mockReset();
  // restoreAllMocks 会清掉 checkServer 的 resolved 值，每例重新钉 true
  vi.mocked(checkServer).mockResolvedValue(true);
});
afterEach(() => vi.restoreAllMocks());

describe("CLI models set 走真正生效的切换端点（P1-9）", () => {
  it("调用 /api/models/switch 且取裸模型名，不再 PUT 被丢弃的 defaultModel", async () => {
    apiRequestMock.mockResolvedValue({ status: 200, data: { previous: "old", current: "gpt-4o" } });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });

    await buildProgram().parseAsync(["node", "cli", "models", "set", "openai/gpt-4o"]);

    // 不应再打到被丢弃字段的 PUT /api/config/llm
    expect(apiRequestMock.mock.calls.some((c) => c[0] === "PUT" && c[1] === "/api/config/llm")).toBe(false);
    // 应打到 /api/models/switch 且 body 是裸模型名
    const sw = apiRequestMock.mock.calls.find((c) => c[0] === "POST" && c[1] === "/api/models/switch");
    expect(sw).toBeTruthy();
    expect(sw?.[2]).toEqual({ modelId: "gpt-4o" });
    expect(logs.join("\n")).toContain("Default model set");
  });

  it("服务端 404（提供商未配置）如实报错，不打印成功", async () => {
    apiRequestMock.mockResolvedValue({ status: 404, data: { error: "未找到包含模型的已保存提供商" } });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });

    await buildProgram().parseAsync(["node", "cli", "models", "set", "ghost/model-x"]);

    const out = logs.join("\n");
    expect(out).toContain("Failed to set model");
    expect(out).not.toContain("Default model set");
  });
});
