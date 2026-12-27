// Session persistence and compaction for AgentModelExecutor
// Extracted from agent-model-executor.ts for modularity

import * as fs from "fs";
import * as path from "path";
import type { MemoryEntry, MemorySearchQuery, MemorySearchResult, PluginManager } from "@evoclaw/core";
import { atomicWriteFileSync } from "@evoclaw/core";
import { estimateMessagesTokens } from "./error-classifier";
import { redactContent, redactMetadata } from "./transcript-redactor";
import type { CompactionManager, CompactionSummary } from "./compaction-manager";
import type { AgentLifecycleManager } from "./agent-lifecycle";
import type { SessionManager, SessionTurn } from "./session-manager";
import { shouldIdleCompact, idleFloorTokens, type IdleCompactionTracker } from "./idle-compaction";
import { anchoredContextTokens, type UsageAnchor } from "./usage-anchor";
import { takePreparedSummary, discardPreparedCompaction } from "./prepared-compaction";

/**
 * R11 GAP-1：usage anchor 会话注册表（module-level Map）。
 * llm-caller 捕获锚 → 此处存；needsCompaction / estimateRequestTokens 消费；
 * compactConversationHistory 压缩成功 → 清锚（前缀改写，指纹必然失配）。
 * 与 conversationHistory 同生命周期（内存态，进程重启自然失效回退估算）。
 */
const usageAnchors = new Map<string, UsageAnchor>();

/**
 * R11 GAP-4：落盘静默失败记账（hermes fail-closed 语义的最小对位）。
 *
 * hermes conversation_compression_checkpoint.py：压缩前 fail-closed 门——必需的
 * 预压缩 checkpoint 不可用时，压缩**拒绝执行**（BLOCKED_MISSING_PREREQUISITE），
 * 会话停下而不是无损上下文被压缩掉。
 *
 * EvoClaw 前提实证（与 hermes 的差异）：JSONL 持久层是 append-only（persistSessionTurn /
 * persistToolExecutionCheckpoint），压缩只重写内存 conversationHistory——天然就是
 * 「checkpoint 先于压缩存在」的架构。但三个 persist 函数的写入失败是**静默吞掉**
 * （只写 stderr）：落盘坏了 → 内存照常累积 → 压缩照常重写内存 → 未归档上下文
 * 真丢。这里用落盘失败计数做轻量门禁：persistSessionTurn / persistToolExecutionCheckpoint
 * 失败时按会话记账；compactConversationHistory 执行前发现「落盘已坏且从未成功
 * 恢复过」→ 拒绝压缩（fail-closed），宁可不压缩也不丢未归档上下文。stderr 里的
 * 修复提示给运维一条明确恢复路径（与 hermes _CHECKPOINT_REQUIRED_REMEDIATION 同语义）。
 */
const persistFailureCounts = new Map<string, number>();

/**
 * ★ R15：per-session 压缩单飞（hermes _acquire_compression_lease 的最小对位）。
 * idle 压缩与 overflow 压缩可交叠（compactConversationHistory 是 async）；
 * 在飞 promise 登记于此，后到者等待同一次结果，绝不双跑摘要。
 * 进程级 Map，重启自然清空（与 usage anchor 同生命周期）。
 */
const compactionInflight = new Map<string, Promise<boolean>>();

/** R15：超阈值但被跳过门（冷却/反抖）挡住时，按 (会话, 原因) 去重的阻塞警告。 */
const blockedWarnKeys = new Set<string>();

/** R15：压缩 LLM 调用独立时间预算（ms）。超时/截断 → 规则摘要回退（hermes idle watchdog 语义）。 */
const COMPACTION_SUMMARY_BUDGET_MS = 120_000;

/**
 * R15（hermes `_warn_context_overflow_blocked` 去重语义）：超阈值但压缩被
 * 跳过门（失败冷却 / 连续无效反抖）挡住时，按会话去重警告——阻塞期每会话
 * 只报一次，避免逐轮刷日志；压缩成功（或会话重置）后清 key，下次阻塞再报。
 */
export function warnBlockedOverThreshold(sessionId: string): void {
  if (blockedWarnKeys.has(sessionId)) return;
  blockedWarnKeys.add(sessionId);
  process.stderr.write(
    `[SessionPersistence] Session "${sessionId}" is over the compaction threshold but compaction is currently blocked ` +
    `(summary-failure cooldown or repeated ineffective compaction). Context will keep growing; ` +
    `start a new session or fix the summarizer/provider path to unblock auto-compaction.\n`,
  );
}

/** 压缩成功 → 清除该会话的阻塞警告去重 key（hermes：回落窗口下 re-arm）。 */
export function clearCompactionBlockedWarning(sessionId: string): void {
  blockedWarnKeys.delete(sessionId);
}

/**
 * R15：压缩摘要 LLM 调用的统一执行（时间预算 + 截断/失败结果归一）。
 * 优先用 `llmSummarizerOutcome`（携带 finish_reason），否则回退 `llmSummarizer`。
 * `Promise.race` 超时不取消底层调用（JS 无 AbortController 透传契约），
 * 但结果已不再被采用——语义对齐 hermes「超时即放弃该摘要，走确定性回退」。
 */
