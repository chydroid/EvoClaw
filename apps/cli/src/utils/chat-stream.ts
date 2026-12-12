/**
 * CLI 流式聊天：SSE 事件 → 结构化回调 + 权威 done 汇总 + 规范中断编排。
 *
 * 中断必须走 interruptChat（先 POST /api/chat/cancel，等流自然结束，再兜底断 socket）：
 * 直接断开 SSE 会触发 Gateway 的 durable pause → 任务转后台续跑，不是真中断。
 */
import { apiRequest, authHeaders, LLM_REQUEST_TIMEOUT_MS } from "./api";
import { openSseStream, type SseFrame, type SseStream } from "./sse";

export interface ChatSummary {
  reply: string;
  tokensUsed?: number;
  contextTokens?: number;
  contextTokensEstimated?: boolean;
  contextLimit?: number;
  duration?: number;
  sessionId?: string;
  durableTaskId?: string;
  thinkingSteps?: unknown[];
  /** 本轮执行过的工具名（从 thinkingSteps 提取，去重保序）——TUI 完成总结用 */
  toolNames?: string[];
  /** 最近一次上报的 prompt 词元数（usage 事件），供状态行实时刷新上下文用量 */
  promptTokens?: number;
  /** 本轮工具调用计数（成功/失败，从 thinkingSteps 提取，反 over-claim 口径） */
  toolStats?: { success: number; failed: number; toolCalls: number };
}

export interface ChatStreamCallbacks {
  onUnderstanding?(text: string): void;
  onStatus?(detail: string, progress?: number): void;
  onProgressSummary?(info: { type: string; count?: number; detail?: string }): void;
  onDelta?(delta: string, roundIndex?: number): void;
  onReasoning?(delta: string, roundIndex?: number): void;
  /** 推理开始/结束（用于思考指示行，默认隐藏，/reasoning 开启后可见） */
  onReasoningState?(active: boolean): void;
  /** 工具调用开始（tool_call 事件，用于 ⚙ 活动行与计时） */
  onToolStart?(toolName: string): void;
  /** 工具调用结果（tool_result 事件，用于 ✓/✗ 逐条留痕） */
  onToolResult?(toolName: string, ok: boolean, detail?: string): void;
  onUsage?(promptTokens: number): void;
  onError?(message: string): void;
  onDone?(summary: ChatSummary): void;
}

export interface StreamChatOptions {
  message: string;
  sessionId: string;
  agentId?: string;
  model?: string;
  token?: string;
  timeoutMs?: number;
}

export interface StreamChatResult {
  summary: ChatSummary;
  aborted: boolean;
  error?: string;
  status?: number;
}

export interface ChatStreamHandle {
  readonly promise: Promise<StreamChatResult>;
  readonly completed: Promise<unknown>;
  abort(): void;
}

/** 合并双 done：后到的权威字段覆盖，先到的 thinkingSteps 保留。 */
export function mergeSummary(base: ChatSummary, next: ChatSummary): ChatSummary {
  return {
    ...base,
    ...next,
    thinkingSteps: next.thinkingSteps?.length ? next.thinkingSteps : base.thinkingSteps,
  };
}

function applyFrame(frame: SseFrame, summary: ChatSummary, cb: ChatStreamCallbacks): void {
  cb = cb ?? {};
  let data: Record<string, unknown> = {};
  try { data = JSON.parse(frame.data) as Record<string, unknown>; }
  catch {
    // 非 JSON 错误体直接上抛，避免 http_error 帧在最外层被吞掉。
    if (frame.event === "http_error") cb.onError?.(frame.data.slice(0, 200));
    return;
  }
  const str = (v: unknown): string => typeof v === "string" ? v : "";
  const num = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) ? v : undefined;

  switch (frame.event) {
    case "understanding":
      cb.onUnderstanding?.(str(data.text));
      break;
    case "working":
    case "status":
      cb.onStatus?.(str(data.detail) || "处理中…", num(data.progress));
      break;
    case "tool_call": {
      const name = str(data.toolName) || str(data.name) || "工具";
      cb.onToolStart?.(name);
      cb.onStatus?.(`调用 ${name}`, num(data.progress));
      break;
    }
    case "tool_result": {
      const name = str(data.toolName) || str(data.name) || "工具";
      const ok = data.toolError !== true && data.ok !== false;
      cb.onToolResult?.(name, ok, str(data.detail));
      cb.onStatus?.(`${ok ? "✓" : "✗"} ${name}: ${str(data.detail).slice(0, 120)}`, num(data.progress));
      break;
    }
    case "progress_summary":
      cb.onProgressSummary?.({ type: str(data.type), count: num(data.count), detail: str(data.detail) });
      break;
    case "token": {
      const delta = str(data.delta);
      if (delta) cb.onDelta?.(delta, num(data.roundIndex));
      break;
    }
    case "reasoning": {
      const delta = str(data.reasoningDelta);
      if (delta) { cb.onReasoningState?.(true); cb.onReasoning?.(delta, num(data.roundIndex)); }
      break;
    }
    case "usage": {
      const n = num(data.promptTokens);
      if (n && n > 0) { summary.promptTokens = n; cb.onUsage?.(n); }
      break;
    }
    case "final": {
      cb.onReasoningState?.(false);
      break;
    }
    case "error":
      cb.onReasoningState?.(false);
      cb.onError?.(str(data.message) || str(data.detail) || "处理出错");
      break;
    case "done":
    case "final_done": {
      const next: ChatSummary = {
        reply: str(data.reply) || str(data.message) || summary.reply,
        tokensUsed: num(data.tokensUsed),
        contextTokens: num(data.contextTokens),
        contextTokensEstimated: data.contextTokensEstimated === true,
        contextLimit: num(data.contextLimit),
        duration: num(data.duration),
        sessionId: str(data.sessionId) || undefined,
        durableTaskId: str(data.durableTaskId) || undefined,
        thinkingSteps: Array.isArray(data.thinkingSteps) ? data.thinkingSteps : undefined,
      };
      Object.assign(summary, mergeSummary(summary, next));
      summary.toolNames = extractToolNames(summary.thinkingSteps);
      summary.toolStats = summarizeToolStats(summary.thinkingSteps);
      cb.onReasoningState?.(false);
      cb.onDone?.(summary);
      break;
    }
    case "http_error": {
      // 4xx 错误响应体可能是 JSON 或纯文本；两种都要展示，不能静默丢帧。
      try {
        const body = JSON.parse(frame.data) as Record<string, unknown>;
        cb.onError?.(str(body.error) || str(body.message) || frame.data.slice(0, 200));
      } catch { cb.onError?.(frame.data.slice(0, 200)); }
      break;
    }
    default:
      break;
  }
}

