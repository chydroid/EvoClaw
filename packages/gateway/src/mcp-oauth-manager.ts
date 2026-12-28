/**
 * MCP OAuth Manager — 每 server OAuth 状态管理（对标 hermes-agent tools/mcp_oauth_manager.py）
 *
 * 管理多 MCP server 的 OAuth 认证状态：
 *   - 每 server 独立 OAuth 状态机（authenticated / unauthenticated / pending / device_code）
 *   - 401 去重（避免每次调用都触发重新认证）
 *   - Token 自动刷新（惰性刷新 + 主动刷新）
 *   - PKCE 浏览器流程编排（启动回调服务器 → 打印授权 URL → 等待授权码 → 换取 token）
 *   - Device Code 流程编排（请求 device code → 打印用户码 → 轮询 token）
 *   - 跨进程刷新栅栏（防止并发刷新烧掉单次刷新 token）
 */

import * as path from "path";
import * as crypto from "crypto";
import * as fs from "fs";
import { CrossProcessLock } from "@evoclaw/infrastructure";
import { McpOAuthRefreshCooldown, parseRefreshRetryAfterMs } from "./mcp-oauth-refresh-cooldown.js";
import {
  OAuthTokenStorage,
  OAuthServerMetadata,
  loadToken,
  saveToken,
  deleteToken,
  getTokenPath,
  isTokenExpiring,
  isTokenExpired,
  generateState,
  discoverOAuthMetadata,
  buildPkceAuthorizationUrl,
  exchangeCodeForToken,
  requestDeviceCode,
  pollDeviceToken,
  refreshToken,
  tokenResponseToStorage,
  startCallbackServer,
  buildCallbackUri,
  generateClientId,
  TokenResponse,
} from "./mcp-oauth";

// ─── 类型 ──────────────────────────────────────────────────

export type OAuthStatus =
  | "authenticated"      // 有有效 token
  | "unauthenticated"    // 无 token 或 token 已过期
  | "pending"            // PKCE 流程进行中
  | "device_code"        // Device code 流程进行中
  | "error";             // 认证失败

export interface OAuthServerState {
  serverUrl: string;
  status: OAuthStatus;
  hasToken: boolean;
  hasRefreshToken: boolean;
  needsRefresh: boolean;
  lastError?: string;
  metadata?: OAuthServerMetadata;
}

export interface AuthenticateOptions {
  serverUrl: string;
  /** 缺省使用 manager 构造时的 dataDir */
  dataDir?: string;
  scope?: string;
  /** 是否使用 device code 流程（无浏览器环境） */
  deviceCode?: boolean;
  /** 自定义 client_id（不提供则自动生成） */
  clientId?: string;
  /** 自定义 redirect_uri（不提供则使用本地回调服务器） */
  redirectUri?: string;
  /** 回调超时（ms） */
  callbackTimeoutMs?: number;
  /** 打印授权 URL 的回调（用于 CLI 显示） */
  onAuthorizationUrl?: (url: string) => void;
  /** 打印 device code 的回调（用于 CLI 显示） */
  onDeviceCode?: (info: {
    userCode: string;
    verificationUri: string;
    verificationUriComplete?: string;
  }) => void;
}

export interface GetTokenOptions {
  serverUrl: string;
  dataDir: string;
  scope?: string;
  clientId?: string;
}

export interface OAuthManagerOptions {
  dataDir: string;
  /** 刷新栅栏等待上限（默认 60s；测试可缩短） */
  refreshLockTimeoutMs?: number;
}

// ─── headless 门（★ R18G，hermes ff032cf91d5 契约对位）───
// headless（CI / 容器 / 服务器）下浏览器 PKCE 流程永远完不成：授权 URL 无人
// 能打开 → 回调服务器 300s 空等。判定：无交互式 TTY（CI 常见 TTY=1 假阳性由
// 显式 env 覆盖）。语义：headless 时 authenticate 强制走 device code 流程
// （无浏览器路径），refreshToken 拒绝重新发起认证（返回 null 走 401 原样）。

