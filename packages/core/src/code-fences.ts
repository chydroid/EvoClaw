/**
 * 代码围栏闭合工具（Hermes `gateway/stream_consumer_fences.py` 对齐）。
 *
 * 模型输出因 `finish_reason=length` 等原因被截断在代码块中间时，若直接发给
 * IM/前端，孤儿 ``` 会让后续正文全部被渲染成代码，答复在视觉上被毁掉。
 * 多发一个闭合标记远好于让整段回复错乱。
 */

/**
 * 若 `text` 里有未闭合的 ``` 或成对代码块外的孤立反引号，补上闭合标记。
 * 纯函数，不改动已平衡的文本。
 */
export function ensureClosedCodeFences(text: string): string {
  if (!text) return text;
  let out = text;
  if ((out.match(/```/g)?.length ?? 0) % 2 === 1) {
    out = out.replace(/\n+$/, "") + "\n```";
  }
  // 剥掉成对的代码段后统计独立反引号，避免把代码内容里的反引号算进来。
  let withoutFences = out.replace(/```[\s\S]*?```/g, "");
  withoutFences = withoutFences.replace(/```[^`]*$/, "");
  if ((withoutFences.match(/`/g)?.length ?? 0) % 2 === 1) {
    out += "`";
  }
  return out;
}

/**
 * `text.slice(0, upto)` 截在 ``` 行中间时，返回该行在原文中的 [start,end)。
 * 供流式游标裁切使用（避免在语言标签中间断开围栏）。
 */
export function openCodeFenceSpan(text: string, upto: number): [number, number] | null {
  const head = text.slice(0, upto);
  if ((head.match(/```/g)?.length ?? 0) % 2 === 0) return null;
  const start = head.lastIndexOf("```");
  if (start < 0) return null;
  const nl = text.indexOf("\n", start);
  return [start, nl < 0 ? text.length : nl];
}

/**
 * 在把带代码块的文本包进外层 ``` 时，转义内部的 ```（用于思考轨迹等场景）。
 */
export function escapeCodeFencesForDisplay(text: string): string {
  return typeof text === "string" ? text.replace(/```/g, "\\`\\`\\`") : text;
}
