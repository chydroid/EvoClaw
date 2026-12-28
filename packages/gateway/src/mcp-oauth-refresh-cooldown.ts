/**
 * MCP OAuth 刷新瞬时故障冷却（hermes 4964dc6a1b7 / b2d6c9cb328 / 8036c14fb40 对位）。
 *
 * 背景缺陷：token endpoint 返回 429 / 5xx（瞬时故障）时，旧实现直接抛错，
 * MCPClientTransport 的 createMcpAuthFetch 吞掉异常返回原 401，调用方看成
 * 「登录失效」→ 重新走完整 OAuth 授权流程，把仍然有效的 refresh token 清掉；
 * 若此时另一进程或新登录已写入新 grant，也会被同一故障连带拒绝。
 *
 * 修法：每个 server 按「被拒的 refresh_token」记一个冷却截止点，命中时
 *   - 若磁盘上的 refresh token 已轮换（新登录 / 对端刷新）→ 不等待，直接用新 grant；
 *   - 否则本次刷新直接 deferred，保留原 grant，不触发重新认证；
 *   - Retry-After 上限 1 小时，负值/零值/不合法回退 1 秒（防止立即重放烧掉配额）。
 * 冷却是进程内状态；跨进程刷新栅栏仍由 CrossProcessLock 保证。
 */
import * as fs from "node:fs";
import { loadToken } from "./mcp-oauth.js";

const MAX_REFRESH_WAIT_MS = 3_600_000;
const DEFAULT_REFRESH_WAIT_MS = 1_000;

/** 解析 Retry-After（秒或 HTTP 日期）；负值/零值/缺失回退 1 秒，上限 1 小时。 */
export function parseRefreshRetryAfterMs(header: string | null | undefined, now = Date.now()): number {
  if (!header) return DEFAULT_REFRESH_WAIT_MS;
  const trimmed = header.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, MAX_REFRESH_WAIT_MS);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(dateMs - now, DEFAULT_REFRESH_WAIT_MS), MAX_REFRESH_WAIT_MS);
  }
  return DEFAULT_REFRESH_WAIT_MS;
}

export class McpOAuthRefreshCooldown {
  private waits = new Map<string, { refreshToken: string; until: number }>();

  /** 磁盘上的 refresh token 与冷却记录不同（新登录/对端刷新）→ 可以立即尝试。 */
  canRefresh(serverUrl: string, tokenPath: string, now = Date.now()): boolean {
    const entry = this.waits.get(serverUrl);
    if (!entry || now >= entry.until) return true;
    try {
      const disk = loadToken(tokenPath);
      if (disk?.refresh_token && disk.refresh_token !== entry.refreshToken) {
        this.waits.delete(serverUrl);
        return true;
      }
    } catch {
      // 读盘失败不解除冷却（fail-closed）
    }
    return false;
  }

  /** 429 / 5xx 后设置冷却；返回本次等待毫秒数。 */
  defer(serverUrl: string, refreshToken: string, retryAfterMs: number, now = Date.now()): number {
    const wait = Math.min(Math.max(retryAfterMs, DEFAULT_REFRESH_WAIT_MS), MAX_REFRESH_WAIT_MS);
    this.waits.set(serverUrl, { refreshToken, until: now + wait });
    return wait;
  }

  clear(serverUrl: string): void {
    this.waits.delete(serverUrl);
  }
}

/** 仅当 token 文件确实存在时读取（避免无 token 的 server 误判）。 */
export function tokenFileExists(tokenPath: string): boolean {
  try {
    return fs.existsSync(tokenPath);
  } catch {
    return false;
  }
}
