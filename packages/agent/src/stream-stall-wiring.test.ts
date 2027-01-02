/**
 * R43 集成回归：`parseStreamingResponse` 的无进展看门狗接线。
 *
 * 场景：provider 回 200 头并吐了 1 个 chunk，随后**永久静默**（网关回显 header
 * 即挂住 / SSE 断了但 TCP 未关）。旧实现 `reader.read()` 会 pending 到整请求
 * 超时（默认 30 分钟）；接上看门狗后应在 windowMs 内 abort，走既有
 * streamReadError 路径：记账为 provider 失败 + 部分内容恢复（不无限挂起）。
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { parseStreamingResponse, type LLMCallerDeps, type NativeFetchResponse } from "./llm-caller";
import type { ProviderConfig } from "./types";
import type { AgentProgressEvent } from "./types";

afterEach(() => {
  vi.useRealTimers();
});

/**
 * 与 nativeFetch 一致：首个 chunk 后永久静默，只有 signal abort 才把流
 * error 掉（让 `reader.read()` reject，reason 即 abort reason）。
 */
function stalledStream(signal: AbortSignal, firstChunk: string): NativeFetchResponse {
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode(firstChunk));
      signal.addEventListener(
        "abort",
        () => {
          try {
            ctrl.error(signal.reason ?? new Error("Aborted"));
          } catch { /* 已关闭 */ }
        },
        { once: true },
      );
    },
  });
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: {},
    body,
    text: async () => "",
    json: async () => ({}),
  };
}

const provider: ProviderConfig = {
  id: "p1",
  name: "p1",
  provider: "openai",
  model: "gpt-test",
  baseURL: "http://localhost",
  enabled: true,
  order: 0,
  maxTokens: 1024,
} as ProviderConfig;

function makeDeps(): { deps: LLMCallerDeps; failures: Array<{ id: string; error: string; type?: string }> } {
  const failures: Array<{ id: string; error: string; type?: string }> = [];
  const deps = {
    registry: { resolveService: () => undefined },
    recordProviderFailure: (id: string, error: string, type?: string) => failures.push({ id, error, type }),
    recordProviderSuccess: () => undefined,
  } as unknown as LLMCallerDeps;
  return { deps, failures };
}

describe("parseStreamingResponse：无进展看门狗（R43）", () => {
  it("首 chunk 后永久静默 → 看门狗 abort + 记 provider 失败 + 部分内容恢复（不无限挂起）", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const chunk = `data: ${JSON.stringify({ choices: [{ delta: { content: "hello world" } }] })}\n\n`;
    const response = stalledStream(controller.signal, chunk);
    const { deps, failures } = makeDeps();
    const onProgress = vi.fn<(e: AgentProgressEvent) => void>();

    const promise = parseStreamingResponse(
      response,
      provider,
      0,
      onProgress,
      deps,
      undefined,
      false,
      { windowMs: 1_000, firstChunkWindowMs: 5_000 },
      controller,
    );
    // 让首个 chunk 被消费、看门狗切到 1s 窗口，再跨过静默窗口
    await vi.advanceTimersByTimeAsync(50);
    expect(controller.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_200);

    expect(controller.signal.aborted).toBe(true);
    const result = await promise;
    expect(result).not.toBeNull();
    // 部分内容恢复：模型已吐出的正文被保留（hermes 部分流恢复语义）
    expect(result?.message.content).toContain("hello");
    // provider 记账为失败（stream stall）且**只记一次**（onStall 不重复记账），
    // 让 tryCallLLM 走 failover
    const stallFailures = failures.filter((f) => f.type === "stream_stall");
    expect(stallFailures).toHaveLength(1);
  });

  it("无 stall 配置时保持旧行为（不启用看门狗，不因静默提前 abort）", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const chunk = `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`;
    const response = stalledStream(controller.signal, chunk);
    const { deps, failures } = makeDeps();
    const promise = parseStreamingResponse(response, provider, 0, vi.fn(), deps, undefined, false, undefined, controller);

    // 推进远超过看门狗窗口：无 stall 配置 → 看门狗不 abort
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failures.some((f) => f.type === "stream_stall")).toBe(false);

    // 收尾：外部 abort 让读取循环结束，避免测试悬挂
    controller.abort(new Error("cleanup"));
    await expect(promise).resolves.toBeDefined();
  });

  it("已收到 finish_reason 后静默挂住 → 看门狗不判故障（收尾不属于无进展）", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const lines =
      `data: ${JSON.stringify({ choices: [{ delta: { content: "done text" } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
      "data: [DONE]\n\n";
    const response = stalledStream(controller.signal, lines);
    const { deps, failures } = makeDeps();

    const promise = parseStreamingResponse(
      response,
      provider,
      0,
      vi.fn(),
      deps,
      undefined,
      false,
      { windowMs: 1_000, firstChunkWindowMs: 1_000 },
      controller,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    // 看门狗确实中止了挂死的 TCP 读取，但不记失败、直接走正常完成路径
    expect(controller.signal.aborted).toBe(true);
    expect(failures).toEqual([]);

    const result = await promise;
    expect(result).not.toBeNull();
    expect(result?.message.content).toContain("done text");
  });

  it("裸 [DONE]（零载荷）后挂住 → 不按收尾豁免，仍记一次 provider 失败", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const response = stalledStream(controller.signal, "data: [DONE]\n\n");
    const { deps, failures } = makeDeps();

    const promise = parseStreamingResponse(
      response,
      provider,
      0,
      vi.fn(),
      deps,
      undefined,
      false,
      { windowMs: 1_000, firstChunkWindowMs: 1_000 },
      controller,
    );
    await vi.advanceTimersByTimeAsync(2_000);

    expect(controller.signal.aborted).toBe(true);
    // 没有交付任何载荷 → 不豁免收尾：走 streamReadError 路径记恰一次失败并返回 null
    expect(failures.filter((f) => f.type === "stream_stall")).toHaveLength(1);
    await expect(promise).resolves.toBeNull();
  });
});
