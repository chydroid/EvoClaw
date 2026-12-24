/**
 * P1-5（2026-12-24 审计）回归：MCP 工具 {error}/isError 结果未置 isError。
 *
 * Gateway 同步结果（mcp-protocol-handler handleToolCall）在工具失败时带
 * isError:true。mcp-server 此前只转发 content、丢掉 isError，客户端把失败
 * 当成功。本测试钉住 toMcpToolResult 透传 isError。
 */
import { describe, it, expect } from "vitest";
import { toMcpToolResult } from "../src/index";

describe("toMcpToolResult（P1-5）", () => {
  it("结果带 isError:true 时透传（失败不被当成功）", () => {
    const out = toMcpToolResult({ content: [{ type: "text", text: "boom" }], isError: true });
    expect(out.isError).toBe(true);
    expect(out.content).toEqual([{ type: "text", text: "boom" }]);
  });

  it("成功结果不带 isError", () => {
    const out = toMcpToolResult({ content: [{ type: "text", text: "ok" }] });
    expect(out.isError).toBeUndefined();
  });

  it("无 content 时回退为 JSON 文本且不崩", () => {
    const out = toMcpToolResult({ foo: "bar" });
    expect(out.content[0].text).toContain("bar");
    expect(out.isError).toBeUndefined();
  });
});
