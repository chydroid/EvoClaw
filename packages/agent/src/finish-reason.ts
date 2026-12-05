/**
 * finish_reason wire 归一化（对标 hermes agent/message_sanitization.py 的
 * `normalize_finish_reason` + `_FINISH_REASON_ALIASES`）。
 *
 * 背景：Gemini 前缀的 OpenAI 兼容网关在 wire 上发原生大写 reason
 * （MAX_TOKENS / STOP），旧 OpenAI 网关发 `function_call`，个别网关发 `end`，
 * Poolside 甚至发整数。下游全部按小写 OpenAI 契约值比较
 * （`finish_reason === "length"` 驱动 R10 截断恢复链 / R15 摘要守卫），
 * 不归一化时对这些网关**静默失效**——截断了却从不续写。
 *
 * 单一所有者：只在 wire 接收处折叠（llm-caller 流式/非流式/Anthropic 原生
 * 三个捕获点 + OpenAIProvider 两处），比较点不再各自折——与 hermes 同契约
 * （契约值原样字节返回，非字符串/空值透传）。
 */

/** hermes `_FINISH_REASON_ALIASES` 同款表 */
const FINISH_REASON_ALIASES: Record<string, string> = {
  max_tokens: "length", // Gemini 原生 / Anthropic 风格上限 reason
  end: "stop", // 个别网关的干净完成拼写
  function_call: "tool_calls", // OpenAI 旧（pre-tools）拼写
};

/**
 * 把 wire 上的 finish_reason 折成小写 OpenAI 契约值。
 * 非字符串（含 Poolside 整数，先转字符串）与空值透传不变；契约值原样返回。
 */
export function normalizeFinishReason(raw: unknown): unknown {
  let value: unknown = raw;
  if (typeof value === "number") value = String(value);
  if (typeof value !== "string" || value.length === 0) return value;
  const lowered = value.toLowerCase();
  return FINISH_REASON_ALIASES[lowered] ?? lowered;
}
