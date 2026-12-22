/**
 * 2026-12-22 审计修复回归：TranscriptRedactor 对象脱敏。
 * 数组自引用（`a.push(a)`，不可信数据）此前不入 visited，无限递归栈溢出。
 */
import { describe, it, expect } from "vitest";
import { TranscriptRedactor } from "./transcript-redactor";

describe("TranscriptRedactor 循环引用（2026-12-22 审计修复）", () => {
  it("自引用数组不栈溢出，输出 [Circular]", () => {
    const redactor = new TranscriptRedactor();
    const arr: unknown[] = ["hello"];
    arr.push(arr); // 自引用
    const result = redactor.redactObject(arr) as unknown[];
    expect(result[0]).toBe("hello");
    expect(result[1]).toBe("[Circular]");
  });

  it("自引用对象仍返回 [Circular]（原有行为不回归）", () => {
    const redactor = new TranscriptRedactor();
    const obj: Record<string, unknown> = { name: "x" };
    obj.self = obj;
    const result = redactor.redactObject(obj) as Record<string, unknown>;
    expect(result.self).toBe("[Circular]");
  });

  it("嵌套对象内数组自引用不栈溢出", () => {
    const redactor = new TranscriptRedactor();
    const arr: unknown[] = [1];
    arr.push(arr);
    const obj = { data: arr, note: "ok" };
    const result = redactor.redactObject(obj) as { data: unknown[]; note: string };
    expect(result.note).toBe("ok");
    expect(result.data[1]).toBe("[Circular]");
  });
});