function detectHeadless(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.EVOCLAW_MCP_OAUTH_HEADLESS === "1") return true;
  if (env.EVOCLAW_MCP_OAUTH_HEADLESS === "0") return false;
  if (env.CI === "true" || env.CI === "1") return true;
  if (!env.DISPLAY && !env.BROWSER && !process.stdin.isTTY) return true;
  return false;
}

// ─── 刷新栅栏 ──────────────────────────────────────────────

/**
 * 跨进程刷新栅栏的等待上限。超时 fail-closed（抛错），绝不无锁刷新 ——
 * 刷新 token 是一次性凭证，并发刷新会把后到的实例永久踢出登录态。
 */
const REFRESH_LOCK_TIMEOUT_MS = 60_000;

// ─── Manager ───────────────────────────────────────────────

export class McpOAuthManager {
  private dataDir: string;
  private states = new Map<string, OAuthServerState>();
  private _cache = new Map<string, {
    metadata?: OAuthServerMetadata;
    clientId?: string;
  }>();

  private readonly refreshLockTimeoutMs: number;
  /** ★ R47：按 server 记录瞬时刷新失败的冷却（不清除已保存的 grant）。 */
  private readonly refreshCooldown = new McpOAuthRefreshCooldown();

  constructor(options: OAuthManagerOptions) {
    this.dataDir = options.dataDir;
    this.refreshLockTimeoutMs = options.refreshLockTimeoutMs ?? REFRESH_LOCK_TIMEOUT_MS;
  }

  // ── 公开接口 ────────────────────────────────────────────

  /**
   * 获取 MCP server 的 access token。
   * 如果 token 过期，自动尝试刷新。
   * 如果无 token，返回 null（调用方需要引导用户认证）。
   */
  async getToken(opts: GetTokenOptions): Promise<string | null> {
    const tokenPath = getTokenPath(this.dataDir, opts.serverUrl);
    const token = loadToken(tokenPath);

    if (!token) return null;

    // ★ R47：token endpoint 此前 429/5xx 的冷却期内不重复 POST；
    // 若磁盘上的 refresh token 已轮换（新登录/对端刷新）则不等待。
    if (!this.refreshCooldown.canRefresh(opts.serverUrl, tokenPath)) {
      // 冷却期内不重复 POST，也不触发重新认证；尚未过期的 access token 仍可用
      return isTokenExpired(token) ? null : token.access_token;
    }

    // 如果 token 即将过期，尝试刷新
    if (isTokenExpiring(token)) {
      if (token.refresh_token && token.client_id) {
        try {
          const refreshed = await this._doRefresh(token, opts.serverUrl);
          return refreshed.access_token;
        } catch {
          // 刷新失败，继续用旧 token（如果还没过期）
        }
      }
    }

    // 如果 token 已过期且无刷新 token
    if (isTokenExpired(token) && !token.refresh_token) {
      return null;
    }

    return token.access_token;
  }

  /**
   * 检查 MCP server 的认证状态。
   * R23M：token 文件存在但不可读时不再静默读作「无 token」——
   * status=error + lastError 点名文件（与 hermes 494e0076f15 同族）。
   */
  getStatus(serverUrl: string): OAuthServerState {
    const cached = this.states.get(serverUrl);
    if (cached) return cached;

    const tokenPath = getTokenPath(this.dataDir, serverUrl);
    let token: ReturnType<typeof loadToken>;
    try {
      token = loadToken(tokenPath);
    } catch (err) {
      // 存在但不可读（EACCES/EIO/EMFILE）：fail-closed 报 error，不读作已登出
      token = null;
      const msg = err instanceof Error ? err.message : String(err);
      const state: OAuthServerState = {
        serverUrl,
        status: "error",
        hasToken: false,
        hasRefreshToken: false,
        needsRefresh: false,
        lastError: msg,
      };
      this.states.set(serverUrl, state);
      return state;
    }

    const state: OAuthServerState = {
      serverUrl,
      status: token && !isTokenExpired(token) ? "authenticated" : "unauthenticated",
      hasToken: !!token,
      hasRefreshToken: !!(token && token.refresh_token),
      needsRefresh: !!(token && isTokenExpiring(token)),
    };

    this.states.set(serverUrl, state);
    return state;
  }

