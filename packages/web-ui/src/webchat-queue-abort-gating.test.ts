/**
 * U4（2026-12-21 审计）：聊天队列自动出队竞态静默丢消息。
 *
 * 根因：流式中止的 catch 以 return 退出，仍会执行 finally 的自动出队；
 * catch 已先行复位 userAbortedRef，finally 看不到中止 → 中止后 300ms
 * 下一条仍自动发出，静默覆盖用户中止。
 * 修复：catch 不再复位标志；finally 在出队前读并复位，为 true 时只清空
 * 队列不自动发送。本测试以源码级断言钉住该协议，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("WebChatPage 队列自动出队中止门控（U4 回归）", () => {
  it("SSE 读取中止的 catch 不再复位 userAbortedRef（复位收口到 finally）", () => {
    const src = readSrc("WebChatPage.tsx");
    const catchStart = src.indexOf("} catch (readErr) {");
    expect(catchStart).toBeGreaterThan(0);
    // 截取 catch 块到 return 之后，断言其中不再有复位
    const afterCatch = src.slice(catchStart, src.indexOf("if (finalData)", catchStart));
    expect(afterCatch).toContain("const wasUserAbort = userAbortedRef.current;");
    expect(afterCatch).not.toContain("userAbortedRef.current = false;");
  });

  it("finally 在自动出队前读并复位标志，中止时只清空队列不自动发送", () => {
    const src = readSrc("WebChatPage.tsx");
    // 出队前先读并复位
    expect(src).toContain("const aborted = userAbortedRef.current;");
    expect(src).toContain("userAbortedRef.current = false;");
    // 出队门控：中止时清空队列
    expect(src).toContain("if (aborted) return [];");
    // 门控位于 Auto-dequeue 段内
    const dequeueIdx = src.indexOf("// Auto-dequeue next message if queue has items");
    const gatedIdx = src.indexOf("if (aborted) return [];");
    expect(gatedIdx).toBeGreaterThan(dequeueIdx);
  });
});