async function runLlmSummaryWithBudget(
  deps: SessionPersistenceDeps,
  prompt: string,
): Promise<{ text: string; truncated?: boolean; failed?: boolean; error?: string }> {
  const invoke: (p: string) => Promise<{ text: string; truncated?: boolean }> =
    deps.llmSummarizerOutcome ??
    (async (p: string) => {
      const text = await deps.llmSummarizer!(p);
      return { text };
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      invoke(prompt),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`compaction summary budget exceeded (${COMPACTION_SUMMARY_BUDGET_MS}ms)`)),
          COMPACTION_SUMMARY_BUDGET_MS,
        );
      }),
    ]);
    return { text: result.text ?? "", truncated: result.truncated === true };
  } catch (err) {
    return { text: "", failed: true, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}


function recordPersistFailure(sessionId: string): void {
  persistFailureCounts.set(sessionId, (persistFailureCounts.get(sessionId) ?? 0) + 1);
}

export function getUsageAnchorRegistry(): {
  get(sessionId: string): UsageAnchor | undefined;
  set(sessionId: string, anchor: UsageAnchor | null): void;
  clear(sessionId: string): void;
  clearAll(): void;
} {
  return {
    get: (sessionId) => usageAnchors.get(sessionId),
    set: (sessionId, anchor) => {
      if (anchor) usageAnchors.set(sessionId, anchor);
      else usageAnchors.delete(sessionId);
    },
    clear: (sessionId) => usageAnchors.delete(sessionId),
    clearAll: () => usageAnchors.clear(),
  };
}

/** Conversation history entry type */
export interface SessionHistoryEntry {
  role: string;
  content: string | null;
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  name?: string;
}

/** Memory hub interface for session persistence */
export interface SessionMemoryHub {
  getLongTerm(): {
    store(entry: MemoryEntry): Promise<MemoryEntry>;
    search(query: MemorySearchQuery): Promise<MemorySearchResult[]>;
  };
}

/** Dependencies needed by session persistence functions */
export interface SessionPersistenceDeps {
  sessionDataDir: string;
  sessionPersistenceEnabled: boolean;
  autoCompactionEnabled: boolean;
  compactionTokenThreshold: number;
  conversationHistory: Map<string, Array<SessionHistoryEntry>>;
  compactionManager: CompactionManager | null;
  lifecycleManager: AgentLifecycleManager | null;
  sessionManager: SessionManager | null;
  memoryHub: SessionMemoryHub | null;
  /**
   * LLM 摘要生成器（可选）。
   * 对标 Hermes ContextCompressor._generate_summary：用辅助 LLM 生成结构化摘要，
   * 而非规则提取。定义 buildLLMSummaryPrompt 但此前从未调用（死代码），现接入活路径。
   * 调用方传入 (prompt) => Promise<string>，compactConversationHistory 在
   * compactionManager 可用时优先使用 LLM 摘要，失败则回退规则提取。
   */
  llmSummarizer?: (prompt: string) => Promise<string>;
  /**
   * ★ R15（hermes `5a501e5` finish_reason 守卫 + compression_deadline）：
   * 摘要 LLM 调用的**完整结果**生成器（可选，优先级高于 llmSummarizer）。
   * 返回 `{ text, truncated }`：`truncated=true` 表示 finish_reason==="length"
   * （max_tokens 截断）——截断摘要入库会静默劣化恢复上下文（hermes 将其视为
   * 硬失败），调用方据此走规则摘要回退 + 失败记账。
   * 由 agent-model-executor 构造（读 callLLMOnce 的 truncatedByLength）。
   */
  llmSummarizerOutcome?: (prompt: string) => Promise<{ text: string; truncated?: boolean }>;
  /**
   * 空闲触发压缩阈值（秒）。0/未设置 = 关闭（默认）。
   * 对标 hermes `compression.idle_compact_after_seconds` 的 opt-in 语义。
   */
  idleCompactAfterSeconds?: number;
  /** 空闲触发压缩的会话级活动/产出追踪器。 */
  idleCompactionTracker?: import("./idle-compaction").IdleCompactionTracker;
  /**
   * R11 GAP-23：todo 快照提供器（压缩后重注入）。
   * 对标 hermes _fold_todo_snapshot：返回 formatForInjection() 渲染的活跃
   * todo 列表（无活跃项 → null 不注入）。TodoStore 实例在工具层
   * （apps/server tools/todo-tools.ts），packages/agent 经此回调解耦。
   */
  todoSnapshotProvider?: (sessionId: string) => string | null;
  /**
   * ★ 2026-11-23 P2 接线：插件管理器。compactConversationHistory 在压缩前后
   *   分别派发 before_compaction / after_compaction 钩子（Memory Enhancer
   *   借此在压缩前落盘会话洞察）。未提供则零开销（此前零派发点）。
   */
  pluginManager?: PluginManager | null;
  /** 压缩触发原因（钩子载荷）：auto=token 超限，manual=斜杠命令，byte_guard=字节守卫。 */
  compactionReason?: "auto" | "manual" | "overflow" | "byte_guard";
  /**
   * R23K：会话所属 agentId 解析器（可选）。SessionManager 树（sessions/<agentId>/<sid>）
   * 的写入端用它把轮次归属到真实 agent（ACP/路由 agent 如 "acp-agent"）——
   * 此前 persistEarlyReturn 硬编码 "default"，与 chat() 入口按 context.agentId
   * 写 user 轮的路径写进**两棵不同的树**，重启后按真实 agentId 重载看不到。
   * 未提供时回落 "default"（既有行为不变）。
   */
  agentIdForSession?: (sessionId: string) => string;
}

/** Compute the file path for a session's JSONL persistence file */
export function sessionFilePath(deps: SessionPersistenceDeps, sessionId: string): string {
  if (!fs.existsSync(deps.sessionDataDir)) {
    fs.mkdirSync(deps.sessionDataDir, { recursive: true });
  }
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const filePath = path.join(deps.sessionDataDir, `${safeId}.jsonl`);
  if (!path.resolve(filePath).startsWith(path.resolve(deps.sessionDataDir))) {
    throw new Error("Invalid session ID: path traversal detected");
  }
  return filePath;
}

/**
 * ★ R29（A7）：删除会话时同步清理扁平 JSONL 遗留文件。
 * 旧 deleteSession 只删 sessions/<agentId>/<sid>/ 目录；扁平布局
 * sessions/<sid>.jsonl 残留，loadSessionHistory 会把它当作同一 sessionId
 * 的历史重新读出（用户删会话后旧对话/工具调用复活）。这里按与写入端
 * sessionFilePath 完全一致的 safeId 规则定位，且只允许删除 sessionsDir
 * 直属文件（不递归、不跟随子目录）；找不到文件是正常情况。
 */
export function deleteFlatSessionTranscript(sessionDataDir: string, sessionId: string): void {
  try {
    const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const filePath = path.join(sessionDataDir, `${safeId}.jsonl`);
    const root = path.resolve(sessionDataDir);
    if (path.dirname(path.resolve(filePath)) !== root) return;
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return;
    fs.unlinkSync(filePath);
  } catch (err) {
    process.stderr.write(`[SessionPersistence] Failed to remove flat transcript for "${sessionId}": ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

/** Persist a single conversation turn to the session file */
export function persistSessionTurn(
  deps: SessionPersistenceDeps,
  sessionId: string,
  role: string,
  content: string | null,
  metadata?: Record<string, unknown>,
): void {
  if (!deps.sessionPersistenceEnabled) return;
  try {
    const filePath = sessionFilePath(deps, sessionId);
    // fix-3: 保留 tool_calls / tool_call_id / name 字段，支持工具消息持久化
    // 安全：落盘前脱敏，防止授权码/密码/token 明文写入 session JSONL
    const entry = JSON.stringify({
      role,
      content: redactContent(content),
      timestamp: new Date().toISOString(),
      ...(redactMetadata(metadata) || {}),
    });
    fs.appendFileSync(filePath, entry + "\n", "utf-8");
    // R11 GAP-4：落盘成功 → 清本会话失败计数（恢复后压缩门自动重新放行）。
    persistFailureCounts.delete(sessionId);
  } catch (err) {
    recordPersistFailure(sessionId);
    process.stderr.write(`[SessionPersistence] Failed to persist session turn: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

// ── fix-3: 工具执行增量持久化（防止崩溃丢失进度） ──

/**
 * 工具执行检查点持久化选项
 */
export interface ToolCheckpointMetadata {
  /** 工具调用 ID */
  tool_call_id?: string;
  /** 工具名称 */
  name?: string;
  /** assistant 消息的 tool_calls 数组 */
  tool_calls?: SessionHistoryEntry["tool_calls"];
  /** token 使用量 */
  tokensUsed?: number;
  /** 当前工具执行轮次 */
  round?: number;
}

/**
 * 持久化工具执行检查点。
 *
 * 在每个工具执行轮次后调用，将 assistant 消息（含 tool_calls）和工具响应消息
 * 追加到 session JSONL 文件。这样即使进程崩溃，下次启动时可通过 loadSessionHistory
 * 恢复到最后一个检查点，避免丢失已完成的工具执行进度。
 *
 * 借鉴 hermes-agent 的增量 session 持久化（每个工具结果后刷盘）。
 *
 * @param role 消息角色（assistant/tool）
 * @param content 消息内容
 * @param metadata 工具相关元数据
 */
export function persistToolExecutionCheckpoint(
  deps: SessionPersistenceDeps,
  sessionId: string,
  role: string,
  content: string | null,
  metadata?: ToolCheckpointMetadata,
): void {
  if (!deps.sessionPersistenceEnabled) return;
  try {
    const filePath = sessionFilePath(deps, sessionId);
    // 安全：工具调用参数（含 password/授权码）落盘前脱敏
    const entry = JSON.stringify({
      role,
      content: redactContent(content),
      timestamp: new Date().toISOString(),
      ...(redactMetadata(metadata) || {}),
    });
    fs.appendFileSync(filePath, entry + "\n", "utf-8");
    persistFailureCounts.delete(sessionId); // GAP-4：落盘恢复 → 清失败计数
  } catch (err) {
    recordPersistFailure(sessionId);
    process.stderr.write(`[SessionPersistence] Failed to persist tool checkpoint: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

/**
 * ★ Q1（2026-12-24 审计）：/reset 的「持久层」清空——仅删内存 Map 不够。
 * chatInner 每轮先 reloadSessionHistory 从 transcript 重载，磁盘不清则旧上下文
 * 下一轮原样复活。这里清空 SessionManager transcript（rewrite 空数组）并登记
 * 一次性标记，让 /reset 当轮的 persistEarlyReturn 不再把旧回复拼回历史。
 */
export function clearSessionContext(deps: SessionPersistenceDeps, sessionId: string): void {
  if (!sessionId) return;
  deps.conversationHistory.delete(sessionId);
  resetPurgedSessions.add(sessionId);
  // R45（对标 hermes usage_anchor.set_usage_anchor(None)）：会话重置后旧锚指向已删
  // 历史，若不清理会使下次 needsCompaction 白算一次指纹；预压缩候选也属旧会话。
  getUsageAnchorRegistry().clear(sessionId);
  discardPreparedCompaction(sessionId);
  if (!deps.sessionManager) return;
  try {
    const agentId = deps.agentIdForSession?.(sessionId) ?? "default";
    deps.sessionManager.getOrCreateSession(agentId, sessionId);
    deps.sessionManager.rewriteTranscript(agentId, sessionId, []);
  } catch (err) {
    process.stderr.write(`[SessionPersistence] clearSessionContext failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }
  // 旧 JSONL 同样清空（loadSessionHistory 是 todo 水合等恢复路径的来源）。
  try {
    if (deps.sessionPersistenceEnabled) atomicWriteFileSync(sessionFilePath(deps, sessionId), "");
  } catch (err) {
    process.stderr.write(`[SessionPersistence] clearSessionContext JSONL failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

/** Q1：本进程内 /reset 后、下一条用户消息前的会话（persistEarlyReturn 跳过旧上下文拼接）。 */
const resetPurgedSessions = new Set<string>();

/** Persist a conversation turn for early-return paths (skill install, config query, etc.) */
export function persistEarlyReturn(
  deps: SessionPersistenceDeps,
  sessionId: string,
  userMessage: string,
  assistantReply: string,
): void {
  if (!sessionId || !assistantReply) return;
  // ★ Q1：/reset 当轮的早返回只记这一对问答，不得把已清除的旧上下文拼回内存/磁盘历史。
  if (resetPurgedSessions.delete(sessionId)) {
    if (deps.sessionManager) {
      try {
        const agentId = deps.agentIdForSession?.(sessionId) ?? "default";
        deps.sessionManager.getOrCreateSession(agentId, sessionId);
        deps.sessionManager.appendTurn(agentId, sessionId, { turnIndex: 0, role: "assistant", content: assistantReply, timestamp: new Date().toISOString() });
      } catch (err) {
        process.stderr.write(`[SessionPersistence] persistEarlyReturn (reset) SessionManager failed: ${err}\n`);
      }
    }
    if (deps.sessionPersistenceEnabled) {
      try {
        const line = JSON.stringify({ role: "assistant", content: redactContent(assistantReply), timestamp: new Date().toISOString() }) + "\n";
        atomicWriteFileSync(sessionFilePath(deps, sessionId), line);
      } catch (err) {
        process.stderr.write(`[SessionPersistence] reset JSONL rewrite failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    deps.conversationHistory.set(sessionId, [{ role: "assistant", content: assistantReply }]);
    return;
  }
  // Persist via SessionManager (primary)
  // Note: user turn was already persisted at chat() entry, so only persist assistant turn
  if (deps.sessionManager) {
    try {
      // R23K：按会话真实 agentId 归属（此前硬编码 "default"，非 default agent
      // 的早返回轮次写错树；未装配解析器时保持 "default" 旧行为）
      const agentId = deps.agentIdForSession?.(sessionId) ?? "default";
      deps.sessionManager.getOrCreateSession(agentId, sessionId);
      deps.sessionManager.appendTurn(agentId, sessionId, {
        turnIndex: 0, role: "assistant", content: assistantReply, timestamp: new Date().toISOString(),
      });
    } catch (err) {
      process.stderr.write(`[SessionPersistence] persistEarlyReturn SessionManager failed: ${err}\n`);
    }
  }
  // Also persist via legacy file-based method (assistant only — user was persisted early)
  persistSessionTurn(deps, sessionId, "assistant", assistantReply);
  // Update in-memory conversation history
  const history = deps.conversationHistory.get(sessionId) || [];
  history.push({ role: "user", content: userMessage });
  history.push({ role: "assistant", content: assistantReply });
  deps.conversationHistory.set(sessionId, history);
}

/** Load session history from the JSONL persistence file */
export function loadSessionHistory(
  deps: SessionPersistenceDeps,
  sessionId: string,
): Array<{ role: string; content: string | null }> {
  if (!deps.sessionPersistenceEnabled) return [];
  try {
    const filePath = sessionFilePath(deps, sessionId);
    if (!fs.existsSync(filePath)) return [];
    const data = fs.readFileSync(filePath, "utf-8");
    const lines = data.split("\n").filter((l) => l.trim());
    return lines.map((line) => {
      try {
        const entry = JSON.parse(line);
        // fix-3: 保留 tool_calls / tool_call_id / name 字段，
        // 使崩溃恢复后能重建完整的工具调用序列。
        // 注意：返回类型声明为 { role, content } 但实际包含额外字段，
        // 调用方（如 closeInterruptedToolSequence）通过 SessionHistoryEntry 访问。
        return {
          role: entry.role,
          content: entry.content,
          ...(entry.tool_calls ? { tool_calls: entry.tool_calls } : {}),
          ...(entry.tool_call_id ? { tool_call_id: entry.tool_call_id } : {}),
          ...(entry.name ? { name: entry.name } : {}),
        };
      } catch {
        return null; // skip malformed JSON lines in session history
      }
    }).filter((entry): entry is { role: string; content: string | null } => entry !== null);
  } catch (err) {
    process.stderr.write(`[SessionPersistence] Failed to load session history: ${err instanceof Error ? err.message : String(err)}\n`);
    return [];
  }
}

// ── fix-2: 中断后孤儿 tool_call 清理（对齐 hermes close_interrupted_tool_sequence） ──

/**
 * 检测并修复中断的 tool_call 序列。
 *
 * 当 LLM 流式响应中途中断（网络错误/超时/用户 abort）时，assistant 消息可能
 * 包含 tool_calls 但没有对应的 tool response 消息跟随。下一轮发送给 provider
 * 时会返回 400 错误："messages must end with a tool message after a tool_call"。
 *
 * 此函数扫描历史末尾的 assistant 消息，如果发现 tool_calls 缺失对应的 tool
 * response，则追加合成的 tool 消息（content 标注中断），使序列闭合。
 *
 * 等价于 hermes-agent 的 close_interrupted_tool_sequence。
 *
 * @returns 追加的合成消息数量（0 表示无需修复）
 */
export function closeInterruptedToolSequence(
  deps: SessionPersistenceDeps,
  sessionId: string,
): number {
  const history = deps.conversationHistory.get(sessionId);
  if (!history || history.length === 0) return 0;

  // 找到最后一条 assistant 消息（可能带 tool_calls）
  let lastAssistantIdx = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
    // 如果遇到 user 消息，说明序列已闭合（user 发了新消息），无需修复
    if (history[i].role === "user") return 0;
  }
  if (lastAssistantIdx === -1) return 0;

  const lastAssistant = history[lastAssistantIdx];
  const toolCalls = lastAssistant.tool_calls;
  if (!toolCalls || toolCalls.length === 0) return 0;

  // 收集该 assistant 消息之后所有 tool response 的 tool_call_id
  const respondedIds = new Set<string>();
  for (let i = lastAssistantIdx + 1; i < history.length; i++) {
    const entry = history[i];
    if (entry.role === "tool" && entry.tool_call_id) {
      respondedIds.add(entry.tool_call_id);
    }
  }

  // 找出缺失 response 的 tool_call
  const orphanCalls = toolCalls.filter((tc) => !respondedIds.has(tc.id));
  if (orphanCalls.length === 0) return 0;

  // 追加合成 tool response 消息使序列闭合
  const syntheticMessages: SessionHistoryEntry[] = orphanCalls.map((tc) => ({
    role: "tool",
    tool_call_id: tc.id,
    name: tc.function?.name || "unknown",
    content: JSON.stringify({
      error: "interrupted",
      reason: "Tool call was interrupted before completion (stream aborted or timed out).",
      timestamp: Date.now(),
    }),
  }));

  history.push(...syntheticMessages);

  process.stderr.write(
    `[SessionPersistence] Closed ${syntheticMessages.length} interrupted tool_call(s) for session "${sessionId}"\n`,
  );

  return syntheticMessages.length;
}

/** Check if a session's conversation history needs compaction */
export function needsCompaction(
  deps: SessionPersistenceDeps,
  sessionId: string,
  systemPrompt: string,
  maxTokens: number,
): boolean {
  if (!deps.autoCompactionEnabled) return false;
  const history = deps.conversationHistory.get(sessionId) || [];
  // R11 GAP-1（usage anchor）：provider 真实 prompt_tokens 优先——锚绑定已计价
  // 前缀时用「锚 + delta 粗估」替代全量 chars×0.25（CJK 低估可达 2×）。
  // 锚缺失/失配（压缩、剪枝改写过前缀）→ fail-closed 回退旧估算路径。
  const usageAnchor = getUsageAnchorRegistry().get(sessionId);
  if (usageAnchor) {
    // 锚值 = 完整请求 promptTokens（sys/skills/tail/tools/当前 user 全含），
    // 不再另加 systemTokens（重复计）。delta（锚后追加的轮次）内部粗估。
    // fail-closed：指纹失配 → null → 走下方旧全量估算。
    const anchored = anchoredContextTokens(history, usageAnchor);
    if (anchored !== null) {
      return anchored > deps.compactionTokenThreshold;
    }
  }
  const systemTokens = estimateMessagesTokens([{ role: "system", content: systemPrompt }]);
  const historyTokens = estimateMessagesTokens(history.map((h) => ({ role: h.role, content: h.content })));
  const totalTokens = systemTokens + historyTokens;
  return totalTokens > deps.compactionTokenThreshold;
}

/**
 * R11 GAP-2（prepared compaction）：与 needsCompaction 同口径的 token 探针
 * （锚优先，回退 chars×0.25 全量估算），供预压缩频带判定消费。
 * 非负数；异常归 0（预压缩侧把 ≤0 视为「不准备」）。
 */
export function needsCompactionProbe(
  deps: SessionPersistenceDeps,
  sessionId: string,
  systemPrompt: string,
): number {
  try {
    const history = deps.conversationHistory.get(sessionId) || [];
    const usageAnchor = getUsageAnchorRegistry().get(sessionId);
    if (usageAnchor) {
      const anchored = anchoredContextTokens(history, usageAnchor);
      if (anchored !== null) return anchored;
    }
    const systemTokens = estimateMessagesTokens([{ role: "system", content: systemPrompt }]);
    const historyTokens = estimateMessagesTokens(history.map((h) => ({ role: h.role, content: h.content })));
    return systemTokens + historyTokens;
  } catch {
    return 0;
  }
}

/**
 * Compact conversation history by summarizing older turns and keeping recent ones.
 * ★ F2：返回是否真的提交压缩，供 idle 路径记账与回报（拒绝/跳过时不得虚报「已压缩」）。
 */
export async function compactConversationHistory(
  deps: SessionPersistenceDeps,
  sessionId: string,
  keepRecentTurns: number = 3,
): Promise<boolean> {
  const history = deps.conversationHistory.get(sessionId);
  if (!history || history.length <= keepRecentTurns * 2) return false;

  // ★ R15（hermes _acquire_compression_lease 最小对位）：per-session 单飞。
  // idle 压缩（maybeIdleCompact）与 overflow 压缩（fix-1 恢复路径）可交叠
  // （compactConversationHistory 是 async，无 in-flight 标记）→ 双跑摘要。
  // 在飞时等待同一次结果（对齐 prepared-compaction 的单飞模式）；绝不双跑。
  {
    const inflight = compactionInflight.get(sessionId);
    if (inflight) {
      await inflight.catch(() => { /* 前次结果已定（成/败都不影响本次判定依据：history） */ });
      return false; // 前次刚压缩完或仍在跑 → 本轮不重复；下轮再判
    }
  }

  // ── R15（hermes #101889 + D2 去重警告）：跳过门 ──
  // 连续无效压缩（<10%×2）或摘要失败冷却期内 → 不再重烧 LLM 摘要；
  // 超阈值但被挡时按会话去重警告（阻塞期只报一次），运维可看到「卡在哪」。
  // 此前自动路径零记账零跳过门——坏摘要 provider/坏 transcript 时逐轮重烧 LLM 摘要。
  if (deps.compactionManager?.shouldSkipCompaction(sessionId)) {
    warnBlockedOverThreshold(sessionId);
    return false;
  }

  // 单飞登记：本次压缩的 promise 挂到会话上（等待方共享同一次结果）。
  const compactionPromise = runCompactionBody(deps, sessionId, keepRecentTurns);
  compactionInflight.set(sessionId, compactionPromise);
  try {
    return await compactionPromise;
  } finally {
    compactionInflight.delete(sessionId);
  }
}

/**
 * R15（hermes conversation_compression_telemetry 最小对位）：每次压缩**尝试**
 * 一行内容无关 JSON 遥测（outcome/method/tokens 前后值——不含摘要正文，
 * 与 hermes "refused candidates strip effect fields / 无敏感内容" 同纪律）。
 * 用途：阈值调优、证明压缩确实回收了 token（P0 缓存审计同款取证需求）、
 * 定位「超阈值但反复被挡」的会话。单行 stdout，便于 `grep` 与离线聚合。
 */
export function emitCompactionAttemptRecord(record: {
  sessionId: string;
  trigger: string;
  outcome: "committed" | "refused_would_grow" | "skipped_blocked" | "failed";
  method: "prepared" | "llm" | "rule" | string;
  tokensBefore?: number;
  tokensAfter?: number;
  durationMs?: number;
}): void {
  const line = {
    event: "compaction_attempt",
    sessionId: record.sessionId,
    trigger: record.trigger,
    outcome: record.outcome,
    method: record.method,
    ...(typeof record.tokensBefore === "number" ? { tokens_before: record.tokensBefore } : {}),
    ...(typeof record.tokensAfter === "number" ? { tokens_after: record.tokensAfter } : {}),
    ...(typeof record.durationMs === "number" ? { duration_ms: record.durationMs } : {}),
    ts: new Date().toISOString(),
  };
  process.stdout.write(JSON.stringify(line) + "\n");
}

/**
 * R15：压缩主体（原 compactConversationHistory 的正文，供单飞包装调用）。
 */
async function runCompactionBody(
  deps: SessionPersistenceDeps,
  sessionId: string,
  keepRecentTurns: number,
): Promise<boolean> {
  const history = deps.conversationHistory.get(sessionId) || [];
  if (history.length <= keepRecentTurns * 2) return false;

  // ── R11 GAP-4：压缩前 fail-closed 门（对标 hermes conversation_compression_checkpoint）──
  // 持久层静默失败未恢复（会话有落盘失败记录且此后无一次成功落盘）→ 拒绝压缩：
  // 压缩重写内存 history，未归档进 JSONL 的上下文会真丢。宁可不压缩（下轮重试
  // 触发同样的拒绝，运维看 stderr 修复），也不丢未归档上下文。
  const persistFailures = persistFailureCounts.get(sessionId) ?? 0;
  if (persistFailures > 0) {
    process.stderr.write(
      `[SessionPersistence] Compaction BLOCKED for session "${sessionId}": ${persistFailures} persist failure(s) since last successful write. ` +
      `Fix the persistence path (disk full / permissions / path), then the gate clears on the next successful append.\n`,
    );
    return false;
  }

  // ── R11 GAP-2：取用预压缩摘要（若窗口仍一致）。命中 → 跳过同步 LLM 摘要
  // 调用（首 token 延迟的来源）；失配/无候选 → 照常内联（fail-closed）。
  // ★ R29（C9）：必须在切分前取用——命中时用候选覆盖边界（而非固定尾 6 条）
  // 切分，否则准备后纯追加的新回合落在「摘要未覆盖、tail 未保留」的空洞里被静默丢弃。
  const prepared = takePreparedSummary(sessionId, history);
  const tailStart = prepared
    ? prepared.coveredCount // 摘要恰好覆盖 [0, coveredCount)；其余必须原样留尾（C9）
    : history.length - keepRecentTurns * 2;
  const recentEntries = history.slice(tailStart);
  const olderEntries = history.slice(0, tailStart);

  // ★ F1（2026-12-23 审计）：before_compaction / 长期记忆落盘 / compacted 生命周期
  //   事件统一推迟到防膨胀提交门之后（见本函数末尾）——此前守卫拒绝提交
  //   （history 原样保留）时这些副作用已经发生，对外谎报「已压缩」。

  // Use CompactionManager if available for richer summary with successor transcripts
  let summary = "";
  let successorId = sessionId;
  let memoryCompaction: CompactionSummary | undefined;
  /** R15 遥测：本次摘要方法（prepared 命中 / llm 成功 / rule 回退）。 */
  let summaryMethod: "prepared" | "llm" | "rule" = "rule";
  // ── R11 GAP-2：预压缩摘要已在切分前取用（见上方 prepared）；命中则跳过同步 LLM 摘要。
  if (deps.compactionManager) {
    const olderTurnData = olderEntries.map((e) => ({ role: e.role, content: e.content }));

    // ── LLM 摘要（优先）──
    // 对标 Hermes ContextCompressor._generate_summary：用辅助 LLM 生成结构化摘要。
    // buildLLMSummaryPrompt 此前是死代码（定义但从未调用），现接入活路径。
    // LLM 调用失败时回退规则提取（buildSummary），保证不中断压缩流程。
    // ★ R15（hermes compression_deadline + record_timeout_failure + finish_reason 守卫）：
    //   1. 压缩 LLM 调用带独立时间预算（默认 120s，可配）——压缩自身不能挂死用户
    //      回合（hermes idle watchdog 语义的最小对位；超时 → 规则摘要回退）。
    //   2. finish_reason==="length"（截断摘要）视为失败：截断入库会静默劣化恢复
    //      上下文（hermes _summary 的 length 硬失败语义），走同样的回退。
    //   3. 失败/截断均 recordSummaryFailure("transient") 记账——此前自动路径
    //      零记账（只有 idle 路径调用），坏 transcript/坏摘要 provider 时逐轮
    //      重烧 LLM 摘要（hermes #101889 成本放大器）。
    let compaction = deps.compactionManager.buildSummary(sessionId, olderTurnData);
    if (prepared) {
      // GAP-2：预压缩摘要直接替换（后台 pass 已用同一 buildLLMSummaryPrompt 生成）
      compaction = {
        ...compaction,
        summary: prepared.summary,
      };
      summaryMethod = "prepared";
      process.stdout.write(`[SessionPersistence] Used prepared compaction summary for session "${sessionId}" (spliced, no inline LLM call)\n`);
    } else if (deps.llmSummarizerOutcome || deps.llmSummarizer) {
      const priorSummary = typeof deps.compactionManager.getCompactionChain === "function"
        ? deps.compactionManager.getCompactionChain(sessionId).at(-1)?.summary
        : undefined;
      const llmPrompt = deps.compactionManager.buildLLMSummaryPrompt(olderTurnData, priorSummary);
      const outcome = await runLlmSummaryWithBudget(deps, llmPrompt);
      if (outcome.truncated) {
        // ★ R15：max_tokens 截断的摘要不入库（质量骤降且用户无感知）。
        deps.compactionManager.recordSummaryFailure("transient", sessionId);
        process.stderr.write(`[SessionPersistence] LLM summary truncated (finish_reason=length) — falling back to rule-based, 30s cooldown armed\n`);
      } else if (outcome.failed) {
        deps.compactionManager.recordSummaryFailure("transient", sessionId);
        process.stderr.write(`[SessionPersistence] LLM summarizer failed (${outcome.error ?? "timeout"}), falling back to rule-based: cooldown armed\n`);
      } else if (outcome.text && outcome.text.trim()) {
        compaction = {
          ...compaction,
          summary: outcome.text.trim(),
        };
        summaryMethod = "llm";
      } else {
        // 空摘要视同失败（hermes：空结果不提交）
        deps.compactionManager.recordSummaryFailure("transient", sessionId);
        process.stderr.write(`[SessionPersistence] LLM summarizer returned empty — falling back to rule-based: cooldown armed\n`);
      }
    }

    summary = deps.compactionManager.buildSuccessorPrompt(compaction);
    successorId = compaction.successorSessionId;
    // ★ F1：内存条目留到提交后才落盘；此处只暂存（buildSummary 的副作用是链记录，
    //   守卫拒绝时不会有记忆/生命周期副作用）。
    memoryCompaction = compaction;
  } else {
    // Fallback to simple compaction
    if (prepared) {
      // GAP-2：预压缩摘要命中（无 compactionManager 的路径）
      summary = prepared.summary;
      summaryMethod = "prepared";
      process.stdout.write(`[SessionPersistence] Used prepared compaction summary for session "${sessionId}" (spliced, no inline LLM call)\n`);
    } else {
      const userMessages = olderEntries
        .filter((e) => e.role === "user" && e.content)
        .map((e) => e.content as string);
      const assistantMessages = olderEntries
        .filter((e) => e.role === "assistant" && e.content)
        .map((e) => e.content as string);
      if (userMessages.length > 0 || assistantMessages.length > 0) {
        // ★ R29（C11）：无 compactionManager 的回退路径同样逐字复制对话原文，
        // 先脱敏再截断（与 buildSummary 同纪律），凭据不进 successor prompt。
        const safeUser = userMessages.map((m) => (redactContent(m) ?? "").slice(0, 80));
        const safeAssistant = assistantMessages.map((m) => (redactContent(m) ?? "").slice(0, 80));
        summary = `[Compacted ${olderEntries.length} turns. `;
        if (safeUser.length > 0) {
          summary += `User discussed: ${safeUser.join("; ")}. `;
        }
        if (safeAssistant.length > 0) {
          summary += `Assistant covered: ${safeAssistant.join("; ")}.`;
        }
        summary += "]";
      }
    }
  }

  const compacted: Array<{ role: string; content: string | null }> = [
    { role: "system", content: summary || "[Previous conversation has been compacted.]" },
    ...recentEntries,
  ];

  // ── R15（hermes _ensure_compressed_keeps_last_assistant_reply / reply_anchor #118900）──
  // 用户刚读到的那条 assistant 回复若被折进摘要区（keepRecentTurns 配小 /
  // 尾部全 scaffolding 时），按时间序拉回（摘要之后、recent 段之前）——
  // 纯移动不重写正文。此前 CompactionManager.ensureLastAssistantMessageInTail
  // 全仓零调用（死码；语义取 hermes reply_anchor 的最小对位：EvoClaw 压缩是
  // 摘要式 + P0-9 整轮布局，无 tool_call_id 复用歧义，无需 hermes 的
  // twin/neighbor 扫描；带 tool_calls 的行不拉回——孤儿 tool_calls 会 400）。
  if (deps.compactionManager && olderEntries.length > 0) {
    const lastVisibleAssistant = [...olderEntries]
      .reverse()
      .find(
        (e) =>
          e.role === "assistant" &&
          typeof e.content === "string" &&
          e.content.trim().length > 0 &&
          !("tool_calls" in e && (e as { tool_calls?: unknown }).tool_calls),
      );
    if (lastVisibleAssistant) {
      const alreadyInTail = compacted.some(
        (m) => m.role === "assistant" && m.content === lastVisibleAssistant.content,
      );
      if (!alreadyInTail) {
        compacted.splice(1, 0, { role: "assistant", content: lastVisibleAssistant.content });
        process.stdout.write(`[SessionPersistence] Re-anchored last assistant reply into compaction tail for session "${sessionId}"\n`);
      }
    }
  }

  // ── fix-5: 确保压缩后的历史以 user turn 结束（对齐 hermes _ensure_compressed_has_user_turn） ──
  // 如果压缩后历史末尾不是 user 消息，LLM 可能没有明确的"用户请求"可响应，
  // 导致生成不相关或困惑的回复。此函数检查末尾并在必要时追加合成 user 消息。
  if (compacted.length > 0) {
    const lastEntry = compacted[compacted.length - 1];
    if (lastEntry.role !== "user") {
      compacted.push({
        role: "user",
        // ★ R28：旧文案「Please continue from where we left off based on the
        // summary above」会把摘要里的历史 pending 项激活成当前任务（弱模型
        // 重做已完成任务）。hermes 语义：压缩交接本身不是活跃回合；这里只
        // 放一个惰性占位行保住 user/assistant 交替，真正的当前请求由后续
        // 用户消息提供（摘要前缀已声明「其后无用户消息则什么都不做」）。
        content: "[CONTEXT COMPACTION HANDOFF — no active user request in this turn. Wait for the latest user message.]",
      });
      process.stdout.write(`[SessionPersistence] Appended synthetic user turn after compaction for session "${sessionId}"\n`);
    }
  }

  // ── R11 GAP-23：todo 压缩后重注入（对标 hermes _fold_todo_snapshot）──
  // 此前 todo-store.ts 的 formatForInjection() 是死码（getTodoStore 导出零消费），
  // 头注释声称「压缩后重新注入」但三处 grep 无调用——注释与实现不符
  // （v20 Task 6 同型事故源头：压缩后模型丢 todo 列表 → 重做已完成工作）。
  // hermes 语义：压缩结果折叠**活跃**（pending/in_progress）todo 快照，
  // 已完成项不注入（防止重做）；快照以 synthetic user 行落在压缩后历史末尾。
  // EvoClaw 差异：hermes 用 _strip_stale_todo_snapshot 剥旧快照再折新的；
  // EvoClaw 的压缩是摘要式（旧段进摘要，快照不逐字残留），且 TodoStore 实例
  // 在 apps/server 工具层 → 经 todoSnapshotProvider 回调注入（依赖倒置，
  // packages/agent 不 import apps/server）。
  if (deps.todoSnapshotProvider) {
    try {
      const todoSnapshot = deps.todoSnapshotProvider(sessionId);
      if (todoSnapshot) {
        compacted.push({ role: "user", content: todoSnapshot });
        process.stdout.write(`[SessionPersistence] Re-injected todo snapshot after compaction for session "${sessionId}"\n`);
      }
    } catch (err) {
      // 快照注入失败不阻断压缩（模型仍有摘要可用）
      process.stderr.write(`[SessionPersistence] Todo snapshot injection failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  // ── R15（hermes _salvage_or_refuse_grown_transcript #88568）：提交点防膨胀守卫 ──
  // 摘要+保留量 > 原文（rough 对比，与 needsCompaction 同口径）时：
  //   1. 一次机械 salvage——把摘要文本截到预算内（摘要通常比被压区短不了多少，
  //      截 500 词 LLM 摘要到预算内即可转正）；
  //   2. 仍膨胀 → 拒绝提交，history 原文不动，recordSummaryFailure 计入无效 strike
  //      （让 shouldSkipCompaction 反抖断路器 latch，不再每轮重试同一失败摘要）。
  // 此前压缩前不看 token 对比——LLM 摘要比被压区还长也照提交（净增 context，
  // 且下一轮 needsCompaction 仍为真 → 逐轮重压缩，成本与延迟双放大）。
  //
  // 休眠条件（EvoClaw 差异，写明）：被压区 < 4096 tokens 时守卫不激活——
  // 小会话的压缩帧开销（SUMMARY_PREFIX + 合成 user 行 + 回复锚定 ≈ 百 token 级
  // 常数）会让「整体压缩后 > 原文」成为小会话的正常形态，若激活会永久拒绝
  // 小会话压缩（R11 直接调用路径的行为回归）。生产中压缩只在超阈值（被压区
  // 远大于 4096）时触发，守卫恒激活，语义与 hermes 一致。
  {
    const regionTokens = estimateMessagesTokens(olderEntries.map((h) => ({ role: h.role, content: h.content })));
    const guardActive = regionTokens >= 4096;
    const tokensBefore = estimateMessagesTokens(history.map((h) => ({ role: h.role, content: h.content })));
    let tokensAfter = estimateMessagesTokens(compacted.map((m) => ({ role: m.role, content: m.content })));
    if (guardActive && tokensAfter > tokensBefore) {
      // salvage：摘要（compacted[0]）截到预算内。char 预算按 0.25 token/char 反算。
      const summaryMsg = compacted[0];
      if (summaryMsg && typeof summaryMsg.content === "string") {
        const othersChars = compacted.slice(1).reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : 0), 0);
        const summaryBudgetChars = Math.max(0, Math.floor((tokensBefore * 4 - othersChars) * 0.95));
        const cutLen = Math.min(summaryMsg.content.length, summaryBudgetChars);
        if (cutLen < summaryMsg.content.length) {
          const truncated = summaryMsg.content.slice(0, cutLen);
          compacted[0] = { role: summaryMsg.role, content: truncated + "\n[summary salvaged to fit]" };
          tokensAfter = estimateMessagesTokens(compacted.map((m) => ({ role: m.role, content: m.content })));
          process.stdout.write(`[SessionPersistence] Compaction grew the transcript — salvaged summary ${summaryMsg.content.length}→${cutLen} chars for session "${sessionId}"\n`);
        }
      }
    }
    if (guardActive && tokensAfter > tokensBefore) {
      // 仍膨胀（保留的 recent 段本身就超预算）→ 拒绝提交。
      process.stderr.write(
        `[SessionPersistence] Compaction REFUSED for session "${sessionId}": compacted ${tokensAfter} > original ${tokensBefore} tokens after salvage. ` +
        `Keeping the original transcript; ineffective-compaction strike recorded (further compaction attempts blocked until state resets).\n`,
      );
      deps.compactionManager?.recordSummaryFailure("transient", sessionId);
      emitCompactionAttemptRecord({ sessionId, trigger: deps.compactionReason ?? "auto", outcome: "refused_would_grow", method: summaryMethod, tokensBefore, tokensAfter });
      return false;
    }
    // 提交成功 → 记录压缩效果（有效压缩重置反抖计数；<10% 节省计 strike）+ 清阻塞警告去重。
    deps.compactionManager?.recordCompressionEffect(tokensBefore, tokensAfter, sessionId);
    clearCompactionBlockedWarning(sessionId);
    emitCompactionAttemptRecord({ sessionId, trigger: deps.compactionReason ?? "auto", outcome: "committed", method: summaryMethod, tokensBefore, tokensAfter });
  }

  // ★ Q7：压缩已通过提交门（防膨胀守卫放行）→ 此刻才把摘要链入库并落盘。
  if (memoryCompaction && deps.compactionManager) {
    deps.compactionManager.commitSummary(memoryCompaction);
  }
  deps.conversationHistory.set(sessionId, compacted);
  // ★ Q1（2026-12-24 审计）：压缩结果必须同步回写 SessionManager transcript。
  //   此前只改内存 Map，而 chatInner 每轮入口先 reloadSessionHistory 用磁盘
  //   transcript 全量覆盖内存历史 → 压缩在下一轮被静默回滚，token 预算照旧超限、
  //   反复重烧摘要 LLM。transcript 是重启恢复的唯一事实源，必须与内存同源。
  if (deps.sessionManager) {
    try {
      const agentId = deps.agentIdForSession?.(sessionId) ?? "default";
      deps.sessionManager.rewriteTranscript(
        agentId,
        sessionId,
        compacted.map((t, i) => ({
          turnIndex: i,
          role: t.role as SessionTurn["role"],
          content: t.content ?? "",
          timestamp: new Date().toISOString(),
        })),
      );
    } catch (err) {
      process.stderr.write(`[SessionPersistence] Transcript rewrite after compaction failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
  // R11 GAP-1：压缩改写了已计价前缀 → usage anchor 指纹必然失配，立即清锚
  // （fail-closed：下次 LLM 调用重新捕获新锚）。不清的话 anchoredContextTokens
  // 返回 null 也是回退，但显式清掉避免每轮白算一次前缀指纹。
  getUsageAnchorRegistry().clear(sessionId);
  // R11 GAP-2：压缩成功 = 会话边界 → 丢弃预压缩候选（若有残余/在飞 pass）。
  discardPreparedCompaction(sessionId);
  process.stdout.write(`[SessionPersistence] Compacted session "${sessionId}" -> "${successorId}": ${olderEntries.length} older turns summarized, ${recentEntries.length} recent turns kept.\n`);

  // ★ F1：仅在提交成功后触发 before_compaction / 长期记忆落盘 / 生命周期事件
  if (deps.pluginManager?.hasHooks("before_compaction")) {
    try {
      await deps.pluginManager.runHooks({
        type: "before_compaction",
        context: { sessionId },
        turnCount: olderEntries.length,
        reason: deps.compactionReason ?? "auto",
      });
    } catch (err) {
      process.stderr.write(`[SessionPersistence] before_compaction hook failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
  if (deps.compactionManager && memoryCompaction && deps.memoryHub) {
    const memEntry = deps.compactionManager.buildMemoryEntry(memoryCompaction);
    const longTerm = deps.memoryHub.getLongTerm();
    longTerm.store({
      content: memEntry.content,
      type: memEntry.type,
      metadata: {
        source: memEntry.metadata.source,
        sessionId,
        userId: "default",
        tags: memEntry.metadata.tags,
        importance: memEntry.metadata.importance,
        associations: [],
        entities: [],
      },
      ttl: 30 * 24 * 3600 * 1000,
      embedding: null,
      id: "",
      createdAt: new Date(),
      accessedAt: new Date(),
    }).catch((err: unknown) => process.stderr.write(`[SessionPersistence] Memory flush failed: ${err}\n`));
  }
  if (deps.compactionManager && deps.lifecycleManager) {
    deps.lifecycleManager.compacted(sessionId, olderEntries.length, successorId);
  }

  // ★ 2026-11-23 P2 接线：after_compaction（Memory Enhancer 记录压缩完成日志）。
  if (deps.pluginManager?.hasHooks("after_compaction")) {
    try {
      await deps.pluginManager.runHooks({
        type: "after_compaction",
        context: { sessionId },
        summary: summary || "[Previous conversation has been compacted.]",
        turnCount: olderEntries.length,
        successorSessionId: successorId,
      });
    } catch (err) {
      process.stderr.write(`[SessionPersistence] after_compaction hook failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  // Fallback: Store compacted summary in long-term memory (only when CompactionManager not available, as it already handles this)
  if (!deps.compactionManager && deps.memoryHub && summary) {
    const longTerm = deps.memoryHub.getLongTerm();
    longTerm.store({
      content: summary,
      type: "system",
      metadata: {
        source: "compaction",
        sessionId: sessionId,
        userId: "default",
        tags: ["conversation", "compacted"],
        importance: 0.6,
        associations: [],
        entities: [],
      },
      ttl: 30 * 24 * 3600 * 1000, // 30 days
      embedding: null,
      id: "",
      createdAt: new Date(),
      accessedAt: new Date(),
    }).catch((err: unknown) => process.stderr.write(`[SessionPersistence] Failed to store compaction summary: ${err}\n`));
  }
  return true;
}

// ── 空闲触发压缩（对标 hermes `_idle_compaction` + `_should_idle_compact`）──

/** 空闲压缩决策/执行结果（供上层 emit 状态消息与日志）。 */
export interface IdleCompactionOutcome {
  /** 是否实际执行了空闲压缩 */
  triggered: boolean;
  /** 空闲秒数（triggered 时有值） */
  idleGapSeconds?: number;
  /** 压缩前 token 估算 */
  tokensBefore?: number;
  /** 压缩后 token 估算（实际产出，用于抬高下次 floor） */
  tokensAfter?: number;
  /** 因何未触发（方便诊断，未触发时可能带） */
  skipReason?: "disabled" | "no-tracker" | "no-prior-activity" | "below-threshold" | "cooldown";
}

/**
 * 计算当前会话的请求 token 估算（系统提示 + 历史），与 needsCompaction 口径一致。
 */
function estimateRequestTokens(
  deps: SessionPersistenceDeps,
  sessionId: string,
  systemPrompt: string,
): number {
  const history = deps.conversationHistory.get(sessionId) || [];
  // R11 GAP-1：与 needsCompaction 同口径——锚有效时用 provider 真值优先。
  const usageAnchor = getUsageAnchorRegistry().get(sessionId);
  if (usageAnchor) {
    const anchored = anchoredContextTokens(history, usageAnchor);
    if (anchored !== null) return anchored;
  }
  const systemTokens = estimateMessagesTokens([{ role: "system", content: systemPrompt }]);
  const historyTokens = estimateMessagesTokens(history.map((h) => ({ role: h.role, content: h.content })));
  return systemTokens + historyTokens;
}

/**
 * 若满足空闲触发条件，执行一次空闲压缩。
 *
 * 不变式（对齐 hermes）：
 * - 默认关闭：`idleCompactAfterSeconds <= 0` 或未注入追踪器 → 不做事、零成本。
 * - 首次活动前（追踪器无记录）→ 不触发（gap 未知）。
 * - 冷却期（压缩失败 / 反抖动）→ 不触发。
 * - floor 由 `compactionTokenThreshold × summary_target_ratio` 计算，`lastCompactionTokens`
 *   抬高有效 floor 防反复压缩（#97239）。
 * - 压缩后记录**实际产出** token 抬高下次 floor，并刷新活动时间。
 *
 * @param now 当前时间戳（测试可注入）。调用方应在「读取 gap 之后、本轮任何活动之前」调用，
 *            这样 gap 反映的是上一轮结束到本轮开始之间的真实空闲。
 */
export async function maybeIdleCompact(
  deps: SessionPersistenceDeps,
  sessionId: string,
  systemPrompt: string,
  now: number = Date.now(),
): Promise<IdleCompactionOutcome> {
  const idleAfter = deps.idleCompactAfterSeconds ?? 0;
  const tracker: IdleCompactionTracker | undefined = deps.idleCompactionTracker;
  if (!deps.autoCompactionEnabled || idleAfter <= 0) return { triggered: false, skipReason: "disabled" };
  if (!tracker) return { triggered: false, skipReason: "no-tracker" };

  const idleGapSeconds = tracker.getIdleGapSeconds(sessionId, now);
  if (idleGapSeconds === null) return { triggered: false, skipReason: "no-prior-activity" };

  const tokensBefore = estimateRequestTokens(deps, sessionId, systemPrompt);
  const floorTokens = idleFloorTokens(deps.compactionTokenThreshold);
  const cooldownActive = deps.compactionManager?.shouldSkipCompaction(sessionId) ?? false;
  const lastCompactionTokens = tracker.getLastCompactionTokens(sessionId);

  if (!shouldIdleCompact({
    enabled: true,
    idleAfterSeconds: idleAfter,
    idleGapSeconds,
    tokens: tokensBefore,
    floorTokens,
    cooldownActive,
    lastCompactionTokens,
  })) {
    return {
      triggered: false,
      skipReason: cooldownActive ? "cooldown" : "below-threshold",
      idleGapSeconds,
      tokensBefore,
    };
  }

  process.stderr.write(
    `[SessionPersistence] Idle compaction: ${Math.round(idleGapSeconds)}s idle >= ${idleAfter}s, ` +
    `~${tokensBefore} tokens > floor ${floorTokens} (last compaction produced ${lastCompactionTokens}) ` +
    `for session "${sessionId}"\n`,
  );

  // ★ F2：仅当真提交压缩时才记账并回报 triggered，避免拒绝/写盘失败时虚报成功、抬高 floor。
  const committed = await compactConversationHistory(deps, sessionId);
  if (!committed) return { triggered: false, skipReason: "cooldown", idleGapSeconds, tokensBefore };

  const tokensAfter = estimateRequestTokens(deps, sessionId, systemPrompt);
  // 抬高下次 idle floor（#97239 不变量）。
  // ★ R15：反抖记账（recordCompressionEffect）已移到 compactConversationHistory
  //   提交点（auto/idle 统一口径）——此处不再重复记录，否则一次 <10% 节省的
  //   压缩会被计两次 strike，提前触顶 INEFFECTIVE_LIMIT。
  tracker.recordCompaction(sessionId, tokensAfter, now);

  return { triggered: true, idleGapSeconds, tokensBefore, tokensAfter };
}
