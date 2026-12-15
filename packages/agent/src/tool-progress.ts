/**
 * tool.progress 上报器（Hermes agent/tool_progress_relay.py 对齐）。
 *
 * MCP server 可通过 `notifications/progress` 在长时工具调用期间推送进度；
 * 此前这些通知被 SDK 丢弃，用户只能看到工具开始/结束两个事件，中间数分钟
 * 完全无反馈。本模块把每次工具调用的进度回调收敛成一个**节流**的上报器，
 * 通过工具调用上下文（AsyncLocalStorage）传给实际执行工具的代码（MCP transport
 * 读取它并把 `onprogress` 挂到 SDK 请求上）。
 *
 * 节流规则（对齐 Hermes `_reporter`）：首条必发、到达 total 的终态必发，
 * 其余每 500ms 最多一条；UI sink 抛错绝不影响工具调用本身。
 */

import type { AgentProgressCallback, AgentProgressEvent } from "./types";

/** 进度事件在 AgentProgressEvent 里的类型标签（对应 Hermes "tool.progress"）。 */
export const TOOL_PROGRESS_EVENT = "tool_progress" as const;
/** 与 Hermes 对齐的节流窗口：500ms。 */
const MIN_INTERVAL_MS = 500;

export interface ToolProgressReporterOptions {
  toolName: string;
  toolCallId?: string;
  now?: () => number;
}

/**
 * 构造一次工具调用的节流上报器。
 * @param callback 会话的进度回调；为空时返回 no-op，调用方无需再判空。
 */
export function createToolProgressReporter(
  callback: AgentProgressCallback | undefined,
  options: ToolProgressReporterOptions,
): (progress: number, total?: number | null, message?: string | null) => void {
  if (!callback) return () => {};
  const now = options.now ?? Date.now;
  let last: number | null = null;
  return (progress, total, message) => {
    const p = Number.isFinite(progress) ? progress : 0;
    const t = typeof total === "number" && Number.isFinite(total) && total > 0 ? total : null;
    const done = t !== null && p >= t;
    const at = now();
    if (last !== null && !done && at - last < MIN_INTERVAL_MS) return;
    last = at;
    const percent = t !== null ? Math.round(Math.min(Math.max(p / t, 0), 1) * 100) : undefined;
    const event: AgentProgressEvent = {
      type: TOOL_PROGRESS_EVENT,
      phase: "tool_calling",
      toolName: options.toolName,
      detail: message ?? `进度 ${t !== null ? `${percent}%` : String(p)}`,
      progress: percent,
      toolCallId: options.toolCallId,
      toolProgress: p,
      toolProgressTotal: t ?? undefined,
      toolProgressPercent: percent,
    };
    try {
      callback(event);
    } catch {
      // UI sink 失败绝不打断工具执行（对齐 Hermes BLE001 豁免）。
    }
  };
}
