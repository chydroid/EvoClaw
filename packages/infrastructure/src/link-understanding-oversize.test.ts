/**
 * I2（2026-12-21 审计）：LinkPreviewer 超 maxFetchBytes 时 Promise 永不 resolve。
 *
 * 根因：响应体累计超过 maxFetchBytes 时只调用 res.destroy()，
 * 而 destroy 触发的是 close 事件而非 end —— res.on("end") 永不触发，
 * Promise 悬挂（调用方 fetchMany 的 Promise.all 整体挂死）。
 *
 * 修复：超限即 destroy 并 resolve（带 "Response too large" 错误的预览），
 * 同时加一次性 guard 防重复 resolve。
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import * as http from "http";

/** SSRFProtection 默认拦截 loopback，测试内替换为放行实现 */
vi.mock("@evoclaw/security", () => ({
  SSRFProtection: class {
    async checkURL(): Promise<{ allowed: boolean; reason: string }> {
      return { allowed: true, reason: "" };
    }
  },
}));

import { LinkPreviewer } from "./link-understanding";

interface TestServer {
  server: http.Server;
  port: number;
  close: () => Promise<void>;
}

function startServer(handler: http.RequestListener): Promise<TestServer> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        server,
        port,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.close();
  }
});

describe("LinkPreviewer — I2 超限响应", () => {
  it("响应超 maxFetchBytes → destroy 后 Promise 仍 resolve（不悬挂）", async () => {
    // 服务端持续推送超过 maxFetchBytes 的响应体
    const srv = await startServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.write("<html><head><title>Big</title></head><body>" + "x".repeat(1024) + "</body></html>");
      // 持续写，确保超限分支被触发
      for (let i = 0; i < 20; i++) {
        res.write("y".repeat(1024));
      }
      res.end();
    });
    servers.push(srv);

    const previewer = new LinkPreviewer({ maxFetchBytes: 1024, timeoutMs: 5000 });
    const url = `http://127.0.0.1:${srv.port}/big`;

    // ★ 核心断言：Promise 必须 settle（修复前永久悬挂）
    const preview = await Promise.race([
      previewer.fetch(url),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("fetch 悬挂未 resolve")), 3000),
      ),
    ]);
    expect(preview.url).toBe(url);
    expect(preview.error).toMatch(/too large|exceed/i);
    expect(preview.statusCode).toBe(200);
  });

  it("超限后 fetchMany 不整体挂死", async () => {
    const srv = await startServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.write("z".repeat(512)); // 首块即触顶
      for (let i = 0; i < 10; i++) {
        res.write("z".repeat(512)); // 持续写，确保超限分支（destroy）被触发
      }
      res.end();
    });
    servers.push(srv);

    const previewer = new LinkPreviewer({ maxFetchBytes: 512, timeoutMs: 5000 });
    const url = `http://127.0.0.1:${srv.port}/many`;

    const [a, b] = await Promise.race([
      previewer.fetchMany([url, url]),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("fetchMany 悬挂未 resolve")), 3000),
      ),
    ]);
    expect(a.error).toMatch(/too large|exceed/i);
    expect(b.error).toMatch(/too large|exceed/i);
  });

  it("恰好推过上限的最后一块也必须判超限（分块时序无关）", async () => {
    // ★ CI Node 24 实证：旧实现「累计未满才收块，满了在**下一块**判超限」，
    //   当越过上限的那块正好是最后一块时 end 先到 → 超限响应被当正常内容解析。
    //   形态：4000B 上限 + 3×1460B（末块把累计从 2920 推到 4380）。
    const srv = await startServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      for (let i = 0; i < 3; i++) res.write(Buffer.alloc(1460, "q"));
      res.end();
    });
    servers.push(srv);

    const previewer = new LinkPreviewer({ maxFetchBytes: 4000, timeoutMs: 5000 });
    const preview = await previewer.fetch(`http://127.0.0.1:${srv.port}/edge`);
    expect(preview.error).toMatch(/too large|exceed/i);
  });

  it("未超限的正常响应仍正常解析（回归不受影响）", async () => {
    const srv = await startServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html><head><title>Small</title><meta name=\"description\" content=\"d\"></head></html>");
    });
    servers.push(srv);

    const previewer = new LinkPreviewer({ maxFetchBytes: 10_000, timeoutMs: 5000 });
    const url = `http://127.0.0.1:${srv.port}/small`;
    const preview = await previewer.fetch(url);
    expect(preview.title).toBe("Small");
    expect(preview.description).toBe("d");
    expect(preview.error).toBeUndefined();
  });
});
