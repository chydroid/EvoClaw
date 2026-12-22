/**
 * U12（2026-12-21 审计）：PluginsPage 启用插件永远失败。
 *
 * 根因：POST /api/plugins/:name/toggle 的 wire 格式仅接受 "enabled"/"disabled"
 * （protocol-adapter.ts:5909 硬校验，其余值恒 400），前端直接把 UI 内部状态
 * "active"/"disabled" 当 wire 值发送 → 每次切换恒 400 失败。
 * 修复：发送前把 UI 状态映射为 wire 格式（active→enabled，disabled→disabled）。
 * 本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("PluginsPage 切换插件 wire 格式（U12 回归）", () => {
  it("toggle 请求体发送 wire 格式 status（enabled/disabled），不发 UI 内部 active", () => {
    const src = readSrc("PluginsPage.tsx");
    // 必须有 UI→wire 的映射
    expect(src).toContain("const wireStatus = newStatus === \"active\" ? \"enabled\" : \"disabled\";");
    // 请求体必须发 wireStatus，不得再直接发 newStatus
    expect(src).toContain("body: JSON.stringify({ status: wireStatus })");
    expect(src).not.toContain("body: JSON.stringify({ status: newStatus })");
    // toggle 端点路径不变
    expect(src).toContain("/api/plugins/${encodeURIComponent(plugin.name)}/toggle");
  });

  it("UI 内部状态判定保持 active/disabled 语义（映射只发生在发送边界）", () => {
    const src = readSrc("PluginsPage.tsx");
    // 内部状态翻转仍用 active/disabled
    expect(src).toContain('const newStatus = plugin.status === "active" ? "disabled" : "active";');
    // 状态徽标/统计仍按 UI 内部 active 语义（未被 wire 映射污染）
    expect(src).toContain('p.status === "active"');
  });
});
