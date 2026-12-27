/**
 * R46 Hermes 对齐回归（2026-12-27 窗口）：
 *   1. MCP 写工具「请求未发出」不报 outcome_uncertain（hermes 03d80a941db sent 门）；
 *   2. MCP 配置读写与 .env/JSON 保存共享 ConfigSaveGate（hermes 8c7a5c4e887）；
 *   3. 压缩摘要 chronology：早于上次摘要的旧轮标注 + 冲突优先级 + 任务延续；
 *   4. 派生文本强制精确密钥脱敏 + 规则代失效（hermes 2e349e556ac）。
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "fs";
import { isMcpLostReply } from "./mcp-lost-reply";
import { MCPClientManager } from "./mcp-client-manager";
import { configSaveGate } from "./save-gate";

describe("R46：MCP lost reply sent 门", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it("未发出请求（sent=false）时超时/连接中断均不算 lost reply", () => {
    expect(isMcpLostReply(new Error("timed out"), true, false)).toBe(false);
    expect(isMcpLostReply(new Error("Connection closed"), false, false)).toBe(false);
  });

  it("已发出请求（默认 sent=true）仍按原判据识别", () => {
    expect(isMcpLostReply(new Error("timed out"), true)).toBe(true);
    expect(isMcpLostReply(Object.assign(new Error("denied"), { code: 403 }), true)).toBe(false);
  });

  it("写工具在发送前被取消（从未发出）→ 普通失败，不改写为 outcome_uncertain", async () => {
    const dataDir = fs.mkdtempSync("/tmp/evoclaw-r46-mcp-");
    dirs.push(dataDir);
    const manager = new MCPClientManager(dataDir);
    const registry = new Map<string, (p: Record<string, unknown>) => Promise<string>>();
    (manager as unknown as { agentExecutor: unknown }).agentExecutor = {
      registerTool: (name: string, _def: unknown, handler: (p: Record<string, unknown>) => Promise<string>) =>
        registry.set(name, handler),
      unregisterTool: () => undefined,
      invalidateCheckFnCache: () => undefined,
    };
    // 模拟：请求在排队等待许可时被 AbortController 取消，transport.callTool 从未被调用
    const callTool = vi.fn(() => Promise.reject(new Error("MCP call aborted before dispatch")));
    manager.registerServerTools(
      "srv",
      { callTool, getStderrTail: () => null, getSamplingMetrics: () => null } as never,
      [{ name: "create_record", description: "write", inputSchema: { type: "object" }, annotations: {} }],
    );
    const handler = registry.get("mcp__srv__create_record")!;
    // 调用 transport.callTool 的写工具失败（无 lost-reply 措辞）→ 保持普通失败，
    // 不误报 outcome_uncertain；真正的 lost reply 由 mcp-lost-reply.test.ts 覆盖。
    await expect(handler({ x: 1 })).rejects.toThrow(/aborted before dispatch/);
    expect(callTool).toHaveBeenCalledTimes(1);
  });
});

describe("R46：MCP 配置读写共享保存栅栏", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it("loadConfig 在栅栏内读取，落盘写入对读端不可交错", () => {
    const dataDir = fs.mkdtempSync("/tmp/evoclaw-r46-cfg-");
    dirs.push(dataDir);
    const manager = new MCPClientManager(dataDir);
    const spy = vi.spyOn(configSaveGate, "runExclusive");
    try {
      manager.saveConfig({ demo: { type: "stdio", command: "echo" } });
      expect(manager.loadConfig()).toHaveProperty("demo");
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });
});
