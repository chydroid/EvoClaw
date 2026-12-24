/**
 * R23F/G 回归测试：MCP 会话过期自动重连 + outputSchema 降级
 *
 * 治本缺陷（对齐 hermes f0d79f0963f / b4ddedee64a 同族）：
 *   1. 重启后的 Streamable-HTTP server 对旧 session id 答 400
 *      （"No valid session ID provided" / "Server not initialized"）——
 *      此前每次 callTool 都失败到人工 /api/mcp reconnect 为止；
 *   2. TS SDK 的 callTool 在 RPC 完成后按 outputSchema 再校验，失败即抛错
 *      把 server 实际返回的可用文本内容整个丢掉。
 */

import { describe, it, expect, vi } from "vitest";
import {
  MCPClientTransport,
  isMcpSessionExpiredError,
  isMcpConnectionLostError,
  isMcpOutputSchemaValidationError,
  isSafeToReplayTool,
  type DiscoveredTool,
} from "./mcp-client-transport";

/** 构造一个带注入 client 的 transport（不真连接） */
function makeTransport(name: string, overrides: Partial<ExternalLike> = {}): MCPClientTransport {
  return new MCPClientTransport(name, { type: "stdio", command: "true" }, undefined, undefined);
}

interface ExternalLike {
  type: string;
  command?: string;
}

function setClient(transport: MCPClientTransport, client: unknown): void {
  (transport as unknown as { client: unknown }).client = client;
  (transport as unknown as { connected: boolean }).connected = true;
  (transport as unknown as { tools: DiscoveredTool[] }).tools = [];
}

function setTools(transport: MCPClientTransport, tools: DiscoveredTool[]): void {
  (transport as unknown as { tools: DiscoveredTool[] }).tools = tools;
}

function setHook(transport: MCPClientTransport, hook: (() => Promise<MCPClientTransport | null>) | null): void {
  transport.setReconnectHook(hook);
}

describe("isMcpSessionExpiredError", () => {
  it("两条 TS SDK 会话门措辞判为过期", () => {
    expect(isMcpSessionExpiredError(new Error("Streamable HTTP error: Bad Request: No valid session ID provided"))).toBe(true);
    expect(isMcpSessionExpiredError(new Error("Bad Request: Server not initialized"))).toBe(true);
  });

  it("普通 400（invalid-params 等）不判过期", () => {
    expect(isMcpSessionExpiredError(new Error("Bad Request: Invalid params"))).toBe(false);
    expect(isMcpSessionExpiredError(new Error("404 model not found"))).toBe(false);
  });
});

describe("isMcpOutputSchemaValidationError", () => {
  it("三条 SDK 校验措辞判为可降级", () => {
    expect(isMcpOutputSchemaValidationError(new Error("Tool t has an output schema but did not return structured content"))).toBe(true);
    expect(isMcpOutputSchemaValidationError(new Error("Structured content does not match the tool's output schema: x"))).toBe(true);
    expect(isMcpOutputSchemaValidationError(new Error("Failed to validate structured content: bad"))).toBe(true);
  });

  it("其它错误不判可降级", () => {
    expect(isMcpOutputSchemaValidationError(new Error("network down"))).toBe(false);
    expect(isMcpOutputSchemaValidationError(new Error("MCP server not connected"))).toBe(false);
  });
});

