// Email handling for AgentModelExecutor
// Extracted from agent-model-executor.ts for modularity

import type { ServiceRegistry } from "@evoclaw/core";
import type { ToolDefinition } from "./types";

/** Common early-return result shape used by pre-LLM handlers */
export interface EarlyReturnResult {
  reply: string;
  tokensUsed: number;
  duration: number;
  permissionRequests: Array<{ id: string; operation: string; description: string; target: string }>;
  toolsExecuted: boolean;
}

/** Dependencies needed by email handler functions */
export interface EmailHandlerDeps {
  registeredTools: Map<string, { definition: ToolDefinition; handler: (params: Record<string, unknown>) => Promise<unknown> }>;
  registry: ServiceRegistry;
}

/**
 * Detect email credentials in user input and auto-configure email account
 * Supported patterns:
 * - "xxx@163.com 密码是：xxxxx"
 * - "xxx@gmail.com password: xxxxx"
 * - "邮箱地址: xxx@xxx.com, 密码: xxxxx"
 * - "邮箱账号xxx@163.com 授权码：xxxxx"
 */
export async function detectAndConfigureEmailAccount(
  deps: EmailHandlerDeps,
  message: string,
): Promise<EarlyReturnResult | null> {
  // Don't detect in search results or context messages
  if (message.includes("[系统") || message.includes("已为你搜索")) {
    return null;
  }

  const originalMsg = message;
  const lowerMsg = message.toLowerCase().trim();

  // Fix common typos in email domain
  let fixedMsg = lowerMsg
    .replace(/@163\.oom\b/gi, "@163.com")
    .replace(/@qq\.com\.+/gi, "@qq.com")
    .replace(/@gmail\.com\.+/gi, "@gmail.com")
    .replace(/\.oom\b/gi, ".com");

  let email: string | null = null;
  let password: string | null = null;
  let matched = false;

  // Pattern 1: Chinese format with "邮箱账号" or "邮箱地址"
  // Example: "邮箱账号chydroid@163.com 授权码：DCq4QHXN46bMPCc9"
  const accountPrefixPattern = /(?:邮箱账号|邮箱地址|账号)(?:[:：]\s*)?([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i;
  const accountPrefixMatch = originalMsg.match(accountPrefixPattern);

  // Pattern 2: Direct email with auth code
  // Example: "chydroid@163.com 授权码：DCq4QHXN46bMPCc9"
  const authCodePattern = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\s*(?:授权码|密码|password)[:：]\s*([a-zA-Z0-9]{10,})/i;
  const authCodeMatch = fixedMsg.match(authCodePattern);

  // Pattern 3: Key-value format
  // Example: "邮箱: xxx@xxx.com, 授权码: xxxxx"
  const kvPattern = /(?:邮箱(?:地址)?|email)\s*[:：]\s*([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})[^a-zA-Z0-9]*?(?:授权码|密码|password)\s*[:：]\s*([a-zA-Z0-9]{6,})/i;
  const kvMatch = originalMsg.match(kvPattern);

  // Pattern 4: Simple format "email password"
  // Example: "test@163.com MyPassword123"
  const simplePattern = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\s+([a-zA-Z0-9!@#$%]{6,32})(?:\s|$)/i;
  const simpleMatch = fixedMsg.match(simplePattern);

  // Extract email and password
  if (authCodeMatch) {
    email = authCodeMatch[1];
    password = authCodeMatch[2];
    matched = true;
  } else if (kvMatch) {
    email = kvMatch[1];
    password = kvMatch[2];
    matched = true;
  } else if (simpleMatch) {
    email = simpleMatch[1];
    password = simpleMatch[2];
    matched = true;
  }

  if (!matched || !email || !password) {
    return null;
  }

  // Detect email provider from message
  const detectProvider = (msg: string): string => {
    if (msg.includes("163") || /@163\.com$/i.test(msg)) return "163";
    if (msg.includes("qq") || /@qq\.com$/i.test(msg)) return "qq";
    if (msg.includes("126") || /@126\.com$/i.test(msg)) return "126";
    if (msg.includes("gmail") || /@gmail\.com$/i.test(msg)) return "gmail";
    if (msg.includes("outlook") || /@outlook\.(com|org)$/i.test(msg)) return "outlook";
    if (msg.includes("189") || /@189\.cn$/i.test(msg)) return "189";
    if (msg.includes("yahoo") || /@yahoo\.(com|cn)$/i.test(msg)) return "yahoo";
    return "163"; // Default to 163 for Chinese email
  };

  const maskedEmail = email.replace(/^([^@]).*(@.*)$/, (m, first, domain) => `${first}***${domain}`);
  process.stdout.write(`[EmailHandler] Detected email account configuration: ${maskedEmail}, password length: ${password.length}\n`);

  const provider = detectProvider(message);
  const displayName = email.split("@")[0];

  // Check if email tool is registered
  if (!deps.registeredTools.has("email")) {
    return {
      reply: `检测到您提供了邮箱账号：${email}\n\n但系统尚未注册邮箱功能。请联系管理员配置邮箱功能。`,
      tokensUsed: 0,
      duration: 0,
      permissionRequests: [],
      toolsExecuted: false,
    };
  }

  // Use TaskClassifier to verify this is an email operation
  const taskClassifier = deps.registry?.resolveService<{
    classify(task: string): { primaryCategory: string; confidence: number };
  }>("taskClassifier");

  if (taskClassifier) {
    try {
      const result = taskClassifier.classify(message);
      // If the primary category is not email_handling, we might have false positive
      // But since we detected email credentials, we should still proceed
      process.stdout.write(`[EmailHandler] Email config intent classification: ${result.primaryCategory} (confidence: ${result.confidence})\n`);
    } catch (classifyErr) {
      process.stderr.write(`[EmailHandler] Email intent classification failed: ${classifyErr instanceof Error ? classifyErr.message : String(classifyErr)}\n`);
    }
  }

  // Try to add the email account
  try {
    const emailTool = deps.registeredTools.get("email")!;
    const result = await emailTool.handler({
      action: "add_account",
      email,
      password,
      provider,
      displayName,
    });

    const resultObj = typeof result === "object" && result !== null ? result as Record<string, unknown> : null;

    if (resultObj?.success) {
      return {
        reply: `✅ 邮箱账号配置成功！\n\n📧 已添加邮箱：${email}\n🏢 邮箱类型：${provider}\n👤 显示名称：${displayName}\n\n现在您可以使用"帮我整理邮件"来整理您的邮箱了！`,
        tokensUsed: 0,
        duration: 0,
        permissionRequests: [],
        toolsExecuted: false,
      };
    } else if (resultObj?.requiresPermission) {
      // Permission is needed, return with pending permission request
      return {
        reply: `检测到您提供了邮箱账号，正在请求授权添加...\n\n📧 邮箱：${email}\n🏢 类型：${provider}`,
        tokensUsed: 0,
        duration: 0,
        permissionRequests: [{
          id: (resultObj.requestId as string) || (resultObj.id as string) || "email-config",
          operation: "email_add_account",
          description: `添加邮箱账号: ${email}`,
          target: email,
        }],
        toolsExecuted: false,
      };
    } else {
      return {
        reply: `⚠️ 邮箱账号配置遇到问题：${resultObj?.error || "未知错误"}\n\n请检查邮箱地址和密码是否正确。`,
        tokensUsed: 0,
        duration: 0,
        permissionRequests: [],
        toolsExecuted: false,
      };
    }
  } catch (err) {
    return {
      reply: `❌ 邮箱账号配置失败：${err instanceof Error ? err.message : String(err)}`,
      tokensUsed: 0,
      duration: 0,
      permissionRequests: [],
      toolsExecuted: false,
    };
  }
}

/**
 * Handle email inbox operations: list emails, summarize, analyze
 * This is called when the task classifier detects email_handling intent
 */
export async function handleEmailOperation(
  deps: EmailHandlerDeps,
  message: string,
): Promise<EarlyReturnResult | null> {
  const lowerMsg = message.toLowerCase();

  // ★ 2026-12-08（R25 T4 实证）：「请创建一个定时任务：明天上午9点半给我发送一条…邮件」
  //   被本 handler 劫持——isEmailOp 命中「发…邮件」语义后直接跑**即时**收件箱整理，
  //   回复「定时任务功能还在完善中」，scheduler 工具从未进入 LLM 视野，任务没创建。
  //   带**调度意图**的消息（定时/周期/相对延迟/未来时刻）必须放行给 LLM + scheduler
  //   复合工具（agent_prompt/shell 等 handler 到点执行），邮箱 handler 只兜「现在做」的
  //   收件箱类操作。判据与 llm-caller 的 scheduler 工具组关键词同源（定时/cron/每N/
  //   每隔/N后/明天/后天/下周）。
  const SCHEDULE_INTENT_RE =
    /定时|计划任务|cron|每\s*(?:天|周|月|年|小时|分钟|秒|个工作日)|每隔|隔\s*\d+\s*(?:秒|分钟|小时|天)|\d+\s*(?:秒|分钟|小时|天|周)后|明天|后天|下周|\bdaily\b|\bweekly\b/i;
  if (SCHEDULE_INTENT_RE.test(message)) {
    return null;
  }

  // Check if this is an email operation
  const emailKeywords = [
    "整理邮件", "整理邮箱", "查看邮件", "读取邮件", "邮件摘要",
    "统计邮件", "生成邮件报告", "邮件报告", "收件箱", "未读邮件",
    "批量处理邮件", "清理邮箱", "整理所有邮件"
  ];

  const sendEmailKeywords = ["发邮件", "发送邮件", "发信", "写信", "发一封", "发e-mail", "发email", "寄信", "寄邮件"];
  const isSendEmailOp = sendEmailKeywords.some(kw => lowerMsg.includes(kw)) && /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.test(message);

  // ★ 2026-11-16 修复（sess_mwi1icd1_ac890223 真实事故）：
  //   用户说「检查我现在的邮箱 chydroid@163.com 内容并整理提示我重要信息」。
  //   旧实现只匹配固定短语（"整理邮件"/"查看邮件"…），这条自然表述一条都不命中，
  //   于是落到 LLM；弱模型只回了占位符「[工具结果]」，任务完全没有执行。
  //   现在改为「动作词 + 邮件对象」的组合判定，覆盖检查/查看/整理/汇总等自然说法，
  //   同时显式排除添加/配置账号类意图（那些仍走 detectAndConfigureEmailAccount）。
  const emailObjectPattern = /(?:邮箱|邮件|收件箱|inbox)/i;
  const inspectVerbPattern = /(?:检查|查看|看看|看一下|整理|汇总|总结|分析|列出|列举|读取|扫描|清理|提示|报告|统计)/;
  const isAccountConfigIntent =
    /(?:添加|新增|配置|绑定|设置|注册|修改|删除|移除|解绑).{0,12}(?:邮箱|邮件|账号|账户)/.test(message) ||
    /(?:邮箱|邮件|账号|账户).{0,12}(?:授权码|密码|配置|服务器|imap|smtp)/i.test(message);
  // 长度上限防止把「粘贴一大段邮件正文让我总结」误判成收件箱操作；
  // 真正的收件箱指令通常很短。
  const hasInboxIntent =
    !isAccountConfigIntent &&
    message.length <= 300 &&
    ((inspectVerbPattern.test(message) && emailObjectPattern.test(message)) ||
      /(?:未读|重要邮件|邮件内容|邮件列表|收件箱)/.test(message));

  const isEmailOp = emailKeywords.some(kw => lowerMsg.includes(kw)) || isSendEmailOp || hasInboxIntent;

  if (!isEmailOp) {
    return null;
  }

  // ── Send email branch ──
  if (isSendEmailOp) {
    if (!deps.registeredTools.has("email")) {
      return {
        reply: `检测到您想发送邮件，但系统尚未配置邮箱发送功能。\n\n请先提供您的邮箱账号信息，例如：\n📧 邮箱账号：yourname@163.com\n🔑 授权码：您的授权码`,
        tokensUsed: 0,
        duration: 0,
        permissionRequests: [],
        toolsExecuted: false,
      };
    }

    // Extract recipient email
    const emailMatch = message.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
    if (!emailMatch) {
      return {
        reply: `请提供收件人邮箱地址，例如：\n给 156231056@qq.com 发邮件，内容是我最近很忙`,
        tokensUsed: 0,
        duration: 0,
        permissionRequests: [],
        toolsExecuted: false,
      };
    }
    const toEmail = emailMatch[1];

    // Extract subject / body from message
    // Patterns:
    // "给 xxx 发邮件，内容是 ..."
    // "发邮件给 xxx，告诉他 ..."
    // "给 xxx 发邮件，主题是 ...，内容是 ..."
    let subject = "";
    let body = "";

    const contentPatterns = [
      /(?:内容|正文|body)[:：]\s*(.+)/i,
      /(?:告诉他|告诉她|说|写|内容)(?:[:：])?\s*(.+)/i,
      /(?:发邮件|发信|写信).*?(?:[,，])\s*(.+)/i,
    ];

    for (const pattern of contentPatterns) {
      const m = message.match(pattern);
      if (m && m[1]) {
        body = m[1].trim();
        break;
      }
    }

    // Clean up noise after extraction: strip leading "是", "想" etc.
    if (body) {
      body = body.replace(/^(是|想|说)[，,。.]?\s*/i, "").trim();
    }

    const subjectPatterns = [
      /(?:主题|标题|subject)[:：]\s*(.+?)(?:[,，]|内容|正文|body)/i,
      /(?:主题|标题|subject)[:：]\s*(.+)/i,
    ];

    for (const pattern of subjectPatterns) {
      const m = message.match(pattern);
      if (m && m[1]) {
        subject = m[1].trim();
        break;
      }
    }

    // If no explicit subject, generate one from body
    if (!subject && body) {
      subject = body.slice(0, 30) + (body.length > 30 ? "..." : "");
    }

    // If still no body, use the whole message after the email as body
    if (!body) {
      const afterEmail = message.slice(message.indexOf(toEmail) + toEmail.length);
      body = afterEmail.replace(/^(\s*[,，]\s*|\s*)/, "").replace(/^(发邮件|发信|写信|，|,)/, "").trim();
    }

    if (!body) {
      return {
        reply: `请提供邮件内容，例如：\n给 ${toEmail} 发邮件，内容是我最近很忙，一直在写EvoClaw`,
        tokensUsed: 0,
        duration: 0,
        permissionRequests: [],
        toolsExecuted: false,
      };
    }

    // Get first available account
    let accountsResult: unknown;
    try {
      const accountsTool = deps.registeredTools.get("email")!;
      accountsResult = await accountsTool.handler({ action: "list_accounts" });
    } catch (err) {
      return {
        reply: `❌ 获取邮箱账号失败：${err instanceof Error ? err.message : String(err)}`,
        tokensUsed: 0,
        duration: 0,
        permissionRequests: [],
        toolsExecuted: false,
      };
    }

    const accountsData = accountsResult as { success: boolean; accounts?: Array<{ id: string; email: string }> };
    if (!accountsData?.success || !accountsData.accounts?.length) {
      return {
        reply: `📭 您还没有配置任何邮箱账号，无法发送邮件。\n\n请先提供邮箱信息，例如：\n📧 邮箱账号：yourname@163.com\n🔑 授权码：您的授权码`,
        tokensUsed: 0,
        duration: 0,
        permissionRequests: [],
        toolsExecuted: false,
      };
    }

    const accountId = accountsData.accounts[0].id;

    // Call email tool
    try {
      const sendTool = deps.registeredTools.get("email")!;
      const sendResult = await sendTool.handler({
        action: "send",
        accountId,
        to: toEmail,
        subject: subject || "无主题",
        body,
      });
      const sendData = sendResult as { success: boolean; messageId?: string; accepted?: string[]; error?: string };
      if (sendData?.success) {
        return {
          reply: `✅ 邮件发送成功！\n\n📧 收件人：${toEmail}\n📌 主题：${subject || "无主题"}\n📝 内容：${body}\n\n邮件已通过 ${accountsData.accounts[0].email} 发送。`,
          tokensUsed: 0,
          duration: 0,
          permissionRequests: [],
          toolsExecuted: true,
        };
      } else {
        return {
          reply: `❌ 邮件发送失败：${sendData?.error || "未知错误"}\n\n请检查邮箱配置和网络连接。`,
          tokensUsed: 0,
          duration: 0,
          permissionRequests: [],
          toolsExecuted: false,
        };
      }
    } catch (err) {
      return {
        reply: `❌ 邮件发送失败：${err instanceof Error ? err.message : String(err)}`,
        tokensUsed: 0,
        duration: 0,
        permissionRequests: [],
        toolsExecuted: false,
      };
    }
  }

  // Check if email tools are available
  if (!deps.registeredTools.has("email")) {
    return {
      reply: `检测到您想进行邮件操作，但系统尚未配置邮箱功能。\n\n请先提供您的邮箱账号信息，例如：\n📧 邮箱账号：yourname@163.com\n🔑 授权码：您的授权码`,
      tokensUsed: 0,
      duration: 0,
      permissionRequests: [],
      toolsExecuted: false,
    };
  }

  // List accounts first
  let accountsResult: unknown;
  try {
    const accountsTool = deps.registeredTools.get("email")!;
    accountsResult = await accountsTool.handler({ action: "list_accounts" });
  } catch (err) {
    return {
      reply: `❌ 获取邮箱账号列表失败：${err instanceof Error ? err.message : String(err)}`,
      tokensUsed: 0,
      duration: 0,
      permissionRequests: [],
      toolsExecuted: false,
    };
  }

  const accountsData = accountsResult as { success: boolean; accounts?: Array<{ id: string; email: string }> };
  if (!accountsData?.success || !accountsData.accounts?.length) {
    return {
      reply: `📭 您还没有配置任何邮箱账号。\n\n请先提供邮箱信息，例如：\n📧 邮箱账号：yourname@163.com\n🔑 授权码：您的授权码`,
      tokensUsed: 0,
      duration: 0,
      permissionRequests: [],
      toolsExecuted: false,
    };
  }

  // 用户明确点名某个邮箱时（"我的邮箱 xxx@163.com"），只读该账号；
  // 不能静默改读其它账号——那会把别人的收件箱当成用户要的内容汇报。
  const mailboxMatch = message.match(
    /(?:我的|我现在的|当前的|这个)?\s*(?:邮箱|收件箱)\s*[:：]?\s*([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i,
  );
  const requestedEmail = mailboxMatch?.[1]?.toLowerCase();
  const targetAccount = requestedEmail
    ? accountsData.accounts.find((a) => a.email.toLowerCase() === requestedEmail)
    : undefined;
  if (requestedEmail && !targetAccount) {
    return {
      reply: `⚠️ 未找到邮箱账号 ${requestedEmail}。\n\n当前已配置的账号：\n${accountsData.accounts
        .map((a) => `• ${a.email}`)
        .join("\n")}\n\n如果你想读取其它账号，请直接使用已配置的邮箱地址；如果要添加新账号，请提供邮箱地址和授权码。`,
      tokensUsed: 0,
      duration: 0,
      permissionRequests: [],
      toolsExecuted: false,
    };
  }
  const accountId = targetAccount?.id;
  const accountLabel = targetAccount?.email || accountsData.accounts.map((a) => a.email).join("、");

  // Get inbox summary
  if (!deps.registeredTools.has("email")) {
    return {
      reply: `⚠️ 邮箱功能未完整配置，无法读取收件箱。请联系管理员。`,
      tokensUsed: 0,
      duration: 0,
      permissionRequests: [],
      toolsExecuted: false,
    };
  }

  // 解析时间范围意图（"近一月 / 本月 / 近30天" 等），用于过滤与统计
  const now = new Date();
  const sinceMatch = message.match(
    /(近\s*一?\s*个?\s*月|过去\s*一?\s*个?\s*月|最近\s*一?\s*个?\s*月|近\s*30\s*天|本月|一个月内|一个月内)/,
  );
  const since = sinceMatch
    ? new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString()
    : undefined;
  const rangeLabel = since ? "近一月" : "全部";

  let summaryResult: unknown;
  try {
    const summaryTool = deps.registeredTools.get("email")!;
    summaryResult = await summaryTool.handler({
      action: "inbox_summary",
      ...(accountId ? { accountId } : {}),
      ...(since ? { since } : {}),
    });
  } catch (err) {
    return {
      reply: `❌ 获取收件箱摘要失败：${err instanceof Error ? err.message : String(err)}`,
      tokensUsed: 0,
      duration: 0,
      permissionRequests: [],
      toolsExecuted: false,
    };
  }

  const summaryData = summaryResult as {
    success: boolean;
    summary?: { total: number; unread: number; totalAll: number; categories: Record<string, number>; fetchError?: string };
    error?: string;
    fetchError?: string;
  };
  if (!summaryData?.success) {
    return {
      reply: `❌ 无法获取邮箱摘要：${summaryData?.error || "未知错误"}\n\n可能是邮箱账号配置有误或网络连接问题。`,
      tokensUsed: 0,
      duration: 0,
      permissionRequests: [],
      toolsExecuted: false,
    };
  }

  const { total, unread, totalAll, categories, fetchError } = summaryData.summary!;

  // List recent emails (within the same range)
  let emails: unknown[] = [];
  if (deps.registeredTools.has("email")) {
    try {
      const inboxTool = deps.registeredTools.get("email")!;
      const inboxResult = await inboxTool.handler({
        action: "list_inbox",
        limit: 50,
        ...(accountId ? { accountId } : {}),
        ...(since ? { since } : {}),
      });
      const inboxData = inboxResult as {
        success: boolean;
        emails?: Array<{ subject: string; from: string; date: Date | string; snippet: string; flags: string[]; categories?: string[] }>;
      };
      if (inboxData?.success && inboxData.emails) {
        emails = inboxData.emails;
      }
    } catch (inboxErr) {
      process.stderr.write(`[EmailHandler] Failed to get email inbox: ${inboxErr instanceof Error ? inboxErr.message : String(inboxErr)}\n`);
    }
  }

  // ── 计算"需要重点关注"的邮件（用户明确要求列出） ──
  type Attn = { subject: string; from: string; date: Date | string; reasons: string[] };
  const attention: Attn[] = [];
  for (const raw of emails) {
    const e = raw as { subject: string; from: string; date: Date | string; flags: string[]; categories?: string[] };
    const reasons: string[] = [];
    const isUnseen = !Array.isArray(e.flags) || !e.flags.includes("\\Seen");
    if (isUnseen) reasons.push("未读");
    const cats = e.categories || [];
    if (cats.includes("安全/账户")) reasons.push("安全/账户类（警惕钓鱼/盗号）");
    if (cats.includes("账单/财务")) reasons.push("账单/财务类");
    const daysAgo = (now.getTime() - new Date(e.date).getTime()) / 86400000;
    if (!isNaN(daysAgo) && daysAgo <= 3) reasons.push("近3天内到达");
    if (/(紧急|urgent|asap|立即|马上|截止|deadline|请确认|请查收|务必)/i.test(e.subject || "")) {
      reasons.push("含紧急/需确认关键词");
    }
    if (reasons.length > 0) {
      attention.push({ subject: e.subject || "(无主题)", from: e.from || "未知", date: e.date, reasons });
    }
  }
  // 多维命中优先（未读 + 安全类 排在前面）
  attention.sort((a, b) => b.reasons.length - a.reasons.length);

  // Generate report
  const reportTime = now.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  let report = `📬 邮箱整理报告（${rangeLabel}）\n`;
  report += `━━━━━━━━━━━━━━━━━━━━━━━\n\n`;
  report += `📅 生成时间：${reportTime}\n`;
  report += `📧 邮箱账号：${accountLabel}${targetAccount ? "" : "（默认尝试可用账号）"}\n\n`;

  // 读取失败时如实告知，绝不伪装成"空邮箱"
  if (fetchError) {
    report += `⚠️ 读取邮箱失败（并非邮箱为空）：\n`;
    report += `• 原因：${fetchError}\n`;
    report += `• 排查：① 确认 .env 中已设置 EvoClaw_EMAIL_KEY（32+ 字节）；\n`;
    report += `  ② 确认邮箱已开启 IMAP 且授权码正确；③ 检查网络/防火墙是否屏蔽 993 端口。\n\n`;
  }

  report += `📊 收件箱概览（${rangeLabel}）：\n`;
  report += `• 邮件数：${total} 封\n`;
  report += `• 未读：${unread} 封\n`;
  if (since) {
    report += `• 收件箱累计（含历史）：${totalAll} 封\n`;
  }
  report += `\n`;

  report += `📁 邮件分类统计：\n`;
  const catEntries = Object.entries(categories).filter(([, c]) => c > 0);
  if (catEntries.length > 0) {
    for (const [category, count] of catEntries) {
      report += `• ${category}：${count} 封\n`;
    }
  } else {
    report += `• （暂无可分类邮件）\n`;
  }

  // ── 重点关注板块（用户两次强调） ──
  report += `\n📌 需要重点关注的邮件（共 ${attention.length} 封）：\n`;
  if (attention.length === 0) {
    report += `• 暂无需要特别关注的邮件（未读/安全账户类/账单财务类/近3天/紧急关键词均无明显命中）。\n`;
  } else {
    for (let i = 0; i < Math.min(attention.length, 15); i++) {
      const a = attention[i];
      const date = a.date instanceof Date ? a.date.toLocaleDateString("zh-CN") : new Date(a.date).toLocaleDateString("zh-CN");
      report += `\n${i + 1}. ${a.subject}\n`;
      report += `   📤 发件人：${a.from}\n`;
      report += `   📅 日期：${date}\n`;
      report += `   ⚠️ 关注理由：${a.reasons.join("；")}\n`;
    }
  }

  if (emails.length > 0) {
    report += `\n📋 ${rangeLabel}邮件明细：\n`;
    for (let i = 0; i < Math.min(emails.length, 20); i++) {
      const email = emails[i] as { subject: string; from: string; date: Date | string; flags: string[] };
      const date = email.date instanceof Date ? email.date.toLocaleDateString("zh-CN") : new Date(email.date).toLocaleDateString("zh-CN");
      const seen = Array.isArray(email.flags) && email.flags.includes("\\Seen");
      report += `\n${i + 1}. ${seen ? "" : "[未读] "}${email.subject || "(无主题)"}\n`;
      report += `   📤 发件人：${email.from || "未知"}\n`;
      report += `   📅 日期：${date}\n`;
    }
  }

  report += `\n━━━━━━━━━━━━━━━━━━━━━━━\n`;
  report += fetchError ? `⚠️ 邮件整理完成，但读取过程存在错误，请按上方提示排查。` : `✅ 邮件整理完成！`;

  return {
    reply: report,
    tokensUsed: 0,
    duration: 0,
    permissionRequests: [],
    toolsExecuted: true,
  };
}
