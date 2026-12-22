/**
 * U13（2026-12-21 审计）：TranscriptRedactor 审计页整表空白。
 *
 * 根因：服务端 AuditLogEntry（packages/security/src/transcript-redactor.ts:179）
 * 实际结构是 { text, redactions[], totalRedactions, timestamp:number }，
 * 前端自造的 AuditEntry（id/patternName/severity/originalMasked/channel/session）
 * 字段服务端从不返回 → 所有列空白且 React key 恒 undefined。
 * 修复：AuditEntry 与表格渲染对齐服务端真实字段，key 用 timestamp+行号。
 * 本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

/** 按花括号配对截取 interface 完整块（字段内可能含 `{ }`） */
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

describe("TranscriptRedactor 审计页字段（U13 回归）", () => {
  it("AuditEntry 类型对齐服务端 AuditLogEntry（text/redactions/totalRedactions/timestamp:number）", () => {
    const src = readSrc("TranscriptRedactorPage.tsx");
    const block = extractBlock(src, "interface AuditEntry");
    expect(block).toContain("text: string;");
    expect(block).toContain("redactions: Array<{ pattern: string; severity: string; count: number }>;");
    expect(block).toContain("totalRedactions: number;");
    expect(block).toContain("timestamp: number;");
    // 服务端从不返回的自造字段必须清除
    for (const old of ["id: string;", "patternName: string;", "severity: Severity;", "originalMasked: string;", "channel: string;", "session: string;"]) {
      expect(block, `AuditEntry 残留旧字段 ${old}`).not.toContain(old);
    }
  });

  it("审计表渲染服务端真实字段（text/totalRedactions/redactions 明细）", () => {
    const src = readSrc("TranscriptRedactorPage.tsx");
    // 限定审计表区段（tab === "audit" 到其后的 </Card>）
    const start = src.indexOf("tab === \"audit\"");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("</Card>", start);
    const region = src.slice(start, end);
    expect(region).toContain("a.timestamp");
    expect(region).toContain("a.text");
    expect(region).toContain("a.totalRedactions");
    expect(region).toContain("a.redactions");
    expect(region).toContain("r.pattern");
    expect(region).toContain("r.count");
    // 旧的自造字段渲染必须清除
    for (const old of ["a.patternName", "a.severity", "a.originalMasked", "a.channel", "a.session"]) {
      expect(region, `审计表残留 ${old}`).not.toContain(old);
    }
  });

  it("React key 用 timestamp+行号（服务端条目无 id）", () => {
    const src = readSrc("TranscriptRedactorPage.tsx");
    const auditStart = src.indexOf("tab === \"audit\"");
    const region = src.slice(auditStart, src.indexOf("</Card>", auditStart));
    expect(region).toContain("keyFn={(a, i) => `${a.timestamp}-${i}`}");
    expect(region).not.toContain("keyFn={a => a.id}");
  });
});
