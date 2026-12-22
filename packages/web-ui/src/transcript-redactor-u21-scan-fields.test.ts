/**
 * U21（2026-12-21 审计）：TranscriptRedactor 扫描结果字段错位高亮失效。
 *
 * 根因：服务端 /api/transcript-redactor/scan（gateway-server.ts:2823-2841）
 * 返回 redacted（别名自 RedactionResult.text）与 matches（别名自
 * RedactionResult.redactions）；每项为 { pattern, severity, count }
 *（security/transcript-redactor.ts:40-48），**不含 match/patternName/index**。
 * 原前端 ScanMatch 自造 match/patternName/index 字段，高亮取
 * `m.match` 恒 undefined → 高亮失效，命中列表字段全错位。
 * 修复：ScanMatch 对齐服务端真实字段；高亮依据改为命中模式在已加载规则
 * 中的替换模板（replacementsForMatches）；命中列表渲染 pattern/count。
 * 注意：U13 已修的审计表（text/redactions/totalRedactions/timestamp）不动。
 * 本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("TranscriptRedactor 扫描结果字段（U21 回归）", () => {
  it("ScanMatch 对齐服务端真实字段（pattern/severity/count，无 match/patternName/index）", () => {
    const src = readSrc("TranscriptRedactorPage.tsx");
    const start = src.indexOf("// ★ U21（2026-12-21 审计）：服务端扫描结果");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("}", src.indexOf("interface ScanMatch", start)) + 1;
    const block = src.slice(start, end);
    expect(block).toContain("interface ScanMatch");
    expect(block).toContain("pattern: string;");
    expect(block).toContain("severity: Severity;");
    expect(block).toContain("count: number;");
    expect(block).toContain("★ U21");
    for (const old of ["patternName: string;", "match: string;", "index: number;"]) {
      expect(block, `ScanMatch 残留旧字段 ${old}`).not.toContain(old);
    }
  });

  it("高亮依据为命中模式的替换模板（replacementsForMatches，不取 m.match）", () => {
    const src = readSrc("TranscriptRedactorPage.tsx");
    // 辅助函数存在且从 rules 取 replacement（含上方 U21 注释）
    const fnStart = src.indexOf("★ U21：高亮依据为命中模式在规则中的替换模板");
    expect(fnStart).toBeGreaterThan(-1);
    const fnBlock = src.slice(fnStart, src.indexOf("}", src.indexOf("return matches.map", fnStart)) + 1);
    expect(fnBlock).toContain("function replacementsForMatches");
    expect(fnBlock).toContain("r.replacement");
    expect(fnBlock).toContain("byName.get(m.pattern)");
    expect(fnBlock).toContain("★ U21");
    // 高亮调用点使用该辅助函数
    const highlightCall = src.slice(src.indexOf("highlightRedacted(testResult.redacted"), src.indexOf("</pre>", src.indexOf("highlightRedacted(testResult.redacted")));
    expect(highlightCall).toContain("replacementsForMatches(testResult.matches, rules)");
    expect(highlightCall).not.toContain("m.match");
  });

  it("命中列表渲染服务端真实字段（pattern/count，无 patternName/index/match）", () => {
    const src = readSrc("TranscriptRedactorPage.tsx");
    const start = src.indexOf("redactor.test.detected");
    expect(start).toBeGreaterThan(-1);
    const region = src.slice(start, src.indexOf("</Section>", start));
    expect(region).toContain("{m.pattern}");
    expect(region).toContain("{m.count}");
    expect(region).toContain("{m.severity}");
    for (const old of ["m.patternName", "m.index", "m.match"]) {
      expect(region, `命中列表残留 ${old}`).not.toContain(old);
    }
  });

  it("U13 审计表字段不受影响（text/redactions/totalRedactions/timestamp 仍在）", () => {
    const src = readSrc("TranscriptRedactorPage.tsx");
    const start = src.indexOf('tab === "audit"');
    expect(start).toBeGreaterThan(-1);
    const region = src.slice(start, src.indexOf("</Card>", start));
    expect(region).toContain("a.timestamp");
    expect(region).toContain("a.text");
    expect(region).toContain("a.totalRedactions");
    expect(region).toContain("a.redactions");
    expect(region).toContain('keyFn={(a, i) => `${a.timestamp}-${i}`}');
  });
});
