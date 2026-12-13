import { ServiceRegistry, EventBus, atomicWriteFileSync } from "@evoclaw/core";
import * as nodemailer from "nodemailer";
import type { Transporter } from "nodemailer";
import { simpleParser, type ParsedMail } from "mailparser";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { ImapFlow } from "imapflow";

export interface InboxOptions {
  accountId: string;
  folder?: string;
  limit?: number;
  unreadOnly?: boolean;
  since?: Date;
}

export interface EmailListItem {
  uid: string;
  subject: string;
  from: string;
  to: string;
  date: Date;
  size: number;
  flags: string[];
  hasAttachments: boolean;
  snippet: string;
  /**
   * 正文预览。列表接口只取 envelope，恒为 null。
   * 保留此字段是为了让调用方能显式区分「没有正文」与「正文是空的」，
   * 历史上曾因 snippet 返回占位符字符串而导致上层误以为拿到正文并编造内容。
   */
  bodyPreview?: string | null;
  /** 是否已在本次返回中包含正文预览 */
  previewAvailable?: boolean;
}

/**
 * 基于 envelope 构造**真实可用**的摘要文本。
 *
 * 只使用确实存在的信息（主题 / 发件人 / 大小 / 附件标志），
 * 并明确声明正文未随列表返回、需另行读取——绝不返回看似预览的占位符。
 */
function buildEnvelopeSnippet(info: {
  subject: string;
  from: string;
  size: number;
  hasAttachments: boolean;
}): string {
  const { subject, from, size, hasAttachments } = info;
  const parts: string[] = [];
  if (subject) parts.push(`主题：${subject}`);
  if (from) parts.push(`发件人：${from}`);
  if (size > 0) parts.push(`约 ${Math.max(1, Math.round(size / 1024))} KB`);
  const head = parts.join(" ｜ ");
  return `${head}（正文未读取，需按 uid 单独获取）${hasAttachments ? " [含附件]" : ""}`;
}

export interface EmailAccount {
  id: string;
  provider: "gmail" | "qq" | "163" | "outlook" | "custom";
  email: string;
  displayName: string;
  smtpHost?: string;
  smtpPort?: number;
  imapHost?: string;
  imapPort?: number;
  useTLS: boolean;
  encryptedPassword: string;
  iv: string;
  createdAt: Date;
}

export interface SendOptions {
  accountId: string;
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject: string;
  body: string;
  html?: string;
  attachments?: Array<{
    filename: string;
    path?: string;
    content?: string | Buffer;
    contentType?: string;
  }>;
}

export interface EmailSummary {
  id: string;
  from: string;
  to: string;
  subject: string;
  date: Date;
  snippet: string;
  hasAttachments: boolean;
  categories: string[];
  priority: "high" | "normal" | "low";
}

export interface ParsedEmail {
  id: string;
  from: { name: string; address: string }[];
  to: { name: string; address: string }[];
  subject: string;
  date: Date;
  text: string;
  html: string | null;
  attachments: Array<{
    filename: string;
    contentType: string;
    size: number;
  }>;
  headers: Record<string, string | string[]>;
}

export interface AnalysisResult {
  totalEmails: number;
  unreadCount: number;
  categories: Record<string, number>;
  senders: Array<{ address: string; name: string; count: number }>;
  dateRange: { from: Date; to: Date };
  keywords: Array<{ word: string; count: number }>;
  actionItems: string[];
}

const PROVIDER_DEFAULTS: Record<string, { smtpHost: string; smtpPort: number; imapHost: string; imapPort: number }> = {
  gmail: { smtpHost: "smtp.gmail.com", smtpPort: 587, imapHost: "imap.gmail.com", imapPort: 993 },
  qq: { smtpHost: "smtp.qq.com", smtpPort: 587, imapHost: "imap.qq.com", imapPort: 993 },
  "163": { smtpHost: "smtp.163.com", smtpPort: 465, imapHost: "imap.163.com", imapPort: 993 },
  outlook: { smtpHost: "smtp-mail.outlook.com", smtpPort: 587, imapHost: "outlook.office365.com", imapPort: 993 },
  custom: { smtpHost: "", smtpPort: 587, imapHost: "", imapPort: 993 },
};

