/**
 * U17（2026-12-21 审计）：HealthAggregator 导出弹窗 status "up" 映射缺失全灰。
 *
 * 根因：服务端组件健康状态为 "up" | "down" | "degraded"（observability.ts:74，
 * 初始即 "up"），导出弹窗的组件列表只映射 healthy/degraded/down/unhealthy，
 * "up" 落空全部置灰（var(--text-muted)）。
 * 修复：弹窗组件列表把 "up" 与 "healthy" 一同映射到正常/可用样式（var(--success)）。
 * 本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("HealthAggregator 导出弹窗状态映射（U17 回归）", () => {
  it('导出弹窗组件列表把 "up" 映射到成功样式', () => {
    const src = readSrc("HealthAggregatorPage.tsx");
    // 限定导出弹窗内组件列表区段（healthReport.components.map 到 </Modal>）
    const listStart = src.indexOf("healthReport.components.map");
    expect(listStart, "未找到导出弹窗组件列表").toBeGreaterThan(-1);
    const region = src.slice(listStart, src.indexOf("</Modal>", listStart));
    expect(region).toContain('comp.status === "healthy" || comp.status === "up" ? "var(--success)"');
  });

  it("弹窗组件列表保留 degraded/down/unhealthy 映射（既有行为不变）", () => {
    const src = readSrc("HealthAggregatorPage.tsx");
    const listStart = src.indexOf("healthReport.components.map");
    const region = src.slice(listStart, src.indexOf("</Modal>", listStart));
    expect(region).toContain('comp.status === "degraded" ? "var(--warning)"');
    expect(region).toContain('comp.status === "down" || comp.status === "unhealthy" ? "var(--error)"');
    // 兜底灰仍保留（未知状态）
    expect(region).toContain('"var(--text-muted)"');
  });

  it("弹窗整体状态行映射不受影响（仍按 healthy/degraded 判定）", () => {
    const src = readSrc("HealthAggregatorPage.tsx");
    // 整体状态行在弹窗内、组件列表之前，不应被 U17 修复改动
    const overallRow = src.slice(src.indexOf("report_status"), src.indexOf("report_uptime"));
    expect(overallRow).toContain('healthReport.status === "healthy" ? "var(--success)"');
    expect(overallRow).toContain('healthReport.status === "degraded" ? "var(--warning)"');
  });
});