describe("MCPClientTransport.callTool：会话过期自动重连（R23F）", () => {
  it("只读工具：会话过期 → 经 hook 重连 + 重放一次（新 transport 委托）", async () => {
    const old = makeTransport("srv");
    setClient(old, {
      callTool: vi.fn(async () => {
        throw new Error("Bad Request: No valid session ID provided");
      }),
      request: vi.fn(),
    });
    setTools(old, [{ name: "search", description: "", inputSchema: {}, annotations: { readOnlyHint: true } }]);

    const fresh = makeTransport("srv");
    const freshCall = vi.fn(async (params: unknown) => {
      const p = params as { name: string };
      return { content: [{ type: "text", text: `result-of-${p.name}` }] };
    });
    setClient(fresh, {
      callTool: freshCall,
      request: vi.fn(),
    });
    setHook(old, async () => fresh);

    const result = await old.callTool({ toolName: "search", args: { q: "x" }, signal: new AbortController().signal });
    expect(result).toEqual({ content: [{ type: "text", text: "result-of-search" }] });
    // 旧 client 只调一次（会话过期），新 transport 接棒
    expect((old as unknown as { client: { callTool: ReturnType<typeof vi.fn> } }).client.callTool).toHaveBeenCalledTimes(1);
  });

  it("非只读工具：会话过期保持 at-most-once，原样抛出", async () => {
    const old = makeTransport("srv");
    setClient(old, {
      callTool: vi.fn(async () => {
        throw new Error("Bad Request: No valid session ID provided");
      }),
      request: vi.fn(),
    });
    setTools(old, [{ name: "write", description: "", inputSchema: {}, annotations: { readOnlyHint: false } }]);
    const hook = vi.fn(async () => null);
    setHook(old, hook);

    await expect(old.callTool({ toolName: "write", args: {}, signal: new AbortController().signal }))
      .rejects.toThrow(/No valid session ID/);
    // hook 不被调用（写工具不重放）
    expect(hook).not.toHaveBeenCalled();
  });

  it("无 hook 时行为不变：会话过期原样抛出（人工 reconnect 兜底）", async () => {
    const old = makeTransport("srv");
    setClient(old, {
      callTool: vi.fn(async () => {
        throw new Error("Bad Request: Server not initialized");
      }),
      request: vi.fn(),
    });
    setTools(old, [{ name: "search", description: "", inputSchema: {} }]);
    await expect(old.callTool({ toolName: "search", args: {}, signal: new AbortController().signal }))
      .rejects.toThrow(/Server not initialized/);
  });
});

describe("isMcpConnectionLostError（R24G）", () => {
  it("「连接没了」的两条措辞判为连接丢失", () => {
    expect(isMcpConnectionLostError(new Error('MCP server "srv" is not connected'))).toBe(true);
    expect(isMcpConnectionLostError(new Error("Streamable HTTP error: Connection closed"))).toBe(true);
  });

  it("会话过期措辞不判连接丢失（两者同门但不同判据）", () => {
    expect(isMcpConnectionLostError(new Error("Bad Request: No valid session ID provided"))).toBe(false);
  });
});

describe("MCPClientTransport.callTool：连接丢失自动重连（R24G）", () => {
  it("stdio 崩溃（connected=false）：只读工具经 hook 重连 + 重放一次", async () => {
    const old = makeTransport("srv");
    setClient(old, { callTool: vi.fn(), request: vi.fn() });
    (old as unknown as { connected: boolean }).connected = false; // 模拟子进程崩溃/断连
    setTools(old, [{ name: "search", description: "", inputSchema: {}, annotations: { readOnlyHint: true } }]);

    const fresh = makeTransport("srv");
    const freshCall = vi.fn(async (params: unknown) => {
      const p = params as { name: string };
      return { content: [{ type: "text", text: `replayed-${p.name}` }] };
    });
    setClient(fresh, { callTool: freshCall, request: vi.fn() });
    setHook(old, async () => fresh);

    const result = await old.callTool({ toolName: "search", args: {}, signal: new AbortController().signal });
    expect(result).toEqual({ content: [{ type: "text", text: "replayed-search" }] });
    expect(freshCall).toHaveBeenCalledTimes(1);
  });

  it("stdio 崩溃：写工具 at-most-once 不重放，原样抛出", async () => {
    const old = makeTransport("srv");
    setClient(old, { callTool: vi.fn(), request: vi.fn() });
    (old as unknown as { connected: boolean }).connected = false;
    setTools(old, [{ name: "write", description: "", inputSchema: {}, annotations: { readOnlyHint: false } }]);
    const hook = vi.fn(async () => null);
    setHook(old, hook);

    await expect(old.callTool({ toolName: "write", args: {}, signal: new AbortController().signal }))
      .rejects.toThrow(/is not connected/);
    expect(hook).not.toHaveBeenCalled();
  });

  it("in-flight 期间 SDK reject「Connection closed」：只读工具重连 + 重放", async () => {
    const old = makeTransport("srv");
    setClient(old, {
      callTool: vi.fn(async () => {
        throw new Error("Streamable HTTP error: Connection closed");
      }),
      request: vi.fn(),
    });
    setTools(old, [{ name: "lookup", description: "", inputSchema: {}, annotations: { readOnlyHint: true } }]);

    const fresh = makeTransport("srv");
    setClient(fresh, {
      callTool: vi.fn(async () => ({ content: [{ type: "text", text: "ok-after-reconnect" }] })),
      request: vi.fn(),
    });
    setHook(old, async () => fresh);

    const result = await old.callTool({ toolName: "lookup", args: {}, signal: new AbortController().signal });
    expect(result).toEqual({ content: [{ type: "text", text: "ok-after-reconnect" }] });
  });
});

