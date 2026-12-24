/**
 * P1-6（2026-12-24 审计）回归：CLI SSE 连接失败 status Promise 永不 settle。
 *
 * 连接建立前就失败（拒绝连接）时，http.request 的响应回调从不触发，
 * status Promise 永不 resolve；streamChat 里 `await stream.status` 永久挂起，
 * 整个聊天 Promise 不返回（CLI 卡死）。修复后失败路径把 status 收口为 0。
 */
import { describe, it, expect, afterEach } from "vitest";
import * as net from "net";
import { setPort } from "../src/utils/api";
import { streamChat } from "../src/utils/chat-stream";

afterEach(() => setPort(27788));

/** 取一个当前无人监听的端口（连上即拒绝） */
async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

describe("CLI SSE 连接失败不挂起（P1-6）", () => {
  it("连接被拒时 streamChat 的 promise 在合理时间内返回 error", async () => {
    setPort(await freePort());
    const handle = streamChat("hi", "sess-x", {}, { timeoutMs: 3000 });

    // 竞速：连接失败应在 2s 内返回，而不是永久挂起
    const result = await Promise.race([
      handle.promise,
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 2000)),
    ]);
    expect(result).not.toBe("timeout");
    if (result !== "timeout") {
      expect(result.error).toBeTruthy();
      expect(result.status).toBe(0);
    }
  });
});
