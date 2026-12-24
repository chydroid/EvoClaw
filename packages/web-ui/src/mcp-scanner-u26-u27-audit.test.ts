/**
 * U26 + U27（2026-12-21 审计）：MCPScannerPage 黑名单乐观添加与审计上限。
 *
 * U26 根因：服务端 POST /api/mcp-scanner/blacklist 返回 { success, entry }，
 * entry 含真实 id（bl-${Date.now()}-${randomBytes}）；此前前端自造假 id
 * `bl-${Date.now()}` 乐观添加，真实删除按假 id 调 DELETE 必然 404。
 * 修复：改用服务端返回的 entry.id。
 *
 * U27 根因：服务端 GET /api/mcp-scanner/audit 用 `_req` 忽略 limit 查询参数，
 * 恒返 getAuditLog() 默认 limit=100；前端 `?limit=50` 被忽略。
 * 另：服务端黑名单映射 `addedAt: b.addedAt ?? ...` 但 scanner 返 createdAt:number，
 * addedAt 恒为兜底当前时间；前端乐观添加自造 addedAt 与服务端语义不一致。
 * 修复：前端按 AUDIT_LIMIT=50 客户端切片；乐观添加用 entry.createdAt 映射 ISO。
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

/** 截取 handleAddBlacklist 函数体（从声明到下一个函数声明） */
function extractHandleAddBlacklist(src: string): string {
  const start = src.indexOf("const handleAddBlacklist");
  expect(start).toBeGreaterThan(-1);
  // 找到下一个 `const handleXxx =` 或 `function` 作为结束
  const next = src.indexOf("\n  const handle", start + 10);
  const end = next === -1 ? src.length : next;
  return src.slice(start, end);
}

describe("MCPScannerPage 黑名单与审计（U26+U27 回归）", () => {
  it("U26：handleAddBlacklist 使用服务端返回的 entry.id，不再自造假 id", () => {
    const src = readSrc("MCPScannerPage.tsx");
    const fn = extractHandleAddBlacklist(src);

    // 必须读取服务端响应中的 entry
    expect(fn).toContain("const data = await res.json();");
    expect(fn).toContain("entry = data.entry;");

    // id 来自服务端 entry.id，不再自造 bl-${Date.now()} 作为主路径
    expect(fn).toContain("id: entry?.id");
    // 自造假 id 只能作为兜底（?? 后），不能作为主值
    expect(fn).not.toMatch(/id:\s*`bl-\$\{Date\.now\(\)\}`[^?]/);
  });

  it("U26：删除按真实 entry.id 调 DELETE（handleRemoveBlacklist 用 entry.id）", () => {
    const src = readSrc("MCPScannerPage.tsx");
    // 删除接口使用 entry.id（handleRemoveBlacklist 中）
    expect(src).toContain("fetch(`${API}/api/mcp-scanner/blacklist/${entry.id}`");
  });

  it("U27：审计数据按 AUDIT_LIMIT=50 客户端切片，不依赖服务端 limit 参数", () => {
    const src = readSrc("MCPScannerPage.tsx");

    // 存在 AUDIT_LIMIT 常量且值为 50
    expect(src).toContain("const AUDIT_LIMIT = 50;");

    // loadData 中对审计列表做 slice(-AUDIT_LIMIT)：服务端 getAuditLog 对 append 数组
    // slice(-limit) 返回旧→新的最新 100 条，客户端取最新 50 条（slice(0) 会丢最新条目）
    const loadRegion = src.slice(src.indexOf("const loadData"), src.indexOf("useEffect(() => { loadData()"));
    // ★ 2026-12-24：审计列表先经 asArray 归一（非数组/503 {error} → []），再客户端切片；
    // 语义不变（取最新 AUDIT_LIMIT 条）。
    expect(loadRegion).toContain(".slice(-AUDIT_LIMIT)");
    expect(loadRegion).toContain('asArray<AuditEntry>(auditRes, "entries", "audit")');
  });

  it("U27：乐观添加 addedAt 由 entry.createdAt 映射，不自造 ISO 时间", () => {
    const src = readSrc("MCPScannerPage.tsx");
    const fn = extractHandleAddBlacklist(src);

    // addedAt 来自 entry.createdAt（服务端 number）映射为 ISO
    expect(fn).toContain("entry?.createdAt");
    expect(fn).toContain("new Date(entry.createdAt).toISOString()");

    // 自造 new Date().toISOString() 只能作为兜底（?? 后），不能作为主值
    // 主路径必须是 entry?.createdAt ? ... : ...
    expect(fn).toContain("entry?.createdAt ? new Date(entry.createdAt).toISOString() :");
  });

  it("U27：审计请求仍携带 limit=50（服务端忽略但前端保持契约）", () => {
    const src = readSrc("MCPScannerPage.tsx");
    expect(src).toContain("fetch(`${API}/api/mcp-scanner/audit?limit=50`");
  });
});
