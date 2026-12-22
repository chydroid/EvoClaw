/**
 * U25（2026-12-21 审计）：DLQ 类型筛选恒空。
 *
 * 根因：服务端 /api/dlq 把 ?type 查询参数映射为 failureType 过滤
 * （protocol-adapter.ts:8111 `query.failureType = String(req.query.type)`），而映射响应里
 * `type: m.channel`（channel 名，如 wechat/discord），并非失败类型。前端类型筛选下拉的取值
 * 取自 m.type（channel），发送给服务端后与 failureType 永不匹配 → 结果恒为空。
 * 修复：类型筛选下拉取值改为真实类型字段 failureType（服务端映射响应携带，
 * protocol-adapter.ts:8133），请求参数名 ?type 保持（服务端契约）；api-client DeadLetter
 * 接口补充 failureType 字段以对齐服务端返回结构。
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

describe("DLQ 类型筛选（U25 回归）", () => {
  it("类型下拉取值改为真实字段 failureType（不再取 m.type/channel）", () => {
    const src = readSrc("DeadLetterQueuePage.tsx");
    expect(src).toContain("messages.map((m) => m.failureType)");
    // 旧的取 m.type（channel）做筛选值必须清除
    expect(src).not.toContain("messages.map((m) => m.type)");
    // 空值需剔除，避免下拉出现空选项
    expect(src).toContain(".filter((v): v is string => Boolean(v))");
  });

  it("请求参数名 ?type 保持服务端契约（服务端映射为 failureType）", () => {
    const src = readSrc("DeadLetterQueuePage.tsx");
    expect(src).toContain("if (typeFilter) opts.type = typeFilter;");
  });

  it("api-client DeadLetter 接口补充 failureType 字段（对齐服务端返回结构）", () => {
    const src = readSrc("api-client.ts");
    const block = extractBlock(src, "export interface DeadLetter");
    expect(block).toContain("failureType?: string;");
  });

  it("修复处带 U25 审计标记注释（说明 ?type 映射为 failureType）", () => {
    const src = readSrc("DeadLetterQueuePage.tsx");
    expect(src).toContain("★ U25（2026-12-21 审计）");
    expect(src).toContain("query.failureType");
  });
});