  /**
   * 通过 PKCE 浏览器流程进行认证。
   * 启动本地回调服务器 → 打印授权 URL → 等待授权码 → 换取 token。
   *
   * ★ R18G（headless 门）：headless 环境（CI/容器/服务器，无浏览器可打开
   * 授权 URL）强制转 device code 流程——浏览器 PKCE 在此永远完不成，
   * 空等 300s 超时只会把发起方挂死。hermes 对应语义是「headless 直接
   * suppress 交互 OAuth」；EvoClaw 有 device code 无浏览器路径，转过去
   * 是等价的最优解。
   */
  async authenticate(opts: AuthenticateOptions): Promise<OAuthTokenStorage> {
    if (detectHeadless() && !opts.deviceCode) {
      return this.authenticateDeviceCode({ ...opts, deviceCode: true });
    }
    const clientId = opts.clientId || this._getClientId(opts.serverUrl);
    const metadata = await this._getMetadata(opts.serverUrl);

    if (!metadata.authorization_endpoint) {
      throw new Error(`Server ${opts.serverUrl} does not support PKCE authorization flow`);
    }

    // 先生成 state，用于回调服务器校验
    const state = generateState();

    // 启动本地回调服务器（传入 state 进行校验）
    const callbackServer = await startCallbackServer(state);
    const redirectUri = opts.redirectUri || buildCallbackUri(callbackServer.port);

    // 构建授权 URL（使用相同的 state）
    const pkce = buildPkceAuthorizationUrl(metadata, clientId, redirectUri, opts.scope, state);

    // 更新状态为 pending
    this.states.set(opts.serverUrl, {
      serverUrl: opts.serverUrl,
      status: "pending",
      hasToken: false,
      hasRefreshToken: false,
      needsRefresh: false,
    });

    // 打印授权 URL
    if (opts.onAuthorizationUrl) {
      opts.onAuthorizationUrl(pkce.authorizationUrl);
    }

    console.log("\n" + "=".repeat(60));
    console.log("🔍 MCP OAuth — 请在浏览器中完成授权");
    console.log("=".repeat(60));
    console.log(`\n🔗 授权 URL:\n${pkce.authorizationUrl}\n`);
    console.log("⏰ 等待授权码...（最多 5 分钟）\n");
    console.log("=".repeat(60) + "\n");

    // 等待授权码
    const code = await Promise.race([
      callbackServer.waitForCode(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Authorization timed out")), 300000),
      ),
    ]);

    // 关闭回调服务器
    callbackServer.close();

    // 用授权码换取 token
    const tokenResponse = await exchangeCodeForToken(
      metadata,
      clientId,
      redirectUri,
      code,
      pkce.codeVerifier,
    );

    // 保存 token
    const storage = tokenResponseToStorage(tokenResponse, clientId, opts.serverUrl);
    const tokenPath = getTokenPath(this.dataDir, opts.serverUrl);
    saveToken(tokenPath, storage);

    // 更新状态
    this.states.set(opts.serverUrl, {
      serverUrl: opts.serverUrl,
      status: "authenticated",
      hasToken: true,
      hasRefreshToken: !!storage.refresh_token,
      needsRefresh: false,
    });

    console.log("✅ MCP OAuth 认证成功");
    return storage;
  }

