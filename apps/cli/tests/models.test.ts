/** TUI 模型管理：list/current/switch 走 Gateway 专用端点。 */
import { describe, it, expect, afterEach } from "vitest";
import * as http from "http";
import { setPort } from "../src/utils/api";
import { currentModel, listModels, switchModel } from "../src/utils/models";

async function srv(handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void):
  Promise<{ port: number; close(): Promise<void>; calls: Array<{ path: string; body: string }> }> {
  const calls: Array<{ path: string; body: string }> = [];
  const s = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf-8");
    req.on("data", (c: string) => { body += c; });
    req.on("end", () => {
      calls.push({ path: req.url || "", body });
      handler(req, res, body);
    });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { port: (s.address() as { port: number }).port, calls, close: () => new Promise<void>((r) => s.close(() => r())) };
}
const json = (res: http.ServerResponse, v: unknown, code = 200): void => {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(v));
};
afterEach(() => setPort(27788));

describe("TUI 模型 API", () => {
  it("列出模型", async () => {
    const s = await srv((_req, res) => json(res, { models: [{ id: "gpt-4o", provider: "openai" }] }));
    try {
      setPort(s.port);
      expect(await listModels()).toEqual([{ id: "gpt-4o", provider: "openai" }]);
    } finally { await s.close(); }
  });

  it("当前模型：404 降级为 null（不抛错）", async () => {
    const s = await srv((_req, res) => json(res, { error: "none" }, 404));
    try {
      setPort(s.port);
      expect(await currentModel()).toBeNull();
    } finally { await s.close(); }
  });

  it("切换模型提交 modelId 并回传 previous/current", async () => {
    const s = await srv((_req, res) => json(res, { previous: "a", current: "b" }));
    try {
      setPort(s.port);
      expect(await switchModel("b")).toEqual({ previous: "a", current: "b" });
      expect(s.calls[0].path).toBe("/api/models/switch");
      expect(JSON.parse(s.calls[0].body)).toEqual({ modelId: "b" });
    } finally { await s.close(); }
  });
});
