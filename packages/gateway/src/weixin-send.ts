/**
 * Weixin iLink 出站投递纯函数 — 对标 Hermes plugins/platforms/weixin/adapter.py。
 *
 * 不变量（Hermes 生产踩坑实证）：
 * - HTTP 200 不代表业务成功：必须解析 body 的 `ret`/`errcode`，非 0 即失败。
 * - `-14` 为会话过期；`-2` 且 errmsg 为 "unknown error"/"prepare failed" 是 stale session
 *   而非频率限制。两者且携带 context_token 时：丢弃 token 立即免预算重发一次。
 *   丢弃后仍返回 stale session → 确定性失败（用户必须先主动发消息给 bot 或重新配对），
 *   绝不重试进 rate-limit 通道。
 * - 其余 `-2` 为频率限制：退避重试（间隔放大）。
 * - 超长文本按 Markdown 块（围栏代码块/表格/段落）打包到 2000 字上限分片串行发送。
 */

export const WEIXIN_MAX_MESSAGE_LENGTH = 2000;
export const SESSION_EXPIRED_ERRCODE = -14;
export const RATE_LIMIT_ERRCODE = -2;

export interface WeixinSendVerdict {
  ok: boolean;
  ret?: number | null;
  errcode?: number | null;
  errmsg?: string;
  /** HTTP 非 2xx 或网络异常：可重试 */
  transient: boolean;
  sessionExpired: boolean;
  staleSession: boolean;
  rateLimited: boolean;
  /** 确定性失败（如 session not ready），重试无意义 */
  deterministic?: boolean;
  error?: string;
}

function isStaleSessionErrmsg(errmsg: unknown): boolean {
  const s = String(errmsg ?? "").toLowerCase().trim();
  return s === "unknown error" || s === "prepare failed";
}

export function classifyWeixinSendResponse(status: number, bodyText: string): WeixinSendVerdict {
  let data: Record<string, unknown> | null = null;
  if (bodyText) {
    try {
      const parsed: unknown = JSON.parse(bodyText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      data = null;
    }
  }

  const ret = typeof data?.ret === "number" ? data.ret : null;
  const errcode = typeof data?.errcode === "number" ? data.errcode : null;
  const errmsg = String(data?.errmsg ?? data?.msg ?? "");

  if (!status || status < 200 || status >= 300) {
    return {
      ok: false,
      ret, errcode, errmsg: errmsg || undefined,
      transient: true,
      sessionExpired: false, staleSession: false, rateLimited: false,
      error: `HTTP ${status}: ${bodyText.slice(0, 200)}`,
    };
  }

  const failed = (ret !== null && ret !== 0) || (errcode !== null && errcode !== 0);
  if (!failed) {
    return { ok: true, ret, errcode, transient: false, sessionExpired: false, staleSession: false, rateLimited: false };
  }

  const expired = ret === SESSION_EXPIRED_ERRCODE || errcode === SESSION_EXPIRED_ERRCODE;
  const stale = ret === RATE_LIMIT_ERRCODE || errcode === RATE_LIMIT_ERRCODE
    ? isStaleSessionErrmsg(errmsg)
    : false;

  if (expired || stale) {
    return {
      ok: false, ret, errcode, errmsg: errmsg || undefined,
      transient: false, sessionExpired: true, staleSession: stale, rateLimited: false,
      // 未带 token 仍报 stale 时，由调用方（重试过 tokenless 或无 token）标记 deterministic
      deterministic: false,
      error: `iLink sendmessage session not ready: ret=${ret} errcode=${errcode} errmsg=${errmsg || "unknown error"} — the user must send the bot a message first (or re-pair)`,
    };
  }

  const rateLimited = ret === RATE_LIMIT_ERRCODE || errcode === RATE_LIMIT_ERRCODE;
  return {
    ok: false, ret, errcode, errmsg: errmsg || undefined,
    transient: !rateLimited || true,
    sessionExpired: false, staleSession: false, rateLimited,
    error: `iLink sendmessage error: ret=${ret} errcode=${errcode} errmsg=${errmsg || "unknown error"}`,
  };
}

/** 把一段文本按行尽量打包到 max 以内；单行超 max 时硬切 */
function packLines(text: string, max: number): string[] {
  const out: string[] = [];
  let cur = "";
  for (const rawLine of text.split("\n")) {
    const line = rawLine;
    if (line.length > max) {
      if (cur) { out.push(cur); cur = ""; }
      for (let i = 0; i < line.length; i += max) out.push(line.slice(i, i + max));
      continue;
    }
    const cand = cur ? `${cur}\n${line}` : line;
    if (cand.length <= max) {
      cur = cand;
    } else {
      if (cur) out.push(cur);
      cur = line;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Markdown 块感知分片（对标 hermes `_pack_markdown_blocks_for_weixin` 的精简版）：
 * - 围栏代码块（``` … ```）整体作为一块，不拆在块中间（除非自身超 max，则按行切并保留 ``` 标记）；
 * - 其余按空行段落打包到 max 以内。
 */
export function splitWeixinText(text: string, max: number = WEIXIN_MAX_MESSAGE_LENGTH): string[] {
  if (!text) return [];
  if (text.length <= max) return [text];

  const blocks: string[] = [];
  const lines = text.split("\n");
  let cur: string[] = [];
  let inFence = false;
  const flushPara = () => {
    if (cur.length) {
      const t = cur.join("\n");
      if (t.trim()) blocks.push(t);
      cur = [];
    }
  };
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (!inFence) {
        flushPara();
        inFence = true;
        cur = [line];
      } else {
        cur.push(line);
        blocks.push(cur.join("\n"));
        cur = [];
        inFence = false;
      }
    } else if (inFence) {
      cur.push(line);
    } else if (line.trim() === "") {
      flushPara();
    } else {
      cur.push(line);
    }
  }
  flushPara();
  if (inFence && cur.length) blocks.push(cur.join("\n"));

  const chunks: string[] = [];
  let buf = "";
  const flushBuf = () => { if (buf.trim()) chunks.push(buf); buf = ""; };
  for (const block of blocks) {
    const cand = buf ? `${buf}\n\n${block}` : block;
    if (cand.length <= max) {
      buf = cand;
      continue;
    }
    flushBuf();
    if (block.length <= max) {
      buf = block;
    } else {
      const sub = packLines(block, max);
      for (const piece of sub) chunks.push(piece);
    }
  }
  flushBuf();
  return chunks.length > 0 ? chunks : [text.slice(0, max)];
}
