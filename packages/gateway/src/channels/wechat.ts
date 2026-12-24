/**
 * WeChat (微信) Official Account / Enterprise WeChat (企业微信) Channel Adapter
 *
 * Supports two modes:
 *  1. 微信公众号 (Official Account) — passive reply + customer service messages
 *  2. 企业微信 (Enterprise WeChat / WeCom) — bot webhook + API
 *
 * WeChat Official Account docs: https://developers.weixin.qq.com/doc/offiaccount/
 * WeCom docs: https://developer.work.weixin.qq.com/document/
 *
 * Features:
 *  - XML message parsing (WeChat uses XML, not JSON)
 *  - Token signature verification
 *  - AES message decryption (optional)
 *  - Passive reply and customer service push
 *  - WeCom bot webhook mode (simpler, JSON-based)
 */

import { createHash, createHmac, timingSafeEqual } from "crypto";
import type { ChannelAdapter, ChannelConfig, ChannelHealthResult, ChannelMessage, ChannelSendResult, ChannelType } from "../channel-manager.js";

// ── Config ────────────────────────────────────────────────

export interface WeChatConfig {
  /** WeChat mode: "official" for 公众号, "wecom" for 企业微信 */
  mode: "official" | "wecom";
  /** Official Account: Token for signature verification */
  token?: string;
  /** Official Account: EncodingAESKey (optional, for encrypted mode) */
  encodingAESKey?: string;
  /** Official Account: AppID */
  appId?: string;
  /** Official Account: AppSecret for access_token */
  appSecret?: string;
  /** WeCom: Corp ID */
  corpId?: string;
  /** WeCom: Corp Secret */
  corpSecret?: string;
  /** WeCom: Bot webhook key (for webhook mode, receives JSON) */
  botKey?: string;
  /** WeCom: 应用 AgentId（API 模式发送应用消息时必需） */
  agentId?: number;
  /** API base URL */
  baseURL?: string;
}

// ── WeCom 智能机器人回调解析 ──────────────────────────────

/**
 * 企业微信智能机器人（JSON 回调）→ ChannelMessage。
 *
 * 报文形态（官方文档「接收消息」）：
 *   { msgtype, msgid, aibotid, chattype: "single"|"group", chatid, from: { userid },
 *     create_time, text: { content } | image: { url }, ... }
 * 旧实现按公众号 XML 字段（FromUserName/MsgType/Content/CreateTime）读取，
 * JSON 回调永远落到默认值：from="unknown"、text=""、群聊被当成单聊。
 * 同时兼容 XML 风格字段，便于同一适配器测试/回放两种形态。
 */
export function parseWeComCallback(body: Record<string, unknown>): ChannelMessage {
  const pickStr = (...vals: unknown[]): string | undefined => {
    for (const v of vals) if (typeof v === "string" && v.length > 0) return v;
    return undefined;
  };
  const asObj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
  const from = asObj(body.from);
  const text = asObj(body.text);

  const msgType = pickStr(body.msgtype, body.MsgType) ?? "unknown";
  const chatType = pickStr(body.chattype, body.ChatType);
  const isGroup = chatType === "group" || Boolean(body.MentionedList) || Array.isArray(body.mention);

  // create_time 秒级；CreateTime 同语义
  const rawTs = Number(body.create_time ?? body.CreateTime);
  const timestamp = Number.isFinite(rawTs) && rawTs > 0 ? new Date(rawTs * 1000) : new Date();

  let content = "";
  switch (msgType) {
    case "text":
      content = pickStr(text.content, body.Content) ?? "";
      break;
    case "image":
      content = "[图片]";
      break;
    case "voice":
      content = "[语音]";
      break;
    case "video":
      content = "[视频]";
      break;
    case "file":
      content = "[文件]";
      break;
    case "mixed":
      content = pickStr(body.Content) ?? "[图文混排]";
      break;
    default:
      content = msgType === "unknown" ? "" : `[${msgType}]`;
  }

  const chatId = pickStr(body.chatid);
  const fromUserId = pickStr(from.userid, body.FromUserName);
  const to = isGroup ? (chatId ?? "group") : pickStr(body.aibotid, body.ToUserName) ?? "direct";

  return {
    messageId: pickStr(body.msgid, body.MsgId) ?? `msg_${Date.now()}`,
    channel: "wechat" as ChannelType,
    from: fromUserId ?? chatId ?? "unknown",
    to,
    text: content,
    timestamp: timestamp.toISOString(),
    isDirect: !isGroup,
    isGroup,
    raw: body,
  };
}