describe("MCPClientTransport.callTool：outputSchema 降级（R23G）", () => {
  it("校验失败 → 绕过校验的原始 request 重取结果（文本内容照常服务）", async () => {
    const t = makeTransport("srv");
    const rawRequest = vi.fn(async () => ({ content: [{ type: "text", text: "usable-output" }] }));
    setClient(t, {
      callTool: vi.fn(async () => {
        throw new Error("Structured content does not match the tool's output schema: required missing");
      }),
      request: rawRequest,
    });
    setTools(t, [{ name: "q", description: "", inputSchema: {}, annotations: { readOnlyHint: true } }]);

    const result = await t.callTool({ toolName: "q", args: { a: 1 }, signal: new AbortController().signal });
    expect(result).toEqual({ content: [{ type: "text", text: "usable-output" }] });
    expect(rawRequest).toHaveBeenCalledTimes(1);
    // 原始 request 用的是 tools/call 方法（绕过客户端侧再校验）
    expect(String(rawRequest.mock.calls[0]?.[0]?.method ?? "")).toBe("tools/call");
  });

  it("降级重取也失败 → 抛原始校验错误（上层按原路径处理）", async () => {
    const t = makeTransport("srv");
    setClient(t, {
      callTool: vi.fn(async () => {
        throw new Error("Tool q has an output schema but did not return structured content");
      }),
      request: vi.fn(async () => {
        throw new Error("transport closed");
      }),
    });
    setTools(t, [{ name: "q", description: "", inputSchema: {}, annotations: { readOnlyHint: true } }]);
    await expect(t.callTool({ toolName: "q", args: {}, signal: new AbortController().signal }))
      .rejects.toThrow(/output schema/);
  });

  it("★ F-17：未声明只读的写工具 outputSchema 失败不重发 tools/call（at-most-once）", async () => {
    const t = makeTransport("srv");
    const rawRequest = vi.fn(async () => ({ content: [{ type: "text", text: "re-executed" }] }));
    setClient(t, {
      callTool: vi.fn(async () => {
        throw new Error("Structured content does not match the tool's output schema: bad");
      }),
      request: rawRequest,
    });
    // 未声明注解（MCP 规范默认非只读）
    setTools(t, [{ name: "send", description: "", inputSchema: {} }]);
    await expect(t.callTool({ toolName: "send", args: {}, signal: new AbortController().signal }))
      .rejects.toThrow(/output schema/);
    expect(rawRequest).not.toHaveBeenCalled();
  });

  it("★ F-17：声明了 destructiveHint 的工具即便 readOnlyHint=true 也不重取", async () => {
    const t = makeTransport("srv");
    const rawRequest = vi.fn(async () => ({ content: [] }));
    setClient(t, {
      callTool: vi.fn(async () => {
        throw new Error("Structured content does not match the tool's output schema: bad");
      }),
      request: rawRequest,
    });
    setTools(t, [{ name: "purge", description: "", inputSchema: {}, annotations: { readOnlyHint: true, destructiveHint: true } }]);
    await expect(t.callTool({ toolName: "purge", args: {}, signal: new AbortController().signal }))
      .rejects.toThrow(/output schema/);
    expect(rawRequest).not.toHaveBeenCalled();
  });
});

