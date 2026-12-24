/**
 * P1-13（2026-12-24 审计）回归：CLI `/api/chat` 用默认 10s 超时。
 *
 * `infer` / `acp` 直发 /api/chat（LLM 推理），此前不传 timeoutMs → 落到
 * DEFAULT_REQUEST_TIMEOUT_MS(10s)，思考型模型首 token 常 40-80s，几乎每次超时。
 * 修复后传 LLM_REQUEST_TIMEOUT_MS。本测试钉住 infer 路径的 timeout 参数。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Command } from "commander";

const apiRequestMock = vi.fn();
vi.mock("../src/utils/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/api")>();
  return {
    ...actual,
    checkServer: vi.fn().mockResolvedValue(true),
    apiRequest: (...args: unknown[]) => apiRequestMock(...args),
  };
});

import { LLM_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS } from "../src/utils/api";
import { register as registerInfer } from "../src/commands/infer";

beforeEach(() => {
  apiRequestMock.mockReset();
  apiRequestMock.mockResolvedValue({ status: 200, data: { reply: "ok" } });
});

afterEach(() => vi.restoreAllMocks());

describe("CLI infer 走 LLM 放宽超时（P1-13）", () => {
  it("/api/chat 请求携带 LLM_REQUEST_TIMEOUT_MS（而非默认 10s）", async () => {
    expect(LLM_REQUEST_TIMEOUT_MS).toBeGreaterThan(DEFAULT_REQUEST_TIMEOUT_MS);
    const program = new Command();
    program.exitOverride();
    registerInfer(program, (c: Command) => c, () => undefined);
    await program.parseAsync(["node", "cli", "infer", "hello"]);

    const chatCall = apiRequestMock.mock.calls.find((c) => c[1] === "/api/chat");
    expect(chatCall).toBeTruthy();
    const opts = chatCall?.[3] as { timeoutMs?: number } | undefined;
    expect(opts?.timeoutMs).toBe(LLM_REQUEST_TIMEOUT_MS);
  });
});