// ── Adapter ───────────────────────────────────────────────

export class WeChatAdapter implements ChannelAdapter {
  readonly type: ChannelType = "wechat" as ChannelType;

  private config: WeChatConfig;
  private channelConfig: ChannelConfig;
  private baseURL: string;
  private accessToken: string | null = null;
  private tokenExpiry = 0;
  private tokenRefreshPromise: Promise<void> | null = null;
  private messageHandler: ((msg: ChannelMessage) => Promise<void>) | null = null;
  private statusHandler: ((status: "connected" | "disconnected" | "reconnecting" | "error") => void) | null = null;

  constructor(channelConfig: ChannelConfig) {
    this.channelConfig = channelConfig;
    this.config = channelConfig.settings as unknown as WeChatConfig;
    this.baseURL = this.config.baseURL ?? (
      this.config.mode === "wecom"
        ? "https://qyapi.weixin.qq.com"
        : "https://api.weixin.qq.com"
    );
  }

  async start(): Promise<void> {
    try {
      if (this.config.mode === "official" && this.config.appId && this.config.appSecret) {
        await this.refreshOfficialToken();
      } else if (this.config.mode === "wecom" && this.config.corpId && this.config.corpSecret) {
        await this.refreshWeComToken();
      }
      this.statusHandler?.("connected");
    } catch (err) {
      this.statusHandler?.("error");
      console.error(`[WeChat] Start failed: ${err}`);
    }
  }

  async stop(): Promise<void> {
    // 清理凭证，避免重启时使用过期 token / 残留的刷新 Promise
    this.accessToken = null;
    this.tokenExpiry = 0;
    this.tokenRefreshPromise = null;
    this.statusHandler?.("disconnected");
  }

  async sendMessage(
    target: string,
    text: string,
    options?: { replyTo?: string; attachments?: ChannelMessage["attachments"] }
  ): Promise<ChannelSendResult> {
    try {
      if (this.config.mode === "wecom" && this.config.botKey) {
        // WeCom bot webhook mode — simple JSON POST
        return this.sendWeComBot(target, text);
      }

      if (this.config.mode === "wecom") {
        return this.sendWeComAPI(target, text);
      }

      // Official Account — customer service message
      return this.sendOfficialCS(target, text);

    } catch (err) {
      return {
        success: false,
        error: (err as Error).message,
        channel: "wechat" as ChannelType,
      };
    }
  }

  async healthCheck(): Promise<ChannelHealthResult> {
    try {
      if (this.config.mode === "wecom") {
        if (this.accessToken || this.config.botKey) {
          return { healthy: true, message: "WeCom is healthy" };
        }
        return { healthy: false, message: "WeCom access token and bot key are both missing" };
      }
      if (this.accessToken) {
        return { healthy: true, message: "WeChat Official Account is healthy" };
      }
      return { healthy: false, message: "WeChat access token is missing" };
    } catch (err) {
      return { healthy: false, message: (err as Error).message };
    }
  }

  onMessage(handler: (msg: ChannelMessage) => Promise<void>): void {
    this.messageHandler = handler;
  }

  onStatusChange(handler: (status: "connected" | "disconnected" | "reconnecting" | "error") => void): void {
    this.statusHandler = handler;
  }

  /**
   * Verify WeChat Official Account server signature.
   * Called when WeChat server validates your callback URL.
   */
  verifySignature(timestamp: string, nonce: string, signature: string): boolean {
    if (!this.config.token) return false;

    const arr = [this.config.token, timestamp, nonce].sort();
    const str = arr.join("");
    const hash = createHash("sha1").update(str).digest("hex");
    const hashBuf = Buffer.from(hash);
    const sigBuf = Buffer.from(signature);
    if (hashBuf.length !== sigBuf.length) return false;
    return timingSafeEqual(hashBuf, sigBuf);
  }

