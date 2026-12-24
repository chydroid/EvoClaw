/**
 * ★ 审计 2026-12-24（P1-3）：幂等缓存（file_write/file_delete）的正确性。
 *
 * 旧实现：
 *  1) 缓存键只有 `工具:参数` —— 不含会话/工作区。会话 B 用相同 {path,content}
 *     写文件时 handler 根本不被调用（静默跳过写入）。
 *  2) 先写缓存再判失败 —— file_write 返回 {success:false,error:"文件已被外部修改"}
 *     也被缓存 5 分钟，模型修正磁盘状态后同参重试一直拿到旧失败。
 *
 * 修法：键 = `${sessionId}::${workspacePath}::${工具:参数}`；仅成功结果入库。
 *
 * 幂等缓存是模块级 Map（跨测试共享），每个用例用唯一 sessionId / 参数隔离。
 */
import { describe, it, expect } from "vitest";
import * as http from "http";
import { tryCallLLM } from "./llm-caller";
import type { LLMCallerDeps } from "./llm-caller";

const RUN_TAG = `idem-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

function provider(id: string, port: number) {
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

/** 第一次返回工具调用，之后一律纯文本收尾（一次 tryCallLLM 只触发一次工具）。 */
function oneToolCallReply(id: string, name: string, args: Record<string, unknown>) {
  let first = true;
  return () => {
    if (first) {
      first = false;
      return JSON.stringify({
        choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }],
        usage: { total_tokens: 10, prompt_tokens: 8 },
      });
    }
    return okReply("done");
  };
}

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

/** 注册一个 file_write 工具，handler 计数并返回预设结果。 */
function fileWriteTool(result: () => unknown): { handler: () => Promise<unknown>; count: () => number } {
  let n = 0;
  const handler = async () => { n++; return result(); };
  return { handler, count: () => n };
}

async function runOnce(
  port: number,
  sessionId: string,
  workspacePath: string,
  handler: () => Promise<unknown>,
): Promise<unknown> {
  const tools = new Map<string, { definition: Record<string, unknown>; handler: (args: Record<string, unknown>) => Promise<unknown> }>();
  tools.set("file_write", {
    definition: { name: "file_write", description: "w", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
    handler,
  });
  return tryCallLLM(deps({ workspacePath, registeredTools: tools as unknown as LLMCallerDeps["registeredTools"] }), {
    message: "write",
    systemPrompt: "SYS",
    installedSkills: [],
    providers: [provider(`p-${RUN_TAG}`, port)],
    startTime: Date.now(),
    sessionId,
    pendingPermissions: [],
  });
}

describe("幂等缓存（P1-3）：跨会话不跳过写入、失败结果不入库", () => {
  it("两个会话同参数 file_write → handler 各被调用一次（旧键跨会话命中会跳过第二次）", async () => {
    const args = { path: `same-${RUN_TAG}.txt`, content: `body-${RUN_TAG}` };
    const { server, port, close } = captureServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(oneToolCallReply(`call-${RUN_TAG}`, "file_write", args)());
    });
    await new Promise<void>((r) => server.on("listening", r));
    try {
      const t1 = fileWriteTool(() => ({ success: true }));
      const t2 = fileWriteTool(() => ({ success: true }));
      await runOnce(port, `sessA-${RUN_TAG}`, `/wsA-${RUN_TAG}`, t1.handler);
      await runOnce(port, `sessB-${RUN_TAG}`, `/wsA-${RUN_TAG}`, t2.handler);
      expect(t1.count()).toBe(1);
      expect(t2.count()).toBe(1);
    } finally {
      close();
    }
  });

  it("先失败后同参重试 → handler 两次都被调用（旧实现把失败结果缓存 5 分钟）", async () => {
    const args = { path: `retry-${RUN_TAG}.txt`, content: `c-${RUN_TAG}` };
    const { server, port, close } = captureServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(oneToolCallReply(`call-${RUN_TAG}`, "file_write", args)());
    });
    await new Promise<void>((r) => server.on("listening", r));
    try {
      const sessionId = `sessR-${RUN_TAG}`;
      let call = 0;
      const tool = fileWriteTool(() => {
        call++;
        // 第一次语义失败（服务端返回 success:false），第二次成功
        return call === 1 ? { success: false, error: "文件已被外部修改，请重新读取" } : { success: true };
      });
      await runOnce(port, sessionId, `/wsR-${RUN_TAG}`, tool.handler);
      await runOnce(port, sessionId, `/wsR-${RUN_TAG}`, tool.handler);
      expect(tool.count()).toBe(2);
    } finally {
      close();
    }
  });
});
