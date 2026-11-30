import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runWithToolCallContext } from "@evoclaw/agent";
import { registerVisionBatchTools } from "../src/tools/vision-batch-tools";

/**
 * v37 T1 实证：checkpoint save 要求模型自报 sessionId，而运行时 tool-call
 * 上下文里已有（其他工具如 file/todo 早已用 getCurrentToolCallContext）。
 * schema 把 sessionId 标为 required:false，模型按 schema 省略 → 白丢一次调用。
 * 本测试钉死：上下文存在时 save 自动注入 sessionId；无上下文且未显式传参时
 * 仍 fail-closed。
 */
describe("checkpoint save × sessionId 自动注入（v37 回归）", () => {
  let tmp: string;
  let handler: (params: Record<string, unknown>) => Promise<unknown>;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-ckpt-"));
    const handlers = new Map<string, (params: Record<string, unknown>) => Promise<unknown>>();
    const executor = {
      registerTool(name: string, _def: unknown, fn: (params: Record<string, unknown>) => Promise<unknown>) {
        handlers.set(name, fn);
      },
    } as never;
    registerVisionBatchTools({
      executor,
      visionAnalyzer: {} as never,
      toolExecutorFn: async () => ({ success: true }),
      checkpointBaseDir: tmp,
    });
    const h = handlers.get("checkpoint");
    if (!h) throw new Error("checkpoint tool not registered");
    handler = h;
  });

  afterEach(() => {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  it("在 tool-call 上下文中省略 sessionId → 自动注入并保存成功", async () => {
    const result = (await runWithToolCallContext(
      { sessionId: "sess-v37", runId: "run-v37" },
      () => handler({ action: "save", messages: [{ role: "user", content: "hi" }] }),
    )) as Record<string, unknown>;
    expect(result.success).toBe(true);
    expect(typeof result.checkpointId).toBe("string");
  });

  it("无上下文且未显式传 sessionId → fail-closed", async () => {
    const result = (await handler({ action: "save", messages: [] })) as Record<string, unknown>;
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("sessionId is required");
  });
});