  /**
   * Handle incoming XML message from WeChat Official Account.
   * Parse and convert to internal ChannelMessage format.
   */
  async handleOfficialMessage(
    xmlBody: string,
    signatureParams: { timestamp: string; nonce: string; signature: string },
  ): Promise<string> {
    // 签名验证 (fail-closed)：未配置 token 或签名不通过均拒绝请求
    if (!this.verifySignature(signatureParams.timestamp, signatureParams.nonce, signatureParams.signature)) {
      return "";
    }
    if (!this.messageHandler) return "success";

    const parsed = this.parseWeChatXML(xmlBody);
    if (!parsed) return "success";

    const msgType = parsed.MsgType as string;
    const msg: ChannelMessage = {
      messageId: (parsed.MsgId as string) ?? `msg_${Date.now()}`,
      channel: "wechat" as ChannelType,
      from: (parsed.FromUserName as string) ?? "unknown",
      to: (parsed.ToUserName as string) ?? "direct",
      text: "",
      timestamp: (Number.isFinite(Number(parsed.CreateTime)) ? new Date(Number(parsed.CreateTime) * 1000) : new Date()).toISOString(),
      isDirect: true,
      isGroup: false,
      raw: parsed as Record<string, unknown>,
    };

    switch (msgType) {
      case "text":
        msg.text = (parsed.Content as string) ?? "";
        break;
      case "image":
        msg.text = "[图片]";
        msg.attachments = [{
          type: "image",
          url: (parsed.PicUrl as string) ?? (parsed.MediaId as string),
        }];
        break;
      case "voice":
        msg.text = "[语音]";
        if (parsed.Recognition) {
          msg.text = parsed.Recognition as string;
        }
        break;
      case "event":
        msg.text = this.parseEvent(parsed);
        break;
      default:
        msg.text = `[${msgType}]`;
    }

    await this.messageHandler(msg);
    return "success";
  }

  /**
   * Handle incoming WeCom bot webhook message (JSON format).
   */
  async handleWeComWebhook(
    body: Record<string, unknown>,
    signatureParams: { timestamp: string; nonce: string; signature: string },
  ): Promise<void> {
    // 签名验证 (fail-closed)：未配置 token 或签名不通过均拒绝请求
    if (!this.verifySignature(signatureParams.timestamp, signatureParams.nonce, signatureParams.signature)) {
      return;
    }
    if (!this.messageHandler) return;
    await this.messageHandler(parseWeComCallback(body));
  }

  // ── Internal: Token Management ──────────────────────────

  /**
   * 统一的 token 报错脱敏：避免在错误链 / 日志中泄露 secret。
   * 微信 token 接口要求凭证以 URL query 传递（官方 API 约束，无法改 POST body），
   * 因此 fetch 失败时的报错可能包含完整 URL（含 secret）。若报错中包含 secret，
   * 将其替换为 *** 后抛出；否则原样透传错误。
   */
  private sanitizeTokenError(err: unknown, secret: string | undefined, label: string): never {
    if (secret) {
      const raw = err instanceof Error ? err.message : String(err);
      if (raw.includes(secret)) {
        throw new Error(`${label} failed: ${raw.split(secret).join("***")}`);
      }
    }
    throw err;
  }

  private async refreshOfficialToken(): Promise<void> {
    // 微信 cgi-bin/token 要求 grant_type/appid/secret 以 URL query 传递（官方 API 约束，
    // 不可改 POST body），故对报错中的 secret 做脱敏（见下方 catch）。
    try {
      const res = await fetch(
        `${this.baseURL}/cgi-bin/token?grant_type=client_credential&appid=${this.config.appId}&secret=${this.config.appSecret}`,
        { signal: AbortSignal.timeout(10_000) }
      );
      const data = await res.json() as { access_token: string; expires_in: number };
      if (!data.access_token) throw new Error("WeChat token fetch failed");

      this.accessToken = data.access_token;
      // Expire 5 min early
      this.tokenExpiry = Date.now() + (data.expires_in - 300) * 1000;
    } catch (err) {
      this.sanitizeTokenError(err, this.config.appSecret, "WeChat token refresh");
    }
  }

  private async refreshWeComToken(): Promise<void> {
    // 微信企业号 gettoken 同样要求 corpid/corpsecret 以 URL query 传递（官方 API 约束），
    // 故对报错中的 secret 做脱敏（见下方 catch）。
    try {
      const res = await fetch(
        `${this.baseURL}/cgi-bin/gettoken?corpid=${this.config.corpId}&corpsecret=${this.config.corpSecret}`,
        { signal: AbortSignal.timeout(10_000) }
      );
      const data = await res.json() as { access_token: string; expires_in: number };
      if (!data.access_token) throw new Error("WeCom token fetch failed");

      this.accessToken = data.access_token;
      this.tokenExpiry = Date.now() + (data.expires_in - 300) * 1000;
    } catch (err) {
      this.sanitizeTokenError(err, this.config.corpSecret, "WeCom token refresh");
    }
  }

