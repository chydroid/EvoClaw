/**
 * U28（2026-12-21 审计）：ToolSearchPage BM25 原始分被当作 0..1 小数，分级失效。
 *
 * 根因：服务端 BM25 分数是绝对分值（idf*tfNorm，非 0..1），
 * 此前前端 `score*100` 恒被 Math.min(100, ...) 截断到 100，所有结果分数都是 100，
 * 分级阈值（75/50/25）全部判定为 success，分级形同虚设。
 * 修复：计算结果集最高分 maxScore，以 result.score/maxScore*100 归一化，
 * 使分级阈值真正生效。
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

describe("ToolSearchPage BM25 分数分级（U28 回归）", () => {
  it("U28：结果渲染区计算 maxScore 作为归一化基准", () => {
    const src = readSrc("ToolSearchPage.tsx");
    // 结果渲染区存在 maxScore 计算
    const resultsRegion = src.slice(src.indexOf("searched &&"), src.indexOf("Indexed Tools"));
    expect(resultsRegion).toContain("results.reduce((m, r) => Math.max(m, r.score), 0)");
    expect(resultsRegion).toContain("maxScore");
    // maxScore 传给 ToolSearchResultRow
    expect(resultsRegion).toContain("maxScore={maxScore}");
  });

  it("U28：ToolSearchResultRow 接受 maxScore 参数并以 result.score/maxScore 归一化", () => {
    const src = readSrc("ToolSearchPage.tsx");
    const rowStart = src.indexOf("function ToolSearchResultRow");
    expect(rowStart).toBeGreaterThan(-1);
    const rowEnd = src.indexOf("\n}\n", rowStart) + 2;
    const rowFn = src.slice(rowStart, rowEnd);

    // 组件签名包含 maxScore 参数
    expect(rowFn).toContain("maxScore: number;");
    // 分数计算以 result.score / maxScore 归一化，不再直接 score*100
    expect(rowFn).toContain("result.score / maxScore");
    expect(rowFn).toContain("Math.min(100, Math.round((result.score / maxScore) * 100))");
    // 不再有裸的 score*100 作为主路径（防回归旧写法）
    expect(rowFn).not.toMatch(/scorePercent\s*=\s*Math\.min\(100,\s*Math\.round\(result\.score\s*\*\s*100\)\)/);
  });

  it("U28：分级阈值基于归一化分数（75/50/25）", () => {
    const src = readSrc("ToolSearchPage.tsx");
    const rowStart = src.indexOf("function ToolSearchResultRow");
    const rowEnd = src.indexOf("\n}\n", rowStart) + 2;
    const rowFn = src.slice(rowStart, rowEnd);

    expect(rowFn).toContain("scorePercent >= 75 ? \"success\"");
    expect(rowFn).toContain("scorePercent >= 50 ? \"info\"");
    expect(rowFn).toContain("scorePercent >= 25 ? \"warning\"");
    expect(rowFn).toContain("\"default\"");
  });

  it("U28：maxScore 为 0 时分数为 0（空集/无结果兜底）", () => {
    const src = readSrc("ToolSearchPage.tsx");
    const rowStart = src.indexOf("function ToolSearchResultRow");
    const rowEnd = src.indexOf("\n}\n", rowStart) + 2;
    const rowFn = src.slice(rowStart, rowEnd);

    // maxScore > 0 时归一化，否则分数为 0（三元可能跨行，用正则容错空白）
    expect(rowFn).toMatch(/maxScore\s*>\s*0\s*\?/);
    expect(rowFn).toMatch(/:\s*0\s*;/);
  });
});
