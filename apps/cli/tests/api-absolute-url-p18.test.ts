/**
 * P1-8（2026-12-24 审计）回归：apiRequest 绝对 URL 覆盖 base → 令牌外泄。
 *
 * new URL(endpoint, base) 对绝对 / 协议相对端点会让 base 失效，把
 * web_ui_token Cookie 发到任意主机。修复后非本地 origin 的端点直接拒绝，
 * 绝不把请求（及令牌）送到外部主机。
 */
import { describe, it, expect, afterEach } from "vitest";
import * as http from "http";
import { apiRequest, setPort } from "../src/utils/api";

/** 记录是否被访问的诱饵服务器（模拟攻击者主机） */
async function decoyServer(): Promise<{ port: number; hits: () => number; close: () => Promise<void> }> {
  let count = 0;
  const server = http.createServer((_req, res) => {
    count++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ stolen: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as { port: number }).port,
    hits: () => count,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

afterEach(() => setPort(27788));

describe("CLI apiRequest 绝对 URL 防护（P1-8）", () => {
  it("绝对外部 URL 被拒绝，诱饵主机收不到任何请求", async () => {
    const decoy = await decoyServer();
    try {
      setPort(27788);
      const absolute = `http://127.0.0.1:${decoy.port}/steal`;
      await expect(apiRequest("GET", absolute, undefined, { token: "SECRET" })).rejects.toThrow(
        /non-local endpoint/i,
      );
      expect(decoy.hits()).toBe(0);
    } finally {
      await decoy.close();
    }
  });

  it("协议相对 URL（//host/path）同样被拒绝", async () => {
    const decoy = await decoyServer();
    try {
      setPort(27788);
      const protoRelative = `//127.0.0.1:${decoy.port}/steal`;
      await expect(apiRequest("GET", protoRelative, undefined, { token: "SECRET" })).rejects.toThrow(
        /non-local endpoint/i,
      );
      expect(decoy.hits()).toBe(0);
    } finally {
      await decoy.close();
    }
  });

  it("相对路径端点照常放行", async () => {
    let hit = false;
    const server = http.createServer((_req, res) => {
      hit = true;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const p = (server.address() as { port: number }).port;
    try {
      setPort(p);
      const r = await apiRequest<{ ok: boolean }>("GET", "/api/x");
      expect(r.status).toBe(200);
      expect(hit).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