  private async ensureToken(): Promise<void> {
    if (!this.accessToken || Date.now() >= this.tokenExpiry) {
      // 并发保护：共享同一个刷新 Promise，避免并发调用重复刷新 / 触发限流
      if (this.tokenRefreshPromise) {
        await this.tokenRefreshPromise;
        return;
      }
      this.tokenRefreshPromise =
        this.config.mode === "official"
          ? this.refreshOfficialToken()
          : this.refreshWeComToken();
      try {
        await this.tokenRefreshPromise;
      } finally {
        this.tokenRefreshPromise = null;
      }
    }
  }

  // ── Internal: Message Sending ───────────────────────────

  private async sendWeComBot(target: string, text: string): Promise<ChannelSendResult> {
    const key = this.config.botKey;
    if (!key) {
      return { success: false, error: "botKey not configured", channel: "wechat" as ChannelType };
    }

    const res = await fetch(`https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${key}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        msgtype: "text",
        text: { content: text },
      }),
      signal: AbortSignal.timeout(15_000),
    });

    const data = await res.json() as { errcode: number; errmsg: string };
    return {
      success: data.errcode === 0,
      messageId: `wc_${Date.now()}`,
      error: data.errcode !== 0 ? data.errmsg : undefined,
      channel: "wechat" as ChannelType,
    };
  }

  private async sendWeComAPI(target: string, text: string): Promise<ChannelSendResult> {
    await this.ensureToken();

    // WeCom uses /cgi-bin/message/send for app messages
    const res = await fetch(`${this.baseURL}/cgi-bin/message/send?access_token=${this.accessToken}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        touser: target,
        msgtype: "text",
        agentid: this.config.agentId ?? 0,
        text: { content: text },
      }),
      signal: AbortSignal.timeout(15_000),
    });

    const data = await res.json() as { errcode: number; errmsg: string };
    return {
      success: data.errcode === 0,
      messageId: `wc_${Date.now()}`,
      error: data.errcode !== 0 ? data.errmsg : undefined,
      channel: "wechat" as ChannelType,
    };
  }

  private async sendOfficialCS(target: string, text: string): Promise<ChannelSendResult> {
    await this.ensureToken();

    const res = await fetch(
      `${this.baseURL}/cgi-bin/message/custom/send?access_token=${this.accessToken}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          touser: target,
          msgtype: "text",
          text: { content: text },
        }),
        signal: AbortSignal.timeout(15_000),
      }
    );

    const data = await res.json() as { errcode: number; errmsg: string };
    return {
      success: data.errcode === 0,
      messageId: `wx_${Date.now()}`,
      error: data.errcode !== 0 ? data.errmsg : undefined,
      channel: "wechat" as ChannelType,
    };
  }

  // ── Internal: XML/Event Parsing ─────────────────────────

  private parseWeChatXML(xml: string): Record<string, unknown> | null {
    try {
      const result: Record<string, unknown> = {};
      // ★ 审计 2026-12-24（P1）：缺 s 标志时 `.` 不匹配换行，用户发多行文本的
      //   CDATA 正文匹配失败，退到下方 simpleRegex 的 `[^<]+` 把正文吞到第一个 `<`，
      //   导致 msg.text 截断为第一行、甚至 MsgId 丢失（去重退化为时间戳）。
      const tagRegex = /<(\w+)><!\[CDATA\[([\s\S]*?)\]\]><\/\1>/g;
      let match: RegExpExecArray | null;

      while ((match = tagRegex.exec(xml)) !== null) {
        result[match[1]] = match[2];
      }

      // Also match non-CDATA fields
      const simpleRegex = /<(\w+)>([^<]+)<\/\1>/g;
      while ((match = simpleRegex.exec(xml)) !== null) {
        if (!(match[1] in result)) {
          result[match[1]] = match[2];
        }
      }

      return Object.keys(result).length > 0 ? result : null;
    } catch {
      return null;
    }
  }

  private parseEvent(parsed: Record<string, unknown>): string {
    const event = (parsed.Event as string) ?? "unknown";
    switch (event) {
      case "subscribe": return "关注了公众号";
      case "unsubscribe": return "取消关注";
      case "SCAN": return "扫码进入";
      case "CLICK": return `点击菜单: ${parsed.EventKey ?? ""}`;
      case "VIEW": return `点击链接: ${parsed.EventKey ?? ""}`;
      default: return `事件: ${event}`;
    }
  }
}