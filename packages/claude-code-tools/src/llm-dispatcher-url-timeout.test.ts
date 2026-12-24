/**
 * LLMDispatcher.callLLMDirect 回归：
 *  - P1-1：anthropic provider 必须打到 Messages API（/v1/messages），而非
 *          OpenAI 兼容的 /v1/chat/completions（后者对 Anthropic 网关 404）。
 *  - P1-3：拿到响应头后不能清除超时——body 读取阶段必须仍受 abort 约束，
 *          否则慢速/挂死的响应流会让 dispatch 永久挂起。
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { ServiceRegistry } from "@evoclaw/core";
import { LLMDispatcher } from "./llm-dispatcher";
import { TaskDecomposer } from "./task-decomposer";

/** 构造一个只提供指定 provider 的 mock agentModelExecutor（不含 execute，强制走 callLLMDirect） */
function registryWithProvider(provider: {
  id: string;
  name: string;
  provider: string;
  model: string;
  apiKey?: string;
  baseURL?: string;
  enabled: boolean;
  order: number;
  maxTokens: number;
  temperature: number;
  timeout: number;
}): ServiceRegistry {
  const registry = new ServiceRegistry();
  registry.registerService("agentModelExecutor", {
    getProviders: () => [provider],
    registerTool: () => {},
  });
  return registry;
}

const ANTHROPIC_PROVIDER = {
  id: "anthropic",
  name: "Anthropic",
  provider: "anthropic",
  model: "claude-test",
  apiKey: "sk-ant-test",
  // 真实配置形如 https://api.anthropic.com/v1
  baseURL: "https://api.anthropic.com/v1",
  enabled: true,
  order: 1,
  maxTokens: 1024,
  temperature: 0.3,
  timeout: 120000,
};

const TASK = {
  id: "t1",
  parentId: null,
  rootTaskId: "root",
  name: "实现登录",
  description: "实现用户登录",
  type: "code_generation" as const,
  status: "pending" as const,
  priority: 1 as const,
  dependencies: [],
  estimatedComplexity: 5,
  acceptanceCriteria: [],
  context: {},
  retryCount: 0,
  maxRetries: 0,
  createdAt: new Date(),
};

afterEach(() => {
  vi.restoreAllMocks();
  // ★ stubGlobal 的 fetch 不会被 restoreAllMocks 撤销，必须显式 unstub；
  //   否则本文件的假 fetch 泄漏到后续文件（如 gateway 的真实 HTTP 契约测试）。
  vi.unstubAllGlobals();
});

describe("LLMDispatcher.callLLMDirect — URL 分流（P1-1）", () => {
  it("anthropic provider 打到 /v1/messages（不是 /chat/completions）", async () => {
    const seen: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      seen.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({ content: [{ text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: "end_turn" }),
      } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    const dispatcher = new LLMDispatcher(registryWithProvider(ANTHROPIC_PROVIDER));
    const result = await dispatcher.dispatch({ task: TASK });

    expect(result.success).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe("https://api.anthropic.com/v1/messages");
    expect(seen[0]).not.toContain("/chat/completions");
  });

  it("非 anthropic provider 仍打到 /chat/completions", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      seen.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: {} }),
      } as unknown as Response;
    }));

    const dispatcher = new LLMDispatcher(registryWithProvider({
      ...ANTHROPIC_PROVIDER,
      provider: "openai",
      baseURL: "https://api.openai.com/v1",
    }));
    const result = await dispatcher.dispatch({ task: TASK });

    expect(result.success).toBe(true);
    expect(seen[0]).toBe("https://api.openai.com/v1/chat/completions");
  });
});

describe("LLMDispatcher.callLLMDirect — body 读取受超时约束（P1-3）", () => {
  it("响应头已返回但 body 永久挂起时，请求按 provider.timeout 中止而非永久挂起", async () => {
    // 模拟：fetch 立即返回 ok 响应（响应头已到），但 response.json() 永不 resolve，
    // 只有 abort 信号能让它结束。旧实现拿到头后 clearTimeout → json() 永远挂起；
    // 修复后定时器保留，abort 触发 json() 以 AbortError 拒绝。
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: { signal?: AbortSignal }) => {
      const signal = init?.signal;
      return {
        ok: true,
        status: 200,
        json: () => new Promise((_resolve, reject) => {
          if (signal) {
            signal.addEventListener("abort", () => reject(new Error("The operation was aborted")));
          }
          // 永不主动 resolve —— 只有 abort 信号能让它结束
        }),
      } as unknown as Response;
    }));

    const dispatcher = new LLMDispatcher(registryWithProvider({
      ...ANTHROPIC_PROVIDER,
      provider: "openai",
      timeout: 50,
    }), undefined, { maxRetries: 0, retryBaseDelayMs: 0 });

    const start = Date.now();
    const result = await dispatcher.dispatch({ task: TASK });
    const elapsed = Date.now() - start;

    expect(result.success).toBe(false);
    // 旧实现 body 读取无超时 → 此处会永远挂起（测试会超时失败）
    expect(elapsed).toBeLessThan(5000);
  });
});

describe("TaskDecomposer.callLLMDirect — anthropic URL 分流（P1-1）", () => {
  it("LLM 分解对 anthropic provider 打到 /v1/messages", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      seen.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({ content: [{ text: "[]" }] }),
      } as unknown as Response;
    }));

    const decomposer = new TaskDecomposer(registryWithProvider(ANTHROPIC_PROVIDER));
    await decomposer.decompose("实现一个功能模块", undefined);

    // 至少一次 LLM 分解请求，且端点必须是 Messages API
    expect(seen.length).toBeGreaterThanOrEqual(1);
    expect(seen[0]).toBe("https://api.anthropic.com/v1/messages");
  });
});
