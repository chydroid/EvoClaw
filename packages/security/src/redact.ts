/**
 * Redact — 全栈密钥脱敏。
 *
 * 对标 Hermes v0.18.0 `agent/redact.py` 的 `redact_sensitive_text` +
 * `mask_secret` + `RedactingFormatter`：
 * 30+ 前缀模式覆盖 OpenAI / Anthropic / AWS / GCP / Azure / GitHub /
 * GitLab / Slack / JWT 等，统一占位符 `[REDACTED:<kind>]`。
 *
 * 用途：
 * 1. 日志 formatter：所有 winston/pino 日志在输出前过滤
 * 2. 遥测上报：OTel attributes / Sentry breadcrumb 脱敏
 * 3. 错误堆栈：err.message / err.stack 中的密钥过滤
 * 4. 配置 dump：打印配置对象时自动脱敏
 *
 * 注意：本模块是 best-effort 防护，不保证捕获所有变体。
 * 核心安全仍应通过 secret-manager + file-safety + write-approval 三层防护。
 */
import { stripAnsi } from "./command-guard";

/** 密钥种类 */
export type SecretKind =
  | "openai"
  | "anthropic"
  | "aws_access_key"
  | "aws_secret"
  | "gcp_api_key"
  | "azure_key"
  | "github_token"
  | "gitlab_token"
  | "slack_token"
  | "stripe_key"
  | "jwt"
  | "bearer"
  | "basic_auth"
  | "private_key"
  | "connection_string"
  | "generic_api_key"
  | "credential_value"
  | "unknown";

/** 前缀模式定义 */
interface PrefixPattern {
  /** 密钥种类 */
  kind: SecretKind;
  /** 前缀正则（区分大小写） */
  pattern: RegExp;
  /** 最小密钥长度（含前缀） */
  minLength: number;
  /**
   * 显式优先级（越大越先处理）。缺省按 pattern.source 长度排序。
   * 用于「专用模式必须早于通用模式」的场景：否则通用模式先吃掉片段，
   * 专用模式永远匹配不到完整密钥。
   */
  priority?: number;
}

/** 30+ 前缀模式。
 * 参考各家官方文档的 key 格式规范 + Hermes v0.18.0 redact.py。
 *
 * 关键：character class 必须带 `+` 量词（对标 Hermes 的 `{10,}`），
 * 否则 regex 只匹配 prefix + 1 字符，match.length 永远 < minLength，
 * 密钥从未被脱敏（预存 bug，本轮修复）。
 *
 * ★ R48（hermes d05a775fbdb 性能门控对位）：把凭据语境正则里的连续空白量词写成
 * 原子组 `(?=(?<gN>\s*))\k<gN>`，避免 `\s*\s*` 在长空白/无凭据文本上指数回溯
 * （实测 1600 空格 2.3s → 0.24ms）。每个原子组使用唯一命名以避免重复组名报错；
 * 命名组不改变编号组序号，保留 `$1 [REDACTED:credential_value]` 的语义。
 */
const _ATOMIC_WS = (n: number): string => `(?=(?<g${n}>\\s*))\\k<g${n}>`;
const _CREDENTIAL_KEYWORDS = [
  "授权码", "应用专用密码", "客户端授权码", "第三方登录密码", "邮箱密码",
  `SMTP${_ATOMIC_WS(1)}密码`, `IMAP${_ATOMIC_WS(2)}密码`, `APP${_ATOMIC_WS(3)}密码`,
  `authorization${_ATOMIC_WS(4)}code`, `app[- ]?specific${_ATOMIC_WS(5)}password`, `app${_ATOMIC_WS(6)}password`,
].join("|");
const _CREDENTIAL_TAIL = `${_ATOMIC_WS(7)}[:：]?${_ATOMIC_WS(8)}(?:是|为|填|填写|填入|用|使用|is|are|=)?${_ATOMIC_WS(9)}`;

