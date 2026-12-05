/**
 * R20B（hermes turn_tool_tally / refused_turn_error 台账面）：
 * tryCallLLM 结果仅在 attempted > 0 时附 toolCallsAttempted/Refused/RefusedNames；
 * refused 只计**执行前正向拒绝**（护栏高险硬拦 / 插件 block / 循环守卫），
 * 实际派发给 handler 的调用（即使失败）只计 attempted 不计 refused
 * （hermes「Exceptions and unfinished calls are attempts, never positive refusals」）。
 */
import { describe, it, expect } from "vitest";
import * as http from "http";
import { tryCallLLM } from "./llm-caller";
import type { LLMCallerDeps } from "./llm-caller";

const RUN_TAG = `r20b-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

function openAIProvider(id: string, port: number) {
  return {
    id, name: id, provider: "openai", model: "m",
    baseURL: `http://127.0.0.1:${port}/v1`,
    apiKey: "sk-test", enabled: true, order: 0, timeout: 5000, maxTokens: 4096, temperature: 0.3,
  } as unknown as LLMCallerDeps["providers"][number];
}

function captureServer(responder: (req: http.IncomingMessage, res: http.ServerResponse, raw: string) => void): { server: http.Server; captured: Array<Record<string, unknown>>; port: number; close: () => void } {
  const captured: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      captured.push(JSON.parse(raw || "{}"));
      responder(req, res, raw);
    });
  });
  server.listen(0);
  const port = (server.address() as { port: number }).port;
  return { server, captured, port, close: () => server.close() };
}

const okReply = (content: string) => JSON.stringify({
  choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
  usage: { total_tokens: 10, prompt_tokens: 8 },
});

const toolCallReply = (id: string, name: string, args: Record<string, unknown>) => JSON.stringify({
  choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }],
  usage: { total_tokens: 10, prompt_tokens: 8 },
});

function deps(overrides: Partial<LLMCallerDeps> = {}): LLMCallerDeps {
  return {
    config: { maxTokens: 4096 } as LLMCallerDeps["config"],
    providers: [],
    persona: { name: "t", style: "s", formatConstraints: "" } as LLMCallerDeps["persona"],
    registeredTools: new Map(),
    conversationHistory: new Map(),
    maxHistoryLength: 200,
    providerStats: new Map(),
    pluginManager: null,
    registry: { resolveService: () => null } as unknown as LLMCallerDeps["registry"],
    sessionManager: null,
    pendingOperations: new Map(),
    toolResultCache: new Map(),
    sessionDataDir: "/tmp",
    sessionPersistenceEnabled: false,
    autoCompactionEnabled: false,
    compactionTokenThreshold: 0,
    compactionManager: null,
    lifecycleManager: null,
    memoryHub: null,
    recordProviderSuccess: () => {},
    recordProviderFailure: () => {},
    getEventLedger: () => null,
    ...overrides,
  } as unknown as LLMCallerDeps;
}