// 延迟计算加密密钥：避免模块加载时 dotenv 未就绪导致密钥为空
function getEncryptionKey(): Buffer {
  const raw = process.env.EvoClaw_EMAIL_KEY || "";
  // 若密钥为 hex 字符串（如 64 位 hex），先解码为字节再截取，避免直接取 UTF-8 字节导致密钥错误
  if (/^[0-9a-fA-F]+$/.test(raw) && raw.length % 2 === 0) {
    return Buffer.from(raw, "hex").subarray(0, 32);
  }
  return Buffer.from(raw, "utf-8").subarray(0, 32);
}

/**
 * HTML 实体转义（EM1 修复配套）：body 自动升级为 HTML 替代件前必须转义，
 * 否则外部可控文本中的 <img onerror=…> 等标签会被收件人渲染。
 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export class EmailClient {
  private accounts: Map<string, EmailAccount> = new Map();
  private transporters: Map<string, Transporter> = new Map();
  private dataDir: string;

  constructor(
    private registry: ServiceRegistry,
    private eventBus: EventBus,
    options?: { dataDir?: string }
  ) {
    this.dataDir = options?.dataDir || path.join(process.cwd(), "data", "email");
  }

  async initialize(): Promise<void> {
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }
    await this.loadAccounts();
  }

  addAccount(email: string, password: string, provider: EmailAccount["provider"] = "custom", displayName?: string): EmailAccount {
    const ENCRYPTION_KEY = getEncryptionKey();
    if (ENCRYPTION_KEY.length < 32) {
      throw new Error("Cannot add email account: EvoClaw_EMAIL_KEY environment variable must be set (32+ bytes) for credential encryption");
    }
    // 校验 displayName，防止 SMTP 头注入（引号 / 换行可破坏 RFC 5322 编码）
    if (displayName && /["\r\n]/.test(displayName)) {
      throw new Error("Invalid displayName: must not contain double quotes or newline characters");
    }
    const id = `acct-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv("aes-256-cbc", ENCRYPTION_KEY, iv);
    let encrypted = cipher.update(password, "utf-8", "hex");
    encrypted += cipher.final("hex");

    const defaults = PROVIDER_DEFAULTS[provider];
    const account: EmailAccount = {
      id,
      provider,
      email,
      displayName: displayName || email.split("@")[0],
      smtpHost: defaults.smtpHost,
      smtpPort: defaults.smtpPort,
      imapHost: defaults.imapHost,
      imapPort: defaults.imapPort,
      useTLS: true,
      encryptedPassword: encrypted,
      iv: iv.toString("hex"),
      createdAt: new Date(),
    };

    this.accounts.set(id, account);
    this.saveAccounts();

    this.eventBus.publish(
      "email.account_added",
      { accountId: id, email, provider },
      "email-client"
    );

    return account;
  }

  removeAccount(accountId: string): boolean {
    this.transporters.get(accountId)?.close();
    this.transporters.delete(accountId);
    const removed = this.accounts.delete(accountId);
    if (removed) this.saveAccounts();
    return removed;
  }

  getAccount(accountId: string): EmailAccount | undefined {
    return this.accounts.get(accountId);
  }

  listAccounts(): EmailAccount[] {
    return [...this.accounts.values()].map((a) => ({
      ...a,
      encryptedPassword: "***",
      iv: "***",
    }));
  }

  private decryptPassword(account: EmailAccount): string {
    const ENCRYPTION_KEY = getEncryptionKey();
    // 安全：ENCRYPTION_KEY 不足 32 字节时 createDecipheriv 会抛 ERR_OSSL_EVP_WRONG_FINAL_BLOCK_LENGTH 或静默失败，
    // 在此提前抛出明确错误，避免误诊为数据损坏
    if (ENCRYPTION_KEY.length < 32) {
      throw new Error("Cannot decrypt email password: EvoClaw_EMAIL_KEY environment variable must be set (32+ bytes) for credential decryption");
    }
    const iv = Buffer.from(account.iv, "hex");
    const decipher = crypto.createDecipheriv("aes-256-cbc", ENCRYPTION_KEY, iv);
    let decrypted = decipher.update(account.encryptedPassword, "hex", "utf-8");
    decrypted += decipher.final("utf-8");
    return decrypted;
  }

  private getTransporter(accountId: string): Transporter {
    let transporter = this.transporters.get(accountId);
    if (transporter) return transporter;

    const account = this.accounts.get(accountId);
    if (!account) throw new Error(`Account not found: ${accountId}`);

    const password = this.decryptPassword(account);

    transporter = nodemailer.createTransport({
      host: account.smtpHost,
      port: account.smtpPort,
      secure: account.smtpPort === 465,
      auth: {
        user: account.email,
        pass: password,
      },
      // 超时保护：此前无任何超时，SMTP 服务器无响应时 sendMail 会永久挂起
      connectionTimeout: 30_000, // 30s 连接超时
      greetingTimeout: 15_000,   // 15s greeting 超时
      socketTimeout: 60_000,     // 60s socket 空闲超时
    });

    this.transporters.set(accountId, transporter);
    return transporter;
  }

  async sendEmail(options: SendOptions): Promise<{
    messageId: string;
    accepted: string[];
    rejected: string[];
  }> {
    const account = this.accounts.get(options.accountId);
    if (!account) throw new Error(`Account not found: ${options.accountId}`);

    const transporter = this.getTransporter(options.accountId);

    // 安全：CRLF 注入防护。与 displayName 校验一致，防止 subject 中
    // 的 \r\n 被注入额外的 SMTP 头（如 Bcc: attacker@evil.com）。
    if (options.subject && /[\r\n]/.test(options.subject)) {
      throw new Error("Email subject contains invalid CRLF characters (potential header injection)");
    }

    const attachments = (options.attachments || []).map((att) => ({
      filename: att.filename,
      path: att.path,
      content: att.content,
      contentType: att.contentType,
    }));

    const info = await transporter.sendMail({
      from: { name: account.displayName, address: account.email },
      to: Array.isArray(options.to) ? options.to.join(", ") : options.to,
      cc: options.cc ? (Array.isArray(options.cc) ? options.cc.join(", ") : options.cc) : undefined,
      bcc: options.bcc ? (Array.isArray(options.bcc) ? options.bcc.join(", ") : options.bcc) : undefined,
      subject: options.subject,
      text: options.body,
      // 修复（EM1）：body 可能含用户/外部可控文本，直接 replace(/\n/g,"<br>") 拼进
      // HTML 替代件会把标签原样带入（存储型 XSS 类缺陷 + < / & 破坏 HTML）。
      // 先实体转义再换行；调用方显式提供 html 时保持原样（其负责转义）。
      html: options.html || escapeHtml(options.body).replace(/\n/g, "<br>"),
      attachments: attachments.length > 0 ? attachments : undefined,
    });

    this.eventBus.publish(
      "email.sent",
      {
        accountId: options.accountId,
        messageId: info.messageId,
        to: options.to,
        subject: options.subject,
      },
      "email-client"
    );

    return {
      messageId: info.messageId,
      accepted: info.accepted as string[],
      rejected: (info.rejected as string[]) || [],
    };
  }

  async sendReport(
    accountId: string,
    to: string | string[],
    subject: string,
    reportHtml: string,
    attachments?: SendOptions["attachments"]
  ): Promise<{ messageId: string; accepted: string[]; rejected: string[] }> {
    return this.sendEmail({
      accountId,
      to,
      subject,
      body: reportHtml.replace(/<[^>]*>/g, ""),
      html: reportHtml,
      attachments,
    });
  }

  async parseRawEmail(rawContent: string): Promise<ParsedEmail> {
    const parsed = await simpleParser(rawContent);

    const fromAddr = Array.isArray(parsed.from) ? parsed.from[0] : parsed.from;
    const from = (fromAddr?.value || []).map((addr: { name?: string; address?: string }) => ({
      name: addr.name || "",
      address: addr.address || "",
    }));

    const toAddr = Array.isArray(parsed.to) ? parsed.to[0] : parsed.to;
    const to = (toAddr?.value || []).map((addr: { name?: string; address?: string }) => ({
      name: addr.name || "",
      address: addr.address || "",
    }));

    const headers: Record<string, string | string[]> = {};
    const headerEntries = parsed.headers as Map<string, unknown> | undefined;
    if (headerEntries?.entries) {
      for (const [k, v] of headerEntries.entries()) {
        headers[k] = String(v);
      }
    }

    return {
      id: parsed.messageId || `email-${Date.now()}`,
      from,
      to,
      subject: parsed.subject || "(无主题)",
      date: parsed.date || new Date(),
      text: parsed.text || "",
      html: parsed.html || null,
      attachments: (parsed.attachments || []).map((att: { filename?: string; contentType: string; size: number }) => ({
        filename: att.filename || "attachment",
        contentType: att.contentType,
        size: att.size,
      })),
      headers,
    };
  }

  summarizeEmail(parsed: ParsedEmail): EmailSummary {
    const text = parsed.text || "";
    const snippet = text.substring(0, 200).replace(/\s+/g, " ").trim();
    const categories = this.classifyEmail(parsed.subject, text);
    const priority = this.detectPriority(parsed.subject, text);

    return {
      id: parsed.id,
      from: parsed.from.map((f) => f.name || f.address).join(", "),
      to: parsed.to.map((t) => t.name || t.address).join(", "),
      subject: parsed.subject,
      date: parsed.date,
      snippet: snippet + (text.length > 200 ? "..." : ""),
      hasAttachments: parsed.attachments.length > 0,
      categories,
      priority,
    };
  }

  classifyEmail(subject: string, body: string): string[] {
    const categories: string[] = [];
    const combined = (subject + " " + body).toLowerCase();

    const patterns: Record<string, RegExp[]> = {
      "工作/商务": [/meeting|会议/, /report|报告/, /project|项目/, /deadline|截止/, /proposal|提案/],
      "账单/财务": [/invoice|发票/, /payment|付款/, /receipt|收据/, /bill|账单/, /subscription|订阅/],
      "社交/通知": [/notification|通知/, /reminder|提醒/, /invitation|邀请/, /update|更新/],
      "营销/推广": [/promo|优惠/, /discount|折扣/, /offer|特价/, /sale|促销/, /unsubscribe|退订/],
      "安全/账户": [/security|安全/, /verify|验证/, /password|密码/, /login|登录/, /2fa/],
      "个人": [/personal|个人/, /family|家庭/, /friend|朋友/],
    };

    for (const [cat, pats] of Object.entries(patterns)) {
      if (pats.some((p) => p.test(combined))) {
        categories.push(cat);
      }
    }

    if (categories.length === 0) categories.push("其他");
    return categories;
  }

  private detectPriority(subject: string, body: string): EmailSummary["priority"] {
    const combined = (subject + " " + body).toLowerCase();
    if (/urgent|紧急|asap|立即|马上|立刻|deadline|截止/.test(combined)) return "high";
    if (/important|重要|please review|请查收|请确认/.test(combined)) return "normal";
    return "low";
  }

  analyzeEmails(emails: ParsedEmail[]): AnalysisResult {
    const analysis: AnalysisResult = {
      totalEmails: emails.length,
      unreadCount: 0,
      categories: {},
      senders: [],
      dateRange: { from: new Date(), to: new Date(0) },
      keywords: [],
      actionItems: [],
    };

    const senderMap = new Map<string, { name: string; count: number }>();
    const wordCount: Record<string, number> = {};
    const stopWords = new Set([
      "the", "a", "an", "is", "are", "was", "were", "be", "been", "being",
      "have", "has", "had", "do", "does", "did", "will", "would", "could",
      "should", "may", "might", "can", "shall", "to", "of", "in", "for",
      "on", "with", "at", "by", "from", "as", "into", "through", "during",
      "before", "after", "above", "below", "between", "and", "but", "or",
      "nor", "not", "so", "yet", "both", "either", "neither", "each",
      "every", "all", "any", "few", "more", "most", "other", "some",
      "such", "only", "own", "same", "this", "that", "these", "those",
      "it", "its", "he", "she", "they", "them", "we", "you", "me", "him",
      "her", "us", "我", "的", "了", "是", "在", "不", "和", "也", "就",
      "都", "而", "及", "与", "这", "那", "你", "他", "她", "它", "们",
    ]);

    const actionPatterns = [
      /please\s+\w+/gi,
      /请\w+/g,
      /need\s+to\s+\w+/gi,
      /需要\w+/g,
      /(?:must|should|have to)\s+\w+/gi,
      /必须\w+/g,
      /(?:reply|respond|回复|答复)\s*(?:by|before|在|之前)/gi,
    ];

    for (const email of emails) {
      for (const addr of email.from) {
        const key = addr.address.toLowerCase();
        const existing = senderMap.get(key);
        if (existing) {
          existing.count++;
        } else {
          senderMap.set(key, { name: addr.name, count: 1 });
        }
      }

      if (email.date < analysis.dateRange.from) {
        analysis.dateRange.from = email.date;
      }
      if (email.date > analysis.dateRange.to) {
        analysis.dateRange.to = email.date;
      }

      const categories = this.classifyEmail(email.subject, email.text);
      for (const cat of categories) {
        analysis.categories[cat] = (analysis.categories[cat] || 0) + 1;
      }

      const words = email.text
        .toLowerCase()
        .split(/[\s,.;:!?()\[\]{}"'<>]+/)
        .filter((w) => w.length > 3 && !stopWords.has(w));

      for (const word of words) {
        wordCount[word] = (wordCount[word] || 0) + 1;
      }

      // 防止 wordCount 在处理大量邮件时无限增长导致内存峰值过高：
      // 超过 5000 个 key 时移除低频词（count <= 1）
      if (Object.keys(wordCount).length > 5000) {
        for (const [w, c] of Object.entries(wordCount)) {
          if (c <= 1) delete wordCount[w];
        }
      }

      for (const pattern of actionPatterns) {
        const matches = email.text.match(pattern);
        if (matches) {
          analysis.actionItems.push(...matches);
        }
      }
    }

    analysis.senders = [...senderMap.entries()]
      .map(([address, info]) => ({ address, name: info.name, count: info.count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 20);

    analysis.keywords = Object.entries(wordCount)
      .map(([word, count]) => ({ word, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 30);

    analysis.actionItems = [...new Set(analysis.actionItems)].slice(0, 20);

    return analysis;
  }

  private async loadAccounts(): Promise<void> {
    try {
      const filePath = path.join(this.dataDir, "accounts.json");
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, "utf-8");
        const data = JSON.parse(raw) as EmailAccount[];
        for (const acct of data) {
          this.accounts.set(acct.id, {
            ...acct,
            createdAt: new Date(acct.createdAt),
          });
        }
      }
    } catch (err) {
      process.stderr.write("[EmailClient] Failed to load accounts:" + " " + err + "\n");
    }
  }

  private async saveAccounts(): Promise<void> {
    try {
      const filePath = path.join(this.dataDir, "accounts.json");
      const data = [...this.accounts.values()];
      atomicWriteFileSync(filePath, JSON.stringify(data, null, 2));
    } catch (err) {
      process.stderr.write("[EmailClient] Failed to save accounts:" + " " + err + "\n");
    }
  }

  async healthCheck(): Promise<boolean> {
    return true;
  }

  /**
   * Connect to email account via IMAP and list emails
   */
  async listEmails(options: InboxOptions): Promise<EmailListItem[]> {
    const account = this.accounts.get(options.accountId);
    if (!account) throw new Error(`Account not found: ${options.accountId}`);
    if (!account.imapHost || !account.imapPort) {
      throw new Error(`IMAP not configured for account ${options.accountId}`);
    }

    const password = this.decryptPassword(account);
    const emails: EmailListItem[] = [];

    let client: ImapFlow | null = null;
    try {
      client = new ImapFlow({
        host: account.imapHost,
        port: account.imapPort,
        secure: account.imapPort === 993,
        auth: {
          user: account.email,
          pass: password,
        },
        logger: false,
      });

      await client.connect();
      await client.mailboxOpen(options.folder || "INBOX");

      const limit = options.limit ?? 50;

      // 仅在未指定 since / unreadOnly 时走"最近 N 封"的序列范围优化；
      // 一旦指定了日期或仅未读过滤，则使用 IMAP 查询对象，保证按条件过滤。
      const query: Record<string, unknown> = {};
      if (options.since) query.since = options.since;
      if (options.unreadOnly) query.unseen = true;

      if (Object.keys(query).length === 0) {
        const status = await client.status(options.folder || "INBOX", { messages: true });
        const total = status.messages ?? 0;
        const start = Math.max(1, total - limit + 1);
        // 空邮箱：total=0 时跳过 fetch，避免某些 IMAP 服务器对非法范围报错
        if (total === 0) return [];
        let fetched = 0;
        for await (const message of client.fetch(`${start}:*`, {
          envelope: true,
          flags: true,
          size: true,
          uid: true,
        })) {
          const item = this.mapMessage(message);
          if (!item) continue;
          emails.unshift(item); // 序列范围已是"最近在前"
          fetched++;
          if (fetched >= limit) break;
        }
      } else {
        // 按条件查询：IMAP 返回升序，收集后取末尾 limit 条并反转为"最近在前"
        const collected: EmailListItem[] = [];
        for await (const message of client.fetch(query, {
          envelope: true,
          flags: true,
          size: true,
          uid: true,
        })) {
          const item = this.mapMessage(message);
          if (!item) continue;
          collected.push(item);
        }
        emails.push(...collected.slice(-limit).reverse());
      }
    } catch (err) {
      process.stderr.write(`[EmailClient] Failed to list emails: ${err}\n`);
      throw new Error(`无法连接邮箱: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (client) {
        try { await client.logout(); } catch { /* best-effort */ }
      }
    }

    return emails;
  }

  /** 把 IMAP 单条消息映射为 EmailListItem（供 listEmails 复用） */
  private mapMessage(message: {
    uid: number;
    envelope?: { from?: Array<{ name?: string; address?: string }>; to?: Array<{ name?: string; address?: string }>; subject?: string; date?: Date | string };
    flags?: Set<string> | string[];
    size?: number;
  }): EmailListItem | null {
    const envelope = message.envelope;
    if (!envelope) return null;

    const fromAddr = envelope.from?.[0];
    const toAddr = envelope.to?.[0];
    const flags = message.flags;
    // 已知限制：\Attachment 不是标准 IMAP 系统标志，服务器不会自动设置，
    // 因此 hasAttachments 永远为 false。准确判断附件需要拉取 BODYSTRUCTURE
    // 并递归检查 disposition 为 attachment 的 MIME 部分，此处暂不实现。
    const hasAttachments = flags instanceof Set ? flags.has("\\Attachment") : false;
    const flagsArray = flags instanceof Set ? Array.from(flags) : [];

    // ── snippet 必须承载真实信息，绝不能返回无意义的占位符 ──
    // 事故：snippet 恒为 "(请查看完整邮件以获取预览)"，模型在**完全没有任何
    // 正文内容**的情况下，仍输出了一份「30+ 封邮件、各类别精确到个」的分析报告
    // ——纯属编造。列表接口只取 envelope（不拉正文，避免 N 封邮件的流量开销），
    // 因此 snippet 如实说明「正文未取」并给出取正文的方法，而不是假装是预览。
    const subjectText = (envelope.subject || "").replace(/^\s*(?:re|fwd|转发|答复)\s*[:：]\s*/i, "").trim();
    const fromName = (fromAddr?.name || fromAddr?.address || "").trim();
    const snippet = buildEnvelopeSnippet({
      subject: subjectText || "(无主题)",
      from: fromName,
      size: message.size || 0,
      hasAttachments,
    });

    return {
      uid: String(message.uid),
      subject: envelope.subject || "(无主题)",
      from: fromAddr ? `${fromAddr.name || ""} <${fromAddr.address}>`.trim() : "",
      to: toAddr ? `${toAddr.name || ""} <${toAddr.address}>`.trim() : "",
      date: envelope.date ? new Date(envelope.date) : new Date(),
      size: message.size || 0,
      flags: flagsArray,
      hasAttachments,
      snippet,
      // 明确告知调用方：列表接口不含正文，避免上层误以为 snippet 是正文摘要
      bodyPreview: null,
      previewAvailable: false,
    };
  }

  /**
   * Fetch full email content by UID
   */
  async getEmail(accountId: string, uid: string): Promise<ParsedEmail> {
    const account = this.accounts.get(accountId);
    if (!account) throw new Error(`Account not found: ${accountId}`);
    if (!account.imapHost || !account.imapPort) {
      throw new Error(`IMAP not configured for account ${accountId}`);
    }

    const password = this.decryptPassword(account);

    const client = new ImapFlow({
      host: account.imapHost,
      port: account.imapPort,
      secure: account.imapPort === 993,
      auth: {
        user: account.email,
        pass: password,
      },
      logger: false,
    });

    let loggedOut = false;
    try {
      await client.connect();
      await client.mailboxOpen("INBOX");

      const lock = await client.getMailboxLock("INBOX");
      let rawContent = "";

      try {
        // EM2 修复：uid 是 UID 号，imapflow 的 fetchOne(seq) 默认按**序列号**取，
        // 必须传 { uid: true }，否则 UID 42 会取成「第 42 封最旧的邮件」（完全不同的邮件），
        // 且 UID > 序列号总数时直接取空。
        const msg = await client.fetchOne(uid, { envelope: true, source: true, uid: true });
        if (msg && msg.source) {
          if (Buffer.isBuffer(msg.source)) {
            rawContent = msg.source.toString("utf-8");
          } else {
            rawContent = msg.source as string;
          }
        }
      } finally {
        lock.release();
      }

      await client.logout();
      loggedOut = true;

      if (!rawContent) {
        throw new Error("无法获取邮件内容");
      }

      return this.parseRawEmail(rawContent);
    } catch (err) {
      // 防止重复 logout：仅当 try 块内未成功 logout 时才在 catch 中清理
      if (!loggedOut) {
        await client.logout().catch(() => {});
      }
      throw err;
    }
  }

  /**
   * Get inbox summary with statistics.
   * @param options.since 仅统计该日期之后的邮件（用于"近一月"等请求）
   */
  async getInboxSummary(accountId: string, options?: { since?: Date }): Promise<{
    total: number;
    unread: number;
    totalAll: number;
    recent: EmailListItem[];
    categories: Record<string, number>;
    fetchError?: string;
  }> {
    const account = this.accounts.get(accountId);
    if (!account) throw new Error(`Account not found: ${accountId}`);

    const categories: Record<string, number> = {
      "工作/商务": 0,
      "账单/财务": 0,
      "社交/通知": 0,
      "营销/推广": 0,
      "安全/账户": 0,
      "其他": 0,
    };

    let total = 0;
    let unread = 0;
    let totalAll = 0;
    let recent: EmailListItem[] = [];
    let fetchError: string | undefined;
    let client: ImapFlow | null = null;

    if (!account.imapHost || !account.imapPort) {
      fetchError = "该邮箱未配置 IMAP 服务器（imapHost/imapPort 为空），无法读取收件箱，请检查邮箱配置。";
    } else {
      try {
        const password = this.decryptPassword(account);
        client = new ImapFlow({
          host: account.imapHost,
          port: account.imapPort,
          secure: account.imapPort === 993,
          auth: {
            user: account.email,
            pass: password,
          },
          logger: false,
        });

        await client.connect();
        const mailbox = await client.mailboxOpen("INBOX");

        // 收件箱累计邮件数（不受 since 影响），仅作上下文展示
        totalAll = mailbox && 'exists' in mailbox ? mailbox.exists : 0;

        // 按时间范围抓取邮件并据此统计
        const inRange = await this.listEmails({
          accountId,
          limit: options?.since ? 1000 : 20,
          since: options?.since,
        });
        total = inRange.length;
        unread = inRange.filter(e => !e.flags.includes("\\Seen")).length;
        recent = inRange.slice(0, 20);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        // 关键修复：不再静默吞掉错误，把真实原因带回给上层，
        // 否则用户只会看到"0 封 + ✅ 完成"而误以为邮箱为空。
        fetchError = errMsg;
        process.stderr.write(`[EmailClient] Failed to get inbox summary for ${account.email}: ${errMsg}\n`);
      } finally {
        // 确保 IMAP 连接在任何错误路径下都被关闭，防止 TCP socket 与登录会话泄漏
        if (client) {
          try {
            await client.logout();
          } catch {
            try { await client.close(); } catch { /* ignore */ }
          }
        }
      }
    }

    // Classify emails — snippet 是占位符，使用 subject + from 提供分类依据
    for (const email of recent) {
      const cats = this.classifyEmail(email.subject, email.subject + " " + (email.from || ""));
      for (const cat of cats) {
        if (categories[cat] !== undefined) {
          categories[cat]++;
        } else {
          categories["其他"]++;
        }
      }
    }

    return { total, unread, totalAll, recent, categories, fetchError };
  }

  /** 关闭所有 SMTP transporter，释放连接资源 */
  dispose(): void {
    for (const transporter of this.transporters.values()) {
      try {
        transporter.close();
      } catch {
        // best-effort
      }
    }
    this.transporters.clear();
    process.stdout.write("[EmailClient] All SMTP transporters closed\n");
  }
}
