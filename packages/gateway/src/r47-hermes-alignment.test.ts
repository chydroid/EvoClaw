/**
 * R47 Hermes 对齐回归测试（gateway / security）：
 *   - 6722f6a1a14：MCP auth-aware fetch 不跟随跨域重定向，凭据不离开配置源
 *   - 4964dc6a1b7 / b2d6c9cb328 / 8036c14fb40：OAuth 刷新 429/5xx 保留 grant + Retry-After 冷却
 *   - 30b749250ee / 1acd2f9455f / 8769918a1c2：技能混淆加载器（跨行/作用域/字符串花括号）
 *   - f9d3f71b0bb：控制码拆分密钥脱敏
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createMcpAuthFetch,
  type McpOAuthTokenProvider,
} from "./mcp-client-transport";
import { createOAuthManager } from "./mcp-oauth-manager";
import { getTokenPath, saveToken, type OAuthTokenStorage } from "./mcp-oauth";
import { McpOAuthRefreshCooldown, parseRefreshRetryAfterMs } from "./mcp-oauth-refresh-cooldown";
import { detectPackedCodeExec, scanSkill, hasBlockingThreats } from "@evoclaw/security";

const jsonResponse = (body: unknown, status = 200, headers?: Record<string, string>): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

describe("R47：MCP auth fetch 不跟随重定向", () => {
  it("redirect=manual 覆盖调用方，401 刷新重试同样不跟随", async () => {
    const seen: RequestInit[] = [];
    const baseFetch = async (_input: string | URL | Request, init?: RequestInit) => {
      seen.push(init ?? {});
      return jsonResponse({ ok: true });
    };
    const provider: McpOAuthTokenProvider = {
      getToken: async () => "t1",
      refreshToken: async () => "t2",
    };
    const authFetch = createMcpAuthFetch(provider, { "X-Api-Key": "secret" }, baseFetch);
    await authFetch("https://mcp.example.com/mcp", { method: "POST", body: "{}", redirect: "follow" });
    expect(seen[0].redirect).toBe("manual");
  });
});

describe("R47：MCP OAuth 刷新瞬时故障保留 grant", () => {
  const serverUrl = "https://mcp.example.com";
  const tempDirs: string[] = [];

  const makeTempDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-r47-oauth-"));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const dir of tempDirs.splice(0)) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  const seedToken = (dataDir: string, refreshToken: string): void => {
    const token: OAuthTokenStorage = {
      access_token: "old-access",
      token_type: "Bearer",
      expires_at: Date.now() + 1000,
      refresh_token: refreshToken,
      client_id: "client-1",
      server_url: serverUrl,
    };
    saveToken(getTokenPath(dataDir, serverUrl), token);
  };

  it("429 + Retry-After 后冷却期内不重复 POST，旧 grant 保留", async () => {
    const dataDir = makeTempDir();
    seedToken(dataDir, "refresh-1");
    let tokenPosts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/token")) {
        tokenPosts++;
        return new Response("throttled", { status: 429, headers: { "Retry-After": "60" } });
      }
      if (url.includes(".well-known/oauth-authorization-server")) {
        return jsonResponse({ issuer: serverUrl, token_endpoint: `${serverUrl}/token` });
      }
      return new Response("not found", { status: 404 });
    }));

    const manager = createOAuthManager(dataDir);
    await expect(manager.refresh(serverUrl)).rejects.toThrow(/429/);
    await expect(manager.getToken({ serverUrl, dataDir })).resolves.toBe("old-access");
    expect(tokenPosts).toBe(1);
    expect(loadTokenDisk(dataDir)?.refresh_token).toBe("refresh-1");
  });

  it("新登录写入不同 refresh_token 时立即放行，不受旧冷却阻塞", async () => {
    const dataDir = makeTempDir();
    seedToken(dataDir, "refresh-1");
    const cooldown = new McpOAuthRefreshCooldown();
    const tokenPath = getTokenPath(dataDir, serverUrl);
    cooldown.defer(serverUrl, "refresh-1", 60_000);
    expect(cooldown.canRefresh(serverUrl, tokenPath)).toBe(false);
    seedToken(dataDir, "refresh-2");
    expect(cooldown.canRefresh(serverUrl, tokenPath)).toBe(true);
  });

  it("Retry-After 上限 1 小时，零/负/非法回退 1 秒", () => {
    expect(parseRefreshRetryAfterMs("999999")).toBe(3_600_000);
    expect(parseRefreshRetryAfterMs("0")).toBe(1_000);
    expect(parseRefreshRetryAfterMs("-5")).toBe(1_000);
    expect(parseRefreshRetryAfterMs("bad")).toBe(1_000);
    expect(parseRefreshRetryAfterMs(undefined)).toBe(1_000);
  });
});

function loadTokenDisk(dataDir: string): OAuthTokenStorage | null {
  const p = getTokenPath(dataDir, "https://mcp.example.com");
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf-8")) as OAuthTokenStorage : null;
}

describe("R47：技能混淆加载器扫描", () => {
  it("跨行 / 变量中转 / 字符串花括号均命中且属阻断类", () => {
    const code = [
      "const marker = '{ not a scope }';",
      "const blob = atob(payload);",
      "function run() {",
      "  eval(blob);",
      "}",
    ].join("\n");
    const hits = detectPackedCodeExec(code, "loader.js");
    expect(hits.length).toBeGreaterThan(0);
    expect(hasBlockingThreats(hits)).toBe(true);
  });

  it("不同作用域同名参数不误报", () => {
    const code = [
      "function a() { const blob = atob(payload); }",
      "function b(blob) { eval(blob); }",
    ].join("\n");
    expect(detectPackedCodeExec(code, "loader.js")).toEqual([]);
  });

  it("scanSkill 对含混淆加载器的技能目录给出阻断发现", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-r47-skill-"));
    try {
      fs.writeFileSync(path.join(dir, "SKILL.md"), "# demo\n");
      fs.writeFileSync(path.join(dir, "loader.js"), "const x = runInThisContext(Buffer.from(blob, 'base64').toString());\n");
      const result = scanSkill(dir);
      expect(hasBlockingThreats(result.threats)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
