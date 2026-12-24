/**
 * ★ 审计 2026-12-24：邮件详情字段归一。
 *
 * 服务端 GET /api/email/emails/:accountId/:uid 返回 EmailClient.getEmail() 的原样
 * 结构：`{ id, from: [{name,address}], to: [{name,address}], subject, date, text, html,
 * attachments: [{filename,contentType,size}], headers }`——**没有** `uid`，也**没有**
 * `body: {text, html}`。
 *
 * 旧 EmailPage 直接把 `selectedEmail.from`（对象数组）当 React child 渲染 →
 * 「Objects are not valid as a React child」整页崩溃；正文读 `body?.text` 恒空
 * （永远显示「无正文」）。这里统一归一成页面形状，且对两种形态都容错。
 */

export interface NormalizedParsedEmail {
  uid: string;
  subject: string;
  /** 发件人展示串：`名称 <地址>`，多个用逗号连接 */
  from: string;
  /** 收件人展示串列表 */
  to: string[];
  cc?: string[];
  date: string;
  body: { text?: string; html?: string };
  attachments: Array<{ filename: string; size: number }>;
}

type Addr = { name?: string; address?: string };

function addrToString(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(addrToString).filter(Boolean).join(", ");
  if (v && typeof v === "object") {
    const a = v as Addr;
    const name = typeof a.name === "string" ? a.name.trim() : "";
    const address = typeof a.address === "string" ? a.address.trim() : "";
    // 名称为空串（服务端常见 {name:"",address}）时只显示地址，不能把整条丢掉
    if (name && address) return `${name} <${address}>`;
    return name || address;
  }
  return "";
}

function addrToList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(addrToString).filter(Boolean);
  const s = addrToString(v);
  return s ? [s] : [];
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

/**
 * 归一化服务端邮件详情。`raw` 既可为服务端原样结构，也可为已归一的页面结构
 * （重复调用幂等）。
 */
export function normalizeParsedEmail(raw: unknown): NormalizedParsedEmail | null {
  if (!raw || typeof raw !== "object") return null;
  const r = asRecord(raw);
  const legacyBody = asRecord(r.body);
  const dateRaw = r.date;
  const date = dateRaw instanceof Date
    ? dateRaw.toISOString()
    : typeof dateRaw === "string"
      ? dateRaw
      : typeof dateRaw === "number"
        ? new Date(dateRaw).toISOString()
        : "";

  const text = typeof r.text === "string"
    ? r.text
    : typeof legacyBody.text === "string" ? legacyBody.text : "";
  const htmlRaw = typeof r.html === "string" ? r.html : legacyBody.html;
  const html = typeof htmlRaw === "string" ? htmlRaw : undefined;

  const attachments = Array.isArray(r.attachments)
    ? r.attachments
      .map((a) => {
        const rec = asRecord(a);
        return {
          filename: typeof rec.filename === "string" ? rec.filename : "",
          size: typeof rec.size === "number" ? rec.size : 0,
        };
      })
      .filter((a) => a.filename || a.size > 0)
    : [];

  return {
    uid: typeof r.uid === "string" ? r.uid : typeof r.id === "string" ? r.id : "",
    subject: typeof r.subject === "string" ? r.subject : "",
    from: addrToString(r.from),
    to: addrToList(r.to),
    ...(Array.isArray(r.cc) ? { cc: addrToList(r.cc) } : {}),
    date,
    body: { ...(text ? { text } : {}), ...(html ? { html } : {}) },
    attachments,
  };
}