/** 凭据语境裸值正则（全量脱敏，保留前 4 字符上下文） */
const CREDENTIAL_VALUE_RE = new RegExp(
  `(?:${_CREDENTIAL_KEYWORDS})${_CREDENTIAL_TAIL}['"]?[A-Za-z0-9]{12,}`,
  "gi",
);
/** 凭据语境裸值变形（Unicode 引号 / 空白；$1 必须仍是引导词） */
const CREDENTIAL_VALUE_VARIANT_RE = new RegExp(
  `(${_CREDENTIAL_KEYWORDS})${_CREDENTIAL_TAIL}['"「『【]?${_ATOMIC_WS(10)}([A-Za-z0-9]{12,})`,
  "gi",
);

const PREFIX_PATTERNS: PrefixPattern[] = [
  // OpenAI
  { kind: "openai", pattern: /sk-[A-Za-z0-9_-]+/, minLength: 20 },
  { kind: "openai", pattern: /sk-proj-[A-Za-z0-9_-]+/, minLength: 28 },
  { kind: "openai", pattern: /sk-ant-[A-Za-z0-9_-]+/, minLength: 28 },
  // Anthropic
  { kind: "anthropic", pattern: /sk-ant-api[0-9]?-[A-Za-z0-9_-]+/, minLength: 30 },
  // AWS
  { kind: "aws_access_key", pattern: /AKIA[0-9A-Z]+/, minLength: 16 },
  { kind: "aws_access_key", pattern: /ASIA[0-9A-Z]+/, minLength: 16 },
  { kind: "aws_secret", pattern: /aws_secret_access_key\s*[=:]\s*[A-Za-z0-9/+=]+/, minLength: 60 },
  // GCP
  { kind: "gcp_api_key", pattern: /AIza[0-9A-Za-z_-]+/, minLength: 35 },
  // Azure
  { kind: "azure_key", pattern: /[0-9a-f]{32}-[0-9a-f]{32}/, minLength: 65 },
  // GitHub
  { kind: "github_token", pattern: /ghp_[A-Za-z0-9]+/, minLength: 36 },
  { kind: "github_token", pattern: /gho_[A-Za-z0-9]+/, minLength: 36 },
  { kind: "github_token", pattern: /ghu_[A-Za-z0-9]+/, minLength: 36 },
  { kind: "github_token", pattern: /ghs_[A-Za-z0-9]+/, minLength: 36 },
  { kind: "github_token", pattern: /ghr_[A-Za-z0-9]+/, minLength: 36 },
  // GitLab
  { kind: "gitlab_token", pattern: /glpat-[A-Za-z0-9_-]+/, minLength: 25 },
  // Slack
  { kind: "slack_token", pattern: /xox[baprs]-[A-Za-z0-9-]+/, minLength: 25 },
  // Stripe
  { kind: "stripe_key", pattern: /sk_live_[A-Za-z0-9]+/, minLength: 32 },
  { kind: "stripe_key", pattern: /sk_test_[A-Za-z0-9]+/, minLength: 32 },
  { kind: "stripe_key", pattern: /rk_live_[A-Za-z0-9]+/, minLength: 32 },
  { kind: "stripe_key", pattern: /rk_test_[A-Za-z0-9]+/, minLength: 32 },
  // JWT（三个 base64 段，以 eyJ 开头）
  { kind: "jwt", pattern: /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/, minLength: 30, priority: 900 },
  // Bearer token（Authorization header）
  { kind: "bearer", pattern: /[Bb]earer\s+[A-Za-z0-9_.-]+/, minLength: 15, priority: 500 },
  // Basic auth
  { kind: "basic_auth", pattern: /[Bb]asic\s+[A-Za-z0-9+/=]+/, minLength: 15, priority: 500 },
  // Private key
  // 私钥：匹配「BEGIN 头 → END 尾」整块（跨行，`[\s\S]` 覆盖换行）。
  // 旧实现只匹配 BEGIN 行，私钥正文原样泄漏。priority 高于通用模式。
  {
    kind: "private_key",
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----|$)/,
    minLength: 27,
    priority: 1000,
  },
  // Connection string — 允许 mongodb+srv:// / postgres+replica:// 等 RFC 3986 scheme suffix
  { kind: "connection_string", pattern: /(?:postgres(?:ql)?|mysql|mongodb(?:\+\w+)?|redis|amqp):\/\/[^\s:]+:[^\s@]+@/, minLength: 20, priority: 500 },
  // 通用 API key（key=XXX 或 api_key=XXX）
  // priority 低于 jwt/bearer/connection_string：通用模式只在专用模式处理后再兜底
  { kind: "generic_api_key", pattern: /(?:api[_-]?key|secret|password|passwd|token)\s*[=:]\s*['"]?[A-Za-z0-9_-]{16,}/i, minLength: 25, priority: -100 },
  // ── 凭据语境下的裸值（无 key= 前缀，散文中直接写出）──
  // 场景：模型复述用户提供的邮箱授权码，如「密码填授权码 DCq4QHXN46bMPCc9」。
  // 确定性：正则包含引导词（授权码/密码…），因此 preservePrefix 取到的前 4 字符
  // 落在引导词上，被替换掉的值本身一个字符都不会残留。
  { kind: "credential_value", pattern: CREDENTIAL_VALUE_RE, minLength: 16 },
];

/** 脱敏结果 */
export interface RedactResult {
  /** 脱敏后的文本 */
  redacted: string;
  /** 命中的脱敏次数 */
  count: number;
  /** 命中的种类 */
  kinds: SecretKind[];
}

/**
 * 对文本进行密钥脱敏。
 * 命中的密钥替换为 `[REDACTED:<kind>]`，保留前 4 个字符用于上下文识别。
 *
 * @param text 待脱敏的文本
 * @param options 选项
 *   - preservePrefix: 是否保留前 4 字符（默认 true，便于日志上下文）
 *   - placeholder: 自定义占位符（默认 `[REDACTED:<kind>]`）
 */
/** 核心脱敏管线（不含 as_read 二次检查，供 redactAsRead 内部复用避免递归）。 */
function redactCore(
  text: string,
  options?: {
    preservePrefix?: boolean;
    placeholder?: (kind: SecretKind, prefix: string) => string;
  },
): RedactResult {
  const preservePrefix = options?.preservePrefix ?? true;
  const placeholder =
    options?.placeholder ??
    ((kind: SecretKind, prefix: string) =>
      preservePrefix ? `${prefix}...[REDACTED:${kind}]` : `[REDACTED:${kind}]`);

  let result = text;
  let count = 0;
  const kinds = new Set<SecretKind>();

  // 排序：显式 priority 降序优先；同优先级按 pattern.source 长度降序
  // （避免短前缀覆盖长前缀，如 sk-ant- 应优先于 sk-）。
  // 显式 priority 解决「通用模式先吃掉专用密钥片段」：如 `token: eyJ...` 先被
  // generic_api_key 截断，JWT 只剩中段；私钥整块被截成 BEGIN 行。
  const sortedPatterns = [...PREFIX_PATTERNS].sort((a, b) => {
    const pa = a.priority ?? 0;
    const pb = b.priority ?? 0;
    if (pa !== pb) return pb - pa;
    return b.pattern.source.length - a.pattern.source.length;
  });

  for (const { kind, pattern, minLength } of sortedPatterns) {
    // 强制 global 标志：所有匹配（非仅首个）都需脱敏，否则同一密钥在
    // 请求体 + 响应体回显时第二次会泄漏。Python re.sub 默认替换全部。
    const globalPattern = pattern.global
      ? pattern
      : new RegExp(pattern.source, pattern.flags + "g");
    result = result.replace(globalPattern, (match) => {
      if (match.length < minLength) return match;
      count++;
      kinds.add(kind);
      // 提取前缀（前 4 字符或匹配开头）
      const prefix = preservePrefix ? match.slice(0, 4) : "";
      return placeholder(kind, prefix);
    });
  }

  return { redacted: result, count, kinds: Array.from(kinds) };
}

/**
 * 对文本进行密钥脱敏。
 * 命中的密钥替换为 `[REDACTED:<kind>]`，保留前 4 个字符用于上下文识别。
 *
 * @param text 待脱敏的文本
 * @param options 选项
 *   - preservePrefix: 是否保留前 4 字符（默认 true，便于日志上下文）
 *   - placeholder: 自定义占位符（默认 `[REDACTED:<kind>]`）
 */
export function redactSensitiveText(
  text: string,
  options?: {
    preservePrefix?: boolean;
    placeholder?: (kind: SecretKind, prefix: string) => string;
  },
): RedactResult {
  if (!text || typeof text !== "string") {
    return { redacted: text ?? "", count: 0, kinds: [] };
  }
  const base = redactCore(text, options);
  const seen = redactAsRead(text, options);
  const result = seen.redacted === base.redacted ? base : {
    redacted: seen.redacted,
    count: Math.max(base.count, seen.count),
    kinds: Array.from(new Set([...base.kinds, ...seen.kinds])),
  };
  // 凭据语境裸值变形（Unicode 引号 / 空白）须独立扫描：变形可能不被主正则命中，
  // 若仅在主管线有命中时才跑，独立凭据值即使 preservePrefix=false 也会泄漏。
  CREDENTIAL_VALUE_VARIANT_RE.lastIndex = 0;
  const variant = result.redacted.replace(
    CREDENTIAL_VALUE_VARIANT_RE,
    "$1 [REDACTED:credential_value]",
  );
  if (variant === result.redacted) return result;
  return {
    redacted: variant,
    count: result.count + 1,
    kinds: [...new Set<SecretKind>([...result.kinds, "credential_value"])],
  };
}

/**
 * ★ R47（hermes f9d3f71b0bb `as_read` 对位）：控制码/不可见字符拆分密钥时，
 * 按「人眼读到的文本」再脱敏一次，只替换确实需要隐藏的行。
 *
 * ANSI 颜色、光标移动、零宽字符等插进密钥或它前面的 key= 名称里，会让正则
 * 匹配失败；终端渲染或后续 stripAnsi 后密钥却完整显现。对含控制码的行，
 * 剥码后重跑脱敏，仅当剥码视图里出现新的脱敏命中时，才用该行替换原始行；
 * 无密钥文本保留原有控制码不变。
 */
/* eslint-disable no-misleading-character-class -- 逐字符枚举不可见码点，含组合字符区间（U+180B-U+180F）；按 Unicode 码点语义正确 */
const INVISIBLE_CONTROL_RE = new RegExp(
  "[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f-\\x9f\\u00ad\\u034f\\u061c\\u115f\\u1160\\u17b4\\u17b5" +
  "\\u180b-\\u180f\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\u3164" +
  "\\ufe00-\\ufe0f\\ufeff\\uffa0\\ufff0-\\ufff8]",
  "u",
);
/* eslint-enable no-misleading-character-class */

function redactAsRead(
  text: string,
  options?: Parameters<typeof redactSensitiveText>[1],
): RedactResult {
  const base = redactCore(text, options);
  if (!INVISIBLE_CONTROL_RE.test(text)) return base;

  const beforeLines = text.split("\n");
  const afterLines = base.redacted.split("\n");
  if (beforeLines.length !== afterLines.length) {
    // 私钥块跨行被折叠成一行：整段剥码后重脱敏
    const plain = beforeLines.map(stripAnsi).join("\n");
    const seen = redactCore(plain, options);
    if (seen.redacted !== afterLines.map(stripAnsi).join("\n")) {
      return { redacted: seen.redacted, count: Math.max(base.count, seen.count), kinds: seen.kinds };
    }
    return base;
  }

  let count = base.count;
  const kinds = new Set<SecretKind>(base.kinds);
  const merged = beforeLines.map((line, i) => {
    const plain = stripAnsi(line).replace(INVISIBLE_CONTROL_RE, "");
    if (!INVISIBLE_CONTROL_RE.test(plain) && plain === stripAnsi(line)) return afterLines[i];
    const seen = redactCore(plain, options);
    if (seen.count === 0) return afterLines[i];
    count += seen.count;
    for (const k of seen.kinds) kinds.add(k);
    return seen.redacted;
  });
  return { redacted: merged.join("\n"), count, kinds: Array.from(kinds) };
}

/**
 * 部分遮蔽密钥（保留首尾，中间用 * 替换）。
 * 用于 UI 展示场景（如配置面板显示部分密钥让用户确认）。
 *
 * 例：`sk-abc123xyz789` → `sk-a***789`
 */
export function maskSecret(secret: string, options?: { visiblePrefix?: number; visibleSuffix?: number }): string {
  if (!secret) return "";
  const visiblePrefix = options?.visiblePrefix ?? 4;
  const visibleSuffix = options?.visibleSuffix ?? 4;
  if (secret.length <= visiblePrefix + visibleSuffix) {
    // 过短的密钥全部遮蔽
    return "*".repeat(secret.length);
  }
  const prefix = secret.slice(0, visiblePrefix);
  const suffix = secret.slice(-visibleSuffix);
  const masked = "*".repeat(Math.min(secret.length - visiblePrefix - visibleSuffix, 20));
  return `${prefix}${masked}${suffix}`;
}

/**
 * 检测文本中是否包含可能的密钥（不脱敏，仅判断）。
 * 用于输入校验场景。
 */
export function containsSecret(text: string): boolean {
  if (!text) return false;
  for (const { pattern, minLength } of PREFIX_PATTERNS) {
    const m = pattern.exec(text);
    if (m && m[0].length >= minLength) return true;
  }
  return false;
}

/**
 * 脱敏对象中的敏感字段（递归）。
 * 字段名匹配 /key|secret|token|password|passwd|credential/i 的字符串值会被脱敏。
 *
 * ★ R23E（hermes 5a75ee30e49 同族）：凭据以 **number** 形态存在时同样打码
 *   （JSON/YAML 装载器把 18 位数字凭据解析成 number，字符串专属门会漏放）：
 *   敏感键名下的有限 number（整数）整体打码，不做前后缀保留（整数无法安全切前缀）。
 *
 * @param obj 待脱敏的对象
 * @param depth 最大递归深度（默认 5）
 */
export function redactObject<T>(obj: T, depth = 5): T {
  if (depth <= 0 || obj === null || obj === undefined) return obj;

  if (typeof obj === "string") {
    return redactSensitiveText(obj).redacted as unknown as T;
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => redactObject(item, depth - 1)) as unknown as T;
  }

  if (typeof obj === "object" && obj instanceof Object) {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      const sensitiveKey = /key|secret|token|password|passwd|credential|authorization/i.test(key);
      if (sensitiveKey && typeof value === "string") {
        result[key] = maskSecret(value);
      } else if (sensitiveKey && typeof value === "number" && Number.isFinite(value)) {
        // 数字形态凭据（API id / 长数字密钥）：整体打码
        result[key] = "[REDACTED:credential]";
      } else {
        result[key] = redactObject(value, depth - 1);
      }
    }
    return result as unknown as T;
  }

  return obj;
}

