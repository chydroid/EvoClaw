/**
 * 持久化错误文本脱敏 + 截断（对标 hermes cron/jobs_error_text.py 的
 * sanitize_persisted_error：持久化前脱敏 + 截断 2000 字符）。
 *
 * EvoClaw 落盘点：ScheduleManager 的 tasks.json（lastError 原文会随任务持久化）
 * 与 SQLite 执行台账（error 字段）。handler 输出常含 env 展开后的 Bearer / API key /
 * DB URL——落盘前先脱敏，避免凭据写进磁盘。
 *
 * 纯函数，无副作用。
 */

const PERSIST_ERROR_MAX = 2000;

const REDACT_PATTERNS: Array<[RegExp, string]> = [
  // Bearer / token / key 头与赋值（含引号变体）
  [/(bearer|basic|token|api[_-]?key|secret|password)\s*[:=]\s*["']?([A-Za-z0-9\-_./=+]{8,})["']?/gi, "$1: ***"],
  // URL 内嵌凭据 user:pass@host
  [/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^@\s/:]+:[^@\s/]+(@)/g, "$1***:***$2"],
  // 已知 API key 前缀（sk-/pk-/AKIA/ghp_/xox- 等）
  [/(sk-|pk-|ak-|AKIA|ghp_|gho_|ghu_|ghs_|ghr_|xox[bpoas]-)[A-Za-z0-9\-_]{8,}/g, "$1***"],
];

/** 把错误文本中的疑似凭据替换为 ***（幂等：二次调用不再命中）。 */
export function redactErrorText(text: string): string {
  let out = text;
  for (const [pattern, replace] of REDACT_PATTERNS) {
    out = out.replace(pattern, replace);
  }
  return out;
}

/**
 * 持久化前处理：脱敏 + 按码点截断（避免把 emoji 等代理对切半产生 U+FFFD）。
 * 空串 / undefined 原样返回。
 */
export function sanitizePersistedError(text?: string | null): string | undefined {
  if (text == null || text.length === 0) return text ?? undefined;
  const redacted = redactErrorText(text);
  if (redacted.length <= PERSIST_ERROR_MAX) return redacted;
  return [...redacted].slice(0, PERSIST_ERROR_MAX).join("") + "…";
}
