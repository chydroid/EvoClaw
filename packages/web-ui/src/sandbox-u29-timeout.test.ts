/**
 * U29（2026-12-21 审计）：SandboxManagerPage 读取不存在字段 + timeoutMs 被忽略。
 *
 * 根因：
 * 1. 服务端 SandboxSession（packages/infrastructure/src/sandbox-manager.ts:22-32）
 *    实际字段为 { id, backend, status, createdAt, lastActivityAt, executeCount, lastError?, policy? }，
 *    不存在 timeoutMs 字段。此前前端 interface 声明 timeoutMs? 且表格渲染
 *    formatMs(sess.timeoutMs) 恒为 undefined → 恒显示 "-"，显示异常。
 * 2. 表单 handleCreate 发送 timeoutMs，但服务端路由 protocol-adapter.ts:7701
 *    仅解构 { backend, docker, ssh }，未透传 timeoutMs 给 createSession
 *    （此为服务端路由缺口，前端提交行为本身正确）。
 *
 * 修复：
 * - SandboxSession 接口移除不存在的 timeoutMs，补全服务端真实字段（status/lastActivityAt/executeCount）。
 * - 会话表格不再读 sess.timeoutMs，改为展示服务端真实返回的 status 字段。
 * - handleCreate 确认表单 timeoutMs 随请求提交（符合 UnifiedSandboxConfig 契约）。
 *
 * 本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

/** 按花括号配对截取 interface 完整块 */
function extractBlock(src: string, marker: string): string {
  const start = src.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const open = src.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return src.slice(start);
}

describe("SandboxManagerPage 字段与 timeoutMs（U29 回归）", () => {
  it("U29：SandboxSession 接口不含不存在的 timeoutMs，含服务端真实字段", () => {
    const src = readSrc("SandboxManagerPage.tsx");
    const block = extractBlock(src, "interface SandboxSession");

    // 必须包含服务端真实字段
    expect(block).toContain("id: string;");
    expect(block).toContain("backend: string;");
    expect(block).toContain("status: string;");
    expect(block).toContain("createdAt: string;");
    expect(block).toContain("lastActivityAt?: string;");
    expect(block).toContain("executeCount?: number;");

    // 不存在的字段必须清除
    expect(block).not.toContain("timeoutMs");
  });

  it("U29：会话表格不再渲染 sess.timeoutMs，改为渲染 sess.status", () => {
    const src = readSrc("SandboxManagerPage.tsx");
    // 定位会话 DataTable 区域（active sessions Section）
    const sectionStart = src.indexOf('t("sandbox.sessions_title"');
    expect(sectionStart).toBeGreaterThan(-1);
    const sectionEnd = src.indexOf("</Card>", sectionStart);
    const region = src.slice(sectionStart, sectionEnd);

    // 不再在渲染代码中读取 sess.timeoutMs（注释中提及旧字段不算）
    // 剔除注释行后再检查
    const codeOnly = region.split("\n").filter(line => !line.trim().startsWith("//")).join("\n");
    expect(codeOnly).not.toContain("sess.timeoutMs");
    // 不再使用 formatMs(sess.timeoutMs)
    expect(codeOnly).not.toContain("formatMs(sess.timeoutMs)");
    // 改为渲染 sess.status
    expect(region).toContain("sess.status");
    // 使用 sandbox.session_status i18n key
    expect(region).toContain('t("sandbox.session_status"');
  });

  it("U29：handleCreate 表单 timeoutMs 随 POST 请求提交", () => {
    const src = readSrc("SandboxManagerPage.tsx");
    const fnStart = src.indexOf("const handleCreate");
    expect(fnStart).toBeGreaterThan(-1);
    const fnEnd = src.indexOf("\n  const handle", fnStart + 10);
    const fn = src.slice(fnStart, fnEnd === -1 ? src.length : fnEnd);

    // POST body 包含 timeoutMs
    expect(fn).toContain("timeoutMs: parseInt(newTimeout, 10) || 30000");
    // 请求发往 /api/sandbox/sessions
    expect(fn).toContain('fetch("/api/sandbox/sessions"');
  });

  it("U29：i18n 含 sandbox.session_status 键（zh + en）", () => {
    const src = readSrc("i18n.ts");
    // zh
    expect(src).toContain('"sandbox.session_status": "状态"');
    // en
    expect(src).toContain('"sandbox.session_status": "Status"');
  });
});
