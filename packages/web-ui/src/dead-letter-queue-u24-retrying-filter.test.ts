/**
 * U24（2026-12-21 审计）：DLQ Retrying 筛选空操作。
 *
 * 根因：服务端 /api/dlq 的 status 参数仅有 "pending"（unreplayed）与 "dead"（replayed）
 * 两个分支（protocol-adapter.ts:8112-8114），"retrying" 无服务端分支、被静默忽略并返回
 * 全部条目；前端原 `statusFilter !== "All"` 直接透传 "retrying" → 筛选恒不生效。
 * "retrying" 的真实语义=已重放且带重试记录（replayed with retries，见 protocol-adapter.ts:8112
 * 注释），映射字段中即 status==="dead" 且 attempts>0。
 * 修复：仅对服务端支持的 Pending/Dead 透传 status 参数，Retrying 由前端客户端侧过滤；
 * 「重试中」统计计数同步改为同一真实语义（服务端从不返回 "retrying" 状态）。
 * 本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

/** 截取 load 回调函数体（到 handleRetry 之前） */
function loadRegion(src: string): string {
  const start = src.indexOf("const load = useCallback(async () => {");
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf("const handleRetry = async", start);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe("DLQ Retrying 筛选（U24 回归）", () => {
  it("status 参数仅对服务端支持的 Pending/Dead 透传，Retrying 不再透传", () => {
    const src = readSrc("DeadLetterQueuePage.tsx");
    const region = loadRegion(src);

    // 服务端仅支持 pending/dead 两个分支
    expect(region).toContain('if (statusFilter === "Pending" || statusFilter === "Dead") opts.status = statusFilter.toLowerCase();');
    // 旧的无条件透传必须清除
    expect(region).not.toContain("if (statusFilter !== \"All\") opts.status");
  });

  it("Retrying 由客户端侧按真实语义过滤（status===\"dead\" 且 attempts>0）", () => {
    const src = readSrc("DeadLetterQueuePage.tsx");
    const region = loadRegion(src);

    expect(region).toContain('if (statusFilter === "Retrying") {');
    expect(region).toContain("filtered = filtered.filter((m) => m.status === \"dead\" && m.attempts > 0);");
    // 过滤结果必须真正写入 messages
    expect(region).toContain("setMessages(filtered);");
  });

  it("Retrying 客户端侧过滤时 total 与列表条数一致", () => {
    const src = readSrc("DeadLetterQueuePage.tsx");
    const region = loadRegion(src);

    // 客户端侧过滤时 total 用过滤后条数，其余沿用服务端 total
    expect(region).toContain("setTotal(statusFilter === \"Retrying\" ? filtered.length : res.total);");
    expect(region).not.toContain("setTotal(res.total);");
  });

  it("「重试中」统计计数对齐真实语义（不再依赖永不出现的 status===\"retrying\"）", () => {
    const src = readSrc("DeadLetterQueuePage.tsx");
    expect(src).toContain("const retryingCount = messages.filter((m) => m.status === \"dead\" && m.attempts > 0).length;");
    expect(src).not.toContain("const retryingCount = messages.filter((m) => m.status === \"retrying\").length;");
  });

  it("修复处带 U24 审计标记注释（引用服务端 status 分支语义）", () => {
    const src = readSrc("DeadLetterQueuePage.tsx");
    expect(src).toContain("★ U24（2026-12-21 审计）");
    expect(src).toContain("replayed with retries");
  });
});
