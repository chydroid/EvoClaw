/**
 * 非标准 provider 的 XML 工具调用解析。
 *
 * 部分 provider（Mimo / MiniMax 等）不填 `tool_calls` 字段，而是把调用嵌在
 * `content` 里：
 *
 *   <invoke name="read_file"><parameter name="path">a.ts</parameter></invoke>
 *   <minimax:tool_call><function_name>x</function_name><parameters>{…}</parameters></minimax:tool_call>
 *
 * ★ id 必须**全局唯一**（v34 复盘）：OpenAI 协议要求 `tool_call_id` 唯一，
 *   且 `pruneUnpairedToolMessages` 等逻辑按 id 配对 assistant(tool_calls) 与
 *   tool 结果。旧实现每轮从 0 重新编号 → 同一回合内反复出现
 *   `parsed_invoke_0`（v34 T3 r5/7/8/9、T10 r5/9/11 实证），跨轮配对会错位。
 *   因此 id 生成器由调用方注入（回合级单调计数器），本函数不自己编号。
 */

export interface ParsedXmlToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/**
 * 剥离模型正文里残留的工具调用 XML 标记——**用户可见文本的统一出口**。
 *
 * 事故（2026-12-13 20:51，dots3-note-prev）：DOTS 系网关把工具调用包在
 * `<dots_function_call>…</dots_function_call>` 里。末轮模型吐出一对**空**
 * 包装（`<dots_function_call>\n\n</dots_function_call>`），旧代码只剥内层
 * `<invoke>`，外层包装直接进了 finalReply、落盘并显示在 WebUI/CLI 上，
 * 用户看到一截不该出现的 XML。
 *
 * 这里同时覆盖所有已知的 provider 包装形态。必须：
 * ① 在 extract（解析 tool_calls）**之后**调用，避免把调用参数一起删掉；
 * ② 在 finalReply 落盘 / 显示 / 做完成声明对账**之前**调用——对账必须
 *    作用在用户最终看到的那份文本上（参见 llm-caller.ts 的剥离顺序注释）。
 * 正则容忍零宽空格（U+200B）与大小写差异，对齐既有兜底剥离的口径。
 */
const PROVIDER_TOOL_WRAPPER_PATTERNS: ReadonlyArray<RegExp> = [
  /<\u200b?dots_function_call\b[^>]*>[\s\S]*?<\/\u200b?dots_function_call\s*>/gi,
  /<\u200b?minimax:tool_call\b[^>]*>[\s\S]*?<\/\u200b?minimax:tool_call\s*>/gi,
  /<\u200b?invoke\b[^>]*>[\s\S]*?<\/\u200b?invoke\s*>/gi,
  /<\u200b?parameter\b[^>]*>[\s\S]*?<\/\u200b?parameter\s*>/gi,
  /<\u200b?tool_call\b[^>]*>[\s\S]*?<\/\u200b?tool_call\s*>/gi,
  /<\u200b?function\b[^>]*>[\s\S]*?<\/\u200b?function\s*>/gi,
];

export function stripProviderToolMarkup(input: string): string {
  if (!input || !/<[\u200b]?[a-zA-Z]/.test(input)) return input;
  let text = input;
  for (const pattern of PROVIDER_TOOL_WRAPPER_PATTERNS) {
    text = text.replace(pattern, "");
  }
  // 包装被剥掉后常留下空行/分隔线，收敛空白避免用户看到大片空白。
  // 先合并 3+ 连续换行为「一个空行」，再合并残留的单个空行（包裹标记
  // 独占一行时剥掉后只剩两个换行）——两者都收敛为单个换行。
  return text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\n[ \t]*\n/g, "\n")
    .trim();
}

function tryJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** 解析 `<parameter name="p">value</parameter>` 块；值能 JSON 解析就用解析结果。 */
function parseXmlParameters(block: string): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  const paramRegex = /<parameter\s+name="([^"]+)">([\s\S]*?)<\/parameter>/g;
  let m: RegExpExecArray | null;
  while ((m = paramRegex.exec(block)) !== null) {
    const trimmed = m[2].trim();
    const parsed = tryJson(trimmed);
    params[m[1]] = parsed === undefined ? trimmed : parsed;
  }
  return params;
}

/**
 * 从 assistant content 里抽出 XML 形式的工具调用。
 * @param nextId 每次调用返回一个新 id；调用方保证跨轮单调。
 */
export function parseXmlToolCalls(
  content: string,
  nextId: (kind: "invoke" | "minimax") => string,
): ParsedXmlToolCall[] {
  if (!content) return [];
  const calls: ParsedXmlToolCall[] = [];

  // DOTS（dots3-note-prev 等）把 <invoke> 包在 <dots_function_call> 里，
  // 但内层仍是同一格式——直接按 <invoke> 抓即可，外层包装由
  // stripProviderToolMarkup 在显示前剥离。
  const invokeRegex = /<invoke\s+name="([^"]+)">([\s\S]*?)<\/invoke>/gi;
  let invokeMatch: RegExpExecArray | null;
  while ((invokeMatch = invokeRegex.exec(content)) !== null) {
    calls.push({
      id: nextId("invoke"),
      type: "function",
      function: {
        name: invokeMatch[1],
        arguments: JSON.stringify(parseXmlParameters(invokeMatch[2])),
      },
    });
  }

  const minimaxRegex = /<minimax:tool_call>([\s\S]*?)<\/minimax:tool_call>/gi;
  let minimaxMatch: RegExpExecArray | null;
  while ((minimaxMatch = minimaxRegex.exec(content)) !== null) {
    const block = minimaxMatch[1];
    const fnRegex = /<function_name>([^<]+)<\/function_name>\s*<parameters>([\s\S]*?)<\/parameters>/g;
    let fnMatch: RegExpExecArray | null;
    while ((fnMatch = fnRegex.exec(block)) !== null) {
      const paramStr = fnMatch[2].trim();
      const parsed = tryJson(paramStr);
      calls.push({
        id: nextId("minimax"),
        type: "function",
        function: {
          name: fnMatch[1].trim(),
          // 顶层不是合法 JSON 时退回 XML 参数形态（与旧实现一致）
          arguments: JSON.stringify(parsed !== undefined ? parsed : parseXmlParameters(paramStr)),
        },
      });
    }
  }

  return calls;
}
