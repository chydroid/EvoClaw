// Core type definitions for AgentModelExecutor

import type { PersonaConfig } from "@evoclaw/core";
import { DEFAULT_LLM_REQUEST_TIMEOUT_MS } from "@evoclaw/core";

export interface ModelConfig {
  provider: "openai" | "anthropic" | "deepseek" | "local" | "custom";
  model: string;
  apiKey?: string;
  baseURL?: string;
  maxTokens: number;
  temperature: number;
  timeout: number;
  topP?: number;
  /** ReAct 循环最大迭代次数（默认 300，复杂任务可调高） */
  maxIterations?: number;
  /**
   * 子代理（subsession_ 前缀会话，含 MoA 各阶段）迭代预算上限。
   *
   * R21B 对齐 hermes `delegation.max_iterations`（commit d1e3afb569e）：此前子代理
   * 预算**硬编码** DEFAULT_CHILD_BUDGET，运营无法按任务长短调整——长委派任务撞
   * 固定 300 被中途截断，短任务又领到多余的轮次。设为正整数可覆盖；省略则沿用
   * DEFAULT_CHILD_BUDGET 默认（行为不变）。
   */
  childMaxIterations?: number;
  /** 单次 chat() 整体超时（毫秒），默认 0 = 禁用（靠 max_iterations 限制 + 用户中断）。
   * 对于需要长时间运行的编程任务，建议设为 0 或很大的值。 */
  chatTimeoutMs?: number;
}

export interface ProviderConfig extends ModelConfig {
  id: string;
  name: string;
  enabled: boolean;
  order: number;
  successCount?: number;
  failureCount?: number;
  lastError?: string;
  lastErrorType?: string;
  /** Ordered list of model names (first = highest priority, used as fallback cascade) */
  models?: string[];
}

export interface AgentExecutionResult {
  success: boolean;
  output: unknown;
  reasoning: string;
  tokensUsed: number;
  duration: number;
  toolCalls: Array<{ name: string; result: unknown }>;
  error?: string;
}

/**
 * 工具注册来源（P2 插件准入护栏）。
 * 非 `core` 来源在核心工具封存后默认不得覆盖同名核心工具。
 */
export type ToolSource = "core" | "plugin" | "extension" | "mcp";

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /**
   * Optional output schema (JSON Schema compatible) describing the shape of
   * the value returned by the tool handler. When present, the runtime
   * validates the tool's return value against this schema and surfaces
   * mismatches to the LLM as a tool error so it can retry / self-correct.
   *
   * Inspired by LangChain `Tool.args_schema` (input) and OpenAI function
   * calling's strict-mode result schema.
   */
  outputSchema?: import("./tool-types").ToolInputSchema;
}

export const DEFAULT_PERSONA: PersonaConfig = {
  name: "EvoClaw小助手",
  title: "您的专属EvoClaw智能助理",
  masterTerm: "主人",
  tone: "warm",
  introduction: "",
};

export const DEFAULT_MODEL_CONFIG: ModelConfig = {
  provider: "custom",
  model: "evoclaw-default",
  maxTokens: 4096,
  temperature: 0.3,
  // v32：旧默认 60000 虽为死配置（请求链走 provider.timeout），但它作为
  // ProviderConfig 的继承默认会冒充「显式值」绕过 reasoning floor，统一到 300s。
  timeout: DEFAULT_LLM_REQUEST_TIMEOUT_MS,
  // hermes 式软超时：预算到后存检查点 + 转后台续跑（enterDurablePause），
  // 不是失败式硬超时。旧默认 0（禁用）导致长任务从不主动早返回——HTTP 客户端
  // 只能干等任务真跑完（v7 压测实测 600~720s），最终被客户端超时误判。
  // 服务端可用 CHAT_TIMEOUT_MS=0 显式禁用。
  chatTimeoutMs: 360000,
};

// ── Task Status Tracker: real-time progress feedback for long-running tasks ──
export interface TaskStatus {
  phase: "thinking" | "tool_calling" | "generating" | "done" | "error" | "splitting" | "subtask_executing" | "resuming" | "waiting_approval" | "planning" | "reflecting";
  detail: string;
  progress: number; // 0-100
  updatedAt: number;
  subtaskIndex?: number;
  subtaskTotal?: number;
  subtaskLabel?: string;
}

