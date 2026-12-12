/** 会话生命周期：创建 → sessionId 进入下一轮 chat body；加载 turns；失败降级。 */
import { describe, it, expect, afterEach } from "vitest";
import * as http from "http";
import { setPort } from "../src/utils/api";
import { createSession, listSessions, loadSession, turnsToMessages } from "../src/utils/sessions";
import { streamChat } from "../src/utils/chat-stream";

interface Srv {
  port: number;
  requests: Array<{ path: string; body: string; method: string }>;
  close(): Promise<void>;
}

async function server(handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void): Promise<Srv> {
  const requests: Srv["requests"] = [];
  const s = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf-8");
    req.on("data", (c: string) => { body += c; });
    req.on("end", () => {
      requests.push({ path: req.url || "", body, method: req.method || "" });
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  return {
    port: (s.address() as { port: number }).port,
    requests,
    close: () => new Promise<void>((resolve) => s.close(() => resolve())),
  };
}
const json = (res: http.ServerResponse, code: number, value: unknown): void => {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
};

afterEach(() => { setPort(27788); });

describe("CLI 会话生命周期", () => {
  it("POST /api/sessions 的 sessionId 进入下一轮 chat body", async () => {
    const srv = await server((req, res) => {
      if (req.url === "/api/sessions") return json(res, 200, { success: true, session: { sessionId: "sid-77" } });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end('event: done\ndata: {"reply":"ok"}\n\n');
    });
    try {
      setPort(srv.port);
      const sid = await createSession("default");
      expect(sid).toBe("sid-77");
      const result = await streamChat({ message: "hi", sessionId: sid }).promise;
      expect(result.summary.reply).toBe("ok");
      const chatBody = JSON.parse(srv.requests[1].body);
      expect(chatBody.sessionId).toBe("sid-77");
      expect(chatBody.message).toBe("hi");
    } finally { await srv.close(); }
  });

  it("创建失败（响应缺 sessionId）抛错，可降级无会话跟踪", async () => {
    const srv = await server((_req, res) => json(res, 200, { success: true, session: {} }));
    try {
      setPort(srv.port);
      await expect(createSession()).rejects.toThrow("sessionId");
    } finally { await srv.close(); }
  });

  it("listSessions 兼容对象/数组两种响应形态", async () => {
    const shapes: unknown[] = [
      { success: true, sessions: [{ sessionId: "s-1", agentId: "default", turnCount: 1, status: "active" }] },
      [{ sessionId: "s-2", agentId: "default", turnCount: 2, status: "active" }],
    ];
    let i = 0;
    const srv = await server((_req, res) => json(res, 200, shapes[i++]));
    try {
      setPort(srv.port);
      expect((await listSessions())[0].sessionId).toBe("s-1");
      expect((await listSessions())[0].sessionId).toBe("s-2");
    } finally { await srv.close(); }
  });

  it("loadSession 读取 turns 并兼容 messages/history", async () => {
    const payloads = [
      { session: {}, turns: [{ turnIndex: 0, role: "user", content: "你好", timestamp: "t" }] },
      { messages: [{ role: "assistant", content: "旧格式" }] },
      { history: [{ role: "user", content: "更旧格式" }] },
    ];
    let i = 0;
    const srv = await server((_req, res) => json(res, 200, payloads[i++]));
    try {
      setPort(srv.port);
      expect(turnsToMessages(await loadSession("default", "sid"))).toEqual([{ role: "user", content: "你好" }]);
      expect(turnsToMessages(await loadSession("default", "sid"))).toEqual([{ role: "assistant", content: "旧格式" }]);
      expect(turnsToMessages(await loadSession("default", "sid"))).toEqual([{ role: "user", content: "更旧格式" }]);
    } finally { await srv.close(); }
  });
});
