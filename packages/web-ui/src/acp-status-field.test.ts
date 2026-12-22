/**
 * U9（2026-12-21 审计）：ACP 代理卡片连接状态恒「已连接」。
 *
 * 根因：服务端 /api/acp/agents 返回 status（available/busy/offline），
 * 无 connected 布尔字段；前端 `connected !== false` 对 undefined 恒 true，
 * offline 也显示已连接。
 * 修复：类型与判定统一按 status === "offline" 为断开。本测试以源码级
 * 断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("ACP 连接状态判定（U9 回归）", () => {
  it("AcpAgentInfo 类型使用 status 字段，不再有 connected 布尔", () => {
    const src = readSrc("api-client.ts");
    const typeStart = src.indexOf("export interface AcpAgentInfo");
    const typeEnd = src.indexOf("}", typeStart);
    const typeBlock = src.slice(typeStart, typeEnd + 1);
    expect(typeBlock).toContain('status?: "available" | "busy" | "offline";');
    expect(typeBlock).not.toContain("connected?: boolean;");
  });

  it("ACPPage 计数与卡片判定均按 status === offline 为断开", () => {
    const src = readSrc("ACPPage.tsx");
    expect(src).toContain('agents.filter(a => a.status !== "offline")');
    expect(src).toContain("const connected = agent.status !== \"offline\";");
    // 旧判定不得残留（排除注释行——修复说明注释本身会引用旧判定）
    const codeOnly = src.split("\n").filter(l => !l.trim().startsWith("//")).join("\n");
    expect(codeOnly).not.toContain("connected !== false");
    expect(codeOnly).not.toContain("a.connected !== false");
  });
});