  /**
   * 通过 Device Code 流程进行认证（无浏览器环境）。
   * 请求 device code → 打印用户码 → 轮询 token。
   */
  async authenticateDeviceCode(opts: AuthenticateOptions): Promise<OAuthTokenStorage> {
    const clientId = opts.clientId || this._getClientId(opts.serverUrl);
    const metadata = await this._getMetadata(opts.serverUrl);

    if (!metadata.device_authorization_endpoint) {
      throw new Error(`Server ${opts.serverUrl} does not support device code flow`);
    }

    // 请求 device code
    const deviceAuth = await requestDeviceCode(
      metadata.device_authorization_endpoint,
      clientId,
      opts.scope,
    );

    // 更新状态
    this.states.set(opts.serverUrl, {
      serverUrl: opts.serverUrl,
      status: "device_code",
      hasToken: false,
      hasRefreshToken: false,
      needsRefresh: false,
    });

    // 打印用户码
    const displayInfo = {
      userCode: deviceAuth.user_code,
      verificationUri: deviceAuth.verification_uri,
      verificationUriComplete: deviceAuth.verification_uri_complete,
    };

    if (opts.onDeviceCode) {
      opts.onDeviceCode(displayInfo);
    }

    console.log("\n" + "=".repeat(60));
    console.log("🔍 MCP OAuth — Device Code 授权");
    console.log("=".repeat(60));
    console.log(`\n🔑 用户码: ${deviceAuth.user_code}`);
    console.log(`🌐 验证地址: ${deviceAuth.verification_uri}`);
    if (deviceAuth.verification_uri_complete) {
      console.log(`🔗 直接链接: ${deviceAuth.verification_uri_complete}`);
    }
    console.log(`\n⏰ 等待授权...（最多 5 分钟）\n`);
    console.log("=".repeat(60) + "\n");

    // 轮询 device token
    const tokenResponse = await pollDeviceToken(
      metadata.token_endpoint,
      deviceAuth.device_code,
      deviceAuth.interval ? deviceAuth.interval * 1000 : undefined,
      deviceAuth.expires_in ? deviceAuth.expires_in * 1000 : undefined,
    );

    if (!tokenResponse) {
      throw new Error("Device code authentication failed");
    }

    // 保存 token
    const storage = tokenResponseToStorage(tokenResponse, clientId, opts.serverUrl);
    const tokenPath = getTokenPath(this.dataDir, opts.serverUrl);
    saveToken(tokenPath, storage);

    // 更新状态
    this.states.set(opts.serverUrl, {
      serverUrl: opts.serverUrl,
      status: "authenticated",
      hasToken: true,
      hasRefreshToken: !!storage.refresh_token,
      needsRefresh: false,
    });

    console.log("✅ MCP OAuth Device Code 认证成功");
    return storage;
  }

