/**
 * R43 回归：MCP「已发出、回执丢失」= 结果未知（hermes tools/mcp/lost_reply.py 同族）。
 *
 * 缺陷（hermes 62cfec4e759 / 03d80a941db 同族）：
 *   写工具（发消息 / 下单 / 删记录）的 tools/call 超时、连接中断或撞 5xx 时，
 *   旧实现抛裸错误 → 工具结果只剩「失败」→ 模型下一步重发 → **副作用翻倍**。
 *   现如实改写为 outcome_uncertain（可能已生效，先取证再决定）。
 *
 * 本文件覆盖两层：
 *   1. `isMcpLostReply` 判据（超时 / 连接关闭 / 5xx 内部错 = lost；4xx / handler
 *      自写 error / 普通失败 = 不是）；
 *   2. 工具 handler 端到端：写工具超时 → outcome_uncertain；只读工具不误改。
 */

import { describe, it, expect, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { isMcpLostReply, formatLostReply } from "./mcp-lost-reply";
import { MCPClientManager } from "./mcp-client-manager";
import { isSafeToReplayTool } from "./mcp-client-transport";

describe("isMcpLostReply（R43 判据）", () => {
  it("我方 AbortController 超时 = 已发出、未回执", () => {
    expect(isMcpLostReply(new Error("anything"), true)).toBe(true);
  });

  it("Streamable HTTP 4xx 是服务端明确拒绝（未执行），即使 signal 已 abort 也不算 lost", () => {
    const forbidden = Object.assign(new Error("Streamable HTTP error: Error POSTing to endpoint: forbidden"), { code: 403 });
    expect(isMcpLostReply(forbidden, true)).toBe(false);
    expect(isMcpLostReply(Object.assign(new Error("nope"), { code: 404 }), false)).toBe(false);
  });

  it("Streamable HTTP 5xx = lost（网关/反代可能在上游执行后返回）", () => {
    const badGateway = Object.assign(new Error("Streamable HTTP error: Error POSTing to endpoint: "), { code: 502 });
    expect(isMcpLostReply(badGateway, false)).toBe(true);
    expect(isMcpLostReply(Object.assign(new Error("boom"), { code: 503 }), false)).toBe(true);
  });

  it("SDK 连接关闭 / 超时码 = lost（回执可能随连接丢失）", () => {
    const closed = Object.assign(new Error("MCP error -32000: Connection closed"), { code: -32000 });
    const timeout = Object.assign(new Error("MCP error -32001: Request timed out"), { code: -32001 });
    expect(isMcpLostReply(closed, false)).toBe(true);
    expect(isMcpLostReply(timeout, false)).toBe(true);
  });

  it("普通 Error 的连接措辞 = lost（is not connected / Connection closed / socket hang up / ECONNRESET）", () => {
    expect(isMcpLostReply(new Error('MCP server "x" is not connected'), false)).toBe(true);
    expect(isMcpLostReply(new Error("Streamable HTTP error: Connection closed"), false)).toBe(true);
    expect(isMcpLostReply(new Error("socket hang up"), false)).toBe(true);
    expect(isMcpLostReply(new Error("read ECONNRESET"), false)).toBe(true);
  });

  it("handler 自写 JSON-RPC error / 普通失败措辞 = 不是 lost（服务端给了答案）", () => {
    const handlerErr = Object.assign(new Error("Bad arguments: missing field x"), { code: -32602 });
    expect(isMcpLostReply(handlerErr, false)).toBe(false);
    expect(isMcpLostReply(new Error("Tool not found"), false)).toBe(false);
    expect(isMcpLostReply(new Error("validation failed"), false)).toBe(false);
  });

  it("嵌套 cause 里的超时也能识别（重连后的失败不掩盖首次错误）", () => {
    const wrapped = new Error("retry after respawn failed", {
      cause: Object.assign(new Error("MCP error -32001: Request timed out"), { code: -32001 }),
    });
    expect(isMcpLostReply(wrapped, false)).toBe(true);
  });

  it("SDK InternalError『server returned an error response』= lost（上游可能已执行）", () => {
    const e = Object.assign(new Error("server returned an error response"), { code: -32603 });
    expect(isMcpLostReply(e, false)).toBe(true);
    // 其它 InternalError 是服务端自己给的答案
    expect(isMcpLostReply(Object.assign(new Error("internal failure"), { code: -32603 }), false)).toBe(false);
  });

  it("formatLostReply 输出 outcome_uncertain 且明确「不要再发一次」", () => {
    const out = JSON.parse(formatLostReply("srv", "write_file", "timed out")) as {
      outcome_uncertain?: boolean;
      error: string;
    };
    expect(out.outcome_uncertain).toBe(true);
    expect(out.error).toContain("write_file");
    expect(out.error).toContain("UNKNOWN");
    expect(out.error).toContain("may already have taken effect");
  });
});

describe("MCP 工具 handler：写工具失败 → outcome_uncertain（R43 端到端）", () => {
  type Handler = (p: Record<string, unknown>) => Promise<string>;

  function setup(
    tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>,
    callTool: (params: { toolName: string; args: unknown; signal: AbortSignal }) => Promise<unknown>,
  ): { registry: Map<string, Handler>; cleanup: () => void } {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-r43-"));
    const manager = new MCPClientManager(dataDir);
    const registry = new Map<string, Handler>();
    (manager as unknown as { agentExecutor: unknown }).agentExecutor = {
      registerTool: (name: string, _def: unknown, handler: Handler) => registry.set(name, handler),
      unregisterTool: () => undefined,
      invalidateCheckFnCache: () => undefined,
    };
    const transport = { callTool, getStderrTail: () => null, getSamplingMetrics: () => null };
    (manager as unknown as {
      registerServerTools: (name: string, t: unknown, tools: Array<{ name: string; description: string; inputSchema: object; annotations?: object }>) => void;
    }).registerServerTools(
      "srv",
      transport,
      tools.map((t) => ({ name: t.name, description: "", inputSchema: { type: "object" }, annotations: t.annotations })),
    );
    return { registry, cleanup: () => fs.rmSync(dataDir, { recursive: true, force: true }) };
  }

  it("写工具连接中断（非只读）→ outcome_uncertain，而不是裸失败", async () => {
    const { registry, cleanup } = setup(
      [{ name: "create_record", annotations: { readOnlyHint: false } }],
      async () => {
        throw new Error('MCP server "srv" is not connected');
      },
    );
    try {
      const handler = registry.get("mcp__srv__create_record");
      expect(handler).toBeDefined();
      const result = JSON.parse(await handler!({ x: 1 })) as { outcome_uncertain?: boolean; error: string };
      expect(result.outcome_uncertain).toBe(true);
      expect(result.error).toContain("may already have taken effect");
    } finally {
      cleanup();
    }
  });

  it("写工具超时（30s AbortController 触发）→ outcome_uncertain", async () => {
    vi.useFakeTimers();
    try {
      const { registry, cleanup } = setup(
        [{ name: "create_record", annotations: { readOnlyHint: false } }],
        async ({ signal }) => {
          // 模拟 tools/call 挂住直到 signal abort
          await new Promise((_resolve, reject) => {
            if (signal.aborted) return reject(signal.reason);
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
          return { content: [] };
        },
      );
      try {
        const handler = registry.get("mcp__srv__create_record");
        expect(handler).toBeDefined();
        const pending = handler!({ x: 1 });
        // 触发 handler 内部的 30s 超时定时器（signal abort）
        await vi.advanceTimersByTimeAsync(30_001);
        const result = JSON.parse(await pending) as { outcome_uncertain?: boolean; error: string };
        expect(result.outcome_uncertain).toBe(true);
        expect(result.error).toContain("timed out");
      } finally {
        cleanup();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("写工具撞 HTTP 5xx（StreamableHTTPError）→ outcome_uncertain；4xx 仍是普通失败", async () => {
    const http5xx = Object.assign(new Error("Streamable HTTP error: Error POSTing to endpoint: upstream crashed"), { code: 502 });
    const writeTools = [{ name: "create_record", annotations: { readOnlyHint: false } }];
    const { registry, cleanup } = setup(writeTools, async () => {
      throw http5xx;
    });
    const { registry: r4xx, cleanup: c4xx } = setup(writeTools, async () => {
      throw Object.assign(new Error("Streamable HTTP error: Error POSTing to endpoint: forbidden"), { code: 403 });
    });
    try {
      const result = JSON.parse(await registry.get("mcp__srv__create_record")!({})) as { outcome_uncertain?: boolean };
      expect(result.outcome_uncertain).toBe(true);
      // 4xx：服务端明确拒绝，未执行 → 保持普通失败语义
      await expect(r4xx.get("mcp__srv__create_record")!({})).rejects.toThrow(/forbidden/);
    } finally {
      cleanup();
      c4xx();
    }
  });

  it("只读工具同样失败 → 语义保持普通失败（不误报 outcome_uncertain）", async () => {
    const { registry, cleanup } = setup(
      [{ name: "list", annotations: { readOnlyHint: true } }],
      async () => {
        throw new Error('MCP server "srv" is not connected');
      },
    );
    try {
      await expect(registry.get("mcp__srv__list")!({})).rejects.toThrow(/not connected/);
    } finally {
      cleanup();
    }
  });
});

describe("isSafeToReplayTool（写工具判定，R43 复用）", () => {
  it("未声明注解 = 写工具（MCP 规范默认 readOnlyHint=false）", () => {
    expect(isSafeToReplayTool({})).toBe(false);
    expect(isSafeToReplayTool({ annotations: { readOnlyHint: false } })).toBe(false);
    expect(isSafeToReplayTool({ annotations: { readOnlyHint: true } })).toBe(true);
    expect(isSafeToReplayTool({ annotations: { readOnlyHint: true, destructiveHint: true } })).toBe(false);
  });
});
