/**
 * U10（2026-12-21 审计）：AnalyticsPage 缓存命中率未乘 100。
 *
 * 根因：cacheHitRate 是 0..1 小数（服务端 totalCacheHit/totalInputTokens），
 * 旧实现 `(cacheHitRate || 0).toFixed(1)` 直接渲染，0.92 显示 "0.9%"；
 * 同页 errorRate 有 ×100，唯独 cacheHitRate 漏乘。
 * 修复：×100，与 errorRate 口径一致。本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("AnalyticsPage 缓存命中率口径（U10 回归）", () => {
  it("cacheHitRate 渲染乘 100", () => {
    const src = readSrc("AnalyticsPage.tsx");
    expect(src).toContain("((tokenOverview.cacheHitRate || 0) * 100).toFixed(1)");
  });

  it("不再存在漏乘 100 的裸 toFixed 渲染", () => {
    const src = readSrc("AnalyticsPage.tsx");
    expect(src).not.toContain("(tokenOverview.cacheHitRate || 0).toFixed(1)");
  });
});