  /**
   * 刷新 token（使用跨进程刷新栅栏）。
   */
  async refresh(serverUrl: string): Promise<OAuthTokenStorage | null> {
    const tokenPath = getTokenPath(this.dataDir, serverUrl);
    const token = loadToken(tokenPath);

    if (!token || !token.refresh_token || !token.client_id) return null;

    // ★ R47：与 getToken 同源的冷却门；新 grant 已写入时立即放行
    if (!this.refreshCooldown.canRefresh(serverUrl, tokenPath)) return null;

    const metadata = await this._getMetadata(serverUrl);

    // 跨进程栅栏：read → POST → persist 整段持锁（P5）。
    // 拿不到锁时 fail-closed，避免并发刷新互相作废 refresh token。
    const lock = this._refreshLock(serverUrl);
    try {
      await lock.acquire(this.refreshLockTimeoutMs);
    } catch (err) {
      throw new Error(
        `MCP OAuth refresh lock unavailable for ${serverUrl}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      // 锁内重读：另一个进程可能已经完成刷新
      const freshToken = loadToken(tokenPath);
      if (!freshToken || !freshToken.refresh_token) return null;

      // 如果刚被刷新过，直接采用磁盘上的新 token，不再 POST
      if (freshToken.access_token !== token.access_token) return freshToken;

      return await this._doRefresh(freshToken, serverUrl, metadata);
    } finally {
      lock.release();
    }
  }

  /**
   * 便捷取 token（直接用 manager 的 dataDir）。
   * 供 MCPClientTransport 的 auth provider 注入。
   */
  async getAccessToken(
    serverUrl: string,
    opts: { scope?: string; clientId?: string } = {},
  ): Promise<string | null> {
    return this.getToken({ serverUrl, dataDir: this.dataDir, ...opts });
  }

  /** 强制刷新一次并返回新 access token（401 重试用）。 */
  async refreshAccessToken(serverUrl: string): Promise<string | null> {
    const token = await this.refresh(serverUrl);
    return token?.access_token ?? null;
  }

  /**
   * 注销（删除 token 文件）。
   */
  logout(serverUrl: string): void {
    const tokenPath = getTokenPath(this.dataDir, serverUrl);
    this.refreshCooldown.clear(serverUrl);
    deleteToken(tokenPath);
    this.states.delete(serverUrl);
    this._cache.delete(serverUrl);
  }

  /**
   * 清除缓存（用于测试）。
   */
  clearCache(): void {
    this.states.clear();
    this._cache.clear();
  }

  // ── 内部方法 ────────────────────────────────────────────

  private async _doRefresh(
    token: OAuthTokenStorage,
    serverUrl: string,
    metadata?: OAuthServerMetadata,
  ): Promise<OAuthTokenStorage> {
    const md = metadata || await this._getMetadata(serverUrl);

    const response = await refreshToken(
      md.token_endpoint,
      token.client_id!,
      token.refresh_token!,
    ).catch((err: unknown) => {
      // ★ R47（hermes 4964dc6a1b7 / b2d6c9cb328 / 8036c14fb40）：429/5xx 是
      // token endpoint 的瞬时故障，绝不能清掉磁盘上的 grant 或触发重新认证。
      // 按「被拒的 refresh_token」记录 Retry-After 冷却（上限 1h，零/负回退 1s）。
      const status = (err as { status?: unknown })?.status;
      const retryAfter = (err as { retryAfter?: unknown })?.retryAfter;
      if (typeof status === "number" && (status === 429 || (status >= 500 && status <= 599))) {
        this.refreshCooldown.defer(
          serverUrl,
          token.refresh_token!,
          parseRefreshRetryAfterMs(typeof retryAfter === "string" ? retryAfter : undefined),
        );
      }
      throw err;
    });

    const storage = tokenResponseToStorage(response, token.client_id!, serverUrl);
    const tokenPath = getTokenPath(this.dataDir, serverUrl);
    saveToken(tokenPath, storage);
    this.refreshCooldown.clear(serverUrl);

    return storage;
  }

  private async _getMetadata(serverUrl: string): Promise<OAuthServerMetadata> {
    const cached = this._cache.get(serverUrl);
    if (cached?.metadata) return cached.metadata;

    const metadata = await discoverOAuthMetadata(serverUrl);
    this._cache.set(serverUrl, { ...this._cache.get(serverUrl), metadata });
    return metadata;
  }

  private _getClientId(serverUrl: string): string {
    const cached = this._cache.get(serverUrl);
    if (cached?.clientId) return cached.clientId;

    const clientId = generateClientId(serverUrl);
    this._cache.set(serverUrl, { ...this._cache.get(serverUrl), clientId });
    return clientId;
  }

  /** 每个 server 一把跨进程锁（wx + PID + stale 检测），锁目录与 token 目录分离。 */
  private _refreshLock(serverUrl: string): CrossProcessLock {
    const lockName = `mcp-oauth-refresh-${crypto
      .createHash("sha256")
      .update(serverUrl)
      .digest("hex")
      .slice(0, 16)}`;
    return new CrossProcessLock(path.join(this.dataDir, "locks"), lockName);
  }
}

/**
 * 创建 OAuth manager 实例。
 */
export function createOAuthManager(dataDir: string, options: Omit<OAuthManagerOptions, "dataDir"> = {}): McpOAuthManager {
  return new McpOAuthManager({ dataDir, ...options });
}

/**
 * 生成随机 token 用于测试。
 */
export function generateTestToken(serverUrl: string): OAuthTokenStorage {
  const random = crypto.randomBytes(16).toString("hex");
  return {
    access_token: `test-access-${random}`,
    token_type: "Bearer",
    expires_at: Date.now() + 3600000,
    refresh_token: `test-refresh-${random}`,
    client_id: `test-client-${random}`,
    server_url: serverUrl,
  };
}

// ─── 文件权限工具 ──────────────────────────────────────────

/**
 * 确保目录存在且权限正确。
 */
export function ensureSecureDir(dirPath: string): void {
  const fullPath = path.join(dirPath, "mcp-oauth");
  fs.mkdirSync(fullPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(fullPath, 0o700);
  } catch { /* ignore */ }
}