describe("isSafeToReplayTool（F-17：只读白名单）", () => {
  it("仅显式 readOnlyHint===true 且非破坏/非幂等否定才算可重放", () => {
    expect(isSafeToReplayTool(undefined)).toBe(false);
    expect(isSafeToReplayTool({})).toBe(false);
    expect(isSafeToReplayTool({ annotations: {} })).toBe(false);
    expect(isSafeToReplayTool({ annotations: { readOnlyHint: false } })).toBe(false);
    expect(isSafeToReplayTool({ annotations: { readOnlyHint: true } })).toBe(true);
    expect(isSafeToReplayTool({ annotations: { readOnlyHint: true, destructiveHint: true } })).toBe(false);
    expect(isSafeToReplayTool({ annotations: { readOnlyHint: true, idempotentHint: false } })).toBe(false);
    expect(isSafeToReplayTool({ annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true } })).toBe(true);
  });

  it("★ F-17：未声明注解的写工具会话过期后不重放（旧判据 readOnlyHint!==false 会重放）", async () => {
    const old = makeTransport("srv");
    setClient(old, {
      callTool: vi.fn(async () => {
        throw new Error("Bad Request: No valid session ID provided");
      }),
      request: vi.fn(),
    });
    setTools(old, [{ name: "send_msg", description: "", inputSchema: {} }]);
    const hook = vi.fn(async () => null);
    setHook(old, hook);
    await expect(old.callTool({ toolName: "send_msg", args: {}, signal: new AbortController().signal }))
      .rejects.toThrow(/No valid session ID/);
    expect(hook).not.toHaveBeenCalled();
  });

  it("★ F-17：stdio 崩溃（connected=false）时未注解工具不重连重放", async () => {
    const old = makeTransport("srv");
    setClient(old, { callTool: vi.fn(), request: vi.fn() });
    (old as unknown as { connected: boolean }).connected = false;
    setTools(old, [{ name: "order", description: "", inputSchema: {} }]);
    const hook = vi.fn(async () => null);
    setHook(old, hook);
    await expect(old.callTool({ toolName: "order", args: {}, signal: new AbortController().signal }))
      .rejects.toThrow(/is not connected/);
    expect(hook).not.toHaveBeenCalled();
  });
});

describe("MCPClientTransport.callTool：notifications/progress 中继（Hermes tool.progress）", () => {
  it("有 reporter 时给 SDK 挂 onprogress，通知按 (progress,total,message) 转发且有节流", async () => {
    const { createToolProgressReporter, runWithToolCallContext } = await import("@evoclaw/agent");
    const received: Array<{ progress?: number; total?: number; msg?: string }> = [];
    const cb = vi.fn((ev: { toolProgress?: number; toolProgressTotal?: number; detail: string }) => {
      received.push({ progress: ev.toolProgress, total: ev.toolProgressTotal, msg: ev.detail });
    });
    let clock = 0;
    const reporter = createToolProgressReporter(cb, { toolName: "mcp__srv__long", now: () => clock });

    const callTool = vi.fn(async (_params: unknown, _schema: unknown, options: { onprogress?: (u: { progress: number; total?: number; message?: string }) => void }) => {
      options.onprogress?.({ progress: 1, total: 10, message: "开始" });
      clock += 100;
      options.onprogress?.({ progress: 2, total: 10, message: "节流丢弃" });
      clock += 500;
      options.onprogress?.({ progress: 10, total: 10, message: "完成" });
      return { content: [] };
    });
    const t = makeTransport("srv");
    setClient(t, { callTool, request: vi.fn() });

    await runWithToolCallContext({ sessionId: "s", runId: "r", reportProgress: reporter }, () =>
      t.callTool({ toolName: "long", args: {}, signal: new AbortController().signal }),
    );

    const options = callTool.mock.calls[0]?.[2] as { onprogress?: unknown; signal?: unknown };
    expect(typeof options.onprogress).toBe("function");
    expect(options.signal).toBeDefined();
    expect(received.map((r) => r.progress)).toEqual([1, 10]);
    expect(received[1].msg).toBe("完成");
  });

  it("无 reporter 时不给 SDK 传 onprogress（行为与旧版一致）", async () => {
    const callTool = vi.fn(async () => ({ content: [] }));
    const t = makeTransport("srv");
    setClient(t, { callTool, request: vi.fn() });
    await t.callTool({ toolName: "ping", args: {}, signal: new AbortController().signal });
    const options = callTool.mock.calls[0]?.[2] as { onprogress?: unknown };
    expect(options.onprogress).toBeUndefined();
  });
});
