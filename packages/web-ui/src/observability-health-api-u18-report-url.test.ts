/**
 * U18 同族（2026-12-21 审计）：api-client 的 healthApi.report() 路径与服务端路由不符。
 *
 * 根因：服务端注册的路由是 /health/report（无 /api 前缀，gateway-server.ts:654），
 * 全仓库不存在 /api/health/report 路由；SPA catch-all 正则排除 /api/ 路径，
 * 旧路径 /api/health/report 必 404，ObservabilityPage 调用 healthApi.report()
 * 失败后 catch 吞错、setComponents([])，组件健康列表恒空。
 * 修复：report() 改发 /health/report，与网关路由精确匹配；/api/health/component/*
 * 两端点服务端确有注册（protocol-adapter.ts:8223/8246），保持 /api 前缀不动。
 * 本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("healthApi.report 路径（U18 同族回归）", () => {
  it("report() 发 /health/report（与网关注册路由一致）", () => {
    const src = readSrc("api-client.ts");
    expect(src).toContain('}>("/health/report"),');
    // 旧的错误前缀必须清除
    expect(src).not.toContain('}>("/api/health/report"),');
    expect(src).not.toContain('("/api/health/report")');
  });

  it("component 端点保持 /api 前缀（服务端确有注册，不做过度修复）", () => {
    const src = readSrc("api-client.ts");
    expect(src).toContain('`/api/health/component/${encodeURIComponent(name)}`');
    expect(src).toContain('`/api/health/component/${encodeURIComponent(name)}/check`');
  });

  it("修复处带 U18 同族审计标记注释", () => {
    const src = readSrc("api-client.ts");
    expect(src).toContain("★ U18 同族（2026-12-21 审计）");
  });
});
