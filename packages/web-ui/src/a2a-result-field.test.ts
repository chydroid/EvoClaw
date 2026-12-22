/**
 * U8（2026-12-21 审计）：A2A 任务成功结果区永不渲染。
 *
 * 根因：服务端 a2a 任务结果字段是 output（gateway-server.ts a2a/task 返回
 * { taskId, status, output?, error? }），前端类型与渲染读 result → 恒为
 * undefined → 成功结果区永不渲染。
 * 修复：类型与渲染统一改读 output。本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("A2A 任务结果字段（U8 回归）", () => {
  it("A2ATaskResult 类型使用 output 字段", () => {
    const src = readSrc("api-client.ts");
    const typeStart = src.indexOf("export interface A2ATaskResult");
    const typeEnd = src.indexOf("}", typeStart);
    const typeBlock = src.slice(typeStart, typeEnd + 1);
    expect(typeBlock).toContain("output?: unknown;");
    expect(typeBlock).not.toContain("result?: unknown;");
  });

  it("A2APage 结果区渲染读取 output 而非 result", () => {
    const src = readSrc("A2APage.tsx");
    // 渲染段不得再读 taskResult.result
    expect(src).not.toContain("taskResult.result");
    expect(src).toContain("taskResult.output !== undefined");
    expect(src).toContain("typeof taskResult.output === \"string\"");
  });
});