describe("R20B：tryCallLLM 工具拒绝台账（hermes turn_tool_tally export 同判）", () => {
  it("无工具调用：结果不带台账字段（hermes export 仅在 attempted>0 时附加）", async () => {
    const { server, port, close } = captureServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(okReply("done"));
    });
    await new Promise<void>((r) => server.on("listening", r));
    const res = await tryCallLLM(deps(), {
      message: "hi", systemPrompt: "SYS", installedSkills: [],
      providers: [openAIProvider(`r20-none-${RUN_TAG}`, port)],
      startTime: Date.now(), sessionId: `r20-none-${RUN_TAG}`, pendingPermissions: [],
    });
    close();
    expect(res).not.toBeNull();
    expect(res!.toolCallsAttempted).toBeUndefined();
    expect(res!.toolCallsRefused).toBeUndefined();
    expect(res!.toolCallsRefusedNames).toBeUndefined();
  });

  it("护栏高险硬拦（HARDLINE）：refused=attempted，handler 永不派发", async () => {
    let handlerCalls = 0;
    const registeredTools = new Map([
      ["r20_tool", {
        definition: { name: "r20_tool", description: "t", parameters: { cmd: { type: "string" } } },
        handler: async () => { handlerCalls++; return { ok: true }; },
      }],
    ]);
    let call = 0;
    const { server, port, close } = captureServer((_req, res) => {
      call++;
      res.setHeader("Content-Type", "application/json");
      res.end(call === 1 ? toolCallReply("tc-1", "r20_tool", { cmd: "blocked" }) : okReply("FINAL"));
    });
    await new Promise<void>((r) => server.on("listening", r));
    const res = await tryCallLLM(deps({
      registeredTools,
      checkToolGuardrail: (_name, _args) => ({
        passed: false, severity: "high", reason: "hardline: rm -rf target",
      }),
    } as unknown as Partial<LLMCallerDeps>), {
      message: "do it", systemPrompt: "SYS", installedSkills: [],
      providers: [openAIProvider(`r20-hard-${RUN_TAG}`, port)],
      startTime: Date.now(), sessionId: `r20-hard-${RUN_TAG}`, pendingPermissions: [],
    });
    close();
    expect(res).not.toBeNull();
    // 工具进了执行入口 → attempted=1；HARDLINE 拒绝在派发前 → refused=1，handler 零派发
    expect(res!.toolCallsAttempted).toBe(1);
    expect(res!.toolCallsRefused).toBe(1);
    expect(res!.toolCallsRefusedNames).toEqual(["r20_tool"]);
    expect(handlerCalls).toBe(0);
  });

  it("正常执行的工具调用：只计 attempted 不计 refused（exceptions are attempts, never refusals）", async () => {
    let handlerCalls = 0;
    const registeredTools = new Map([
      ["r20_ok", {
        definition: { name: "r20_ok", description: "t", parameters: { cmd: { type: "string" } } },
        handler: async () => { handlerCalls++; return { ok: true }; },
      }],
    ]);
    let call = 0;
    const { server, port, close } = captureServer((_req, res) => {
      call++;
      res.setHeader("Content-Type", "application/json");
      res.end(call === 1 ? toolCallReply("tc-1", "r20_ok", { cmd: "echo 1" }) : okReply("FINAL"));
    });
    await new Promise<void>((r) => server.on("listening", r));
    const res = await tryCallLLM(deps({ registeredTools } as unknown as Partial<LLMCallerDeps>), {
      message: "do it", systemPrompt: "SYS", installedSkills: [],
      providers: [openAIProvider(`r20-ok-${RUN_TAG}`, port)],
      startTime: Date.now(), sessionId: `r20-ok-${RUN_TAG}`, pendingPermissions: [],
    });
    close();
    expect(handlerCalls).toBe(1);
    expect(res!.toolCallsAttempted).toBe(1);
    expect(res!.toolCallsRefused).toBe(0);
    expect(res!.toolCallsRefusedNames).toEqual([]);
  });

  it("插件 before_tool_call block：正向拒绝计入 refused", async () => {
    let handlerCalls = 0;
    const registeredTools = new Map([
      ["r20_plug", {
        definition: { name: "r20_plug", description: "t", parameters: { cmd: { type: "string" } } },
        handler: async () => { handlerCalls++; return { ok: true }; },
      }],
    ]);
    const pluginManager = {
      hasHooks: (t: string) => t === "before_tool_call",
      runHooksMerged: async () => ({ blocked: true, blockReason: "plugin veto", cancelled: false, merged: {} }),
    };
    let call = 0;
    const { server, port, close } = captureServer((_req, res) => {
      call++;
      res.setHeader("Content-Type", "application/json");
      res.end(call === 1 ? toolCallReply("tc-1", "r20_plug", { cmd: "x" }) : okReply("FINAL"));
    });
    await new Promise<void>((r) => server.on("listening", r));
    const res = await tryCallLLM(deps({
      registeredTools,
      pluginManager: pluginManager as unknown as LLMCallerDeps["pluginManager"],
    } as unknown as Partial<LLMCallerDeps>), {
      message: "do it", systemPrompt: "SYS", installedSkills: [],
      providers: [openAIProvider(`r20-plug-${RUN_TAG}`, port)],
      startTime: Date.now(), sessionId: `r20-plug-${RUN_TAG}`, pendingPermissions: [],
    });
    close();
    expect(handlerCalls).toBe(0);
    expect(res!.toolCallsAttempted).toBe(1);
    expect(res!.toolCallsRefused).toBe(1);
    expect(res!.toolCallsRefusedNames).toEqual(["r20_plug"]);
  });
});