export interface AgentProgressEvent {
  type: "status" | "tool_call" | "tool_result" | "llm_call" | "final" | "error" | "subtask_start" | "subtask_done" | "subtask_error" | "checkpoint_saved" | "task_resumed" | "approval_pending" | "token" | "budget_warning" | "rounds_warning" | "budget_exhausted" | "auto_continue" | "done"
    /** 模型推理原文流（2026-10-08）：reasoning_content / <think> 的增量下发 */
    | "reasoning"
    /**
     * 上下文用量实时上报（2026-11-06）。
     *
     * 用户反馈：「输入框下方正中间的上下文用量显示不正确也不及时」。
     * 根因：分子只在**流终结**（done 事件）时更新一次 —— 长任务跑 20 分钟，
     * 进度条全程停留在上一轮的旧值；且巨型 done 帧一旦在 TCP 分块边界处被
     * 打断，前端 SSE 解析整帧丢弃（事件名随 chunk 重置），数值从此不再更新。
     *
     * 现在**每次 LLM 调用结束后**立即上报本次实际发送的 prompt 词元数
     * （provider 回报的 usage）；网关 `else sendSSE(event.type, event)` 通用
     * 转发 → SSE `usage` 事件 → WebChatPage 即时刷新分子/进度条。
     * `promptTokens === 0` 表示本次调用 provider 未回报 usage，前端忽略。
     */
    | "usage"
    /** MCP 长时工具调用期间的进度更新（Hermes tool.progress 对齐） */
    | "tool_progress";
  phase?: TaskStatus["phase"];
  detail: string;
  progress?: number;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolResult?: string;
  toolError?: boolean;
  /** tool_progress 事件：本次工具调用 id（对齐 Hermes tool_call_id）。 */
  toolCallId?: string;
  /** tool_progress 事件：server 上报的原始进度值。 */
  toolProgress?: number;
  /** tool_progress 事件：server 上报的总量（无总量时为 undefined）。 */
  toolProgressTotal?: number;
  /** tool_progress 事件：0–100 百分比（无总量时为 undefined）。 */
  toolProgressPercent?: number;
  providerName?: string;
  round?: number;
  /** Accumulated reply content (sent for backward-compat with status events). */
  reply?: string;
  /**
   * Token-level delta: the new text fragment produced since the last event.
   * Sent with `type: "token"` events to enable incremental rendering on the
   * client without diffing the accumulated `reply`. Inspired by OpenAI's
   * ResponseTextDeltaEvent and LangChain's astream_events token deltas.
   */
  delta?: string;
  tokensUsed?: number;
  /**
   * 本次 LLM 调用的 prompt 词元数（= 当前会话上下文用量分子）——
   * provider usage 回报。仅 `type: "usage"` 事件携带。
   */
  promptTokens?: number;
  /**
   * 当前模型的上下文窗口（分母）。随 `type: "usage"` 事件提前下发，
   * 让前端在长任务执行过程中就能显示真实分母，而不必等到终态 done。
   * 与 done 里的 contextLimit 取自同一 resolver，数值一致。
   */
  contextLimit?: number;
  duration?: number;
  subtaskIndex?: number;
  subtaskTotal?: number;
  /**
   * 思考轨迹快照（截至本次事件的完整轨迹）。
   *
   * 用户诉求（2026-10-08）：思考过程要**实时可见**、完成后**完整保留**。
   * 前端据此在执行过程中逐步渲染，并在消息落盘时一并保存。
   */
  thinkingSteps?: import("./thinking-trace").ThinkingStep[];
  /**
   * 新一轮 LLM 输出的开始标记（2026-10-08）。
   *
   * 用户反馈：「输出框多次变化，下一个变化总是会冲掉上一个页面的内容」。
   * 根因：前端靠"新回复长度 < 旧内容一半"这种**猜测**来判断是否换轮，
   * 换轮时把旧内容塞进同一个气泡的折叠区 → 看起来就是被冲掉。
   *
   * 现在由后端在每轮首个 token 事件上显式声明 `roundIndex`，
   * 前端据此**新建气泡**，不再猜测。
   * 仅在「本轮确实产出了正文」时携带；纯工具调用轮不带（不产生空气泡）。
   */
  roundIndex?: number;
  /**
   * 模型推理原文增量（2026-10-08 增补）。
   *
   * 用户反馈：用小米模型时「展开执行过程只看到大量『正在生成回复...』，
   * 看不到大模型的思考和分析过程」。根因是推理内容（reasoning_content /
   * `<think>`）只被写进轨迹对象，**从未通过 progress 事件下发** ——
   * 落盘了不等于用户看得到。
   *
   * 现在每来一段推理就发一个 `type: "reasoning"` 事件：
   * - `reasoningDelta`：本次增量（几字符，前端逐字追加，出流式打字效果）
   * - `reasoningText`：本轮累积全文（前端可直接整体覆盖，便于纠偏）
   * - `roundIndex`：属于第几轮 LLM 调用
   */
  reasoningDelta?: string;
  /** 本轮推理累积全文 */
  reasoningText?: string;
}

export type AgentProgressCallback = (event: AgentProgressEvent) => void;

export interface AutoSplitConfig {
  complexity: "simple" | "medium" | "complex" | "very_complex";
  shouldAutoSplit: boolean;
  maxSubtasks: number;
}