/**
 * 从思考轨迹提取本轮**成功执行**过的工具名（对标 hermes turn_summary.
 * record_tool 的反 over-claim 规则：失败工具不计数，否则「改了 2 个文件」
 * 可能在其中一次写入被拒时仍然出现在汇报里）。
 * 只认 tool_result(kind=tool_result) 且 ok!==false 的条目；跳过的 decision
 * 只是「决定调用」，不代表真的成功执行。
 */
/**
 * 工具调用统计（hermes turn_summary 反 over-claim 口径）：
 * decision 是「决定调用」不计成功；tool_result 的 ok:false 计失败。
 */
export function summarizeToolStats(steps?: unknown[]): { success: number; failed: number; toolCalls: number } {
  let success = 0;
  let failed = 0;
  let calls = 0;
  if (!Array.isArray(steps)) return { success, failed, toolCalls: calls };
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    const s = step as Record<string, unknown>;
    if (s.kind === "decision") calls++;
    if (s.kind !== "tool_result") continue;
    calls++;
    if (s.ok === false) failed++; else success++;
  }
  return { success, failed, toolCalls: calls };
}

export function extractToolNames(steps?: unknown[]): string[] {
  if (!Array.isArray(steps)) return [];
  const names: string[] = [];
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    const s = step as Record<string, unknown>;
    if (s.kind !== "tool_result" || s.ok === false) continue;
    const name = typeof s.toolName === "string" ? s.toolName.trim() : "";
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

export function streamChat(opts: StreamChatOptions, cb: ChatStreamCallbacks): ChatStreamHandle {
  const summary: ChatSummary = { reply: "" };
  const body = JSON.stringify({
    message: opts.message,
    sessionId: opts.sessionId,
    ...(opts.agentId ? { agentId: opts.agentId } : {}),
    stream: true,
  });
  const headers = authHeaders(opts.token, { "Content-Type": "application/json" });
  let stream: SseStream;
  let statusCode = 0;
  const promise = (async (): Promise<StreamChatResult> => {
    stream = openSseStream({
      url: "/api/chat",
      method: "POST",
      headers,
      body,
      token: opts.token,
      timeoutMs: opts.timeoutMs ?? LLM_REQUEST_TIMEOUT_MS,
    }, (frame) => applyFrame(frame, summary, cb));
    statusCode = await stream.status;
    const reason = await stream.completed;
    return { summary, aborted: reason === "aborted", error: reason === "error" ? "连接中断" : undefined, status: statusCode };
  })();
  return {
    promise,
    completed: promise,
    abort: () => stream?.abort(),
  };
}

/** 服务端取消（abortSession → 硬中断，不转后台）。 */
export function cancelChat(sessionId: string, opts?: { token?: string }): Promise<{ aborted: boolean }> {
  return apiRequest<{ aborted: boolean }>("POST", "/api/chat/cancel", { sessionId }, {
    token: opts?.token,
    timeoutMs: 5000,
  }).then((r) => r.data).catch(() => ({ aborted: false }));
}

/** 规范中断：先取消服务端任务，等流自然结束，超时兜底断 socket。 */
export async function interruptChat(
  handle: ChatStreamHandle,
  sessionId: string,
  opts?: { token?: string; timeoutMs?: number },
): Promise<void> {
  await cancelChat(sessionId, opts);
  const timeoutMs = opts?.timeoutMs ?? 3000;
  await Promise.race([
    handle.completed.catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
  // 超时仍未结束才断 socket（此时服务端已被 cancel，不会走 durable pause）
  handle.abort();
}
