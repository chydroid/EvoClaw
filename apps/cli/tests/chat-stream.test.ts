/**
 * CLI 流式聊天测试：SSE 事件 → 回调顺序、双 done 合并、token 注入、中断编排。
 * 临时 HTTP server 直接模拟 Gateway 协议；不触网、不依赖真实服务。
 */
import { describe, it, expect, afterEach } from "vitest";
import * as http from "http";
import { setPort } from "../src/utils/api";
import { cancelChat, extractToolNames, interruptChat, mergeSummary, streamChat, type ChatStreamHandle } from "../src/utils/chat-stream";

interface Recorded {
  headers: http.IncomingHttpHeaders;
  body: string;
  path: string;
}

async function sseServer(handler: (req: http.IncomingMessage, res: http.ServerResponse, recorded: Recorded) => void):
  Promise<{ port: number; close: () => Promise<void>; requests: Recorded[] }> {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf-8");
    req.on("data", (c: string) => { body += c; });
    req.on("end", () => {
      const rec: Recorded = { headers: req.headers, body, path: req.url || "" };
      requests.push(rec);
      handler(req, res, rec);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return {
    port: address.port,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

afterEach(() => { setPort(27788); });

describe("mergeSummary", () => {
  it("后到字段覆盖，先到 thinkingSteps 保留", () => {
    const base = { reply: "A", thinkingSteps: [{ n: 1 }], tokensUsed: 10 };
    const merged = mergeSummary(base, { reply: "B", tokensUsed: 20, thinkingSteps: undefined });
    expect(merged.reply).toBe("B");
    expect(merged.tokensUsed).toBe(20);
    expect(merged.thinkingSteps).toEqual([{ n: 1 }]);
  });
});

describe("extractToolNames — 轮次统计反 over-claim（hermes turn_summary）", () => {
  it("只认成功的 tool_result，跳过 decision 与失败项", () => {
    const steps = [
      { kind: "decision", toolName: "file_write" },
      { kind: "tool_result", toolName: "file_write", ok: true },
      { kind: "tool_result", toolName: "shell_exec", ok: true },
      { kind: "error", toolName: "file_read", ok: false },
      { kind: "tool_result", toolName: "file_read", ok: false },
      { kind: "tool_result", toolName: "file_write", ok: true },
    ];
    expect(extractToolNames(steps)).toEqual(["file_write", "shell_exec"]);
  });

  it("无轨迹或空数组返回空", () => {
    expect(extractToolNames()).toEqual([]);
    expect(extractToolNames([])).toEqual([]);
  });
});

describe("streamChat", () => {
  it("增量顺序与双 done 合并（含跨 chunk 的 event 名）", async () => {
    const srv = await sseServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const payload = frame("token", { delta: "你" }) + frame("token", { delta: "好" }) +
        frame("done", { reply: "你好", thinkingSteps: [{ n: 1 }] }) +
        frame("done", { reply: "你好！", tokensUsed: 42, contextTokens: 100, contextLimit: 128, duration: 1500, sessionId: "s-1" });
      // 人为切分，确保 event 名与 data 不在同一 chunk
      const cut = payload.indexOf("data:");
      res.write(payload.slice(0, cut));
      setTimeout(() => { res.write(payload.slice(cut)); res.end(); }, 10);
    });
    try {
      setPort(srv.port);
      const deltas: string[] = [];
      const dones: string[] = [];
      const result = await streamChat(
        { message: "hi", sessionId: "s-1", token: "tok-1" },
        { onDelta: (d) => deltas.push(d), onDone: (s) => dones.push(s.reply) },
      ).promise;
      expect(deltas).toEqual(["你", "好"]);
      expect(dones).toEqual(["你好", "你好！"]);
      expect(result.summary.reply).toBe("你好！");
      expect(result.summary.tokensUsed).toBe(42);
      expect(result.summary.thinkingSteps).toEqual([{ n: 1 }]);
      expect(result.aborted).toBe(false);
      expect(srv.requests[0].headers.cookie).toBe("web_ui_token=tok-1");
      expect(JSON.parse(srv.requests[0].body)).toEqual({ message: "hi", sessionId: "s-1", stream: true });
    } finally { await srv.close(); }
  });

  it("4xx 错误体解析为 onError", async () => {
    const srv = await sseServer((_req, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });
    try {
      setPort(srv.port);
      const errors: string[] = [];
      const result = await streamChat({ message: "x", sessionId: "s" }, { onError: (m) => errors.push(m) }).promise;
      expect(errors).toEqual(["unauthorized"]);
      expect(result.status).toBe(401);
    } finally { await srv.close(); }
  });

  it("abort 返回 aborted 且不再完成后续事件", async () => {
    const srv = await sseServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(frame("token", { delta: "x" }));
      // 保持连接不结束，由客户端 abort
    });
    try {
      setPort(srv.port);
      const handle = streamChat({ message: "x", sessionId: "s" }, {});
      await new Promise<void>((r) => setTimeout(r, 30));
      handle.abort();
      const result = await handle.promise;
      expect(result.aborted).toBe(true);
      expect(result.summary.reply).toBe("");
    } finally { await srv.close(); }
  });
});

describe("cancelChat / interruptChat", () => {
  it("发送 cancel 请求且路径与 body 正确", async () => {
    const srv = await sseServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ aborted: true }));
    });
    try {
      setPort(srv.port);
      const r = await cancelChat("sid-9", { token: "tk" });
      expect(r).toEqual({ aborted: true });
      expect(srv.requests[0].path).toBe("/api/chat/cancel");
      expect(JSON.parse(srv.requests[0].body)).toEqual({ sessionId: "sid-9" });
      expect(srv.requests[0].headers.cookie).toBe("web_ui_token=tk");
    } finally { await srv.close(); }
  });

  it("先 cancel 服务端，再等流结束，最后才断 socket（避免 durable pause）", async () => {
    const order: string[] = [];
    let resolveStream!: () => void;
    const srv = await sseServer((req, res) => {
      if (req.url === "/api/chat/cancel") {
        order.push("cancel");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ aborted: true }));
        // 让 SSE 流在 cancel 之后自然结束
        resolveStream();
        return;
      }
      order.push("stream-open");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(frame("token", { delta: "a" }));
    });
    try {
      setPort(srv.port);
      const handle: ChatStreamHandle = {
        promise: new Promise((resolve) => resolveStream = () => {
          order.push("stream-end");
          resolve({ summary: { reply: "a" }, aborted: false });
        }),
        completed: new Promise<void>((resolve) => resolveStream = () => {
          order.push("stream-end");
          resolve();
        }),
        abort: () => { order.push("abort"); },
      };
      await interruptChat(handle, "sid-x", { token: "tk", timeoutMs: 1000 });
      expect(order[0]).toBe("cancel");
      expect(order).toContain("stream-end");
      expect(order[order.length - 1]).toBe("abort");
    } finally { await srv.close(); }
  });
});
