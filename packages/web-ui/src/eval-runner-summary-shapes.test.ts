/**
 * U11（2026-12-21 审计）：EvalRunnerPage 数据结构与服务端完全不符，整页无有效数据。
 *
 * 根因：前端按「每次运行=单个用例」自造 EvalRun/EvalCase 结构
 * （caseId/caseName/model/status/score/createdAt、description），
 * 而服务端（packages/agent/src/evals/types.ts）真实结构是
 * EvalRunSummary（一次运行=多用例聚合：totalCases/passed/failed/
 * averageScore/averageDurationMs/timestamp/results[]）与
 * EvalCase（input/expectedBehavior/difficulty，无 description）。
 * 字段全部对不上 → 表格空列、详情无数据。
 * 修复：类型与渲染对齐服务端 EvalRunSummary/EvalResult/EvalCase。
 * 本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("EvalRunnerPage 运行级数据结构（U11 回归）", () => {
  it("EvalRun 类型对齐服务端 EvalRunSummary（聚合字段，非单用例字段）", () => {
    const src = readSrc("EvalRunnerPage.tsx");
    // 服务端聚合字段必须存在
    for (const field of [
      "totalCases: number;",
      "passed: number;",
      "failed: number;",
      "averageScore: number;",
      "averageDurationMs: number;",
      "timestamp: number;",
      "results?: EvalResult[];",
      "categoryBreakdown?: Record<string, { total: number; passed: number; averageScore: number }>;",
    ]) {
      expect(src, `EvalRun 缺少 ${field}`).toContain(field);
    }
    // 旧的单用例自造字段必须清除
    for (const field of [
      "caseId?: string;",
      "caseName?: string;",
      "model?: string;",
      "status: string;",
      "createdAt: string;",
      "completedAt?: string;",
    ]) {
      expect(src, `EvalRun 残留旧字段 ${field}`).not.toContain(field);
    }
  });

  it("EvalCase 类型对齐服务端（input/expectedBehavior/difficulty，无 description）", () => {
    const src = readSrc("EvalRunnerPage.tsx");
    expect(src).toContain("expectedBehavior: string;");
    expect(src).toContain("input: string;");
    expect(src).toContain("difficulty: \"easy\" | \"medium\" | \"hard\";");
    expect(src).not.toContain("description?: string;");
  });

  it("EvalResult 类型包含逐用例结果字段", () => {
    const src = readSrc("EvalRunnerPage.tsx");
    for (const field of [
      "caseId: string;",
      "caseName: string;",
      "actualOutput: string;",
      "taskCompleted: boolean;",
      "score: number;",
      "tokensUsed: number;",
      "durationMs: number;",
      "details: string;",
      "patternMatched: boolean;",
      "hallucinationDetected: boolean;",
    ]) {
      expect(src, `EvalResult 缺少 ${field}`).toContain(field);
    }
  });

  it("运行历史表渲染聚合字段（totalCases/averageScore/timestamp/推导状态）", () => {
    const src = readSrc("EvalRunnerPage.tsx");
    expect(src).toContain("r.totalCases");
    expect(src).toContain("r.averageScore");
    expect(src).toContain("r.timestamp");
    expect(src).toContain("deriveRunStatus(r)");
    // 旧的按单用例渲染必须清除——限定在运行历史表区段内
    // （results[] 逐用例表合法使用 r.caseName/r.caseId，不可整文件否定）
    const runsStart = src.indexOf('title={t("eval.runs_title"');
    const detailStart = src.indexOf("{detailRunId && (");
    expect(runsStart).toBeGreaterThan(-1);
    expect(detailStart).toBeGreaterThan(runsStart);
    const runsRegion = src.slice(runsStart, detailStart);
    for (const old of ["r.caseName", "r.model", "r.status", "r.createdAt", "r.score", "r.caseId"]) {
      expect(runsRegion, `运行表残留 ${old}`).not.toContain(old);
    }
  });

  it("详情弹窗渲染运行级统计与 results[] 逐用例表", () => {
    const src = readSrc("EvalRunnerPage.tsx");
    expect(src).toContain("detail.results");
    expect(src).toContain("detail.categoryBreakdown");
    expect(src).toContain("detail.averageScore");
    expect(src).toContain("detail.averageDurationMs");
    expect(src).toContain("detail.timestamp");
    // 旧的单用例平铺渲染必须清除
    for (const old of ["detail.caseName", "detail.input", "detail.expected", "detail.actual", "detail.output", "detail.durationMs", "detail.tokensUsed", "detail.score"]) {
      expect(src, `详情弹窗残留 ${old}`).not.toContain(old);
    }
  });

  it("用例表渲染 expectedBehavior/difficulty，不再读不存在的 description", () => {
    const src = readSrc("EvalRunnerPage.tsx");
    expect(src).toContain("c.expectedBehavior");
    expect(src).toContain("c.difficulty");
    expect(src).not.toContain("c.description");
  });

  it("formatTime 接受毫秒数字 timestamp（服务端 timestamp 为数字）", () => {
    const src = readSrc("EvalRunnerPage.tsx");
    expect(src).toContain("function formatTime(iso: string | number | undefined, locale: string)");
  });
});