/**
 * 创建 winston 兼容的日志 formatter。
 * 在日志输出前对 message 和 meta 进行脱敏。
 *
 * 用法：
 * ```ts
 * import winston from "winston";
 * const logger = winston.createLogger({
 *   format: winston.format.combine(
 *     winston.format.simple(),
 *     redactingFormatter(),
 *   ),
 *   transports: [new winston.transports.Console()],
 * });
 * ```
 */
export function redactingFormatter() {
  return {
    transform(info: { message?: string; [k: string]: unknown }): typeof info {
      if (info.message) {
        info.message = redactSensitiveText(String(info.message)).redacted;
      }
      // 对 meta 字段进行对象级脱敏（排除 message 已处理）
      const redacted = redactObject(info, 3);
      Object.assign(info, redacted);
      return info;
    },
  };
}

/** URL 内嵌凭据脱敏：https://user:pass@host → https://[REDACTED:url-cred]@host */
export function redactUrlCredentials(url: string): string {
  if (!url) return url;
  // RFC 3986 scheme: ALPHA *( ALPHA / DIGIT / "+" / "-" / "." )
  // \w 不含 "+"，导致 mongodb+srv://user:pass@... / postgres+replica://... 漏判
  return url.replace(
    /([a-zA-Z][a-zA-Z0-9+.-]*):\/\/[^\s:]+:[^\s@]+@/g,
    "$1://[REDACTED:url-cred]@",
  );
}

/** 环境变量值脱敏：保留 key，仅脱敏 value */
export function redactEnvValue(key: string, value: string): string {
  if (!value) return value;
  // 已知敏感 env key
  if (/(?:key|secret|token|password|passwd|credential|api_key|private_key)/i.test(key)) {
    return maskSecret(value);
  }
  // 值本身可能是密钥
  if (containsSecret(value)) {
    return maskSecret(value);
  }
  return value;
}
