/**
 * LLM Caller — extracted from AgentModelExecutor
 *
 * Standalone functions for the core LLM calling loop with provider failover,
 * tool execution, token budget control, plugin hooks, caching, timeout,
 * and observability.
 */

import type { ServiceRegistry, PersonaConfig } from "@evoclaw/core";
import { Semaphore, buildChatCompletionsUrl, buildAnthropicMessagesUrl, resolveRegisteredToolName, applyImpliedToolAction, atomicWriteFileSync, DEFAULT_LLM_REQUEST_TIMEOUT_MS, DEFAULT_BASE_MAX_TOOL_ROUNDS, DEFAULT_MAX_TOOL_ROUNDS_CAP } from "@evoclaw/core";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  reconcileCompletionTruthfulness,
  extractToolFailure,
  extractEmptyResult,
  buildUserFacingCorrection,
  isMaterialToolFailure,
  hasShellWriteCommand,
  blockedOnMissingInput,
  extractToolTarget,
} from "./completion-truthfulness";
import { shouldTriggerVerificationGate, buildVerifyOnStopNudge, buildVerifyOnStopNudgeWithHooks, extractChangedPaths, filterVerifiablePaths } from "./verification-stop";
// R11 GAP-8：延迟语法裁决（此前完整实现仅 barrel 导出零调用死码）。挂点 = 停止门：
// syntaxBroken 只探回执/声称的交付物；lsp-verdicts 探本回合全部被编辑文件
//（含 sed/apply_patch 半途截断留下的破损），两者互补。
import { collectLateVerdicts } from "./lsp-verdicts";
import { sessionCalledKanbanTerminal, TERMINAL_KANBAN_TOOLS, buildKanbanStopNudge } from "./kanban-stop";
import { RunawayStreamWatch, REPETITION_LOOP_INTERRUPTED } from "./repetition-guard";
import {
  checkTruncation,
  buildContinuationNudge,
  mergeTruncatedParts,
  type TruncationAction,
} from "./turn-truncation";
import { SubdirectoryHintTracker } from "./subdirectory-hints";
import { ThinkingTrace, type ThinkingStep } from "./thinking-trace";
import { shouldReplayPriorThinking } from "./anthropic-thinking-policy";
import {
  detectPrematureStop,
  buildContinuationDirective,
  isPlaceholderOnlyReply,
  shouldGrantFinalRoundContinuation,
  FINAL_ROUND_CONTINUATION_EXTENSION,
} from "./auto-continuation";
import { runTurnFinalizer, buildVerificationFailureFooter, type ToolExecutionStats, type ConversationMessageLite } from "./turn-finalizer";
import { getTurnLivenessWatchdog } from "./turn-liveness";
import { isCreationTool } from "./tool-capability-catalog";
import { normalizeToolActionArg, normalizeToolArgumentAliases } from "./tool-arg-normalization";
import { coerceToolArguments, recordToolArgumentCoercion } from "./tool-argument-coercer";
import { toolQualityManager } from "./enhancement-runtime";
import { runWithToolCallContext } from "./tool-call-context";
import { createToolProgressReporter } from "./tool-progress";
import { makeToolResultMessage } from "./untrusted-tool-result";
import { StreamRedactor } from "./stream-redactor";
import { redactSensitiveText } from "@evoclaw/security";
import { detectFromBytes } from "@evoclaw/infrastructure";
import { resolveContextWindow } from "./model-context-window";
import { estimateMessagesTokens } from "./error-classifier";
import { estimateTokensCached, estimateMessagesTokensCached } from "./token-estimate-cache";

// ★ P0-2 优化：asyncLog 已提升为共享模块（./async-log），executor 主体热循环也复用
import { asyncLog } from "./async-log";

// ★ P1-1 优化：expandedProviders 引用缓存——providers 数组引用不变时直接复用
// 展开结果，避免每轮 LLM 调用重建数组 + 逐条 {...p, model} 字面量分配。
let _lastExpandedProvidersRef: ProviderConfig[] | null = null;
let _lastExpandedProviders: ProviderConfig[] | null = null;

// ── 渐进式子目录上下文（对标 hermes subdirectory_hints.py）──
// 每会话一个 tracker，首次工具调用时按 deps.workspacePath 惰性创建；
// 上下文追加到**工具结果**而非系统提示，保持 prompt cache 稳定。
const _subdirHintTrackers = new Map<string, SubdirectoryHintTracker>();
const _SUBDIR_HINT_MAX_SESSIONS = 256;
function getSubdirHintTracker(sessionId: string, workspacePath?: string): SubdirectoryHintTracker {
  let t = _subdirHintTrackers.get(sessionId);
  if (!t) {
    t = new SubdirectoryHintTracker(workspacePath);
    _subdirHintTrackers.set(sessionId, t);
    if (_subdirHintTrackers.size > _SUBDIR_HINT_MAX_SESSIONS) {
      // 淘汰最旧（Map 保序，FIFO 足够；tracker 无重要状态需保留）
      const oldest = _subdirHintTrackers.keys().next().value;
      if (oldest !== undefined) _subdirHintTrackers.delete(oldest);
    }
  }
  return t;
}

/**
 * 解析工具执行 span 归属的 trace ID —— 专用于 deps.sessionId 动态的场合。
 * P0-1 会话级 deps 缓存下，currentTraceId 可能是函数（executor 传入）、
 * 也可能是静态字符串（兼容旧调用者）；调用点必须每次直接解析而非缓存值本身。
 */
function resolveTraceId(
  deps: { currentTraceId?: string | ((sessionId: string) => string | undefined) },
  sessionId: string,
): string | undefined {
  const v = deps.currentTraceId;
  return typeof v === "function" ? v(sessionId) : v;
}
/** provider 方言 → SchemaSanitizer backend（未知 provider 用 generic，仅做深拷贝）。 */
function resolveSchemaBackend(provider?: ProviderConfig): BackendType {
  const p = (provider?.provider || "").toLowerCase();
  if (p === "anthropic" || p.includes("claude")) return "anthropic";
  if (p === "google" || p === "gemini") return "google";
  if (p.includes("codex")) return "openai-codex";
  if (p.includes("fireworks")) return "fireworks";
  if (p === "xai" || p.includes("grok")) return "xai";
  if (p.includes("llama") || p.includes("llama.cpp")) return "llama-cpp";
  if (p.includes("ollama")) return "ollama";
  return "openai";
}

let defaultTransformsRegistered = false;

/**
 * 注册 ToolResultMiddleware 的默认结果转换（幂等）。
 *
 * ★ R41（hermes 2de8ab7da5 同源）：旧实现只跑 5 条窄正则（sk-/ghp_/AKIA/
 * xox/Bearer），JWT、glpat-、sk_live_、AIza、数据库连接串、PEM 私钥全部
 * 明文进入模型上下文与落盘文件。现改为复用 security 包的完整
 * `redactSensitiveText`——与 writeToolSpill / 出站 finalReply / 会话持久化
 * 同一口径（单一真相），不再维护第二份漂移的密钥表。
 */
function ensureDefaultToolResultTransforms(): void {
  if (defaultTransformsRegistered) return;
  defaultTransformsRegistered = true;
  try {
    const mw = getToolResultMiddleware();
    if (mw.getStats().resultTransforms > 0) return;
    mw.addResultTransform((ctx) => {
      if (typeof ctx.result !== "string" || ctx.result.length < 20) return;
      const redacted = redactSensitiveText(ctx.result, { preservePrefix: false }).redacted;
      if (redacted === ctx.result) return;
      return { ...ctx, result: redacted };
    });
  } catch (err) {
    process.stderr.write(`[LLMCaller] middleware defaults failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

import type { Span } from "@opentelemetry/api";
import type { ChatContent } from "@evoclaw/plugin-sdk";
import type { ModelConfig, ProviderConfig, ToolDefinition, AgentProgressCallback } from "./types";
import type { ClassifiedError } from "./error-classifier";
import type { LedgerEntry, LedgerEventType } from "./event-ledger";
import { classifyLLMError, LLMErrorType, formatClassifiedErrorForUser, parseAvailableOutputTokens } from "./error-classifier";
import { clampOutputCap, shouldSoftFailUnexplainedRejection } from "./turn-overflow";
import { stampFailure, terminalFailureCopy, type TerminalFailureEvidence } from "./turn-failure-copy";
import { taskStatusTracker } from "./task-status-tracker";
import type { ExecutionCheckpointStore } from "./execution-checkpoint";
import type { HumanApprovalManager } from "./human-approval";
import { summarizeToolResult as summarizeToolResultFn, stripWebNoise as stripWebNoiseImpl } from "./text-processor";
import { isTruncatedOrSpilled, sanitizeExecResult, truncateExecJson, truncateHeadTail, truncationNotice, writeToolSpill } from "./tool-output-spill";
import { SUBAGENT_BLOCKED_TOOLS } from "./delegate-engine";
import { sanitizeToolSchemas, reactiveSanitize, unrenameToolArgs, type BackendType } from "./schema-sanitizer";
import { getToolResultPersistenceManager } from "./tool-result-persistence";
import { getToolResultMiddleware } from "./tool-result-middleware";
import { getConcurrentToolExecutor } from "./concurrent-tool-executor";
import { getIterationContextPolicy } from "./iteration-context-policy";
import { getCrossSessionRateGuard } from "./cross-session-rate-guard";
import { RecordingManager } from "./recording-manager";
import { getToolOutputPruner, alignProtectionBoundary } from "./tool-output-pruner";
import { hasActionIntent as hasActionIntentFn } from "./quick-reply";
import { needsCompaction as needsCompactionFn, compactConversationHistory as compactConversationHistoryFn, maybeIdleCompact as maybeIdleCompactFn, persistSessionTurn as persistSessionTurnFn, persistToolExecutionCheckpoint as persistToolCheckpointFn, closeInterruptedToolSequence as closeInterruptedToolSequenceFn, getUsageAnchorRegistry, needsCompactionProbe, type SessionPersistenceDeps, type SessionHistoryEntry } from "./session-persistence";
import { maybePrepareCompaction } from "./prepared-compaction";
import { captureUsageAnchor } from "./usage-anchor";
import { ReadTracker } from "./read-tracker";
import { applyAnthropicCacheControl } from "./prompt-cache";
import { normalizeFinishReason } from "./finish-reason";
import { sanitizeApiMessages, parseToolCallArguments, type SanitizableMessage } from "./api-message-sanitizer";
import { getCurrentLlmCallScope, runWithLlmCallScope } from "./llm-call-scope";
import { dumpFailedApiRequest } from "./request-dump";
import { hasChatUsageCounts, hoistChoiceUsage, normalizeUsage } from "./usage-pricing";
import { applyReasoningToggle } from "./reasoning-toggle";
import { getReasoningStaleTimeoutFloor } from "./reasoning-timeouts";
import { StreamStallWatchdog, resolveStreamStallConfig, type StreamStallConfig } from "./stream-stall-watchdog";
import { retryAsync, jitteredBackoff, sleepWithAbort } from "./retry-utils";
import { getStreamingRecoveryManager } from "./streaming-recovery";
import {
  getVerificationEvidenceStore,
  classifyVerificationCommand,
  isVerificationExitAttributable,
  resolveVerificationExitCode,
  resolvePipelineHeadExitCode,
  resolveStatusSentinelExitCode,
  pipelineLeadsLastPipe,
  isBackgroundSpawnResult,
} from "./verification-evidence";
import { extractRequiredDeliverables, evaluateDeliverables, extractFrozenInputs, snapshotFrozenInputs, findFrozenMutations, type FrozenSnapshot, type FrozenMutation } from "./deliverable-contract";
import { summarizeAcceptance, buildAcceptanceCorrection, buildAcceptanceFooter, buildWrapUpNotice, type AcceptanceSummary } from "./acceptance-notice";
import { stripWorkspaceDirPrefix, resolveWsReceiptPath } from "./workspace-path";
import { withDeadline, getToolSuspectTracker, type SuspectableBackend } from "./deadline";
import { isOverloadLadderEligible, computeOverloadWait, OVERLOAD_RECOVERY_MAX } from "./overload-recovery";
import { getErrorRecoveryExecutor, type RecoveryMessage } from "./error-recovery-executor";

/**
 * 从 CallLLMOnceResult.usageDetails 提取缓存命中/写入 token（provider 侧真值）。
 * 各 record() 调用点共用，避免四处各写一遍 normalizeUsage 选项拼装。
 * 无 usageDetails 时返回 undefined 字段（tracker 按 ?? 0 兜底）。
 *
 * ★ P0-5（2026-10-27）：**网关未上报任何缓存字段时返回 {}**。
 *   normalizeUsage 对「字段缺失」和「字段存在且为 0」都落成 cacheReadTokens=0，
 *   若不区分，OpenAI 兼容网关只要不回 cached_tokens，命中率指标就会被
 *   「0 命中 + 全额未命中」污染成恒为 0%——看起来"缓存全废"，实际是"网关不上报"。
 *   用「字段是否存在」区分这两种情况：不上报就不发指标，命中率 gauge 保持沉默，
 *   这本身就回答了「这些网关到底回不回传 cached_tokens」。
 *
 *   反之，**字段存在且为 0 必须原样保留 0**（不能 `|| undefined`）：会话首轮
 *   cache 必然冷启动，网关回 cached_tokens:0，这一轮是「0 命中 + 全额未命中」，
 *   正是命中率分母的重要组成部分。旧实现把它塌成 undefined → 指标不发 →
 *   分母只统计有命中的轮次 → 命中率虚高到接近 100%。
 *   （真实数据佐证：data/token-usage/records.json 里 4273 条记录中
 *   `cacheHitTokens` 要么是正数、要么整个字段缺失，**从未出现过显式 0**——
 *   正是 `|| undefined` 把 0 吞掉的痕迹。）
 */
function cacheExtrasFromResult(
  result: { usageDetails?: unknown },
  providerName: string,
): { cacheHitTokens?: number; cacheWriteTokens?: number } {
  if (!result.usageDetails) return {};
  const raw = result.usageDetails as Record<string, unknown>;
  const reportsCache =
    typeof raw.cache_read_input_tokens === "number" ||
    typeof raw.cache_creation_input_tokens === "number" ||
    (typeof raw.prompt_tokens_details === "object" && raw.prompt_tokens_details !== null) ||
    (typeof raw.input_tokens_details === "object" && raw.input_tokens_details !== null);
  if (!reportsCache) return {};
  const canon = normalizeUsage(result.usageDetails, { provider: providerName });
  return {
    cacheHitTokens: canon.cacheReadTokens,
    cacheWriteTokens: canon.cacheWriteTokens,
  };
}
import { getProviderSkipList } from "./provider-skip-list";
import { ToolCallLoopDetector, LOOP_GUARD_REFUSAL_KEY, LOOP_GUARD_STEER_KEY, READ_ONLY_ACTIONS } from "./guardrails";
import { validateToolResult } from "./tool-types";
import { PromptRegistry } from "./prompt-registry";
import { parseXmlToolCalls, stripProviderToolMarkup } from "./xml-tool-calls";
import * as https from "https";
import * as http from "http";
import * as crypto from "crypto";

// ── Native HTTPS fetch ──
// Uses Node.js native https/http modules instead of undici fetch() to avoid
// triggering Windows Jump List temp file creation (CustomDestinations/*.temp)
// which gets killed by TRAE Sandbox.
//
// Implementation notes:
// - Avoids Readable.toWeb() which has caused crashes under heavy load; instead
//   buffers the response body in-memory (safe for LLM JSON/SSE payloads).
// - Reuses a single keep-alive agent to reduce connection overhead.
// - Defensive abort handling and error propagation.

export interface NativeFetchResponse {
  ok: boolean;
  status: number;
  statusText: string;
  /** 响应头（含 Retry-After / x-ratelimit-reset 等重置信号，R49）。 */
  headers: Record<string, string>;
  body: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

// Share keep-alive agents to avoid exhausting ephemeral ports and reduce TLS
// handshake overhead during burst LLM calls.
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 10 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 10 });

/**
 * 销毁共享的 keep-alive HTTP/HTTPS agent。
 * 应在进程优雅关闭时调用，防止 socket 文件描述符泄漏。
 */
export function destroyHttpAgents(): void {
  try { httpAgent.destroy(); } catch { /* ignore */ }
  try { httpsAgent.destroy(); } catch { /* ignore */ }
}

export interface NativeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** Request timeout in milliseconds. Defaults to 0 (no timeout). */
  timeout?: number;
  /**
   * ★ P0-5 优化（2026-11-05）：响应体增量流式推送。
   *
   * 默认行为（false）：等待 `res.on("end")` 拼接全量 buffer 后才 resolve，
   * 保证 `.text()` / `.json()` 同步可取。
   *
   * 开启后：Promise 在收到响应头时立即 resolve，body 为 ReadableStream
   * 增量推送已到达的 chunk，无需等待尾部完整缓冲。`.text()`/`.json()`
   * 仍可用，但改为 await 内部累积 Promise 直到 `end`。
   *
   * 用于 LLM SSE 流式调用路径，显著改善首 token 延迟（原先需等全响应）。
   */
  streamBody?: boolean;
}

/** 把 Node `IncomingHttpHeaders`（`string | string[] | undefined`）归一为小写键的字符串表（R49）。 */
function normalizeResponseHeaders(
  raw: Record<string, string | string[] | undefined>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(raw).map(([k, v]) => [
      k.toLowerCase(),
      Array.isArray(v) ? v.join(", ") : String(v ?? ""),
    ]),
  );
}

export async function nativeFetch(
  url: string,
  options: NativeFetchOptions = {}
): Promise<NativeFetchResponse> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const isHttps = parsedUrl.protocol === "https:";
    const lib = isHttps ? https : http;

    // Build an internal abort controller when a timeout is requested so that
    // connection-establishment and response-body delays are both bounded.
    const timeoutMs = options.timeout ?? 0;
    const internalController = timeoutMs > 0 ? new AbortController() : null;
    const timeoutId = internalController
      ? (() => {
          const t = setTimeout(() => internalController.abort(new Error(`Request timeout after ${timeoutMs}ms`)), timeoutMs);
          if (t.unref) t.unref();
          return t;
        })()
      : null;

    const externalSignal = options.signal ?? null;
    let timedOut = false;
    let externallyAborted = false;
    const onAbort = (reason?: unknown) => {
      if (timeoutId) clearTimeout(timeoutId);
      if (typeof reason === "string" && reason.startsWith("Request timeout")) {
        timedOut = true;
      } else if (reason instanceof Error && reason.message?.startsWith("Request timeout")) {
        timedOut = true;
      } else {
        externallyAborted = true;
      }
      req.destroy();
    };

    // ★ v30 T1 压测缺陷修复（与下方注册块共用）：Node 的 abort 监听器回调参数
    //   是 Event 对象（reason 在 `signal.reason` 上，不随事件传递）。
    //   旧代码直接检查监听器参数（typeof reason === "string" / instanceof
    //   Error）——参数恒为 Event，永远落入 externallyAborted 分支 → provider
    //   自身 60s 超时也被 reject 成 "Request aborted" → error-classifier 按
    //   ABORT（deliberate cancellation）快速返回「⏹️ 操作已取消。」，
    //   failover/退避重试永不发生。修复：监听器按各自所属 signal 挂载并读
    //   signal.reason（内联定时器 → "Request timeout after Nms" 可重试；
    //   外部会话 → 取消 reason 走 deliberate-cancel 快速通道）。
    const onInternalAbort = () => onAbort(internalController?.signal.reason);
    const onExternalAbort = () => onAbort(externalSignal?.reason);

    const cleanupAbortListeners = () => {
      if (internalController) {
        internalController.signal.removeEventListener("abort", onInternalAbort);
      }
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    };

    const req = lib.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: parsedUrl.pathname + parsedUrl.search,
        method: options.method || "GET",
        headers: options.headers || {},
        agent: isHttps ? httpsAgent : httpAgent,
      },
      (res) => {
        if (timeoutId) clearTimeout(timeoutId);

        const status = res.statusCode || 0;
        const ok = status >= 200 && status < 300;
        const chunks: Buffer[] = [];
        // GAP-20：错误响应体缓冲上限（64KB）。!ok 的 body 只用于错误分类/
        // 记账/日志，任意大小都不值得缓冲——无上限时恶意/异常 provider 可用
        // GB 级 error body 打爆内存（DoS）。超限后销毁连接停止接收。
        const ERROR_BODY_CAP_BYTES = 64 * 1024;
        let errorBodyCapped = false;

        // ★ P0-5：流式模式下 res 回调即 resolve，body 增量推送，
        //   首 chunk 到达时 consumer 即可读到；同时累积 buffer 供 .text()/.json()
        const wantsStream = options.streamBody === true;
        let bodyCompleteResolver: ((buf: Buffer) => void) | null = null;
        const bodyCompleted = new Promise<Buffer>((res2) => {
          bodyCompleteResolver = res2;
        });
        let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
        let streamEnded = false;

        // 流式模式下的 body：用 ReadableStream 承载增量 chunk
        const incrementalBody = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
          },
        });

        res.on("data", (chunk: Buffer) => {
          if (!ok) {
            // 错误体：只保留上限内的前缀
            if (!errorBodyCapped) {
              chunks.push(chunk);
              // ★ 审计 2026-12-24：非 2xx 在流式模式下同样要进 body stream——
              // 旧实现只缓冲不 enqueue，callLLMOnce 的 `!response.ok` 分支经
              // readBoundedBodyText 读 body 恒得空串：400 上下文超长的措辞、
              // 429 计费/quota 措辞、Retry-After 全部不可见 → 分类器退化为
              // 无状态码文本分支（健康 provider 被拉黑、该压缩时不压缩）。
              if (wantsStream && streamController) {
                try {
                  streamController.enqueue(new Uint8Array(chunk));
                } catch {
                  // stream 已 close/error：吞掉
                }
              }
              const total = chunks.reduce((n, c) => n + c.byteLength, 0);
              if (total >= ERROR_BODY_CAP_BYTES) {
                errorBodyCapped = true;
                req.destroy(); // 停止接收剩余 body；error/end 处理器照常收尾
              }
            }
            return;
          }
          chunks.push(chunk);
          if (wantsStream && streamController) {
            try {
              streamController.enqueue(new Uint8Array(chunk));
            } catch {
              // stream 已 close/error（异常路径或 consumer 提前取消）：吞掉
            }
          }
        });

        // ───── 流式模式：响应头到达即 resolve，body 增量推送 ─────
        if (wantsStream) {
          resolve({
            ok,
            status,
            statusText: res.statusMessage || "",
            headers: normalizeResponseHeaders(res.headers),
            body: incrementalBody,
            text: async () => {
              const buf = await bodyCompleted;
              return buf.toString("utf-8");
            },
            json: async () => {
              const buf = await bodyCompleted;
              const text = buf.toString("utf-8");
              try {
                return JSON.parse(text);
              } catch (err) {
                throw new Error(
                  `Response body is not valid JSON: ${err instanceof Error ? err.message : String(err)} (body preview: ${text.slice(0, 200)})`,
                  { cause: err },
                );
              }
            },
          });
        }

        res.on("end", () => {
          streamEnded = true;
          cleanupAbortListeners();
          if (wantsStream) {
            // 流式：关闭 body stream，供 .text()/.json() 的 await 完成
            if (streamController) {
              try { streamController.close(); } catch { /* already closed */ }
            }
            if (bodyCompleteResolver) bodyCompleteResolver(Buffer.concat(chunks));
            return;
          }
          // 默认模式：全量缓冲后构造单次 enqueue 的 body stream
          const buffer = Buffer.concat(chunks);
          const bodyStream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(buffer));
              controller.close();
            },
          });

          resolve({
            ok,
            status,
            statusText: res.statusMessage || "",
            headers: normalizeResponseHeaders(res.headers),
            body: bodyStream,
            text: async () => buffer.toString("utf-8"),
            json: async () => {
              const text = buffer.toString("utf-8");
              try {
                return JSON.parse(text);
              } catch (err) {
                throw new Error(
                  `Response body is not valid JSON: ${err instanceof Error ? err.message : String(err)} (body preview: ${text.slice(0, 200)})`,
                  { cause: err },
                );
              }
            },
          });
        });
        res.on("error", (err) => {
          if (timeoutId) clearTimeout(timeoutId);
          cleanupAbortListeners();
          // GAP-20：错误体超限主动 destroy（errorBodyCapped）不是真错误——
          // 以已缓冲的截断前缀正常收尾（语义 = end），错误分类/记账照常拿到前缀。
          if (errorBodyCapped) {
            if (wantsStream) {
              if (streamController) {
                try { streamController.close(); } catch { /* already closed */ }
              }
              if (!streamEnded && bodyCompleteResolver) bodyCompleteResolver(Buffer.concat(chunks));
              return;
            }
            const buffer = Buffer.concat(chunks);
            resolve({
              ok,
              status,
              statusText: res.statusMessage || "",
              headers: normalizeResponseHeaders(res.headers),
              body: new ReadableStream<Uint8Array>({
                start(c) { c.enqueue(new Uint8Array(buffer)); c.close(); },
              }),
              text: async () => buffer.toString("utf-8"),
              json: async () => JSON.parse(buffer.toString("utf-8")),
            });
            return;
          }
          // 流式模式已 resolve：必须将错误注入 body stream，并让 .text()/.json() 不挂
          if (wantsStream) {
            if (streamController) {
              try { streamController.error(err); } catch { /* already errored/closed */ }
            }
            if (!streamEnded && bodyCompleteResolver) {
              // 传递部分 buffer 让 await 的 caller 拿到已收到的内容，避免无限挂起
              bodyCompleteResolver(Buffer.concat(chunks));
            }
          }
          reject(err);
        });
      }
    );

    if (options.body) {
      req.write(options.body);
    }

    // ★ v30 T1 压测缺陷修复：Node 的 abort 监听器回调参数是 Event 对象（reason 在
    //   `signal.reason` 上，不随事件传递）。旧代码直接把监听器本身当作回调、并检查
    //   其运行时参数（typeof reason === "string" / instanceof Error）——该参数恒为
    //   Event，永远落入 externallyAborted 分支 → provider 自身 60s 超时也被 reject 成
    //   "Request aborted" → error-classifier 按 ABORT（deliberate cancellation）
    //   快速返回「⏹️ 操作已取消。」，failover/退避重试永不发生。
    //   修复：监听器按「各自所属的 signal」挂载并读其 reason（handler 引用见上方
    //   共享的 onInternalAbort / onExternalAbort，供 cleanupAbortListeners 对称移除）：
    //   内联定时器 signal → "Request timeout after Nms"（可重试）；
    //   外部会话 signal → 会话取消 reason（deliberate cancel 快速通道）。
    if (internalController) {
      internalController.signal.addEventListener("abort", onInternalAbort, { once: true });
    }
    if (externalSignal) {
      if (externalSignal.aborted) {
        req.destroy();
        if (timeoutId) clearTimeout(timeoutId);
        reject(new Error("Request aborted"));
        return;
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    req.on("error", (err) => {
      if (timeoutId) clearTimeout(timeoutId);
      cleanupAbortListeners();
      if (timedOut) {
        reject(new Error(`Request timeout after ${timeoutMs}ms`));
        return;
      }
      if (externallyAborted) {
        reject(new Error("Request aborted"));
        return;
      }
      reject(err);
    });

    req.end();
  });
}

// ── Provider health tracker ──
// Enriched circuit breaker that tracks consecutive failures, total success /
// failure counts, average response time, and last activity timestamps. Used
// by the provider failover loop to skip unhealthy providers and to expose
// observability metrics.

export interface ProviderHealthSnapshot {
  consecutiveFailures: number;
  totalFailures: number;
  totalSuccesses: number;
  lastFailureAt: number | null;
  lastSuccessAt: number | null;
  averageResponseMs: number;
  tripped: boolean;
}

export class ProviderHealthTracker {
  private providers = new Map<
    string,
    {
      consecutiveFailures: number;
      totalFailures: number;
      totalSuccesses: number;
      lastFailureAt: number | null;
      lastSuccessAt: number | null;
      responseTimesMs: number[];
      trippedAt: number | null;
    }
  >();

  constructor(
    private maxConsecutiveFailures = 2,
    private cooldownMs = 30_000, // 2026-10-26: 从 120s 降为 30s — 实测 120s 冷却导致主 provider 失败后长时间不可用
    private responseTimeWindowSize = 10
  ) {}

  private getEntry(providerId: string) {
    let entry = this.providers.get(providerId);
    if (!entry) {
      entry = {
        consecutiveFailures: 0,
        totalFailures: 0,
        totalSuccesses: 0,
        lastFailureAt: null,
        lastSuccessAt: null,
        responseTimesMs: [],
        trippedAt: null,
      };
      this.providers.set(providerId, entry);
    }
    return entry;
  }

  recordSuccess(providerId: string, responseMs?: number): void {
    const entry = this.getEntry(providerId);
    entry.consecutiveFailures = 0;
    entry.totalSuccesses += 1;
    entry.lastSuccessAt = Date.now();
    entry.trippedAt = null;
    if (responseMs !== undefined && responseMs >= 0) {
      entry.responseTimesMs.push(responseMs);
      if (entry.responseTimesMs.length > this.responseTimeWindowSize) {
        entry.responseTimesMs.shift();
      }
    }
  }

  recordFailure(providerId: string): void {
    const entry = this.getEntry(providerId);
    entry.consecutiveFailures += 1;
    entry.totalFailures += 1;
    entry.lastFailureAt = Date.now();
    if (entry.consecutiveFailures >= this.maxConsecutiveFailures && !entry.trippedAt) {
      entry.trippedAt = Date.now();
      process.stderr.write(
        `[LLMCaller] Provider "${providerId}" circuit breaker tripped after ${entry.consecutiveFailures} consecutive failures — cooldown ${this.cooldownMs / 1000}s\n`
      );
    }
  }

  isTripped(providerId: string): boolean {
    const entry = this.providers.get(providerId);
    if (!entry || !entry.trippedAt) return false;
    if (Date.now() - entry.trippedAt > this.cooldownMs) {
      entry.trippedAt = null;
      entry.consecutiveFailures = 0;
      return false;
    }
    return true;
  }

  getSnapshot(providerId: string): ProviderHealthSnapshot {
    const entry = this.getEntry(providerId);
    const avgMs =
      entry.responseTimesMs.length > 0
        ? entry.responseTimesMs.reduce((a, b) => a + b, 0) / entry.responseTimesMs.length
        : 0;
    return {
      consecutiveFailures: entry.consecutiveFailures,
      totalFailures: entry.totalFailures,
      totalSuccesses: entry.totalSuccesses,
      lastFailureAt: entry.lastFailureAt,
      lastSuccessAt: entry.lastSuccessAt,
      averageResponseMs: Math.round(avgMs),
      tripped: this.isTripped(providerId),
    };
  }

  reset(providerId: string): void {
    this.providers.delete(providerId);
  }

  resetAll(): void {
    this.providers.clear();
  }

  /** R11 P0：仅在已有记录时返回快照（未知 provider 返回 null，不建空档）。 */
  getSnapshotIfKnown(providerId: string): ProviderHealthSnapshot | null {
    if (!this.providers.has(providerId)) return null;
    return this.getSnapshot(providerId);
  }

  /** R11 P0：仅在已有记录时重置。返回是否确有记录被清除。 */
  resetIfKnown(providerId: string): boolean {
    return this.providers.delete(providerId);
  }

  /** R11 P0：重置全部并返回清除的记录数。 */
  resetAllKnown(): number {
    const count = this.providers.size;
    this.providers.clear();
    return count;
  }
}

// Module-level tracker shared by the provider failover loop.
const providerHealthTracker = new ProviderHealthTracker();
// ★ P0-5：稳定性评估计数器（每 10 次评估输出命中率摘要行）。
let stabilityEvalCount = 0;

/**
 * ★ R29（C1）：轨迹压缩的**输入**预算（窗口上限 - 输出预留的 80%）。
 * 与 agent-model-executor.effectiveCompactionTokenThreshold 同口径；
 * 窗口解析倒挂时回退旧的 maxTokens×0.8 保底（绝不为 0）。
 */
export function trajectoryBudgetTokens(config: { model: string; provider: string; maxTokens: number }): number {
  const contextLimit = resolveContextWindow({ model: config.model, provider: config.provider }).limit;
  const outputReservation = Number.isFinite(config.maxTokens) ? config.maxTokens : 0;
  return Math.max(
    Math.floor(config.maxTokens * 0.8),
    Math.floor(Math.max(0, contextLimit - outputReservation) * 0.8),
  );
}

function isProviderTripped(providerName: string): boolean {
  return providerHealthTracker.isTripped(providerName);
}

function recordProviderFailure(providerName: string): void {
  providerHealthTracker.recordFailure(providerName);
}

function recordProviderSuccess(providerName: string, responseMs?: number): void {
  providerHealthTracker.recordSuccess(providerName, responseMs);
}

/**
 * R11 P0：活熔断状态/重置面（/api/system/failover/* 路由消费）。
 * getSnapshot 返回 null = 该 provider 从未参与调用（无记录）；
 * reset 清除指定 provider 的 tripped 态（与 isTripped 的 TTL 自愈一致语义）。
 */
export function getLiveProviderHealthSnapshot(providerName: string): ProviderHealthSnapshot | null {
  return providerHealthTracker.getSnapshotIfKnown(providerName);
}

export function resetLiveProviderCircuit(providerName?: string): number {
  if (providerName) {
    return providerHealthTracker.resetIfKnown(providerName) ? 1 : 0;
  }
  return providerHealthTracker.resetAllKnown();
}

// ── Circuit breaker for tool execution ──
// Tracks consecutive failures per tool. After MAX_CONSECUTIVE_FAILURES,
// the tool is "tripped" (disabled) for COOLDOWN_MS. This prevents the
// LLM from repeatedly calling a broken tool and wasting tokens.

const MAX_CONSECUTIVE_FAILURES = 3;
const COOLDOWN_MS = 60_000; // 1 minute cooldown after tripping

const toolFailureTracker = new Map<string, { count: number; trippedAt: number | null }>();

// ── 工具执行并发控制信号量 ──
// 灵感来自 hermes-agent 的 semaphore 限制：防止 LLM 返回大量并行工具调用时
// 耗尽 socket/文件句柄/浏览器实例。全局上限防止资源耗尽，浏览器串行化防止
// Playwright 冲突，网络工具上限防止触发对端限流。
const globalToolSemaphore = new Semaphore(5);
const browserToolMutex = new Semaphore(1);
const networkToolSemaphore = new Semaphore(3);

// ── Provider safety-filter rejection detection ──
// Some remote LLM providers (e.g. Mimo) return a plain-text refusal such as
// "The request was rejected because it was considered high risk" instead of
// using HTTP 4xx. Treat those as provider failures so we can fail over.
//
// ★ 与 failover-policy.ts:CONTENT_POLICY_BLOCKED_PATTERNS **故意不合并**：
//   那张表匹配的是**错误体文本**（gateway 的 error.message），本表匹配的是
//   **assistant 正文**。正文里正常叙述也可能出现 "content_filter"/"policy"
//   这类词（例如模型在解释一段过滤代码），所以这里只收「只可能出现在拒绝
//   声明里」的整句措辞——误报预算不同，合并会制造新的误判。

const PROVIDER_SAFETY_REJECTION_PATTERNS = [
  "The request was rejected because it was considered high risk",
  "request was rejected because it was considered high risk",
  "was rejected because it was considered high risk",
  "considered high risk",
  "rejected due to safety",
  "content filter triggered",
  "input was blocked",
  "request was blocked",
  // ★ v34：DOTS3 网关把安全拒绝作为正文返回（整句，误报风险低）
  "rejected as a result of our safety system",
];

export function isProviderSafetyRejection(content: string | null | undefined): boolean {
  if (!content) return false;
  const lower = content.trim().toLowerCase();
  return PROVIDER_SAFETY_REJECTION_PATTERNS.some((p) => lower.includes(p.toLowerCase()));
}

// ── Format command output into readable text ──
function formatNum(v: unknown, digits = 2): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return n.toFixed(digits);
}

function fmtMoney(v: unknown): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  if (Math.abs(n) >= 1e8) return `${(n / 1e8).toFixed(2)}亿`;
  if (Math.abs(n) >= 1e4) return `${(n / 1e4).toFixed(2)}万`;
  return n.toFixed(2);
}

/**
 * 截断用户可见的命令输出并如实标注（★ R41）。
 *
 * 旧实现三处 `rawOutput.slice(0, 4000)` 静默截断——而这段文本既展示给用户，
 * 又被 persist 成 assistant 轮进入后续上下文，模型会把残本当全文使用。
 * 用统一下游可识别的截断标记（tool-output-spill 单一真相）。
 */
export function truncateCommandOutput(text: string, maxChars = 4000): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars) + truncationNotice(text.length - maxChars, text.length);
}

function formatCommandOutput(execObj: Record<string, unknown> | null, execStr: string): string {
  const rawOutput = String(execObj?.output || execStr);
  let outputData: unknown;
  try {
    outputData = JSON.parse(rawOutput);
  } catch {
    return `✅ 已执行您批准的命令，结果如下：\n\`\`\`\n${truncateCommandOutput(rawOutput)}\n\`\`\``;
  }

  // Market ranking data
  if (outputData && typeof outputData === "object" && !Array.isArray(outputData)) {
    const d = outputData as Record<string, unknown>;
    if (Array.isArray(d.items) && d.items.length > 0 && typeof d.items[0] === "object" && d.items[0] !== null) {
      const first = d.items[0] as Record<string, unknown>;
      if ("code" in first && "name" in first) {
        // Market ranking
        const items = d.items as Array<Record<string, unknown>>;
        const sortName = String(d.sort_name || "排行");
        const total = d.total || items.length;
        let result = `📊 **A股${sortName}**（共 ${total} 只，显示前 ${items.length} 只）\n\n`;
        result += "| # | 代码 | 名称 | 现价 | 昨收 | 涨跌幅 | 成交额 |\n";
        result += "|---|------|------|------|------|--------|--------|\n";
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          // 安全：外部 API 可能返回非数字字符串（如 "N/A"），Number() 会产生 NaN 导致 toFixed() 输出 "NaN"
          const prevCloseRaw = Number(item.previous_close ?? 0);
          const prevClose = Number.isFinite(prevCloseRaw) ? prevCloseRaw : 0;
          const currentPriceRaw = Number(item.current_price ?? 0);
          const currentPrice = Number.isFinite(currentPriceRaw) ? currentPriceRaw : 0;
          const changePercent = prevClose > 0 ? ((currentPrice - prevClose) / prevClose * 100) : 0;
          const amountRaw = Number(item.amount ?? 0);
          const amount = Number.isFinite(amountRaw) ? amountRaw : 0;
          const amountStr = amount >= 1e8 ? `${(amount / 1e8).toFixed(2)}亿` : amount >= 1e4 ? `${(amount / 1e4).toFixed(0)}万` : String(amount);
          // A股惯例：红涨绿跌
          const changeText = changePercent >= 0 ? `+${changePercent.toFixed(2)}%` : `${changePercent.toFixed(2)}%`;
          const changeColor = changePercent >= 0 ? "#e74c3c" : "#2ecc71";
          const changeStr = `<span style="color:${changeColor};font-weight:600;">${changeText}</span>`;
          const priceColor = currentPrice >= prevClose ? "#e74c3c" : currentPrice < prevClose ? "#2ecc71" : "inherit";
          const priceStr = `<span style="color:${priceColor};">${currentPrice.toFixed(2)}</span>`;
          result += `| ${i + 1} | ${String(item.code || "")} | ${String(item.name || "")} | ${priceStr} | ${prevClose.toFixed(2)} | ${changeStr} | ${amountStr} |\n`;
        }
        return result;
      }
      if ("title" in first) {
        // News data (direct items array)
        const items = d.items as Array<Record<string, unknown>>;
        let result = `📰 **资讯热榜**（共 ${items.length} 条）\n\n`;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const title = String(item.title || "无标题");
          const link = String(item.redirect_url || item.out_detail_url || item.detail_url || "");
          result += `${i + 1}. **${title}**${link ? ` ([详情](${link}))` : ""}\n`;
          const meta: string[] = [];
          if (item.source) meta.push(`来源：${String(item.source)}`);
          if (item.pub_time || item.publish_time) meta.push(`时间：${String(item.pub_time || item.publish_time)}`);
          if (meta.length > 0) result += `   ${meta.join(" | ")}\n`;
        }
        return result;
      }
    }
    // CICC hot-news wraps content under data.rsp.content_list
    if (d.data && typeof d.data === "object") {
      const rsp = (d.data as Record<string, unknown>).rsp as Record<string, unknown> | undefined;
      if (rsp && Array.isArray(rsp.content_list) && rsp.content_list.length > 0 &&
        typeof rsp.content_list[0] === "object" &&
        ("title" in (rsp.content_list[0] as object))) {
        const items = rsp.content_list as Array<Record<string, unknown>>;
        const specName = String(rsp.spec_subject_name || "今日热榜");
        const total = Number(rsp.total || items.length);
        let result = `📰 **${specName}**（共 ${total} 条，显示前 ${items.length} 条）\n\n`;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const title = String(item.title || "无标题");
          const link = String(item.redirect_url || item.out_detail_url || item.detail_url || "");
          result += `${i + 1}. **${title}**${link ? ` ([详情](${link}))` : ""}\n`;
          const meta: string[] = [];
          if (item.source) meta.push(`来源：${String(item.source)}`);
          if (item.pub_time) meta.push(`时间：${String(item.pub_time)}`);
          if (Array.isArray(item.stock_info) && (item.stock_info as unknown[]).length > 0) {
            const stocks = (item.stock_info as Array<Record<string, unknown>>)
              .map((s) => s.stock_name || s.stock_code)
              .filter(Boolean)
              .slice(0, 3)
              .join(", ");
            if (stocks) meta.push(`相关：${stocks}`);
          }
          if (meta.length > 0) result += `   ${meta.join(" | ")}\n`;
        }
        return result;
      }
    }
  }

  // Financial indicator data: items with rq + financial fields (top-level)
  if (outputData && typeof outputData === "object" && !Array.isArray(outputData)) {
    const d = outputData as Record<string, unknown>;
    if (Array.isArray(d.items) && d.items.length > 0 && typeof d.items[0] === "object" && d.items[0] !== null) {
      const first = d.items[0] as Record<string, unknown>;
      if ("rq" in first && ("yysr" in first || "jlr" in first || "xsmll" in first || "jzzsyl" in first || "kfjlr" in first)) {
        const items = d.items as Array<Record<string, unknown>>;
        const statementName = String(d.statement_name || "财务数据");
        const code = String(d.code || "");
        // Pick the most useful columns
        const colMap: Array<{ key: string; label: string; fmt?: (v: unknown) => string }> = [
          { key: "rq", label: "报告期" },
          { key: "yysr", label: "营业收入", fmt: fmtMoney },
          { key: "lrze", label: "利润总额", fmt: fmtMoney },
          { key: "kfjlr", label: "扣非净利润", fmt: fmtMoney },
          { key: "mgsy", label: "每股收益", fmt: (v) => `${formatNum(v, 2)}元` },
          { key: "xsmll", label: "毛利率", fmt: (v) => `${formatNum(v, 2)}%` },
          { key: "xsjll", label: "净利率", fmt: (v) => `${formatNum(v, 2)}%` },
          { key: "jzzsyl", label: "ROE", fmt: (v) => `${formatNum(v, 2)}%` },
          { key: "zcfzl", label: "资产负债率", fmt: (v) => `${formatNum(v, 2)}%` },
        ];
        // Only keep columns that have data
        const activeCols = colMap.filter((c) => items.some((it) => it[c.key] !== undefined && it[c.key] !== ""));
        let result = `📊 **${code} ${statementName}**（最近 ${items.length} 期）\n\n`;
        result += `| ${activeCols.map((c) => c.label).join(" | ")} |\n`;
        result += `|${activeCols.map(() => "---").join("|")}|\n`;
        for (const item of items) {
          const row = activeCols.map((c) => {
            const v = item[c.key];
            if (v === undefined || v === "") return "—";
            return c.fmt ? c.fmt(v) : String(v);
          });
          result += `| ${row.join(" | ")} |\n`;
        }
        return result;
      }
    }
  }

  // Array data
  if (Array.isArray(outputData)) {
    const arr = outputData as unknown[];
    let result = `✅ 已执行您批准的命令，返回 ${arr.length} 条结果：\n\n`;
    for (let i = 0; i < Math.min(arr.length, 20); i++) {
      const item = arr[i];
      if (typeof item === "object" && item !== null) {
        const entries = Object.entries(item as Record<string, unknown>).slice(0, 6);
        result += `${i + 1}. ${entries.map(([k, v]) => `${k}=${String(v).slice(0, 30)}`).join(", ")}\n`;
      } else {
        result += `${i + 1}. ${String(item).slice(0, 100)}\n`;
      }
    }
    if (arr.length > 20) result += `\n... 还有 ${arr.length - 20} 条结果`;
    return result;
  }

  // Generic JSON
  try {
    const pretty = JSON.stringify(outputData, null, 2);
    return `✅ 已执行您批准的命令，结果如下：\n\`\`\`json\n${truncateCommandOutput(pretty)}\n\`\`\``;
  } catch {
    return `✅ 已执行您批准的命令，结果如下：\n\`\`\`\n${truncateCommandOutput(rawOutput)}\n\`\`\``;
  }
}

function isToolTripped(toolName: string): boolean {
  const tracker = toolFailureTracker.get(toolName);
  if (!tracker || !tracker.trippedAt) return false;
  // Auto-recover after cooldown
  if (Date.now() - tracker.trippedAt > COOLDOWN_MS) {
    toolFailureTracker.delete(toolName);
    return false;
  }
  return true;
}

function recordToolFailure(toolName: string): void {
  const tracker = toolFailureTracker.get(toolName) || { count: 0, trippedAt: null };
  tracker.count++;
  if (tracker.count >= MAX_CONSECUTIVE_FAILURES) {
    tracker.trippedAt = Date.now();
    process.stderr.write(`[CircuitBreaker] Tool "${toolName}" tripped after ${tracker.count} consecutive failures. Cooldown: ${COOLDOWN_MS / 1000}s\n`);
  }
  toolFailureTracker.set(toolName, tracker);
}

function recordToolSuccess(toolName: string): void {
  toolFailureTracker.delete(toolName);
}

// ── Tool parameter validation ──
// Validates that LLM-generated tool parameters match the expected schema.
// Returns a descriptive error if validation fails, or null if OK.

/**
 * 归一化工具参数 schema —— 兼容两种注册风格：
 *   - flat（主流，如 browser_* / shell_*）：parameters = { 参数名: { type, description, ... } }
 *   - wrapped（JSON Schema 原生 / Hermes 风格，如 delegate_task/text_to_speech）：
 *     parameters = { type: "object", properties: {...}, required: [...] }
 * 统一返回 { properties, required }；flat 的 required 为 undefined（走逐属性启发式）。
 *
 * ★ 接线修复（2026-10-29）：此前 wrapped 风格直接进入 buildOpenAITools/validateToolParams
 *   的 flat 迭代，生成 {type, properties, required} 三个字符串参数的损坏 schema
 *   （delegate_task 的 tasks/action 对模型完全不可见）。
 *
 * ★ P1 修复（2026-10-30）：此前解包时丢弃顶层 required 数组，导致 delegate_task 的
 *   tasks 被逐属性启发式误判为必填（顶层 required:[] 表达"无参数无条件必填"）。
 *   现保留顶层 required 数组，wrapped schema 的必填性以顶层数组为准。
 */
export interface NormalizedToolParameters {
  properties: Record<string, unknown>;
  /** 顶层 required 数组（wrapped schema 原生表达）；undefined 表示 flat schema 走逐属性启发式 */
  required: string[] | undefined;
}

export function normalizeToolParameters(
  parameters: Record<string, unknown> | undefined
): NormalizedToolParameters {
  if (
    parameters &&
    typeof parameters === "object" &&
    parameters.type === "object" &&
    parameters.properties &&
    typeof parameters.properties === "object"
  ) {
    const req = Array.isArray(parameters.required) ? (parameters.required as string[]) : undefined;
    return { properties: parameters.properties as Record<string, unknown>, required: req };
  }
  return { properties: parameters ?? {}, required: undefined };
}

/**
 * ★ 2026-10-30 修复（v6 压测 Agnes-china 400 错误）：递归剥离 schema 中所有层级的
 *   required 字段。JSON Schema 规范中 required 是对象级别字段（字符串数组），
 *   不是属性内部字段。OpenAI 兼容网关严格校验：属性内部的 required: true/false
 *   会导致 400 "True/False is not of type 'array'"。
 *
 * ★ R29 升级（hermes _sanitize_node legacy 提升）：旧实现**只删不升**——
 *   嵌套对象（document-tools 的表格行/单元格等 items.properties）里作者声明的
 *   required:true 被静默丢弃，模型看不到子字段必填性。现在删除前先把 true
 *   标志提升进父级 required 列表（数组形 required 保留），信息不丢失。
 *   递归处理：properties → items → additionalProperties → allOf → anyOf → oneOf。
 */
function stripNestedRequired(schema: Record<string, unknown>): void {
  // 先收集属性级 legacy true 标志（在删除前），提升进本节点 required 列表
  if (schema.properties && typeof schema.properties === "object") {
    const props = schema.properties as Record<string, Record<string, unknown>>;
    const lifted: string[] = [];
    for (const [key, prop] of Object.entries(props)) {
      if (prop && typeof prop === "object" && prop.required === true) lifted.push(key);
    }
    if (lifted.length > 0) {
      const existing = Array.isArray(schema.required) ? (schema.required as unknown[]).filter((r): r is string => typeof r === "string") : [];
      schema.required = [...existing, ...lifted.filter((k) => !existing.includes(k))];
    }
  }
  if (schema.required !== undefined && !Array.isArray(schema.required)) {
    delete schema.required;
  }
  if (schema.properties && typeof schema.properties === "object") {
    const props = schema.properties as Record<string, Record<string, unknown>>;
    for (const key of Object.keys(props)) {
      stripNestedRequired(props[key]);
    }
  }
  if (schema.items && typeof schema.items === "object") {
    stripNestedRequired(schema.items as Record<string, unknown>);
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    stripNestedRequired(schema.additionalProperties as Record<string, unknown>);
  }
  for (const key of ["allOf", "anyOf", "oneOf"]) {
    const arr = schema[key];
    if (Array.isArray(arr)) {
      for (const sub of arr) {
        if (sub && typeof sub === "object") {
          stripNestedRequired(sub as Record<string, unknown>);
        }
      }
    }
  }
}

/**
 * 把工具声明的参数名/类型渲染成一行可读清单（参数校验失败时回给模型）。
 * 只列名字与类型，不带描述——描述可能很长，而模型此刻需要的是「该填什么」。
 */
export function describeAcceptedParameters(
  definition: { parameters?: Record<string, unknown> } | undefined,
): string[] {
  if (!definition?.parameters) return [];
  const { properties, required } = normalizeToolParameters(definition.parameters);
  return Object.entries(properties).map(([key, schema]) => {
    const p = (schema ?? {}) as Record<string, unknown>;
    const type = typeof p.type === "string" ? p.type : "any";
    const isRequired =
      required !== undefined
        ? required.includes(key)
        : p.required !== false && p.default === undefined && !/optional/i.test(String(p.description ?? ""));
    const enumVals = Array.isArray(p.enum) ? ` (${p.enum.join("|")})` : "";
    return `${key}: ${type}${enumVals}${isRequired ? " [required]" : " [optional]"}`;
  });
}

/**
 * 找出模型传了、但工具 schema 没声明的参数名。
 *
 * ★ 2026-11-26 取证（全量 192 会话参数名普查）：模型会按其它框架的习惯传
 *   `next_thought_needed` / `total_thoughts` / `overwritable` / `taskId` /
 *   `action`（对无 action 的工具）等未声明键。旧实现**静默忽略**——这比报错
 *   更糟：模型以为参数生效，按错误假设继续（例如以为 `total_thoughts` 已设、
 *   以为 `overwritable` 已打开覆盖）。hermes `tools/arg_validation.py`
 *   `flag_unknown_args` 的做法是不拒绝内置工具、只在结果里点名。
 *
 * 排除三类：下划线开头的内部注入键（`_signal` / `_sessionId` / `_parseError`…）、
 * 已由别名归一化消化的键（`workdir`→`cwd`，模型传的确实是本工具认的别名）、
 * 以及 schema 里声明的键。
 */
export function findUnknownToolArguments(
  definition: { parameters?: Record<string, unknown> } | undefined,
  args: Record<string, unknown>,
  acceptedAliases: readonly string[] = [],
): string[] {
  if (!definition?.parameters) return [];
  const { properties } = normalizeToolParameters(definition.parameters);
  const aliasSet = new Set(acceptedAliases);
  return Object.keys(args).filter(
    (key) => !key.startsWith("_") && !aliasSet.has(key) && !(key in properties),
  );
}

/** 工具声明的参数名（不含类型，用于「有效参数」清单）。 */
export function listAcceptedParameterNames(
  definition: { parameters?: Record<string, unknown> } | undefined,
): string[] {
  if (!definition?.parameters) return [];
  return Object.keys(normalizeToolParameters(definition.parameters).properties);
}

/**
 * 把「这些名字不是参数、已被忽略」写进结果 JSON 的 `_warning`（对齐 hermes
 * `flag_unknown_args`）。非 JSON 对象结果（纯文本命令输出等）原样返回。
 *
 * `_warning` 放在对象**最前**：长结果会按头部截断，放末尾会被切掉。
 */
export function flagUnknownToolArguments(
  toolResult: string,
  toolName: string,
  unknown: readonly string[],
  validNames: readonly string[],
): string {
  if (unknown.length === 0) return toolResult;
  let payload: unknown;
  try {
    payload = JSON.parse(toolResult);
  } catch {
    return toolResult;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return toolResult;
  const obj = payload as Record<string, unknown>;
  const unwrap = unknown.includes("arguments")
    ? ' Do not wrap the arguments in an "arguments" field — pass each one at the top level.'
    : "";
  const warning =
    `${unknown.join(", ")}: not a parameter of ${toolName} and was ignored. ` +
    `Valid parameters: ${validNames.join(", ") || "none"}.${unwrap}`;
  const previous = typeof obj._warning === "string" ? obj._warning : undefined;
  if (previous?.includes(warning)) return toolResult;
  return JSON.stringify({ _warning: previous ? `${previous}\n${warning}` : warning, ...obj });
}

export function validateToolParams(
  toolName: string,
  args: Record<string, unknown>,
  definition: { parameters: Record<string, unknown> }
): string | null {
  const { properties: params, required: topLevelRequired } = normalizeToolParameters(definition.parameters);
  for (const [key, schema] of Object.entries(params)) {
    const p = schema as Record<string, unknown>;
    // wrapped schema 以顶层 required 数组为准；flat schema 走逐属性启发式
    const isRequired =
      topLevelRequired !== undefined
        ? topLevelRequired.includes(key)
        : p.required !== false && p.default === undefined && !/optional/i.test(String(p.description ?? ""));
    const value = args[key];

    // Check required parameters
    if (isRequired && (value === undefined || value === null || value === "")) {
      return `Missing required parameter "${key}" for tool "${toolName}". Expected type: ${p.type || "string"}. Description: ${p.description || key}`;
    }

    // Type check if value is provided
    if (value !== undefined && value !== null && p.type) {
      const expectedType = String(p.type);
      const actualType = Array.isArray(value) ? "array" : typeof value;

      // Allow numeric strings for number params (LLM often sends "42" instead of 42)
      if (expectedType === "number" && typeof value === "string") {
        const num = Number(value);
        if (!isNaN(num)) {
          args[key] = num; // auto-coerce
          continue;
        }
      }

      // Allow boolean strings for boolean params
      if (expectedType === "boolean" && typeof value === "string") {
        if (value === "true" || value === "false") {
          args[key] = value === "true"; // auto-coerce
          continue;
        }
      }

      // 回归（2026-10-16 实例任务 worktemp.zip 汇总）：document / create_docx 的
      // paragraphs/tables 等 array 参数被模型以 JSON 字符串形式下发（工具参数序列化习惯），
      // 旧逻辑直接报 "wrong type: expected array, got string"，模型原样重试仍失败，成品文档无法生成。
      // 与 number/boolean 同原理：array/object 参数收到合法 JSON 字符串时自动解析。
      if ((expectedType === "array" || expectedType === "object") && typeof value === "string") {
        try {
          const parsed: unknown = JSON.parse(value);
          const matches =
            expectedType === "array"
              ? Array.isArray(parsed)
              : // object 期望必须是「非数组」对象（typeof [] === "object"，不排数组会误放行）
                parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
          if (matches) {
            args[key] = parsed; // auto-coerce
            continue;
          }
        } catch {
          // 不是合法 JSON → 落到下方真类型错误
        }
      }

      // 注：数字已在上面按 string→number 自动强制转换过，到这里类型不符即为真不符
      //（原条件里 `!(expectedType === "number" && actualType === "number")` 恒为 true，
      //  是无作用的死代码，已移除。）
      if (expectedType !== actualType) {
        return `Parameter "${key}" for tool "${toolName}" has wrong type: expected ${expectedType}, got ${actualType}. Value: ${JSON.stringify(value).slice(0, 100)}`;
      }
    }
  }
  return null;
}

// ── Shared message types ──

export interface ToolCallEntry {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

export interface ConversationMessage {
  role: string;
  content: string | null | ChatContent[];
  tool_calls?: ToolCallEntry[];
  tool_call_id?: string;
  name?: string;
}

/** Messages passed to the LLM API (content can be multimodal) */
export interface LLMMessage {
  role: string;
  content: string | null | ChatContent[];
  tool_calls?: unknown[];
  tool_call_id?: string;
  name?: string;
}

export interface OpenAIToolEntry {
  type: string;
  function: {
    name: string;
    description: string;
    parameters: {
      type: string;
      properties: Record<string, unknown>;
      required: string[];
    };
  };
}

// ── Result types ──

export interface TryCallLLMResult {
  reply: string;
  tokensUsed: number;
  contextTokens?: number;
  /** contextTokens 是否来自本地估算（true 表示 provider 未上报 usage，为估算值） */
  contextTokensEstimated?: boolean;
  /** 当前模型真实的上下文窗口（分母），由 model-context-window 解析，已考虑用户设置 */
  contextLimit?: number;
  /** 分母来源：user | provider | catalog | fallback，供 UI 标注可信度 */
  contextLimitSource?: "user" | "provider" | "catalog" | "fallback";
  duration: number;
  permissionRequests: Array<{ id: string; operation: string; description: string; target: string }>;
  toolsExecuted: boolean;
  files: Array<{ path: string; size: number; downloadUrl: string }>;
  /**
   * 终态失败盖码（hermes turn_failure_copy stamp_failure 语义）：
   * 终态失败结果必带 failure_reason（FailoverReason 值或站内码）+
   * failure_retryable，供错误呈现层给出具体描述而非 unknown。
   * 成功返回时两个字段均为 undefined。
   */
  failureReason?: string;
  failureRetryable?: boolean;
  /**
   * 本回合的**最终**思考轨迹快照（2026-10-11）。
   *
   * 由 gateway 放进终结 `done` 事件下发，作为「任务完成后还能展开看」的
   * 权威来源：它取自 return 的那一刻，因此包含了完成声明对账等**在流式
   * done 之后**才写入轨迹的条目，与落盘内容完全一致。
   * 没有它时，一旦模型没产出正文（走空回复/全 provider 失败分支），
   * 用户就既看不到轨迹、也收不到 done。
   */
  thinkingTrace?: ThinkingStep[];
  /**
   * R20B（hermes turn_tool_tally export 语义）：本回合工具调用台账。
   * attempted = 所有进入执行入口的调用（含解析失败/护栏/审批拒绝）；
   * refused = 执行前被正向拒绝的调用（护栏高险硬拦/循环守卫/插件 block/
   * 审批门/熔断）。**仅当 attempted > 0 时随结果下发**（hermes export
   * 只在有调用时附加字段，保持结果形态稳定）。
   */
  toolCallsAttempted?: number;
  toolCallsRefused?: number;
  toolCallsRefusedNames?: string[];
}

export interface CallLLMOnceResult {
  message: { role: string; content: string | null; tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }> };
  tokensUsed: number;
  promptTokens: number;
  classifiedError?: ClassifiedError;
  /** Response time in milliseconds for observability and provider ranking. */
  responseMs?: number;
  /** provider 原始 usage 对象（未解析）——供 normalizeUsage 提取缓存命中 token。 */
  usageDetails?: unknown;
  /** ★ hermes 对齐 R10：流正常结束但 finish_reason==="length"（max_tokens 截断）。
   *  主循环据此调 checkTruncation 决定回灌续写 nudge 或中止。此前该信号只在
   *  streamReadError 分支被消费，正常 length 截断完全不进恢复路径（死区）。 */
  truncatedByLength?: boolean;
  /** ★ hermes 对齐 R10：流内重复看门狗已中断（REPETITION_LOOP_INTERRUPTED）。 */
  runawayDetected?: boolean;
  /** R41：本地构造请求体失败（非 provider 故障）——caller 不记 provider 失败/重试，直接结束本回合。 */
  localBuildFailed?: boolean;
}

export interface ParseStreamingResponseResult {
  message: { role: string; content: string | null; tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }> };
  tokensUsed: number;
  promptTokens: number;
  /** Response time in milliseconds for observability and provider ranking. */
  responseMs?: number;
  /** provider 原始 usage 对象（未解析）——供 normalizeUsage 提取缓存命中 token。 */
  usageDetails?: unknown;
  /** ★ hermes 对齐 R10：流正常结束但 finish_reason==="length"（max_tokens 截断） */
  truncatedByLength?: boolean;
  /** ★ hermes 对齐 R10：流内重复看门狗已中断 */
  runawayDetected?: boolean;
}

// ── Tool cache types ──

export interface ToolResultCacheEntry {
  result: string;
  timestamp: number;
}

const TOOL_CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const TOOL_CACHE_MAX = 100;

// ── EventLedger type (mirrors the lazy-resolved type from AgentModelExecutor) ──

export interface EventLedgerLike {
  append(type: LedgerEventType, data: Record<string, unknown>, opts?: { agentId?: string; sessionId?: string; causedBy?: number; duration?: number }): number;
  recordToolExecution(toolName: string, params: Record<string, unknown>, result: unknown, duration: number, opts?: { agentId?: string; sessionId?: string }): { callSeq: number; resultSeq: number };
  query(q: Record<string, unknown>): LedgerEntry[];
  snapshot(): Record<string, unknown>;
}

// ── Dependencies interface ──

export interface LLMCallerDeps {
  config: ModelConfig;
  providers: ProviderConfig[];
  persona: PersonaConfig;
  registeredTools: Map<string, { definition: ToolDefinition; handler: (params: Record<string, unknown>) => Promise<unknown>; checkFn?: () => boolean; dynamicSchemaOverrides?: () => Partial<ToolDefinition> }>;
  conversationHistory: Map<string, Array<SessionHistoryEntry>>;
  maxHistoryLength: number;
  providerStats: Map<string, { successCount: number; failureCount: number; lastError?: string; lastErrorType?: string }>;
  pluginManager: import("@evoclaw/core").PluginManager | null;
  registry: ServiceRegistry;
  sessionManager: import("./session-manager").SessionManager | null;
  pendingOperations: Map<string, { sessionId: string; message: string; requestId: string; toolName: string; toolArgs: Record<string, unknown> }>;
  toolResultCache: Map<string, ToolResultCacheEntry>;
  // Session persistence deps
  sessionDataDir: string;
  /** 工作区根目录（agent-model-executor 的 workspacePath）。磁盘文件核验用它解析相对路径。 */
  workspacePath?: string;
  sessionPersistenceEnabled: boolean;
  autoCompactionEnabled: boolean;
  compactionTokenThreshold: number;
  compactionManager: import("./compaction-manager").CompactionManager | null;
  /** 空闲触发压缩阈值（秒）；0/undefined = 关闭（默认）。对标 hermes idle_compact_after_seconds。 */
  idleCompactAfterSeconds?: number;
  /** 空闲触发压缩的会话活动/产出追踪器。 */
  idleCompactionTracker?: import("./idle-compaction").IdleCompactionTracker;
  /** R11 GAP-23：todo 快照提供器（压缩后重注入活跃 todo；无活跃项返回 null）。 */
  todoSnapshotProvider?: (sessionId: string) => string | null;
  lifecycleManager: import("./agent-lifecycle").AgentLifecycleManager | null;
  memoryHub: { getLongTerm(): { store(entry: import("@evoclaw/core").MemoryEntry): Promise<import("@evoclaw/core").MemoryEntry>; search(query: import("@evoclaw/core").MemorySearchQuery): Promise<import("@evoclaw/core").MemorySearchResult[]> } } | null;
  // Callbacks for provider stats
  recordProviderSuccess: (id: string, latencyMs?: number) => void;
  recordProviderFailure: (id: string, error: string, errorType?: string) => void;
  // EventLedger resolver
  getEventLedger: () => EventLedgerLike | null;
  // Execution checkpoint store (optional — enables durable execution)
  executionCheckpointStore?: ExecutionCheckpointStore;
  // Human-in-the-Loop approval manager (optional — enables approval workflow)
  humanApprovalManager?: HumanApprovalManager;
  // P3 审批连续拒绝熔断（会话级；threshold<=0 时关闭）
  approvalDenialBreaker?: import("./approval-denial-breaker").ApprovalDenialBreaker;
  // 用户 chat 明确同意后清零熔断计数
  resetApprovalDenials?: (sessionId: string) => void;
  // Eval runner (optional — enables evaluation system)
  evalRunner?: import("./evals").EvalRunner;
  // Planning & Reflection integration (optional — enables Plan→Reflect→Replan)
  recordToolTrace?: (sessionId: string, toolName: string, params: Record<string, unknown>, result: unknown, success: boolean, duration: number, error?: string) => void;
  checkAndReflect?: (sessionId: string) => Promise<import("./reflection-engine").ReflectionResult | null>;
  // Planning step update (optional — enables plan progress tracking)
  updatePlanStep?: (sessionId: string, stepId: string, update: { status: string; result?: string; error?: string }) => void;
  // Guardrails integration (optional — enables input/output/tool safety checks)
  checkInputGuardrail?: (input: string) => import("./guardrails").GuardrailResult;
  checkOutputGuardrail?: (output: string) => import("./guardrails").GuardrailResult;
  checkToolGuardrail?: (toolName: string, args: Record<string, unknown>) => import("./guardrails").GuardrailResult;
  // Observability integration (optional — enables trace/span recording)
  observability?: import("./agent-observability").AgentObservability;
  /**
   * 工具执行 span 归属的当前 trace ID。
   * ★ P0-1 会话级 deps 缓存副作用修复（2026-11-06）：字符串形态会在
   *   deps 缓存构建那一刻被钉死（首个调用者的会话），后续会话的工具 span
   *   全记到别人的 trace 名下。executor 改为传函数——调用点每次动态解析。
   */
  currentTraceId?: string | ((sessionId: string) => string | undefined);
  // Stale Context integration (optional — records tool result timestamps for staleness tracking)
  recordStaleContext?: (sessionId: string, toolName: string) => void;
  // Steer integration (optional — injects real-time instructions into conversation)
  getSteerMessage?: (sessionId: string) => string | null;
  // Semantic intent classifier (optional — replaces keyword matching for intent routing)
  semanticIntentClassifier?: { classifyIntent(message: string): Promise<{ category: string; score: number } | null> };
  // Pending approval commands (optional — enables chat-based approval for rejected shell commands)
  pendingApprovalCommands?: Map<string, { command: string; rejectedAt: number }>;
  // Iteration budget (optional — enables Hermes-style budget tracking with Grace Call)
  iterationBudget?: import("./iteration-budget").IterationBudget;
  // ContextEngine result (optional — enables layered context with frozen/ephemeral separation)
  contextEngineResult?: import("./context-engine").LayeredContextResult;
  // ContextPruning manager (optional — enables soft trim and hard clear of tool results)
  contextPruningManager?: import("./context-pruning").ContextPruningManager;
  // Token usage tracker (optional — enables real-time token/cost tracking)
  tokenUsageTracker?: import("./token-usage-tracker").TokenUsageTracker;
  // RecordingManager task ID (optional — enabled by AgentModelExecutor per run)
  recordingTaskId?: string;
  // 会话级工具组单调并集存储（P0-2：buildOpenAITools 的 baseTools 出参回写）
  toolGroupStore?: Map<string, Set<string>>;
  // Service-gated tools: TTL-cached check_fn evaluator (optional — filters unavailable tools before sending to LLM)
  // Inspired by hermes-agent's registry._check_fn_cached (30s TTL, fail-safe).
  checkFnEvaluator?: (checkFn: () => boolean) => boolean;
  // ★ P0-4：运行时缓存稳定性分析器（optional — 每轮 API 调用前评估 request prefix
  // 稳定性，检测 anti-pattern 并输出诊断日志）。未提供时跳过稳定性分析。
  promptCacheStability?: import("./prompt-cache-stability").PromptCacheStabilityManager;
  // ★ P0-5：volatile 区域起始索引（skills 消息/动态尾/user 消息在消息数组中的
  // 位置）。由 tryCallLLM 按布局 [sys, ...history, skills?, tail?, user] 记录，
  // Anthropic 原生路径据此把 volatile system 消息合并进 user 消息（避免 system
  // 参数逐轮变化毒化 history 缓存）。
  volatileSystemStartIdx?: number;
  // ★ P0-5：CacheTracer（optional — 记录每次 LLM 调用的真实 cache 命中 token
  // （provider usage cache_read_input_tokens），周期性输出 token 加权命中率）。
  // 未提供时跳过 trace 记录。
  cacheTracer?: import("./cache-trace").CacheTracer;
  // End-to-end cancellation signal (optional — aborts in-flight LLM calls and tool executions).
  // Set by AgentModelExecutor.abortSession(sessionId); propagated through callLLMOnce,
  // the tool execution retry loop, and HTTP transport (nativeFetch already accepts a signal).
  // When aborted, tryCallLLM stops dispatching new tool rounds and returns the best
  // reply accumulated so far (or a cancellation notice if nothing was produced yet).
  abortSignal?: AbortSignal;
  /**
   * R23K：会话所属 agentId 解析器（可选）。assistant 轮持久化用它归属到正确的
   * agent 会话目录——此前硬编码 "default"，ACP/路由 agent（如 "acp-agent"）的
   * 轮次被写进 default 树，重启后 reloadSessionHistory（按真实 agentId 读）看不到。
   * 由 AgentModelExecutor 装配（其 _currentAgentBySession 已持有该映射）。
   */
  agentIdForSession?: (sessionId: string) => string;
  /**
   * R28：按 agent 解析工具策略的单一判定面（AgentRouter 的 toolPolicy +
   * ToolPolicyManager 的命名策略）。由 executor 从注册表动态解析，避免
   * llm-caller 与 security 形成模块级环；未提供时保持旧行为（不裁剪）。
   */
  isToolAllowedForAgent?: (agentId: string, toolName: string) => boolean;
}

// ── Helper: tool cache ──

/**
 * 生成可读的工具操作摘要（进度反馈用）。
 * 针对编程任务高频工具（file_write/delete, shell_exec 等）生成友好提示。
 */
function formatToolSummary(toolName: string, args: Record<string, unknown>): string {
  switch (toolName) {
    case "file_write": {
      const p = String(args.path || "");
      const content = String(args.content || "");
      const sizeKB = (content.length / 1024).toFixed(1);
      // action=modify 覆盖已有文件；create（默认）新建文件
      return args.action === "modify"
        ? `✏️ 修改文件: ${p} (${sizeKB} KB)`
        : `📝 创建文件: ${p} (${sizeKB} KB)`;
    }
    case "file_delete": {
      const p = String(args.path || "");
      return `🗑️ 删除文件: ${p}`;
    }
    case "file_read": {
      const p = String(args.path || "");
      return `📖 读取文件: ${p}`;
    }
    case "file_list": {
      const dir = String(args.path || String(args.dir || ""));
      return `📂 列出目录: ${dir || "."}`;
    }
    case "shell_exec": {
      const cmd = String(args.command || "");
      // 截断长命令
      const short = cmd.length > 80 ? cmd.slice(0, 80) + "..." : cmd;
      return args.background === true
        ? `🚀 后台启动: ${short}`
        : `🔧 执行命令: ${short}`;
    }
    case "process_manage": {
      const action = String(args.action || "");
      const sid = String(args.session_id || "");
      const shortSid = sid.length > 12 ? `${sid.slice(0, 12)}...` : sid;
      return `⚙️ 进程管理: ${action}${shortSid ? ` (${shortSid})` : ""}`;
    }
    case "web_search": {
      const q = String(args.query || "");
      return `🔍 搜索: ${q}`;
    }
    case "web_fetch": {
      const url = String(args.url || "");
      return `🌐 获取网页: ${url.slice(0, 60)}`;
    }
    case "code_exec":
    case "python_exec": {
      const code = String(args.code || "");
      const firstLine = code.split("\n").find(l => l.trim().length > 0)?.trim() || "";
      const short = firstLine.length > 60 ? firstLine.slice(0, 60) + "..." : firstLine;
      return `🐍 执行代码: ${short}`;
    }
    default:
      return `🔧 执行工具: ${toolName}`;
  }
}

/**
 * 生成工具完成后的可读摘要（进度反馈用）。
 */
export function formatToolResultSummary(toolName: string, args: Record<string, unknown>, result: string): string {
  // 尝试解析结果
  let parsed: Record<string, unknown> | null = null;
  try { parsed = JSON.parse(result); } catch { /* not JSON */ }

  const success = parsed ? (parsed.success !== false) : !result.includes('"error"');

  switch (toolName) {
    case "file_write": {
      const p = String(args.path || "");
      // action=modify 覆盖已有文件；create（默认）新建文件
      return args.action === "modify"
        ? (success ? `✅ 已修改: ${p}` : `❌ 修改失败: ${p}`)
        : (success ? `✅ 已创建: ${p}` : `❌ 创建失败: ${p}`);
    }
    case "file_delete": {
      const p = String(args.path || "");
      return success ? `✅ 已删除: ${p}` : `❌ 删除失败: ${p}`;
    }
    case "file_read": {
      const p = String(args.path || "");
      return `✅ 已读取: ${p}`;
    }
    case "file_list": {
      const dir = String(args.path || String(args.dir || ""));
      // 尝试提取文件数量
      const count = parsed && Array.isArray(parsed.files) ? parsed.files.length : undefined;
      return count !== undefined ? `✅ 列出 ${count} 个文件` : `✅ 列出目录: ${dir || "."}`;
    }
    case "shell_exec": {
      const cmd = String(args.command || "");
      const short = cmd.length > 50 ? cmd.slice(0, 50) + "..." : cmd;
      // 后台启动不是完成：显示「已启动」而不是「命令完成」。
      if (parsed?.background === true && parsed?.status === "running") {
        const sid = typeof parsed.sessionId === "string" ? parsed.sessionId : "";
        return `🚀 后台已启动${sid ? ` (${sid})` : ""}: ${short}`;
      }
      // 尝试提取执行时间
      const duration = parsed?.duration as number | undefined;
      const timeStr = duration ? ` (${duration}ms)` : "";
      // ★ 2026-11-26（同 shell-result-hints 一类）：grep/diff/test 的 1 是
      //   「非零但正常」，shell_exec 已标 non_error_exit + exit_code_meaning。
      //   进度行若仍显示「❌ 命令失败」，就等于在 UI 层把刚消掉的误判又加回来。
      if (parsed?.non_error_exit === true) {
        const meaning = typeof parsed.exit_code_meaning === "string" ? `（${parsed.exit_code_meaning}）` : "";
        return `✅ 命令完成${meaning}${timeStr}: ${short}`;
      }
      return success ? `✅ 命令完成${timeStr}: ${short}` : `❌ 命令失败: ${short}`;
    }
    case "process_manage": {
      const action = String(args.action || "");
      if (action === "list") {
        const count = Array.isArray(parsed?.processes) ? parsed.processes.length : undefined;
        return count !== undefined ? `⚙️ 进程列表: ${count} 个会话` : "⚙️ 进程列表";
      }
      if (action === "wait") {
        const status = typeof parsed?.status === "string" ? parsed.status : "";
        return status === "exited"
          ? `⚙️ 等待结束: 退出码 ${parsed?.exitCode ?? "unknown"}`
          : "⚙️ 等待超时: 进程仍在运行";
      }
      return success ? `⚙️ 进程 ${action} 完成` : `❌ 进程 ${action} 失败`;
    }
    case "web_search": {
      const q = String(args.query || "");
      const count = parsed?.results ? String(parsed.results).split(",").length : undefined;
      return count !== undefined ? `✅ 搜索完成: "${q}" (${count} 条结果)` : `✅ 搜索完成: "${q}"`;
    }
    case "web_fetch": {
      const url = String(args.url || "");
      return `✅ 已获取: ${url.slice(0, 60)}`;
    }
    default: {
      return success ? `✅ ${toolName} 完成` : `❌ ${toolName} 失败`;
    }
  }
}

// ── Helper: strip data URI prefix ──
// "data:image/png;base64,XXXX" → "XXXX"; returns "" if not a data URI.
// Used by the multimodal input path to extract raw base64 for audio/file parts.
function stripDataUriPrefix(dataUri: string): string {
  const idx = dataUri.indexOf("base64,");
  return idx >= 0 ? dataUri.slice(idx + 7) : "";
}

// ── Helper: parse MIME type from data URI ──
// "data:image/png;base64,..." → "image/png"; returns "" if not parseable.
// Used by provider adapters to avoid hardcoding MIME types.
export function parseMimeTypeFromDataUri(dataUri: string): string {
  const match = /^data:([^;,]+)/i.exec(dataUri);
  return match ? match[1] : "";
}

/** Anthropic 接受的四种内联图片格式（按魔数判定，避免 media_type 与字节不符导致 400 并污染历史） */
const ANTHROPIC_IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

/**
 * ★ R48（hermes 5a68d8cd2fb + 9f0b58add9c）：Anthropic 校验 inline base64 的
 * media_type 与魔数字节是否一致；调用方常硬编码 `image/png`，真实 JPEG 会被
 * 400 且错误块留在历史里、每轮重放都失败。按字节头判定格式，仅在字节无法
 * 识别或不是 Anthropic 支持的图片格式时回退到 data-URL 标签。
 * 仅解码头部 ≤ 24 字节用于识别，不解码整段载荷。
 */
export function sniffAnthropicImageMediaType(base64: string, hint: string): string {
  const head = base64.slice(0, 32).replace(/\s+/g, "");
  const trimmed = head.slice(0, head.length - (head.length % 4));
  if (!trimmed) return hint;
  try {
    const info = detectFromBytes(Buffer.from(trimmed, "base64"));
    if (info && ANTHROPIC_IMAGE_MIME_TYPES.has(info.mimeType)) return info.mimeType;
  } catch { /* 非法 base64 头：回退标签 */ }
  return hint;
}

// ── Helper: find last message index with given role ──
// P0-5：易变内容（skills 段/动态尾）插入「最后一条 user 消息之前」时使用。
// 找不到返回 -1（调用方回退为 push 到末尾）。
//
// ★ P1 优化（建议3）：WeakMap 缓存——同一 messages 数组引用在单次 tryCallLLM
//   内被多次查询（prevUserIdx / pos），缓存避免重复 O(n) 扫描。
//   WeakMap 键为数组引用，数组被替换时自动失效，安全无内存泄漏。
const _lastIndexCache = new WeakMap<Array<{ role: string; content?: unknown }>, Map<string, number>>();

/**
 * ★ R15（hermes #101889 / _warn_reclamation_no_op 去重）：pruner below-gate
 * 锁死的 per-session 去重标记。会话超阈值但裁剪回收量反复不达 min-reclaim
 * 门时，按会话只警告一次（pruner 产出实际裁剪时解除），避免逐轮刷日志。
 * 模块级 Set（与 idle tracker 同生命周期），会话结束无需显式清理（上限
 * 受会话总数约束，条目为短字符串）。
 */
const pruneBelowGateWarned = new Set<string>();

function lastIndexOfRole(
  messages: Array<{ role: string; content?: unknown }>,
  role: string,
): number {
  let cache = _lastIndexCache.get(messages);
  if (!cache) {
    cache = new Map();
    _lastIndexCache.set(messages, cache);
  }
  const cached = cache.get(role);
  if (cached !== undefined) return cached;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === role) {
      cache.set(role, i);
      return i;
    }
  }
  cache.set(role, -1);
  return -1;
}

// ── Helper: Anthropic 原生路径 volatile system 消息合并（P0-5）──
// convertMessagesToAnthropic 把全部 system 消息提升进顶层 system 参数，而
// Anthropic 缓存流 = system + messages 连续前缀——逐轮变化的 system 参数字节
// 会毒化其后的 history 缓存。把 volatile 区域（skills 段/动态尾/创造性指令）
// 的 system 消息合并进最后一条 user 消息后，system 参数只剩 frozen + ephemeral
// （会话内字节稳定）→ history 可进缓存。内容为前缀拼接，语义等价。
// 在 tryCallLLM 层（轮循环前）一次性调用；压缩重试重建路径需再次调用。
function mergeVolatileSystemIntoUser(
  messages: Array<LLMMessage>,
  volatileStartIdx: number,
): Array<LLMMessage> {
  if (volatileStartIdx < 0 || volatileStartIdx >= messages.length) {
    return messages;
  }
  const volatileParts: string[] = [];
  const kept: Array<LLMMessage> = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "system" && i >= volatileStartIdx) {
      volatileParts.push(typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""));
    } else {
      kept.push(m);
    }
  }
  if (volatileParts.length === 0) {
    return messages;
  }
  const lastUserIdx = lastIndexOfRole(kept, "user");
  const prefix = volatileParts.join("\n\n");
  if (lastUserIdx >= 0) {
    const last = kept[lastUserIdx];
    kept[lastUserIdx] = typeof last.content === "string"
      ? { ...last, content: `${prefix}\n\n${last.content}` }
      : { ...last, content: [{ type: "text", text: prefix }, ...(Array.isArray(last.content) ? last.content : [])] };
  } else {
    kept.push({ role: "user", content: prefix });
  }
  return kept;
}

/**
 * v34 T4：裁剪接力消息，保证 OpenAI/Anthropic 消息序列合法。
 *
 * 跨 provider 接力时，接力段可能以一条 assistant tool_calls 结尾而对应的
 * tool 结果尚未产生（provider 在工具执行前就失败），或反过来孤立的 tool 消息
 * 找不到它的 assistant 调用。两种形态都会被网关 400 拒绝，让整个 failover
 * 变成"换个人重犯同样的错"。这里只保留**完整配对**的尾部：
 *   - assistant(tool_calls) 后必须紧跟全部 tool_call_id 对应的 tool 消息；
 *   - 任何找不到配对 assistant 的 tool 消息丢弃。
 * 纯文本 assistant 消息始终保留（它是进展的一部分）。
 */
export function pruneUnpairedToolMessages(messages: LLMMessage[]): LLMMessage[] {
  const kept: LLMMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "tool") {
      // 孤立 tool 消息（上一个 kept 不是带 tool_calls 的 assistant）→ 丢弃
      const prev = kept[kept.length - 1];
      if (!prev || prev.role !== "assistant" || !prev.tool_calls?.length) continue;
      kept.push(m);
      continue;
    }
    if (m.role === "assistant" && m.tool_calls?.length) {
      // 收集紧随其后的 tool 结果，缺任何一个即整条 assistant 丢弃（其后的
      // tool 消息会因失去配对而一并被丢弃）。
      const pending = new Set(
        m.tool_calls.map((c) => (c as { id?: string })?.id).filter((id): id is string => typeof id === "string"),
      );
      let j = i + 1;
      const results: LLMMessage[] = [];
      while (j < messages.length && messages[j].role === "tool" && pending.size > 0) {
        const id = (messages[j] as { tool_call_id?: string }).tool_call_id;
        if (id && pending.has(id)) pending.delete(id);
        results.push(messages[j]);
        j++;
      }
      if (pending.size > 0) continue; // 未配齐 → 跳过整段
      kept.push(m, ...results);
      i = j - 1;
      continue;
    }
    kept.push(m);
  }
  return kept;
}

function cleanToolCache(cache: Map<string, ToolResultCacheEntry>): void {
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (now - entry.timestamp > TOOL_CACHE_TTL) {
      cache.delete(key);
    }
  }
  if (cache.size > TOOL_CACHE_MAX) {
    const entries = Array.from(cache.entries())
      .sort((a, b) => b[1].timestamp - a[1].timestamp);
    cache.clear();
    for (let i = 0; i < TOOL_CACHE_MAX && i < entries.length; i++) {
      cache.set(entries[i][0], entries[i][1]);
    }
  }
}

// ── Idempotency cache for write operations ──
// Prevents duplicate file writes/deletes when the LLM retries
// a tool call with identical parameters within the TTL window.
const idempotencyCache = new Map<string, { result: string; timestamp: number }>();
const IDEMPOTENCY_TTL = 5 * 60 * 1000; // 5 minutes
const IDEMPOTENCY_MAX = 200;
// ★ 2026-10-27 工具合并后：email / scheduler 复合工具同时覆盖只读 action
// （list_inbox / list / add_account），结果非 args 纯函数、不可整体幂等，
// 故不再加入（旧 email_send / scheduler_create / scheduler_delete 已合并消失）。
const IDEMPOTENT_TOOLS = new Set([
  "file_write", "file_delete",
]);

/** 工具结果进入上下文的体积上限（字符）。超出则截断并附提示。 */
// ★ 2026-10-26 修复：工具结果截断从 12K 降到 4K。
//   创造性任务中模型过度调用 shell_exec/file_read，每个结果 2-5K 字符。
//   5 轮 × 3 工具调用 × 4K = 60K 字符上下文，加上系统提示和工具定义，
//   单轮 token 消耗可达 100K+。4K 上限足以保留关键信息，同时大幅降低
//   上下文体积，加快每轮 LLM 调用速度。
const TOOL_RESULT_MAX_CHARS = 4_000;

/**
 * 截断过大的工具结果，避免单个返回值吃掉大量上下文。
 *
 * 事故（2026-10-28）：email / list_inbox 返回 22K 字符，旧的"首尾拼接"
 * 截断让模型只能看到头尾两段邮件，中间整段丢失，整理摘要因此不完整。
 * 改为 JSON 结构感知截断：保留前 N 条**完整**元素 + 总数，截断后仍是
 * 结构清晰的 JSON，模型可直接消费；非 JSON 输出（shell/日志）保留头部主干。
 */
export function truncateToolResult(text: string, maxChars: number = TOOL_RESULT_MAX_CHARS): string {
  if (typeof text !== "string" || text.length <= maxChars) return text;

  const note = (extra: string) =>
    `\n\n...[结果过长已截断：原文 ${text.length} 字符${extra}]...\n\n`;

  // JSON 结构感知截断
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    // ★ R12：exec 结果（{success, exitCode, output, stderr, error, ...}）没有
    //   大数组字段，旧逻辑返回 null → 落到下面「丢弃尾部」的兜底，exitCode/
    //   error 与输出末尾的失败摘要一起丢失。先只压缩 output 字段（头尾保留）。
    const execTrimmed = truncateExecJson(text, maxChars);
    if (execTrimmed !== null) return execTrimmed;

    const jsonResult = truncateJsonResult(text, maxChars);
    if (jsonResult !== null) {
      return jsonResult + note("，已按结构保留前段完整条目");
    }

    // ★ R41（ec9175fb7f 同源）：大 JSON 对象但没有超预算数组时，旧逻辑落到
    //   下面的裸 slice —— 切出半截 JSON 再拼中文说明，JSON.parse 必失败。
    //   改为按字段做带标记截断后重新序列化，结果仍是合法 JSON；截断说明
    //   写在 `__truncated_note` 字段内（不能拼在 JSON 之后）。
    const legal = truncateJsonFields(text, maxChars);
    if (legal !== null) return legal;
  }

  // 非 JSON 输出：保留头部（主干信息密度最高），尾部丢弃并如实告知
  const budget = Math.max(0, maxChars - 160);
  return text.slice(0, budget) + note(`，尾部 ${text.length - budget} 字符已丢弃`);
}

/**
 * 解析单次工具执行的外层超时（毫秒）。
 *
 * 对标 hermes-agent `_declared_deadline_floor`：工具**声明的** deadline 不能被
 * 外层通用超时提前截断。shell_exec 声明 `timeout` 最大 1200s，但旧实现外层
 * 固定 300s / 并行批次 600s → 模型明确要求 `timeout: 600` 的长任务在 300s
 * 被误杀，返回误导性的 "timed out after 300s"（工具本身才刚开始执行）。
 * 这里取 max(300s 地板, 声明值 + 5s 宽限)，上限 1260s（工具自身上限 1200s）。
 */
export function resolveToolTimeoutMs(toolName: string, args: Record<string, unknown>): number {
  // process_manage wait 最长 300s（schema 上限），外层必须留够。
  // 否则 30s 默认超时会在工具自己的 deadline 前把一次正常的长等待判死。
  if (toolName === "process_manage") return 310_000;
  if (toolName === "shell_exec" || toolName === "execute_code") {
    const declaredSec = Number(args.timeout);
    const declaredMs = Number.isFinite(declaredSec) && declaredSec > 0 ? declaredSec * 1000 : 0;
    // 5s 宽限让工具自己的超时处理（kill 进程树/收集部分输出/恢复提示）先完成
    return Math.min(Math.max(300_000, declaredMs + 5_000), 1_260_000);
  }
  return toolName.startsWith("browser_") ? 300_000 : 30_000;
}

/**
 * 对 JSON 结果做结构感知截断：找到第一个超预算的数组字段，保留前 N 条完整元素，
 * 并在数组末尾插入总数标记。返回 null 表示不适合 JSON 截断（解析失败 / 无超预算数组）。
 */
function truncateJsonResult(text: string, maxChars: number): string | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null; // 非法 JSON（shell 输出等）——回退普通截断
  }

  const MAX_ARRAY_CHARS = Math.floor(maxChars * 0.7);

  // root 本身就是数组
  if (Array.isArray(data)) {
    const t = truncateJsonArray(data, MAX_ARRAY_CHARS);
    return t ? JSON.stringify(t) : null;
  }

  if (!data || typeof data !== "object") return null;

  const obj = data as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!Array.isArray(obj[key])) continue;
    const arr = obj[key] as unknown[];
    if (arr.length < 2) continue;
    if (JSON.stringify(arr).length <= MAX_ARRAY_CHARS) continue;
    const t = truncateJsonArray(arr, MAX_ARRAY_CHARS);
    if (!t) continue;
    obj[key] = t;
    return JSON.stringify(obj);
  }
  return null;
}

/**
 * 截断「没有超预算数组」的大 JSON 对象/字符串：递归把超长字符串字段替换为
 * 带省略计数的前缀，再重新序列化。
 *
 * 契约：返回 null 表示无需截断（原样交给调用方）；返回字符串时**必然是
 * 合法 JSON**（含 `__truncated_note` 说明字段）。这是 `truncateToolResult`
 * 对 JSON 的最后一道结构保护——绝不允许把 JSON 裸 slice 成半截。
 */
function truncateJsonFields(text: string, maxChars: number): string | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }

  const budget = Math.max(0, maxChars - 200);
  let truncated = false;

  const shrink = (val: unknown): unknown => {
    if (typeof val === "string") {
      if (val.length <= 512) return val;
      truncated = true;
      const keep = 256;
      return val.slice(0, keep) + `...[truncated ${val.length - keep} of ${val.length} chars]`;
    }
    if (Array.isArray(val)) {
      const items = val.map(shrink);
      if (items.length > 20) {
        truncated = true;
        return [...items.slice(0, 20), `...(共 ${val.length} 项，仅保留前 20 项)`];
      }
      return items;
    }
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) out[k] = shrink(v);
      return out;
    }
    return val;
  };

  const shrunk = shrink(data);
  if (!truncated) return null;

  const payload: Record<string, unknown> = shrunk && typeof shrunk === "object" && !Array.isArray(shrunk)
    ? { ...(shrunk as Record<string, unknown>) }
    : { __root: shrunk };
  const note = `结果过长已截断：原文 ${text.length} 字符（超长字符串/超量数组仅保留前缀与计数）`;
  payload.__truncated_note = note;

  let out = JSON.stringify(payload);
  if (out.length > maxChars) {
    // 仍超预算（字段极多）：退化为前缀预览，但以 JSON 字符串包裹，保持可解析
    out = JSON.stringify({ __truncated_note: note, __preview: out.slice(0, Math.max(0, budget)) });
  }
  return out;
}

/**
 * 截断数组：保留前 N 条完整元素（序列化后不超预算），末尾插入总数标记。
 * 标记以字符串形式混入数组——模型可读、信息自描述，且不破坏"这是个列表"的语义。
 */
function truncateJsonArray(arr: unknown[], budget: number): unknown[] | null {
  const serialized = arr.map(v => JSON.stringify(v));
  let used = 0;
  let kept = 0;
  for (const s of serialized) {
    const cost = used === 0 ? s.length : s.length + 2; // 元素 + 分隔符
    if (used + cost > budget && kept > 0) break;
    used += cost;
    kept++;
  }
  if (kept >= arr.length) return null; // 无需截断

  const keptItems = serialized.slice(0, kept).map(s => JSON.parse(s));
  const marker =
    `...(共 ${arr.length} 条，仅保留前 ${kept} 条；` +
    `如需其余请缩小 limit/since，或按 uid 用 get_email 单查)`;
  return [...keptItems, marker];
}

/**
 * 工具结果缓存豁免：命令执行类工具。
 *
 * 评测事故（2026-10-15 eval15 t01）：shell_exec 结果在 300s TTL 内按
 * 精确 args 缓存。模型修了 src/index.js 后重跑同一命令
 * `node .../index.js add 3 4`，命中缓存拿到**修复前**的旧输出
 * （用法提示，exit 1），误判「修复无效」反复改 5+ 轮仍失败。
 * 文件内容变了 → 同一命令的输出也变 → 结果不是 args 的纯函数，
 * 命令执行类工具一律不走结果缓存（写操作另有幂等缓存，不受影响）。
 */
export const NO_RESULT_CACHE_TOOLS = new Set([
  "shell_exec",
  "execute_code",
  "run_python",
  "run_node",
  // 浏览器工具：页面状态是跨调用共享的活对象（当前标签/DOM 随导航与交互变化），
  // 结果不是 args 的纯函数。评测事故（2026-10-15 browser-eval b05/b07）：
  // browser_navigate 命中结果缓存 → 导航被跳过执行 → 只读工具（browser_get/js_eval）
  // 继续作用在旧页面上，agent 绕路 shell+fetch 解析站点。
  // browser_fetch_json 已并入 web_fetch/json（纯 URL 抓取，非浏览器活状态），不再列入。
  "browser_navigate",
  "browser_get",
  "browser_js_eval",
  "browser_screenshot",
  "browser_tabs",
  "browser_act",
  // ★ 2026-11-22（v23 EEXIST 在线探针实证）：file_read 命中 300s 结果缓存
  // → 紧跟 file_write modify 的同参读拿到**写前旧内容**（磁盘已是 final，
  // 模型却收到 seed，绕路 shell 才验证成功）。文件内容是跨调用可变的活状态，
  // 与 shell_exec/浏览器同类——结果不是 args 的纯函数。file_list 同理
  // （目录内容随 create/delete 变化）。
  "file_read",
  "file_list",
  // process_manage 读取活进程状态（输出增长、退出码），不是 args 的纯函数。
  "process_manage",
]);

/**
 * 工具结果缓存查找（带「语义等价」识别）。
 *
 * 事故：模型连续三次调用 email / list_inbox，参数只有 limit 不同
 * （100 → 200 → 50），而邮箱里邮件总数不足 50 封，三次返回的**完全相同**。
 * 严格按 args 字面量做 key 时全部 miss，导致重复拉取 + 重复占上下文。
 *
 * 这里在精确命中失败后，再做一次「忽略分页参数」的等价命中：
 * 仅当缓存结果**未被 limit 截断**时（条目数 < 当时的 limit）才复用，
 * 否则新请求可能确实想要更多数据，不能复用。
 */
export function lookupCachedToolResult(
  cache: Map<string, { result: string; timestamp: number }> | undefined,
  toolName: string,
  args: Record<string, unknown>,
  ttlMs: number,
): string | null {
  if (!cache) return null;
  if (NO_RESULT_CACHE_TOOLS.has(toolName)) return null; // 副作用工具：结果非 args 纯函数
  const exactKey = `${toolName}:${JSON.stringify(args)}`;
  const exact = cache.get(exactKey);
  if (exact && Date.now() - exact.timestamp < ttlMs) return exact.result;

  // 分页类参数不影响"结果集内容"，只在结果未被截断时才可安全忽略
  const PAGINATION_KEYS = new Set(["limit", "limitCount", "maxResults", "topK", "perPage", "pageSize"]);
  const hasPaginationArg = Object.keys(args).some((k) => PAGINATION_KEYS.has(k));
  if (!hasPaginationArg) return null;

  const strip = (o: Record<string, unknown>) => {
    const c: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) if (!PAGINATION_KEYS.has(k)) c[k] = v;
    return c;
  };
  const normalized = JSON.stringify(strip(args));

  for (const [key, entry] of cache) {
    if (!key.startsWith(`${toolName}:`)) continue;
    if (Date.now() - entry.timestamp >= ttlMs) continue;
    let cachedArgs: Record<string, unknown>;
    try {
      cachedArgs = JSON.parse(key.slice(toolName.length + 1));
    } catch {
      continue;
    }
    if (JSON.stringify(strip(cachedArgs)) !== normalized) continue;
    // 缓存结果必须未被 limit 截断，才敢给更大的 limit 复用
    const cachedLimit = Number((cachedArgs as Record<string, unknown>).limit);
    if (!Number.isFinite(cachedLimit) || cachedLimit <= 0) continue;
    const itemCount = countResultItems(entry.result);
    if (itemCount !== null && itemCount >= cachedLimit) continue; // 被截断了，不复用
    const newLimit = Number(args.limit);
    if (Number.isFinite(newLimit) && newLimit > 0 && itemCount !== null && newLimit < itemCount) continue;
    asyncLog(`[AgentModelExecutor] Cache hit (limit-normalized) for ${toolName}\n`);
    return entry.result;
  }
  return null;
}

/** 从结果 JSON 中数出主条目数；无法判断时返回 null（保守地不复用） */
function countResultItems(result: string): number | null {
  try {
    const o = JSON.parse(result);
    if (!o || typeof o !== "object") return null;
    for (const key of ["emails", "items", "results", "messages", "files", "records"]) {
      if (Array.isArray((o as Record<string, unknown>)[key])) {
        return ((o as Record<string, unknown>)[key] as unknown[]).length;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** 会产出"搜索结果"的工具——只有它们真的跑通，才值得提示模型别再搜了 */
const SEARCH_TOOLS_HINT = new Set(["web_search", "web_fetch"]);

function cleanIdempotencyCache(): void {
  const now = Date.now();
  for (const [key, entry] of idempotencyCache) {
    if (now - entry.timestamp > IDEMPOTENCY_TTL) {
      idempotencyCache.delete(key);
    }
  }
  if (idempotencyCache.size > IDEMPOTENCY_MAX) {
    const entries = Array.from(idempotencyCache.entries())
      .sort((a, b) => b[1].timestamp - a[1].timestamp);
    idempotencyCache.clear();
    for (let i = 0; i < IDEMPOTENCY_MAX && i < entries.length; i++) {
      idempotencyCache.set(entries[i][0], entries[i][1]);
    }
  }
}

// ── Helper: dynamic tool limit ──

function computeDynamicToolLimit(
  message: string,
  baseLimit: number,
  cap: number,
  conversationHistory: Map<string, Array<SessionHistoryEntry>>,
  sessionId: string
): number {
  const lower = message.toLowerCase();
  let limit = baseLimit;

  const complexPatterns = [
    /搜索.*新闻|search.*news/i,
    /整理.*报告|compile.*report/i,
    /分析.*代码|analyze.*code/i,
    /调试|debug/i,
    /部署|deploy/i,
    /重构|refactor/i,
    /批量|batch/i,
    /对比.*分析|comparative.*analysis/i,
    /多步|multi.?step/i,
    /完整.*流程|complete.*workflow/i,
  ];
  const veryComplexPatterns = [
    /搜索.*整理.*报告/i,
    /分析.*修复.*测试/i,
    /调研.*对比.*建议/i,
    /全面.*分析.*方案/i,
    /帮我.*搜索.*github/i,
    /本周.*重大.*新闻/i,
  ];

  if (veryComplexPatterns.some(p => p.test(lower))) {
    limit = Math.min(cap, baseLimit + 40);
  } else if (complexPatterns.some(p => p.test(lower))) {
    limit = Math.min(cap, baseLimit + 20);
  }

  if (hasActionIntentFn(message)) {
    // ★ 2026-10-30 提升 +10→+15：v7 压测复跑实证——Task 7/8（运维/算法类）
    //   标题不匹配 complexPatterns 但 hasActionIntent=true，旧 +10 给出 20 轮
    //   不够完成多文件脚手架+测试+部署。
    // ★ 2026-11-23 提升 +15→+20（→30 轮）：v27 T8 在 25 轮（退款前）+ 2 轮退款
    //   后仍在收尾阶段耗尽，3 个必交产物缺失；工程任务需要约 30 轮。
    limit = Math.min(cap, limit + 20);
  }

  const sessionHistory = conversationHistory.get(sessionId) || [];
  if (sessionHistory.length > 30) {
    limit = Math.max(baseLimit, limit - 5);
  }

  return Math.min(cap, limit);
}

// ★ P0-3 优化：工具轮次限制结果缓存——同一会话内 message 在工具循环中不变，
// 历史长度也只在跨 turn 时变化，每轮重跑 16 条正则 + hasActionIntentFn 纯属浪费。
// 按 sessionId + message 指纹（长度+首尾字符，避免全量 hash）+ 历史长度档 缓存。
// 长度档 = 是否 >30（影响 limit 计算的唯一历史条件），命中直接复用。
const _toolLimitCache = new Map<string, { msgFingerprint: number; histTier: number; limit: number }>();

/** P0-3：带缓存的动态工具轮次计算（消息指纹 + 历史长度档命中即复用） */
export function computeDynamicToolLimitCached(
  message: string,
  baseLimit: number,
  cap: number,
  conversationHistory: Map<string, Array<SessionHistoryEntry>>,
  sessionId: string
): number {
  const sessionHistory = conversationHistory.get(sessionId) || [];
  const histTier = sessionHistory.length > 30 ? 1 : 0;
  // 指纹 = 长度 + 前 8 字符 + 后 8 字符（同一 turn 内 message 不变，碰撞概率可忽略）
  const msgFingerprint =
    message.length * 31 +
    (message.charCodeAt(0) || 0) +
    (message.charCodeAt(Math.max(0, message.length - 1)) || 0) * 17;
  const entry = _toolLimitCache.get(sessionId);
  if (entry && entry.msgFingerprint === msgFingerprint && entry.histTier === histTier) {
    return entry.limit;
  }
  const limit = computeDynamicToolLimit(message, baseLimit, cap, conversationHistory, sessionId);
  if (_toolLimitCache.size > 1000) _toolLimitCache.clear();
  _toolLimitCache.set(sessionId, { msgFingerprint, histTier, limit });
  return limit;
}

/**
 * execute_code 退款可额外延长的轮次上限。
 * 与 IterationBudget.MAX_REFUNDS_PER_TYPE（20）对齐：单类退款最多 20 次，
 * 因此最多也只是把循环上限延长 20 轮；终极安全网仍是 TOKEN_BUDGET 与循环检测器。
 */
export const MAX_REFUND_ROUND_EXTENSION = 20;

/**
 * 退款后的工具循环轮次上限。
 *
 * execute_code 类工具（shell/执行脚本）轮次是「执行」而非「决策」，Hermes 的
 * iteration_budget.refund 直接递减 used —— 因为它的循环边界就是预算本身。
 * EvoClaw 的循环边界是 maxToolRounds（IterationBudget.max=300 远大于它），
 * 退款只改计数器不改边界，等于空转。v26 T9 实证：25 轮里 11 次
 * "Execute-code refund" 照常打日志，循环仍在第 25 轮截断，token 预算还剩近半。
 * 这里让退款真正延长轮次，链路上限 baseLimit + MAX_REFUND_ROUND_EXTENSION。
 */
export function extendRoundLimitForRefund(
  currentLimit: number,
  baseLimit: number,
  refunded: number
): number {
  if (refunded <= 0) return currentLimit;
  return Math.min(baseLimit + MAX_REFUND_ROUND_EXTENSION, currentLimit + refunded);
}

/**
 * 从回复文本中提取被声称创建/写入的文件路径。
 *
 * ★ 2026-10-27 新增：完成声明对账只检查"是否调用了写工具"，
 *   但不验证声称创建的文件是否真的存在于磁盘上。此函数从回复中
 *   提取被声称创建/写入的文件路径，供磁盘核验使用。
 *
 * 提取策略：
 * 1. 匹配反引号中的绝对路径（`/home/...`、`/tmp/...` 等）
 * 2. 匹配完成声明关键词附近的路径（"已创建"/"已写入"/"文件清单"/"路径"）
 * 3. 过滤掉 URL、npm/pnpm 包路径、目录路径（无扩展名）等非文件路径
 * 4. 过滤掉常见的系统路径（/proc, /sys, /dev 等）
 */
/**
 * 剥离 EvoClaw 自己追加的合成 footer，只保留模型正文。
 *
 * 这些 footer 是系统用回执/核验结果生成的，不是模型的完成声明：
 *   - `📋 **任务状态**（系统自动追加…）`：列出所有 createdFiles 回执（含已删临时文件）
 *   - `**⚠️ 任务未完成**` / `**⚠️ 落点更正**`：上一轮核验的结论
 *   - `**⚠️ 更正**`：完成声明对账的更正
 * 若把它们喂回「声称路径提取」，会形成自我强化的误报（v15 Task 3：
 * run_flow.sh 创建后被模型主动删除，状态 footer 仍列出它 → 误报缺失）。
 */
const SYNTHETIC_FOOTER_MARKERS: RegExp[] = [
  /\n-{3,}\s*\n\s*📋\s*\*\*任务状态\*\*/,
  /\n-{3,}\s*\n\s*\*\*⚠️ 任务未完成\*\*/,
  /\n-{3,}\s*\n\s*\*\*⚠️ 落点更正\*\*/,
  /\n-{3,}\s*\n\s*\*\*⚠️ 更正\*\*/,
];
function stripSyntheticFooters(reply: string): string {
  let cut = -1;
  for (const re of SYNTHETIC_FOOTER_MARKERS) {
    const m = re.exec(reply);
    if (m && (cut < 0 || m.index < cut)) cut = m.index;
  }
  return cut >= 0 ? reply.slice(0, cut) : reply;
}

/**
 * 行内 `fixtures/`（或 `fixture/`）目录提及——D4 声称侧重定向用（v29b T3）。
 * 边界集含 CJK `。`/`、`/全角括号（与 deliverable-contract.ts 同口径）。
 * 模块级共享 + 每次使用前重置 lastIndex（exec 循环内复用，避免每行重编译）。
 */
const fixtureMentionInLineRe = /(?:^|[\s。、,，:：（(])fixtures?[\\/]/gi;

/**
 * 从回复中提取被声称创建/写入的文件路径（供磁盘核验使用）。
 * 导出仅供测试（回归用例见 llm-caller.test.ts）。
 */
export function extractClaimedFilePaths(reply: string, baseDir?: string): string[] {
  if (!reply) return [];
  // ★ 2026-11-17 压测修复（v15 Task 3）：只分析**模型自己写的正文**。
  //   EvoClaw 会在回复尾部追加若干合成 footer（任务状态/落点更正/任务未完成），
  //   其中「创建文件：…」清单直接来自回执，包含模型创建后又删除的临时脚本
  //   （run_flow.sh）。一旦 footer 被再次喂进本函数，这些已删除的临时文件会被
  //   当成「声称存在」→ 触发虚假「⚠️ 任务未完成」，与模型正文「已确认不存在」
  //   自相矛盾。footer 不是模型声明，必须在提取前剥离。
  reply = stripSyntheticFooters(reply);
  const paths = new Set<string>();
  const hasBase = typeof baseDir === "string" && baseDir.length > 0;
  const basenameOf = (p: string): string => path.basename(p.replace(/\\/g, "/"));

  // ★ 2026-11-23 v29 T4 实证（D2）：模型常按容器/约定路径写 `/workspace/…`——
  //   盘上不存在 `/workspace` 根，但工具契约里它即 baseDir（workspace 根）的
  //   别名。绝对路径策略 1/2 与目录拼接策略 2.5 都会把 `/workspace/…` 原样登记
  //   → 声称路径误报缺失。有 baseDir 时统一归一化过去，其余提及保持原样。
  const normalizeWsAlias = (p: string): string => {
    if (!hasBase) return p;
    if (p === "/workspace") return baseDir as string;
    if (p.startsWith("/workspace/")) return path.posix.join(baseDir as string, p.slice("/workspace".length));
    return p;
  };

  // 1. 反引号中的绝对路径
  // ★ 2026-10-28 修复（v4 复测 Task 7 误报）：排除「记录到 / 写入到 / 输出到」
  //   等运行时写目标——这类路径描述脚本运行期写日志/输出的位置，并非模型
  //   声称创建的文件（如 monitor.sh 的告警日志 alert.log 被误判为缺失文件）。
  //   上下文以写目标介词结尾才排除；介词带「到/为/入」后缀，「已写入 X」这类
  //   完成声明不会误伤（末尾是「入 」而非「入到」）。
  // ★ 2026-10-28 二次补充「自动写入」：v4 Task 7 复测回复以「超阈值自动写入
  //   `/tmp/v4-monitor/alert.log`」描述脚本运行期行为——「自动」前缀区别于
  //   完成声明「已写入」，可安全排除。
  // ★ 2026-10-28 三次补充「尝试写 / 试着写」：v7 复测回复以「会尝试写
  //   `/tmp/v4-monitor/alert.log`」描述脚本运行期行为——「尝试」前缀同样
  //   区别于完成声明，但此前不在列表 → alert.log 被误判为声称创建 → 触发
  //   虚假「任务未完成」更正脚注。
  // ★ 2026-10-28 四次补充「时写入 / 时记录 / 时保存 / 时输出 / 时发送」：
  //   v10 复测 Task 7 回复以「超阈值时写入 `/tmp/v4-monitor/alert.log`」描述
  //   脚本运行期行为——「时」前缀（条件触发）区别于完成声明「已写入」，
  //   此前列表只认「写入到」（带「到」后缀），「时写入」漏网 → alert.log
  //   被误判为声称创建 → 更正脚注误报。
  // ★ 2026-10-28 五次补充「超阈值写入 / 阈值写入」：v12 复测 Task 7 回复以
  //   「超阈值写入 `/tmp/v4-monitor/alert.log`」描述脚本运行期行为——
  //   「超阈值/阈值」条件前缀同样区别于完成声明。
  const runtimeWriteTargetRe = /(?:记录到|写入到|输出到|保存到|追加到|存到|发送到|写到|记到|记入|存入|输出为|存为|自动写入|尝试写|试着写|时写入|时记录|时保存|时输出|时发送|超阈值写入|阈值写入)\s*$/;
  // ★ 2026-11-21（v22 Task 2 实证）：显式**相对路径**（`out/summary.json`、
  //   `snapshots/A.json`）必须先登记。否则下游「裸文件名 + 最近目录拼接」会把
  //   `out/summary.json` 的 basename 拼到正文另处提及的工作区根 →
  //   `/workspace/summary.json`（错误落点），磁盘核验误报「任务未完成」。
  //   这类相对路径是模型对**实际落点**最明确的声明，优先级高于启发式拼接。
  //   仅在有 baseDir 时解析（无 baseDir 的纯文本调用保持旧行为）。
  const explicitRelativePaths = new Set<string>();
  if (hasBase) {
    const relPathRe = /`((?!\/)[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)`/g;
    for (const m of reply.matchAll(relPathRe)) {
      const rel = m[1];
      if (!isCandidateFilePath(rel)) continue;
      const at = m.index ?? 0;
      // 与绝对路径策略 1 同源守卫：运行期写目标 / 否定删除语境 / 命令调用
      // 不是交付声明，不得登记（否则 `记录到 out/alert.log` 会触发假缺失）。
      const before = reply.slice(Math.max(0, at - 30), at);
      if (runtimeWriteTargetRe.test(before)) continue;
      const after = reply.slice(at + m[0].length, at + m[0].length + 40);
      if (/(?:不存在|已删除|已移除|已清理|未创建|未生成|未找到|没有创建|没有生成|无法创建|无法写入|拒绝创建|拒绝编造|不要创建|切勿创建|不会创建|未写入|无法计算|不能计算)/.test(before + after)) continue;
      if (/(?:^|[\s`])(?:bash|sh|zsh|node|npx|python3?|npm|pnpm|yarn|git|cat|head|tail|wc|chmod|rm|mv|cp|ls|test|source)\s+$/.test(before)) continue;
      // 排除 URL/命令片段（含空格已由字符集排除）；解析到 workspace 绝对路径。
      // ★ v26 smoke 实证：与工具侧 stripWorkspacePrefix 同源——模型照抄任务原文的
      //   `data/workspace/x` 相对写法时先剥前缀，避免拼出 `<ws>/data/workspace/x`
      //   双前缀 → 虚假 disk_files_missing → 无谓续跑。
      // ★ 2026-11-23 v29e T3 实证（D5d）：解析基准优先取前面提及的任务目录
      //   （`data/workspace/<dir>`）——旧行为一律按 ws 根解析，bullet 清单
      //   「（`data/workspace/v29e-t3/`）」下的 `fixtures/leak.txt` 被声称到
      //   `<ws>/fixtures/leak.txt`（实际落点 `<ws>/v29e-t3/…`）→ 3 处落点
      //   漂移误报 + 2 次 promise_future_action 无谓续跑（557k tokens）。
      //   500 字符窗口与 mentionedDirs「最近提及」同口径；路径自身已带该
      //   任务目录段时不双拼。
      let ctxTaskDir = "";
      {
        const head = reply.slice(Math.max(0, at - 500), at);
        const refs = [...head.matchAll(/data\/workspace\/([\w.-]+)/g)];
        if (refs.length > 0) ctxTaskDir = refs[refs.length - 1][1];
      }
      const strippedRel = stripWorkspaceDirPrefix(rel).value;
      const ctxBase = ctxTaskDir && !strippedRel.startsWith(`${ctxTaskDir}/`)
        ? path.join(baseDir!, ctxTaskDir)
        : baseDir!;
      explicitRelativePaths.add(path.resolve(ctxBase, strippedRel));
    }
  }
  for (const p of explicitRelativePaths) paths.add(p);

  const backtickPathRe = /`(\/[^`]+)`/g;
  for (const m of reply.matchAll(backtickPathRe)) {
    const p = m[1].trim();
    if (!isCandidateFilePath(p)) continue;
    const at = m.index ?? 0;
    const before = reply.slice(Math.max(0, at - 30), at);
    if (runtimeWriteTargetRe.test(before)) continue;
    // 否定/删除语境：模型明确说该文件不存在、已删除，属于清理记录而非创建声明。
    const after = reply.slice(at + m[0].length, at + m[0].length + 40);
    if (/(?:不存在|已删除|已移除|已清理|未创建|未生成|未找到|没有创建|没有生成)/.test(before + after)) continue;
    // 命令调用语境（`bash /path/script.sh`）是历史执行记录，不是当前交付声明。
    if (/(?:^|[\s`])(?:bash|sh|zsh|node|npx|python3?|npm|pnpm|yarn|git|cat|head|tail|wc|chmod|rm|mv|cp|ls|test|source)\s+$/.test(before)) continue;
    paths.add(normalizeWsAlias(p));
  }

  // 2. 完成声明关键词附近的路径
  // ★ 2026-10-28：补充「创建目录 / 初始化 / 验证通过」——v4 Task 8 回复以
  //   「✅ 创建目录 /tmp/v4-ratelimit 并初始化 ratelimit.js 文件」句式声称创建；
  //   复测 Task 7 回复以「三个监控文件已经全部完成并验证通过：」引导文件清单，
  //   关键词在引导行、路径在清单条目行（±3 行窗口覆盖）。
  // ★ 2026-10-28 二次补充「就绪 / 都放在」——v4 Task 7 复测回复以
  //   「监控方案已就绪，三个文件都放在 `/tmp/v4-monitor/` 下了」句式声称完成，
  //   「就绪/都放在」不在原关键词列表 → 整个文件清单漏检。
  const claimKeywords = /(?:已创建|已写入|已保存|已生成|文件清单|路径|已部署|已安装|文件结构|目录结构|创建目录|初始化|验证通过|就绪|就位|都放在)/;
  // 按行分割，找到包含完成声明关键词的行及其前后各 3 行
  const lines = reply.split("\n");
  // ★ 2026-10-28：路径字符集排除 CJK 标点——此前 `[^\s`"'<>()|,;)]*` 会把
  //   中文冒号/逗号粘进路径（v4 Task 8 实测提取出 "/tmp/v4-ratelimit/
  //   ratelimit.js，实现"），产生永远不存在的畸形路径 → 误报缺失。
  //   同时对每个匹配应用运行时写目标守卫（与策略 1 同源）。
  const cjkPunct = "：。，、！？；（）【】《》“”‘’…—～·";
  const linePathRe = new RegExp(
    "\\/(?:home|tmp|var|opt|usr|etc|root|data|workspace)[^\\s`\"'<>()|,;" +
    cjkPunct.split("").map((c) => "\\u" + c.codePointAt(0)!.toString(16).padStart(4, "0")).join("") + "]*",
    "g",
  );
  for (let i = 0; i < lines.length; i++) {
    if (claimKeywords.test(lines[i])) {
      // 检查当前行及前后各 3 行中的路径
      const start = Math.max(0, i - 3);
      const end = Math.min(lines.length, i + 4);
      for (let j = start; j < end; j++) {
        const linePaths = lines[j].match(linePathRe);
        if (linePaths) {
          for (const p of linePaths) {
            if (!isCandidateFilePath(p)) continue;
            // 运行时写目标守卫：路径前的上下文以写目标介词结尾 → 运行期输出，非创建声明。
            // ★ 2026-10-28：indexOf(p) 定位的是反引号**之后**的路径起点，before 末尾
            //   会带一个反引号（「输出到 `/tmp/x/run.log`」→ before 以 "`" 结尾）导致
            //   runtimeWriteTargetRe 失配 → 运行期写目标被误判为声称创建。
            //   先剥掉尾部反引号/空白再判定。
            const line = lines[j];
            const idx = line.indexOf(p);
            const before = line
              .slice(Math.max(0, idx - 30), idx)
              .replace(/[\s`]+$/, "");
            if (runtimeWriteTargetRe.test(before)) continue;
            paths.add(normalizeWsAlias(p));
          }
        }
      }
    }
  }

  // 2.5 ★ 2026-10-28 新增：裸文件名 + 文中提及目录拼接（v4 Task 7/8 事故）。
  //   回复常以「在 `/tmp/v4-monitor/` 目录下，已生成 `monitor.sh`」、
  //   「创建目录 /tmp/v4-ratelimit 并初始化 ratelimit.js 文件」这类句式
  //   声称创建了文件，但：
  //   - 目录路径被 isCandidateFilePath 的无扩展名规则过滤；
  //   - 文件名是裸名（无前导 `/`、可能没有反引号），策略 1/2 都不匹配；
  //   → 磁盘核验完全漏掉（Task 7 实测 0 事件）。
  //   修复：收集文中提及的目录（/tmp/xxx 等形态），把行内裸文件名
  //   （带已知扩展名、不在否定语境）与「其前最近提及的目录」拼接。
  const dirMentionRe = /\/(?:home|tmp|var|opt|usr|etc|root|data|workspace)[\w./-]*/g;
  // ★ 2026-10-28 v12 复测：代码块（```/~~~ 围栏）内的目录提及不作为拼接基准——
  //   v12 回复的 monitor.sh 代码块含「for m in / /var /home /tmp」，其中 /tmp
  //   被登记为目录后，标题行「## 2. v4-monitor.service + v4-monitor.timer」的
  //   裸文件名拼到了 /tmp/v4-monitor.service（畸形路径）→ 更正脚注把真实存在
  //   的 /tmp/v4-monitor/v4-monitor.service 报为缺失。围栏内的提及一律跳过。
  const fenceSpans: Array<[number, number]> = [];
  {
    let fenceStart = -1;
    let offset = 0;
    for (const line of reply.split("\n")) {
      if (/^\s*(?:```|~~~)/.test(line)) {
        if (fenceStart < 0) fenceStart = offset;
        else {
          fenceSpans.push([fenceStart, offset]);
          fenceStart = -1;
        }
      }
      offset += line.length + 1;
    }
  }
  const inFence = (idx: number) =>
    fenceSpans.some((s) => idx >= s[0] && idx < s[1]);
  const mentionedDirs: Array<{ dir: string; end: number }> = [];
  for (const m of reply.matchAll(dirMentionRe)) {
    if (inFence(m.index ?? 0)) continue;
    const raw = m[0];
    let dir = raw.replace(/\/+$/, "");
    // ★ 2026-11-23 v29 T4 实证（D2）：`dirMentionRe` 把 `/workspace` 当作一个
    //   顶层目录段登记，但盘上不存在 `/workspace` 根——模型按「容器/约定路径」
    //   写 `/workspace/v29-t4/...` 时拼出幻觉根 → 声称路径误报缺失。工具契约里
    //   `/workspace` 即 workspace 根的别名（与 data/workspace 同义），有 baseDir
    //   时归一化过去，其余提及保持原样。
    if (hasBase && (dir === "/workspace" || dir.startsWith("/workspace/"))) {
      const rest = dir === "/workspace" ? "" : dir.slice("/workspace".length);
      dir = rest ? path.posix.join(baseDir, rest) : baseDir;
    }
    // 末段带扩展名 → 更像完整文件路径（策略 1/2 已处理），不作为目录
    if ((dir.split("/").pop() || "").includes(".")) continue;
    if (dir) mentionedDirs.push({ dir, end: (m.index ?? 0) + raw.length });
  }
  // ★ 2026-11-23 v29 T4 实证：模型自述工作目录时写 `data/workspace`（工具默认
  //   cwd，无尾斜杠）。工具契约（stripWorkspacePrefix / shell_exec 默认 cwd）
  //   里 `data/workspace` 恒为 workspace 根的**别名**——把它登记为 dir=baseDir
  //   的目录提及（而非拼出根下不存在的 `data/workspace` 段），否则同行裸文件名
  //   （ratelimit.js）拼到 `<root>/data/workspace/ratelimit.js` → 虚假声称 →
  //   误报「任务未完成」+ 无谓续跑。`data/workspace/v29-t4/...` 这类带子段的
  //   写法由 explicitRelativePaths（策略 0）先行登记，裸名拼接对其跳过，互不冲突。
  if (hasBase) {
    // ★ 2026-11-23 v29e T3 实证（D5d）：提及分两种形态——
    //   1. 裸别名 `data/workspace`（无子段）→ ws 根的别名，登记 dir=baseDir；
    //   2. `data/workspace/<任务目录>/`（带子段）→ 任务目录本身，登记
    //      dir=resolve(baseDir, <任务目录>)。旧行为只认 1，2 漏登记 →
    //      bullet 清单「（`data/workspace/v29e-t3/`）」下的 `fixtures/leak.txt`
    //      相对路径拼不到任务目录（策略 0 只认无斜杠裸名+无目录段相对路径，
    //      `fixtures/leak.txt` 走的是 2.5 裸名拼接/策略 0 relPathRe 都不命中）
    //      → 声称拼到 ws 根 → 3 处落点漂移误报 + 2 次 promise_future_action
    //      无谓续跑（557k tokens）。
    const wsMentionRe = /(?<![\w.-])data\/workspace((?:\/[\w.-]+)*)\/?(?![\w.-])/g;
    for (const m of reply.matchAll(wsMentionRe)) {
      if (inFence(m.index ?? 0)) continue;
      const sub = m[1] ?? "";
      // 带子段形态：sub 形如 /v29e-t3（含前导 /）——path.join 会把前导 /
      // 视为普通段拼到 baseDir 下（path.resolve 则会误当绝对路径），
      // 须剥掉前导 / 再 join。
      const dir = sub
        ? path.join(baseDir, sub.replace(/^\/+/, ""))
        : baseDir;
      mentionedDirs.push({ dir, end: (m.index ?? 0) + m[0].length });
    }
    // 裸名拼接查找按 end 升序取「最近提及」，插入后须重排
    mentionedDirs.sort((a, b) => a.end - b.end);
  }
  // 行级完成声明上下文；否定词（不存在/未创建…）说明模型并未声称创建，跳过
  const bareClaimContextRe = /(?:已创建|已写入|已保存|已生成|已部署|已安装|文件清单|文件结构|目录结构|完成|创建|初始化|已存在|就绪|就位)/;
  const bareClaimNegateRe = /(?:不存在|没有|未创建|未生成|未找到|没创建|没生成|未就绪|未就位)/;
  // ★ 2026-10-28：整条回复的完成声明门（原属策略 2.7，此处前置供 2.5 复用）。
  //   补充「就绪 / 都放在」——v4 Task 7 复测回复以「监控方案已就绪，三个文件
  //   都放在 `/tmp/v4-monitor/` 下了」+ 编号清单条目（**1. `monitor.sh`**）声称
  //   完成，就绪/都放在不在原列表 → 编号条目行无行级声明上下文 → 三个文件全漏。
  const replyHasCompletionClaim = /(?:完成|已创建|已生成|已写入|已保存|已部署|已安装|创建|初始化|验证通过|就绪|就位|都放在)/.test(reply);
  // 编号/bullet 清单条目行（**1. `x`** / 1. x / - x / * x / • x）。
  // ★ 2026-10-28：marker 后必须跟空白——「**阈值含义速查**：…」是加粗段落而非
  //   bullet，旧正则把前导「*」当 bullet 放行 → 行内裸文件名误拼到最近提及目录。
  const listItemRe = /^\s*(?:\*{0,2}\s*\d+[.、)]\s+|[-*•]\s+)\*{0,2}\s*/;
  // 引用语境外（详见/参考/位于）——清单条目只是指向文件，并非声称创建
  const listItemRefExclRe = /(?:详见|参考|位于)/;
  // 反引号内的裸文件名（v4 Task 7 实录形态）；扩展名含 systemd 单元（.service/.timer）
  // ——v7 复测 Task 7 回复以 `evomon.timer` 反引号裸名声称创建
  const backtickBareRe = /[`]([A-Za-z0-9][A-Za-z0-9._-]*\.(?:py|js|mjs|cjs|ts|tsx|jsx|md|json|css|html?|toml|txt|csv|tsv|sh|bash|service|timer|ya?ml|xml|ini|cfg|conf|sql|log|png|jpe?g|gif|svg|ico|woff2?|ttf|pdf|zip|gz|tar|bak|spec))[`]/gi;
  // 无反引号的裸文件名（v4 Task 8 实录形态）；前后不能紧跟路径分隔符/引号/
  // 词字符——否则「/tmp/x/monitor.sh」的后缀「onitor.sh」（前字符为词字符 m）
  // 会被误匹配。CJK 标点/汉字不在 \w 内，「、notify.sh」仍正常命中。
  // lookahead 不排「.」——句尾「已生成 report.md.」的 ASCII 句号是标点非文件名。
  const plainBareRe = /(?<![\w\/`"'.-])([A-Za-z0-9][A-Za-z0-9._-]*\.(?:py|js|mjs|cjs|ts|tsx|jsx|md|json|css|html?|toml|txt|csv|tsv|sh|bash|service|timer|ya?ml|xml|ini|cfg|conf|sql|log|png|jpe?g|gif|svg|ico|woff2?|ttf|pdf|zip|gz|tar|bak|spec))(?![\w\/`"'])/gi;
  let lineOffset = 0;
  // ★ 2026-10-28 v11 复测：代码块（``` 围栏）内的 `# 注释`是 bash 注释而非
  //   markdown 标题——「# 就会在 alert.log 中看到…」曾命中标题门，裸文件名
  //   拼到上方最近提及的目录（/etc/systemd/system/alert.log）→ 误报。
  //   围栏内关闭标题门（其余门不变）。
  let inCodeBlock = false;
  for (const rawLine of lines) {
    const lineStartAbs = lineOffset;
    lineOffset += rawLine.length + 1; // +1 为换行符
    if (/^\s*```/.test(rawLine)) inCodeBlock = !inCodeBlock;
    // ★ 2026-10-28：清单条目行（编号/bullet）在整条回复含完成声明时视为声称行——
    //   完成声明常在引导行（「三个文件都放在 X 下了」），条目行本身无声明词。
    const isListItem = listItemRe.test(rawLine);
    // ★ 2026-10-28 v10 复测 Task 7 实录：markdown 标题行列举文件（「## 2.
    //   `evoclaw-monitor.service` + `evoclaw-monitor.timer`」）——文件名在标题、
    //   完成声明在引导行（「三个文件已创建完成」），行级关键词门漏检 → 磁盘
    //   核验放过未落盘的 .service/.timer，更正脚注缺失。标题行 + 完成声明 +
    //   非引用语境外（详见/参考/位于）时视为声称行。
    const isHeading = !inCodeBlock && /^\s{0,3}#{1,6}\s/.test(rawLine);
    if (bareClaimNegateRe.test(rawLine)) continue;
    if (
      !bareClaimContextRe.test(rawLine) &&
      !((isListItem || isHeading) && replyHasCompletionClaim && !listItemRefExclRe.test(rawLine))
    ) continue;
    // 行内目录：取最后一个提及作为本行基准。
    // ★ 2026-10-28：提及若是文件路径（basename 带扩展名），取其父目录——
    //   v8 复测 Task 7 回复「三个文件均已就位（/tmp/v4-monitor/monitor.sh、
    //   notify.sh、monitor.service，另附 monitor.timer）」：目录只以绝对
    //   路径形式出现，同行裸文件名（notify.sh 等）需要父目录作为拼接基准，
    //   否则整行漏提取 → 虚假声称无人更正。
    let lineDir: string | null = null;
    {
      const dirsInLine = [...rawLine.matchAll(dirMentionRe)];
      if (dirsInLine.length > 0) {
        let last = dirsInLine[dirsInLine.length - 1][0].replace(/\/+$/, "");
        // ★ 2026-11-23 v29b T3 实证（D2 补漏）：行内提及须与 mentionedDirs 同口径
        //   归一化——旧代码只归一化跨行回退基准（mentionedDirs），行内拼接基准
        //   lineDir 仍用原始 `/workspace/…` 幻觉根 → 裸名拼到不存在的 /workspace 根。
        if (hasBase && (last === "/workspace" || last.startsWith("/workspace/"))) {
          const rest = last === "/workspace" ? "" : last.slice("/workspace".length);
          last = rest ? path.posix.join(baseDir as string, rest) : baseDir as string;
        }
        const base = last.split("/").pop() || "";
        if (base.includes(".")) {
          const parent = last.slice(0, -(base.length + 1));
          if (parent) lineDir = parent;
        } else {
          lineDir = last;
        }
      }
    }
    const collect = (re: RegExp) => {
      for (const m of rawLine.matchAll(re)) {
        const name = m[1];
        if (name.includes("/") || /^https?:/i.test(name)) continue;
        // ★ 2026-11-21（v22 Task 2 实证）：若正文已显式给出同名相对路径
        //   （`out/summary.json`），裸名 `summary.json` 只是它的引用，绝不再
        //   拼到最近的绝对目录（那会造出不存在的 `/workspace/summary.json`
        //   → 磁盘核验误报「任务未完成」）。
        if ([...explicitRelativePaths].some((p) => basenameOf(p) === name)) continue;
        // ★ 2026-10-28：运行时写目标守卫（与策略 1/2 同源）——文件名前的上下文
        //   以写目标介词结尾（如「超阈值自动写入 `alert.log`」）→ 运行期输出位置，
        //   非创建声明，跳过。
        const beforeName = rawLine.slice(Math.max(0, (m.index ?? 0) - 30), m.index ?? 0);
        if (runtimeWriteTargetRe.test(beforeName)) continue;
        const absStart = lineStartAbs + (m.index ?? 0);
        // 优先本行目录；行内没有则回退到「文件名之前最近提及的目录」（跨行场景）
        let base = lineDir;
        if (!base) {
          for (const d of mentionedDirs) {
            if (d.end <= absStart) base = d.dir;
            else break;
          }
        }
        if (!base) continue;
        // ★ 2026-11-23 v29b T3 实证（D4 声称侧）：「fixtures/ 下生成 3 个样例
        //   文件：leak.txt…」——fixtures/ 目录此时是**交付目标**而非任务输入。
        //   裸名若拼到任务目录根（…/v29b-t3/leak.txt），与回执真实落点
        //   （…/v29b-t3/fixtures/leak.txt）不符 → 落点漂移误报 + 无谓续跑。
        //   名称之前最近的 `fixtures/` 提及与名称之间含交付意图词时，拼到
        //   `<base>/fixtures/` 下。无意图词（「读取 fixtures/ 下的样例」）不重定向。
        const nameIdx = m.index ?? 0;
        let fxEnd = -1;
        let fxMatch: RegExpExecArray | null;
        const fxLineRe = fixtureMentionInLineRe;
        fxLineRe.lastIndex = 0;
        while ((fxMatch = fxLineRe.exec(rawLine)) !== null && fxMatch.index < nameIdx) {
          fxEnd = fxMatch.index + fxMatch[0].length;
        }
        if (fxEnd > 0) {
          const clause = rawLine.slice(fxEnd, nameIdx);
          if (/(?:生成|创建|写入|产出|必交|交付|deliver|create|generate|write)/i.test(clause)) {
            base = `${base}/fixtures`;
          }
        }
        const joined = `${base}/${name}`;
        if (isCandidateFilePath(joined)) paths.add(joined);
      }
    };
    collect(backtickBareRe);
    collect(plainBareRe);
  }

  // 2.7 ★ 2026-10-28 新增：清单条目行（bullet + 绝对路径）。
  //   复测 Task 7 回复结构：「三个监控文件已经全部完成并验证通过：\n
  //   - /tmp/v4-monitor/monitor.sh：…\n- /tmp/v4-monitor/notify.sh：…\n
  //   - /tmp/v4-monitor/v4-monitor.service：…」——声称创建的 .service 文件
  //   实际从未落盘，但路径在清单条目行、完成声明在引导行，两者不同行；
  //   策略 2 的关键词窗口只认「已创建/验证通过」等关键词，「完成」不在列表
  //   时整个清单漏检。识别 bullet 起始的绝对路径条目（路径须紧跟 bullet，
  //   「详见/参考/位于」等引用语境外），且整条回复须含完成声明才生效。
  //   replyHasCompletionClaim 已于策略 2.5 前置（含「就绪/都放在」），此处复用。
  if (replyHasCompletionClaim) {
    // bullet（-/*/• 或编号）+ 空格 + 绝对路径（可带尾描述）
    const bulletPathRe = /^\s*(?:[-*•]|\d+[.、)])\s+(\/(?:home|tmp|var|opt|usr|etc|root|data|workspace)[\w./-]*)/;
    for (const rawLine of lines) {
      const b = bulletPathRe.exec(rawLine);
      if (!b) continue;
      // 路径须紧跟 bullet ——「详见/参考/位于 /tmp/x」这类引用语境外自然不匹配
      const p = b[1].replace(/\/+$/, "");
      if (isCandidateFilePath(p)) paths.add(normalizeWsAlias(p));
    }
  }

  // 3. ★ 2026-10-27 新增：代码块中的文件树（相对路径）。
  //   实测 Task 1 的回复用代码块树状图声称创建了文件：
  //     todo-cli/
  //     ├── README.md
  //     ├── pyproject.toml
  //     ├── todo_cli/
  //     │   ├── __init__.py
  //     │   └── cli.py
  //   此类相对路径既无前导 `/`，也不在反引号中，旧提取策略完全漏掉。
  //   解析树状行（`├── foo.py` / `└── bar.ts` / `│   └── baz.js`），
  //   去掉树形字符与缩进后得到相对路径；存在 baseDir 时逐个解析为绝对路径。
  //   带目录层级的树（`todo_cli/` 子目录）需维护目录栈以重建完整相对路径。
  if (hasBase) {
    // 树状行：前导（空格 + │）+ 分支符（├──/└──）+ 条目名
    const treeEntryRe = /^([│\s]*)(?:[├└]──\s*)([^\s│].*?)$/;
    let inCodeBlock = false;
    // 每个代码块独立维护：代码块内第一个非空行若是「xxx/」则作为树根目录名
    let blockRoot: string | null = null;
    // 目录栈：[{ depth, relDir }]——depth = 前导缩进列数 / 2（│ 视觉占 2 列、空格 1 列）
    // 弹栈用 `>=`：遇到同级条目时弹出上一级目录，保持栈顶始终是最近的父目录
    const dirStack: Array<{ depth: number; relDir: string }> = [];
    // ★ 2026-11-23 v29c T3 实证（D5b）：树块常紧跟任务目录上下文行
    //   （「**最终交付物（`v29c-t3/`）：**」后接树）。旧行为树条目一律拼到
    //   workspace 根 → 声称 `<ws>/fixtures/leak.txt` 与回执
    //   `<ws>/v29c-t3/fixtures/leak.txt` 失配 → 假缺失/落点漂移。
    //   开块时取上一非空行尾部的相对目录提及为本块基准目录（优先级高于
    //   块内 xxx/ 树根）；`data/workspace/` 这类 ws 别名提及（末段
    //   workspace/data）不认——它们本就指向 ws 根。
    let blockBase = "";
    let prevLine = "";
    const treeBlockBaseRe = /(?<=[（(\s`])([A-Za-z0-9][A-Za-z0-9._-]*)\//g;
    for (const rawLine of lines) {
      if (/^\s*```/.test(rawLine)) {
        if (!inCodeBlock) {
          const refs = [...prevLine.matchAll(treeBlockBaseRe)];
          const lastRef = refs.length > 0 ? refs[refs.length - 1][1] : "";
          const contextualized =
            lastRef !== "" &&
            (/`/.test(prevLine) || /(?:交付|放在|位于|目录|产物)/.test(prevLine));
          if (contextualized && !/^(?:workspace|data)$/i.test(lastRef)) {
            blockBase = lastRef;
          }
        } else {
          blockBase = "";
        }
        inCodeBlock = !inCodeBlock;
        // 代码块切换：重置目录栈与根目录，避免跨块串味
        blockRoot = null;
        dirStack.length = 0;
        continue;
      }
      if (!inCodeBlock) {
        if (rawLine.trim()) prevLine = rawLine;
        continue;
      }
      const t = treeEntryRe.exec(rawLine);
      if (!t) {
        // 目录声明行（纯路径 + 尾 `/`、无树形前缀）：
        // - 单段 `xxx/`（如 v29c T3 的 `fixtures/`、既有 `todo-cli/`）：登记树根
        //   目录名的同时**入目录栈**——嵌套树条目的父目录段在 withRoot 拼接时
        //   丢失的缺陷（旧行为只记 blockRoot）由此修复；
        // - ★ 2026-11-23 v29d T3 实证（D5c）：多段任务目录声明
        //   （`data/workspace/v29d-t3/`）——单段 rootRe 匹配不上 → 整块丢失
        //   基准 → 全部条目声称到 workspace 根（3 次落点漂移误报）。
        //   剥 ws 别名前缀（data/workspace/ 即 ws 根，与工具侧
        //   stripWorkspacePrefix 同口径）后整段作为块基准，与单段同待遇。
        const dirDeclRe = /^[\w.-]+(?:\/[\w.-]+)*\/$/;
        const decl = dirDeclRe.test(rawLine.trim()) ? rawLine.trim() : "";
        let seg = "";
        if (decl) {
          seg = decl.replace(/^data\/workspace\//i, "");
          if (seg === "") continue; // 纯 `data/workspace/` 即 ws 根，条目本就拼到根
        }
        if (seg && !blockRoot) {
          blockRoot = seg;
        }
        if (seg) {
          const leadCols = rawLine.length - rawLine.trimStart().length;
          const d = Math.floor(leadCols / 2);
          while (dirStack.length > 0 && dirStack[dirStack.length - 1].depth >= d) {
            dirStack.pop();
          }
          const parentSeg = dirStack.length > 0 ? dirStack[dirStack.length - 1].relDir : "";
          dirStack.push({ depth: d, relDir: `${parentSeg}${seg}/` });
        }
        continue;
      }
      // 前导「│」视觉上占 2 列，空格占 1 列；统一折算为列数再 /2 得深度
      const cols = t[1].replace(/│/g, "  ").length;
      const depth = Math.floor(cols / 2);
      // ★ 2026-11-23 v29c T3 实证（D5）：树条目常带 `#` 注释（`leak.txt      # 检出 2`）。
      //   旧代码只剥 `(...)`/`— N 行` 注解，注释原样并入声称路径 → 落点核验对
      //   不存在的「带注释文件名」误报缺失 + 无谓续跑（v29c T3 末轮 3 个假声称）。
      //   仅剥「空白 + #」起的注释（`a#b.js` 这类 # 紧跟名身的保留）。
      let rel = t[2]
        .replace(/\s+#.*$/, "")
        .replace(/\s*(?:\([^)]*\)|[—–-]\s*\d+\s*(?:行|bytes|KB|MB))?\s*$/, "")
        .trim();
      if (!rel) continue;
      // 子目录行：以 `/` 结尾（如 `todo_cli/`）或末段无扩展名
      const looksDir = rel.endsWith("/") || !/\./.test((rel.split("/").pop() || ""));
      // 弹栈：弹出所有 depth >= 当前行的目录，栈顶即父目录
      while (dirStack.length > 0 && dirStack[dirStack.length - 1].depth >= depth) {
        dirStack.pop();
      }
      const parent = dirStack.length > 0 ? dirStack[dirStack.length - 1].relDir : "";
      // parent 已带尾 `/`，rel 不以 `/` 开头，直接拼接避免双斜杠
      const full = parent ? `${parent}${rel}` : rel;
      if (looksDir) {
        dirStack.push({ depth, relDir: full.endsWith("/") ? full : `${full}/` });
        continue;
      }
      if (/^[/~]/.test(rel)) continue; // 已是绝对路径，走策略 1/2
      if (/^https?:\/\//i.test(rel)) continue;
      // 基准目录优先级（★ 2026-11-23 v29c T3 实证 D5b）：
      //   块外上下文提及的任务目录（blockBase）> 块内 xxx/ 树根（blockRoot）。
      // 无上下文时保持旧行为（仅 blockRoot）。
      let withRoot: string;
      if (blockBase && !full.startsWith(`${blockBase}/`)) {
        withRoot = `${blockBase}/${full}`;
      } else if (blockRoot && !full.startsWith(`${blockRoot}/`) && full !== blockRoot) {
        withRoot = `${blockRoot}/${full}`;
      } else {
        withRoot = full;
      }
      const resolved = path.isAbsolute(withRoot) ? withRoot : path.join(baseDir, withRoot);
      if (isCandidateFilePath(resolved)) paths.add(resolved);
    }
  }

  return Array.from(paths);
}

/**
 * 回执对账结果：把「文案声称的路径」与「工具回执记录的真实落点」对齐。
 * ★ 2026-11-08 新增（hermes file_mutation_result_landed / WriteResult.verified
 * 同构）——"任务是否真完成"的第一事实源是工具回执，不是回复文案。
 */
export interface ClaimReceiptReconciliation {
  /** 声称路径 P 在盘上缺失，但某回执路径 L 存在且 P≠L（落点漂移）。 */
  landingMismatch: Array<{ claimed: string; actual: string }>;
  /** 声称/回执路径在盘上真实缺失（无对应存在回执）→ 才应报"任务未完成"。 */
  trulyMissing: string[];
}

/**
 * 纯函数：claimed（文案声称）× receipt（工具回执）× exists（盘上存在性）
 * → 落点漂移 / 真缺失 的判别。导出供测试（回归用例见 llm-caller.test.ts）。
 *
 * 落点漂移的可靠信号是**同 basename、不同目录**（v9 Task 6 根因：
 * 声称 …/data/workspace/v9-novel/the-last-city.md，实际落 …/v9-novel/
 * the-last-city.md——同名文件写到了另一目录）。故判定：
 * - 声称 P：若 exists(P) 视为已交付（跳过）；否则若某回执 L 的
 *   basename 与 P 相同、L≠P 且 exists(L) → 记 landingMismatch{P,L}
 *   （同名文件其实写在别处）；否则记 trulyMissing（该名文件从未落盘）。
 *   **不借用无关回执**（basename 不同的 L 不作为 P 的实际落点）。
 * - 回执 L：若 !exists(L) 且未被上述覆盖 → trulyMissing（工具报成功
 *   但盘上无文件，最严重的"回执与磁盘不一致"）。
 * 传 `exists` 注入（而非内部直接 fs）使纯函数可脱离真实盘测。
 */
export function reconcileClaimedAgainstReceipts(
  claimedPaths: string[],
  receiptPaths: string[],
  exists: (p: string) => boolean,
): ClaimReceiptReconciliation {
  const basename = (p: string): string => {
    const n = p.replace(/\\/g, "/");
    return n.split("/").pop() || n;
  };
  const landingMismatch: Array<{ claimed: string; actual: string }> = [];
  const trulyMissing: string[] = [];
  for (const p of claimedPaths) {
    if (exists(p)) continue;
    const pb = basename(p);
    const landed = receiptPaths.find((l) => l !== p && basename(l) === pb && exists(l));
    if (landed) landingMismatch.push({ claimed: p, actual: landed });
    else trulyMissing.push(p);
  }
  for (const l of receiptPaths) {
    if (exists(l)) continue;
    const known =
      trulyMissing.includes(l) ||
      landingMismatch.some((m) => m.claimed === l || m.actual === l);
    if (!known) trulyMissing.push(l);
  }
  return {
    landingMismatch,
    trulyMissing: [...new Set(trulyMissing)],
  };
}

/**
 * 可执行产物语法探针（★ 2026-11-09 新增，hermes verification_stop 同构的
 * 确定性无 LLM 判据）：对回执/声称记录里的脚本类交付物做「语法能否通过」
 * 静态检查——JS/TS 用 `node --check`、shell 用 `bash -n`。
 *
 * 治 v9 P1 压测 Task 1 残余缺口：模型写出带语法错的分析脚本（如
 * `(daily[x]=...) += i` 非法左值 + 缺对象字面量开括号），sed 修一半就撞
 * 收尾线，磁盘上留着一个**跑不起来的脚本**，任务却照常报完成。磁盘核验
 * （reconcileClaimedAgainstReceipts）只看文件**在不在**，看不见**能不能跑**。
 *
 * 纯函数（注入 probe，返回探针结果而非内部 exec）+ 确定性 probe 实现
 * （runScriptSyntaxProbe，node --check / bash -n，短超时防卡死）分离：
 * 探针结果可注入测试；实现只做 I/O。
 * 只探存在的文件；失败只标记不抛——收尾路径对探针异常必须保持静默降级。
 */
export interface SyntaxProbeResult {
  /** 通过语法检查的交付物路径（原样返回）。 */
  ok: string[];
  /** 语法检查失败的交付物路径 + 错误首行（供续跑指令精确定位）。 */
  broken: Array<{ path: string; error: string }>;
}

const SYNTAX_PROBE_EXTS: ReadonlyArray<[RegExp, string]> = [
  [/\.(js|mjs|cjs)$/i, "node --check"],
  [/\.(sh|bash)$/i, "bash -n"],
  // ★ 2026-11-16：机器可读交付物（.json）同样做确定性探针。v12 压测 Task 2
  //   实测：模型把 --json 模式的 dry-run 诊断行打到 stdout，`> baseline.json`
  //   得到「前导文本 + JSON」的非法文件；此前脚本探针不覆盖 .json，坏 JSON
  //   一路收尾。JSON.parse 失败计入 syntaxBroken → 续跑让模型修正落盘。
  [/\.json$/i, "json"],
];

/** 判断单个文件是否需要语法探针（脚本类交付物）。 */
export function needsSyntaxProbe(p: string): boolean {
  return SYNTAX_PROBE_EXTS.some(([re]) => re.test(p));
}

/** 对单个文件跑语法探针。返回 null（不适用）/ 空串（通过）/ 错误首行（失败）。
 * 短超时 + 吞所有异常：探针自身故障绝不升级为任务失败。 */
export function runScriptSyntaxProbe(p: string): string | null {
  const kind = SYNTAX_PROBE_EXTS.find(([re]) => re.test(p))?.[1];
  if (!kind) return null;
  try {
    if (kind === "json") {
      // 大文件跳过：探针只做「能否被消费」的合理性校验，不承担数据加载职责。
      const stat = fs.statSync(p);
      if (stat.size > 5 * 1024 * 1024) return null;
      const raw = fs.readFileSync(p, "utf8").replace(/^﻿/, ""); // 容忍 UTF-8 BOM
      try {
        JSON.parse(raw);
        return "";
      } catch (err: unknown) {
        return `JSON.parse: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    const args = kind === "bash -n" ? ["-n", p] : ["--check", p];
    const bin = kind === "bash -n" ? "bash" : "node";
    try {
      execFileSync(bin, args, { timeout: 8000, encoding: "utf8", stdio: "pipe" });
      return ""; // 退出码 0 即通过
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string };
      const raw = ((e?.stderr || e?.stdout) || "").toString().trim();
      return raw.split("\n").slice(0, 3).join(" ") || "syntax check failed";
    }
  } catch {
    return ""; // 探针自身异常（超时 / node、bash 缺失）→ 视为通过，不阻断收尾
  }
}

/**
 * 对一组交付物路径做语法探针，聚合 ok / broken。纯函数（依赖注入的
 * 单文件探针），导出供测试。
 */
export function probeDeliverableSyntax(
  paths: string[],
  exists: (p: string) => boolean,
  probe: (p: string) => string | null,
): SyntaxProbeResult {
  const ok: string[] = [];
  const broken: Array<{ path: string; error: string }> = [];
  for (const p of paths) {
    if (!needsSyntaxProbe(p)) continue;
    if (!exists(p)) continue; // 缺失由回执对账负责，这里只判语法
    const r = probe(p);
    if (r === null) continue; // 不适用
    if (r === "") ok.push(p);
    else broken.push({ path: p, error: r });
  }
  return { ok, broken };
}

/**
 * 创造性任务分类器（v10 Task 4 事故抽自 AgentModelExecutor，单一真相）。
 *
 * 旧实现把两个正则（CREATIVE_TASK_PATTERN / WRITE_PATH_REQUEST_RE）内联在
 * tryCallLLM 调用点，既不可单测，又出过两次线上误杀：
 * - v5 Task 4/5（2026-10-28）：动词组只收「写入」，"把设计文档保存 /tmp/..."
 *   措辞漏检 → 工具全禁 → 文件从未落盘。
 * - v10 Task 4（2026-11-09）：「写 /abs/path/x.md」不在动词组 → 同样事故。
 *
 * 判定语义：任务文本命中 CREATIVE_TASK_PATTERN，且**未**在文本前后出现
 * 「落盘动词 + 路径 token」结构（looksLikeWritePathRequest），才算创造性任务。
 * 纯创意任务（"写一篇故事"）没有路径 token，仍判创造性；
 * "写 /path/x.md 方案" 因含写路径请求而保留工具能力。
 */
const CREATIVE_TASK_PATTERN =
  /(?:设计.*API|RESTful.*API|API.*设计|产品需求文档|PRD|商业计划书|商业分析|技术文档|入门指南|操作指南|学习路径|短篇小说|写一篇|创作一篇|写一个.*故事|起草.*方案|需求分析|竞品分析|市场痛点|商业模式|财务预测|融资需求|团队配置|目标用户画像|用户旅程图|技术约束|成功指标|差异化策略)/i;

/** 路径 token 组 + 落盘动词组：「写」必须放在「写入」之后——若「写」排在最前，
 * 「写入」的「写」先命中、留下「入」半截参与后续匹配，路径 40 字窗口偏移，
 * 漏检风险回归。用普通正则字面量（反引号在 /…/ 里是普通字符，无需 String.raw）。
 *
 * ★ 2026-11-16（v13 Task 9）：交付物裸文件名（如「生成 api.md」「写入 report.json」）
 * 不含 `/`，旧正则漏检 → 文档工程类任务被 CREATIVE_TASK_PATTERN 的「技术文档」
 * 命中后工具全禁（27→0），模型读写皆无 → 0 交付。带常见交付扩展名的裸文件
 * token 与绝对路径同等对待；纯创意任务（"写一篇短篇小说"）仍无 token，不受影响。 */
const WRITE_PATH_REQUEST_RE =
  /(?:写入|写|保存到|保存|创建|生成|输出到|产出|交付|放到|落盘|另存)\s*[^。\n]{0,40}?(?:`[^`]+`|\/[A-Za-z0-9_\-./]+|[A-Za-z]:\\|[A-Za-z0-9_\-.]+\.(?:md|markdown|txt|json|jsonl|csv|tsv|sh|bash|py|html|css|yml|yaml|toml|ini|conf|service|xml|svg|sql|db|sqlite|log|env))/;

/** 「在 <目录> 下交付/生成…」= 明确的交付目录请求。路径在动词**之前**，
 * 上面的「动词→token」窗口覆盖不到；v13 Task 9 的「在 …/v13-api-docs/ 下交付
 * 文档生成器」正属此类。目录后必须是交付类动词，避免「在 /tmp 下发现了…」误判。 */
const WRITE_TARGET_DIR_RE =
  /(?:在|到)\s*(?:`[^`]+`|\/[A-Za-z0-9_\-./]+)\s*(?:目录)?\s*下\s*(?:交付|生成|创建|写|实现|产出)/;

/** 文本是否含「写文件落路径」结构（如 `写 /abs/path/x.md` / `在 /dir/ 下交付`）。 */
export function looksLikeWritePathRequest(text: string): boolean {
  return WRITE_PATH_REQUEST_RE.test(text) || WRITE_TARGET_DIR_RE.test(text);
}

/**
 * 判定是否为创造性任务。prevUserContent 为可选的上一条 user 消息文本：
 * 仅当文本本身或上一条消息命中 creative 模式才判创造性（2026-10-27 防跨任务
 * 粘连），且两者都未含写路径请求时保留工具能力。
 */
export function judgeCreativeTask(text: string, prevUserContent?: string): boolean {
  if (looksLikeWritePathRequest(text)) return false;
  if (prevUserContent !== undefined && looksLikeWritePathRequest(prevUserContent)) return false;
  return (
    CREATIVE_TASK_PATTERN.test(text) ||
    (prevUserContent !== undefined && CREATIVE_TASK_PATTERN.test(prevUserContent))
  );
}

/**
 * 判断路径是否为候选文件路径（有扩展名、不是 URL、不是系统路径）。
 */
function isCandidateFilePath(p: string): boolean {
  if (!p) return false;
  // 过滤 URL
  if (/^https?:\/\//i.test(p)) return false;
  // 过滤系统路径
  if (/^\/(?:proc|sys|dev|run|boot|sbin|bin)\//.test(p)) return false;
  // 过滤目录路径（无扩展名）——只检查有扩展名的文件
  const basename = p.split("/").pop() || "";
  if (!basename.includes(".")) return false;
  // 过滤常见的非文件路径（npm/pnpm 包路径等）
  if (/\/(?:node_modules|dist|build|out|src)\//.test(p) && !/\.(?:ts|js|json|md|py|txt|csv|html|css|xml|yaml|yml|toml)$/.test(basename)) return false;
  return true;
}

/**
 * 从本回合工具调用记录中提取真实执行过的 shell 命令文本。
 * 用于「声称运行了验证命令但无执行记录」对账（claimed_command_not_executed，
 * v4 Task 8 事故）。只收录带 command 参数的执行类工具（shell_exec 等）；
 * execute_code 的 code 参数是脚本内容而非命令行，刻意不收录（避免子串误匹配）。
 * 导出仅供测试。
 */
export function extractExecutedShellCommands(
  calls: Array<{ name: string; arguments?: Record<string, unknown> }>,
): string[] {
  const out: string[] = [];
  for (const c of calls) {
    const name = c.name.toLowerCase();
    if (
      !name.includes("shell") &&
      !name.includes("exec") &&
      !name.includes("bash") &&
      !name.includes("terminal")
    ) continue;
    const cmd = c.arguments?.command;
    if (typeof cmd === "string" && cmd.trim()) out.push(cmd.trim());
  }
  return out;
}

/**
 * 计算两个字符串的重叠率（基于字符 n-gram 的 Jaccard 相似度）。
 * 用于检测模型是否在续跑后产生了与上次 yield 高度相似的回复（循环守卫）。
 */
function overlapRatio(a: string, b: string): number {
  if (!a || !b) return 0;
  const n = 10; // 10-gram
  const setA = new Set<string>();
  const setB = new Set<string>();
  for (let i = 0; i <= a.length - n; i++) setA.add(a.slice(i, i + n));
  for (let i = 0; i <= b.length - n; i++) setB.add(b.slice(i, i + n));
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const g of setA) if (setB.has(g)) intersection++;
  return intersection / Math.min(setA.size, setB.size);
}


// ── Helper: session persistence delegation ──

function getSessionPersistenceDeps(deps: LLMCallerDeps): SessionPersistenceDeps {
  return {
    sessionDataDir: deps.sessionDataDir,
    sessionPersistenceEnabled: deps.sessionPersistenceEnabled,
    autoCompactionEnabled: deps.autoCompactionEnabled,
    compactionTokenThreshold: deps.compactionTokenThreshold,
    idleCompactAfterSeconds: deps.idleCompactAfterSeconds,
    idleCompactionTracker: deps.idleCompactionTracker,
    // R11 GAP-23：todo 压缩后重注入（formatForInjection 此前零调用死码）
    todoSnapshotProvider: deps.todoSnapshotProvider,
    conversationHistory: deps.conversationHistory,
    compactionManager: deps.compactionManager,
    lifecycleManager: deps.lifecycleManager,
    sessionManager: deps.sessionManager,
    memoryHub: deps.memoryHub,
    // P2 接线：压缩前后派发 before/after_compaction 插件钩子
    pluginManager: deps.pluginManager,
    compactionReason: "auto",
    // R23K：SessionManager 树写入端归属到真实 agent（persistEarlyReturn 等）
    agentIdForSession: deps.agentIdForSession,
    // LLM 摘要生成器：调用 callLLMOnce 用第一个 provider 生成摘要。
    // 对标 Hermes ContextCompressor 的辅助 LLM 调用（auxiliary.compression）。
    llmSummarizer: async (prompt: string): Promise<string> => {
      const provider = deps.providers[0];
      if (!provider) return "";
      const result = await callLLMOnce(
        provider,
        [{ role: "user", content: prompt }],
        [],
        "none",
        undefined,
        deps,
      );
      if (result?.message?.content) return result.message.content;
      return "";
    },
  };
}

// ── Tool groups for dynamic loading ──
// Tools are organized into groups by capability. The LLM receives the
// "core" group always, plus groups that match the current task intent.
// This reduces the number of tool definitions sent to the LLM (best
// practice: ≤15 tools per request) and improves tool selection accuracy.
//
// Composable toolsets: a group may declare `includes` referencing other
// groups by name. When a group is activated, all transitively included
// groups are also activated. Cycle detection uses a visited set (hermes
// toolsets.py resolve_toolset pattern).

interface ToolGroupDef {
  tools: string[];
  keywords: string[];
  /** 其他工具集名称，激活时一并包含（递归解析，带循环检测）。 */
  includes?: string[];
}

/**
 * 工具分组（关键词激活 + 会话单调并集）。
 *
 * ★ P0-5（2026-10-27）常驻工具瘦身：
 *   此前只有 core/browser/skill/email/coding/media/scheduler/memory 八组，
 *   **其余 70 个工具不在任何组里 → 逐轮无条件下发**，实测 ≈37.5K 字符
 *   （≈9–11K token），比整段系统提示词（≈20.8K 字符）还大。这部分是纯粹的
 *   固定前缀开销，每轮重复计费。
 *
 *   本轮把其中「领域专用、关键词可可靠命中」的工具全部收进分组：
 *   会话首消息未命中关键词时不下发，命中后进入单调并集、此后整段保持字节
 *   稳定（缓存不再逐轮漂移）。
 *
 *   ★ 2026-10-29 第二轮瘦身：core 扩到 10 个常驻工具
 *   （+execute_code / +todo_list），其余未分组工具全部收进 on-demand 组。
 *   原 7 个「刻意保留常驻」的工具中，execute_code / todo_list 升入 core；
 *   code_search / dev_check / verify_project 收进 dev 组（关键词覆盖编码语境）；
 *   workflow 本就在 workflow 组；apply_patch 是创建类白名单恒定下发。
 *   创建类白名单（isCreationTool）不受影响，仍恒定下发防「无接口」bug。
 *
 *   ★ 注意「创建类」工具（isCreationTool 白名单）即使被分进某组也**仍然恒定
 *   下发**，所以把它们放进组里不省 token——但为了组内语义完整仍照写，
 *   输出分档时会把它们归入稳定基座（见 buildOpenAITools 的档 1）。
 */
// 「无关键词命中」时的兜底技能集——**只含技能发现/执行/安装**这 3 个复合工具。
// 不能用 TOOL_GROUPS.skill.tools 代替：该组含 skill_manage 全部动作，
// 兜底集刻意只留技能入口，避免任何模糊首消息都常驻下发全部技能管理动作。
const SKILL_DISCOVERY_TOOLS = [
  "skill_manage", "skill_list", "skill_view",
];

const TOOL_GROUPS: Record<string, ToolGroupDef> = {
  core: {
    tools: [
      "web_search", "web_fetch", "file_write", "file_read",
      "file_list", "file_delete", "shell_exec", "sequential_thinking",
      "execute_code", "todo_list",
    ],
    keywords: [], // always included
  },
  browser: {
    tools: [
      "browser_navigate", "browser_launch", "browser_screenshot",
      "browser_get", "browser_act", "browser_tabs", "browser_js_eval",
      "browser_extract_dom", "browser_login",
      // ↑ 以下 2 个此前未分组、逐轮常驻（≈4.2K 字符）
      "browser_scroll", "browser_wait",
      // ↑ 以下 8 个 Hermes 对齐批次（9b89913）新增的浏览器补全工具，此前
      // 未分组 → 逐轮常驻（≈8.1K 字符 ≈2.2K token/轮）。收进本组，由浏览器
      // 关键词统一激活；会话单调并集保证激活一次后在场不回退。
      "browser_back", "browser_press", "browser_get_images", "browser_vision",
      "browser_cdp", "browser_dialog", "browser_vault", "browser_exec",
    ],
    keywords: [
      "browse", "browser", "网页", "网站", "打开", "navigate", "click", "screenshot",
      "登录", "login", "网页操作", "填写表单", "截图",
      // 补充中文常见说法，覆盖此前常驻的 10 个浏览器工具的用途
      "浏览器", "滚动", "scroll", "悬停", "hover", "下拉框", "下拉菜单",
      "等待加载", "页面元素", "dom 索引", "提取页面", "页面检查",
      // ↑ 8 个补全工具的用途关键词（返回/按键/取图/视觉/对话框/CDP/凭据/执行）
      "返回上一页", "后退", "back", "按键", "press", "keystroke", "取图", "图片",
      "images", "视觉", "vision", "对话框", "弹窗", "dialog", "弹窗处理",
      "devtools", "cdp", "凭据", "vault", "执行脚本",
    ],
  },
  skill: {
    tools: ["skill_manage", "skill_list", "skill_view"],
    keywords: ["skill", "技能", "install skill", "安装技能", "搜索技能", "翻译", "translate", "转换", "convert", "查找技能", "执行技能", "卸载技能", "创建技能"],
  },
  email: {
    tools: ["email"],
    // 必须覆盖中文常见说法：「邮箱」此前缺失，导致「添加邮箱账户」无法激活本组，
    // email / add_account 被静默裁剪，模型误判「系统没有添加接口」（真实事故）。
    keywords: [
      "email", "e-mail", "邮件", "邮箱", "邮件账户", "邮箱账户", "电子邮箱",
      "发送邮件", "发邮件", "收邮件", "收件箱", "inbox", "send email",
      "添加邮箱", "配置邮箱", "注册邮箱", "邮件账号", "邮箱账号",
      "imap", "smtp", "pop3", "授权码",
    ],
  },
  coding: {
    tools: ["execute_programming_task", "decompose_programming_task", "assess_coding_capability", "get_task_result"],
    keywords: ["programming", "编程", "代码", "code", "开发", "程序", "写代码", "实现功能"],
  },
  media: {
    tools: ["video", "music", "image_generate", "markitdown_convert"],
    keywords: ["video", "视频", "download", "下载", "music", "音乐", "歌曲", "youtube", "b站", "抖音", "generate video", "生成视频", "制作视频", "create video", "生成图片", "画图", "generate image", "create image", "draw", "画一张", "图片生成"],
  },
  scheduler: {
    tools: ["scheduler"],
    // R25（NL 定时任务族，v44 压测实证）：「N 分钟后/每天/明天/提醒」等 CJK
    // 自然语言定时表达此前不命中本组（关键词表只有 定时/cron/定期），scheduler
    // 工具被静默裁剪 → 模型自造方案（shell sleep/周期任务硬凑），T4 类任务死循环。
    // 词均带「时间→触发动作」的调度语义；纯话题（「我每天都写代码」）误激活的代价
    // 只是多一个工具在手上（模型不会凭空建任务），漏激活的代价是整类功能不可达——
    // 取宽不取窄。
    keywords: [
      "schedule", "定时", "cron", "调度", "定期", "计划任务",
      "死信", "dlq", "重试队列", "失败重试", "投递失败",
      // R25 CJK 追加：周期/相对延迟/相对日词 三类 NL 调度形态
      "每天", "每日", "每周", "每个月", "每隔", "隔天", "每周一", "每周五",
      "分钟后", "小时后", "秒后", "天之后",
      "明天", "后天", "下周", "提醒我",
    ],
  },
  memory: {
    // 记忆/会话检索组：memory（语义记忆）/ session_search（历史会话全文检索）
    // 关键词收紧：移除「存储/检索/session」等过度宽泛词——这些词在技术讨论中
    // 频繁出现但并不意味着用户需要记忆/会话检索能力，反而会导致 memory 组被
    // 误激活，增加 tools 数组大小，影响缓存前缀稳定性。
    tools: ["memory", "session_search"],
    keywords: ["memory", "记忆", "记住", "回忆", "remember", "recall", "忘记", "历史会话", "之前的对话", "上次聊", "会话记录"],
  },
  // ── 以下 7 组为 P0-5 新增：把原先「不分组 → 逐轮常驻」的领域工具收进分组 ──
  git: {
    tools: ["git"],
    // 「代码/code/开发/修复/修改/实现」与 coding 组同源：只要消息进入编码语境，
    // git 工具就该在手（status/diff/log 是每轮定位改动的常规动作）。
    // 兜底：即便真的没命中，模型仍可用 core 组的 shell_exec 执行 git 命令。
    keywords: ["git", "commit", "推送", "push", "拉取", "分支", "branch", "合并", "merge", "diff", "仓库", "repo", "代码库", "版本历史", "回滚", "撤销", "stash", "blame", "追溯", "改动", "编程", "代码", "code", "开发", "写代码", "修复", "修改", "实现", "提交代码"],
  },
  kanban: {
    tools: ["kanban"],
    keywords: ["kanban", "看板", "任务板", "任务队列", "领取任务", "看板统计", "board"],
  },
  vision: {
    tools: ["vision_analyze"],
    keywords: ["截图分析", "截图", "图片分析", "视觉分析", "屏幕截图", "对比图片", "找元素", "界面检查", "ui 检查", "图像识别", "视觉", "vision", "screenshot analysis", "analyze image"],
  },
  computer: {
    tools: ["computer_use"],
    keywords: ["电脑", "桌面", "鼠标", "键盘", "窗口管理", "远程桌面", "gui", "desktop", "mouse", "keyboard", "computer use", "电脑自动化", "桌面自动化", "点击屏幕"],
  },
  checkpoint: {
    tools: ["checkpoint"],
    keywords: ["检查点", "checkpoint", "存档", "快照", "回滚点", "保存进度", "恢复现场", "进度存档"],
  },
  workflow: {
    tools: ["workflow"],
    keywords: ["workflow", "工作流", "编排", "流程编排"],
  },
  research: {
    // 研究类意图（research action）已并入 web_search；本组保留关键词语义
    // （命中「研究/调研」时显式激活），web_search 本身在 core 组恒定下发。
    tools: ["web_search"],
    keywords: ["研究", "调研", "查证", "资料收集", "事实核查", "research", "文献"],
  },
  // ── 2026-10-29 第二轮瘦身：以下 4 组把原「未分组常驻」的 10 个工具收进 on-demand ──
  dev: {
    // 开发/调试工具组：dev_check（test/lint）/ code_search（text/references）/
    // verify_project（项目验证）/ apply_patch（SEARCH/REPLACE 补丁 + 重命名）。
    // 关键词覆盖编码语境，与 git 组同源——「开发/代码/修复/修改」等词命中时
    // git+dev 同时激活，工具集一次到位。apply_patch 是主编辑工具，务必与
    // 「修改/修复/实现」同组，否则改代码的请求可能拿不到它。
    tools: ["dev_check", "code_search", "verify_project", "apply_patch"],
    keywords: ["开发", "代码", "测试", "lint", "验证", "调试", "debug", "dev", "test", "verify", "code", "search", "报错", "修复", "修改", "实现", "编程", "代码搜索", "代码检查", "项目验证", "code search", "跑测试", "运行测试", "改成", "改为", "替换", "重构", "patch", "edit", "编辑"],
  },
  report: {
    // 报告生成工具：report（generate/templates/email_digest/weekly）
    tools: ["report"],
    keywords: ["报告", "report", "周报", "生成报告", "总结报告", "报告生成", "weekly", "邮件摘要", "email digest"],
  },
  document: {
    // 办公文档生成工具：document（create_docx / create_xlsx / create_pptx）
    // 此前未分组 → 逐轮常驻（≈1.7K 字符）。与 report 分开成组：report 是
    // 「总结/汇总」语义，document 是「产出文件」语义，关键词几乎不重叠。
    tools: ["document"],
    keywords: ["文档", "docx", "xlsx", "pptx", "word", "excel", "ppt", "演示文稿", "幻灯片", "表格", "document"],
  },
  planning: {
    // 任务规划/分类工具：task_plan（decompose/status/templates）/ classify_task（classify/stats）
    tools: ["task_plan", "classify_task"],
    keywords: ["任务分解", "任务规划", "任务分类", "复杂任务", "任务管理", "分解任务", "规划任务", "task decompose", "task plan", "classify task"],
  },
  system: {
    // 系统/内部工具：execute_tool_chain / complete_bootstrap / permission_status / error_stats
    // 这些工具使用频率低，关键词精确匹配即可。
    tools: ["execute_tool_chain", "complete_bootstrap", "permission_status", "error_stats"],
    keywords: ["工具链", "tool chain", "bootstrap", "初始化", "权限状态", "权限检查", "错误统计", "错误恢复", "完成引导"],
  },
};

// ── buildOpenAITools ──

export function buildOpenAITools(
  registeredTools: Map<string, { definition: ToolDefinition; handler: (params: Record<string, unknown>) => Promise<unknown>; checkFn?: () => boolean; dynamicSchemaOverrides?: () => Partial<ToolDefinition> }>,
  message?: string,
  checkFnEvaluator?: (checkFn: () => boolean) => boolean,
  /**
   * ★ P0-2（2026-10-16 缓存命中改造）：会话已激活的工具**单调并集**。
   * 传入时以此为种子做关键词并集（只增不减）——同一会话稳态下 tools JSON
   * 字节恒定，请求体末尾的 tools 段不再逐轮漂移。
   * ★ 2026-10-27 更正：tools 在 key 插入序上位于 messages 之后（请求体末尾），
   * 故 tools 段的字节稳定只影响 **tools 段自身**的缓存命中，不波及 messages
   * 前缀（含冻结系统提示）。本函数仍要保证字节稳定——tools 段约占请求的
   * 18K 字符（≈5K token），逐轮漂移等于每轮重算这 5K token。
   * 不传（或传空）时保持 fresh-session 语义，与旧行为字节一致（向后兼容：
   * /health 工具计数走 message === undefined 全量分支）。
   */
  baseTools?: Set<string> | null,
  /** 出参：本轮激活结果（会话调用方回写 Map，下一轮作为 baseTools 传入）。 */
  out?: { activeTools?: Set<string> },
  /** R28：agent 工具策略判定（同一谓词亦用于执行期门禁）。 */
  isToolAllowed?: (toolName: string) => boolean,
): OpenAIToolEntry[] {
  // Determine which tool groups to include based on the user message.
  // Core group is always included. Other groups are included if the
  // message contains relevant keywords.
  //
  // Composable toolsets: when a group is activated, recursively activate
  // all groups listed in its `includes` field. Cycle detection via visited
  // set — silently skip already-visited nodes (hermes toolsets.py pattern).
  const activeTools = baseTools && baseTools.size > 0
    ? new Set(baseTools)
    : new Set(TOOL_GROUPS.core.tools);

  const activateGroup = (groupName: string, visited: Set<string>): void => {
    if (visited.has(groupName)) return; // cycle or diamond — skip
    visited.add(groupName);
    const group = TOOL_GROUPS[groupName];
    if (!group) return;
    for (const t of group.tools) activeTools.add(t);
    if (group.includes) {
      for (const inc of group.includes) {
        activateGroup(inc, visited);
      }
    }
  };

  if (message) {
    const lowerMsg = message.toLowerCase();
    for (const [name, group] of Object.entries(TOOL_GROUPS)) {
      if (group.keywords.length > 0 && group.keywords.some(kw => lowerMsg.includes(kw.toLowerCase()))) {
        activateGroup(name, new Set());
      }
    }
    // If the message doesn't match any specific group, include core + skill
    // groups only (inspired by OpenClaw's tool profile strategy).
    // The skill_manage tool can dynamically discover and run other skills,
    // so we don't need to include ALL tools for ambiguous requests.
    //
    // ★ P0-2：仅在会话首消息（base 为空）生效。后续消息的并集已含 skill
    // （首消息激活过）或本就更多，不再反复补 skill 组导致字节抖动。
    if ((baseTools === undefined || baseTools === null || baseTools.size === 0) &&
        activeTools.size <= TOOL_GROUPS.core.tools.length) {
      for (const t of SKILL_DISCOVERY_TOOLS) activeTools.add(t);
    }
  } else {
    // No message provided — include all tools for backward compatibility
    for (const [, group] of Object.entries(TOOL_GROUPS)) {
      for (const t of group.tools) activeTools.add(t);
    }
  }

  if (out) out.activeTools = activeTools;

  // ── 输出分档（★ P0-5：tools 数组的顺序即缓存边界）──
  // tools 是请求体的一段固定前缀。同一会话内若某个工具被插到**数组中间**，
  // 它之后的所有字节全部失配 → 一次全量重算（≈整段 tools 的 token）。
  // 会话工具集是单调并集（只增不减），所以把「本轮新激活的组」排到数组末尾，
  // 前面的字节就逐轮保持前缀稳定：
  //
  //   档 0  core 组（恒定）
  //   档 1  未分组常驻工具 + 创建类工具（两者都恒定下发 → 稳定基座）
  //   档 2  本轮已激活、且上一轮就在并集里的组（按首次激活顺序）
  //   档 3  本轮新激活的组（排最后 → 前缀只增不改）
  const selected = Array.from(registeredTools.values())
    .filter((t) => {
      // ── 0. R28 agent 工具策略：策略禁止的工具连定义都不下发给模型 ──
      // 只裁剪 tools[]（请求体末尾），不动 messages 缓存前缀；执行期同一
      // 谓词再次兜底（模型仍可能从历史记忆里发起被禁工具）。
      if (isToolAllowed && !isToolAllowed(t.definition.name)) return false;

      // ── 1. 可用性门禁（最高优先级）：check_fn 判定不可用的服务一律不下发 ──
      // Service-gated tools: skip tools whose check_fn returns false.
      // Inspired by hermes-agent registry.get_definitions() — unavailable
      // tools are silently dropped so the LLM never sees them.
      //
      // ★ P0-4 缓存稳定化（2026-10-26）：已进入会话单调并集（baseTools）的工具
      // 跳过 checkFn 过滤——tools 段在请求体末尾，checkFn 抖动（服务短暂不可用
      // →恢复）会导致 tools JSON 逐轮漂移 → tools 段（≈18K 字符 ≈5K token）每轮
      // 重算。会话内已激活的工具保持在场，模型尝试调用时由执行期 checkFn 兜底报错。
      if (t.checkFn) {
        const isInSessionUnion = baseTools?.has(t.definition.name) ?? false;
        if (!isInSessionUnion) {
          if (checkFnEvaluator) {
            // 包装 checkFnEvaluator，防止其内部异常冒泡导致整个 buildOpenAITools 失败
            try {
              if (!checkFnEvaluator(t.checkFn)) return false;
            } catch {
              return false; // fail-safe: exceptions treated as unavailable
            }
          } else {
            // Fallback: evaluate directly without caching
            try {
              if (!t.checkFn()) return false;
            } catch {
              return false; // fail-safe: exceptions treated as unavailable
            }
          }
        }
      }

      // ── 2. 永不裁剪「创建/添加/注册」类工具 ──
      // 关键词激活是 best-effort 的，措辞稍有变化就可能漏激活某个组。
      // 一旦「新增某物」的工具因此消失，模型会直接失去该能力并误判
      // 「系统没有提供接口」（真实事故：说「添加邮箱账户」时 email 组关键词
      // 缺「邮箱」，email / add_account 被裁，模型遂称无法添加邮箱）。
      // 这类工具数量有限且价值极高，故无条件下发（但仍受上面的可用性门禁约束）。
      if (isCreationTool(t.definition.name)) return true;

      // ── 3. 按关键词激活结果裁剪组内的非创建类工具（省 token）──
      // Include tool if it's in the active set OR if it's not in any TOOL_GROUP
      // (i.e., dynamically registered tools not covered by groups are always included)
      const isInAnyGroup = Object.values(TOOL_GROUPS).some(g => g.tools.includes(t.definition.name));
      if (!activeTools.has(t.definition.name) && isInAnyGroup) return false;

      return true;
    });

  // 工具名 → 所属组（一个工具只记第一次出现的组，避免重复）
  const groupOfTool = new Map<string, string>();
  for (const [gName, g] of Object.entries(TOOL_GROUPS)) {
    for (const t of g.tools) if (!groupOfTool.has(t)) groupOfTool.set(t, gName);
  }
  const byName = new Map(selected.map((t) => [t.definition.name, t]));

  const ranked: typeof selected = [];
  const used = new Set<string>();
  const take = (names: string[]): void => {
    for (const n of names) {
      const t = byName.get(n);
      if (t && !used.has(t.definition.name)) {
        used.add(t.definition.name);
        ranked.push(t);
      }
    }
  };

  // 档 0：core
  take(TOOL_GROUPS.core.tools);
  // 档 1：未分组常驻（恒定下发）+ 创建类（白名单恒定下发）
  take(
    Array.from(byName.keys()).filter((n) => !groupOfTool.has(n) || isCreationTool(n)),
  );
  // 档 2 / 档 3：已激活的组按「首次激活顺序」排列。
  //
  // 顺序来源 = baseTools 的**插入序**（Set 的迭代序就是上一轮 tools 的激活序），
  // 取组内工具的最小序号作为该组位次。这一点很关键：若改用「组声明序」，
  // 某个后声明的组先激活、先声明组后激活时，后激活组一旦转为「已激活」
  // 就会跳到前面去 → 数组中间插入 → 缓存全量失配（真实回归，见
  // llm-caller.test.ts「同轮激活多个组」用例）。
  // 用插入序则「谁先激活谁靠前」，组一旦落位永不移动，前缀逐轮只增不改。
  const baseOrder = new Map<string, number>();
  // 注意：Set.forEach 的第二个实参是 value 而非下标，必须自己计数
  let bi = 0;
  for (const t of baseTools ?? []) {
    if (!baseOrder.has(t)) baseOrder.set(t, bi);
    bi++;
  }
  const groupRank = (g: ToolGroupDef): number => {
    let rank = Number.POSITIVE_INFINITY;
    for (const t of g.tools) {
      const i = baseOrder.get(t);
      if (i !== undefined && i < rank) rank = i;
    }
    return rank;
  };
  const activeGroups = Object.entries(TOOL_GROUPS)
    .filter(([, g]) => g.tools.some((t) => activeTools.has(t)))
    .sort((a, b) => {
      const ra = groupRank(a[1]);
      const rb = groupRank(b[1]);
      // 两者都未入并集（本轮新激活）→ 保持声明序（sort 稳定）
      if (ra === Number.POSITIVE_INFINITY && rb === Number.POSITIVE_INFINITY) return 0;
      return ra - rb;
    });
  for (const [, g] of activeGroups) take(g.tools);

  return ranked
    .map((t) => {
      // Dynamic schema overrides: allow tools to inject runtime-dependent
      // description/parameters at schema build time (hermes pattern).
      let effectiveDef = t.definition;
      if (t.dynamicSchemaOverrides) {
        try {
          const overrides = t.dynamicSchemaOverrides();
          if (overrides && typeof overrides === "object") {
            // 过滤掉 undefined 值，避免覆盖现有字段（如 overrides 仅返回 description 时不应清空 parameters）
            const filtered: Partial<ToolDefinition> = {};
            for (const [k, v] of Object.entries(overrides)) {
              if (v !== undefined) (filtered as Record<string, unknown>)[k] = v;
            }
            effectiveDef = { ...t.definition, ...filtered };
          }
        } catch {
          // fail-safe: use static schema on exception
        }
      }

      const props: Record<string, unknown> = {};
      const required: string[] = [];

      // wrapped/flat 归一化（见 normalizeToolParameters）——此前 wrapped 风格
      // 直接迭代会生成 {type, properties, required} 三个字符串参数的损坏 schema。
      const { properties: params, required: topLevelRequired } = normalizeToolParameters(effectiveDef.parameters);
      for (const [key, paramDef] of Object.entries(params)) {
        const p = paramDef as Record<string, unknown>;
        // 完整透传 schema（items/minItems/additionalProperties/嵌套 properties 等）；
        // 仅在缺省时补 type/description 兜底——此前重建子集会丢失嵌套结构。
        const prop: Record<string, unknown> = { ...p };
        // ★ 2026-10-30 修复（v6 压测 Agnes-china 400 错误）：递归剥离所有层级的 required 字段。
        //   JSON Schema 规范中 required 是对象级别字段（字符串数组），不是属性内部字段。
        //   Agnes-china（OpenAI 兼容网关）严格校验：属性内部的 required: false 会导致
        //   400 Bad Request（"False is not of type 'array'"）。所有工具定义都使用了
        //   flat 风格的 required: true/false 在属性内部——包括嵌套在 items.properties
        //   内部的子属性（如 document-tools.ts 的表格行/单元格定义）。此前仅删除顶层
        //   属性的 required，嵌套层级的仍然泄漏到 API → 400。
        //   顶层 required 数组已由 line 2258-2262 的启发式逻辑生成。
        stripNestedRequired(prop);
        if (!prop.type) prop.type = "string";
        if (!prop.description) prop.description = key;
        props[key] = prop;
        // wrapped schema 以顶层 required 数组为准；flat schema 走逐属性启发式
        // （与 validateToolParams 一致：描述里标 "Optional" 的参数不进 required 列表）
        if (topLevelRequired !== undefined) {
          if (topLevelRequired.includes(key)) required.push(key);
        } else if (p.required !== false && p.default === undefined && !/optional/i.test(String(p.description ?? ""))) {
          required.push(key);
        }
      }

      return {
        type: "function",
        function: {
          name: effectiveDef.name,
          description: effectiveDef.description,
          parameters: {
            type: "object",
            properties: props,
            required,
          },
        },
      };
    });
}

// ── StreamingTagScrubber ──
// 灵感来自 hermes-agent StreamingThinkScrubber：有状态的流式标签清洗器，
// 处理跨 chunk 分裂的 <think>/<reasoning> 等推理标签，防止内部推理
// 内容泄漏到用户输出。状态机跟踪是否在标签内，部分标签跨 chunk 持留。

const SCRUBBER_OPEN_TAGS = ["<think>", "<thinking>", "<reasoning>", "<thought>"];
const SCRUBBER_CLOSE_TAGS = ["</think>", "</thinking>", "</reasoning>", "</thought>"];
const SCRUBBER_MAX_TAG_LEN = Math.max(...SCRUBBER_OPEN_TAGS.concat(SCRUBBER_CLOSE_TAGS).map(t => t.length));

/**
 * 有状态的流式标签清洗器。
 * feed() 接收 delta 文本，返回清洗后的可见文本。
 * flush() 在流结束时调用，返回持留的缓冲区。
 * reset() 在每个新 turn 开始时调用。
 */
export class StreamingTagScrubber {
  private inSpan = false;
  private buf = "";
  /**
   * 被清洗掉的推理内容（<think> / <reasoning> / <thinking> / <thought> 内部文本）。
   *
   * 真实事故（2026-10-08）：用户反馈「任务完成后整个思考过程一点都看不到」。
   * 根因之一就是这里 —— span 内的推理文本被**直接丢弃**，既没进正文也没留存。
   * 现在把它累积起来，由调用方取走作为「思考轨迹」的一部分。
   */
  private capturedReasoning = "";

  /** 取走已捕获的推理文本（并清空累积器）。 */
  takeReasoning(): string {
    const v = this.capturedReasoning;
    this.capturedReasoning = "";
    return v;
  }

  /** 只读查看已捕获的推理文本长度，便于流式判断是否需要上报。 */
  get reasoningLength(): number {
    return this.capturedReasoning.length;
  }

  /** 处理一个 delta，返回可见文本。 */
  feed(text: string): string {
    if (!text) return "";
    let output = "";
    this.buf += text;

    while (this.buf.length > 0) {
      if (this.inSpan) {
        // 在 span 内：寻找闭合标签
        const closeIdx = this.findCloseTag(this.buf);
        if (closeIdx >= 0) {
          // 找到闭合标签：span 内容**不输出到正文，但累积到推理轨迹**
          const closeTag = this.matchCloseTag(this.buf, closeIdx);
          this.capturedReasoning += this.buf.slice(0, closeIdx);
          this.buf = this.buf.slice(closeIdx + closeTag.length);
          this.inSpan = false;
        } else {
          // 未找到闭合标签，持留可能是部分闭合标签的尾部
          const partialSuffix = this.maxPartialCloseSuffix(this.buf);
          if (partialSuffix.length > 0) {
            // 持留部分标签，其余作为推理内容累积
            this.capturedReasoning += this.buf.slice(0, this.buf.length - partialSuffix.length);
            this.buf = this.buf.slice(this.buf.length - partialSuffix.length);
          } else {
            // 无部分标签：全部累积为推理内容（在 span 内的内容不输出到正文）
            this.capturedReasoning += this.buf;
            this.buf = "";
          }
          break; // 等待更多 delta
        }
      } else {
        // 在 span 外：寻找开标签
        const openIdx = this.findOpenTag(this.buf);
        if (openIdx >= 0) {
          // 找到开标签，输出标签前的文本
          output += this.buf.slice(0, openIdx);
          const openTag = this.matchOpenTag(this.buf, openIdx);
          this.buf = this.buf.slice(openIdx + openTag.length);
          this.inSpan = true;
        } else {
          // 未找到开标签，输出除可能的部分标签尾部外的所有内容
          const partialSuffix = this.maxPartialOpenSuffix(this.buf);
          if (partialSuffix.length > 0) {
            output += this.buf.slice(0, this.buf.length - partialSuffix.length);
            this.buf = partialSuffix;
          } else {
            output += this.buf;
            this.buf = "";
          }
          break; // 等待更多 delta
        }
      }
    }

    return output;
  }

  /** 流结束时调用，返回持留的缓冲区。 */
  flush(): string {
    if (this.inSpan) {
      // 仍在未闭合 span 内：这段文本**同样是模型推理**，不能丢——
      // 累计进 capturedReasoning 交给调用方入轨迹，只是不进正文。
      // （原实现直接 buf="" 丢弃，未闭合 <think> 的推理会凭空消失。）
      this.capturedReasoning += this.buf;
      this.buf = "";
      this.inSpan = false;
      return "";
    }
    const tail = this.buf;
    this.buf = "";
    return tail;
  }

  /** 每个新 turn 开始时调用。 */
  reset(): void {
    this.inSpan = false;
    this.buf = "";
  }

  private findCloseTag(text: string): number {
    let minIdx = -1;
    for (const tag of SCRUBBER_CLOSE_TAGS) {
      const idx = text.toLowerCase().indexOf(tag);
      if (idx >= 0 && (minIdx < 0 || idx < minIdx)) {
        minIdx = idx;
      }
    }
    return minIdx;
  }

  private matchCloseTag(text: string, idx: number): string {
    const lower = text.toLowerCase();
    for (const tag of SCRUBBER_CLOSE_TAGS) {
      if (lower.startsWith(tag, idx)) return tag;
    }
    return SCRUBBER_CLOSE_TAGS[0]; // fallback
  }

  private findOpenTag(text: string): number {
    let minIdx = -1;
    for (const tag of SCRUBBER_OPEN_TAGS) {
      const idx = text.toLowerCase().indexOf(tag);
      if (idx >= 0 && (minIdx < 0 || idx < minIdx)) {
        minIdx = idx;
      }
    }
    return minIdx;
  }

  private matchOpenTag(text: string, idx: number): string {
    const lower = text.toLowerCase();
    for (const tag of SCRUBBER_OPEN_TAGS) {
      if (lower.startsWith(tag, idx)) return tag;
    }
    return SCRUBBER_OPEN_TAGS[0]; // fallback
  }

  /** 返回 buf 的最长后缀，该后缀是某个闭合标签的前缀。 */
  private maxPartialCloseSuffix(buf: string): string {
    const lower = buf.toLowerCase();
    for (let len = Math.min(buf.length, SCRUBBER_MAX_TAG_LEN - 1); len > 0; len--) {
      const suffix = lower.slice(lower.length - len);
      for (const tag of SCRUBBER_CLOSE_TAGS) {
        if (tag.startsWith(suffix)) return buf.slice(buf.length - len);
      }
    }
    return "";
  }

  /** 返回 buf 的最长后缀，该后缀是某个开标签的前缀。 */
  private maxPartialOpenSuffix(buf: string): string {
    const lower = buf.toLowerCase();
    for (let len = Math.min(buf.length, SCRUBBER_MAX_TAG_LEN - 1); len > 0; len--) {
      const suffix = lower.slice(lower.length - len);
      for (const tag of SCRUBBER_OPEN_TAGS) {
        if (tag.startsWith(suffix)) return buf.slice(buf.length - len);
      }
    }
    return "";
  }
}

// ── Anthropic 原生 Messages API 格式转换 ──
// Anthropic 官方端点为 POST /v1/messages（非 OpenAI 兼容的
// /v1/chat/completions），请求/响应/SSE 事件格式均不同。以下转换函数
// 把通用（OpenAI 兼容）格式与 Anthropic 原生格式互转，仅在
// provider.provider === "anthropic" 时启用，不影响其他 provider。

/** Anthropic tool_choice：auto→{type:"auto"}，required→{type:"any"}。 */
function convertToolChoiceToAnthropic(
  toolChoice: "auto" | "required" | "none",
): Record<string, unknown> | undefined {
  if (toolChoice === "required") return { type: "any" };
  if (toolChoice === "auto") return { type: "auto" };
  return undefined; // "none"：不传 tools
}

/** OpenAI function tool → Anthropic tool（input_schema 而非 parameters）。 */
function convertToolsToAnthropic(
  tools: Array<{ type: string; function: Record<string, unknown> }>,
): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    name: t.function.name,
    description: t.function.description,
    input_schema: t.function.parameters,
  }));
}

/**
 * 提取消息文本/多模态内容为 Anthropic content blocks。
 * - 字符串内容：无 cache_control 时返回单 text block；有 cache_control 时
 *   挂在 block 上（Anthropic 断点语义要求 cache_control 在 content block 上，
 *   而非 message 对象上）。
 * - ChatContent[]（text/image_url/input_audio/file）→ Anthropic
 *   text/image/document/audio blocks（data URI 拆出 base64 source）。
 */
interface AnthropicContentPart {
  type?: string;
  text?: string;
  /** Anthropic 先手回合 thinking 块（带 signature；见 anthropic-thinking-policy.ts） */
  thinking?: string;
  signature?: string;
  image_url?: { url?: string };
  file?: { data?: string; mimeType?: string; filename?: string };
  input_audio?: { data?: string; format?: "wav" | "mp3" | "flac" | "ogg" };
}

function extractAnthropicContentBlocks(
  content: unknown,
  cacheCtrl: unknown,
  opts?: { thinkingReplay?: boolean },
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];

  if (typeof content === "string") {
    // ★ 审计 2026-12-24（P2-3）：带 tool_use 的 assistant 轮正文常为空串，
    // 旧实现仍 push `{type:"text",text:""}` → Anthropic 侧空 text 块（部分网关 400）。
    // 只在非空时产出 text 块。
    if (content) blocks.push({ type: "text", text: content });
  } else if (Array.isArray(content)) {
    for (const partRaw of content as Array<unknown>) {
      const part = partRaw as AnthropicContentPart | null | undefined;
      if (!part || typeof part !== "object") continue;
      if (part.type === "text" && typeof part.text === "string") {
        blocks.push({ type: "text", text: part.text });
      } else if (part.type === "thinking" && opts?.thinkingReplay) {
        // Hermes 策略：native 路由 + 保留模型 → 原样重放（带 signature）；
        // 其余路由一律剥离（中继无法校验签名）。内容来自本 kernel 产出的
        // assistant 轮，非伪造。
        if (typeof part.thinking === "string" && part.thinking) {
          const blk: Record<string, unknown> = { type: "thinking", thinking: part.thinking };
          if (typeof part.signature === "string") blk.signature = part.signature;
          blocks.push(blk);
        }
      } else if (part.type === "image_url") {
        const url = part.image_url?.url;
        if (typeof url === "string") {
          const m = /^data:([^;]+);base64,([\s\S]*)$/.exec(url);
          if (m) {
            blocks.push({ type: "image", source: { type: "base64", media_type: sniffAnthropicImageMediaType(m[2], m[1]), data: m[2] } });
          } else {
            blocks.push({ type: "image", source: { type: "url", url } });
          }
        }
      } else if (part.type === "file") {
        if (typeof part.file?.data === "string") {
          blocks.push({
            type: "document",
            source: { type: "base64", media_type: part.file.mimeType || "application/pdf", data: part.file.data },
          });
        }
      } else if (part.type === "input_audio") {
        if (typeof part.input_audio?.data === "string") {
          const audioMime =
            { wav: "audio/wav", mp3: "audio/mpeg", flac: "audio/flac", ogg: "audio/ogg" }[part.input_audio.format ?? "wav"];
          blocks.push({ type: "audio", source: { type: "base64", media_type: audioMime, data: part.input_audio.data } });
        }
      }
    }
  }

  // cache_control 只能挂在最后一个 block 上（Anthropic 断点语义）
  if (cacheCtrl && blocks.length > 0) {
    blocks[blocks.length - 1].cache_control = cacheCtrl;
  }
  return blocks;
}

/**
 * 通用消息数组 → Anthropic Messages API 格式。
 * - system 消息 → 顶层 system 字段（content blocks 数组，保留 cache_control）
 * - assistant tool_calls → content 中的 tool_use blocks
 * - role:"tool" 工具结果 → user 消息中的 tool_result blocks
 *   （连续 tool 消息合并进同一条 user 消息，符合 Anthropic 工具往返约定）
 */
export function convertMessagesToAnthropic(
  messages: Array<Record<string, unknown>>,
  opts?: { thinkingReplay?: boolean },
): { system?: unknown; messages: Array<Record<string, unknown>> } {
  const systemBlocks: Array<Record<string, unknown>> = [];
  const out: Array<Record<string, unknown>> = [];

  for (const m of messages) {
    const role = m.role;
    const cacheCtrl = m.cache_control;

    if (role === "system") {
      // system 段：字符串内容转 text block，透传 message 级 cache_control
      if (typeof m.content === "string") {
        const block: Record<string, unknown> = { type: "text", text: m.content };
        if (cacheCtrl) block.cache_control = cacheCtrl;
        systemBlocks.push(block);
      } else if (Array.isArray(m.content)) {
        const parts = extractAnthropicContentBlocks(m.content, undefined);
        if (cacheCtrl && parts.length > 0) {
          // cache_control 只挂在最后一个 block（Anthropic 断点语义）
          parts[parts.length - 1].cache_control = cacheCtrl;
        }
        systemBlocks.push(...parts);
      }
      continue;
    }

    // 工具结果消息 → user 消息中的 tool_result block
    if (role === "tool") {
      let content: unknown = m.content;
      if (Array.isArray(m.content)) {
        // 多模态 tool_result：保留 image 块，并把内联图片的 media_type 纠正为魔数字节真实类型
        // （hermes 5a68d8cd2fb：Anthropic 400 会让错误块留在历史里反复重放失败）。
        const blocks = extractAnthropicContentBlocks(m.content, undefined, opts);
        const hadInlineImage = m.content.some((p: unknown) =>
          typeof p === "object" && p !== null && "image_url" in p &&
          typeof (p as { image_url?: { url?: unknown } }).image_url?.url === "string" &&
          (p as { image_url: { url: string } }).image_url.url.startsWith("data:"),
        );
        content = hadInlineImage && blocks.some((b) => b.type === "image") ? blocks : JSON.stringify(m.content);
      }
      const block: Record<string, unknown> = {
        type: "tool_result",
        tool_use_id: String(m.tool_call_id ?? ""),
        content: typeof content === "string"
          ? content
          : (content ? JSON.stringify(content) : ""),
      };
      // 连续 tool 消息合并进同一个 user 消息（多个 tool_result blocks）
      const last = out[out.length - 1];
      if (
        last && last.role === "user" && Array.isArray(last.content) &&
        (last.content as Array<Record<string, unknown>>).length > 0 &&
        (last.content as Array<Record<string, unknown>>).every((b) => b?.type === "tool_result")
      ) {
        (last.content as Array<Record<string, unknown>>).push(block);
      } else {
        out.push({ role: "user", content: [block] });
      }
      continue;
    }

    // assistant 消息：tool_calls → tool_use blocks
    const toolCalls = Array.isArray(m.tool_calls)
      ? (m.tool_calls as Array<Record<string, unknown>>)
      : [];
    const contentBlocks = extractAnthropicContentBlocks(m.content, undefined, opts);
    for (const tc of toolCalls) {
      const fn = tc.function as Record<string, unknown> | undefined;
      let input: Record<string, unknown> = {};
      try {
        input = JSON.parse(String(fn?.arguments ?? "{}"));
      } catch {
        // 参数 JSON 不完整时保留空对象（Anthropic 要求 input 为对象）
      }
      contentBlocks.push({
        type: "tool_use",
        id: String(tc.id ?? ""),
        name: String(fn?.name ?? ""),
        input,
      });
    }
    // cache_control 统一挂在最后一个 block（tool_use 或 text）上
    if (cacheCtrl && contentBlocks.length > 0) {
      contentBlocks[contentBlocks.length - 1].cache_control = cacheCtrl;
    }
    // 空 assistant 轮（无 content 又无 tool_calls）在 Anthropic 侧不合法
    // （content:[] 触发 400，且破坏 role 交替）。这类消息无信息量，跳过。
    if (contentBlocks.length === 0 && toolCalls.length === 0) {
      continue;
    }
    out.push({
      role: role === "assistant" ? "assistant" : "user",
      content: contentBlocks,
    });
  }

  const result: { system?: unknown; messages: Array<Record<string, unknown>> } = { messages: out };
  if (systemBlocks.length > 0) result.system = systemBlocks;
  return result;
}

/**
 * ★ 审计 2026-12-24（P1-5）：非流式工具调用 id 归一（缺失/重复 → 唯一 id）。
 * 参数结构原样保留（只动 id）。
 */
function normalizeToolCallIds<T extends { id?: string }>(calls: T[] | undefined): T[] | undefined {
  if (!Array.isArray(calls) || calls.length === 0) return calls;
  const seen = new Set<string>();
  return calls.map((c) => {
    const id = typeof c.id === "string" ? c.id : "";
    if (id && !seen.has(id)) {
      seen.add(id);
      return c;
    }
    const fresh = `tc_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    seen.add(fresh);
    return { ...c, id: fresh };
  });
}

/**
 * Anthropic 非流式响应 → OpenAI Chat Completions 形状。
 * content blocks 中的 text 拼接为 content；tool_use blocks 转 tool_calls；
 * usage 的 input/output tokens 映射为 total/prompt/completion，并透传
 * cache_read_input_tokens / cache_creation_input_tokens（normalizeUsage 识别）。
 */
function convertAnthropicResponseToOpenAI(data: unknown): Record<string, unknown> {
  const d = (data ?? {}) as {
    content?: Array<Record<string, unknown>>;
    stop_reason?: string | null;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
  };
  const blocks = Array.isArray(d.content) ? d.content : [];
  let text = "";
  let reasoningText = "";
  const toolCalls: Array<Record<string, unknown>> = [];
  for (const block of blocks) {
    if (block?.type === "text" && typeof block.text === "string") {
      text += block.text;
    } else if (block?.type === "thinking" && typeof block.thinking === "string") {
      reasoningText += block.thinking;
    } else if (block?.type === "tool_use") {
      toolCalls.push({
        id: String(block.id ?? ""),
        type: "function",
        function: {
          name: String(block.name ?? ""),
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
  }
  // 先手回合 thinking 块文本回填 reasoning_content（供 4a 晋升路径，对齐
  // Hermes：content 空而 reasoning 含答案时晋升）。signature 不进入 OpenAI
  // 形状（签名仅 Anthropic 原生重放需要，见 anthropic-thinking-policy）。
  const messageObj: Record<string, unknown> = { role: "assistant", content: text || null };
  if (reasoningText && !text) messageObj.reasoning_content = reasoningText;
  if (toolCalls.length > 0) messageObj.tool_calls = toolCalls;
  const usage = d.usage ?? {};
  const inputTokens = usage.input_tokens ?? 0;
  const outputTokens = usage.output_tokens ?? 0;
  // ★ 审计 2026-12-24（P2-3）：旧转换不映射 stop_reason → 非流式 Anthropic 的
  // `max_tokens` 截断永远读不到（truncatedByLength 恒 false）。流式路径
  // （:4328）已归一，此处对齐：max_tokens→length，tool_use→tool_calls，
  // end_turn/stop_sequence→stop。
  const finishReason =
    d.stop_reason === "max_tokens" ? "length"
      : d.stop_reason === "tool_use" ? "tool_calls"
        : d.stop_reason === "end_turn" || d.stop_reason === "stop_sequence" ? "stop"
          : d.stop_reason ?? undefined;
  return {
    choices: [{
      message: messageObj,
      ...(finishReason ? { finish_reason: finishReason } : {}),
    }],
    usage: {
      total_tokens: inputTokens + outputTokens,
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      ...(usage.cache_read_input_tokens !== undefined
        ? { cache_read_input_tokens: usage.cache_read_input_tokens }
        : {}),
      ...(usage.cache_creation_input_tokens !== undefined
        ? { cache_creation_input_tokens: usage.cache_creation_input_tokens }
        : {}),
    },
  };
}

// ── GAP-20：错误体有界读（对标 hermes bounded_response 截断语义）──

/**
 * 读取响应体并在 maxBytes 处截断（流式增量，不全量缓冲）。
 * 用于 !response.ok 的错误体：provider 可能返回任意大小的 body，
 * 无界 text() 是内存 DoS 面。截断后追加省略标记，分类/记账照常。
 */
async function readBoundedBodyText(response: NativeFetchResponse, maxBytes: number): Promise<string> {
  if (!response.body) {
    return await response.text();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (received < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      received += value.byteLength;
    }
    // 超限后取消，避免连接继续把 body 泵进来
    if (received >= maxBytes) {
      void reader.cancel().catch(() => {});
    }
  } finally {
    void reader.releaseLock?.();
  }
  const text = Buffer.concat(chunks).toString("utf-8");
  return received >= maxBytes ? text + "\n…[truncated]" : text;
}

// ── parseStreamingResponse ──

/** 流式聚合槽位分配：在已有键之后取下一个整数键（不覆盖已开始的调用）。 */
function nextToolCallSlot(map: Map<number, { id: string }>): number {
  let max = -1;
  for (const k of map.keys()) if (typeof k === "number" && k > max) max = k;
  return max + 1;
}

/** 按调用 id 找已分配的槽位（缺 index 的后续 delta 归并到同一调用）。 */
function findToolCallSlotById(map: Map<number, { id: string }>, id: string): number | undefined {
  for (const [k, v] of map) if (v.id && v.id === id) return k;
  return undefined;
}

/** 最近一次开始（最大键）的工具块槽位（Anthropic 缺 index 的增量回退）。 */
function latestToolCallSlot(map: Map<number, { id: string }>): number | undefined {
  let max: number | undefined;
  for (const k of map.keys()) if (typeof k === "number" && (max === undefined || k > max)) max = k;
  return max;
}

/**
 * ★ 审计 2026-12-24（P1-5）：给聚合出的工具调用补齐缺失/重复的 id。
 * 旧回退 `tc.id || \`tc_${Date.now()}\`` 在同一个 .map 内恒相同 → 下一轮请求
 * 的 sanitizeApiMessages 按 id 折叠重复 tool_call_id，丢掉一个工具结果
 * （模型看到“结果不存在”，重发副作用工具）。这里保证：非空、跨调用唯一。
 */
function finalizeToolCalls(
  entries: Iterable<{ id: string; name: string; arguments: string }>,
): Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> | undefined {
  const seen = new Set<string>();
  const out: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> = [];
  for (const tc of entries) {
    let id = tc.id;
    if (!id || seen.has(id)) {
      id = `tc_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    }
    seen.add(id);
    out.push({ id, type: "function", function: { name: tc.name, arguments: tc.arguments } });
  }
  return out.length > 0 ? out : undefined;
}

export async function parseStreamingResponse(
  response: NativeFetchResponse,
  provider: ProviderConfig,
  startTime: number,
  onProgress: AgentProgressCallback,
  deps: LLMCallerDeps,
  /** 思考轨迹采集器（可选） */
  trace?: ThinkingTrace,
  /** 是否让 token/status-generating 事件携带全量累积 reply（默认 false，只带 delta 增量） */
  includeAccumulatedReplyInTokenEvents = false,
  /**
   * ★ R43：无进展看门狗窗口（hermes `ChatStreamWatchdog` 同族）。缺省 = 不启用
   * （旧行为：只受整请求超时约束）。由 `callLLMOnce` 按 provider/超时推导后传入。
   */
  stall?: StreamStallConfig,
  /** 本次请求的 controller：看门狗超时经它 abort（reason 为超时语义） */
  abortController?: AbortController
): Promise<ParseStreamingResponseResult | null> {
  const observability = deps.registry?.resolveService?.("observability") as any;
  const tracing = observability?.getTracingService?.();

  const doParse = async (): Promise<ParseStreamingResponseResult | null> => {
  if (!response.body) {
    process.stderr.write(`[LLMCaller] Stream response has no body\n`);
    return null;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  let content = "";
  // 流式重复看门狗（hermes RunawayStreamWatch）：模型陷入退化重复循环时
  // 在流式输出中途中断，避免耗尽整个 turn 并把垃圾送进最终回复。
  const runawayWatch = new RunawayStreamWatch();
  // 流式标签清洗器：清洗 <think>/<reasoning> 等推理标签，防止泄漏到用户输出。
  // 灵感来自 hermes-agent StreamingThinkScrubber（有状态跨 chunk 处理）。
  const tagScrubber = new StreamingTagScrubber();
  const toolCallsMap = new Map<number, { id: string; name: string; arguments: string }>();
  // Zero-chunk guard 的完成原因标记（hermes EmptyStreamError / 5cbbade24c8
  // Anthropic parity）：合法空回复也会携带 finish_reason，与「零可用载荷的
  // 上游故障」区分开；判定点在本函数末尾、provider 成功记账之前。
  let hasFinishReason = false;
  // R43：看到 `data: [DONE]` 终止符（不代表合法完成——零载荷的 [DONE] 流仍按
  // EmptyStreamError 处理；仅用于「终态后静默属收尾」的看门狗判定）。
  let sawDoneSentinel = false;
  let totalTokens = 0;
  let promptTokens = 0;
  // 原始 usage 对象（provider 最后/带 usage 的 chunk）——透传给 record()
  // 供 normalizeUsage 提取 cache_read_input_tokens / cached_tokens（缓存命中真值）。
  let streamUsageDetails: unknown = undefined;
  let lastChunkTime = Date.now();
  // fix-4: 跟踪 finish_reason 以检测 length 截断等场景
  let finishReason: string | undefined;

  // ── Anthropic 原生 Messages API 流式事件状态 ──
  // message_start 携带 input_tokens + cache 字段；message_delta 携带
  // 累计 output_tokens；事件格式见 Anthropic Messages API streaming 文档。
  let anthropicUsageSeen = false;
  let anthropicInputTokens = 0;
  let anthropicOutputTokens = 0;
  let anthropicCacheRead: number | undefined;
  let anthropicCacheCreation: number | undefined;
  // Anthropic 文本增量触发重复看门狗中断时置位（跳出当前行循环，
  // 与 OpenAI 路径 `break` 行为一致）
  let runawayInterrupted = false;

  // ── 分轮气泡标记（2026-10-08）──
  // 用户反馈「下一条内容冲掉上一条」。根因是前端靠长度猜测换轮。
  // 轮次序号由主循环经 trace.nextRound() 自增，这里只读取；
  // roundStarted 保证 roundIndex 只在该轮**首个**正文 token 上出现一次。
  // 注意：没传 trace 时（老调用方）roundIndex 恒为 1 —— 单次调用只有一轮，
  // 语义正确（原 `fallbackRound` 变量从不自增，等价于常量 1，已删除）。
  let roundStarted = false;

  // ── 推理原文实时下发（2026-10-08）──
  // 事故：用户用小米模型时，展开"执行过程"只看到铺天盖地的
  // 「正在生成回复...」，而模型的思考/分析原文一个字都没有。
  // 根因：推理内容（reasoning_content / <think>）此前只 `trace.add*()`
  // 写进内存轨迹，**从不下发 progress 事件** —— 落盘了 ≠ 用户看得到。
  // 实测 mimo-v2.6-flash 是 2–6 字一个 chunk 流式下发推理的，
  // 所以这里逐 chunk 下发 delta，同时按节流附带完整轨迹快照
  // （快照体积大，不能每个 chunk 都带）。
  let reasoningAccum = "";
  let lastReasoningPushAt = 0;
  const REASONING_SNAPSHOT_MS = 400;
  // 流式密钥脱敏：token 事件在最终回复脱敏之前就已推送到前端（SSE 不可撤回）。
  const streamRedactor = new StreamRedactor();
  const flushStreamRedactor = (): void => {
    const tail = streamRedactor.flush();
    if (!tail) return;
    onProgress({
      type: "token", phase: "generating", detail: "正在生成回复...", progress: 80, delta: tail,
      roundIndex: trace ? trace.round : 1,
    });
  };

  // ── 文本增量统一处理（OpenAI delta.content / Anthropic text_delta 共用）──
  // 清洗推理标签 → 看门狗 → token/status 事件下发。返回 true 表示触发
  // 重复看门狗中断（调用方须跳出当前行的 for 循环，与 OpenAI 路径行为一致）。
  const handleTextDelta = (rawText: string): boolean => {
    const currentRound = trace ? trace.round : 1;
    // 通过清洗器处理 delta，清洗 <think>/<reasoning> 等推理标签
    const cleaned = tagScrubber.feed(rawText);
    // 清洗器丢弃的推理内容转存进思考轨迹（不进正文，但完整保留）
    if (tagScrubber.reasoningLength > 0) {
      const reasoning = tagScrubber.takeReasoning();
      if (reasoning.trim()) {
        trace?.appendReasoning(reasoning, currentRound);
        reasoningAccum += reasoning;
        const nowMs = Date.now();
        const withSnapshot = nowMs - lastReasoningPushAt >= REASONING_SNAPSHOT_MS;
        if (withSnapshot) lastReasoningPushAt = nowMs;
        onProgress({
          type: "reasoning",
          phase: "thinking",
          detail: "模型思考中…",
          progress: 55,
          reasoningDelta: reasoning,
          reasoningText: reasoningAccum,
          roundIndex: currentRound,
          ...(withSnapshot && trace ? { thinkingSteps: trace.toJSON() } : {}),
        });
      }
    }
    content += cleaned;

    // ── 流式重复看门狗（hermes RunawayStreamWatch）──
    // 模型陷入退化重复循环时，在流式输出中途中断，
    // 避免耗尽整个 turn 并把垃圾送进最终回复。
    // 中断检查点丢弃被循环污染的部分（对齐 hermes
    // REPETITION_LOOP_INTERRUPTED 语义）。
    if (runawayWatch.feed(cleaned)) {
      content += REPETITION_LOOP_INTERRUPTED;
      process.stderr.write(
        `[LLMCaller] Runaway repetition detected after ${runawayWatch.getChars()} chars; interrupting stream for session\n`,
      );
      onProgress({
        type: "status",
        phase: "generating",
        detail: "检测到回复陷入重复循环，已中断输出。",
        progress: 80,
      });
      return true;
    }

    // ── Token-level streaming ──
    // Fire a `token` event for every cleaned delta so the client can
    // render incrementally without diffing the accumulated `reply`.
    // Backward-compat: still emit the throttled `status` event with
    // the full accumulated `reply` for older clients that expect it.
    const safeDelta = streamRedactor.push(cleaned);
    if (safeDelta) {
      // ★ roundIndex：只在本轮**首个**正文 token 上携带一次。
      // 前端据此新建气泡，从而「每轮回复各占一个气泡、互不覆盖」
      // （用户反馈 2026-10-08：输出框互相冲掉）。
      // 用局部变量标记，避免每个 token 都重复声明同一轮。
      const isFirstTokenOfRound = !roundStarted;
      if (isFirstTokenOfRound) roundStarted = true;
      const currentRoundForToken = trace ? trace.round : 1;
      // P0 欠账修复（2026-10-12）：默认 token 事件只携带 delta 增量，
      // 不再塞整条累积 reply（旧实现一次 3MB 任务的流里 token 事件
      // 占 95% 体积、平方增长）。includeAccumulatedReplyInTokenEvents
      // 供旧客户端按需开启全量替换渲染；前端按 reply 存在与否自动
      // 决定走增量还是全量路径，无需额外兼容判断。
      onProgress({
        type: "token",
        phase: "generating",
        detail: "正在生成回复...",
        progress: 80,
        delta: safeDelta,
        // 旧客户端的全量 reply 旁路也必须脱敏，否则密钥会经 SSE 明文下发。
        ...(includeAccumulatedReplyInTokenEvents ? { reply: redactSensitiveText(content).redacted } : {}),
        ...(isFirstTokenOfRound ? { roundIndex: currentRoundForToken } : {}),
      });
    }

    const now = Date.now();
    if (now - lastChunkTime > 50) {
      // P0 欠账修复（2026-10-12）：status+generating 是前端噪声过滤的对象
      // （WebChatPage.tsx isNoiseProgressStep），但事件体仍每 50ms 携带
      // 全量累积 reply —— 与 token 事件同源的体积浪费。token 事件已默认
      // 只发 delta，status 事件不再携带 reply（保留 phase/detail/progress
      // 供状态栏使用；旧客户端若依赖 status.reply 做全量替换，会被
      // token 增量路径覆盖——前端按 reply 存在与否自动分流，无需改动）。
      onProgress({
        type: "status",
        phase: "generating",
        detail: "正在生成回复...",
        progress: 80,
        // 旧客户端的全量 reply 旁路也必须脱敏，否则密钥会经 SSE 明文下发。
        ...(includeAccumulatedReplyInTokenEvents ? { reply: redactSensitiveText(content).redacted } : {}),
      });
      lastChunkTime = now;
    }
    return false;
  };

  let streamReadError: unknown = null;
  // ── R43：无进展看门狗（hermes ChatStreamWatchdog）──
  // 缺陷：provider 回 200 头后中途静默（网关回显 header 即挂住 / SSE 断了但
  // TCP 未关）时，`reader.read()` 会一直 pending 到整请求超时（默认 30 分钟）。
  // 看门狗按「相邻 chunk 间隔」判故障，超时用**超时语义**的 reason abort 本次
  // controller（不落入外部取消分支），由下方 streamReadError 路径照常记账 +
  // 部分内容恢复。终态（finish_reason / [DONE]）之后挂住属收尾：看门狗中止
  // 读取但按正常完成返回，保留正文与 usage（hermes `consume_chat_stream` 同款）。
  const stallWatchdog = stall
    ? new StreamStallWatchdog({
        windowMs: stall.windowMs,
        firstChunkWindowMs: stall.firstChunkWindowMs,
        onStall: (elapsedMs) => {
          const why = stallWatchdog?.progressed
            ? `no new output for ${Math.round(stall.windowMs / 1000)}s (${Math.round(elapsedMs / 1000)}s elapsed)`
            : `no output within ${Math.round(stall.firstChunkWindowMs / 1000)}s (${Math.round(elapsedMs / 1000)}s elapsed)`;
          process.stderr.write(`[LLMCaller] Stream stalled for "${provider.name}" (${provider.model}): ${why} — aborting for failover\n`);
          // ★ 记账统一交给下方 streamReadError 分支（单次失败只记一次，避免把
          //   熔断阈值翻倍消耗）；终态后挂住由该分支按「正常收尾」豁免记账。
          // ★ 超时语义的 reason：走 error-classifier 的超时分支而非「外部取消」，
          //   避免 provider 静默被当成用户 Stop（v30 T1 同族坑）。
          abortController?.abort(new Error(`Stream stalled: ${why}`));
        },
      })
    : null;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("data: ")) continue;

        const dataStr = trimmed.slice(6);
        // R43：终止符是流的终态（后续挂住属收尾，看门狗不再判故障）。
        if (dataStr === "[DONE]") {
          sawDoneSentinel = true;
          continue;
        }

        try {
          const chunk = JSON.parse(dataStr) as {
            type?: string;
            index?: number;
            choices?: Array<{
              delta?: {
                content?: string | null;
                tool_calls?: Array<{
                  index: number;
                  id?: string;
                  type?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
              finish_reason?: string;
            }>;
            usage?: {
              total_tokens?: number;
              prompt_tokens?: number;
              completion_tokens?: number;
              prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } | null;
              cache_read_input_tokens?: number;
              cache_creation_input_tokens?: number;
              input_tokens_details?: { cached_tokens?: number; cache_creation_tokens?: number } | null;
              // Anthropic message_delta 事件携带的累计 output_tokens
              input_tokens?: number;
              output_tokens?: number;
            };
            // ── Anthropic 原生 Messages API 流式事件字段 ──
            message?: { usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
            content_block?: { type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> };
            delta?: { type?: string; text?: string; partial_json?: string; thinking?: string; stop_reason?: string };
            error?: { type?: string; message?: string };
          };

          // ── Anthropic 原生 Messages API 流式事件分支 ──
          // 事件类型：message_start / content_block_start / content_block_delta /
          // content_block_stop / message_delta / message_stop（见 Anthropic
          // Messages API streaming 文档）。与 OpenAI chunk（choices 数组）互斥，
          // 命中后 continue，不进入下方 OpenAI 解析路径。
          if (
            typeof chunk.type === "string" &&
            (chunk.type === "message_start" || chunk.type === "message_delta" ||
              chunk.type === "message_stop" || chunk.type === "error" ||
              chunk.type.startsWith("content_block_"))
          ) {
            switch (chunk.type) {
              case "message_start": {
                const u = chunk.message?.usage;
                if (u) {
                  anthropicUsageSeen = true;
                  anthropicInputTokens = u.input_tokens ?? 0;
                  anthropicOutputTokens = u.output_tokens ?? 0;
                  anthropicCacheRead = u.cache_read_input_tokens;
                  anthropicCacheCreation = u.cache_creation_input_tokens;
                }
                break;
              }
              case "content_block_start": {
                const cb = chunk.content_block;
                if (cb?.type === "tool_use") {
                  // 工具调用开始：记录 id/name，参数由后续 input_json_delta 累积
                  const idx = chunk.index ?? toolCallsMap.size;
                  toolCallsMap.set(idx, { id: cb.id || "", name: cb.name || "", arguments: "" });
                  // ── 进度反馈：流式工具调用首次出现时上报 ──
                  if (cb.name && onProgress) {
                    onProgress({
                      type: "status",
                      phase: "thinking",
                      detail: `📋 LLM 决定调用:${cb.name}`,
                      progress: 45,
                    });
                  }
                }
                break;
              }
              case "content_block_delta": {
                const d = chunk.delta;
                if (d?.type === "text_delta" && d.text) {
                  // 文本增量：与 OpenAI delta.content 共用清洗/看门狗/事件下发
                  // 返回 true 表示触发重复看门狗中断（与 OpenAI 路径一致，
                  // 跳出当前行循环，丢弃本批剩余行）。
                  if (handleTextDelta(d.text)) {
                    runawayInterrupted = true;
                    break;
                  }
                } else if (d?.type === "input_json_delta" && d.partial_json) {
                  // 工具参数 JSON 分片累积
                  // ★ 审计 2026-12-24（P1-5）：缺 index 时旧实现回退 0，会把
                  // 第二个（及以后）工具块的参数拼到第一个块上。回退到“最近
                  // 开始的工具块”（input_json_delta 在协议上总跟随其
                  // content_block_start）。
                  const idx = typeof chunk.index === "number" ? chunk.index : latestToolCallSlot(toolCallsMap);
                  const existing = idx === undefined ? undefined : toolCallsMap.get(idx);
                  if (existing) existing.arguments += d.partial_json;
                } else if (d?.type === "thinking_delta" && d.thinking) {
                  // 推理增量（Anthropic extended thinking）：与 reasoning_content 同路径
                  const currentRound = trace ? trace.round : 1;
                  trace?.appendReasoning(d.thinking, currentRound);
                  reasoningAccum += d.thinking;
                  const nowMs = Date.now();
                  const withSnapshot = nowMs - lastReasoningPushAt >= REASONING_SNAPSHOT_MS;
                  if (withSnapshot) lastReasoningPushAt = nowMs;
                  onProgress({
                    type: "reasoning",
                    phase: "thinking",
                    detail: "模型思考中…",
                    progress: 55,
                    reasoningDelta: d.thinking,
                    reasoningText: reasoningAccum,
                    roundIndex: currentRound,
                    ...(withSnapshot && trace ? { thinkingSteps: trace.toJSON() } : {}),
                  });
                }
                break;
              }
              case "message_delta": {
                // 末段 usage（累计 output_tokens）+ stop_reason
                const u = chunk.usage;
                if (u) {
                  anthropicUsageSeen = true;
                  if (u.output_tokens !== undefined) anthropicOutputTokens = u.output_tokens;
                  if (u.cache_read_input_tokens !== undefined) anthropicCacheRead = u.cache_read_input_tokens;
                  if (u.cache_creation_input_tokens !== undefined) anthropicCacheCreation = u.cache_creation_input_tokens;
                }
                const stopReason = chunk.delta?.stop_reason;
                if (stopReason) {
                  // R19A：与 OpenAI 兼容路径同一归一器（单一所有者
                  // finish-reason.ts）——Anthropic 的 max_tokens → "length"
                  // 语义由别名表覆盖，其余 stop_reason 原样透传（行为不变）。
                  finishReason = String(normalizeFinishReason(stopReason));
                  hasFinishReason = true;
                }
                break;
              }
              case "message_stop":
                break;
              case "error": {
                // Anthropic 流内错误事件：记录日志，不中断已交付内容
                process.stderr.write(
                  `[LLMCaller] Anthropic stream error: ${chunk.error?.type ?? "error"}: ${chunk.error?.message ?? ""}\n`,
                );
                break;
              }
            }
            // 重复看门狗中断：跳出当前行循环（与 OpenAI 路径一致）
            if (runawayInterrupted) break;
            continue;
          }

          // ★ OpenAI 原生流式末块携带 usage（stream_options.include_usage=true 时）：
          // `{"choices":[], "usage":{...}}` —— choices 为空、无 delta。
          // 旧 guard `if (!choice?.delta) continue` 会在此块上直接跳过，导致
          // usage/finish_reason 永远读不到（3d3588b 新增的 provider 侧缓存命中
          // 真值链路在原生 OpenAI 流式路径上失效）。改为：usage/finish 在 guard
          // 之前读取，guard 只拦「delta 内容解析」段。
          const choice = chunk.choices?.[0];
          // ★ R49（hermes 286ec69838d）：部分 OpenAI 兼容网关把 usage 放在
          //   choices[0].usage 里；顶层为空时提升，真值不被空 usage 覆盖。
          const chunkUsage = hoistChoiceUsage(chunk.usage, chunk.choices);
          if ((chunkUsage as Record<string, unknown>)?.total_tokens) {
            totalTokens = (chunkUsage as Record<string, unknown>).total_tokens as number;
          }
          if ((chunkUsage as Record<string, unknown>)?.prompt_tokens) {
            promptTokens = (chunkUsage as Record<string, unknown>).prompt_tokens as number;
          }
          // 保留带 cache 明细的最后一个 usage 对象（OpenAI 流式约定：
          // 开启 stream_options.include_usage 后末块携带完整 usage）。
          if (hasChatUsageCounts(chunkUsage)) {
            streamUsageDetails = chunkUsage;
          }
          // fix-4: 捕获 finish_reason（用于流式恢复判断 length 截断）
          // R19A：wire 值就地归一（Gemini 前缀兼容网关的大写 MAX_TOKENS/STOP、
          // 旧拼写 function_call、Poolside 整数 reason）——不归一则下方
          // `=== "length"` 对这些网关恒 false，截断恢复链静默失效（hermes
          // normalize_finish_reason 同款契约，单一所有者在本收口点）。
          if (choice?.finish_reason) {
            finishReason = String(normalizeFinishReason(choice.finish_reason));
            hasFinishReason = true;
          }

          if (!choice?.delta) continue;

          // OpenAI 风格的独立推理字段（部分 provider 会单独返回）
          const reasoningDelta =
            (choice.delta as { reasoning_content?: string | null }).reasoning_content ??
            (choice.delta as { reasoning?: string | null }).reasoning ??
            null;
          const currentRoundForReasoning = trace ? trace.round : 1;

          if (reasoningDelta) {
            // 同一轮内合并成**一整段**（否则几十条碎片，展开后没法读）
            trace?.appendReasoning(reasoningDelta, currentRoundForReasoning);
            reasoningAccum += reasoningDelta;
            const nowMs = Date.now();
            const withSnapshot = nowMs - lastReasoningPushAt >= REASONING_SNAPSHOT_MS;
            if (withSnapshot) lastReasoningPushAt = nowMs;
            onProgress({
              type: "reasoning",
              phase: "thinking",
              detail: "模型思考中…",
              progress: 55,
              reasoningDelta,
              reasoningText: reasoningAccum,
              roundIndex: currentRoundForReasoning,
              ...(withSnapshot && trace ? { thinkingSteps: trace.toJSON() } : {}),
            });
          }

          if (choice.delta.content) {
            // 文本增量统一走 handleTextDelta（清洗推理标签 → 看门狗 →
            // token/status 事件下发），与 Anthropic text_delta 共用同一逻辑。
            // 返回 true 表示触发重复看门狗中断，跳出当前行循环。
            if (handleTextDelta(choice.delta.content)) { runawayInterrupted = true; break; }
          }

          if (choice.delta.tool_calls) {
            for (const tc of choice.delta.tool_calls) {
              // ★ 审计 2026-12-24（P1-5）：缺 index 的 delta 旧实现全落到
              // `Map.get(undefined)` 同一键 → 两个独立调用的 name/arguments
              // 被拼成一个（参数 JSON 直接损坏）。有 id 时按 id 归并；既无
              // index 也无 id 时分配新的单调槽位（视为新调用）。
              const byId = typeof tc.id === "string" && tc.id
                ? findToolCallSlotById(toolCallsMap, tc.id)
                : undefined;
              const slot = typeof tc.index === "number"
                ? tc.index
                : byId ?? nextToolCallSlot(toolCallsMap);
              const existing = toolCallsMap.get(slot);
              if (!existing) {
                toolCallsMap.set(slot, {
                  id: tc.id || "",
                  name: tc.function?.name || "",
                  arguments: tc.function?.arguments || "",
                });
                // ── 进度反馈：流式工具调用首次出现时上报 ──
                if (tc.function?.name) {
                  // ★ 不在此处记 `addDecision`（2026-10-11）：此时参数还在分片
                  //   传输中，只能写占位 `{_partial:true}`，展开轨迹会看到
                  //   `{"_partial": true}` 这种垃圾。决策统一在工具执行前
                  //   （executeSingleToolCall 拿到完整 args 后）记录一次。
                  if (onProgress) {
                    onProgress({
                      type: "status",
                      phase: "thinking",
                      detail: `📋 LLM 决定调用:${tc.function.name}`,
                      progress: 45,
                    });
                  }
                }
              } else {
                if (tc.id) existing.id = tc.id;
                if (tc.function?.name) existing.name = tc.function.name;
                if (tc.function?.arguments) existing.arguments += tc.function.arguments;
              }
            }
          }

        } catch { /* ignore parse errors in individual chunks */ }
        // R43：任一成功解析的 chunk（正文/推理/工具参数/usage/finish_reason）
        // 都是「进展」，重置看门狗截止期。
        stallWatchdog?.onProgress();
      }
    }
  } catch (readErr) {
    streamReadError = readErr;
    process.stderr.write(`[AgentModelExecutor] Stream read error for ${provider.name}:` + " " + readErr + "\n");
  } finally {
    stallWatchdog?.finish();
  }

  // ── Anthropic 流式 usage 汇总 ──
  // message_start 携带 input_tokens + cache 字段；message_delta 携带累计
  // output_tokens。合并为 normalizeUsage 可识别的 Anthropic 形状（provider
  // 侧缓存命中真值链路）。放在 streamReadError 之前，流恢复路径同样受益。
  if (anthropicUsageSeen) {
    totalTokens = anthropicInputTokens + anthropicOutputTokens;
    promptTokens = anthropicInputTokens;
    streamUsageDetails = {
      input_tokens: anthropicInputTokens,
      output_tokens: anthropicOutputTokens,
      ...(anthropicCacheRead !== undefined ? { cache_read_input_tokens: anthropicCacheRead } : {}),
      ...(anthropicCacheCreation !== undefined ? { cache_creation_input_tokens: anthropicCacheCreation } : {}),
    };
  }

  // R43（hermes consume_chat_stream）：终态（finish_reason / [DONE]）已到手后的
  // 静默挂住属收尾——保留完整正文与已计费 usage，不记 provider 失败、不走部分恢复。
  // （只在看门狗触发了 abort 时才走此分支；自然断流不受影响。）
  // 裸 `[DONE]`（零载荷）不是合法完成——仍走 streamReadError / EmptyStreamError，
  // 只有「已交付内容/工具调用/推理」时才按收尾豁免。
  const stalledAfterFinish =
    stallWatchdog?.tripped === true &&
    (hasFinishReason ||
      (sawDoneSentinel && (content.trim().length > 0 || reasoningAccum.trim().length > 0 || toolCallsMap.size > 0)));
  if (!stalledAfterFinish && streamReadError) {
    // ★ 审计 2026-12-24（P1-2）：用户/外部取消（abortSignal 已触发）不是 provider
    // 故障。旧实现把它当 stream_read_error 记账（连续两次取消即熔断），并在
    // 「部分流恢复」里把半截 tool_calls 修好返回 → 取消后仍派发副作用工具。
    // 取消一律不记失败、不做部分恢复；返回 null，由 tryCallLLM 的轮首 abort
    // 检查收尾（round-top 与 6902 的 null 分支都已按 abort 豁免）。
    if (deps.abortSignal?.aborted) {
      asyncLog(`[AgentModelExecutor] Stream read aborted (user/external cancel) for ${provider.name} — not recording as provider failure\n`);
      return null;
    }
    const obs = deps.registry?.resolveService<any>("observability");
    if (obs) {
      const latency = Date.now() - startTime;
      try {
        obs.counterIncrement("evoclaw_llm_calls_total", [{ key: "provider", value: provider.provider || "unknown" }, { key: "model", value: provider.model || "unknown" }, { key: "status", value: "error" }], 1);
        obs.histogramObserve("evoclaw_llm_latency_ms", latency, [{ key: "provider", value: provider.provider || "unknown" }, { key: "model", value: provider.model || "unknown" }, { key: "status", value: "error" }]);
      } catch { /* observability is best-effort */ }
    }
    deps.recordProviderFailure?.(
      provider.id,
      `Stream read error: ${streamReadError instanceof Error ? streamReadError.message : String(streamReadError)}`,
      stallWatchdog?.tripped ? "stream_stall" : "stream_read_error",
    );

    // ── fix-4: 流式恢复 — 尝试使用已交付的部分内容 ──
    // 借鉴 hermes-agent conversation_loop.py 的多策略流式恢复：
    // 当流式中断时，如果已有部分内容交付，优先使用而非丢弃。
    // 避免浪费已完成的 LLM 调用，提升用户体验。
    if (content.trim() || toolCallsMap.size > 0) {
      // 先 flush 清洗器，获取残留的缓冲内容
      const flushedTail = tagScrubber.flush();
      if (flushedTail) content += flushedTail;
      flushStreamRedactor();

      const recovery = getStreamingRecoveryManager();
      const toolNames = Array.from(toolCallsMap.values()).map((tc) => tc.name).filter(Boolean);
      // 检测是否在 thinking 块中中断（有开标签但无闭标签）
      const hasOpenThink = /<think(?:ing)?\s*>/i.test(content);
      const hasCloseThink = /<\/think(?:ing)?>/i.test(content);
      // 检测是否在 tool-call 中断（参数 JSON 未闭合）
      const interruptedInToolCall = toolCallsMap.size > 0
        && Array.from(toolCallsMap.values()).some((tc) => !tc.arguments.endsWith("}"));

      const result = recovery.recover({
        partialText: content,
        interruptedInThinking: hasOpenThink && !hasCloseThink,
        interruptedInToolCall,
        truncatedByLength: finishReason === "length",
        toolCallsThisTurn: toolNames,
        hasPriorTurnContent: false, // parseStreamingResponse 不感知 prior turns
        retryCount: 0,
      });

      if (result.usedPartialContent && result.response) {
        asyncLog(
          `[LLMCaller] Stream recovered via "${result.strategy}" strategy: ${result.response.length} chars ` +
          `(partial was ${content.length} chars)\n`,
        );
        // 构造 tool_calls（与正常路径一致）
        const recoveredToolCalls = finalizeToolCalls(toolCallsMap.values());
        // ── 4a reasoning promotion（对齐 Hermes extract_content_or_reasoning）──
        // 流中断恢复后正文为空但推理含完整答案 → 晋升推理为 content；
        // 工具轮（有 tool_calls）不晋升（空正文在工具轮是合法形态）。
        const recoveredContent =
          !recoveredToolCalls && !result.response.trim() && reasoningAccum.trim()
            ? reasoningAccum
            : result.response;
        return {
          message: {
            role: "assistant",
            content: recoveredContent,
            tool_calls: recoveredToolCalls,
          },
          tokensUsed: totalTokens || Math.ceil(result.response.length / 4),
          promptTokens,
          responseMs: Date.now() - startTime,
          usageDetails: streamUsageDetails,
        };
      }

      process.stderr.write(
        `[LLMCaller] Stream recovery unsuccessful (strategy: "${result.strategy}"). Discarding ${content.length} chars of partial content.\n`,
      );
    }

    return null;
  }

  const latency = Date.now() - startTime;

  const toolCalls = finalizeToolCalls(toolCallsMap.values());

  // 流结束时 flush 清洗器，处理持留的缓冲区
  const flushedTail = tagScrubber.flush();
  if (flushedTail) {
    content += flushedTail;
  }
  flushStreamRedactor();

  // ── 4a reasoning promotion（对齐 Hermes extract_content_or_reasoning）──
  // 最终回复为空但推理内容含完整答案（模型把答案放进了 reasoning_content /
  // <think> 而被清洗器剥离）→ 晋升推理为正文。工具轮（有 tool_calls）不晋升。
  if (!toolCalls && !content.trim() && reasoningAccum.trim()) {
    content = reasoningAccum;
  }

  // ── Zero-chunk guard（hermes EmptyStreamError + Anthropic parity）──
  // 流被提供方打开却没给出任何可用载荷（无正文/推理/工具调用/完成原因），
  // 属于上游故障或畸形 SSE，不是合法空回复。计失败让 tryCallLLM 走
  // transient failover；合法空完成（携带 finish_reason 或任何内容）不受影响。
  // 必须**先于** recordProviderSuccess 判定：否则空流会先把 provider 记成
  // 健康（成功）再记失败，熔断计数被成功记录冲抵。
  if (!hasFinishReason && !content.trim() && !reasoningAccum.trim() && toolCallsMap.size === 0) {
    const msg = "Provider returned an empty stream with no usable events (possible upstream error or malformed SSE response)";
    process.stderr.write(`[LLMCaller] ${msg} for "${provider.name}"\n`);
    deps.recordProviderFailure?.(provider.id, msg, "empty_response");
    return null;
  }

  const obs = deps.registry?.resolveService<any>("observability");
  if (obs) {
    try {
      obs.counterIncrement("evoclaw_llm_calls_total", [{ key: "provider", value: provider.provider || "unknown" }, { key: "model", value: provider.model || "unknown" }, { key: "status", value: "success" }], 1);
      obs.histogramObserve("evoclaw_llm_latency_ms", latency, [{ key: "provider", value: provider.provider || "unknown" }, { key: "model", value: provider.model || "unknown" }, { key: "status", value: "success" }]);
    } catch { /* observability is best-effort */ }
  }

  const streamResponseMs = Date.now() - startTime;
  deps.recordProviderSuccess(provider.id, latency);

  return {
    message: {
      role: "assistant",
      content: content || null,
      tool_calls: toolCalls,
    },
    tokensUsed: totalTokens || Math.ceil(content.length / 4),
    promptTokens: promptTokens || 0,
    responseMs: streamResponseMs,
    usageDetails: streamUsageDetails,
    truncatedByLength: finishReason === "length",
    runawayDetected: runawayInterrupted,
  };
  }; // end doParse

  if (tracing?.isEnabled()) {
    return tracing.withSpan("llm.stream_parse", async (span: Span) => {
      span.setAttribute("provider.name", provider.name);
      span.setAttribute("provider.model", provider.model);
      return doParse();
    });
  } else {
    return doParse();
  }
}

// ── 轨迹快照节流器 ──
//
// 思考轨迹要"实时可见"，就得随事件下发；但快照是**全量**的（含推理全文与
// 工具输出），每个 chunk 都带会把 SSE 流撑爆。实测推理 chunk 间隔仅几十毫秒，
// 因此统一按最小间隔节流，`force` 用于 done / auto_continue 这类"必须落地"的节点。
//
// ★ 节流状态必须**按 trace 隔离**（2026-10-11）。原实现用模块级
//   `{ lastAt: 0 }` 单例，被所有 session / 所有并发任务共享：A 会话刚发过快照，
//   B 会话的快照就被吞掉（节流本意是"同一条流最快 300ms 一次"，不是全局）。
//   表现为"某个会话的思考轨迹长时间不更新"，且完全依赖时序、无法复现。
//   WeakMap 让每个 trace 各记自己的时间戳，trace 被回收时条目自动释放。
const traceSnapshotState = new WeakMap<ThinkingTrace, number>();

export function traceSnapshot(
  trace: ThinkingTrace | undefined,
  opts: { force?: boolean; minIntervalMs?: number } = {},
): ThinkingStep[] | undefined {
  if (!trace || trace.isEmpty) return undefined;
  const now = Date.now();
  const min = opts.minIntervalMs ?? 300;
  const lastAt = traceSnapshotState.get(trace) ?? 0;
  if (!opts.force && now - lastAt < min) return undefined;
  traceSnapshotState.set(trace, now);
  return trace.toJSON();
}

// ── callLLMOnce ──

/**
 * LLM 请求超时解析（v32 压测缺陷修复）：
 * - 显式配置（含 0=无超时）原样尊重；
 * - 未配置时默认 1800s（R34 对齐 hermes HERMES_API_TIMEOUT=1800s；随着任务
 *   复杂度提升，长推理单次请求超过 5 分钟已不罕见）；
 * - 已知推理模型（o1/qwen3/deepseek-r1/claude-opus-4 等）再叠加
 *   reasoning-timeouts 的下限（对标 hermes reasoning_timeouts.py：floor 只抬
 *   默认值、不覆盖显式配置；非推理模型无影响）。
 * 提取为导出纯函数便于单测。
 */
export function resolveLlmRequestTimeoutMs(provider: ProviderConfig): number {
  if (provider.timeout != null) return provider.timeout;
  const floorSec = getReasoningStaleTimeoutFloor(provider.model);
  const reasoningFloorMs = floorSec !== null ? floorSec * 1000 : 0;
  return Math.max(DEFAULT_LLM_REQUEST_TIMEOUT_MS, reasoningFloorMs);
}

export async function callLLMOnce(
  provider: ProviderConfig,
  messages: Array<LLMMessage>,
  tools: Array<{ type: string; function: Record<string, unknown> }>,
  toolChoice: "auto" | "required" | "none",
  onProgress: AgentProgressCallback | undefined,
  deps: LLMCallerDeps,
  /** 思考轨迹采集器（可选；传入后推理文本与工具决策会被记录） */
  trace?: ThinkingTrace,
  /**
   * 是否让 token/status-generating 事件携带全量累积 reply（默认 false）。
   * P0 欠账修复（2026-10-12）：token 事件历史上每片段都塞整条累积 reply，
   * 一次 3MB 任务的 SSE 流里 token 事件占 95% 体积（平方增长）。
   * 新客户端按 `delta` 增量渲染；旧客户端可传 true 保持全量替换语义。
   */
  includeAccumulatedReplyInTokenEvents = false,
): Promise<CallLLMOnceResult | null> {
  const observability = deps.registry?.resolveService?.("observability") as any;
  const tracing = observability?.getTracingService?.();

  const doCall = async (): Promise<CallLLMOnceResult | null> => {
  const timeout = resolveLlmRequestTimeoutMs(provider);
  const controller = new AbortController();
  // ★ v30 T1 压测缺陷修复：超时必须携带 "Request timeout" reason 再 abort。
  // 裸 abort()（reason 为空）会让 nativeFetch 的 onAbort 落入「外部主动取消」分支
  // → reject("Request aborted") → error-classifier 按 ABORT（deliberate
  // cancellation）分类 → tryCallLLM 快速返回「⏹️ 操作已取消。」——provider 超时
  // 被当成用户取消，failover/退避重试永不发生（v30 T1：第 2 轮 60s 超时零交付）。
  const timeoutId = setTimeout(() => controller.abort(new Error(`Request timeout after ${timeout}ms`)), timeout);
  if (timeoutId.unref) timeoutId.unref();

  // ── End-to-end cancellation: merge external abort signal with timeout ──
  // When the caller passes deps.abortSignal (e.g., from AgentModelExecutor.abortSession),
  // we propagate its abort to the per-call controller so that in-flight fetches
  // are cancelled immediately. Uses AbortSignal.any() (Node 20+) when available;
  // falls back to manual listener attachment for older runtimes.
  const externalSignal = deps.abortSignal;
  let externalAbortListener: (() => void) | null = null;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason ?? new Error("aborted"));
    } else if (typeof (AbortSignal as any).any === "function") {
      // Modern path: use AbortSignal.any to combine. We still need a single
      // controller to pass to fetch, so attach a listener.
      externalAbortListener = () => controller.abort(externalSignal.reason ?? new Error("aborted"));
      externalSignal.addEventListener("abort", externalAbortListener, { once: true });
    }
  }

  const baseURL = provider.baseURL || "";
  const isAnthropicProvider = provider.provider === "anthropic";
  const apiURL = isAnthropicProvider
    ? buildAnthropicMessagesUrl(baseURL)
    : buildChatCompletionsUrl(baseURL);

  const startTime = Date.now();
  let callStart = startTime;
  // ★ R41（H6）：区分「本地构造/序列化请求体失败」与「网络/provider 失败」。
  //   本地构建抛错（TypeError 循环引用、字段类型异常、无效 baseURL）重试一万次
  //   也不会成功，不该退避重发、不该计入 provider 熔断、更不该原样把坏消息接力
  //   给下一个 provider 连环炸。
  let requestBodyReady = false;

  try {
    // ★ 内层 try/finally：流式响应头到达即 resolve（P0-5 nativeFetch），
    //   body 消费（parseStreamingResponse / response.json）可能耗时数分钟甚至永久挂起，
    //   超时与外部 abort 监听必须保持到整个 doCall 结束，否则 reader.read() 无法中断。
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };

    if (provider.apiKey) {
      if (provider.provider === "anthropic") {
        headers["x-api-key"] = provider.apiKey;
        headers["anthropic-version"] = "2023-06-01";
      } else {
        headers["Authorization"] = `Bearer ${provider.apiKey}`;
      }
    }

    const useStreaming = !!onProgress;

    // ★ v35：出站消息净化——全仓最后一个收口点（对标 hermes sanitize_api_messages）。
    //   严格 OpenAI 兼容网关对 `content: null` / `tool_calls: []` / 悬空 tool 结果 /
    //   重复 tool_call_id / 非法 function.name / 畸形 arguments 任意一项都回 400，
    //   而历史一旦被污染，此后**每轮**请求都会失败（会话等于废掉）。此处覆盖全部
    //   调用方（主循环 / grace call / 摘要 / task-analyzer / server 辅助调用）。
    //   只修本次调用的副本，不回写 history——前缀缓存字节稳定。
    const sanitized = sanitizeApiMessages(messages as unknown as SanitizableMessage[]);
    const outboundMessages = (sanitized === (messages as unknown as SanitizableMessage[])
      ? messages
      : (sanitized as unknown as Array<LLMMessage>));

    // ── Prompt cache: apply cache_control breakpoints ──
    // 灵感来自 hermes-agent 的 system_and_3 策略：在 system prompt + volatile
    // 区域之前的最后 3 条非 system 消息上注入 cache_control: {type: "ephemeral"}，
    // 启用服务端 prompt 缓存。命中缓存时输入 token 按 10% 计费。
    // ★ P0-6（2026-10-28）：断点扩展到 OpenAI 兼容路径。实测 A/B（12 轮探针）：
    // 开断点命中率随 history 增长 17,664→26,880（97-98%）；关断点恒为 17,664
    // （78-83%）——网关**不**自动前缀缓存 history，必须靠 cache_control 断点。
    // 网关接受该字段不报错（全程 200）。故默认开启，EVOCLAW_PROMPT_CACHE_BREAKPOINTS=0
    // 可关闭（个别严格校验未知字段的 OpenAI 兼容端点可按需 opt-out）。
    // ★ P0-5：volatile system 消息（skills 段/动态尾）的合并已在 tryCallLLM 层
    // 完成（一次性，见该处注释），此处只负责断点。
    let messagesToSend = outboundMessages;
    const breakpointsEnabled =
      provider.provider === "anthropic" || process.env.EVOCLAW_PROMPT_CACHE_BREAKPOINTS !== "0";
    if (breakpointsEnabled) {
      // P0-3：ContextEngine 分层上下文时，首条 system = frozen + ephemeral。
      // 把断点放在 frozen 段末尾（frozenContent.length），易变尾不拉进缓存块。
      // 非 CE 路径（stableLength undefined）保持旧行为：整条 system 一个断点。
      const ceResult = deps.contextEngineResult;
      const stableLength =
        ceResult && outboundMessages[0]?.role === "system"
          ? (ceResult.frozenContent?.length ?? 0) || undefined
          : undefined;
      messagesToSend = applyAnthropicCacheControl(
        outboundMessages as unknown as Array<Record<string, unknown>>,
        stableLength,
      ) as unknown as Array<LLMMessage>;
    }

    // ── 请求体：Anthropic 原生 Messages API 与 OpenAI 兼容格式分叉 ──
    // Anthropic 官方端点为 /v1/messages，请求格式不同（system 顶层字段、
    // tool_use/tool_result content blocks、tools 用 input_schema、
    // tool_choice 用 {type} 对象）。
    let body: Record<string, unknown>;
    if (isAnthropicProvider) {
      const anth = convertMessagesToAnthropic(
        messagesToSend as unknown as Array<Record<string, unknown>>,
        // Hermes anthropic_thinking_policy：native 路由+保留模型重放签名
        // thinking 块；中继/第三方/DeepSeek 一律剥离（签名校验失败 → 400 风险）。
        { thinkingReplay: shouldReplayPriorThinking(provider.baseURL, provider.model) },
      );
      body = {
        model: provider.model,
        messages: anth.messages,
        max_tokens: Math.max(1, provider.maxTokens ?? 4096),
        temperature: provider.temperature ?? 0.3,
        top_p: provider.topP ?? 1,
        stream: useStreaming,
      };
      if (anth.system !== undefined) body.system = anth.system;
      if (tools.length > 0 && toolChoice !== "none") {
        body.tools = convertToolsToAnthropic(tools);
        body.tool_choice = convertToolChoiceToAnthropic(toolChoice);
      }
      // 注意：Anthropic 原生端点不支持 reasoning_effort / enable_thinking
      // 等 OpenAI 系推理开关（传了会 400），故跳过 applyReasoningToggle。
    } else {
      body = {
        model: provider.model,
        messages: messagesToSend.map((m) => {
          const msg: Record<string, unknown> = { role: m.role };
          if (m.content !== undefined) msg.content = m.content;
          if (m.tool_calls) msg.tool_calls = m.tool_calls;
          if (m.tool_call_id) msg.tool_call_id = m.tool_call_id;
          if (m.name) msg.name = m.name;
          // 透传 cache_control（applyAnthropicCacheControl 设置：anthropic 路径
          // 或默认开启的 OpenAI 兼容路径，EVOCLAW_PROMPT_CACHE_BREAKPOINTS=0 关闭）
          const cacheCtrl = (m as LLMMessage & { cache_control?: unknown }).cache_control;
          if (cacheCtrl) msg.cache_control = cacheCtrl;
          return msg;
        }),
        max_tokens: Math.max(1, provider.maxTokens ?? 4096),
        temperature: provider.temperature ?? 0.3,
        top_p: provider.topP ?? 1,
        stream: useStreaming,
      };

      // ── 流式 usage 上报：OpenAI 原生端点必须显式开启 stream_options.include_usage
      // 才能在末块拿到完整 usage（含 prompt_tokens_details.cached_tokens）──
      // 其他 OpenAI 兼容 provider（DeepSeek/agnes 代理等）默认就回传 chunk.usage，
      // 不动请求体以免个别严格代理 400 拒绝未知字段。
      if (useStreaming && /api\.openai\.com/i.test(provider.baseURL || "")) {
        body.stream_options = { include_usage: true };
      }

      // ★ 2026-10-27 修复：tools 与 tool_choice **始终**显式下发（只要 tools
      //   非空）。旧实现用 `toolChoice !== "none"` 守卫，tc="none" 时两者都不设
      //   → 部分 OpenAI 兼容网关按规范回退默认 "auto" → 模型照常输出
      //   tool_calls（agnes-3.0-flash 实测）。
      //   曾用「把 tools 置空」来强制禁用。tools 虽在请求体**末尾**（插入序在
      //   messages 之后），置空只让缓存在 tools 段处分叉、不影响 messages 前缀，
      //   但 nudge 是**同一会话内反复触发**的路径：每轮都在「有/无」之间翻转，
      //   tools 段自身就永远无法命中。改为「保留 tools + 显式 tool_choice:"none"」：
      //   网关真正收到禁用指令，且请求体字节逐轮完全一致。个别网关若仍无视
      //   tool_choice，由 tryCallLLM 的拒绝兜底拦截（见 toolCallsNoneRefusals），
      //   语义与置空 tools 等价。
      if (tools.length > 0) {
        body.tools = tools;
        body.tool_choice = toolChoice;

        if (provider.provider === "deepseek" || provider.name.toLowerCase().includes("deepseek")) {
          // 注：原代码在 toolChoice !== "none" 的块内再判断 `=== "none"`，
          // 该分支永不成立（死代码）。此处只保留 deepseek 的推理标记。
          body.reasoning_type = "deepseek_reasoning";
        }
      }

      // ── 推理开关：让「不同大模型」都能吐出思考原文 ──
      // 实测（2026-10-08）：抓原始 SSE 流逐个探测发现，provider 之间差异极大——
      //   mimo-v2.6-flash 默认只给 7 字推理，加 enable_thinking 后给 50 字，
      //   加 reasoning_effort:high 给 68 字；agnes-3.0-flash 则一个字段都不给。
      // 系统此前**从不**传任何推理开关，所以即便模型本身支持思考，
      // 拿到的也是被"阉割"的一点点，轨迹里几乎没有 reasoning 条目。
      // 这里按 provider 特征补上开关，让能力被用起来。
      applyReasoningToggle(body, provider);
    }

    asyncLog(`[AgentModelExecutor] 📡 Calling ${provider.name} API: ${apiURL} (model: ${provider.model}, tool_choice: ${body.tool_choice}, tools: ${tools.length})\n`);
    callStart = Date.now();

    // ── 临时诊断：prompt 组成转储（EVOCLAW_DEBUG_PROMPT_DUMP=1 时启用）──
    // 用途：缓存命中率专项——测量每轮请求各段（system/history/skills/tail/user/tools）
    // 的字符数与内容哈希，定位逐轮漂移的段。仅调试用，默认关闭。
let bodyJson = "";
if (process.env.EVOCLAW_DEBUG_PROMPT_DUMP) {
try {
const msgLines = (body?.messages as Array<{ role: string; content: unknown; cache_control?: unknown }> | undefined)?.map((m, i) => {
          const c = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
          const h = crypto.createHash("sha256").update(c, "utf-8").digest("hex").slice(0, 12);
          const cc = m.cache_control ? "CC" : "--";
          return `${i}:${m.role}:${c.length}:${h}:${cc}`;
        }) ?? [];
        const toolsChars = body?.tools ? JSON.stringify(body.tools).length : 0;
        // ★ 工具清单 + 各自大小（仅首条带 tools 的记录写一次，避免日志膨胀）
        const toolEntries = body?.tools as Array<{ function?: { name?: string } }> | undefined;
        const toolList = toolEntries?.map((t) => {
          const n = t?.function?.name ?? "?";
          return { n, c: JSON.stringify(t).length };
        }) ?? [];
// ★ P0-4 优化：请求体序列化一次（bodyJson），dump 与 nativeFetch 复用，省一次 MB 级序列化
const bodyJson = JSON.stringify(body);
// ★ P0-4：同步 appendFileSync 改为异步队列（fire-and-forget），不阻塞热路径
fsPromises.appendFile(
"/tmp/prompt-dump.log",
JSON.stringify({
ts: Date.now(),
model: provider.model,
baseURL: provider.baseURL,
msgs: msgLines,
toolsChars,
toolList,
bodyChars: bodyJson.length,
}) + "\n",
).catch(() => { /* best-effort */ });
      } catch { /* best-effort */ }
    }

// ★ P0-4：dump 开启时复用已序列化的 bodyJson，省一次全量序列化；
//   dump 关闭时保持原行为
// ★ P0-5：流式模式下 body 增量推送，首 token 延迟不再含全响应缓冲时间
requestBodyReady = true;
const response = await nativeFetch(apiURL, {
  method: "POST",
  headers,
  body: bodyJson || JSON.stringify(body), // dump 开启时 bodyJson 已序列化，复用
  signal: controller.signal,
  // Enforce a connection-level timeout as well so nativeFetch aborts even
  // when the TCP handshake or TLS negotiation hangs.
  timeout: timeout + 5000,
  streamBody: useStreaming,
});

    // body 已完全消费（或抛错），此处统一清理超时与外部 abort 监听。
    const responseMs = Date.now() - callStart;

    if (!response.ok) {
      // GAP-20（对标 hermes bounded_response 语义）：错误体读取必须有界。
      // 未见面的恶意/异常 provider 可返回 GB 级 error body，无界 text() 会把
      // 内存打爆（DoS）。读流并在上限处截断，已读部分照常进分类/记账/日志。
      const errorText = await readBoundedBodyText(response, 64 * 1024).catch(() => "");
      // ★ R49：解析错误体供 usage-limit 重置字段判读（hermes 78fc1601b66），
      //   解析失败不影响原始 errorText 的分类链路。
      let errorBody: unknown = undefined;
      try { errorBody = JSON.parse(errorText); } catch { /* 非 JSON 错误体照常按文本分类 */ }
      // ★ v35：把本次请求的**估算上下文规模**传进分类器（对标 hermes
      //   `_classify_400` 的 large-session 启发式）。此前这里恒不传 →
      //   「泛泛 400 + 大 session」永远走不到 CONTEXT_OVERFLOW，只能按
      //   format_error 跳过 provider，而压缩才是唯一可行的恢复路径。
      //   估算用与上下文占用显示同一口径（CJK 感知 + LRU），成本可忽略。
      const requestTokensEstimate = estimateMessagesTokensCached(
        messagesToSend.map((m) => ({ role: String(m.role), content: m.content == null ? null : (typeof m.content === "string" ? m.content : JSON.stringify(m.content)) })),
      );
      const classified = classifyLLMError(response.status, errorText, undefined, {
        sessionTokens: requestTokensEstimate,
        responseBody: errorBody,
        responseHeaders: response.headers,
      });
      process.stderr.write(
        `[AgentModelExecutor] ❌ LLM API FAILED for "${provider.name}": HTTP ${response.status} [${classified.type}]\n` +
        `  URL: ${apiURL}\n` +
        `  Model: ${provider.model}\n` +
        `  Error: ${errorText.slice(0, 500)}\n`
      );

      // ★ v35（对标 hermes `dump_api_request_debug`）：非可重试 4xx = 请求形态
      //   问题，快照即根因证据；只在有诊断价值时落盘，避免每次瞬时故障刷盘。
      if (classified.reason === "format_error" || classified.reason === "format") {
        const dumpPath = dumpFailedApiRequest({
          sessionId: getCurrentLlmCallScope()?.sessionId,
          reason: "non_retryable_client_error",
          url: apiURL,
          headers,
          body,
          error: { status: response.status, text: errorText.slice(0, 8 * 1024) },
        });
        if (dumpPath) {
          process.stderr.write(`[AgentModelExecutor] Request dump written: ${dumpPath}\n`);
        }
      }

      // ★ v36：`shouldFallbackWithoutBench`（裸 403 / WAF 拦截）**不计 provider 失败**。
      //   这里是 deps 记账的**唯一出口**——它同时喂 `providerStats`（getProviders 展示）
      //   和 `ModelFailoverManager.recordFailure`（failureThreshold=5 会开熔断，并直接
      //   出现在 /api/system/failover 状态里）。只在 llm-caller 自己的
      //   ProviderHealthTracker 上豁免是不够的：同一类 403 仍会从这两层把健康 provider
      //   拉黑（hermes 对 `_ABORT_FALLBACK` 判定一律不 bench）。改在一处，两层同免。
      if (!classified.shouldFallbackWithoutBench) {
        deps.recordProviderFailure(provider.id, `HTTP ${response.status}: ${errorText}`, classified.type);
      }

      return {
        message: { role: "assistant", content: null },
        tokensUsed: 0,
        promptTokens: 0,
        classifiedError: classified,
        responseMs,
      };
    }

    if (useStreaming && response.body) {
      return await parseStreamingResponse(response, provider, startTime, onProgress!, deps, trace, includeAccumulatedReplyInTokenEvents, resolveStreamStallConfig(timeout, (getReasoningStaleTimeoutFloor(provider.model) ?? 0) * 1000), controller);
    }

    let data = await response.json() as {
      choices?: Array<{
        finish_reason?: string;
        message?: {
          role?: string;
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            type: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
      usage?: { total_tokens?: number };
    };

    if (isAnthropicProvider) {
      // Anthropic 原生响应（content blocks + input_tokens/output_tokens）
      // → 转换为 OpenAI Chat Completions 形状，复用下方统一解析路径。
      data = convertAnthropicResponseToOpenAI(data) as typeof data;
    }

    const choice = data.choices?.[0];
    const msg = choice?.message;
    if (!msg) {
      deps.recordProviderFailure(provider.id, "Empty message in LLM response", "empty_response");
      return null;
    }

    const latency = Date.now() - startTime;
    const obs = deps.registry?.resolveService<any>("observability");
    if (obs) {
      try {
        obs.counterIncrement("evoclaw_llm_calls_total", [{ key: "provider", value: provider.provider || "unknown" }, { key: "model", value: provider.model || "unknown" }, { key: "status", value: "success" }], 1);
        obs.histogramObserve("evoclaw_llm_latency_ms", latency, [{ key: "provider", value: provider.provider || "unknown" }, { key: "model", value: provider.model || "unknown" }, { key: "status", value: "success" }]);
      } catch { /* observability is best-effort */ }
    }

    deps.recordProviderSuccess(provider.id, latency);

    // ── 非流式路径同样要记录思考轨迹 ──
    // 实测（2026-10-08）：provider 走非流式时，只有 tool_result 入轨迹，
    // decision 与 reasoning 全部缺失，轨迹只剩孤零零一条。
    //
    // ★ 2026-10-11 两处修正：
    //   1) `decision` 不再在这里记 —— 此时 `msg.tool_calls` 已完整，但**是否
    //      真的执行、参数是否合法**要到主循环才知道；改由 executeSingleToolCall
    //      统一记录（流式/非流式/XML 三条来源合一，避免同一决策记两遍或
    //      流式侧只记 `{_partial:true}` 占位）。
    //   2) 补上正文 `<think>/<reasoning>` 的清洗 —— 原实现只处理独立的
    //      `reasoning_content` 字段，把推理包在正文标签里的 provider 会把
    //      **内部推理原文**原样当正文交给用户（与流式行为不一致的泄漏）。
    if (msg.content && typeof msg.content === "string") {
      const scrub = new StreamingTagScrubber();
      const visible = scrub.feed(msg.content) + scrub.flush();
      const leakedReasoning = scrub.takeReasoning();
      if (leakedReasoning.trim()) {
        trace?.addReasoning(leakedReasoning, trace?.round);
        onProgress?.({
          type: "reasoning",
          phase: "thinking",
          detail: "模型思考中…",
          progress: 55,
          reasoningDelta: leakedReasoning,
          reasoningText: leakedReasoning,
          roundIndex: trace?.round || 1,
          ...(trace ? { thinkingSteps: trace.toJSON() } : {}),
        });
      }
      msg.content = visible;
    }

    // ── 非流式 reasoning 轨迹（同流式：落盘 ≠ 用户可见） ──
    const rc = (msg as { reasoning_content?: string | null }).reasoning_content;
    if (trace) {
      if (rc && String(rc).trim()) {
        trace.addReasoning(String(rc), trace.round);
        // 非流式也要下发 —— 否则"落盘了但用户看不到"的老毛病又犯一次
        onProgress?.({
          type: "reasoning",
          phase: "thinking",
          detail: "模型思考中…",
          progress: 55,
          reasoningDelta: String(rc),
          reasoningText: String(rc),
          roundIndex: trace.round || 1,
          thinkingSteps: trace.toJSON(),
        });
      }
    }

    // ── 4a reasoning promotion（对齐 Hermes extract_content_or_reasoning）──
    // 最终回复为空但推理含完整答案 → 晋升推理为 content；工具轮不晋升。
    const visibleContent = typeof msg.content === "string" ? msg.content : "";
    if (!msg.tool_calls?.length && !visibleContent.trim() && rc && String(rc).trim()) {
      msg.content = String(rc);
    }
    // ★ 审计 2026-12-24（P1-5）：非流式响应原样透传 msg.tool_calls，缺 id 的调用
    // 会以 `undefined` 进入历史 → 下一轮 sanitizeApiMessages 丢弃其 tool 结果
    // （网关 400 或模型重发副作用工具）。此处补齐/去重。
    // ★ R49（hermes 286ec69838d）：choice 级 usage 提升到顶层，空 usage 不遮盖真值。
    const usage = hoistChoiceUsage(data.usage, data.choices);
    const normalizedToolCalls = normalizeToolCallIds(msg.tool_calls);

    return {
      message: {
        role: msg.role || "assistant",
        content: msg.content ?? null,
        tool_calls: normalizedToolCalls,
      },
      tokensUsed: Number((usage as Record<string, unknown>)?.total_tokens ?? 0) || 0,
      promptTokens: Number((usage as Record<string, unknown>)?.prompt_tokens ?? 0) || 0,
      responseMs,
      // 原始 usage 透传：normalizeUsage 由此提取 cache_read_input_tokens /
      // prompt_tokens_details.cached_tokens（provider 侧缓存命中真值）。
      usageDetails: usage ?? undefined,
      // R19A：wire 值就地归一（同流式路径；非流式响应同样经兼容网关）
      truncatedByLength: normalizeFinishReason(data.choices?.[0]?.finish_reason) === "length",
      runawayDetected: false,
    };
    } finally {
      // 无论流式还是非流式成功路径，都在 body 完全消费后统一清理超时与外部 abort 监听。
      clearTimeout(timeoutId);
      if (externalAbortListener && externalSignal) {
        externalSignal.removeEventListener("abort", externalAbortListener);
      }
    }
  } catch (err: unknown) {
    clearTimeout(timeoutId);
    if (externalAbortListener && externalSignal) {
      externalSignal.removeEventListener("abort", externalAbortListener);
    }
    const obs = deps.registry?.resolveService<any>("observability");
    if (obs) {
      const latency = Date.now() - startTime;
      try {
        obs.counterIncrement("evoclaw_llm_calls_total", [{ key: "provider", value: provider.provider || "unknown" }, { key: "model", value: provider.model || "unknown" }, { key: "status", value: "error" }], 1);
        obs.histogramObserve("evoclaw_llm_latency_ms", latency, [{ key: "provider", value: provider.provider || "unknown" }, { key: "model", value: provider.model || "unknown" }, { key: "status", value: "error" }]);
      } catch { /* observability is best-effort */ }
    }
    let classified: ClassifiedError | undefined;
    let errorMessage = "Unknown error";
    let errorType = "UNKNOWN";
    const errCode = (err as NodeJS.ErrnoException | null)?.code;
    const isLocalRequestError = !requestBodyReady || errCode === "ERR_INVALID_URL";
    if (isLocalRequestError) {
      errorMessage = `Local request build/URL error (not a provider failure): ${err instanceof Error ? err.message : String(err)}`;
      process.stderr.write(`[AgentModelExecutor] ❌ ${errorMessage}\n`);
      classified = {
        type: LLMErrorType.PROVIDER_ERROR,
        retryable: false,
        shouldCompact: false,
        shouldRotateAuth: false,
        shouldSkipProvider: false,
        shouldFallbackWithoutBench: true,
        backoffMs: 0,
        message: errorMessage,
        reason: "format_error",
        isTransient: false,
      };
      errorType = classified.type;
      // 本地代码/配置缺陷不计 provider 健康度（不 bench）。
      return {
        message: { role: "assistant", content: null },
        tokensUsed: 0,
        promptTokens: 0,
        classifiedError: classified,
        responseMs: Date.now() - callStart,
        localBuildFailed: true,
      };
    }
    if (err instanceof DOMException && err.name === "AbortError") {
      const msg = `LLM provider "${provider.name}" timed out after ${timeout}ms`;
      process.stderr.write(`[AgentModelExecutor] ${msg}\n`);
      classified = classifyLLMError(undefined, undefined, msg);
      errorMessage = msg;
      errorType = "TIMEOUT";
    } else if (err instanceof Error) {
      errorMessage = err.message;
      process.stderr.write(`[AgentModelExecutor] ❌ LLM fetch failed for "${provider.name}": ${errorMessage}\n`);
      process.stderr.write(`  URL: ${apiURL}, Model: ${provider.model}, Timeout: ${timeout}ms\n`);
      // fix-1: classifyLLMError 自动检测 SSL cert / content_policy / model_not_found 等
      classified = classifyLLMError(undefined, undefined, errorMessage);
      errorType = classified?.type || "UNKNOWN";
    }

    deps.recordProviderFailure(provider.id, errorMessage, errorType);

    return {
      message: { role: "assistant", content: null },
      tokensUsed: 0,
      promptTokens: 0,
      classifiedError: classified,
      responseMs: Date.now() - callStart,
    };
  }
  }; // end doCall

  if (tracing?.isEnabled()) {
    return tracing.withSpan("llm.call_once", async (span: Span) => {
      span.setAttribute("provider.name", provider.name);
      span.setAttribute("provider.model", provider.model);
      span.setAttribute("provider.id", provider.id);
      span.setAttribute("tools.count", tools.length);
      return doCall();
    });
  } else {
    return doCall();
  }
}

// ── tryCallLLM ──

export interface TryCallLLMOptions {
  message: string;
  /**
   * ★ 2026-10-27 修复：创造性任务判定的原始用户消息。
   * `message` 是增强后的消息（用户消息 + 注入的 Tavily 搜索上下文）。
   * 创造性任务模式（CREATIVE_TASK_PATTERN）若直接测试增强消息，会因注入的
   * 搜索结果中含 "RESTful API"/"技术文档"/"设计 API" 等词而**误判**为创造性
   * 任务——典型事故：kanban 任务注入的看板软件资讯含 "RESTful API"，导致
   * 52 个工具全被禁用、模型无法执行 kanban。创造性判定只应针对用户真正
   * 输入的内容，故单独传入未经增强的原始消息。未传时回退到 message。
   */
  rawUserMessage?: string;
  systemPrompt: string;
  /**
   * ★ P0-7（2026-11-02）：skills 元数据段（"## Available Capabilities" 标题 +
   * 工具说明 + web 策略 + <available_skills> 列表）。由 agent-model-executor 构建后传入，
   * 作为独立 system 消息放在 **首条 system 之后、history 之前**的固定位置。
   * 跨轮布局纯追加（history 增长只在末尾），前缀缓存逐轮不击穿。
   * 空串 = 无 skills 段。
   */
  skillsMessage?: string;
  /**
   * ★ P0-7（2026-11-02）：动态尾（plan/chain/stale-context/记忆检索等易变
   * 内容）。非空时作为独立 system 消息置于 **skills 段之后、history 之前**的固定位置。
   * P0-5 曾置于 history 之后，但每轮位置位移（从 history 前移到 history 后）
   * 击穿前缀缓存；P0-7 固定前置，跨轮公共前缀 = frozen + ephemeral + skills + tail +
   * 全部 history（追加式增长）。内容会话内高度稳定（skills 哈希 4 轮不变、tail 3 轮不变），
   * 变化仅 ~每 4 轮一次（记忆刷新）。
   */
  dynamicSystemTail?: string;
  installedSkills: unknown[];
  providers: ProviderConfig[];
  startTime: number;
  sessionId: string;
  pendingPermissions: Array<{ id: string; operation: string; description: string; target: string }>;
  attachments?: Array<{ name: string; type: string; size: number; data?: string | null }>;
  onProgress?: AgentProgressCallback;
  searchPreDone?: boolean;
  channel?: string;
  /** Optional cancellation signal (forwarded from LLMCallerDeps.abortSignal). */
  abortSignal?: AbortSignal;
  /**
   * 正文 token 级事件是否携带累积 reply（默认 true，旧客户端靠它做全量替换渲染）。
   * P0 欠账修复（2026-10-12）：token 事件历史上把**整条累积 reply** 塞进每个事件，
   * 一次 3MB 长任务的 SSE 流里 token 事件占 95% 体积（平方增长）。
   * 新客户端改用 `delta` 增量渲染后，通过此开关让事件只携带增量。
   * 字段仍保留（前端按 reply 存在与否自动决定渲染模式），兼容旧客户端。
   */
  includeAccumulatedReplyInTokenEvents?: boolean;
}

/**
 * ★ R44：回合内溢出压缩后，对**本回合累积的工具正文**做确定性裁剪（无 LLM）。
 *
 * hermes `excerpt_running_turn` 的取舍是「问句/调用 id/已加载技能原样保留，
 * 只压缩未读回合的工具正文」。本处对位：`keepRecentN` 条最新工具结果与
 * 其后的行原样保留（保护尾），更早的 tool 正文若超过 budget，先落 spill
 * 归档再换 stub（stub 带 `[Full output archived at: <path>]`，可 file_read
 * 回读）；归档失败保留原文（fail-closed，与 pruner 同纪律）。工具调用参数
 * 与 assistant/user 文本一律不动。无改动时返回 null（调用方不改引用）。
 *
 * @param messages 待裁剪的完整消息列表（含 system 前缀）
 * @param regionStart 本回合进展起点（其前的 system + 压缩后 history 不动）
 */
export function trimTurnToolBodies(
  messages: LLMMessage[],
  regionStart: number,
  opts: { workspacePath?: string; keepRecentN?: number; budgetChars?: number } = {},
): LLMMessage[] | null {
  const keepRecentN = opts.keepRecentN ?? 3;
  const budgetChars = opts.budgetChars ?? 16_000;
  const toolIndices: number[] = [];
  for (let i = Math.max(0, regionStart); i < messages.length; i++) {
    if (messages[i].role === "tool") toolIndices.push(i);
  }
  // 保护尾：最新 keepRecentN 条工具结果起（不足则不裁），再对齐到批次边界
  if (toolIndices.length <= keepRecentN) return null;
  const protectFrom = alignProtectionBoundary(
    messages as unknown as Array<{ role: string; content: string | unknown[] | null; tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }> }>,
    toolIndices[toolIndices.length - keepRecentN],
  );
  let changed = false;
  const next = messages.map((msg, idx) => {
    if (idx < regionStart || idx >= protectFrom || msg.role !== "tool") return msg;
    if (typeof msg.content !== "string" || msg.content.length <= budgetChars) return msg;
    // 幂等：已归档/已截断的结果不再二次处理
    if (msg.content.includes("[Full output archived at:") || isTruncatedOrSpilled(msg.content)) return msg;
    const spill = writeToolSpill(opts.workspacePath, `turn-trim-${msg.tool_call_id || "tool"}`, msg.content);
    if (!spill) return msg; // fail-closed：归档失败保留原文
    changed = true;
    return {
      ...msg,
      content:
        `${msg.content.slice(0, 600)}\n\n... [turn-internal tool result demoted: ` +
        `${msg.content.length - 600} chars omitted] ...\n\n` +
        `[Full output archived at: ${spill.path} — use file_read or code_search to inspect it]`,
    };
  });
  return changed ? next : null;
}

export async function tryCallLLM(
  deps: LLMCallerDeps,
  options: TryCallLLMOptions
): Promise<TryCallLLMResult | null> {
  const observability = deps.registry?.resolveService?.("observability") as any;
  const tracing = observability?.getTracingService?.();

  const doTryCall = async (): Promise<TryCallLLMResult | null> => {
  const {
    message, rawUserMessage, systemPrompt, skillsMessage, dynamicSystemTail: callerDynamicSystemTail, installedSkills, providers, startTime,
    sessionId, pendingPermissions, attachments, onProgress,
    searchPreDone = false, channel, abortSignal,
    includeAccumulatedReplyInTokenEvents = false,
  } = options;

  // 创造性任务判定只针对用户原始输入，不测增强消息（含注入的搜索上下文）。
  // 搜索结果里常见的 "RESTful API"/"技术文档"/"设计 API" 会让 kanban/scheduler
  // 等工具任务被误判为创造性 → 工具全禁 → 模型无法执行。未传时回退到 message。
  const rawMessage = rawUserMessage ?? message;

  // P1：单轮运行标识。工具处理器通过 AsyncLocalStorage 读取（不进模型可见参数），
  // execute_code programmatic 的 RPC token / 审计记录据此归属到 session+run。
  const toolRunId = crypto.randomUUID();

  // Wire end-to-end cancellation signal into deps so callLLMOnce picks it up.
  // 创建 deps 浅拷贝再设置 abortSignal，避免修改调用方共享的 deps 对象。
  if (abortSignal && !deps.abortSignal) {
    deps = { ...deps, abortSignal };
  }

  // ★ 2026-10-27 调整为 10/20：实测 10 任务压测中，8 轮上限不足以完成
  //   需要多步操作的复杂任务（如全栈脚手架、仓库分析）。base=10 覆盖大多数
  //   任务，cap=20 为极复杂场景留足空间。每轮可并行多个工具调用。
  // ★ 2026-10-30 提升 cap 至 30：v7 压测复跑实证——Task 1/7/8 均在 round 20
  //   撞顶时仍有大量工作未完成（Task 7 刚写完 17 个 .tf 文件还没部署/写 README；
  //   Task 8 写完实现+测试还没跑测试）。30 轮 × ~36K tokens/轮 ≈ 1.1M tokens。
  // ★ 2026-11-23（v27 T8 两轮实证）cap 提至 40：编译器类任务（实现+字节码+tests+
  //   README+report）在 25-30 轮仍会在收尾前耗尽——首轮 limit=10（问句词误判，
  //   已修）停在 16 轮；修复后 limit=25 + 退款扩到 30 轮仍在第 30 轮被迫总结，
  //   3 个必交产物未写。40 轮 × 实测 ≤90K/轮 ≈ 3.6M，与 TOKEN_BUDGET 同口径。
  //   循环安全仍靠 MAX_AUTO_CONTINUE=3 + overlapRatio>0.7 守卫兜底，勿删。
  // ★ R34（hermes 对齐）：hermes agent.max_turns 默认无上限（硬轮次上限导致
  //   静默中途截断），这里保留有限上限作为循环失控兜底，但把默认值/硬上限
  //   提高到 25/120，并支持 env 覆盖（EVOCLAW_MAX_TOOL_ROUNDS / _CAP）。
  //   动态升级（+20/+40）与退款延期仍生效；token 预算与循环检测器仍在。
  const BASE_MAX_TOOL_ROUNDS = DEFAULT_BASE_MAX_TOOL_ROUNDS;
  const MAX_TOOL_ROUNDS_CAP = Math.max(DEFAULT_MAX_TOOL_ROUNDS_CAP, DEFAULT_BASE_MAX_TOOL_ROUNDS);
  const MAX_CONSECUTIVE_ERRORS = 3;
  // 自动续跑上限：检测到「该继续却停下来问人」时，最多自动回灌多少轮。
  // 上限存在的意义是兜底：万一模型每轮都重复同样的停顿话术，不能无限循环。
  // ★ 2026-10-26 从 3 降为 1：实测 3 次续跑在复杂任务中导致模型循环——
  //   每轮产生"详细但无实质完成"的响应 → 触发 empty_but_detailed → 续跑 →
  //   重复同样的工具调用 → 再触发 → 3 轮消耗 40 万+ token 仍未完成。
  // ★ 2026-10-27 恢复为 3：1 次续跑不够——模型收到 nudge 后再次 yield，
  //   没有第二次续跑就交还用户。加入循环守卫：若模型连续两次 yield 内容
  //   相同（或高度相似），不再续跑，避免旧循环问题。
  const MAX_AUTO_CONTINUE = 3;

  // ★ hermes 对齐 R10：length 截断续写上限（hermes turn_truncation
  //   MAX_LENGTH_CONTINUE_RETRIES=4 同值；turn-truncation.ts 内部也用此值，
  //   此处常量仅供日志展示，判定权威在 checkTruncation）
  const MAX_LENGTH_CONTINUE_RETRIES = 4;

  // ★ 2026-12 R16（hermes empty_response_guard `DEFAULT_COST_THRESHOLD_USD` 同值）：
  // 单次空响应尝试的估算输入成本超过此阈值（$0.25）时，post_tool_empty nudge
  // 重试从满预算（StreamingRecoveryManager maxPostToolEmptyRetries）压到 1 次。
  const EMPTY_RETRY_COST_THRESHOLD_USD = 0.25;

  // ── 交付物契约（从用户原始任务文本抽取必交文件）──
  // 只在任务含明确交付意图时启用；对回合结束前做存在性核验，
  // 避免「模型压根没提这些产物就宣称全部完成」的漏交（v14 diff 实证）。
  const deliverableContract = extractRequiredDeliverables(
    rawMessage,
    deps.workspacePath || process.cwd(),
  );

  // ── 冻结输入快照（任务明写「冻结夹具/禁止修改」时）──
  // 压测反复出现「夹具被模型改动后测试假绿」：交付物存在、测试也绿，但任务
  // 明确禁止修改的输入已变。回合开始时快照内容哈希，回合结束比对；
  // 被改动先归档改动版本再还原原始内容（任务本身已明令禁止修改）。
  // 只在任务文本出现冻结信号时才建快照，无信号零成本。
  const readFileForContract = (p: string): Buffer | null => {
    try {
      return fs.readFileSync(p);
    } catch {
      return null;
    }
  };
  const frozenSnapshots: FrozenSnapshot[] = (() => {
    try {
      return snapshotFrozenInputs(
        extractFrozenInputs(rawMessage, deps.workspacePath || process.cwd()),
        readFileForContract,
      );
    } catch {
      return [];
    }
  })();
  if (frozenSnapshots.length > 0) {
    asyncLog(
      `[AgentModelExecutor] Frozen input snapshot for session "${sessionId}": ` +
      `${frozenSnapshots.map((s) => `${s.path}(${s.bytes}B)`).join("、")}\n`,
    );
  }

  // ── 过载自动恢复阶梯（借鉴 hermes-agent turn_recovery.py auto-recovery）──
  // provider 出现瞬时过载类错误（429/5xx/超时/网络）时，不立即 failover，
  // 而是原地 jittered backoff 等待后重试（15s→60s，最多 5 个周期，
  // Retry-After 契约优先）。按 provider.name 计数——failover 到下一个
  // provider 后用独立的计数（新 provider 的新状态）。
  const overloadAttemptsByProvider = new Map<string, number>();

  // P0-3：走缓存版——同一 turn 内 message 不变 + 历史长度档不变时直接复用
  // ★ 2026-11-22（v25 Task 2 实证）：轮次上限必须按**用户原始输入**判定。
  //   旧接线用增强后的 message（含搜索上下文/系统指令），注入文本里的
  //   「如何/是否」会命中 hasActionIntent 的排除词，把本应 25 轮的工程任务
  //   压到 base=10 —— T2 正是在 10 轮耗尽后 Grace Call 收尾、任务未完成。
  const maxToolRounds = computeDynamicToolLimitCached(rawMessage, BASE_MAX_TOOL_ROUNDS, MAX_TOOL_ROUNDS_CAP, deps.conversationHistory, sessionId);
  asyncLog(`[AgentModelExecutor] Dynamic tool limit for session "${sessionId}": ${maxToolRounds} (base=${BASE_MAX_TOOL_ROUNDS}, cap=${MAX_TOOL_ROUNDS_CAP})\n`);

  let totalTokensUsed = 0;
  let anyToolExecuted = false;
  let toolCallCount = 0;
  const createdFiles: Array<{ path: string; size: number; downloadUrl: string }> = [];

  // ── Execution checkpoint: start tracking ──
  const checkpointStore = deps.executionCheckpointStore;
  if (checkpointStore) {
    checkpointStore.startExecution(sessionId, message);
  }

  // Expand providers with multiple models
  // P1-1：providers 引用在会话内不变时结果完全相同——按引用缓存展开结果，
  // 避免每轮重建数组 + 逐条 {...p, model} 字面量分配（GC 压力）。
  // 使用模块级 WeakRef 风格的简单引用比对（providers 数组来自 executor
  // this.providers，同一会话同一引用；引用变化即重算）。
  let expandedProviders: ProviderConfig[];
  if (
    _lastExpandedProvidersRef === providers &&
    _lastExpandedProviders !== null
  ) {
    expandedProviders = _lastExpandedProviders;
  } else {
    expandedProviders = [];
    for (const p of providers) {
      const models = p.models && p.models.length > 0 ? p.models : (p.model ? [p.model] : []);
      if (models.length === 0) {
        // ★ R41（F4）：展开副本不写回原配置对象——否则 OUTPUT_CAP clamp 会
        //   就地改写用户配置并跨 turn/跨会话残留（模块级缓存）。
        expandedProviders.push({ ...p });
      } else {
        for (const m of models) {
          expandedProviders.push({ ...p, model: m });
        }
      }
    }
    _lastExpandedProvidersRef = providers;
    _lastExpandedProviders = expandedProviders;
  }
  asyncLog(`[AgentModelExecutor] ${expandedProviders.length} model entries from ${providers.length} provider(s) for session "${sessionId}"\n`);

  // ★ P0-5：skills 段不再由 llm-caller 自行构建（旧 deps.buildSkillsPromptForRun），
  // 改由 agent-model-executor 构建 skillsMessage 经 options 传入——构建时机与会话
  // 粘性选择（Fix F）都在 executor 侧完成。

  // ── Approval intent detection: if user says "同意/执行/yes/approve",
  //    auto-execute the pending rejected shell command ──
  //    This MUST run BEFORE the provider loop so the approval is handled
  //    immediately without going through LLM (which would treat it as chat).
  const APPROVAL_PATTERNS = /^(同意|批准|允许|执行|确认|yes|approve|confirm|go ahead|do it|run it|ok|okay|好的|可以|没问题)[\s!.。！？?]*$/i;
  const isApprovalIntent = APPROVAL_PATTERNS.test(message.trim());
  const pendingCmd = deps.pendingApprovalCommands?.get(sessionId);
  if (isApprovalIntent && pendingCmd && deps.pendingApprovalCommands) {
    // TTL check: expire after 30 minutes
    const PENDING_CMD_TTL = 30 * 60 * 1000;
    if (Date.now() - pendingCmd.rejectedAt > PENDING_CMD_TTL) {
      asyncLog(`[AgentModelExecutor] Pending command expired (>${PENDING_CMD_TTL / 60000}min), discarding: ${pendingCmd.command}\n`);
      deps.pendingApprovalCommands.delete(sessionId);
    } else {
      asyncLog(`[AgentModelExecutor] User approved pending command: ${pendingCmd.command}\n`);
      deps.pendingApprovalCommands.delete(sessionId);
      // P3：用户明确同意 → 清零该会话连续拒绝计数
      deps.resetApprovalDenials?.(sessionId);
      // Add the pending command's tool to trust rules temporarily
      if (deps.humanApprovalManager) {
        deps.humanApprovalManager.addTrustRule({
          toolName: "shell_exec",
          argPattern: { command: pendingCmd.command },
          trustedBy: "chat_approval",
          createdAt: Date.now(),
          expiresAt: Date.now() + 5 * 60 * 1000, // 5 minutes
        });
      }
      // ── 直接执行分支的 assistant 轮持久化（2026-10-11）──
      // 下面这几条 return **绕过主循环**，必须自己补上 assistant 轮落盘：
      // 否则会话记录里只有用户消息、没有命令执行结果，下一轮模型看不到
      // 「刚才那条命令跑出了什么」（只能靠猜），刷新页面后这段交换也消失。
      // 用户消息本身已在 AgentModelExecutor 里早期落盘，这里只补 assistant。
      const persistDirectAssistantTurn = (reply: string): void => {
        try {
          if (deps.sessionManager) {
            // R23K：按会话真实 agentId 归属（此前硬编码 "default"，ACP/路由 agent 的轮次被写错树）
            const persistAgentId = deps.agentIdForSession?.(sessionId) ?? "default";
            deps.sessionManager.getOrCreateSession(persistAgentId, sessionId);
            deps.sessionManager.appendTurn(persistAgentId, sessionId, {
              turnIndex: 0, role: "assistant", content: reply, timestamp: new Date().toISOString(),
            });
          }
        } catch (err) {
          process.stderr.write(`[AgentModelExecutor] SessionManager persist failed (direct reply): ${err}\n`);
        }
        persistSessionTurnFn(getSessionPersistenceDeps(deps), sessionId, "assistant", reply);
        // ★ P0-1（2026-10-16 缓存命中改造）：删除此处的静默 splice。
        // 每轮把最老消息删掉会使**整个 LLM 请求前缀原点漂移**（tools+system+
        // history 全量重价），多轮会话永久失去 prompt-cache 命中。结构改写
        // 统一交给 CompactionManager（AGENTS.md：prompt cache is sacred，压缩
        // 是唯一合法前缀改写）。deps.maxHistoryLength 保留为内存上限语义，
        // 但不再按轮截断前缀。
        const hist = [
          ...(deps.conversationHistory.get(sessionId) || []),
          { role: "assistant" as const, content: reply },
        ];
        deps.conversationHistory.set(sessionId, hist);
      };

      // Execute the pending command directly and return immediately
      try {
        const shellExecTool = deps.registeredTools.get("shell_exec");
        if (shellExecTool) {
          const execResult = await shellExecTool.handler({ command: pendingCmd.command, timeout: "30" });
          const execStr = typeof execResult === "string" ? execResult : JSON.stringify(execResult);
          const execObj = typeof execResult === "object" ? execResult as Record<string, unknown> : null;
          if (execObj?.success !== false && execStr && execStr.length > 0) {
            const reply = formatCommandOutput(execObj, execStr);
            persistDirectAssistantTurn(reply);
            return {
              reply,
              tokensUsed: 0,
              duration: Date.now() - startTime,
              permissionRequests: [],
              toolsExecuted: true,
              files: [],
            };
          } else {
            const reply = `⚠️ 命令执行失败：${execStr.slice(0, 500)}`;
            persistDirectAssistantTurn(reply);
            return {
              reply,
              tokensUsed: 0,
              duration: Date.now() - startTime,
              permissionRequests: [],
              toolsExecuted: true,
              files: [],
            };
          }
        }
      } catch (err) {
        process.stderr.write(`[AgentModelExecutor] Pending command execution failed: ${err}\n`);
        const reply = `❌ 命令执行出错：${err instanceof Error ? err.message : String(err)}`;
        persistDirectAssistantTurn(reply);
        return {
          reply,
          tokensUsed: 0,
          duration: Date.now() - startTime,
          permissionRequests: [],
          toolsExecuted: false,
          files: [],
        };
      }
    }
  }

  // ── 思考轨迹：把"模型怎么想"与"agent 做了什么"合并成可折叠时间线 ──
  // 用户诉求（2026-10-08）：任务完成后整个思考过程要完整保留、可折叠展开。
  //
  // ★ 2026-10-11：轨迹实例提升到 **provider 循环之外**（原先在循环体内 new）。
  //   原因：failover 到下一个 provider 时旧轨迹被整个丢弃，`llmRound` 归零 →
  //   备用 provider 又从 `roundIndex:1` 开始，前端会把它的回复写进第 1 个
  //   气泡（`roundIdx > 1` 不成立），**冲掉已经显示的内容**——正是用户反馈的
  //   「下一条内容冲掉上一条」在 failover 场景下的复现。提升后轮次号全程单调
  //   递增，且跨 provider 的推理/工具记录都能保留（不丢内容）。
  const trace = new ThinkingTrace();
  /** 最近一次 provider 尝试留下的轨迹（全 provider 失败时兜底交付给前端） */
  let lastTraceSnapshot: ThinkingStep[] | undefined;

  // ── 跨 provider 累计（hermes turn_finalizer「静默停止显式说明」语义）──
  // 兜底返回时需要知道「整个 turn 到底执行了多少工具、失败了哪些」，
  // 以便在没有正文产出时给出**如实**的说明，而不是误导性地
  // 「所有模型都未能响应」（工具明明已经跑过了）。
  let totalSuccessfulToolCalls = 0;
  let totalFailedTools: Array<{ name: string; error: string }> = [];
  // ── R20B 跨 provider 工具拒绝台账（hermes turn_tool_tally export 同判：
  //   仅当 attempted > 0 时随结果下发；refused 去重名上限 5）──
  let totalToolCallsAttempted = 0;
  let totalToolCallsRefused = 0;
  const totalToolCallsRefusedNames: string[] = [];

  // ── 终态失败证据（hermes turn_failure_copy 语义）──
  // 收集最后一次 ClassifiedError 的具体失败原因，供兜底回复说清
  // 「发生了什么 + 下一步做什么」，而不是通用的"请检查 API Key/服务是否在线"。
  let lastFailureEvidence: TerminalFailureEvidence | null = null;
  let errorAttemptsByProvider = new Map<string, number>();
  // ── 跨 provider 接力（v34 T4 实证）──
  // provider 在回合**中途**失败时，本 provider 已累积的对话进展（assistant
  // tool_calls + tool 结果）必须带到下一个 provider 继续；否则下一个 provider
  // 只拿到回合起点的 history，前面的工具进展全部丢失、只能从头重做。
  let failoverCarry: LLMMessage[] = [];
  // ── XML 工具调用 id 的回合内唯一化（v34 复盘）──
  // 从 content 里解析出的 `<invoke>` / `<minimax:tool_call>` 若每轮都从 0 编号，
  // 同一回合内会产出重复的 `parsed_invoke_0`。OpenAI 协议要求 tool_call_id
  // 全局唯一；重复 id 会让「按 id 配对」的逻辑（含 failover 接力的
  // pruneUnpairedToolMessages）把前一轮的 tool 结果配给后一轮的调用。
  let parsedCallSeq = 0;
  // R11 GAP-1：本回合是否已捕获 usage anchor（只认第一通成功调用，
  // 防后续工具轮 prompt_tokens——含不进持久 history 的工具流量——双计）
  let turnAnchorCaptured = false;

  // ── 空闲触发压缩（对标 hermes `_idle_compaction`）──
  // 在每个 turn 起点、provider 循环之前执行一次（而非每 provider 一次），
  // 使 gap 反映「上一轮结束 → 本轮开始」的真实空闲。默认关闭（阈值 0）时零成本。
  // 注：此处不 stamp 活动时间——活动在 turn 结束时统一记录（见 tryCallLLM 尾部 finally），
  // 否则本轮开始会把 gap 清零，永远测不到空闲。
  if (deps.idleCompactionTracker && (deps.idleCompactAfterSeconds ?? 0) > 0) {
    try {
      const idleOutcome = await maybeIdleCompactFn(
        getSessionPersistenceDeps(deps),
        sessionId,
        systemPrompt,
      );
      if (idleOutcome.triggered) {
        onProgress?.({
          type: "status",
          phase: "thinking",
          detail: `💤 已空闲 ${Math.round(idleOutcome.idleGapSeconds ?? 0)} 秒后恢复 — 已压缩 ~${idleOutcome.tokensBefore ?? 0} → ~${idleOutcome.tokensAfter ?? 0} tokens，继续执行。`,
          progress: 5,
        });
      }
    } catch (err) {
      // 空闲压缩失败不阻断主流程（回退到原始 history，后续仍有 token 阈值压缩兜底）
      asyncLog(`[AgentModelExecutor] Idle compaction failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  // 会话级 token 预算耗尽后必须终止 provider failover。
  // v26 T9 实证：预算在 provider A 超标 → 工具循环 break → 无 finalReply →
  // 被当作「provider 空响应」继续尝试 3 个 provider，每次先发一整轮 prompt
  // 再命中同一个预算检查（1,856,874 → 1,934,331 tokens，多烧 ~77K），最后
  // 仍返回兜底文案。预算是会话级累计量，换 provider 不可能成功。
  let sessionBudgetExhausted = false;
  // ★ R41（F4/F3）：per-turn 输出 cap clamp 记录（不写回 provider 对象）+
  //   本回合已观察到的超窗输入 token 规模（用于跳过窗口更小的候选 provider）。
  const perTurnOutputCapClamp = new Map<string, number>();
  let knownOverflowInputTokens = 0;
  // ★ R41（F1/H5）：每 turn 溢出压缩预算——旧实现每次 shouldCompact 都无条件
  //   压缩+退款+sleep 1s 重发，连压不动（compact 返回 false，如历史 ≤6 条）时
  //   每 provider 盲重试 3 次再 failover 连环重发同一份超窗请求。
  let overflowCompactionsThisTurn = 0;

  for (let providerIdx = 0; providerIdx < expandedProviders.length; providerIdx++) {
    const provider = expandedProviders[providerIdx];
    // F3 最小护栏：本回合已经确认某输入规模在更大窗口模型上 overflow 且无法压缩
    // 救回时，窗口更小的后续 provider 必然同样超窗——直接跳过，不白烧 3 次重试。
    if (knownOverflowInputTokens > 0) {
      try {
        const candidateWindow = resolveContextWindow({ model: provider.model, provider: provider.provider || provider.name }).limit;
        if (candidateWindow > 0 && candidateWindow < knownOverflowInputTokens) {
          asyncLog(
            `[LLMCaller] Skipping "${provider.name}" (${provider.model}) — window ${candidateWindow} < confirmed overflowing input ~${knownOverflowInputTokens} tokens\n`,
          );
          continue;
        }
      } catch { /* best-effort */ }
    }
    // 是否还有下一个候选 provider：决定「本 provider 中途失败」是换人继续还是收尾。
    // 注意这只是**候选**——下一个也可能被熔断/skip list 跳过，那时仍会走兜底文案。
    const hasNextProvider = providerIdx < expandedProviders.length - 1;
    // ── Provider circuit breaker: skip tripped providers ──
    if (isProviderTripped(provider.name)) {
      asyncLog(`[LLMCaller] Skipping tripped provider "${provider.name}" — circuit breaker active\n`);
      continue;
    }

    // ── R1-2: 检查 provider skip list（持久化的 non-transient 失败记录） ──
    // 借鉴 hermes-agent 的 auth failover 持久化机制：
    // provider 发生 AUTH/BILLING 等 non-transient 错误后，加入 skip list，
    // 同 session 内不再重复尝试（TTL 5 分钟后自动重试）。
    // ★ 审计 2026-12-24（P1-8）：skip 键必须含模型。`models` 级联把同一
    // provider 展开成多个 {id 相同, model 不同} 的条目；旧键只有 provider.id →
    // 首个模型 404（model_not_found）把整个 provider 拉黑，配置的备用模型 5 分钟
    // 内不再被尝试。
    const skipKey = `${provider.id}::${provider.model ?? ""}`;
    const skipEntry = getProviderSkipList().shouldSkip(sessionId, skipKey);
    if (skipEntry) {
      asyncLog(
        `[LLMCaller] Skipping provider "${provider.name}" — in skip list (reason: ${skipEntry.reason}, expires in ${Math.round((skipEntry.expiresAt - Date.now()) / 1000)}s)\n`,
      );
      continue;
    }

    let consecutiveErrors = 0;

    // ── 空响应确定性短路（hermes empty_response_guard.deterministic_empty 语义）──
    // 连续 ≥2 次「同一 (provider, model) 且零输出」（usage 证实 0 输出）即判
    // 该 provider 对本上下文确定性无输出：跳过剩余盲重试，直接 failover。
    // 混合证据（有一次非空返回/带 usage 的错误返回）fail-open：重置计数照常重试。
    let consecutiveDeterministicEmpty = 0;

    // ── 本 provider 的工具执行统计（声明在 try 外，供 try/catch 之后的
    //    跨 provider 累计读取；try 内不再重复声明） ──
    let successfulToolCalls = 0;
    // ★ 2026-10-27：tc="none"（nudge 收尾）时网关若无视 tool_choice 仍返回
    //   tool_calls，这里记录**已拒绝执行**的轮数，用于限制「拒绝后续跑」的
    //   次数（防个别网关每轮都调工具烧掉迭代预算）。
    let toolCallsNoneRefusals = 0;
    const failedTools: Array<{ name: string; error: string; target?: string; command?: string }> = [];

    // ── R20B（hermes turn_tool_tally / scheduler_turn_verdict 同判语义）：
    //   本 provider 的工具调用台账——「正向拒绝证据」绑定到尝试发生的这一轮：
    //   attempted 计所有进入执行入口的调用（含解析失败/护栏/审批拒绝），
    //   refused 只计**执行前被拒绝**的调用（护栏高险硬拦/循环守卫拒绝/插件
    //   block/审批 pending/熔断/坏参数）；实际派发给 handler 的调用（即使 handler
    //   失败/超时）只计 attempted 不计 refused（hermes「Exceptions and unfinished
    //   calls are attempts, never positive refusals」）。
    //   全拒判定（refused === attempted > 0）经返回值透传给 cron 判定族。
    let toolCallsAttempted = 0;
    let toolCallsRefused = 0;
    const toolCallsRefusedNames: string[] = [];
    // ── v34 T4：本 provider 中途失败时的进展接力 ──
    // handoffProgress=true 表示「本 provider 在回合中途失败、中途文本不能算最终答复」。
    // 还有下一个候选 → 换人继续；没有 → 走兜底文案（hermes 无 fallback 链时的终态）。
    // 两种情形都必须作废中途文本，否则用户拿到的是「我先把文件读一下」这类开工话。
    // liveMessages / carryBaseIdx 在 try 内维护（provider 抛异常时 catch 路径也要读，
    // 故声明在 try 外）：只有 carryBaseIdx 之后的消息（本 provider 自己追加的
    // assistant tool_calls 与 tool 结果）才是可接力的进展，前缀由下一个 provider
    // 自行构建。
    let handoffProgress = false;
    let liveMessages: LLMMessage[] | null = null;
    let carryBaseIdx = 0;

    try {
      const history = deps.conversationHistory.get(sessionId) || [];

      // ★ P0-5：frozen system 主体只剩 systemPrompt（skills 段已移出为独立消息，
      // 见下方 skillsMessage 插入逻辑）。webToolStrategy 仅服务于 skills 段构建，
      // 已移至 agent-model-executor 侧。
      const stableSystemPrompt = systemPrompt;

      // ★ P0-4：易变尾附加（时区/平台）——与 CE buildEphemeralSuffix 输出一致。
      // CE 路径的 messages[0] = frozen + ephemeral，fallback 路径的 messages[0]
      // 也需追加同样的 ephemeral 内容，两路径逐字节一致，切换不失效缓存。
      const ephemeralSuffix = deps.contextEngineResult?.frozenContent
        ? "" // CE 路径已包含 ephemeral（在 messages[0] 中），不重复追加
        : (() => {
            const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
            const parts = [`Current timezone: ${tz} (24h format)`];
            if (process.platform) parts.push(`Platform: ${process.platform}`);
            return "\n\n" + parts.join("\n\n");
          })();

      // 易变成分（searchPreDone 提示 + 调用方传入的动态尾：计划/工具链/记忆召回）
      // 全部放在 history 之前的固定位置（见 P0-7 布局说明）。
      // ★ P0-9：searchPreDone 提示改为 transient 注入（不进 tail）。
      // 旧实现把提示拼进 dynamicSystemTail → 本轮 searchPreDone=true 有提示、
      // 下轮 false 无提示 → tail 字节变化 → history 缓存在 tail 处断掉。
      // 改为 transient：只在当前调用末尾追加，不写入 conversationMessages →
      // tail 字节逐轮稳定。
      let pendingTransient: LLMMessage[] = [];
      if (searchPreDone) {
        pendingTransient.push({
          role: "system",
          content: `**Search has already been performed.** Skip searching and go directly to analysis or code execution.\n` +
            PromptRegistry.getInstance().format("search.already_completed", {}),
        });
      }
      const dynamicSystemTail = callerDynamicSystemTail || "";

      const sessionPDeps = getSessionPersistenceDeps(deps);

      // ── fix-2: 中断后孤儿 tool_call 清理 ──
      // 在每轮开始前检测并修复中断的 tool_call 序列，防止下一轮 LLM 调用返回 400。
      // 等价于 hermes-agent 的 close_interrupted_tool_sequence。
      // 注意：closeInterruptedToolSequence 在原数组上 in-place 修改，
      // 而 history 变量持有同一引用，因此修复后 history 自动包含合成消息。
      const closedCount = closeInterruptedToolSequenceFn(sessionPDeps, sessionId);
      if (closedCount > 0) {
        asyncLog(`[AgentModelExecutor] Recovered ${closedCount} interrupted tool_call(s) for session "${sessionId}"\n`);
      }

      // 压缩预算按「稳定主体 + 动态尾」全文估算（动态尾短小，误差可忽略，
      // 且比旧 fullSystemPrompt 少算了动态内容更准确）。
      if (needsCompactionFn(sessionPDeps, sessionId, stableSystemPrompt + dynamicSystemTail, deps.config.maxTokens)) {
        asyncLog(`[AgentModelExecutor] Auto-compaction triggered for session "${sessionId}"\n`);
        await compactConversationHistoryFn(sessionPDeps, sessionId);
        // R11 GAP-6：压缩边界前进读追踪 generation——压缩后每个 (path,offset,limit)
        // 的首次读回全文（摘要可能丢字节）；dedup 保留（未变文件继续 stub）。
        ReadTracker.getInstance().advanceGeneration(sessionId);
      }

      // ── TrajectoryCompressor: in-place 轨迹压缩（对标 Hermes trajectory_compressor.py）──
      // 与 CompactionManager（session-level，successor transcript）互补：
      // TrajectoryCompressor 做即时 in-place 压缩——保护头尾、摘要中间、原地替换。
      // 仅在 history 超过 token 预算且 session-level compaction 未触发时运行。
      // 摘要经 llmSummarizer 回调（同 CompactionManager 的 LLM 摘要路径）。
      //
      // ★ CE 路径时序说明：contextEngineResult 在 agent-model-executor.ts 中、
      //   tryCallLLM 之前装配，故 CE 路径本回合使用压缩前快照；压缩结果写回
      //   conversationHistory 后，下一回合 CE 装配读取到压缩后历史 → 延迟一回合生效。
      //   非 CE 路径（fallback）本回合即生效（history 局部引用同步更新）。
      //   压缩器内部 totalTokens<=targetMaxTokens 时 skippedUnderTarget 跳过，
      //   故 CE 路径本回合不会重复压缩已压缩内容。
      //
      // ★ P3 修复：gate 使用 conversationHistory 最新引用（compactConversationHistoryFn
      //   通过 set() 替换数组，局部 history 变量指向旧数组）；token 估算包含 tool_calls
      //   （与 compressor.estimateMessageTokens 一致，避免仅计 content 低估大工具调用）。
      if (history.length > 0 && sessionPDeps.llmSummarizer) {
        try {
          const gateHistory = deps.conversationHistory.get(sessionId) || history;
          // 粗略估算 history token（char/3 近似 + tool_calls JSON），超过预算才压缩
          const historyTokens = gateHistory.reduce(
            (sum, m) =>
              sum +
              Math.ceil((typeof m.content === "string" ? m.content.length : 0) / 3) +
              (m.tool_calls ? Math.ceil(JSON.stringify(m.tool_calls).length / 3) : 0),
            0
          );
          // ★ R29（C1）：trajectoryBudget 是**输入上下文**预算，不能用 maxTokens
          // （输出上限，常 4k/8k）当分母——此前 128k 窗口被压到 3.2k，
          // 每几轮就误触发 TrajectoryCompressor 把可恢复历史摘要成极小片段。
          // 与 agent-model-executor.effectiveCompactionTokenThreshold 同口径：
          // 窗口上限 - 输出预留，再取 80%（留 20% 给 system/skills/tail）。
          const trajectoryBudget = trajectoryBudgetTokens(deps.config);
          if (historyTokens > trajectoryBudget) {
            const { TrajectoryCompressor } = await import("./trajectory-compressor.js");
            const compressor = new TrajectoryCompressor({
              targetMaxTokens: trajectoryBudget,
              // ★ R42（hermes turn_context_compaction.py:202 / context_compressor.py:1995）：
              //   摘要目标按**上下文窗口**缩放（threshold × ratio），不是按输出上限。
              //   旧写法 `maxTokens × 0.02` 在 4k 输出上限下 = 81 tokens——摘要替换掉整段
              //   被压缩的轨迹，81 tokens 承载不了（文件路径/决策/待办全丢），下一轮又超额
              //   再压缩 → 反复劣化。这里取窗口预算的 6%，并保留 750 硬下限（= hermes 默认）。
              summaryTargetTokens: Math.max(750, Math.floor(trajectoryBudget * 0.06)),
            });
            const currentHistory = deps.conversationHistory.get(sessionId) || [];
            const { trajectory: compressedHistory, metrics } = await compressor.compress(
              currentHistory as Array<LLMMessage>,
              sessionPDeps.llmSummarizer
            );
            if (metrics.wasCompressed) {
              asyncLog(
                `[AgentModelExecutor] TrajectoryCompressor: ${metrics.turnsRemoved} turns removed, ` +
                `${metrics.tokensSaved} tokens saved (ratio ${(metrics.compressionRatio * 100).toFixed(1)}%), ` +
                `region [${metrics.turnsCompressedStartIdx}, ${metrics.turnsCompressedEndIdx}), ` +
                `summarization ${metrics.summarizationApiCalls} calls / ${metrics.summarizationErrors} errors\n`
              );
              // ★ P0-5：压缩结果写回 conversationHistory，保证下轮对已压缩内容再压缩产生相同结果
              deps.conversationHistory.set(sessionId, compressedHistory as Array<SessionHistoryEntry>);
              // 更新局部 history 引用
              (history as Array<SessionHistoryEntry>).length = 0;
              (history as Array<SessionHistoryEntry>).push(...compressedHistory as Array<SessionHistoryEntry>);
            }
          }
        } catch (err) {
          // 压缩失败不阻断主流程——回退到原始 history
          asyncLog(
            `[AgentModelExecutor] TrajectoryCompressor failed: ${err instanceof Error ? err.message : String(err)}\n`
          );
        }
      }

      // ── ContextEngine: use pre-assembled layered context when available ──
      // When ContextEngine has already assembled the context (with frozen/ephemeral
      // separation, bootstrap files, token-aware truncation), use its messages
      // instead of building them manually. This ensures consistent context management.
      //
      // ★ P0-7 布局（2026-11-02）：[sys_frozen, sys_ephemeral, sys_skills?, sys_tail?, ...history, user]
      // 易变内容（skills 段 + 动态尾）置于 history **之前**的固定位置。
      // 跨轮公共前缀 = frozen + ephemeral + skills + tail + 全部 history（追加式增长）
      // → provider 前缀缓存逐轮只 miss 新增的 user/assistant/tool 消息。
      // P0-5 曾把易变内容放在 history 之后，但每轮 skills/tail 从「history 前」位移到
      // 「history 后」，字节序列在 history 起点处分叉 → 每轮首调用前缀缓存击穿
      // （实测 4 轮探针：轮首 hit 94%→72%→34%、93%→71%、95%→33%，轮内恢复 99%）。
      // P0-7 改为固定前置：轮边界纯追加，hit 不再逐轮跌落。skills/tail 内容
      // 会话内高度稳定（实测 skills 哈希 4 轮不变、tail 3 轮不变），变化仅 ~每 4 轮
      // 一次（记忆刷新），代价远低于 P0-5 的逐轮位移。
      let messages: Array<LLMMessage>;
      if (deps.contextEngineResult) {
        // Use ContextEngine's pre-assembled messages (frozen system + truncated history +
        // current user message)
        // ★ P0 优化（建议2）：单次构造新数组完成「CE 消息拷贝 + 易变段插入」，
        //   替代原 map + 2×splice 的 3 次全量数组拷贝。
        //   实测（200条消息 × 50000 次）：75ms → 36ms，提速 52%。
        //   （flatMap 实测反而慢 180%，因展开开销大于 splice。）
        // P0-7：skills 段与动态尾插入**首条 system 之后、history 之前**（固定位置）。
        // CE messages[0] = frozen + ephemeral 合并体（applyAnthropicCacheControl
        // 稍后拆成两条），故插入点为 index 1。
        const ceMessages = deps.contextEngineResult.messages;
        const result: LLMMessage[] = [];
        if (ceMessages.length > 0) {
          result.push({ role: ceMessages[0].role, content: ceMessages[0].content } as LLMMessage);
          if (skillsMessage) result.push({ role: "system", content: skillsMessage } as LLMMessage);
          if (dynamicSystemTail) result.push({ role: "system", content: dynamicSystemTail } as LLMMessage);
          for (let i = 1; i < ceMessages.length; i++) {
            result.push({ role: ceMessages[i].role, content: ceMessages[i].content } as LLMMessage);
          }
        }
        messages = result;
        asyncLog(`[AgentModelExecutor] Using ContextEngine messages: ${messages.length} messages, ${deps.contextEngineResult.tokenEstimate} tokens\n`);
      } else {
        // Fallback: manual message assembly — ★ P0-7：易变内容前置，history 在后。
        // stableSystemPrompt 追加 ephemeralSuffix（时区/平台），与 CE 路径
        // messages[0] = frozen + ephemeral 结构一致，两路径切换不失效缓存。
        messages = [
          { role: "system", content: stableSystemPrompt + ephemeralSuffix },
          ...(skillsMessage ? [{ role: "system", content: skillsMessage }] : []),
          ...(dynamicSystemTail ? [{ role: "system", content: dynamicSystemTail }] : []),
          ...history,
        ];
      }

      // ── ContextPruning: trim large tool results and clear old ones ──
      // Apply context pruning to reduce token usage and prevent context overflow.
      // This is especially important for long conversations with many tool calls.
      //
      // ★ P0-5 幂等化：hard-clear 的 cutoffIndex 按位置滑动（idx < len-20），
      // 旧实现只修改本地 messages 副本、不写回 conversationHistory → 下一轮
      // 对未剪枝的原始 history 重新滑动 → history 内容逐轮变化 → 永久击穿
      // 前缀缓存。现改为剪枝结果**写回 conversationHistory**：下一轮对已剪枝
      // 内容再剪枝 → 再清空产生相同占位串（soft-trim 同理不再二次触发）→
      // 字节稳定，缓存前缀不再漂移。
      //
      // history 在 messages 中的切片边界（CE 路径 history 可能被 CE 截断为尾部）：
      // P0-7 布局 [sys, skills?, tail?, ...history, user?] 下 history 起点 =
      // 1 + volatileTailCount（跳过 system + 易变段）。
      const volatileTailCount = (skillsMessage ? 1 : 0) + (dynamicSystemTail ? 1 : 0);
      const historyStartIdx = 1 + volatileTailCount;
      const historyEndIdx = deps.contextEngineResult
        ? messages.length - 1 // CE: 末尾还有当前 user 消息
        : 1 + volatileTailCount + history.length;  // 非 CE: user 消息尚未 push

      // ── ToolOutputPruner: 3-pass 工具输出裁剪（对标 Hermes _prune_old_tool_results）──
      // Pass 1: 去重（MD5 哈希，保留最新一份）
      // Pass 2: 信息摘要（18+ 工具特定摘要模式）
      // Pass 3: 参数 JSON 截断（保持有效性）
      // 此前 ToolOutputPruner 已实现但零运行时调用（死代码），现接入活路径。
      // 与 ContextPruningManager 互补：Pruner 做结构化裁剪，Manager 做兜底 soft-trim/hard-clear。
      //
      // ★ P0-5 幂等化：裁剪结果写回 conversationHistory，保证下轮对已裁剪内容再裁剪
      //   产生相同结果（字节稳定，前缀缓存不漂移）。与 ContextPruningManager 写回逻辑一致。
      let pruneResult: {
        messages: Array<{
          role: string;
          content: string | unknown[] | null;
          tool_call_id?: string;
          tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
          name?: string;
        }>;
        stats: import("./tool-output-pruner").PruningStats;
      } | undefined;
      try {
        const pruner = getToolOutputPruner();
        const toolMessages: Array<{
          role: string;
          content: string | unknown[] | null;
          tool_call_id?: string;
          tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
          name?: string;
        }> = messages.map(m => ({
          role: m.role,
          content: typeof m.content === "string" ? m.content : (m.content as unknown[] | null),
          tool_call_id: m.tool_call_id,
          tool_calls: m.tool_calls as typeof toolMessages[0]["tool_calls"],
          name: m.name,
        }));
        // ★ R15（hermes context_compressor_prune 门控族）：
        // 1. turnStart（运行轮保护）：CE 路径末行 = 当前 user 行——其后一切受保护
        //    （hermes _keep_running_turn 最小对位：模型尚未消化的行不被 stub；
        //    fallback 路径当前 user 行尚未 push → -1，回退 keepRecentN 计数尾 +
        //    批次边界对齐——计数尾落在并行 tool 结果组中间时对齐到父 assistant 步骤）。
        // 2. minReclaimChars（min-reclaim 门）：省下的字符低于门时不产出改动
        //    （返回原对象 + 零 stats → 写回与请求体改写都跳过）——省 300 字符
        //    击穿前缀缓存无意义，缓存击穿应保持偶发（hermes 同参数：冷 16K tokens
        //    ≈ 64K chars / 热 4K tokens ≈ 16K chars；按空闲间隔 ≥5min 判冷）。
        const trackerGap = deps.idleCompactionTracker?.getIdleGapSeconds(sessionId);
        const coldCache = (trackerGap ?? 0) >= 300;
        const minReclaimChars = coldCache ? 64_000 : 16_000;
        const turnStart = deps.contextEngineResult ? messages.length - 1 : -1;
        pruneResult = pruner.prune(toolMessages, {
          // R12：被摘要的旧工具输出先归档（脱敏 + 长行切分），摘要末尾带回读路径。
          // 长任务后续需要早期测试输出时可直接 file_read，不必重跑命令。
          // ★ R15：归档失败 keep-whole——pruner 内部 fail-closed（原文保留不摘要）。
          archive: (content, toolName) =>
            writeToolSpill(deps.workspacePath, `pruned-${toolName || "tool"}`, content)?.path ?? null,
          turnStart,
          minReclaimChars,
        });
        if (pruneResult.stats.deduplicated > 0 || pruneResult.stats.summarized > 0 || pruneResult.stats.argsTruncated > 0) {
          // 有实际裁剪产出 → 解除该会话的 below-gate 去重标记（hermes：
          // 「Reclamation just ran: let a future lockout warn again」）。
          pruneBelowGateWarned.delete(sessionId);
        } else if (pruneResult.stats.belowGate) {
          // ★ R15（hermes #101889 回收 no-op 锁死诊断，_warn_reclamation_no_op 去重）：
          // 本轮有可裁剪候选但回收量不达 min-reclaim 门 → 跳过提交。上下文在膨胀
          // 而裁剪反复被挡的失效模式此前完全静默——按会话去重警告一次
          // （有实际产出时解除，再锁死再报），提示压缩是接管路径。
          if (!pruneBelowGateWarned.has(sessionId)) {
            pruneBelowGateWarned.add(sessionId);
            asyncLog(`[AgentModelExecutor] ToolOutputPruner below-gate: reclaim < ${minReclaimChars} chars (cold=${coldCache}) for session "${sessionId}" — skipping commit; context may keep growing until auto-compaction takes over (warned once per session)\n`);
          }
        }
        if (pruneResult.stats.deduplicated > 0 || pruneResult.stats.summarized > 0 || pruneResult.stats.argsTruncated > 0) {
          asyncLog(`[AgentModelExecutor] ToolOutputPruner: ${pruneResult.stats.deduplicated} deduped, ${pruneResult.stats.summarized} summarized, ${pruneResult.stats.argsTruncated} args truncated, saved ~${pruneResult.stats.prunedChars} chars\n`);
          // Apply pruned content back to messages
          messages = messages.map((orig, idx) => {
            const pruned = pruneResult!.messages[idx];
            if (!pruned) return orig;
            if (typeof orig.content === "string" && typeof pruned.content === "string" && pruned.content !== orig.content) {
              return { ...orig, content: pruned.content };
            }
            if (orig.tool_calls && pruned.tool_calls) {
              return { ...orig, tool_calls: pruned.tool_calls };
            }
            return orig;
          });

          // ★ P0-5：裁剪结果写回 conversationHistory（仅替换 history 切片内的条目）
          if (historyEndIdx > historyStartIdx) {
            const fullHistory = deps.conversationHistory.get(sessionId);
            // ★ 2026-12-22 审计修复：CE 装配后 history 可能被 compact /
            // 合成消息改变长度，此时切片偏移映射错位——写回会把裁剪内容
            // 落到错误条目。以 CE 装配时的长度快照校验，不一致则跳过本轮写回
            // （CE 重新装配时会用新快照再次触发）。
            const ceResult = deps.contextEngineResult;
            if (
              fullHistory && fullHistory.length > 0 &&
              !(ceResult && fullHistory.length !== ceResult.assemblyHistoryLength)
            ) {
              const sliceLen = historyEndIdx - historyStartIdx;
              const offset = ceResult ? Math.max(0, fullHistory.length - sliceLen) : 0;
              let changed = false;
              const updated: typeof fullHistory = fullHistory.map((entry, i) => {
                const j = i - offset;
                if (j >= 0 && j < sliceLen) {
                  const pruned = pruneResult!.messages[historyStartIdx + j];
                  if (
                    pruned &&
                    typeof entry.content === "string" &&
                    typeof pruned.content === "string" &&
                    pruned.content !== entry.content
                  ) {
                    changed = true;
                    return { ...entry, content: pruned.content };
                  }
                }
                return entry;
              });
              if (changed) {
                deps.conversationHistory.set(sessionId, updated);
              }
            }
          }
        }
      } catch {
        // best-effort — pruning failure should not break the LLM call
      }

      // ★ P0-5 短路：ToolOutputPruner 本轮无任何裁剪产出（stats 全 0）时，
//   其下游 ContextPruningManager 的输入与原 messages 逐字节一致。
//   ContextPruningManager.prune() 是纯函数（soft-trim 幂等、hard-clear 幂等），
//   上一轮若已对同内容做过 soft-trim/hard-clear，本轮再次执行也必然无产出。
//   因此 stats 全 0 → 跳过第二轮全量 map 拷贝 + 逐条比较，省 O(history) 分配。
//   注意：pruner stats 非 0 或 pruner 不存在时，仍无条件走第二轮（保守）。
const prunerNoop = !pruneResult || (
pruneResult.stats.deduplicated === 0 &&
pruneResult.stats.summarized === 0 &&
pruneResult.stats.argsTruncated === 0
);
if (deps.contextPruningManager && !prunerNoop) {
        // Cast to expected type — prune() only modifies string content (tool results)
        const pruningInput = messages.map(m => ({
          role: m.role,
          content: typeof m.content === "string" ? m.content : "",
          tool_calls: m.tool_calls,
        }));
        const pruningResult = deps.contextPruningManager.prune(pruningInput);
        if (pruningResult.stats.softTrimmed > 0 || pruningResult.stats.hardCleared > 0) {
          asyncLog(`[AgentModelExecutor] ContextPruning applied: ${pruningResult.stats.softTrimmed} soft trimmed, ${pruningResult.stats.hardCleared} hard cleared, saved ~${pruningResult.stats.charsSaved} chars\n`);
          // Apply pruned content back to original messages
          messages = messages.map((orig, idx) => {
            const pruned = pruningResult.prunedMessages[idx];
            if (pruned && typeof orig.content === "string" && typeof pruned.content === "string" && pruned.content !== orig.content) {
              return { ...orig, content: pruned.content };
            }
            return orig;
          });

          // ★ P0-5：剪枝结果写回 conversationHistory（仅替换 history 切片内的条目）。
          if (historyEndIdx > historyStartIdx) {
            const fullHistory = deps.conversationHistory.get(sessionId);
            // ★ 2026-12-22 审计修复：同第一处写回——CE 装配后 history 长度
            // 若已变化（compact/合成消息），偏移映射错位，跳过本轮写回。
            const ceResult2 = deps.contextEngineResult;
            if (
              fullHistory && fullHistory.length > 0 &&
              !(ceResult2 && fullHistory.length !== ceResult2.assemblyHistoryLength)
            ) {
              const sliceLen = historyEndIdx - historyStartIdx;
              // CE 截断保留 history 尾部 → 切片对应 fullHistory 的后缀；
              // 非 CE 路径切片即完整 history（offset=0）。
              const offset = ceResult2 ? Math.max(0, fullHistory.length - sliceLen) : 0;
              let changed = false;
              const updated: typeof fullHistory = fullHistory.map((entry, i) => {
                const j = i - offset;
                if (j >= 0 && j < sliceLen) {
                  const pruned = pruningResult.prunedMessages[historyStartIdx + j];
                  if (
                    pruned &&
                    typeof entry.content === "string" &&
                    typeof pruned.content === "string" &&
                    pruned.content !== entry.content
                  ) {
                    changed = true;
                    return { ...entry, content: pruned.content };
                  }
                }
                return entry;
              });
              if (changed) {
                deps.conversationHistory.set(sessionId, updated);
              }
            }
          }
        }
      }

      // ── User message length guard ──
      // ★ R41（hermes ad6fa4e362 同源）：旧实现把用户消息硬切到 4000 字符，
      //   而 HTTP 入口（/api/chat）接受 32K 并在超限时显式 413——请求已被接受、
      //   模型却只看到前 4KB，CE 已组装的完整 currentTask 也被截断串覆盖，
      //   搜索增强注入的「请基于搜索结果回答」指令块整段丢失。现在 4000 硬切
      //   取消：长度边界只由入口契约（32K 显式 413）与 CE token 预算决定。
      //   这里仅保留一个远高于任何入口上限的内存防护（头尾保留 + 省略计数）。
      const MAX_USER_MESSAGE_LEN = 200_000;
      let effectiveMessage = message;

      // XSS sanitization is now handled by InputPipeline's createXssSanitizeStage()
      // No need to duplicate the logic here.

      if (effectiveMessage.length > MAX_USER_MESSAGE_LEN) {
        const headLen = Math.floor(MAX_USER_MESSAGE_LEN / 2);
        const tailLen = MAX_USER_MESSAGE_LEN - headLen;
        const omitted = effectiveMessage.length - MAX_USER_MESSAGE_LEN;
        effectiveMessage = effectiveMessage.slice(0, headLen) +
          `\n\n[系统提示：原始消息 ${message.length} 字符，中间 ${omitted} 字符已省略（保留首尾）]...\n\n` +
          effectiveMessage.slice(effectiveMessage.length - tailLen);
        asyncLog(`[AgentModelExecutor] User message head/tail-truncated for session "${sessionId}" (${message.length} chars)\n`);
      }

      // Build user message — use multimodal format when images are attached.
      // ★ P2-1 修复（会话审计 2026-10-17）：CE 分支下当前 user 消息**由
      // ContextEngine 已追加**（assembleContext 末尾 push currentTask，且
      // executor 传 currentTask 与 message 同源），此处**不再**二次追加——
      // 旧逻辑导致当前用户消息在请求里出现两次（CE 原文一份 + 本处一份）。
      // 仅 CE 分支的例外：多模态附件（image/audio/pdf parts）CE 不感知
      // （它只拼字符串 currentTask），需把 CE 追加的最后一条 user 消息
      // **替换**为 parts 版本，附件字节不丢。
      const imageAtts = attachments?.filter(a => a.type.startsWith("image/") && a.data?.startsWith("data:")) ?? [];
      const audioAtts = attachments?.filter(a => a.type.startsWith("audio/") && a.data?.startsWith("data:")) ?? [];
      const pdfAtts = attachments?.filter(a => (a.type === "application/pdf" || a.name?.toLowerCase().endsWith(".pdf")) && a.data?.startsWith("data:")) ?? [];
      const hasMultimodal = imageAtts.length > 0 || audioAtts.length > 0 || pdfAtts.length > 0;
      const buildMultimodalParts = (): ChatContent[] => {
        const contentParts: ChatContent[] = [];
        if (effectiveMessage) {
          contentParts.push({ type: "text", text: effectiveMessage });
        }
        // Images: pass through as image_url (data URI). All three providers
        // accept either a URL or a base64 data URI; the data URI carries its
        // own MIME in the prefix (e.g. "data:image/png;base64,..."), so the
        // provider-side MIME hardcoding is no longer needed.
        for (const img of imageAtts) {
          contentParts.push({
            type: "image_url",
            image_url: { url: img.data!, detail: "auto" },
          });
        }
        // Audio: parse format from MIME (e.g. "audio/wav" → "wav").
        // OpenAI GPT-4o supports wav/mp3/flac/ogg as input_audio content parts.
        const ALLOWED_AUDIO = new Set(["wav", "mp3", "flac", "ogg"]);
        for (const aud of audioAtts) {
          const fmt = aud.type.split("/")[1];
          if (!fmt || !ALLOWED_AUDIO.has(fmt)) continue;
          const base64 = stripDataUriPrefix(aud.data!);
          if (!base64) continue;
          contentParts.push({ type: "input_audio", input_audio: { data: base64, format: fmt as "wav" | "mp3" | "flac" | "ogg" } });
        }
        // PDF / documents: Anthropic accepts `document` content parts with
        // base64 source. OpenAI accepts file_id (we'd need to upload first —
        // for now, pass through and let the provider adapter handle/ignore).
        for (const pdf of pdfAtts) {
          const base64 = stripDataUriPrefix(pdf.data!);
          if (!base64) continue;
          contentParts.push({
            type: "file",
            file: { data: base64, mimeType: "application/pdf", filename: pdf.name },
          });
        }
        return contentParts;
        };
        if (!deps.contextEngineResult) {
          // 非 CE 分支：手动追加当前 user 消息
          if (hasMultimodal) {
            messages.push({ role: "user", content: buildMultimodalParts() });
          } else {
            messages.push({ role: "user", content: effectiveMessage });
          }
        } else if (hasMultimodal && effectiveMessage) {
          // CE 分支：把 CE 已追加的最后一条 user 消息替换为多模态 parts 版本。
          // effectiveMessage 非空是守卫：CE 的 assembleContext 仅在
          // currentTask 非空时 push 末尾 user 消息，此时 messages 最后一条
          // user 必是 currentTask；空 message 时最后一条 user 是 history，
          // 不可误替换。
          const parts = buildMultimodalParts();
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i].role === "user") {
              messages[i] = { role: "user", content: parts };
              break;
            }
          }
        } else if (!hasMultimodal && effectiveMessage) {
          // CE 分支（纯文本）：把 CE 追加的 currentTask（executor 的
          // effectiveMessage）**替换**为本处 effectiveMessage（= 传入 message
          // 即 finalEnhancedMessage，含搜索/新闻上下文增强，与 CE 侧不同串）——
          // 去重（旧逻辑两条 user 消息）且不丢增强内容（直接跳过会丢失）。
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i].role === "user") {
              messages[i] = { role: "user", content: effectiveMessage };
              break;
            }
          }
        }

      // ★ P0-2：会话级工具组单调并集（旧：按当前消息激活，逐轮漂移破坏
      // provider 缓存前缀；现：只增不减，稳态下 tools JSON 字节恒定）。
      // 首消息 / 无 base 时保持 fresh-session 语义（与旧行为字节一致）。
      // ★ 2026-11-04：关键词激活用 rawMessage（用户原始输入），不用增强后的 message。
      //   后者含搜索注入内容（最多 60K 字符），任意网页文本可能触发无关工具组
      //   （如抓取页面含"浏览器/截图" → 激活 19 个浏览器工具），导致跨会话
      //   工具数无意义波动。与创造性任务检测（4540 行）策略一致。
      const baseTools = sessionId ? deps.toolGroupStore?.get(sessionId) : undefined;
      const activeOut: { activeTools?: Set<string> } = {};
      // R28：会话所属 agent 的策略在 tools[] 装配与执行期共用同一解析器；
      // 按 sessionId 动态解析，不钉死在 deps 缓存构建时刻。
      const policyAgentId = deps.agentIdForSession?.(sessionId) ?? "default";
      const toolPolicyAllowed = (toolName: string): boolean => {
        if (!deps.isToolAllowedForAgent) return true;
        try {
          return deps.isToolAllowedForAgent(policyAgentId, toolName);
        } catch {
          return false; // fail-closed：策略求值异常时不得下发
        }
      };
      let tools = buildOpenAITools(deps.registeredTools, rawMessage, deps.checkFnEvaluator, baseTools, activeOut, toolPolicyAllowed);
      if (sessionId && deps.toolGroupStore && activeOut.activeTools) {
        deps.toolGroupStore.set(sessionId, activeOut.activeTools);
      }

      // ★ R27（Hermes DELEGATE_BLOCKED_TOOLS 对齐）：子代理会话（subsession_*）
      // 拿不到 delegate_task/clarify/memory/scheduler/kanban/process_manage——
      // 深度门禁（delegate-engine canDelegate）此前只是最后防线，工具定义（含
      // 描述与 list/steer/stop 控制面）对子代理可见，模型会「相信」还能再派生
      // 或接管兄弟子代理。过滤只作用于本轮 tools 段（tools 在请求体末尾），
      // 不触碰 messages 前缀 → 缓存安全。
      // 幂等性：delegate_task/clarify/process_manage 不在任何 TOOL_GROUPS 组里；
      // memory/scheduler/kanban 是关键词激活组（memory→memory组 / scheduler→scheduler组 /
      // kanban→kanban组），子会话首消息的关键词激活可能把这三个名字写进单调并集，
      // 但过滤每轮都在 buildOpenAITools 返回后跑，被拒工具永远进不了发给 LLM 的
      // tools 段，并集里的残留名字无实际效果（工具仍被屏蔽，缓存前缀稳定）。
      if (sessionId && sessionId.startsWith("subsession_")) {
        tools = tools.filter((t) => !SUBAGENT_BLOCKED_TOOLS.has(t.function.name));
      }

      // ★ 2026-10-26 核心修复：创造性任务（API 设计/PRD/商业计划书/技术文档/短篇小说/方案/指南）
      //   在首次 LLM 调用时移除所有工具，强制模型直接在回复中输出完整内容。
      //   实测 agnes-3.0-flash 对这类任务会先 shell_exec 查文件→file_read 读文件→
      //   file_write 写文件→checkpoint / restore，5-9 轮 × 15-61s = 远超超时。
      //   移除工具后模型只能凭自身知识输出，1 轮即可完成。
      //   副作用：模型无法创建文件——但创造性任务的用户诉求是"在聊天中阅读回复"，不是下载文件。
      //   ★ 2026-10-26 二次修复：移除 hasActionIntent 检查——auto-continuation 消息
      //   包含"分析"等 action 关键词会误判为 action task，导致 creative 检测失效。
      //   creative pattern 本身足够具体（PRD/商业计划书/RESTful API 等），不会误匹配 action task。
      // ★ 2026-10-27 修复：只看「当前消息 + 上一条 user 消息」。旧实现用
      //   historyMsgs.some(...) 扫描**全部**历史，一旦会话里出现过创造性任务，
      //   之后每一轮（包括用户转而要求写代码/跑测试）都会把 tools 置空，
      //   模型彻底失去工具能力——这是持久性误伤。只看上一条 user 消息即可
      //   覆盖「继续/是的请继续」这类跟进，又不会跨任务粘连。
      const historyMsgs = deps.conversationHistory.get(sessionId) || [];
      // 上一条 user 消息（不含本轮：本轮 message 单独判断）
      const prevUserIdx = lastIndexOfRole(historyMsgs, "user");
      const prevUserMsg = prevUserIdx >= 0 ? historyMsgs[prevUserIdx] : undefined;
      // 创造性判定用 rawMessage（用户原始输入），不用增强后的 message——后者含
      // 注入的 Tavily 搜索上下文，其中常见的 "RESTful API"/"技术文档"/"设计 API"
      // 会让 kanban/scheduler 等工具任务被误判为创造性 → 工具全禁 → 模型无法执行
      // （实测 Task 9 kanban 因此失败）。
      // ★ 2026-10-28 修复（v5 Task 4/5 事故）：用户明确要求把交付物写入指定
      //   路径时（"把设计文档写入 /tmp/v5-billing/…"），创造性禁用工具会让
      //   模型无法 file_write 落盘——文档只贴在聊天里、文件始终不存在（磁盘
      //   核验追加了更正脚注，但工具已被禁用、续跑指令也无工具可用，3 轮空转
      //   后循环保护退出）。识别到写文件请求时不判为创造性任务，保留工具能力。
      // ★ 2026-11-09（v10 Task 4）：判定逻辑抽到导出的 judgeCreativeTask /
      //   looksLikeWritePathRequest（单一真相，可单测）——旧内联实现两次线上
      //   误杀（v5 Task 4/5 动词组漏「保存」；v10 Task 4 漏裸「写」）。
      const hasWritePathRequest = looksLikeWritePathRequest(rawMessage);
      const prevHasWritePathRequest =
        prevUserMsg && typeof prevUserMsg.content === "string" && looksLikeWritePathRequest(prevUserMsg.content);
      const isCreativeTask = !hasWritePathRequest && !prevHasWritePathRequest &&
        judgeCreativeTask(rawMessage, prevUserMsg && typeof prevUserMsg.content === "string" ? prevUserMsg.content : undefined);
      if (isCreativeTask && tools.length > 0) {
        asyncLog(`[AgentModelExecutor] Creative task detected — tools disabled (${tools.length}→0), forcing direct response in 1 round\n`);
        tools = [];
        // ★ 2026-10-27：此处保留 `tools = []`（与上面 nudge 路径的「保留 tools +
        //   tool_choice:none」相反）是**有意的**。tools 在请求体末尾，置空只丢掉
        //   tools 段本身的缓存、不影响 messages 前缀；而创造性任务**设计上只跑 1 轮**，
        //   这个代价只付一次。换回来的是硬保证——模型手里没有任何工具，不可能先
        //   shell_exec 查文件再 file_write 写文件。若改用 tool_choice:"none"，部分
        //   网关会无视该指令（见 toolCallsNoneRefusals），模型仍发起工具调用 →
        //   5-9 轮 × 15-61s 超时，正是本修复要消灭的问题。用 1 轮的 tools 段缓存
        //   换掉 5-9 轮超时风险，划算。
      }

      // 工具结果中间件默认转换（脱敏）——只注册一次。
      ensureDefaultToolResultTransforms();

      // ── SchemaSanitizer：按 provider 方言清洗工具 JSON Schema ──
      // 接线前该类只有定义与 stats 占位端点，从未进入真实请求体。放在
      // buildOpenAITools 之后、请求构造之前：清洗只作用于本轮 tools 段，
      // 不触碰 messages 前缀，因此不破坏 prompt cache（tools 在请求体末尾）。
      if (tools.length > 0) {
        const backend = resolveSchemaBackend(providers[0]);
        try {
          const sanitized = sanitizeToolSchemas(tools as never, { backend });
          if (sanitized.length > 0) tools = sanitized as typeof tools;
        } catch (schemaErr) {
          process.stderr.write(
            `[LLMCaller] SchemaSanitizer failed (backend=${backend}); using raw schemas: ${schemaErr instanceof Error ? schemaErr.message : String(schemaErr)}\n`,
          );
        }
      }

      // ★ P0-4 缓存稳定化（2026-10-26）：searchPreDone 不再移除搜索工具。
      // ★ 2026-10-27 更正：tools **不是**前缀第一段。请求体 key 的插入序是
      //   model → messages → max_tokens → … → (system) → tools → tool_choice，
      //   `JSON.stringify(body)` 按插入序序列化，tools 因此落在整个请求的**末尾**。
      //   置空 tools 只会让缓存在 tools 段处分叉（丢掉 tools 段自身的命中），
      //   并不影响 messages 前缀——含 20.8K 冻结系统提示——的命中。
      //   这里保留工具的真正原因是**能力**而非缓存：移除后模型无法再发起任何
      //   合法搜索。改为依赖 system prompt 中的 "Search has already been
      //   performed" 提示引导模型跳过搜索。
      if (searchPreDone) {
        asyncLog(`[AgentModelExecutor] Search pre-done: keeping all tools for cache stability (${tools.length} tools)\n`);
      }

      // 意图判定用 rawMessage：增强消息里的搜索上下文会污染「动作意图」
      // （注入文本含「如何/是否」直接命中排除词），v25 Task 2 实证。
      const isAction = hasActionIntentFn(rawMessage);

      let conversationMessages = [...messages];
      // ★ v34 T4：接上一个 provider 中途失败时留下的进展（tool_calls + tool 结果）。
      //   history 只在回合末写回（见下方 conversationHistory.set），因此换 provider
      //   时若只读 history，前面的工具进展会整段消失（probe：p2 只收到
      //   [system, user]，无任何 tool 消息）。这里把接力段追加在 user 消息之后，
      //   保持 OpenAI 消息序列合法（assistant.tool_calls 紧跟对应 tool 结果）。
      if (failoverCarry.length > 0) {
        conversationMessages.push(...failoverCarry);
        asyncLog(
          `[AgentModelExecutor] Carrying ${failoverCarry.length} mid-turn message(s) from previous provider into "${provider.name}"\n`,
        );
      }
      // ★ P0-8：transient 消息不持久化到 history。
      // nudge/warning/directive 等 mid-history 消息如果 push 到 conversationMessages，
      // 其内容变化（round count/file paths/trigger reasons）会击穿前缀缓存，
      // 影响后续所有调用。改为 transient 注入：只在当前 LLM 调用的消息数组末尾
      // 追加，不写入 conversationMessages → 下一轮 history 保持纯追加式增长。
      // （pendingTransient 已在上方声明，searchPreDone 提示也走同一通道）

      // ★ P0-7：记录 volatile 区域起始索引。布局 [sys, skills?, tail?, ...history, user]
      // 下易变 system 消息固定在 index 1-2，volatileStartIdx = 1（有任一易变段时）。
      deps.volatileSystemStartIdx = skillsMessage || dynamicSystemTail ? 1 : -1;

      // ★ 2026-10-26 修复：创造性任务的模型首次响应太短（589 chars），
      //   触发 auto-continuation 额外轮次（+106s），总时间超 300s。
      //   在 conversationMessages 中插入独立的 system 指令，比 system prompt 中的
      //   bullet point 更醒目——模型对紧邻 user message 的 system 指令响应更好。
      // ★ P0-5：指令插入位置从 index 1（frozen 与 history 之间，会毒化 history
      //   缓存前缀）改为**当前 user 消息之前**（history + skills + tail 之后）。
      if (isCreativeTask) {
        const pos = lastIndexOfRole(conversationMessages, "user");
        conversationMessages.splice(pos >= 0 ? pos : conversationMessages.length, 0, {
          role: "system",
          content: "[最高优先级系统指令] 这是一个创造性/设计/写作任务。你必须在本轮回复中直接输出完整的创造性内容（API 设计/PRD/商业计划书/技术文档等），覆盖用户要求的所有要点。不要调用任何工具、不要创建文件、不要搜索文件、不要恢复检查点、不要使用 sequential_thinking。你的语言能力本身就是完成这类任务的最佳工具。直接输出完整内容，不要分轮输出，不要以'接下来我会…'结尾。",
        });
      }

      // ★ P0-5：Anthropic 原生路径一次性合并 volatile system 消息（skills 段 /
      // 动态尾 / 创造性指令）进最后一条 user 消息。原因：convertMessagesToAnthropic
      // 会把全部 system 消息提升进顶层 system 参数，而 Anthropic 缓存流 =
      // system + messages 连续前缀——逐轮变化的 system 参数字节会毒化其后的
      // history 缓存。合并后 system 参数 = frozen + ephemeral（会话内字节稳定）
      // → history 可进缓存。
      // 在此处（轮循环之前）一次性完成：轮内 budget warning 等后续 push 的
      // user 消息不受影响（合并目标在它们之前）。
      if (providers.some((p) => p.provider === "anthropic")) {
        conversationMessages = mergeVolatileSystemIntoUser(
          conversationMessages,
          deps.volatileSystemStartIdx ?? 0,
        );
      }

      let finalReply = "";
      // 最后一条**文本**回复所在的轮次（空 content 的工具轮不更新）。
      // 用于轮次预算耗尽时判断 finalReply 是否已经过期（v15 Task 3 实测：
      // 模型在 0 轮说了句「现在写产物」，之后 20+ 轮全是工具调用，预算耗尽
      // 后把 0 轮那句当成最终回复发给用户）。
      let finalReplyRound = -1;
      // 本 provider 的「轮内进展」起点：从该下标之后的消息（assistant
      // tool_calls + tool 结果）才是可以接力给下一个 provider 的成果。
      // 压缩重建会整体替换 conversationMessages，重建处需同步重置。
      // liveMessages 指向同一数组（catch 路径按它取接力段）。
      carryBaseIdx = conversationMessages.length;
      liveMessages = conversationMessages;
      let lastPromptTokens = 0;
      let skillFallbackResult: string | null = null;
      // 本回合**真正执行过**搜索类工具（区别于「尝试调用」）：
      // 用于决定是否注入 "Do NOT search again" 提示，避免给失败调用也加噪音。
      let actualSearchExecuted = false;
      // 本回合「执行了但返回失败」的工具，用于完成声明对账（声明见 provider 循环外）
      // 本回合「执行了但返回空/零结果」的工具 —— 用于识别凭空编造的数据报告
      const emptyResultTools: Array<{ name: string; field: string }> = [];
      // 本回合真实执行过的工具（含参数），用于 transcript 持久化
      const executedToolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
      // 本回合真实执行过的**变更类**工具（文件写类）—— 完成声明对账的写操作证据
      const WRITE_EVIDENCE_TOOLS = new Set(["file_write", "file_delete", "scheduler"]);
      // ★ 2026-12-08（R25 定时任务压测实证）：scheduler（create/update/execute）
      //   是**状态变更类**工具——「已创建定时任务」的完成声明由它承接。此前
      //   白名单只认 file_write/file_delete，模型用 scheduler 创建任务后汇报
      //   「任务已创建 ✅」被 write_claimed_not_executed 误判为未执行写操作 →
      //   自动续跑 3 轮 + 403 熔断 + 末轮追加「⚠️ 任务未完成」假脚注（3 场景全复现）。
      //   对账语义是「有没有真正执行过变更类工具」，文件写入只是其中一类证据。
      // ★ 2026-10-27 修复：shell_exec 写入检测——当 shell 命令包含写入模式
      //   （echo >, printf >, cat >, tee, >> 等）时，视为写操作证据。
      //   实测 Task 10 声称"报告用 shell 写入"但最后一条 shell_exec 是 grep，
      //   无写入命令，文件不存在。将 shell_exec 写入纳入 writeOps 后，
      //   若 agent 声称已写入但 shell 命令不含写入模式，writeOps 为空，
      //   write_claimed_not_executed 检查可捕获虚假完成声明。
      const writeOps = (): Array<{ name: string; args: string }> =>
        executedToolCalls
          .filter((c) => {
            if (WRITE_EVIDENCE_TOOLS.has(c.name)) return true;
            // shell_exec：检查命令是否包含写入模式
            if (c.name === "shell_exec") {
              const cmd = String(c.arguments?.command ?? c.arguments?.cmd ?? "");
              return hasShellWriteCommand(cmd);
            }
            return false;
          })
          .map((c) => ({ name: c.name, args: JSON.stringify(c.arguments).slice(0, 200) }));
      // 自动续跑计数：模型"该继续却停下来问人"时回灌指令让其继续的轮数
      let autoContinueCount = 0;
      // ★ hermes 对齐 R10：length 截断续写计数（checkTruncation 的
      //   lengthContinueRetries 输入；上限 4 与 hermes turn_truncation 一致）
      let lengthContinueCount = 0;
      // 验证门 nudge 计数：模型在变更文件后未验证就声称完成时，回灌验证指令的轮数
      let verificationNudgeCount = 0;
      // R11 GAP-8：延迟语法裁决 nudge 计数（防死循环，同 testRedGate 模式上限 2）
      let lateVerdictNudgeCount = 0;
      // ★ 2026-11-19（v18 Task 1）测试红门：nudge 计数 + 已处理命令集合。
      //   同一条失败命令只 nudge 一次（模型修完后再次跑测试是新命令/或成功），
      //   防止「测试红 → nudge → 模型不修 → 再 nudge」的无限循环。
      let testRedGateNudgeCount = 0;
      const testRedGateHandledCommands = new Set<string>();
      // 2026-10-25 P2：Kanban worker 终止门计数（对标 hermes kanban_stop.py）
      let kanbanStopNudgeCount = 0;
      // 思考轨迹实例见 provider 循环外（跨 failover 复用同一份）
      // 续跑前的回复备份：若续跑后模型产不出新内容，用备份兜底，避免返回空回复
      let lastReplyBackup = "";
      // ★ 2026-10-27 循环守卫：记录上一次 yield 回复的内容，若模型在收到
      //   续跑指令后再次 yield 且内容高度相似（>80% 重叠），说明模型陷入了
      //   "yield → nudge → 同样的 yield" 循环，不再续跑，避免 token 耗尽。
      let lastYieldReply = "";
      // 验证门暂存回复：验证门触发时，模型已产出但被搁置的最终回复。
      // 若验证门续跑后预算耗尽，用此备份兜底（借鉴 hermes-agent
      // _pending_verification_response 的保留语义）。
      let pendingVerificationReply = "";
      // Turn 退出原因追踪（对标 Hermes turn_finalizer._explain_abnormal_exit）：
      // 在循环 break 时设置，供终末安全网的异常退出说明器使用。
      // 正常完成时保持空字符串（"" = 正常退出，不追加说明）。
      let turnExitReason = "";

      // ── IterationBudget integration ──
      // When available, use the Hermes-style budget system instead of the
      // simple round counter. The budget supports consume/refund and Grace Call.
      const budget = deps.iterationBudget;

      // fix-4: 重置流式恢复重试计数器（每次 chat() 调用重置，防止跨会话累积）
      getStreamingRecoveryManager().resetTurn();
      // 重置错误恢复执行器的 turn 状态（一次性守卫：每 turn 重置 executedActions + retryCount）
      getErrorRecoveryExecutor().resetTurn();

      // R1-3: 工具循环检测器（每个 chat() 调用一个实例）
      const toolLoopDetector = new ToolCallLoopDetector();
      // 验证证据账本（hermes verification_evidence「编辑失效」语义）：
      // 记录每次验证覆盖的路径，之后再编辑这些路径即判失效，
      // 让验证门区分「从未验证」与「验证过但已被改动」，只对失效路径
      // 要求定向复验。
      const evidenceStore = getVerificationEvidenceStore(sessionId);
      // 本 turn 起点：收尾的验证红灯 footer 只看本 turn 的失败事件，
      // 避免同一 session 上一轮遗留的失败污染本轮（账本跨 turn 保留）。
      const turnStartedAt = Date.now();
      let toolLoopWarnedThisTurn = false;
      // 工具循环阻断标志：由 executeSingleToolCall 内部检测设置，外部循环检查并 break
      let toolLoopHaltFlag = false;
      let toolLoopHaltMsg = "";
      let toolLoopHaltDet = "";

      // ★ P0-4：运行时缓存稳定性评估——每轮 API 调用前检查 request prefix
      // 是否与上次一致。检测到 anti-pattern（tools 抖动 / system 漂移 /
      // message 顺序变更）时输出诊断日志，帮助定位缓存命中率低的根因。
      if (deps.promptCacheStability && providers.length > 0) {
        try {
          const firstProvider = providers[0];
          const providerName = String(firstProvider.provider || "");
          const providerType = (providerName === "anthropic" ? "anthropic" :
            providerName === "openai" ? "openai" :
            providerName === "google" ? "google" : "unknown") as
            import("./prompt-cache-stability").CacheProvider;
          const stabilityResult = deps.promptCacheStability.evaluate({
            provider: providerType,
            model: firstProvider.model || "unknown",
            systemPrompt,
            tools: tools.map(t => ({ name: t.function.name, description: t.function.description })),
            messages: conversationMessages,
          });
          if (!stabilityResult.isStable && stabilityResult.brokenReason) {
            asyncLog(
              `[AgentModelExecutor] ⚠️ Cache stability: UNSTABLE at message ${stabilityResult.brokenAt} — ${stabilityResult.brokenReason}\n` +
              `  stablePrefix: ${stabilityResult.stablePrefixLength} msgs, hit tokens: ${stabilityResult.estimatedCacheHitTokens}, miss tokens: ${stabilityResult.estimatedCacheMissTokens}\n`
            );
          }
          // ★ P0-5：命中率摘要——每 10 次评估输出一行（stable 比例 + top brokenReasons），
          // 让 96% 目标可实时观察（无需等 WebUI 聚合）。
          stabilityEvalCount++;
          if (stabilityEvalCount % 10 === 0) {
            const hitRate = deps.promptCacheStability!.getHitRate();
            const history = deps.promptCacheStability!.getHistory(50);
            const broken = history.filter((h) => !h.isStable && h.brokenReason);
            const reasonCounts = new Map<string, number>();
            for (const h of broken) {
              const key = h.brokenReason || "unknown";
              reasonCounts.set(key, (reasonCounts.get(key) ?? 0) + 1);
            }
            const topReasons = [...reasonCounts.entries()]
              .sort((a, b) => b[1] - a[1])
              .slice(0, 3)
              .map(([r, c]) => `${r}(${c})`)
              .join(", ") || "无";
            asyncLog(
              `[AgentModelExecutor] Cache hit rate: ${(hitRate * 100).toFixed(1)}% (${history.length - broken.length}/${history.length} stable, last 50 evals), top broken: ${topReasons}\n`
            );
          }
          // ★ P0-5：CacheTracer token 加权命中率摘要（provider usage 真值，
          // cache_read_input_tokens / (hit + miss)）。每 10 次评估输出一行。
          if (deps.cacheTracer && deps.cacheTracer.size() > 0) {
            const traceStats = deps.cacheTracer.stats();
            const totalTokens = traceStats.totalCacheHitTokens + traceStats.totalCacheMissTokens;
            if (totalTokens > 0) {
              asyncLog(
                `[AgentModelExecutor] Cache trace (token-weighted): ${(traceStats.overallHitRate * 100).toFixed(1)}% ` +
                `(${traceStats.totalCacheHitTokens}/${totalTokens} tokens hit, ${traceStats.totalRequests} requests), ` +
                `cost saved ~$${traceStats.totalEstimatedCostSaved.toFixed(4)}, latency saved ~${traceStats.totalEstimatedLatencySavedMs}ms\n`
              );
            }
          }
        } catch { /* best-effort — stability analysis must never block LLM calls */ }
      }

      // ★ 2026-11-04 修复：调查循环检测器。
      // 根因：用户说「好的，开始实现P0/P1」后，模型连续 10 轮只做只读调查
      // （file_read / shell_exec grep / code_search），从未调用编辑工具，
      // 烧掉 918K tokens 后仅产出 40 字符。系统无任何机制提醒模型「该动手了」。
      // 修复：连续 ≥3 轮只读工具（无 file_write/apply_patch/file_delete）且
      // 用户消息含「实现/修复/写代码/修改/edit/implement/fix」意图时，注入 transient
      // nudge 提醒模型使用编辑工具实际改动代码。
      const EDIT_TOOLS = new Set([
        "file_write", "file_delete", "apply_patch", "write_file", "edit_file",
      ]);
      // HOUSEKEEPING_TOOLS（对标 Hermes turn_tool_round.housekeeping）：
      // 只读维护类工具——正常工作流程中预期使用，不计入"进度"但也不触发
      // 调查循环 nudge（除非连续 ≥3 轮且用户有实现意图）。
      const HOUSEKEEPING_TOOLS = new Set([
        "file_read", "file_list", "code_search", "memory_retrieve",
        "web_search", "web_fetch", "skill_list", "skill_view", "skill_manage",
        "sequential_thinking", "assess_coding_capability",
      ]);
      let consecutiveReadOnlyRounds = 0;
      // Run-budget wrap-up notice 是否已注入（每 turn 只注入一次）
      let wrapUpNoticeInjected = false;
      // 末轮续跑宽限是否已用（v28 Task 7：末轮说「继续我就接着执行」时无人续跑）
      let finalRoundContinuationGranted = false;
      // 工具循环实际上限：execute_code 退款按轮延长（见 extendRoundLimitForRefund）。
      let roundLimit = maxToolRounds;

      for (let round = 0; round < roundLimit; round++) {
        // ── End-to-end cancellation: stop dispatching new rounds when aborted ──
        // In-flight fetches are already cancelled via the abort signal wired into
        // callLLMOnce. Here we short-circuit the loop to return the best reply
        // accumulated so far (or a cancellation notice if nothing was produced).
        if (deps.abortSignal?.aborted) {
          asyncLog(`[AgentModelExecutor] Abort signal received at round ${round} — stopping LLM loop for session "${sessionId}"\n`);
          if (finalReply) break;
          return {
            reply: "⏹️ 操作已取消。",
            tokensUsed: totalTokensUsed,
            duration: Date.now() - startTime,
            permissionRequests: pendingPermissions,
            toolsExecuted: anyToolExecuted,
            files: createdFiles,
            thinkingTrace: trace.isEmpty ? undefined : trace.toJSON(),
          };
        }

        // ── IterationBudget: check if budget allows this iteration ──
        if (budget) {
          if (budget.isExhausted) {
            // Budget exhausted — try Grace Call (one final call without tools)
            if (budget.graceCallAvailable) {
              asyncLog(`[AgentModelExecutor] Iteration budget exhausted — using Grace Call (no tools)\n`);
              onProgress?.({ type: "budget_exhausted", phase: "generating", detail: `迭代预算已耗尽（${budget.getUsed()}/${budget.getMax()}），正在进行最终总结...`, progress: 92 });
              budget.useGraceCall();
              // Make one final LLM call without tools to produce a text answer
              // ★ 必须带上 trace 并先 nextRound()：否则这次调用的 token 事件会
              //   固定带 roundIndex:1，前端把「最终总结」写进第 1 个气泡、
              //   冲掉之前的回复；它的推理也无从入轨迹（流式可见但落盘没有）。
              trace.nextRound();
              const graceResult = await callLLMOnce(provider, conversationMessages, [], "none", onProgress, deps, trace, includeAccumulatedReplyInTokenEvents);
              if (graceResult && graceResult.message?.content) {
                finalReply = graceResult.message.content;
                totalTokensUsed += graceResult.tokensUsed;
                // Record token usage for grace call
                if (deps.tokenUsageTracker) {
                  try {
                    const outputTokens = Math.max(0, graceResult.tokensUsed - graceResult.promptTokens);
                    deps.tokenUsageTracker.record({
                      sessionId,
                      provider: provider.provider || provider.name,
                      model: provider.model || "unknown",
                      inputTokens: graceResult.promptTokens,
                      outputTokens,
                      durationMs: graceResult.responseMs,
                      channel: channel || "unknown",
                      ...cacheExtrasFromResult(graceResult, provider.provider || provider.name),
                    });
                  } catch { /* best-effort */ }
                }
              } else {
                // Grace Call 失败 —— 优先用验证门暂存的回复兜底
                // （借鉴 hermes-agent _pending_verification_response 保留语义：
                //   验证门搁置的回复比重新生成的一次性总结更可靠）
                if (pendingVerificationReply) {
                  finalReply = pendingVerificationReply;
                  asyncLog(`[AgentModelExecutor] Grace Call failed; using pending verification reply as fallback for session "${sessionId}"\n`);
                } else {
                  finalReply = [
                  `⏰ 迭代预算已耗尽，最终总结请求也未能完成。`,
                  ``,
                  `**已执行的操作：**`,
                  `- 已执行工具调用: ${successfulToolCalls} 次`,
                  createdFiles.length > 0 ? `- 已创建文件: ${createdFiles.map(f => f.path).join("、")}` : "",
                  ``,
                  `💡 **建议：** 使用 \`/status\` 查看进度，或重新描述需求继续执行。`,
                  ].filter(Boolean).join("\n");
                }
              }
              break; // Exit loop after Grace Call
            }
            // No Grace Call available — force exit with meaningful summary
            asyncLog(`[AgentModelExecutor] Iteration budget exhausted, no Grace Call available — forcing summary\n`);
            onProgress?.({ type: "budget_exhausted", phase: "generating", detail: `迭代预算已耗尽（${budget.getUsed()}/${budget.getMax()}），生成执行总结...`, progress: 95 });
            // 优雅降级：生成有意义的总结，而非空白回复
            if (!finalReply) {
              finalReply = [
                `⏰ 迭代预算已耗尽（${round} 轮），任务在此中断。`,
                ``,
                `**已执行的操作：**`,
                `- 已执行工具调用: ${successfulToolCalls} 次`,
                createdFiles.length > 0 ? `- 已创建文件: ${createdFiles.map(f => f.path).join("、")}` : "",
                ``,
                `💡 **建议：**`,
                `1. 使用 \`/status\` 查看当前进度`,
                `2. 将任务拆分为更小的子任务分批执行`,
                `3. 重新描述需求，我会从已有进度继续`,
              ].filter(Boolean).join("\n");
            }
            turnExitReason = "budget_exhausted";
            break;
          }
          budget.consume(1);
        }

        // ★ 每轮开始就下发一次轨迹快照（force）：保证"上一轮的思考"及时送到前端
        onProgress?.({ type: "llm_call", phase: "thinking", detail: `正在调用 ${provider.name} (${provider.model})，第 ${round + 1}/${roundLimit} 轮...`, progress: Math.min(30 + round * 3, 90), providerName: provider.name, round: round + 1, thinkingSteps: traceSnapshot(trace, { force: true }) });

        // ── 进度反馈：预算接近耗尽时预警 ──
        if (budget) {
          const budgetPct = budget.getUsed() / budget.getMax();
          if (budgetPct >= 0.8 && budgetPct < 1.0) {
            onProgress?.({ type: "budget_warning", phase: "thinking", detail: `迭代预算已使用 ${Math.round(budgetPct * 100)}%（${budget.getUsed()}/${budget.getMax()}），即将耗尽`, progress: 85 });
          }
        }

        // ── 进度反馈：接近最大轮次时预警 ──
        if (round === roundLimit - 5) {
          onProgress?.({ type: "rounds_warning", phase: "thinking", detail: `即将达到最大轮次限制（${roundLimit} 轮），剩余 5 轮`, progress: 88 });
        }

        // ── Run-budget wrap-up notice（对标 Hermes turn_finalizer 80% 提醒）──
        // 在工具轮次达到 80% 时注入 transient 提醒，让模型知道接近上限、
        // 需要开始收尾。这是确定性注入（不调 LLM），与提示词 nudge 不同。
        // ★ 2026-11-16 措辞对齐 Hermes RUN_BUDGET_WRAPUP_NOTICE：原文案「避免继续
        //   调用工具」会让模型在 80% 线连**必交产物**都不写就收尾（v14 diff 类
        //   任务实证漏交）。Hermes 的语义是「停止新的探索/验证，但完成必交写入」——
        //   这里照此改写，并显式列出交付物契约中的必交路径。
        if (roundLimit > 0 && round >= Math.floor(roundLimit * 0.8) && round < roundLimit - 1) {
          // ★ 2026-11-23（v28 T4 实证：3 次跑全在 50 轮耗尽、必交 report.json
          //   从未生成）：80% 提醒必须给出**优先级清单**，否则模型按自己的
          //   顺序继续调查，先耗光轮次。这里确定性算出当前缺失项，明确
          //   「先写缺失的必交文件 → 再跑验收命令 → 最后收尾」。
          //   同时修正与测试红门的冲突：旧文案「停止验证」会让红测试带着
          //   未验证状态收尾；红门会拦，但先提醒模型别走到那一步。
          //   只在首次注入时算一次（注入后不再重复读盘）。
          if (!wrapUpNoticeInjected) {
            let missingNow: string[] = [];
            try {
              missingNow = evaluateDeliverables(deliverableContract, { readFile: readFileForContract })
                .filter((i) => i.kind === "missing")
                .map((i) => i.path);
            } catch { /* 计算失败时退回通用文案 */ }
            const wrapUpNotice = buildWrapUpNotice(
              round + 1,
              roundLimit,
              deliverableContract.map((d) => d.path),
              missingNow,
            );
            pendingTransient.push({ role: "user", content: wrapUpNotice });
            wrapUpNoticeInjected = true;
            asyncLog(`[AgentModelExecutor] Run-budget wrap-up notice injected at ${Math.round((round + 1) / roundLimit * 100)}% for session "${sessionId}" (missing=${missingNow.length})\n`);
          }
        }

        // ── Activity stamp（对标 Hermes TurnLivenessWatchdog.touch）──
        // 每轮有 LLM 响应后调用，保持 watchdog 活跃，防止飞行中卡死误判。
        try {
          getTurnLivenessWatchdog().touch(sessionId);
        } catch { /* best-effort — watchdog 不可用时不阻断 */ }

        // ── Steer: inject real-time instructions ──
        if (deps.getSteerMessage) {
          const steerMsg = deps.getSteerMessage(sessionId);
          if (steerMsg) {
            pendingTransient.push({ role: "system", content: steerMsg });
          }
        }

        // ★ 2026-10-26 修复：nudge 阈值从 4 降到 2，且 nudge 后强制禁用工具调用。
        //   创造性任务（API 设计/PRD/商业计划书）模型会过度调用工具
        //   （shell_exec 查文件、file_read 读文件、file_write 写文件），
        //   每次工具结果加入对话历史导致上下文爆炸（300K tokens/轮）。
        //   model 对"请给出最终回复"的 nudge 响应很差，会继续调工具。
        //   直接设置 tool_choice="none" 强制模型只输出文本，不再调工具。
        // ★ 2026-10-28 修复（v5 Task 3/10 事故）：nudge 只对创造性任务生效。
        //   此前 successfulToolCalls >= 2 时对所有任务强制 tool_choice="none"——
        //   多步任务（写脚本→运行→写报告 / 写服务→启动→验证）在第 2 次工具调用后
        //   就被剥夺工具能力，模型只能输出文本、编造未执行的结果（Task 3 编造了
        //   CSV 统计数字；Task 10 服务从未启动却声称完成）。行动任务不 nudge，
        //   roundLimit（含 execute_code 退款延长）已兜底防死循环。
        const tc: "auto" | "none" = isCreativeTask && successfulToolCalls >= 2 ? "none" : "auto";
        if (isCreativeTask && successfulToolCalls >= 2) {
          asyncLog(`[AgentModelExecutor] ${successfulToolCalls} tool calls used, nudging toward final answer (round ${round + 1}) — tool_choice disabled\n`);
          pendingTransient.push({
            role: "user",
            content: PromptRegistry.getInstance().format("tool_loop.nudge_final_answer", {}),
          });
        }

        // ── 新一轮 LLM 调用 ──
        // 轮次序号在**进入下一轮时**自增，并通过 token 事件的 roundIndex 传给前端，
        // 前端据此新建气泡（不再靠"长度是否变短"猜）。
        // 存在 trace 上：它是主循环与 parseStreamingResponse 之间唯一共享的可变对象。
        trace?.nextRound();
        // ── 截断工具调用 max_tokens 提升（hermes turn_truncation
        //    boosted_output_cap）：工具调用被 length 截断后，同一 prompt
        //    大概率再次被截断——按重试次数指数放大 max_tokens，给工具调用
        //    足够空间一次写完（2→4→8→16→32，上限 32×）。
        const maxTokensBoost = getStreamingRecoveryManager().getMaxTokensBoost();
        const clampedMax = perTurnOutputCapClamp.get(`${provider.name}::${provider.model}`);
        const baseMax = Math.max(provider.maxTokens ?? 4096, 4096);
        const boostedMax = maxTokensBoost > 1 ? baseMax * maxTokensBoost : baseMax;
        const effectiveMax = clampedMax !== undefined ? Math.min(clampedMax, boostedMax) : boostedMax;
        const callProvider =
          effectiveMax !== provider.maxTokens
            ? { ...provider, maxTokens: effectiveMax }
            : provider;
        // ★ 2026-10-27 修复：tc="none" 时**不再**传空 tools 数组。tools 是请求体
        //   固定段，逐轮在「有/无」之间翻转会击穿前缀缓存（nudge 在 2 次成功工具
        //   调用后即触发 → 几乎每个编码轮都会翻转一次）。改为始终下发 tools +
        //   显式 tool_choice:"none"（见 callLLMOnce 注释）；个别网关若无视该指令
        //   仍返回 tool_calls，由下方 toolCallsNoneRefusals 兜底拒绝执行。
        // ★ P0-8：构造本轮调用的消息数组 = conversationMessages + pendingTransient。
        // transient 消息（nudge/warning/directive）只影响当前调用，不写入 history。
        // 下一轮 conversationMessages 保持纯追加式增长，前缀缓存不被 mid-history 变化击穿。
        let callMessages = [...conversationMessages, ...pendingTransient];
        pendingTransient = [];

        // ── IterationContextPolicy：按迭代轮次渐进压缩「本次请求」的消息副本 ──
        // 接线前 applyPolicy 只有定义与注释里的 task-orchestrator 挂载计划，运行时零调用。
        // 关键安全边界：
        //   1. 只改 callMessages 副本，不回写 conversationHistory（history 保持纯追加，
        //      缓存前缀稳定；cap 是内容确定性变换，跨轮对同一消息产生相同字节）。
        //   2. system 消息受 preserveSystemMessages 保护，不 cap、不被 truncate 丢弃。
        //   3. truncate 后 repairToolPairing 修复 assistant.tool_calls ↔ tool 配对，
        //      避免 provider 400。
        try {
          const policy = getIterationContextPolicy();
          const policyInput = callMessages.map((m, idx) => {
            const rawContent = (m as { content?: unknown }).content;
            const content = typeof rawContent === "string"
              ? rawContent
              : rawContent == null
                ? ""
                : JSON.stringify(rawContent);
            return {
              role: m.role as "user" | "assistant" | "system" | "tool",
              content,
              toolCallId: (m as { tool_call_id?: string }).tool_call_id,
              toolName: (m as { name?: string }).name,
              isSkillContext: m.role === "system" && typeof skillsMessage === "string" && content === skillsMessage,
              toolCalls: ((m as { tool_calls?: Array<{ id?: string }> }).tool_calls ?? [])
                .filter((t): t is { id: string } => typeof t.id === "string")
                .map((t) => ({ id: t.id })),
              timestamp: idx,
            };
          });
          const policyResult = policy.applyPolicy(policyInput, round + 1);
          if (policyResult.appliedStrategies.length > 0 && policyResult.resultCount !== policyResult.originalCount) {
            const rebuilt: typeof callMessages = [];
            for (const pm of policyResult.messages) {
              const orig = callMessages[pm.timestamp ?? -1];
              if (!orig) continue;
              const rawContent = (orig as { content?: unknown }).content;
              if (typeof rawContent !== "string") {
                rebuilt.push(orig);
              } else if (pm.content !== rawContent) {
                rebuilt.push({ ...orig, content: pm.content } as typeof orig);
              } else {
                rebuilt.push(orig);
              }
            }
            callMessages = rebuilt;
          } else if (policyResult.appliedStrategies.length > 0) {
            // 仅 cap（数量不变）：按索引替换内容，保留原始消息对象的所有字段。
            callMessages = callMessages.map((orig, idx) => {
              const pm = policyResult.messages.find((m) => m.timestamp === idx);
              const rawContent = (orig as { content?: unknown }).content;
              if (!pm || typeof rawContent !== "string" || pm.content === rawContent) return orig;
              return { ...orig, content: pm.content } as typeof orig;
            });
          }
        } catch (policyErr) {
          // 策略是尽力而为：失败时使用未裁剪的 callMessages，不影响主流程。
          process.stderr.write(
            `[LLMCaller] IterationContextPolicy skipped: ${policyErr instanceof Error ? policyErr.message : String(policyErr)}\n`,
          );
        }

        // ── RecordingManager：每轮记录请求上下文（仅在有录制任务时） ──
        if (deps.recordingTaskId) {
          try {
            const tokenEstimate = callMessages.reduce(
              (sum, m) => sum + Math.ceil(((typeof m.content === "string" ? m.content.length : 0)) / 4) + 4,
              0,
            );
            RecordingManager.getInstance().recordIterationContext(
              deps.recordingTaskId,
              round + 1,
              callMessages.map((m) => ({
                role: m.role,
                content: typeof m.content === "string" ? m.content.slice(0, 20_000) : "[non-text]",
              })),
              tokenEstimate,
            );
          } catch { /* 录制失败不影响主流程 */ }
        }

        // ── CrossSessionRateGuard：真正的配额耗尽冷却期内直接跳过 provider ──
        // 与 overload ladder 互补：短窗口 429 仍走退避重试；只有 isGenuine
        // （reset 窗口 >= 60s）的配额耗尽才跨会话跳过，消除 retry amplification。
        if (getCrossSessionRateGuard().shouldSkipRequest(provider.name)) {
          const remainingMs = getCrossSessionRateGuard().getRemainingCooldown(provider.name);
          process.stderr.write(
            `[AgentModelExecutor] Skipping provider "${provider.name}" — cross-session rate-limit cooldown ${Math.ceil(remainingMs / 1000)}s remaining\n`,
          );
          onProgress?.({
            type: "status",
            phase: "generating",
            detail: `provider ${provider.name} 配额冷却中（${Math.ceil(remainingMs / 1000)}s），切换到下一个 provider`,
            progress: 25,
            round: round + 1,
          });
          continue;
        }

        const result = await callLLMOnce(callProvider, callMessages, tools, tc, onProgress, deps, trace, includeAccumulatedReplyInTokenEvents);

        if (!result) {
          // ★ 审计 2026-12-24（P1-2）：用户取消导致的 null 不算 provider 失败。
          if (deps.abortSignal?.aborted) {
            asyncLog(`[AgentModelExecutor] LLM call aborted for session "${sessionId}" — not counting as provider failure\n`);
            break;
          }
          consecutiveErrors++;
          consecutiveDeterministicEmpty++;
          recordProviderFailure(provider.name);
          // 空响应确定性短路（hermes deterministic_empty）：连续 2 次同
          // provider/model 零输出即判该 provider 对本上下文无输出，跳过剩余
          // 盲重试直接 failover——省 1 次调用 + 1 个 backoff 周期。
          if (consecutiveDeterministicEmpty >= 2) {
            process.stderr.write(`[AgentModelExecutor] Provider "${provider.name}" (${provider.model}) returned ${consecutiveDeterministicEmpty} consecutive empty responses — deterministic, skipping remaining retries\n`);
            turnExitReason = "deterministic_empty";
            handoffProgress = true;
            break;
          }
          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            turnExitReason = "max_iterations_reached";
            handoffProgress = true;
            break;
          }
          continue;
        }

        const classified = result.classifiedError;
        // ★ R41（H6）：本地请求体构造失败（TypeError/JSON 序列化/坏 URL）不是
        //   provider 故障。重试与换人都会拿同一份本地输入再炸一次——直接结束
        //   本回合，不记 provider 失败、不接力污染消息给下一个 provider。
        if (classified && result.localBuildFailed) {
          process.stderr.write(
            `[LLMCaller] Local request build failed — stopping turn without provider failover: ${classified.message}\n`,
          );
          lastFailureEvidence = {
            reason: classified.reason ?? "format_error",
            label: `${provider.name}（本地请求构造错误）`,
            attempts: 1,
            retryable: false,
            detail: classified.message,
            model: provider.model,
          };
          turnExitReason = "format_error";
          break;
        }
        // ★ v35：任何 classifiedError 都进错误分支。此前把 UNKNOWN 排除在外，
        //   未识别的 4xx/传输故障会**掉进成功路径**（recordProviderSuccess +
        //   consecutiveErrors=0 + 空回复）——既不退避也不 failover，整轮空转
        //   （v35 线上 400 的放大器）。UNKNOWN 现在由分类器标记为可重试
        //   （hermes `_V_UNKNOWN` 语义），此处统一按错误处置。
        if (classified) {
          consecutiveErrors++;
          // 混合证据 fail-open（hermes empty_response_guard）：provider 有真响应
          // （即使报错）说明并非「确定性无输出」——重置确定性空响应计数。
          consecutiveDeterministicEmpty = 0;
          // ★ v36（hermes `_ABORT_FALLBACK`）：`shouldFallbackWithoutBench` 的 403
          //   家族（裸 403 / WAF 拦截）**不计入 provider 健康度**——hermes 从不因
          //   这类 403 熔断 provider（凭证根本没被判失效）。计入会让 2 次即熔断
          //   30s，正是本类缺陷要根除的「健康 provider 被拉黑」。
          if (!classified.shouldFallbackWithoutBench) {
            recordProviderFailure(provider.name);
          }
          // 终态失败证据：记录最后一次 ClassifiedError（turn_failure_copy 盖码用）。
          // Retry-After 契约已在 error-classifier 解析进 backoffMs（含 jitter），
          // 这里取秒数供限流文案点名重置窗口。
          errorAttemptsByProvider.set(
            provider.name,
            (errorAttemptsByProvider.get(provider.name) ?? 0) + 1,
          );
          lastFailureEvidence = {
            reason: classified.reason ?? null,
            label: `${provider.name}（${provider.provider || provider.name}/${provider.model}）`,
            attempts: errorAttemptsByProvider.get(provider.name) ?? 1,
            retryable: classified.retryable,
            detail: classified.message,
            resetSeconds: classified.hasRetryAfterContract
              ? Math.round(classified.backoffMs / 1000)
              : undefined,
            model: provider.model,
          };
          process.stderr.write(`[AgentModelExecutor] Error classified as "${classified.type}" for provider "${provider.name}": ${classified.message}\n`);

          // ── CrossSessionRateGuard：记录 429 配额窗口 ──
          // ClassifiedError 已把 Retry-After / x-ratelimit-reset-* 解析进
          // backoffMs（含 jitter），这里换算回秒数写入共享状态文件；
          // 短窗口（<60s）标记 isGenuine=false，不影响后续请求。
          if (classified.type === LLMErrorType.RATE_LIMIT) {
            try {
              getCrossSessionRateGuard().recordRateLimit(provider.name, 429, {
                "retry-after": String(Math.max(0, Math.round(classified.backoffMs / 1000))),
              });
            } catch (guardErr) {
              process.stderr.write(`[LLMCaller] rate guard record failed: ${guardErr instanceof Error ? guardErr.message : String(guardErr)}\n`);
            }
          }

          // ── ★ hermes 对齐 R10：output-cap clamp 原地重试 ──
          // max_tokens 超过 provider 输出上限（400 + cap 措辞）。压缩救不了
          // 这个错误（压缩改的是输入，不是 max_tokens）——解析 provider 声明的
          // 上限数字，clamp 到 min(provider_available, local_available) - 64
          // （hermes _clamp_output_cap），同 provider 原地重试一次。
          // 每错误文本最多 clamp 一次（TurnRetryState 一次性守卫语义），
          // 解析不出上限则沿用 provider 现有 maxTokens 防御性减半。
          if (classified.type === LLMErrorType.OUTPUT_CAP) {
            const clampKey = `output_cap:${provider.id}`;
            if (getErrorRecoveryExecutor().checkAndMark(clampKey)) {
              const providerCap =
                classified.parsedOutputCap ?? parseAvailableOutputTokens(classified.message);
              const oldMax = provider.maxTokens ?? 4096;
              const inputEstimate = estimateMessagesTokens(
                callMessages.map((m) => ({ role: String(m.role), content: typeof m.content === "string" ? m.content : "" })),
              );
              const contextLength = resolveContextWindow({
                model: provider.model,
                provider: provider.provider || provider.name,
              }).limit;
              const newMax = providerCap
                ? clampOutputCap(providerCap, inputEstimate, contextLength)
                : Math.max(256, Math.floor(oldMax / 2));
              perTurnOutputCapClamp.set(`${provider.name}::${provider.model}`, newMax);
              asyncLog(
                `[LLMCaller] Output cap detected for "${provider.name}" — clamping max_tokens ${oldMax} → ${newMax}` +
                `${providerCap ? ` (provider-declared cap ${providerCap})` : " (no cap parsed, halved defensively)"} and retrying in place\n`,
              );
              consecutiveErrors = 0;
              continue;
            }
            // 已 clamp 过仍报 cap → 跳过该 provider（避免无限循环）
            process.stderr.write(
              `[LLMCaller] Output cap persists after clamp for "${provider.name}" — failing over\n`,
            );
            turnExitReason = "output_cap_exhausted";
            handoffProgress = true;
            break;
          }

          // ── SchemaSanitizer 反应式清洗：provider 报 grammar/组合器/enum 不兼容 ──
          // 下一轮重试/下一个 provider 会重新走 buildOpenAITools，因此这里把
          // 本轮 tools 就地替换为清洗后的 schema。
          if (tools.length > 0) {
            const lowerMsg = classified.message.toLowerCase();
            if (
              lowerMsg.includes("grammar") || lowerMsg.includes("anyof") || lowerMsg.includes("oneof") ||
              lowerMsg.includes("pattern") || lowerMsg.includes("$ref") || lowerMsg.includes("enum")
            ) {
              try {
                tools = reactiveSanitize(tools as never, classified.message) as typeof tools;
                asyncLog(`[AgentModelExecutor] Reactive schema sanitize applied for provider "${provider.name}"\n`);
              } catch (sanErr) {
                process.stderr.write(`[LLMCaller] reactive sanitize failed: ${sanErr instanceof Error ? sanErr.message : String(sanErr)}\n`);
              }
            }
          }

          // ── R2-1: 错误消息友好化（借鉴 hermes-agent _content_policy_blocked_result） ──
          const friendlyError = formatClassifiedErrorForUser(classified, provider.name, hasNextProvider);
          if (friendlyError.shouldNotifyUser) {
            const detail = friendlyError.actionableHint
              ? `${friendlyError.userMessage}\n💡 ${friendlyError.actionableHint}`
              : friendlyError.userMessage;
            onProgress?.({
              type: "error",
              phase: "generating",
              detail,
              progress: 30,
              round: round + 1,
            });
          }

          // ── IterationBudget: 运行时错误退款 ──
          // 借鉴 hermes-agent iteration_budget.py refund_for_runtime_error：
          // 当 LLM 调用因运行时上下文错误失败时（非决策错误），退还迭代。
          // 决策类错误（内容政策/认证/计费/模型不存在）不退款——已在 refundForRuntimeError 内过滤。
          if (budget && classified.retryable) {
            try {
              const refunded = await budget.refundForRuntimeError(classified.type);
              if (refunded > 0) {
                // 与 execute_code 退款同理：退款要真正延长循环上限，否则对
                // maxToolRounds 硬边界毫无作用（Hermes 的边界即 budget）。
                roundLimit = extendRoundLimitForRefund(roundLimit, maxToolRounds, refunded);
                asyncLog(
                  `[AgentModelExecutor] Runtime-error refund: returned ${refunded} iteration(s) for ${classified.type} on provider "${provider.name}" (limit now ${roundLimit})\n`,
                );
              }
            } catch { /* best-effort — refund must never break recovery */ }
          }

          // ── ErrorRecoveryExecutor: 消息修改类恢复 ──
          // 借鉴 hermes-agent conversation_loop.py 错误恢复分支：
          // 剥离 thinking 块、剥离 replay blob、缩小图片、降级 multimodal tool content
          // ——消息级修复，不需要压缩上下文即可重试。
          // TurnRetryState 一次性守卫防止同种动作在同一 turn 内重复执行。
          const reason = classified.reason;
          if (
            reason === "thinking_signature" ||
            reason === "invalid_encrypted_content" ||
            reason === "image_too_large" ||
            reason === "multimodal_tool_content_unsupported"
          ) {
            const recoveryResult = getErrorRecoveryExecutor().executeRecovery({
              messages: conversationMessages as unknown as RecoveryMessage[],
              reason,
              errorText: classified.message,
              providerId: provider.name,
              allowFailover: true,
            });

            if (recoveryResult.recovered && recoveryResult.shouldRetry) {
              // 消息修改类恢复：应用修改后的消息，重试同 provider
              conversationMessages = recoveryResult.messages as unknown as typeof conversationMessages;
              liveMessages = conversationMessages;
              carryBaseIdx = Math.min(carryBaseIdx, conversationMessages.length);
              asyncLog(
                `[AgentModelExecutor] Recovery action: ${recoveryResult.action} — retrying with modified messages\n`,
              );
              consecutiveErrors = 0;
              continue;
            }

            if (recoveryResult.shouldFailover && !recoveryResult.recovered) {
              // TurnRetryState 守卫已标记该动作执行过 → 不再剥离，failover
              process.stderr.write(
                `[AgentModelExecutor] Message-modification recovery exhausted (${recoveryResult.action}) — failing over to next provider\n`,
              );
              handoffProgress = true;
              break;
            }
          }

          // ── fix-1: 基于 shouldCompact 统一处理压缩（覆盖 CONTEXT_OVERFLOW 和 PAYLOAD_TOO_LARGE） ──
          if (classified.shouldCompact) {
            const providerWindow = resolveContextWindow({
              model: provider.model,
              provider: provider.provider || provider.name,
            }).limit;
            const requestTokensEst = estimateMessagesTokensCached(
              callMessages.map((m) => ({
                role: String(m.role),
                content: m.content == null ? null : (typeof m.content === "string" ? m.content : JSON.stringify(m.content)),
              })),
            );
            const isPayload413 = classified.reason === "payload_too_large" || classified.type === LLMErrorType.PAYLOAD_TOO_LARGE;

            // 1) 未解释拒绝守卫（hermes _UNEXPLAINED_REJECTION_FRACTION=0.5）：
            //    请求远低于该模型窗口一半时，不是真溢出——压缩救不了，不压不退款，
            //    直接换人（不 sleep、不计连续重试）。
            if (!isPayload413 && shouldSoftFailUnexplainedRejection(requestTokensEst, providerWindow)) {
              process.stderr.write(
                `[LLMCaller] Context overflow reported for "${provider.name}" but request (~${requestTokensEst} tokens) is well below window ${providerWindow} — failing over without compaction\n`,
              );
              lastFailureEvidence = {
                reason: "context_overflow",
                label: `${provider.name}（${provider.provider || provider.name}/${provider.model}）`,
                attempts: errorAttemptsByProvider.get(provider.name) ?? 1,
                retryable: false,
                detail: classified.message,
                model: provider.model,
              };
              turnExitReason = "context_overflow";
              handoffProgress = true;
              break;
            }

            // 2) 413 媒体剥除优先/兜底：413 是**字节**错误，图片/PDF 的 base64 往往占
            //    请求体 90%+ 但 token 估算只占几个百分点——压缩文字历史纹丝不动。
            //    先剥一次媒体再重试（每 turn 一次，TurnRetryState 守卫）。
            if (isPayload413 && getErrorRecoveryExecutor().checkAndMark("omit_media_for_413")) {
              let strippedCount = 0;
              const stripMedia = (msgs: typeof conversationMessages): void => {
                for (const m of msgs) {
                  if (Array.isArray(m.content)) {
                    const nextParts: unknown[] = [];
                    for (const part of m.content as unknown as Array<Record<string, unknown>>) {
                      if (part && typeof part === "object" && (part.type === "image_url" || part.type === "input_audio" || part.type === "file")) {
                        strippedCount++;
                        nextParts.push({ type: "text", text: "[附件因 413 请求体字节超限已省略]" });
                      } else {
                        nextParts.push(part);
                      }
                    }
                    (m as { content: unknown }).content = nextParts;
                  }
                }
              };
              stripMedia(conversationMessages);
              if (strippedCount > 0) {
                process.stderr.write(
                  `[LLMCaller] 413 payload_too_large: stripped ${strippedCount} media part(s) (base64 bytes) and retrying in place\n`,
                );
                consecutiveErrors = 0;
                continue;
              }
            }

            // 3) 压缩预算：context_overflow 每 turn 最多 1 次，payload_too_large 最多 2 次。
            const maxOverflowCompactions = isPayload413 ? 2 : 1;
            let compacted = false;
            if (overflowCompactionsThisTurn < maxOverflowCompactions) {
              overflowCompactionsThisTurn++;
              asyncLog(`[AgentModelExecutor] Compacting due to ${classified.type} (attempt ${overflowCompactionsThisTurn}/${maxOverflowCompactions})...\n`);
              compacted = (await compactConversationHistoryFn(getSessionPersistenceDeps(deps), sessionId)) === true;
            }

            if (!compacted) {
              // 压缩返回 false（历史过短/冷却/单飞在飞）或预算耗尽：压缩救不了本次。
              // 若输入规模已达窗口量级，对任何窗口更小的 provider 都是确定性溢出，
              // 记录 knownOverflowInputTokens 让后续小窗 provider 直接跳过。
              if (!isPayload413) {
                knownOverflowInputTokens = Math.max(knownOverflowInputTokens, requestTokensEst);
              }
              process.stderr.write(
                `[LLMCaller] ${isPayload413 ? "Payload too large" : "Context overflow"} on "${provider.name}": compaction returned false or budget exhausted (input ~${requestTokensEst} tokens, window ${providerWindow}) — not retrying in place\n`,
              );
              lastFailureEvidence = {
                reason: isPayload413 ? "payload_too_large" : "context_overflow",
                label: `${provider.name}（${provider.provider || provider.name}/${provider.model}）`,
                attempts: errorAttemptsByProvider.get(provider.name) ?? 1,
                retryable: false,
                detail: classified.message,
                model: provider.model,
              };
              turnExitReason = isPayload413 ? "payload_too_large" : "context_overflow";
              handoffProgress = true;
              break;
            }

            // ★ R44（2026-12-26 审计）：回合内溢出压缩此前整体丢弃本回合已积累的
            //   工具进展（assistant tool_calls + tool 结果，含更早 provider 的接力段）——
            //   模型被迫重跑本回合所有工具，而 requestTokensEst 本就算自含工具行的
            //   callMessages：压缩救不回真正的压力源。hermes turn_preflight
            //   `_project_instead_of_summary`/`excerpt_running_turn` 的取舍是
            //   「保留调用与结构、正文换成可恢复 stub」——本处对位：当前 user 行
            //   之后的全部进展接回（transient 消息从不写入 conversationMessages
            //   （P0-8），故该切片即纯进展；再走 pruneUnpairedToolMessages 保证配对
            //   合法，与 failover 接力段同一纪律），仅对超预算的旧工具正文做确定性
            //   裁剪（先落 spill 再 stub，可 file_read/code_search 回读）。
            //   注意：持久 conversationHistory 只在回合末成对写回，回合中不含当前
            //   user 行——压缩后需照旧显式补推。
            ReadTracker.getInstance().advanceGeneration(sessionId);
            let turnUserIdx = -1;
            for (let i = conversationMessages.length - 1; i >= 0; i--) {
              if (conversationMessages[i].role === "user") {
                turnUserIdx = i;
                break;
              }
            }
            const turnProgress = pruneUnpairedToolMessages(
              conversationMessages.slice(turnUserIdx >= 0 ? turnUserIdx + 1 : carryBaseIdx),
            );
            const rebuiltHistory = deps.conversationHistory.get(sessionId) || [];
            conversationMessages = [
              { role: "system", content: stableSystemPrompt + ephemeralSuffix },
              ...(skillsMessage ? [{ role: "system", content: skillsMessage }] : []),
              ...(dynamicSystemTail ? [{ role: "system", content: dynamicSystemTail }] : []),
              ...rebuiltHistory,
            ];
            const lastHistoryEntry = rebuiltHistory[rebuiltHistory.length - 1] as { role?: string; content?: unknown } | undefined;
            const historyAlreadyHasCurrentUser =
              lastHistoryEntry?.role === "user" &&
              (lastHistoryEntry.content === message ||
                lastHistoryEntry.content === effectiveMessage ||
                lastHistoryEntry.content === rawUserMessage);
            if (!historyAlreadyHasCurrentUser) {
              // 压缩后当前 user 文本仍在（不因历史截断而丢）；媒体已剥过的也不再塞回大附件。
              const keepMedia = !(classified.reason === "payload_too_large");
              if (keepMedia && imageAtts && imageAtts.length > 0) {
                const retryParts: ChatContent[] = [];
                if (message) retryParts.push({ type: "text", text: message });
                for (const img of imageAtts) {
                  retryParts.push({ type: "image_url", image_url: { url: img.data!, detail: "auto" } });
                }
                conversationMessages.push({ role: "user", content: retryParts });
              } else {
                conversationMessages.push({ role: "user", content: message });
              }
            }
            if (turnProgress.length > 0) {
              conversationMessages.push(...turnProgress);
              // 工具正文按保护尾之外裁剪（运行轮内最新 keepRecentN 条结果受保护）：
              // 确定性、无 LLM；spill 写入工作区（与 pruner/sanitize 同路径约定）。
              const trimmed = trimTurnToolBodies(
                conversationMessages,
                conversationMessages.length - turnProgress.length,
                { workspacePath: deps.workspacePath },
              );
              if (trimmed) {
                conversationMessages = trimmed;
              }
              asyncLog(
                `[AgentModelExecutor] Kept ${turnProgress.length} in-turn message(s) across compaction (tool progress preserved; oversized bodies archived+trimmed)\n`,
              );
            }
            // Anthropic：volatile system 合并必须在重建与裁剪之后（合并会改变行数）。
            if (providers.some((p) => p.provider === "anthropic")) {
              deps.volatileSystemStartIdx = skillsMessage || dynamicSystemTail ? 1 : -1;
              conversationMessages = mergeVolatileSystemIntoUser(
                conversationMessages,
                deps.volatileSystemStartIdx,
              );
            }
            carryBaseIdx = conversationMessages.length;
            liveMessages = conversationMessages;

            // 压缩重启退款：**仅**在压缩真发生时才退款并延长预算（F5/H5）。
            if (budget) {
              try {
                const refunded = await budget.refundForCompaction();
                if (refunded > 0) {
                  roundLimit = extendRoundLimitForRefund(roundLimit, maxToolRounds, refunded);
                  asyncLog(`[AgentModelExecutor] Compaction refund: returned ${refunded} iteration(s) to budget for session "${sessionId}" (limit now ${roundLimit})\n`);
                }
              } catch { /* best-effort */ }
            }
            consecutiveErrors = 0;
            continue;
          }

          // ★ 2026-10-30：abort 快速通道——abort 是用户/系统主动取消（软超时暂停、
          // 客户端断开、/cancel），不是 provider 错误。直接 return 退出 tryCallLLM，
          // 不做退避/failover/熔断（否则 ~50-77s 浪费 + 健康 provider 被误排除），
          // 也跳过后处理（总结调用/对账/磁盘核验——这些在后台 resume 中完成）。
          // v7 压测复跑实证：break 进后处理让 ⏳ 延迟 >500s 客户端超时（Task 1）。
          if (classified.type === LLMErrorType.ABORT) {
            asyncLog(
              `[AgentModelExecutor] Request aborted for session "${sessionId}" — returning immediately (skipping post-loop processing)\n`,
            );
            return {
              reply: "⏹️ 操作已取消。",
              tokensUsed: totalTokensUsed,
              duration: Date.now() - startTime,
              permissionRequests: pendingPermissions,
              toolsExecuted: anyToolExecuted,
              files: createdFiles,
              thinkingTrace: trace.isEmpty ? undefined : trace.toJSON(),
            };
          }

          // ── fix-1: 基于 backoffMs 统一处理退避（覆盖 RATE_LIMIT/PROVIDER_ERROR/PAYLOAD_TOO_LARGE 等） ──
          // 增强（2026-10-18）：瞬时过载类错误（429/5xx/超时）优先走「原地恢复阶梯」
          // ——最多 5 个周期、15s→60s jittered backoff、Retry-After 契约优先（见
          // overload-recovery.ts），避免 provider 短暂过载时直接 failover 浪费备用渠道。
          if (classified.backoffMs > 0 && classified.retryable) {
            const ladderInfo = {
              type: classified.type,
              retryable: classified.retryable,
              hasRetryAfterContract: classified.hasRetryAfterContract,
              backoffMs: classified.backoffMs,
              isTransient: classified.isTransient,
              reason: classified.reason,
            };
            const used = overloadAttemptsByProvider.get(provider.name) ?? 0;
            if (isOverloadLadderEligible(ladderInfo, used)) {
              const waitMs = computeOverloadWait(used + 1, ladderInfo);
              overloadAttemptsByProvider.set(provider.name, used + 1);
              asyncLog(
                `[AgentModelExecutor] Overload ladder ${used + 1}/${OVERLOAD_RECOVERY_MAX} for provider "${provider.name}" (${classified.type}, ${classified.reason ?? "transient"}): ` +
                `waiting ${Math.round(waitMs / 1000)}s before in-place retry\n`,
              );
              onProgress?.({
                type: "error",
                phase: "generating",
                detail: `模型服务瞬时过载（${classified.type}），${Math.round(waitMs / 1000)}s 后原地重试（${used + 1}/${OVERLOAD_RECOVERY_MAX}）...`,
                progress: 30,
                round: round + 1,
              });
              await sleepWithAbort(waitMs, deps.abortSignal).catch(() => { /* abort 提前唤醒 */ });
              // ★ R42：Stop 期间退避不再睡满——循环头会立刻看到 abort 并收尾。
              if (deps.abortSignal?.aborted) continue;
              // 原地重试同 provider：重置连续错误计数，避免 3 连败后误 failover
              consecutiveErrors = 0;
              continue;
            }
            await sleepWithAbort(classified.backoffMs, deps.abortSignal).catch(() => { /* abort 提前唤醒 */ });
            if (deps.abortSignal?.aborted) continue;
          }

          // ── v36: 换人但不熔断（hermes `_ABORT_FALLBACK` 等价） ──
          // 裸 403 / WAF 拦截：provider 拒绝了本次请求，但**没有**指明凭证失效。
          // 这类错误确定性发生（同请求重试无意义），所以必须换下一个 provider；
          // 但 key 可能完全健康，因此不进 skip list、不计 provider 健康度
          // （hermes `_V_AUTH_FALLBACK` 从不 bench provider）。
          if (classified.shouldFallbackWithoutBench) {
            process.stderr.write(
              `[AgentModelExecutor] Falling back from provider "${provider.name}" (${classified.type}) without benching it\n`,
            );
            turnExitReason = "provider_rejected";
            handoffProgress = true;
            break;
          }

          // ── fix-1: 基于 shouldSkipProvider 统一处理 provider 跳过 ──
          // 覆盖 AUTH/BILLING/CONTENT_POLICY/SSL_CERT/MODEL_NOT_FOUND/PROVIDER_POLICY 等 non-transient 错误
          if (classified.shouldSkipProvider) {
            process.stderr.write(`[AgentModelExecutor] Skipping provider "${provider.name}" due to ${classified.type} (non-transient)\n`);
            // R1-2: 持久化到 skip list，同 session 内不再重复尝试
            getProviderSkipList().add(sessionId, skipKey, classified.type);
            // ★ v36：退出原因如实描述**本次**失败。此前所有 non-transient 跳过
            //   都记 "guardrail_halt"，终末说明会谎称「某个工具调用被安全策略阻止」
            //   （实际是 provider 拒了请求，根本没跑工具）。工具循环护栏仍然用
            //   guardrail_halt（见下方 toolLoopHalt 分支）。
            turnExitReason = classified.type === LLMErrorType.CONTENT_POLICY
              ? "content_filter"
              : "provider_rejected";
            // ★ v34 T4：本 provider 已累积工具进展 → 换下一个 provider 继续
            //   （hermes _ABORT_FALLBACK：should_fallback=True 一律走 fallback 链）。
            //   旧实现无条件 break，若此前有过中途文本回复就把它当最终答复交出去，
            //   下一个 provider 根本没被调用（probe: P1CALLS=2 P2CALLS=0）。
            handoffProgress = true;
            break;
          }

          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            turnExitReason = "max_iterations_reached";
            handoffProgress = true;
            break;
          }
          continue;
        }

        consecutiveErrors = 0;
        recordProviderSuccess(provider.name, result.responseMs);
        totalTokensUsed += result.tokensUsed;
        if (result.promptTokens > 0) lastPromptTokens = result.promptTokens;

        // ── R11 GAP-1 usage anchor 捕获（对标 hermes capture_usage_anchor）──
        // 仅在本回合**第一次**拿到真实 prompt_tokens 时捕获。锚绑定持久
        // history（回合内第一次成功调用时 history 尚未追加本回合的
        // [user, assistant] 对，此刻快照 = 已计价前缀）；后续工具轮的
        // prompt_tokens 含工具流量（不进持久 history），若捕获会双计 →
        // 只认第一通（turnAnchorCaptured 门）。锚值 = 完整请求
        // promptTokens（含 sys/skills/tail/tools/当前 user，压缩门同口径
        // 全含）。指纹保证：P0-9 原始消息存储 + P0-7 纯追加布局 → history
        // 跨轮字节一致；压缩/剪枝改写前缀时失配（fail-closed 清锚回退估算）。
        if (result.promptTokens > 0 && !turnAnchorCaptured) {
          try {
            // ★ R44（审计发现）：锚必须绑定**当前 Map 内容**而非回合开头的局部快照——
            //   本回合 round-0 的 pruner/CPM 写回（见上方 conversationHistory.set）已把
            //   Map 替换为裁剪后的新数组，若仍用 `history`（旧引用），指纹从捕获起就
            //   与消费方读取的数组不一致 → 锚对「有 history 裁剪的会话」静默失效
            //   （退回 chars×0.25 全量估算，正是 R11 GAP-1 要避免的 CJK 低估路径）。
            const historyAtCapture = deps.conversationHistory.get(sessionId) || history;
            const anchor = captureUsageAnchor(
              result.promptTokens,
              result.tokensUsed - result.promptTokens,
              historyAtCapture,
            );
            if (anchor) {
              getUsageAnchorRegistry().set(sessionId, anchor);
              turnAnchorCaptured = true;
            }
          } catch { /* 锚捕获是尽力而为：失败保持旧路径全量估算 */ }
        }

        // ★ 上下文用量实时下发（2026-11-06）：本次调用的 prompt 词元数就是
        //   "当前会话上下文用量"的准确估值。每次 LLM 调用结束后立即上报，
        //   前端据此在流式过程中即时刷新分子/进度条（此前只在终结 done 里
        //   算一次，长任务全程是旧值）。网关对未知 event 类型走
        //   `else sendSSE(event.type, event)` 通用转发，无需改动。
        //   本轮 summary/grace 等后续调用会带更大的 promptTokens，分子单调
        //   递增；有数据即发，不多发 0 值帧白白污染事件流。
        if (result.promptTokens > 0) {
          // ★ 2026-12-18 用户反馈：分母经常显示 "?词元"。根因是 contextLimit
          //   只在终态 done 帧下发，长任务执行期间（数十轮 LLM 调用）前端
          //   拿不到分母。这里随 usage 事件一并下发窗口值——与下方终态
          //   return 的 contextWindow 使用同一 resolver，保证前后数值一致。
          const usageWindow = resolveContextWindow({
            model: provider.model,
            provider: provider.provider || provider.name,
          });
          onProgress?.({
            type: "usage",
            detail: "上下文用量已更新",
            progress: 100,
            promptTokens: result.promptTokens,
            contextLimit: usageWindow.limit,
          });
        }

        // ★ 2026-10-30 提升至 1.8M：与 action-intent 轮次上限配套。
        // v7 压测实测：Task 7 每轮 ~40K tokens（795K/20轮），Task 8 每轮 ~61K
        // （1.23M/20轮）。
        // ★ 2026-11-23（v27 实证）提至 3.6M：任务书变长后每轮 ~45-90K
        //   （T8: 1.36M/29 轮，T10: 932K/约 10 轮，T3: 1.86M 触发强制总结）。
        //   轮次 cap=40 时必须同口径：40 × 90K = 3.6M，否则 token 预算会先于
        //   轮次上限触发强制总结。安全网仍是轮次上限 + 循环检测器。
        // ★ R34：轮次 cap 由 40 提至 120，token 预算按同口径 120×90K≈10.8M 放大；
        //   循环检测器/轮次上限仍是主安全网，预算是兜底硬顶。
        const TOKEN_BUDGET = Math.max(10_800_000, MAX_TOOL_ROUNDS_CAP * 90_000);
        if (totalTokensUsed > TOKEN_BUDGET * 0.5 && totalTokensUsed <= TOKEN_BUDGET * 0.5 + result.tokensUsed) {
          process.stderr.write(`[AgentModelExecutor] Token budget 50% reached: ${totalTokensUsed}/${TOKEN_BUDGET} for session "${sessionId}"\n`);
          pendingTransient.push({ role: "user", content: PromptRegistry.getInstance().format("token_budget.warning_50", {}) });
        }
        if (totalTokensUsed > TOKEN_BUDGET * 0.8 && totalTokensUsed <= TOKEN_BUDGET * 0.8 + result.tokensUsed) {
          process.stderr.write(`[AgentModelExecutor] Token budget warning: ${totalTokensUsed}/${TOKEN_BUDGET} (80%) for session "${sessionId}"\n`);
          pendingTransient.push({ role: "user", content: PromptRegistry.getInstance().format("token_budget.warning_80", {}) });
        }
        if (totalTokensUsed > TOKEN_BUDGET) {
          process.stderr.write(`[AgentModelExecutor] Token budget exceeded: ${totalTokensUsed}/${TOKEN_BUDGET} for session "${sessionId}". Forcing summary.\n`);
          turnExitReason = "budget_exhausted";
          sessionBudgetExhausted = true;
          break;
        }

        const assistantMsg = result.message;

        // ── ★ hermes 对齐 R10：length 截断恢复链路（turn_truncation 接线）──
        // 此前 finish_reason==="length"（max_tokens 截断）在正常结束的流上完全
        // 不进恢复路径（streaming-recovery 只在 streamReadError 分支消费），且
        // needsContinuation 判决被丢弃；checkTruncation 全套策略（thinking 耗尽/
        // 重复主导/窗口填满/续写上限）是死码。现在统一在主循环消费：
        //   continue → 回灌续写 nudge（transient，不写 history，缓存安全）；
        //   abort_*  → 用户文案收尾（沿用 hermes 语义：不 failed 标志的软中止）。
        const resultHadContent = !!(assistantMsg.content && assistantMsg.content.trim());
        const lengthTruncated = result.truncatedByLength === true;
        if (lengthTruncated || result.runawayDetected === true) {
          const truncation = checkTruncation({
            content: assistantMsg.content ?? "",
            hasToolCalls: !!(assistantMsg.tool_calls && assistantMsg.tool_calls.length > 0),
            promptTokens: result.promptTokens || lastPromptTokens || 0,
            contextLength: resolveContextWindow({
              model: provider.model,
              provider: provider.provider || provider.name,
            }).limit,
            runawayRepetition: result.runawayDetected === true,
            overflowTerminal: false, // 溢出终态由错误分类器的 CONTEXT_OVERFLOW 路径处理
            lengthContinueRetries: lengthContinueCount,
            partialText: (resultHadContent ? (assistantMsg.content ?? "") : finalReply),
          });

          if (truncation.action === "continue") {
            // 工具轮截断：工具调用完整则照常执行（在下一轮自然续写），
            // 只在无工具调用且截断在正文中时才回灌续写 nudge。
            if (!assistantMsg.tool_calls?.length) {
              lengthContinueCount++;
              conversationMessages.push(assistantMsg);
              pendingTransient.push({
                role: "user",
                content: buildContinuationNudge(),
              });
              asyncLog(
                `[AgentModelExecutor] Length truncation (round ${round}, retry ${lengthContinueCount}/${MAX_LENGTH_CONTINUE_RETRIES}) — nudging continuation for session "${sessionId}"\n`,
              );
              continue;
            }
            // 有工具调用：先执行工具（下方主流程），截断的正文仍记 finalReply。
            // ★ R19D（hermes turn_iteration_prep 的 boosted_output_cap 触发点）：
            //   正常完成但 length 截断且工具调用已完整 → 下一轮同 prompt 大概率
            //   再次截断。递增 truncated_tool_call 计数（与流中断路径共享同一
            //   计数器，resetTurn 每 chat 清零）→ 下一轮 callProvider 按
            //   getMaxTokensBoost() 指数放大 max_tokens（2→4→8… 上限 32×），
            //   给续写/工具调用留足一次写完的空间。
            getStreamingRecoveryManager().noteTruncatedToolCall();
            asyncLog(
              `[AgentModelExecutor] Length-truncated tool-call round — will boost max_tokens ×${getStreamingRecoveryManager().getMaxTokensBoost()} next round (R19D)\n`,
            );
          } else {
            // abort_*：软中止——把 partial 内容与用户文案一并收尾。
            process.stderr.write(
              `[AgentModelExecutor] Turn truncation abort (${truncation.action}) for session "${sessionId}": ${truncation.failureReason ?? "n/a"}\n`,
            );
            turnExitReason = truncation.failureReason ?? truncation.action;
            const merged = mergeTruncatedParts(
              [finalReply, assistantMsg.content ?? ""].filter(Boolean),
            );
            return {
              reply: truncation.userMessage + (merged ? `\n\n---\n${merged}` : ""),
              tokensUsed: totalTokensUsed,
              duration: Date.now() - startTime,
              permissionRequests: pendingPermissions,
              toolsExecuted: anyToolExecuted,
              files: createdFiles,
              thinkingTrace: trace.isEmpty ? undefined : trace.toJSON(),
            };
          }
        }

        // 成功路径（无 classifiedError）：有内容或有工具调用 = 混合证据 fail-open，
        // 确定性空响应计数清零；空成功（无内容无工具调用）不清零、继续累计——
        // 连续 2 次空响应即确定性短路（hermes usage-proof 口径，零输出才计）。
        if (assistantMsg.content || (assistantMsg.tool_calls && assistantMsg.tool_calls.length > 0)) {
          consecutiveDeterministicEmpty = 0;
        }

        // ── 进度反馈：提取 LLM 思考摘要 ──
        // 当 LLM 返回文本内容时，提取前几行作为思考过程摘要反馈给用户
        if (assistantMsg.content && onProgress) {
          // ★ 先剥 provider 工具 XML（DOTS `<dots_function_call>` 等）：
          //   否则 progress 摘要的第一行就是裸 XML 标签（2026-12-13 实证），
          //   用户还没拿到回复就先看到一截不该出现的标记。
          const content = stripProviderToolMarkup(assistantMsg.content);
          // 提取第一段非空文本作为摘要（最多 120 字符）
          const firstLine = content.split("\n").find(l => l.trim().length > 0)?.trim() || "";
          const summary = firstLine.length > 120 ? firstLine.slice(0, 120) + "..." : firstLine;
          if (summary) {
            onProgress({
              type: "status",
              phase: "thinking",
              detail: `💭 ${summary}`,
              progress: Math.min(35 + round * 3, 85),
              round: round + 1,
              thinkingSteps: traceSnapshot(trace),
            });
          }
        }

        // ── Parse XML-format tool calls from non-standard LLM providers ──
        // Some providers (Mimo/MiniMax, etc.) embed tool calls as XML in the
        // content field instead of using the standard tool_calls field. We need
        // to parse these into proper tool_calls BEFORE stripping them.
        // id 由回合级单调计数器发放（parsedCallSeq），保证跨轮唯一——见
        // xml-tool-calls.ts 的说明（v34 T3/T10 重复 id 实证）。
        if (assistantMsg.content && (!assistantMsg.tool_calls || assistantMsg.tool_calls.length === 0)) {
          const parsedCalls = parseXmlToolCalls(
            assistantMsg.content,
            (kind) => `parsed_${kind}_${parsedCallSeq++}`,
          );

          if (parsedCalls.length > 0) {
            assistantMsg.tool_calls = parsedCalls;
            asyncLog(`[AgentModelExecutor] Parsed ${parsedCalls.length} XML tool call(s) from content: ${parsedCalls.map(c => c.function.name).join(", ")}\n`);
          }
        }

        if (assistantMsg.content) {
          finalReply = assistantMsg.content;
          finalReplyRound = round;
          // ★ 用统一的 provider XML 剥离函数（含 DOTS `<dots_function_call>`
          //   外层包装）——旧的逐条正则只剥 `<invoke>`/`<minimax:tool_call>`
          //   内层，外层包装会漏进 finalReply 并落盘（2026-12-13 20:51 实证）。
          finalReply = stripProviderToolMarkup(finalReply);
        }

        // ── Provider safety-filter rejection fallback ──
        // If the provider refused the prompt (common with Mimo's content
        // filter), treat it as a provider failure and try the next provider.
        if (finalReply && !assistantMsg.tool_calls && isProviderSafetyRejection(finalReply)) {
          process.stderr.write(`[AgentModelExecutor] Provider "${provider.name}" returned safety-filter rejection for session "${sessionId}": ${finalReply.slice(0, 200)}\n`);
          recordProviderFailure(provider.name);
          consecutiveErrors++;
          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            turnExitReason = "content_filter";
            handoffProgress = true;
            break;
          }
          continue;
        }

        // ★ 2026-10-27 兜底：tc="none" 时若网关无视 tool_choice（按规范回退默认
        //   "auto"）而照常返回 tool_calls，则**拒绝执行**：把 assistant 消息与
        //   对应的 tool 结果原样回灌（保持 OpenAI 消息格式合法——否则下一轮请求
        //   会带无人应答的 tool_calls 被网关 400），并跳过本轮工具执行、进入下
        //   一轮让模型在被拒绝后直接以文本收尾。语义与旧实现「tools 置空」一致，
        //   但请求体 tools 段保持字节稳定，不再击穿前缀缓存。
        //   为防个别网关持续无视（每轮都调工具），同一次调用最多容忍 1 轮拒绝
        //   续跑，之后强制收尾，避免烧掉整个迭代预算。
        let toolCalls = assistantMsg.tool_calls;
        if (tc === "none" && toolCalls && toolCalls.length > 0) {
          toolCallsNoneRefusals++;
          const refusedNames = toolCalls.map((c) => c.function.name).join("、");
          asyncLog(
            `[AgentModelExecutor] Provider ignored tool_choice=none — refusing ${toolCalls.length} call(s) [${refusedNames}] (refusal #${toolCallsNoneRefusals})\n`,
          );
          conversationMessages.push(assistantMsg);
          for (const refused of toolCalls) {
            conversationMessages.push({
              role: "tool",
              tool_call_id: refused.id,
              name: refused.function.name,
              content:
                "[系统] 本轮工具调用已被禁用（tool_choice=none），已拒绝执行。" +
                "请直接用文本给出最终回复，不要再调用任何工具。",
            });
          }
          if (toolCallsNoneRefusals > 1) {
            if (!finalReply) {
              finalReply = "（本轮工具调用已被系统禁用，模型未给出文本回复。请重试或换一种问法。）";
            }
            break;
          }
          continue;
        }

        // Record token usage for real-time tracking (after XML tool-call parsing
        // so toolCalls count reflects both native and XML-parsed calls).
        if (deps.tokenUsageTracker) {
          try {
            const outputTokens = Math.max(0, result.tokensUsed - result.promptTokens);
            deps.tokenUsageTracker.record({
              sessionId,
              provider: provider.provider || provider.name,
              model: provider.model || "unknown",
              inputTokens: result.promptTokens,
              outputTokens,
              durationMs: result.responseMs,
              channel: channel || "unknown",
              toolCalls: toolCalls?.length ?? 0,
              ...cacheExtrasFromResult(result, provider.provider || provider.name),
            });
          } catch { /* best-effort */ }
        }

        // ★ P0-4：发射 prompt cache hit ratio 指标（grafana 仪表盘
        // `evoclaw_prompt_cache_hit_ratio` 依赖此 gauge）。cacheHitTokens
        // 来自 provider 响应 usageDetails；cacheMissTokens = input - hit。
        {
          const cacheExtras = cacheExtrasFromResult(result, provider.provider || provider.name);
          if (cacheExtras.cacheHitTokens !== undefined) {
            const cacheMissTokens = Math.max(0, result.promptTokens - cacheExtras.cacheHitTokens);
            const obs = deps.registry?.resolveService<any>("observability");
            if (obs?.recordLLMCacheHit) {
              try {
                obs.recordLLMCacheHit(provider.provider || provider.name, provider.model || "unknown", cacheExtras.cacheHitTokens, cacheMissTokens);
              } catch { /* best-effort */ }
            }
          }
        }
        // ★ P0-5：CacheTracer 记录真实 cache 命中 token（provider usage 真值）。
        // 网关未上报 cache 字段时**跳过记录**：若按 0 命中 + 全额未命中记账，
        // overallHitRate = hit/(hit+miss) 会被「不上报缓存统计」的网关拉向 0%，
        // 与 cacheExtrasFromResult 的既定语义（不上报就不发指标）以及上面
        // P0-4 gauge 路径保持一致。
        if (deps.cacheTracer) {
          try {
            const cacheExtras = cacheExtrasFromResult(result, provider.provider || provider.name);
            if (cacheExtras.cacheHitTokens !== undefined) {
              const cacheHitTokens = cacheExtras.cacheHitTokens;
              const cacheMissTokens = Math.max(0, result.promptTokens - cacheHitTokens);
              deps.cacheTracer.record({
                sessionId,
                provider: provider.provider as import("./prompt-cache-stability").CacheProvider,
                model: provider.model,
                cacheHitTokens,
                cacheMissTokens,
                requestId: undefined,
                durationMs: result.responseMs,
              });
            }
          } catch { /* best-effort */ }
        }
        // Check if LLM used web_search or tavily-search but user intent matches an installed skill
        // Also check if SearchPreprocessor auto-executed a search (searchPreDone)
        // ★ P1 性能优化：每个 tool_call 只读一次 arguments，复用原始字符串，
        // 原先 2 × N(tc) 次 JSON.stringify 降为 0 次（arguments 本身即字符串；
        // 与原逻辑 `arguments || {}` 的 JSON.stringify 等价：null/undefined→"{}"，
        // 字符串→原样，非字符串才 stringify，原代码该场景同样按 0/异常处理）。
        const tcArgsRaw = (tc: NonNullable<typeof toolCalls> extends Array<infer T> ? T : never) => {
          const raw = (tc as { function?: { arguments?: unknown } }).function?.arguments;
          if (typeof raw === "string") return raw;
          if (raw == null) return "{}";
          return JSON.stringify(raw);
        };
        const usedWebSearch = toolCalls && toolCalls.some(tc => {
          const args = tcArgsRaw(tc);
          return tc.function.name === "web_search" ||
            (tc.function.name === "skill_manage" && args.includes("tavily")) ||
            (tc.function.name === "web_fetch" && args.includes("stealth"));
        });
        const usedCiccSkill = toolCalls && toolCalls.some(tc => {
          const args = tcArgsRaw(tc);
          return (tc.function.name === "skill_manage" && args.includes("cicc")) ||
            (tc.function.name === "shell_exec" && args.includes("cicc"));
        });
        const searchWasDone = usedWebSearch || searchPreDone;
        if (searchWasDone && !usedCiccSkill) {
          asyncLog(`[AgentModelExecutor] Search was done (preDone=${searchPreDone}, webSearch=${usedWebSearch}) but no CICC skill — will check for skill fallback\n`);
        }

        if (!toolCalls || toolCalls.length === 0) {
          // ── 空成功确定性累计（hermes empty_response_guard usage-proof 口径）──
          // 无 content 且无 tool_calls = 本次调用零输出。连续 2 次即判该
          // provider 对本上下文确定性无输出：直接 failover（跳过 post_tool_empty
          // nudge 的盲重试，省 1-2 次调用 + 迭代预算）。有工具调用过后再空是
          // 正常分支（nudge 仍兜底，但只在累计 <2 时）。
          if (!assistantMsg.content) {
            consecutiveDeterministicEmpty++;
            if (consecutiveDeterministicEmpty >= 2) {
              process.stderr.write(
                `[AgentModelExecutor] Provider "${provider.name}" (${provider.model}) produced ${consecutiveDeterministicEmpty} consecutive empty completions — deterministic, failing over instead of retrying\n`,
              );
              break;
            }
          }
          // ── Fallback: auto-trigger skill_list / search for skill-install intents ──
          // When the LLM returns a chat reply without calling any tool, but the
          // user message semantically matches a skill-install or action intent,
          // we auto-trigger skill_list (action=search) as a safety net.
          // Prefer semantic classification (embedding-based) over keyword matching.
          // ★ 2026-10-26 修复：action_task 意图的置信度阈值从"任意正值"提高到 0.7，
          //   否则分析类任务（如"设计API"、"项目管理"）会被误判为 action_task
          //   （实测 score 0.51–0.57 就触发），导致无关技能被搜索和安装。
          const MIN_SKILL_INSTALL_SCORE = 0.6;
          const MIN_ACTION_TASK_SCORE = 0.7;
          let shouldTriggerSkillSearch = false;
          const classifier = deps.semanticIntentClassifier;
          if (classifier) {
            try {
              const intent = await classifier.classifyIntent(message);
              if (intent) {
                const threshold = intent.category === "skill_install" ? MIN_SKILL_INSTALL_SCORE : MIN_ACTION_TASK_SCORE;
                if ((intent.category === "skill_install" || intent.category === "action_task") && intent.score >= threshold) {
                  asyncLog(`[AgentModelExecutor] Semantic intent="${intent.category}" score=${intent.score.toFixed(4)} (≥${threshold}), auto-triggering skill_list\n`);
                  shouldTriggerSkillSearch = true;
                } else if ((intent.category === "skill_install" || intent.category === "action_task") && intent.score > 0) {
                  asyncLog(`[AgentModelExecutor] Semantic intent="${intent.category}" score=${intent.score.toFixed(4)} (<${threshold}), skipping auto skill_list\n`);
                }
              }
            } catch (err) { process.stderr.write(`[AgentModelExecutor] Skill fallback error:` + " " + err + "\n"); /* best-effort */ }
          }
          // Fallback to keyword matching if semantic classifier is unavailable
          if (!shouldTriggerSkillSearch && !classifier) {
            const lowerMsg = String(conversationMessages[conversationMessages.length - 1]?.content ?? "").toLowerCase();
            const skillIntentKeywords = ["install", "安装", "装一个", "装个", "技能", "skill"];
            shouldTriggerSkillSearch = skillIntentKeywords.some(kw => lowerMsg.includes(kw));
          }
          if (shouldTriggerSkillSearch && deps.registeredTools.has("skill_list")) {
            try {
              const searchTool = deps.registeredTools.get("skill_list")!;
              const searchResult = await searchTool.handler({ action: "search", task: message });
              const searchStr = typeof searchResult === "string" ? searchResult : JSON.stringify(searchResult);
              // Log the search result but do NOT append to user-facing reply.
              // The skill search is informational only; if a matching skill
              // was found, the SkillDispatcher would have handled it earlier.
              asyncLog(`[AgentModelExecutor] Auto skill_list result: ${searchStr.slice(0, 200)}\n`);
            } catch (err) {
              process.stderr.write(`[AgentModelExecutor] Auto skill_list failed:` + " " + err + "\n");
            }
          }
          // ── fix-4: post_tool_empty 重试 ──
          // 借鉴 hermes-agent 的 post_tool_empty_retried 策略：
          // 当 LLM 在工具执行后返回空响应（无 content 且无 tool_calls）时，
          // 追加一条 nudge 消息重试，而非直接以空回复结束。
          if (!assistantMsg.content && successfulToolCalls > 0 && round < roundLimit - 1) {
            const recovery = getStreamingRecoveryManager();
            let maxEmptyRetries = recovery.getConfig().maxPostToolEmptyRetries;
            // ★ 2026-12 R16（hermes empty_response_guard `empty_retry_budget` 对位）：
            // 空响应重试每次都全量重计费输入。单次估算输入成本超阈值（$0.25）时
            // 把剩余重试压到 1 次；无单价/无 usage → 0，保持满预算（fail-open）。
            if (deps.tokenUsageTracker && result.promptTokens > 0) {
              try {
                const attemptCostUsd = deps.tokenUsageTracker.estimateInputCostUsd(
                  provider.provider || provider.name,
                  provider.model || "unknown",
                  result.promptTokens,
                );
                if (attemptCostUsd > EMPTY_RETRY_COST_THRESHOLD_USD) {
                  maxEmptyRetries = 1;
                  process.stderr.write(
                    `[AgentModelExecutor] Empty-response attempt cost ~$${attemptCostUsd.toFixed(4)} > $${EMPTY_RETRY_COST_THRESHOLD_USD} — reducing empty-retry budget to 1 (hermes cost-aware empty guard)\n`,
                  );
                }
              } catch { /* 成本估算失败 → 保持满预算 */ }
            }
            const retryCount = recovery.getRetryCount("post_tool_empty");
            if (retryCount < maxEmptyRetries) {
              process.stderr.write(
                `[AgentModelExecutor] Empty response after ${successfulToolCalls} tool calls; ` +
                `nudge retry ${retryCount + 1}/${maxEmptyRetries}\n`,
              );
              // 标记重试（递增计数器）
              recovery.recover({
                partialText: "",
                interruptedInThinking: false,
                interruptedInToolCall: false,
                truncatedByLength: false,
                toolCallsThisTurn: [],
                hasPriorTurnContent: false,
                retryCount,
              });
              // 追加 nudge 消息，引导 LLM 基于工具结果回复
              conversationMessages.push(assistantMsg);
              pendingTransient.push({
                role: "user",
                content: "工具已执行完毕，请根据以上工具执行结果回答我的问题。",
              });
              continue;
            }
            process.stderr.write(
              `[AgentModelExecutor] post_tool_empty retries exhausted (${retryCount}). Breaking with empty reply.\n`,
            );
          }

          // ── 末轮续跑宽限（v28 Task 7 实证）─────────────────────────────
          // 下方续跑门要求 round < roundLimit - 1（末轮不 nudge，由兜底总结接管）。
          // 但模型在末轮常以「测试还没跑通，说继续我就接着执行」收尾——兜底总结
          // 没有工具权限，任务就带着未完成交付结束。末轮检测到明确停顿且 token
          // 预算仍有 ≥10% 余量时，一次性把上限 +2 轮，让续跑门接管（每 turn 最多一次）。
          if (
            finalReply &&
            round === roundLimit - 1 &&
            pendingPermissions.length === 0
          ) {
            const finalRoundPremature = detectPrematureStop(finalReply, { toolCallsThisRound: false });
            if (
              shouldGrantFinalRoundContinuation({
                atFinalRound: true,
                premature: finalRoundPremature,
                alreadyGranted: finalRoundContinuationGranted,
                autoContinueCount,
                maxAutoContinue: MAX_AUTO_CONTINUE,
                tokensUsed: totalTokensUsed,
                tokenBudget: TOKEN_BUDGET,
              })
            ) {
              finalRoundContinuationGranted = true;
              roundLimit += FINAL_ROUND_CONTINUATION_EXTENSION;
              asyncLog(
                `[AgentModelExecutor] Final-round premature stop (${finalRoundPremature}); extending round limit by ${FINAL_ROUND_CONTINUATION_EXTENSION} (now ${roundLimit}) for session "${sessionId}"\n`,
              );
            }
          }

          // ── 自动续跑：检测到"该继续却停下来问人"时，回灌指令让模型继续 ──
          // 用户反馈（核心痛点）：agent 发现问题后**不自动纠正后接着跑**，
          // 而是停下来等用户输入"继续"。这里把两类停顿识别出来并自动续跑：
          //   1) 明确要求用户回复"继续" / 承诺后续动作却没做（detectPrematureStop）
          //   2) 工具失败 / 返回空结果 / 声称完成却没执行（completion-truthfulness）
          // 例外：需要人工审批（pendingPermissions）时必须停下来等用户，不自动续跑。
          if (
            finalReply &&
            autoContinueCount < MAX_AUTO_CONTINUE &&
            // ★ 2026-10-30 v7 压测修复：旧门 round < maxToolRounds - 2 把末两轮
            //   的 nudge 全部挡掉——复杂任务（cap=20）第 18~19 轮模型说"下一步/
            //   继续"也无人续跑，直接带未完成交付收尾（Task 7 terraform 只产出
            //   6 个 .tf 就停）。放宽到 cap-1：倒数第二轮仍可 nudge 续跑（续跑
            //   占用最后一轮）；末轮本身不 nudge，由兜底总结调用（下方
            //   round === roundLimit - 1 的总结分支）接管。循环安全仍靠
            //   MAX_AUTO_CONTINUE=3 + overlapRatio>0.7 循环守卫兜底，勿删。
            round < roundLimit - 1 &&
            pendingPermissions.length === 0
          ) {
            const premature = detectPrematureStop(finalReply, { toolCallsThisRound: false });
            const preVerdict = reconcileCompletionTruthfulness({
              finalReply,
              pendingPermissions,
              toolsExecuted: anyToolExecuted,
              lastUserMessage: message,
              failedTools,
              emptyResultTools,
              writeOps: writeOps(),
              executedShellCommands: extractExecutedShellCommands(executedToolCalls),
            });

            // ── 磁盘文件核验（Task 10 修复：盘内续跑触发）─────────────────
            // ★ 2026-10-27：完成声明对账只检查"是否调用了写工具"，但不验证
            //   声称创建的文件是否真的存在于磁盘上。磁盘核验此前只在循环结束
            //   后追加更正说明，从不回灌到 auto-continue —— 导致声称"已创建
            //   cache-analysis.md"但文件不存在时，模型不会重试（Task 10 失败）。
            //   现在把磁盘核验移入循环内：声称文件不存在 → 触发续跑让模型真正创建。
            // ★ 2026-11-08 回执对账（hermes WriteResult 同构）：工具执行处已把
            //   成功写操作的**实际落点**（resolvedPath，结构化回执，非文案）记入
            //   createdFiles（见下方"收集产物文件下载链"处）。磁盘核验改为
            //   **回执优先、文案兜底**：
            //   - 文案声称路径 P：若某回执路径 L 与 P 不一致但 fs.existsSync(L)，
            //     说明文件实际落到了 L（stripWorkspacePrefix 类落点漂移）——记入
            //     landingMismatch，指令直接告知真实落点，模型无需再猜、不再死循环
            //     （v9 Task 6 根因：声称 data/workspace/x、实际落仓库根，续跑
            //     "原样重传"又被剥段，循环至收尾）。
            //   - 文案声称但无对应回执且盘上不存在 → 才触发重创建（旧语义保留）。
            //   - 无文案声称（Task 7 实测 0 事件类漏报）但存在回执缺失 → 同样触发。
            let diskMissingPaths: string[] = [];
            // 任务要求但盘上不存在的交付物（与「声称但缺失」分开，提示措辞不同）
            let contractMissingPaths: string[] = [];
            // ★ 2026-11-23（v23-v28 系统性缺陷）：存在性之外的两类确定性验收：
            //   任务写明「README.md（≥300 字节）」「至少 8 个断言」，模型交了
            //   空壳/只写 2 个断言也算「完成」——压测反复因此判负。这里同口径核验。
            let undersizedDeliverables: Array<{ path: string; actualBytes: number; minBytes: number }> = [];
            let underAssertedDeliverables: Array<{ path: string; actualAssertions: number; minAssertions: number }> = [];
            // 冻结输入被改动（任务明写「冻结夹具/禁止修改」）
            let frozenMutations: FrozenMutation[] = [];
            let landingMismatch: Array<{ claimed: string; actual: string }> = [];
            // ★ 2026-11-09 方案 B：可执行产物语法探针（node --check / bash -n）。
            // 回执/声称的脚本类交付物若语法不通 → 记 syntaxBroken，续跑让模型
            // 修完再收尾（治 r1 场景：sed 修一半撞预算线，磁盘留下跑不起来的脚本）。
            let syntaxBroken: Array<{ path: string; error: string }> = [];
            // 验收汇总（供续跑指令与 footer 共用；try 失败时为空）
            let acceptanceSummary: AcceptanceSummary = summarizeAcceptance([]);
            try {
              const claimedPaths = extractClaimedFilePaths(finalReply, deps.workspacePath);
              // ★ 2026-11-23 v29b T3 实证（D3b）：回执存的是工具侧原始 path
              //   （模型传什么记什么，常带 data/workspace/ 前缀的相对路径）；
              //   声称路径按 workspace 根解析成绝对路径。两侧坐标系不一致
              //   → 同名落点比较永远失配 → 真实落点对的交付物误报落点漂移。
              //   归一到同一坐标系（resolveWsReceiptPath：剥前缀 + 按根 resolve）。
              const receiptBase = deps.workspacePath || process.cwd();
              const receiptPaths = createdFiles
                .map((f) => f.path)
                .filter((p): p is string => typeof p === "string" && p.length > 0)
                .map((p) => resolveWsReceiptPath(receiptBase, p));
              const rec = reconcileClaimedAgainstReceipts(
                claimedPaths,
                receiptPaths,
                (p) => { try { return fs.existsSync(p); } catch { return false; } },
              );
              landingMismatch = rec.landingMismatch;
              // ★ 2026-11-16 交付物契约：任务显式要求的文件可能模型只字未提
              //   （既没声称也没创建），回执对账捕获不到。这里直接从用户原始
              //   任务文本抽取必交产物做存在性 + 阈值核验——漏交/空壳同样触发续跑。
              const acceptanceIssues = evaluateDeliverables(deliverableContract, {
                readFile: readFileForContract,
              });
              diskMissingPaths = [...new Set([
                ...rec.trulyMissing,
                ...acceptanceIssues.filter((i) => i.kind === "missing").map((i) => i.path),
              ])];
              // ── 冻结输入：比对快照；被改动先归档再还原 ──
              // 任务已明令「禁止修改」，把夹具改绿属于作弊且让验收失真。
              // 归档改动版本（不删除用户/模型的痕迹）后还原原文，再由续跑
              // 指令要求模型改实现而不是改夹具。
              if (frozenSnapshots.length > 0) {
                const mutations = findFrozenMutations(frozenSnapshots, readFileForContract);
                for (const mut of mutations) {
                  if (mut.kind === "modified" && mut.snapshot.content) {
                    try {
                      const archiveDir = path.join(
                        deps.workspacePath || process.cwd(),
                        "frozen-archive",
                      );
                      fs.mkdirSync(archiveDir, { recursive: true });
                      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
                      fs.copyFileSync(
                        mut.path,
                        path.join(archiveDir, `${path.basename(mut.path)}.${stamp}.modified`),
                      );
                    } catch { /* 归档失败不阻断还原 */ }
                    try {
                      atomicWriteFileSync(mut.path, mut.snapshot.content);
                    } catch { /* 还原失败仍按违规处理 */ }
                  }
                  frozenMutations.push(mut);
                }
              }
              const acceptanceSummaryLocal = summarizeAcceptance(acceptanceIssues, frozenMutations);
              acceptanceSummary = acceptanceSummaryLocal;
              contractMissingPaths = acceptanceSummaryLocal.missing;
              undersizedDeliverables = acceptanceSummaryLocal.undersized;
              underAssertedDeliverables = acceptanceSummaryLocal.underAsserted;
              const probeTargets = [...new Set([
                ...receiptPaths.filter((p) => needsSyntaxProbe(p)),
                ...claimedPaths.filter((p) => needsSyntaxProbe(p)),
              ])];
              const probeResult = probeDeliverableSyntax(
                probeTargets,
                (p) => { try { return fs.existsSync(p); } catch { return false; } },
                (p) => {
                  try { return runScriptSyntaxProbe(p); } catch { return null; }
                },
              );
              syntaxBroken = probeResult.broken;
            } catch { /* skip — 磁盘核验/语法探针失败不阻断主流程 */ }

            // 只有在"确实有活可干"的语境下才续跑，避免把纯闲聊的承诺句式误判成停顿
            const hasWorkContext =
              anyToolExecuted ||
              failedTools.length > 0 ||
              emptyResultTools.length > 0 ||
              diskMissingPaths.length > 0 ||
              undersizedDeliverables.length > 0 ||
              underAssertedDeliverables.length > 0 ||
              frozenMutations.length > 0 ||
              landingMismatch.length > 0 ||
              syntaxBroken.length > 0 ||
              hasActionIntentFn(rawMessage);
            // ★ 2026-10-26 修复：创造性任务的首次响应可能较短但已包含实质内容
            //   （1307 chars），不应触发 auto-continuation——续跑会额外消耗
            //   60-100s（第二轮 LLM call），总时间超 300s。只有当创造性任务
            //   的响应极短（< 300 chars，可能是确认/敷衍）时才续跑。
            // ★ 2026-10-28 修复（v5 Task 4 事故）：磁盘核验发现用户要求写入的
            //   文件不存在时（diskMissingPaths > 0），即使回复已是实质内容也
            //   必须放行续跑——否则"文档贴在聊天里、文件不落盘"的回复会直接
            //   收尾（实测：更正脚注已追加但文件始终没写）。
            // ★ 2026-11-08：落点漂移（landingMismatch > 0）同样须放行——文件在
            //   错误位置，创造性任务即便正文够长也不能算"实质完成"。
            const isCreativeSubstantive =
              isCreativeTask &&
              finalReply.length > 300 &&
              diskMissingPaths.length === 0 &&
              undersizedDeliverables.length === 0 &&
              underAssertedDeliverables.length === 0 &&
              frozenMutations.length === 0 &&
              landingMismatch.length === 0 &&
              syntaxBroken.length === 0;
            asyncLog(`[AgentModelExecutor] Auto-continue check: isCreativeTask=${isCreativeTask}, replyLen=${finalReply.length}, isCreativeSubstantive=${isCreativeSubstantive}, premature=${premature}, needsCorrection=${preVerdict.needsCorrection}, reason=${preVerdict.reason}\n`);
            // ★ 第三条触发条件（2026-10-07 补充）：**工具失败了，但模型只是把错误
            // 复述一遍就收尾**，既没说完成（对账不会触发），用词也不像在求确认
            // （停顿检测抓不到）。真实案例：node -e 引号报错 + Docker 不可用，
            // 模型放弃并反问用户「要不要我继续」。这类必须让它换方案再试。
            // 注意 pendingPermissions 非空时整个块已被跳过 —— 那是真的在等人工审批，
            // 不该自动重试；extractToolFailure 也已把「等待审批」排除在 failedTools 外。
            // ★ 2026-10-27 循环守卫：若模型在收到续跑指令后再次 yield 且内容
            //   与上次 yield 高度相似（>70% 重叠），说明模型陷入循环，不再续跑。
            const yieldSimilarity = lastYieldReply && finalReply
              ? overlapRatio(finalReply, lastYieldReply)
              : 0;
            const isLooping = yieldSimilarity > 0.7 && autoContinueCount > 0;
            asyncLog(`[AgentModelExecutor] Auto-continue loop guard: similarity=${yieldSimilarity.toFixed(2)}, isLooping=${isLooping}, lastYieldLen=${lastYieldReply.length}\n`);
            const stalledAfterFailure = failedTools.length > 0;
            // ★ 2026-12-24（v45 P3 实证）：用户点名要读的输入文件不存在 → 合法终点。
            //   旧行为把它当「有活可干」连推 3 轮续跑（trigger=disk_files_missing /
            //   tool_failed），模型被逼到凭空造出假 CSV 再统计，彻底违反用户
            //   「不存在就不要编造」的显式指令。本回合没有任何成功写入、也没有
            //   冻结改动/落点漂移/语法破损时，认可这次诚实停止。
            const missingInputStop =
              blockedOnMissingInput(failedTools, rawMessage) &&
              createdFiles.length === 0 &&
              frozenMutations.length === 0 &&
              landingMismatch.length === 0 &&
              syntaxBroken.length === 0;
            if (missingInputStop) {
              asyncLog(`[AgentModelExecutor] Auto-continue suppressed: agent stopped on a missing user-supplied input (${failedTools.length} failed read(s))\n`);
            }
            const shouldContinue =
              !isCreativeSubstantive &&
              !isLooping &&
              !missingInputStop &&
              hasWorkContext &&
              (premature !== null ||
                stalledAfterFailure ||
                diskMissingPaths.length > 0 ||
                undersizedDeliverables.length > 0 ||
                underAssertedDeliverables.length > 0 ||
                frozenMutations.length > 0 ||
                landingMismatch.length > 0 ||
                syntaxBroken.length > 0 ||
                (preVerdict.needsCorrection && preVerdict.reason !== "pending_permissions"));

            // ── R11 GAP-8：延迟语法裁决（对标 hermes turn_stop_gates::_late_lsp_verdicts）──
            // 借鉴 hermes-agent verification_stop.py：模型在变更类工具
            // （文件写类）之后声称完成，但未提供验证证据时，注入合成
            // nudge 要求先验证再结束。与 completion-truthfulness 的
            // 「事后对账」不同，这是事前拦截 —— 让模型继续跑。
            // 仅当变更路径中存在「可验证」文件（非纯文档/数据）时才触发。
            const changedPathsForGate = extractChangedPaths(executedToolCalls);
            // ── 验证证据账本（hermes verification_evidence「编辑失效」语义）──
            // getStalePaths() 三种返回值：
            //   null  → 从未验证过 → 按旧行为全量 nudge
            //   []    → 上次验证仍然有效（之后没再编辑）→ 不重复 nudge
            //   [paths] → 上次验证已被后续编辑作废 → 只对失效路径定向复验
            const stalePaths = evidenceStore.getStalePaths();
            // ── R11 GAP-8：延迟语法裁决（对标 hermes turn_stop_gates::_late_lsp_verdicts）──
            // 收集点在停止门（不在每次编辑后，避免性能开销）；仅查本回合变更文件。
            // syntaxBroken 探「回执/声称的交付物」；此裁决探「全部被编辑文件」——
            // sed 修一半截断、apply_patch 落盘破损等不在回执里的破损由此捕获。
            // 与 testRedGate 同款防循环：最多 nudge 2 次，模型修完下回合裁决为空即自然通过。
            let lateSyntaxVerdicts: string[] = [];
            if (
              changedPathsForGate.length > 0 &&
              hasWorkContext &&
              !isCreativeSubstantive &&
              lateVerdictNudgeCount < 2
            ) {
              try {
                lateSyntaxVerdicts = await collectLateVerdicts(changedPathsForGate);
              } catch { /* 裁决失败不阻断主流程（无 LSP 时是尽力而为） */ }
            }
            const lateVerdictTriggered = lateSyntaxVerdicts.length > 0;
            const verificationGateTriggered =
              shouldTriggerVerificationGate(
                changedPathsForGate,
                executedToolCalls.map((c) => c.name),
                finalReply,
                verificationNudgeCount,
                // 生产语义：运行过验证类工具 / 回复里的验证措辞都不算证据，
                // 由下面的证据账本（真实 exit code + 编辑失效）判定。
                { trustVerificationIntent: false, trustReplyClaims: false },
              ) &&
              // 验证仍然有效（stalePaths === []，之后没再编辑）→ 不重复 nudge
              (stalePaths === null || stalePaths.length > 0);
            // ── 测试红门（★ 2026-11-19，v18 压测 Task 1）───────────────
            // 故障签名：模型跑了自测套件、退出码可归因且 ≠0（测试红），却
            // 在回复里声称测试全绿并收尾。验证门只防「未验证就收尾」，防不了
            // 「验证失败仍收尾」。此处：最后可归因验证是失败 + 模型正在收尾
            // （shouldContinue）→ 注入 transient nudge，要求先让测试变绿
            // （修实现或修断言——断言值必须由实现函数导出复算，不得硬编码
            // 与实现矛盾的正误值），或如实汇报失败。同一失败只 nudge 一次，
            // 避免与不可修复失败的死循环（熔断上限 2 次）。
            const lastFailedVerify = evidenceStore.getLastFailedAttributable();
            // ★ 2026-11-19（v18 复跑 Task 3 实证）第二个红门盲区：模型用
            //   `python3 test.py; echo "rc=$?"` / `| tail` 反复跑红测试（6 次
            //   全败）——每次退出码都被掩盖（unattributed），账本无失败事件，
            //   旧条件（只看 getLastFailedAttributable）静默。「反复跑验证却
            //   从不留下可归因结果」是掩盖失败的行为签名：连续 ≥3 次
            //   unattributed + 模型正在收尾 → 同样触发红门 nudge。
            const unattributedStreak = evidenceStore.getUnattributedStreak();
            // ★ 2026-11-19（v19 Task 1/2/4 实证）第三个红门盲区：红门 AND 在
            //   shouldContinue 之后，但「自信收尾 + 掩码式验证」的会话恰恰
            //   premature=null / needsCorrection=false / failedTools=0（退出码
            //   被 | tail / ; echo 掩盖，shell 包装层 success=true）→
            //   shouldContinue=false → 红门从未被求值，streak≥3 照样静默收尾。
            //   红门独立于 shouldContinue 求值：只要模型在收尾轮且账本显示
            //   （a）最后可归因验证失败 或（b）连续未归因验证 ≥3 → 触发。
            //   hasWorkContext + shell 历史（hasVerificationHistory）排除纯闲聊误触。
            const hasVerificationHistory =
              executedToolCalls.some((c) => c.name === "shell_exec");
            const testRedGateTriggered =
              hasWorkContext &&
              hasVerificationHistory &&
              testRedGateNudgeCount < 2 &&
              !testRedGateHandledCommands.has("__unattributed_streak__") &&
              (lastFailedVerify !== null ||
                unattributedStreak >= 3);
            // ── Kanban 终止门（对标 hermes kanban_stop.py）──
            // Kanban worker 必须以终端 board 工具结束（kanban_complete / kanban_block /
            // kanban_request_review / kanban_request_changes），而非仅文字叙述。
            // 仅在会话执行过 kanban 工具且未调用终端工具时触发。
            const isKanbanWorkerSession = executedToolCalls.some((c) =>
              TERMINAL_KANBAN_TOOLS.has(c.name) || c.name.startsWith("kanban_"),
            );
            const kanbanStopTriggered =
              isKanbanWorkerSession &&
              kanbanStopNudgeCount < 2 &&
              finalReply &&
              !sessionCalledKanbanTerminal(conversationMessages);
            const kanbanShouldContinue = kanbanStopTriggered;

            const effectiveShouldContinue = shouldContinue || verificationGateTriggered || kanbanShouldContinue || testRedGateTriggered || lateVerdictTriggered;

            if (effectiveShouldContinue) {
              if (kanbanStopTriggered) {
                kanbanStopNudgeCount++;
                const kanbanNudge = buildKanbanStopNudge(conversationMessages, kanbanStopNudgeCount - 1, {});
                if (kanbanNudge) {
                  trace.addSystem(
                    `Kanban 终止门 #${kanbanStopNudgeCount}（worker 未调用终端工具即收尾）`,
                    `已执行 kanban 工具但未调用 kanban_complete/kanban_block/kanban_request_review`,
                  );
                  asyncLog(
                    `[AgentModelExecutor] Kanban stop gate #${kanbanStopNudgeCount} ` +
                    `— kanban worker stopped without terminal board tool; nudging to complete\n`,
                  );
                  conversationMessages.push(assistantMsg);
                  pendingTransient.push({ role: "user", content: kanbanNudge });
                  if (finalReply) {
                    lastReplyBackup = finalReply;
                  }
                  finalReply = "";
                  continue;
                }
              }

              if (verificationGateTriggered) {
                // 定向复验：失效路径优先（stalePaths 非空），否则用全部变更路径。
                // ★ v35：stalePaths 可能**全部**是非代码文件（.json/.md/.csv——压测任务
                //   正是只写这类交付物），而 buildVerifyOnStopNudge 会过滤掉它们返回 null。
                //   旧实现把 null 直接 `nudge!` 推入 pendingTransient → 一条 content:null
                //   的 user 消息 → 网关 400 → 分类器 UNKNOWN → 空回复死循环。
                //   这里按「可验证路径」口径取集合，stale 集不可验证时回落到全量变更路径。
                const staleVerifiable = stalePaths ? filterVerifiablePaths(stalePaths) : [];
                const nudgePaths = staleVerifiable.length > 0 ? stalePaths! : changedPathsForGate;
                const baseNudge = await buildVerifyOnStopNudgeWithHooks(nudgePaths, verificationNudgeCount);
                // 管道掩盖退出码的命令不能算证据：明确告诉模型直跑检查命令。
                const unattributed = evidenceStore.getLastUnattributedRun();
                // ★ 2026-11-19（hermes _UNATTRIBUTED_RUN_WARNING 文案对齐）：
                //   PIPESTATUS 捕获后管道**首段**已可归因，旧文案「不要接管道」
                //   过严——hermes 的口径是「直跑检查；若必须接管道，让检查命令
                //   保持管道第一段」。终端已截断长输出，无需用 tail 自行截断。
                const nudge = baseNudge && unattributed
                  ? baseNudge +
                    `\n\n⚠️ 你最近的一次检查运行（\`${unattributed.slice(0, 200)}\`）的退出状态没有被计入` +
                    `——它经过了管道、\`||\` 或 \`; echo\` 等串接，shell 汇报的退出码来自检查之外的片段，` +
                    `不能证明检查本身通过（测试全红也可能报 0）。请**直接运行检查命令本身**；` +
                    `如果必须接管道（如 \`...\ | tail -20\` 截断输出），让**检查命令保持管道的第一段**` +
                    `（退出码会从管道首段读取）。终端输出过长时无需自行截断——输出溢出已自动落盘到文件。`
                  : baseNudge;
                // ★ v35：nudge 为空时按「门未触发」处理——不推消息、不计数、不注入
                //   trace。绝不能把 null content 推成 user 消息（网关直接 400）。
                if (nudge) {
                  verificationNudgeCount++;
                  trace.addSystem(
                    `验证门 #${verificationNudgeCount}（变更文件后未验证即声称完成）`,
                    `变更文件：${nudgePaths.join("、")}`,
                  );
                  asyncLog(
                    `[AgentModelExecutor] Verification gate #${verificationNudgeCount} ` +
                    `— file mutations detected without verification evidence; nudging agent to verify\n`,
                  );
                  onProgress?.({
                    type: "auto_continue",
                    phase: "thinking",
                    detail: `验证门触发（第 ${verificationNudgeCount} 次）：请先验证工作成果再结束`,
                    progress: Math.min(30 + round * 3, 90),
                    thinkingSteps: trace.toJSON(),
                  });
                  conversationMessages.push(assistantMsg);
                  pendingTransient.push({ role: "user", content: nudge });
                  if (finalReply) {
                    lastReplyBackup = finalReply;
                    pendingVerificationReply = finalReply;
                  }
                  finalReply = "";
                  continue;
                }
              }

              if (testRedGateTriggered && !verificationGateTriggered && !kanbanStopTriggered) {
                testRedGateNudgeCount++;
                // 两种触发形态：可归因失败（lastFailedVerify）或连续未归因
                // （streak——模型反复用 echo/tail 掩盖退出码）。文案分别给出
                // 精确行为指令；handled 哨兵区分两者避免重复 nudge 同一形态。
                const streakOnly = lastFailedVerify === null;
                testRedGateHandledCommands.add(streakOnly ? "__unattributed_streak__" : lastFailedVerify!.command);
                const testRedNudge = streakOnly
                  ? `\n\n**测试红门**：你连续 ${unattributedStreak} 次运行验证命令，但每次的退出状态都没有被计入` +
                    `（命令末尾接了 \`; echo\` 等\`恒真\`片段，或退出码以其他方式被掩盖）——账本里没有任何可信的验证结果。\n` +
                    `如果你在掩盖失败的测试：停下。请**直接运行检查命令本身**（如 \`python3 test_x.py\`、\`node --test x.test.js\`），` +
                    `不要接 \`; echo\` / \`|| true\` 后缀；如果必须接管道截断输出，让**检查命令保持管道的第一段**，让退出状态如实传达：\n` +
                    `- 测试全绿 → 直接以该命令的退出码 0 作为完成依据收尾；\n` +
                    `- 测试红 → 修实现或独立复算修正断言（期望值必须由实现口径导出），重跑至退出码 0。\n` +
                    `掩盖退出码不能让失败消失——账本会在收尾时拦下它。`
                  : `\n\n**测试红门**：你最近运行的验证命令 \`${lastFailedVerify!.command.slice(0, 200)}\` 退出码为 ${lastFailedVerify!.exitCode}（失败），` +
                    `但你正准备收尾。失败的验证**不能作为完成依据**——请先让测试变绿：\n` +
                    `- 若是实现代码有错 → 修实现；\n` +
                    `- 若是测试断言值写错 → 重新独立复算正确值后修正断言。**断言期望值必须由实现函数的口径导出或独立手工复算**，不得保留与实现矛盾的正误值；\n` +
                    `- 修完立即重跑同一测试命令确认退出码 0，再收尾。\n` +
                    `若测试失败属于不可修复的环境问题（依赖缺失等），请在最终回复中如实说明失败原因与未解决项，不要声称测试通过。`;
                trace.addSystem(
                  `测试红门 #${testRedGateNudgeCount}（${streakOnly ? `连续 ${unattributedStreak} 次未归因验证` : "验证失败后声称完成"}）`,
                  streakOnly
                    ? `最近未归因命令：${(evidenceStore.getLastUnattributedRun() ?? "").slice(0, 160)}`
                    : `失败命令：${lastFailedVerify!.command.slice(0, 160)}（exit=${lastFailedVerify!.exitCode}）`,
                );
                asyncLog(
                  `[AgentModelExecutor] Test-red gate #${testRedGateNudgeCount} ` +
                  (streakOnly
                    ? `— unattributed verification streak=${unattributedStreak}; nudging agent to run checks without exit-code masking\n`
                    : `— last attributable verification failed (exit=${lastFailedVerify!.exitCode}); nudging agent to fix before finishing\n`),
                );
                conversationMessages.push(assistantMsg);
                pendingTransient.push({ role: "user", content: testRedNudge });
                if (finalReply) {
                  lastReplyBackup = finalReply;
                  pendingVerificationReply = finalReply;
                }
                finalReply = "";
                continue;
              }

              // ── R11 GAP-8：延迟语法裁决 nudge（优先级最低——其他门没拦住才到这）──
              if (lateVerdictTriggered && !verificationGateTriggered && !kanbanStopTriggered) {
                lateVerdictNudgeCount++;
                const lateNudge =
                  `\n\n**延迟语法检查**：本回合编辑的文件中存在语法错误（工具结果返回后才暴露）：\n` +
                  lateSyntaxVerdicts.join("\n") +
                  `\n请修复以上语法错误后再收尾。可用 file_read 核对破损处上下文后用 file_write action=edit 定点修复。`;
                trace.addSystem(
                  `延迟语法裁决 #${lateVerdictNudgeCount}（回合内编辑的文件在停止门检出语法错误）`,
                  `检出 ${lateSyntaxVerdicts.length} 条错误`,
                );
                asyncLog(
                  `[AgentModelExecutor] Late syntax verdicts gate #${lateVerdictNudgeCount} ` +
                  `— ${lateSyntaxVerdicts.length} deferred diagnostic(s); nudging agent to fix\n`,
                );
                conversationMessages.push(assistantMsg);
                pendingTransient.push({ role: "user", content: lateNudge });
                if (finalReply) {
                  lastReplyBackup = finalReply;
                  pendingVerificationReply = finalReply;
                }
                finalReply = "";
                continue;
              }

              autoContinueCount++;
              // ★ 2026-10-27 循环守卫：记录本次 yield 回复，用于下一轮检测
              //   模型是否陷入"yield → nudge → 同样的 yield"循环。
              lastYieldReply = finalReply;
              // ★ 2026-10-11：`stalledAfterFailure`（工具失败后直接收尾，没有
              //   明确停顿词、也没触发对账更正）时，原来 fallback 成字面量
              //   "unknown"，轨迹条目 detail 甚至是空的 —— 用户点开续跑记录
              //   看不到"为什么续跑"。实测日志确为 `trigger=unknown`。
              //   现在归因清楚，并把失败工具名列进 detail。
              const trigger = premature
                ?? (frozenMutations.length > 0 ? "frozen_input_modified" : null)
                ?? (landingMismatch.length > 0 ? "file_landed_wrong_path" : null)
                ?? (syntaxBroken.length > 0 ? "deliverable_syntax_broken" : null)
                ?? (diskMissingPaths.length > 0 ? "disk_files_missing" : null)
                ?? (undersizedDeliverables.length > 0 ? "deliverable_undersized" : null)
                ?? (underAssertedDeliverables.length > 0 ? "deliverable_under_asserted" : null)
                ?? (stalledAfterFailure ? "tool_failed" : preVerdict.reason)
                ?? "unknown";
              trace.addSystem(
                `自动续跑 #${autoContinueCount}/${MAX_AUTO_CONTINUE}（原因：${trigger}）`,
                [
                  premature ? `停顿检测：${premature}` : "",
                  landingMismatch.length > 0
                    ? `落点核验：文件实际落点与声称不一致：${landingMismatch.map((m) => `${m.claimed} → ${m.actual}`).join("、")}`
                    : "",
                  syntaxBroken.length > 0
                    ? `交付物语法核验：以下可执行产物语法校验失败：${syntaxBroken.map((b) => `${b.path}（${b.error.slice(0, 120)}）`).join("、")}`
                    : "",
                  diskMissingPaths.length > 0
                    ? `磁盘文件核验：声称创建的文件不存在：${diskMissingPaths.join("、")}`
                    : "",
                  contractMissingPaths.length > 0
                    ? `交付物契约：任务要求但尚未生成的产物：${contractMissingPaths.join("、")}`
                    : "",
                  undersizedDeliverables.length > 0
                    ? `交付物阈值：未达到任务要求的大小：${undersizedDeliverables.map((u) => `${u.path}（${u.actualBytes}B < ${u.minBytes}B）`).join("、")}`
                    : "",
                  underAssertedDeliverables.length > 0
                    ? `交付物阈值：断言数不足：${underAssertedDeliverables.map((u) => `${u.path}（${u.actualAssertions} < ${u.minAssertions}）`).join("、")}`
                    : "",
                  frozenMutations.length > 0
                    ? `冻结输入：任务禁止修改的输入被${frozenMutations.some((m) => m.kind === "missing") ? "删除" : "改动"}：${frozenMutations.map((m) => m.path).join("、")}`
                    : "",
                  preVerdict.notice ?? "",
                  failedTools.length > 0
                    ? `本轮失败工具：${failedTools.map((f) => `${f.name}(${f.error})`).join("、")}`
                    : "",
                  emptyResultTools.length > 0
                    ? `本轮空结果工具：${emptyResultTools.map((e) => `${e.name}.${e.field}`).join("、")}`
                    : "",
                ].filter(Boolean).join("\n"),
              );
              // 磁盘文件缺失/落点漂移时，把详情注入续跑指令，让模型明确知道要补建哪些、
              // 或文件实际在哪。
              // ★ 2026-10-28 强化（v4 Task 7/8 事故）：此前指令只说"必须重新创建"，
              //   模型仍可能创建其他文件名的文件替代、或只在回复里描述内容。
              //   v9 复测新增：模型曾把相对路径 `tmp_v4_monitor/...` 传给 file_write，
              //   文件落到了工作区 data/workspace/ 下、磁盘核验仍失败。现在明确要求
              //   使用绝对路径原样传入——相对路径会解析到工作区，写到错误位置。
              // ★ 2026-11-08 落点漂移指令（v9 Task 6）：文件已存在但落点 ≠ 声称路径
              //   时，直接告知真实落点——不要按声称路径重建（会再次落错），而是
              //   把文件**移动**到声称路径，或确认实际落点正确后按实际路径汇报。
              const contractMissingSet = new Set(contractMissingPaths);
              const claimedMissingOnly = diskMissingPaths.filter((p) => !contractMissingSet.has(p));
              const diskCorrection = claimedMissingOnly.length > 0
                ? `\n\n**磁盘文件核验失败**：以下声称创建的文件在磁盘上不存在，必须重新创建：\n${claimedMissingOnly.map((p) => `- \`${p}\``).join("\n")}\n\n必须真正调用 file_write 工具创建这些文件，并把上面列出的路径**原样作为 path 参数传入**（例如 file_write action=create、path="/tmp/v4-monitor/monitor.sh"）。**不要用相对路径**——相对路径会解析到工作区 data/workspace/ 下，文件会写到错误位置、磁盘核验仍会失败。**文件名必须与上面完全一致**——不要创建其他文件名替代。**绝对禁止把文件内容（包括完整代码/代码块）贴在回复里**——贴在回复里不算完成，磁盘核验会判定失败；v5 实测模型多次把测试代码贴在聊天里而不调用 file_write，6 次续跑均未纠正。创建后立即用 file_read 或 \`ls -la <目录>\` 验证文件确实存在，再继续。`
                : undefined;
              // ★ 2026-11-16 交付物契约 / 2026-11-23 阈值与冻结输入：
              //   任务文本显式要求、但模型从未声称也从未创建的产物；以及
              //   「文件在但未达门槛」「冻结输入被改」两类验收失败。
              //   文案集中在 acceptance-notice.ts（单测断言关键指令）。
              const acceptanceCorrection = buildAcceptanceCorrection(acceptanceSummary);
              const landingCorrection = landingMismatch.length > 0
                ? `\n\n**落点核验**：以下文件声称已写入某路径，但实际落在了另一路径（工具回执记录的真实落点）：\n${landingMismatch.map((m) => `- 声称 \`${m.claimed}\` → 实际 \`${m.actual}\``).join("\n")}\n\n请先把文件从实际路径**移动**到声称路径（例如 shell_exec \`mv <实际> <声称>\`，注意保留目录创建），再用 file_read 按声称路径验证；若任务本就只要求实际路径的内容，则按实际路径如实汇报，不要再声称写入声称路径。**不要按声称路径重新创建同名文件**——会造成两份内容且声称路径仍与回执不一致。`
                : undefined;
              // ★ 2026-11-09 方案 B：可执行产物语法探针。node --check / bash -n 报
              //   语法错 → 产物不可运行，与「文件缺失」同级计入未验证，必须让模型
              //   **原位修复**（sed/apply_patch 改错行），禁止重建整个文件（重建
              //   会丢失已修好的部分，r1 实测 sed 修一半被打断后模型倾向整文件重写）。
              const syntaxCorrection = syntaxBroken.length > 0
                ? `\n\n**交付物语法校验失败**：以下脚本类产物通过 \`node --check\`/\`bash -n\` 校验发现语法错误，当前状态下无法运行：\n${syntaxBroken.map((b) => `- \`${b.path}\`：${b.error.slice(0, 200)}`).join("\n")}\n\n请**在原文件上定位并修复报错行**（用 apply_patch 或 sed 精确改错处，不要整文件重写），修完立即用 \`node --check <文件>\`（js/mjs/cjs）或 \`bash -n <文件>\`（sh）复核通过，再运行验证产物效果后收尾。`
                : undefined;
              const directive = buildContinuationDirective({
                kind: premature ?? "needs_correction",
                userMessage: message,
                correction: [
                  preVerdict.needsCorrection ? preVerdict.notice : undefined,
                  diskCorrection,
                  acceptanceCorrection || undefined,
                  landingCorrection,
                  syntaxCorrection,
                ].filter(Boolean).join("\n") || undefined,
                failedTools,
                emptyResultTools,
              });
              asyncLog(
                `[AgentModelExecutor] Auto-continue #${autoContinueCount}/${MAX_AUTO_CONTINUE} ` +
                `(trigger=${trigger}) — resuming task instead of yielding to user\n`,
              );
              onProgress?.({
                type: "auto_continue",
                phase: "thinking",
                detail: `检测到任务未完成（${trigger}），自动继续执行（${autoContinueCount}/${MAX_AUTO_CONTINUE}）…`,
                progress: Math.min(30 + round * 3, 90),
                thinkingSteps: trace.toJSON(),
              });
              conversationMessages.push(assistantMsg);
              pendingTransient.push({ role: "user", content: directive });
              // 保留一份备份，防止续跑后产不出新回复时返回空
              if (finalReply) lastReplyBackup = finalReply;
              // 清空本轮 finalReply：避免下一轮模型若返回空内容时误用旧的"停顿版"回复
              finalReply = "";
              continue;
            }
          }

          conversationMessages.push(assistantMsg);
          break;
        }

        conversationMessages.push(assistantMsg);

        // 本轮新增工具消息的起点 + 重置 turn 级持久化跟踪（每轮独立预算）。
        const roundToolMsgStart = conversationMessages.length;
        try { getToolResultPersistenceManager().resetTurn(); } catch { /* 统计清理失败不影响主流程 */ }

        // ── Parallel tool execution (inspired by OpenClaw's executeToolCallsParallel) ──
        // Tools that are read-only and independent can be executed in parallel.
        // Tools with side-effects or dependencies must be executed sequentially.
        // 注意：browser_* 工具已从并行安全集合中移除，因为 Playwright 不支持
        // 并发操作同一浏览器实例。浏览器工具通过 browserToolMutex 串行化。
        // ★ R41（hermes 2c47f59e52 / f1167776fc 同源）：
        //   - memory / skill_manage 是**复合工具**，写 action（memory add/patch/
        //     remove、skill_manage install/uninstall/execute）会落盘；旧实现按
        //     工具名整体并行，两个写调用会交错执行（与 guardrails 的
        //     MUTATING_TOOL_NAMES 自相矛盾）。这里按 action 区分：
        //     只读 action 并行安全，写 action 落入顺序段。
        //   - 混合批次不再「并行安全的全前置」——那会让 [file_write(a),
        //     memory{search}] 的读取先于写入执行，读到旧状态。改为按原始
        //     下标切连续并行段（遇到顺序调用即闭合当前段），结果按原序回填。
        const PARALLEL_SAFE_TOOLS = new Set([
          "web_search", "web_fetch", "file_read", "file_list",
          "skill_list", "skill_view",
          "memory_retrieve",
          "sequential_thinking", "assess_coding_capability",
          "markitdown_convert",
        ]);
        const PARALLEL_SAFE_BY_ACTION: Record<string, Set<string>> = {
          memory: READ_ONLY_ACTIONS,
          skill_manage: new Set(["list", "view", "info", "search"]),
        };
        const isParallelSafeCall = (tc: typeof toolCalls[0]): boolean => {
          const name = tc.function.name;
          if (PARALLEL_SAFE_TOOLS.has(name)) return true;
          const readOnlyActions = PARALLEL_SAFE_BY_ACTION[name];
          if (!readOnlyActions) return false;
          try {
            const parsed = JSON.parse(tc.function.arguments || "{}") as { action?: unknown };
            return typeof parsed.action === "string" && readOnlyActions.has(parsed.action);
          } catch {
            return false;
          }
        };

        // ── 工具执行并发控制（灵感来自 hermes-agent 的 semaphore 限制） ──
        // 防止 LLM 返回大量并行工具调用时耗尽 socket/文件句柄/浏览器实例。
        // 全局上限防止资源耗尽，浏览器串行化防止 Playwright 冲突，
        // 网络工具上限防止触发对端限流。
        const getToolSemaphore = (toolName: string): Semaphore => {
          if (toolName.startsWith("browser_")) return browserToolMutex;
          if (["web_search", "web_fetch"].includes(toolName)) {
            return networkToolSemaphore;
          }
          return globalToolSemaphore;
        };

        // Separate tool calls into ordered segments: runs of consecutive
        // parallel-safe calls become one concurrent batch; anything else is a
        // sequential barrier. Execution walks segments in original order.
        type CallSegment = { parallel: boolean; calls: typeof toolCalls };
        const segments: CallSegment[] = [];

        // ── IterationBudget: 收集本轮工具名（execute_code 退款用） ──
        // 借鉴 hermes-agent iteration_budget.py refund_for_execute_code：
        // 当一轮中只调用了 execute_code 类工具时，退还该次迭代——执行不是决策。
        // 此前退款机已实现但零活调用点（死代码），现接入活路径。
        const roundToolNames = toolCalls.map((tc) => tc.function.name);

        for (const tc of toolCalls) {
          const safe = isParallelSafeCall(tc);
          const last = segments[segments.length - 1];
          if (safe && last && last.parallel) {
            last.calls.push(tc);
          } else {
            segments.push({ parallel: safe, calls: [tc] });
          }
        }

        // Helper: execute a single tool call and return the result message
        // (extracted from the original for-loop body below)
        // R20B：拒绝记账 helper——执行前被**政策**拒绝的调用计 refused
        // （护栏硬拦/循环守卫/插件 block/审批 pending/熔断——hermes
        // refused_turn_error 的「positive refusal」面）；坏参数/未注册工具
        // 是模型侧错误不是政策拒绝，只计 attempted（hermes 同款注记：
        // 「一次坏参数 + 一次被拒」不得误读成全拒）。名字去重最多 5 个。
        const noteToolRefusal = (name: string): void => {
          toolCallsRefused++;
          if (!toolCallsRefusedNames.includes(name) && toolCallsRefusedNames.length < 5) {
            toolCallsRefusedNames.push(name);
          }
        };
        const executeSingleToolCall = async (tc: typeof toolCalls[0]): Promise<{ role: string; tool_call_id: string; name: string; content: string }> => {
          // R20B：所有进入执行入口的调用计 attempted（解析失败也计——否则
          // 「一次坏参数 + 一次被拒」会被误读成全拒，hermes 同款注记）。
          toolCallsAttempted++;
          const toolStartTime = Date.now();
          let toolName = tc.function.name;
          // ★ 2026-11-10（hermes 对齐 G2）：旧名/别名本地修复。
          // 模型常用历史工具名（write_file/read_file/send_mail…）调用，
          // 一次确定性改名比让它从「Tool not registered」自行猜测省一轮往返。
          // 原名已注册时绝不改写（TOOL_ALIASES 的目标名可能恰好也被占用）。
          const resolvedToolName = resolveRegisteredToolName(
            toolName,
            (candidate) => deps.registeredTools.has(candidate),
          );
          if (resolvedToolName !== toolName) {
            process.stderr.write(
              `[LLMCaller] Resolved tool alias "${toolName}" -> "${resolvedToolName}"\n`,
            );
            toolName = resolvedToolName;
          }
          // ★ R28：执行期策略兜底。tools[] 已在装配期按 agent 策略裁剪，但
          // 模型仍可能从历史记忆/别名改写后发起被禁工具；必须在 handler 之前
          // fail-closed 拒绝。与装配期共用 deps.isToolAllowedForAgent 单一谓词。
          if (!toolPolicyAllowed(toolName)) {
            noteToolRefusal(toolName);
            const refusalContent = JSON.stringify({
              success: false,
              error: "tool_policy_denied",
              retryable: false,
              reason: `Tool "${toolName}" is not allowed for agent "${policyAgentId}"`,
            });
            process.stderr.write(`[LLMCaller] Agent tool policy denied ${toolName} for ${policyAgentId}\n`);
            trace.addToolResult(toolName, refusalContent, { round: round + 1, ok: false });
            return { role: "tool", tool_call_id: tc.id, name: toolName, content: refusalContent };
          }

          const toolEntry = deps.registeredTools.get(toolName);

          taskStatusTracker.set(sessionId, "tool_calling", `正在执行: ${toolName}...`, 50 + Math.floor((toolCalls.indexOf(tc) / toolCalls.length) * 20));
          // R19B：入站参数解析收口（api-message-sanitizer.parseToolCallArguments）——
          // 严格解析失败先过 repairToolCallArguments 修复管线（hermes 执行侧同款
          // 接线：conversation_loop 对**当前调用**也做 _repair_tool_call_arguments）。
          // 此前坏 JSON 直接走 malformed_tool_arguments 白烧一轮重试：截断/尾逗号/
          // 裸控制字符/过度转义这几类高频形态其实都修得回来。真不可修复时保留
          // `_parseError` 标记走下方 R12 诊断分支（不掩盖归因）。
          let args: Record<string, unknown> = parseToolCallArguments(tc.function.arguments);
          // R12/R19B：原串坏 JSON 且修复管线也救不回来 → parseToolCallArguments
          // 保留 `_parseError` 标记。旧逻辑带着标记继续走参数校验会误报
          // "Missing required parameter ..."，模型于是换着方法重发同一段坏
          // JSON，浪费多轮——现在直接返回可诊断的 malformed_tool_arguments。
          if (args._parseError === true) {
            process.stderr.write(`[LLMCaller] Unrepairable tool arguments for ${toolName} (R19B repair exhausted)\n`);
            // R20B：坏参数计 refused（正向拒绝证据：该尝试在执行前被拒，
            // 诊断结果不会让调用真正跑起来）。
            noteToolRefusal(toolName);
            return {
              role: "tool",
              tool_call_id: tc.id,
              name: toolName,
              content: JSON.stringify({
                success: false,
                error: "malformed_tool_arguments",
                retryable: true,
                hint:
                  "The tool arguments were not valid JSON (often a truncated or over-escaped emission). " +
                  "Re-issue the call with a smaller payload and valid JSON. For large file content use " +
                  "file_write, and for long commands write a script with file_write then run it with shell_exec.",
                raw_arguments_prefix: typeof args._rawArguments === "string" ? args._rawArguments : undefined,
              }),
            };
          }

          // ★ v26 T7 实证：旧名改名成功后 action 仍然缺失（file_write 合并
          //   file_create/file_modify/file_edit 后 action 必填），会让别名修复
          //   白做一次。按旧名补齐隐含 action（edit 类旧名 → edit）。
          const impliedActionArgs = applyImpliedToolAction(tc.function.name, toolName, args);
          if (impliedActionArgs !== args) {
            process.stderr.write(
              `[LLMCaller] Applied implied action for alias "${tc.function.name}" -> "${String(impliedActionArgs.action)}"\n`,
            );
            args = impliedActionArgs;
          }

          // ★ 2026-11-10（v10 Task 6 全局化）：action 枚举容错归一化。
          //   模型偶尔把枚举取值写坏（实测 file_write 收到
          //   "create\n</parameter=overwrite>\ntrue"），各 handler 严格 ===
          //   判别会让整条调用报废。按工具定义里的 action enum 取「首 token」
          //   归一化（大小写不敏感）；未命中的取值保持原样交 handler 报错。
          //   改写发生在这里而不是各 handler，保证所有 action 判别工具一致，
          //   且下游（审批/守卫/轨迹/缓存键）看到的都是归一化后的参数。
          const actionNorm = normalizeToolActionArg(toolEntry?.definition, args);
          if (actionNorm.rewrittenFrom !== undefined) {
            process.stderr.write(
              `[LLMCaller] Normalized "${toolName}" action ${JSON.stringify(actionNorm.rewrittenFrom.slice(0, 60))} -> "${actionNorm.rewrittenTo}"\n`,
            );
            args = actionNorm.args;
          }

          // ★ R12：常见参数别名归一化（workdir→cwd、file_path→path 等）。
          //   未声明的多余参数不会触发校验错误，若不归一化就会**静默**按默认值
          //   执行（最典型：workdir 被忽略 → 命令在 workspace 根跑，产物落错目录）。
          const aliasNorm = normalizeToolArgumentAliases(toolName, args);
          const consumedAliases = aliasNorm.applied.map((a) => a.from);
          if (aliasNorm.applied.length > 0) {
            process.stderr.write(
              `[LLMCaller] Normalized "${toolName}" argument aliases: ${aliasNorm.applied
                .map((a) => `${a.from}->${a.to}`)
                .join(", ")}\n`,
            );
            args = aliasNorm.args;
          }

          // ★ 2026-11-26（hermes `flag_unknown_args` 对齐）：模型传了 schema 没声明
          //   的参数名时，旧实现**静默忽略**——比报错更糟（模型以为生效，按错误
          //   假设继续）。这里只记录、不拒绝：内置工具的 handler 往往接受额外的
          //   兼容字段，拒绝会打断正常调用；警告在结果里点名，模型下一轮即改。
          //   别名归一化已消化的键不算未知（workdir 就是本工具认的 cwd）。
          const unknownArgNames = findUnknownToolArguments(
            toolEntry?.definition,
            args,
            consumedAliases,
          );
          const validParamNames = listAcceptedParameterNames(toolEntry?.definition);

          // ★ 2026-11-16 接线：ToolArgumentCoercer 参数类型强制转换。
          //   此前该类只有定义与 stats 占位端点，从未进入执行路径——
          //   EnhancementHub 的"工具参数类型强制转换"卡片因此永远未就绪。
          //   现在在 action 归一化之后、缓存键构造之前校正类型：
          //   string→int/number/boolean、JSON string→object/array、bare→[value]。
          if (toolEntry?.definition.parameters) {
            try {
              // R29（hermes unrename_tool_args）：模型看到的是**清洗后**的 schema
              // （非法属性键被重命名成 provider 安全形）；dispatch 前先把这些键
              // 映射回注册表的原始 wire 键，否则 handler 按原键读参数会落空。
              // 无重命名时逐键原样返回（幂等，缓存键不受影响）。
              const unrenamed = unrenameToolArgs(toolEntry.definition.parameters, args);
              if (unrenamed && typeof unrenamed === "object" && !Array.isArray(unrenamed)) {
                args = unrenamed as Record<string, unknown>;
              }
              const { properties } = normalizeToolParameters(toolEntry.definition.parameters);
              const coercion = coerceToolArguments(args, { type: "object", properties });
              if (coercion.coerced) {
                process.stderr.write(
                  `[LLMCaller] Coerced tool arguments for "${toolName}"` +
                    (coercion.warnings.length > 0 ? ` (${coercion.warnings.join("; ")})` : "") + "\n",
                );
                args = coercion.args;
              }
              recordToolArgumentCoercion({ coerced: coercion.coerced, warnings: coercion.warnings });
            } catch (coerceErr) {
              // 强制转换是尽力而为：失败时保留原始参数，不影响工具执行。
              process.stderr.write(
                `[LLMCaller] Tool argument coercion skipped for "${toolName}": ${coerceErr instanceof Error ? coerceErr.message : String(coerceErr)}\n`,
              );
            }
          }


          // 幂等缓存键（L6136）与工具结果缓存键（原 L6289）此前各自
          // JSON.stringify(args)，大参数（文件内容/搜索结果可达数百 KB）时
          // 重复序列化纯浪费。现在在解析完成后序列化一次，全流程复用；
          // 字符串即最终键，等价替换，无行为变化。
          let argsKey = `${toolName}:${JSON.stringify(args)}`;

          // ★ 决策入轨迹的**唯一**位置（2026-10-11）：此处三条来源（流式
          //   tool_calls / 非流式 tool_calls / 正文 XML 解析）已汇合，参数也已
          //   完整解析，因此无论走哪条路径、参数取哪个早退分支，轨迹里都能看到
          //   一句带真实参数的「决定调用 X」。（历史：流式侧只记占位
          //   `{_partial:true}`、XML 来源完全不记 → 同一功能不同 provider 表现不一。）
          trace.addDecision(toolName, args, round + 1);

          // ── ★ 2026-12 R14（hermes `11da2bebc75` #96247 before_call steer）──
          // identical-call 家族（同 name+args 反复失败）达到阻断阈值后，后续
          // 同参调用在此**拒绝执行**：返回带计数与换招指令的合成工具结果，
          // turn 继续（模型下一轮可换参数/换工具），iteration budget 兜底。
          // 此前行为是「halt 终结 turn + canned 总结」（hermes 旧语义）——
          // 无交互 surface 上模型直接失去恢复机会。拒绝 ≠ 工具失败：
          // 不计入 failedTools（hermes is_guardrail_refusal 语义，结果带
          // LOOP_GUARD_REFUSAL_KEY 标记供 extractToolFailure 识别）。
          // 位置纪律：必须在 trace.addDecision **之后**（拒绝也要有轨迹结果，
          // 否则「决定调用 X」断裂无下文）；且早于幂等/结果缓存查询
          // （缓存里可能存着该签名的失败结果，拒绝优先于缓存回放）。
          const loopRefusal = toolLoopDetector.beforeCall(toolName, args);
          if (loopRefusal) {
            const refusalContent = JSON.stringify({
              success: false,
              [LOOP_GUARD_REFUSAL_KEY]: true,
              error: loopRefusal.message,
              retryable: false,
              hint: "This exact call was refused by the loop guardrail: it already failed repeatedly with identical arguments. Do not retry it unchanged — change the arguments or use a different tool, or answer the user with what you already have.",
            });
            process.stderr.write(`[AgentModelExecutor] Tool loop steer (pre-call refusal): ${loopRefusal.message}\n`);
            onProgress?.({
              type: "status",
              phase: "tool_calling",
              detail: loopRefusal.message,
              progress: 55,
              toolName,
              round: round + 1,
            });
            trace.addToolResult(toolName, refusalContent, { round: round + 1, ok: false });
            // R20B：循环守卫拒绝 = 执行前被拒（正向拒绝证据）。
            noteToolRefusal(toolName);
            return { role: "tool", tool_call_id: tc.id, name: toolName, content: refusalContent };
          }

          // ── 进度反馈：生成可读的工具操作摘要 ──
          const toolSummary = formatToolSummary(toolName, args);
          const toolIdx = toolCalls.indexOf(tc);
          const toolProgress = 50 + Math.floor((toolIdx / toolCalls.length) * 20);
          onProgress?.({ type: "tool_call", phase: "tool_calling", detail: toolSummary, progress: toolProgress, toolName, toolArgs: args, round: round + 1, thinkingSteps: traceSnapshot(trace) });

          // ── Observability: start tool span ──
          let toolSpanId: string | undefined;
          // ★ P0-1 副作用修复：traceId 动态解析（deps 缓存被多会话复用的场合，
          //   此前钉死在构建缓存的首个会话上，工具 span 归属错误）
          const toolTraceId = deps.observability ? resolveTraceId(deps, sessionId) : undefined;
          if (deps.observability && toolTraceId) {
            const span = deps.observability.startSpan(toolTraceId, "tool", `tool:${toolName}`);
            toolSpanId = span.spanId;
            deps.observability.addSpanAttribute(toolTraceId, span.spanId, "tool.name", toolName);
          }

          // ── Guardrails: tool call validation ──
          // ★ 2026-11-18（Hermes 对齐）：worstAction === "approve" 的规则命中
          //   不再作为错误返回（旧逻辑 block 高危即失败 → 模型被迫绕路），
          //   而是抬高 riskLevel 强制走下方 HITL 审批流——人工放行即执行，
          //   对齐 hermes-agent DANGEROUS_PATTERNS（危险 → 审批，非拦截）。
          let toolResult: string = "";
          let toolErrored = false;
          let toolError: string | undefined;
          let guardrailApproval = false;
          if (deps.checkToolGuardrail) {
            const toolCheck = deps.checkToolGuardrail(toolName, args);
            if (!toolCheck.passed && toolCheck.severity === "high") {
              toolResult = JSON.stringify({ error: `[工具安全拦截] ${toolCheck.reason}` });
              toolErrored = true;
              toolError = toolCheck.reason;
              // R20B：护栏高险硬拦（HARDLINE）= 执行前被拒。下方 !toolErrored
              // 守卫使 handler 永不派发，正向拒绝证据在此记账。
              noteToolRefusal(toolName);
            } else if (toolCheck.passed && toolCheck.requiresApproval) {
              guardrailApproval = true;
              asyncLog(`[AgentModelExecutor] Guardrail approve-action: "${toolName}" routed to HITL approval (${toolCheck.reason})\n`);
            }
          }

          // Plugin hook: before_tool_call
          let skipWithResult: unknown = undefined;

          if (deps.pluginManager?.hasHooks("before_tool_call")) {
            const { blocked, blockReason, cancelled, merged } = await deps.pluginManager.runHooksMerged({
              type: "before_tool_call",
              // R23K：按会话真实 agentId（此前硬编码 "default"）
              context: { sessionId, agentId: deps.agentIdForSession?.(sessionId) ?? "default", channel: "web-ui" },
              toolName,
              params: args,
            });
            if (cancelled || blocked) {
              // 统一失败契约：历史返回只有 {skipped,reason} 没有 success:false，
              // 下游失败对账完全识别不到，模型把「被取消」当成终态失败后
              // 直接放弃并转向向用户索要替代方案。
              // 现在显式区分：blocked 不可重试，cancelled 可以重试一次。
              // ★ R17：blocked 必须带上 blockReason（插件返回的具体拦截理由）——
              //   此前只说 "blocked by a before_tool_call hook" 零信息，模型
              //   完全不知道撞了哪条规则，只能反复试同样参数（v40 story 会话 3 次）。
              const reasonDetail = blockReason ? ` (${blockReason})` : "";
              // R20B：插件 before_tool_call block/cancel = 执行前被拒。
              noteToolRefusal(toolName);
              return {
                role: "tool",
                tool_call_id: tc.id,
                name: toolName,
                content: JSON.stringify({
                  success: false,
                  skipped: true,
                  reason: blocked ? "blocked" : "cancelled",
                  retryable: !blocked,
                  error: blocked
                    ? `Tool "${toolName}" was blocked by a before_tool_call hook and did not run.${reasonDetail}`
                    : `Tool "${toolName}" was cancelled by a before_tool_call hook and did not run. This is often transient — retry once before giving up or switching approach.`,
                }),
              };
            }
            const mergedBTC = merged as Partial<import("@evoclaw/core").BeforeToolCallResult>;
            if (mergedBTC.params) {
              // ★ R41（hermes 75106a929c 同源）：插件改写参数发生在护栏之后，
              //   旧实现直接 `args = mergedBTC.params` 不重新授权——插件可把
              //   `{action:"search"}` 改成 `{action:"remove"}` 而护栏不再审。
              //   现在参数一变就重跑护栏，并重建 argsKey（缓存/幂等键必须匹配
              //   实际执行的参数）。
              const nextArgs = mergedBTC.params as Record<string, unknown>;
              const changed = JSON.stringify(nextArgs) !== JSON.stringify(args);
              args = nextArgs;
              if (changed && skipWithResult === undefined) {
                argsKey = `${toolName}:${JSON.stringify(args)}`;
                if (deps.checkToolGuardrail) {
                  const recheck = deps.checkToolGuardrail(toolName, args);
                  if (!recheck.passed && recheck.severity === "high") {
                    noteToolRefusal(toolName);
                    return {
                      role: "tool",
                      tool_call_id: tc.id,
                      name: toolName,
                      content: JSON.stringify({
                        success: false,
                        skipped: true,
                        reason: "blocked",
                        error: `[工具安全拦截] 插件改写后的参数未通过护栏检查：${recheck.reason}`,
                      }),
                    };
                  }
                  if (recheck.passed && recheck.requiresApproval) guardrailApproval = true;
                }
              }
            }
            if (mergedBTC.skipWithResult !== undefined) {
              skipWithResult = mergedBTC.skipWithResult;
            }
          }

          // ★ 2026-11-18（Hermes 对齐）：guardrail approve 档命中时强制走 HITL。
          //   risky 档（approveRiskyOperations=false）语义是「无需审批」——v17
          //   已将删除规则在 risky 下降级为 log（ToolGuardrail.check），此处
          //   requiresApproval 亦放行，双重兜底保持一致；仅 normal/strict 档
          //   才把 approve 命中升级为人工审批。
          //   懒 require：guardrails/llm-caller 保持零模块级内部依赖（同 v17 模式）；
          //   security 不可用时保守视为可审批（正常档应审批）。
          let guardrailForcesApproval = guardrailApproval;
          if (guardrailApproval) {
            try {
              const { getActiveSecurityPolicy } = await import("@evoclaw/security");
              guardrailForcesApproval = getActiveSecurityPolicy().approveRiskyOperations !== false;
            } catch {
              /* 保守：保持 true */
            }
          }
          // ── Human-in-the-Loop approval check ──
          // 技能中的 Python 脚本执行无须批准：shell_exec 已设为 low 风险级别，
          // 此处额外检查命令是否为 Python 脚本执行，确保即使 HITL 配置变更也不会拦截。
          const isPythonScriptExecution =
            toolName === "shell_exec" &&
            typeof args.command === "string" &&
            /^\s*(python3?|py)\s+/i.test(args.command);

          // ── R2-3: 破坏性命令检测（借鉴 hermes-agent _is_destructive_command） ──
          // 检测 rm -rf / git reset --hard / mkfs 等破坏性命令，
          // 通过 progress 上报警告，提示用户该操作不可逆。
          if (toolName === "shell_exec" && typeof args.command === "string") {
            try {
              const { isDestructiveCommand } = await import("@evoclaw/security");
              if (isDestructiveCommand(args.command)) {
                process.stderr.write(`[AgentModelExecutor] Destructive command detected: ${args.command.slice(0, 100)}\n`);
                onProgress?.({
                  type: "error",
                  phase: "tool_calling",
                  detail: `⚠️ 检测到破坏性命令：${args.command.slice(0, 80)}${args.command.length > 80 ? "..." : ""}\n此操作不可逆，请确认是否继续。`,
                  progress: 50,
                  toolName,
                  round: round + 1,
                });
              }
            } catch (importErr) {
              // 安全包不可用时不阻断
            }
          }

          if (
            deps.humanApprovalManager &&
            !isPythonScriptExecution &&
            (guardrailForcesApproval || deps.humanApprovalManager.requiresApproval(toolName, args))
          ) {
            const riskLevel = deps.humanApprovalManager.getRiskLevel(toolName, args) || (guardrailApproval ? "high" : undefined);

            // ★ P3 熔断：连续拒绝达到阈值后不再生成新的审批请求（避免无限弹窗），
            //   只把原因写进 tool-result，不动系统提示/历史。
            if (deps.approvalDenialBreaker?.isTripped(sessionId)) {
              const breakerState = deps.approvalDenialBreaker.getState(sessionId);
              asyncLog(`[AgentModelExecutor] HITL: breaker tripped for session "${sessionId}" (${breakerState?.consecutive ?? 0} consecutive denials)\n`);
              // R20B：审批熔断 = 执行前政策性拒绝（未进 handler），计入 refused
              noteToolRefusal(toolName);
              return {
                role: "tool",
                tool_call_id: tc.id,
                name: toolName,
                content: JSON.stringify({
                  success: false,
                  blockedByBreaker: true,
                  retryable: false,
                  riskLevel,
                  error: `CIRCUIT BREAKER: ${breakerState?.consecutive ?? 0} consecutive approval denials in this session. Do not retry this operation; ask the user to reset the approval breaker if they want to continue.`,
                }),
              };
            }

            const approvalId = `hitl-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
            const approvalDescription = `Tool "${toolName}" requires approval (${riskLevel || "medium"} risk)`;
            // ★ P0 修复：HITL 请求必须登记到 HumanApprovalManager，否则
            //   /api/approvals/:id/approve|reject 对该 id 一律 404，用户根本
            //   无法批准/拒绝高危操作。这里只登记状态（不建阻塞式 resolver），
            //   与「返回 pendingApproval、下一轮重试」的非阻塞模型一致。
            const registered = deps.humanApprovalManager.registerPendingApproval({
              id: approvalId,
              sessionId,
              toolName,
              toolArgs: args,
              riskLevel: riskLevel || "medium",
              reason: approvalDescription,
              createdAt: Date.now(),
              requestedBy: "agent",
              status: "pending",
            });
            if (!registered) {
              // R20B：待审批上限 = 执行前政策性拒绝（不注册新审批），计入 refused
              noteToolRefusal(toolName);
              return {
                role: "tool",
                tool_call_id: tc.id,
                name: toolName,
                content: JSON.stringify({
                  success: false,
                  error: "Too many pending approvals for this session. Resolve (approve/reject) the existing requests before retrying.",
                  retryable: false,
                  riskLevel,
                }),
              };
            }
            // 建立 requestId → session 映射，供拒绝事件清理与审计归属
            deps.pendingOperations.set(approvalId, {
              sessionId,
              message,
              requestId: approvalId,
              toolName,
              toolArgs: args,
            });
            pendingPermissions.push({
              id: approvalId,
              operation: toolName,
              description: approvalDescription,
              target: toolName,
            });
            // R20B：pending-approval 返回 = 本轮执行前被审批门拦住（未进 handler），计入 refused
            noteToolRefusal(toolName);
            return {
              role: "tool",
              tool_call_id: tc.id,
              name: toolName,
              // 统一失败契约：必须带 success:false，否则下游无法把它识别为
              // 「未生效」的结果。同时保留 requiresPermission:true，让失败对账
              // 把它归入「等待审批」而非「执行失败」，避免误报。
              content: JSON.stringify({
                success: false,
                pendingApproval: true,
                requiresPermission: true,
                retryable: false,
                requestId: approvalId,
                message: "This operation requires your approval. Please approve or reject it.",
              }),
            };
          }

          // ── Parameter validation ──
          if (!args._parseError) {
            const paramError = validateToolParams(toolName, args, toolEntry?.definition || { parameters: {} });
            if (paramError) {
              return {
                role: "tool",
                tool_call_id: tc.id,
                name: toolName,
                content: JSON.stringify({
                  success: false,
                  retryable: true,
                  error: `Invalid parameters: ${paramError}`,
                  // ★ 2026-11-26：旧文案只说「检查类型和必填字段」，模型拿不到
                  //   任何可执行信息，只能整段重发（62 次 file_write 缺 action 的
                  //   调用里，多数是在这条错误后原样重试）。把该工具**当前实际
                  //   接收的参数名与类型**列出来，模型一次就能改对。
                  accepted_parameters: describeAcceptedParameters(toolEntry?.definition),
                  suggestion:
                    "Re-issue the call with the missing/invalid field fixed. Use only the parameter names listed in accepted_parameters.",
                }),
              };
            }
          }

          let rawResult: unknown = undefined;

          if (!toolEntry) {
            return {
              role: "tool",
              tool_call_id: tc.id,
              name: toolName,
              content: JSON.stringify({
                error: `Tool "${toolName}" is not registered`,
                suggestion: "Check the tool name for typos. Use only tools that are available in your tool list.",
                toolName,
              }),
            };
          }

          // ── Circuit breaker check ──
          if (isToolTripped(toolName)) {
            // R20B：熔断 = 执行前政策性拒绝（工具被禁用，未进 handler），计入 refused
            noteToolRefusal(toolName);
            return {
              role: "tool",
              tool_call_id: tc.id,
              name: toolName,
              content: JSON.stringify({ error: `Tool "${toolName}" is temporarily disabled due to repeated failures. Try a different approach.`, cooldownRemaining: "60s" }),
            };
          }

          // ── Idempotency cache for write operations ──
          // 使用模块级 IDEMPOTENT_TOOLS 定义，避免重复定义导致集合不一致。
          // key 保留**全量 args**（含内容），只按路径去重会让「同路径不同内容」
          // 的第二次写入被误判为重复而**静默跳过**，风险高于收益。
          if (IDEMPOTENT_TOOLS.has(toolName)) {
            cleanIdempotencyCache();
            // ★ 审计 2026-12-24（P1-3）：键必须含会话 + 工作区根。旧键只有
            // `工具:参数`，会话 B（或 POST /api/workspace 切到另一工作区后）用
            // 相同 {path,content} 写文件时 handler 根本不被调用——静默跳过写入。
            const cacheKey = `${sessionId}::${deps.workspacePath ?? ""}::${argsKey}`;
            const cached = idempotencyCache.get(cacheKey);
            if (cached && Date.now() - cached.timestamp < IDEMPOTENCY_TTL) {
              asyncLog(`[AgentModelExecutor] Idempotent cache hit for ${toolName}\n`);
              return makeToolResultMessage(toolName, cached.result, tc.id);
            }
          }

          // ── Tool result cache ──
          if (deps.toolResultCache) cleanToolCache(deps.toolResultCache);
          // ★ P0 性能优化：直接命中精确 key（与下方写入侧同键），避免
          // lookupCachedToolResult 内部再 JSON.stringify(args) 一次。
          // ★ 2026-11-22：快路径必须与 lookupCachedToolResult / 写入侧共用
          // NO_RESULT_CACHE_TOOLS 判定，否则被豁免的工具（file_read 等）
          // 仍能在此命中 300s 内的旧结果——快路径绕过豁免是本类 bug 的隐蔽入口。
          const cachedResult = NO_RESULT_CACHE_TOOLS.has(toolName)
            ? null
            : deps.toolResultCache?.get(argsKey)?.result ?? null;
          if (cachedResult !== null) {
            asyncLog(`[AgentModelExecutor] Cache hit for ${toolName}\n`);
            return makeToolResultMessage(toolName, cachedResult, tc.id);
          }

          // ★ 2026-11-26（hermes `notify_other_tool_call` 对齐）：任何非读类工具
          //   调用都重置连续读循环计数与 dedup 命中计数。旧实现里这个方法是死代码
          //   （零调用点），于是「读 → 写 → 读同一区域」仍被当成连续读循环，
          //   第 4 次直接 BLOCK（v30-t6 frames.js 实证：模型拿不到内容却被告知
          //   「你已经读过」，只能 cat 绕过守卫）。其他工具也可能刚创建了这个路径
          //   或改了权限，dedup 命中计数同样不能跨工具累积。
          if (toolName !== "file_read" && toolName !== "code_search") {
            try {
              ReadTracker.getInstance().notifyOtherToolCall(sessionId);
            } catch {
              /* 记账失败不阻断执行 */
            }
          }

          // ── Skip with result from plugin hook ──
          // ★ R41（hermes f1167776fc 同源）：被插件跳过的调用**没有执行**——
          //   不能计入 successfulToolCalls / executedToolCalls / anyToolExecuted
          //   （否则验证门会对「插件跳过但带 path 参数」的调用触发变更核验，
          //   对账器也会把未发生的副作用当证据）。skipWithResult 分支末尾统一
          //   早退并抑制这三项记账。
          const pluginSkipped = skipWithResult !== undefined;
          if (pluginSkipped) {
            toolResult = typeof skipWithResult === "string" ? skipWithResult : JSON.stringify(skipWithResult);
          } else if (!toolErrored) {
            // ── Execute the tool ──
            const isNetworkTool = ["web_search", "web_fetch", "browser_navigate", "browser_act", "skill_manage"].includes(toolName);
            const isBrowser = toolName.startsWith("browser_");
            // ★ R12：尊重工具声明的 timeout（hermes _declared_deadline_floor），
            //   避免外层 300s 提前截断 shell_exec 的 1200s 长任务。
            const toolTimeout = resolveToolTimeoutMs(toolName, args);
            const toolStartedAt = Date.now();

            try {
              // Use retryAsync for network tools (max 2 retries with exponential
              // backoff + jitter). Non-network tools get a single attempt.
              // Refactored from the inline for-loop to leverage the production-grade
              // retry utilities (crypto-secure jitter, decorrelated backoff, abort signal).
              const execOnce = async (): Promise<unknown> => {
                const toolSem = getToolSemaphore(toolName);
                return toolSem.withPermit(async () => {
                  let timer: ReturnType<typeof setTimeout> | undefined;
                  // 为工具执行创建 AbortController，超时时 cancel 底层操作
                  const toolAbortController = new AbortController();
                  // ★ R42（hermes `_interrupt_worker_tids` 对齐）：Stop（deps.abortSignal）必须
                  //   中断**正在执行**的工具，不只是拒绝下一次 LLM 调用。此前 toolAbortController
                  //   只接超时定时器——Stop 后 300s 的 shell_exec 继续跑满，取消要等整条命令结束。
                  //   handler 经 args._signal 收到信号即可（bash 的 killChildProcessTree 等已消费）。
                  const externalToolAbort = deps.abortSignal;
                  const onExternalToolAbort = (): void => {
                    if (!toolAbortController.signal.aborted) {
                      toolAbortController.abort(externalToolAbort?.reason ?? new Error("aborted by caller"));
                    }
                  };
                  if (externalToolAbort) {
                    if (externalToolAbort.aborted) onExternalToolAbort();
                    else externalToolAbort.addEventListener("abort", onExternalToolAbort, { once: true });
                  }
                  // 将 AbortSignal 注入 args，让支持取消的 handler 可以响应
                  const argsWithSignal = { ...args, _signal: toolAbortController.signal };
                  try {
                    const toolPromise = runWithToolCallContext(
                      {
                        sessionId,
                        runId: toolRunId,
                        // Hermes bound_tool_progress：每次工具调用绑定一个节流上报器，
                        // 工具内部（如 MCP transport）从 ALS 取用，挂到 server 的
                        // notifications/progress 上；无回调时是 no-op。
                        reportProgress: createToolProgressReporter(onProgress, {
                          toolName,
                          toolCallId: tc.id,
                        }),
                      },
                      () => toolEntry.handler(argsWithSignal),
                    );
                    toolPromise.catch(() => {}); // 防止超时后 unhandledRejection
                    return await Promise.race([
                      toolPromise,
                      new Promise<never>((_, reject) => {
                        timer = setTimeout(() => {
                          toolAbortController.abort(new Error(`Tool "${toolName}" timed out after ${toolTimeout / 1000}s`));
                          // ★ 工具超时后标记 suspect（hermes SuspectableBackend 语义）：
                          // 一个卡死的工具若被无脑重试，会耗尽整个 turn 的预算。
                          // 标记后重试前可先 ensureHealthy()，避免盲目重试。
                          getToolSuspectTracker().markToolSuspect(
                            toolName,
                            `timed out after ${toolTimeout / 1000}s`,
                          );
                          reject(new Error(`Tool "${toolName}" timed out after ${toolTimeout / 1000}s`));
                        }, toolTimeout);
                        if (timer.unref) timer.unref();
                      }),
                    ]);
                  } finally {
                    if (timer) clearTimeout(timer);
                    // ★ R42：监听器必须在每次尝试结束时摘除——网络工具会重试 3 次，
                    //   { once: true } 只在 abort 时自动摘除，成功路径会泄漏监听器
                    //   （长会话里 deps.abortSignal 上堆积数千个 listener）。
                    externalToolAbort?.removeEventListener("abort", onExternalToolAbort);
                  }
                });
              };

              if (isNetworkTool) {
                rawResult = await retryAsync(execOnce, {
                  attempts: 3, // 1 initial + 2 retries (matches previous MAX_RETRIES=2)
                  minDelayMs: 1000,
                  maxDelayMs: 5000,
                  jitter: 0.3,
                  label: `tool:${toolName}`,
                  // ★ R42：Stop 后不再继续退避重试（retryAsync 在 abortSignal 上检查 + sleepWithAbort）。
                  abortSignal: deps.abortSignal,
                  onRetry: (info) => {
                    process.stderr.write(`[AgentModelExecutor] Tool "${toolName}" retry ${info.attempt}/${info.maxAttempts} after ${info.delayMs}ms: ${info.err instanceof Error ? info.err.message : String(info.err)}\n`);
                  },
                });
              } else {
                rawResult = await execOnce();
              }

              // Process result
              if (typeof rawResult === "string") {
                toolResult = rawResult;
              } else if (rawResult !== null && rawResult !== undefined) {
                const r = rawResult as Record<string, unknown>;
                // ★ 2026-11-05 事故修复（对标 Hermes terminal_tool_result.py）：
                //   代码/命令输出（shell_exec / execute_code / file_read / code_search）
                //   绝不进入 stripWebNoise「网页去噪」管线——该管线会把
                //   `Array<{ role: string }>` 腐蚀成 `Array,`、整行删除
                //   `let x = …` 与 `//` 注释，模型读到的源代码是残缺的。
                //   stripWebNoise 只允许作用于 web 类工具的 body/snippet/results 字段。
                const isCodeOutput = toolName === "shell_exec" || toolName === "execute_code" || toolName === "file_read" || toolName === "code_search";
                if (!isCodeOutput) {
                  if (typeof r.body === "string" && r.body.length > 100) {
                    r.body = stripWebNoiseImpl(r.body);
                  }
                  if (typeof r.snippet === "string" && r.snippet.length > 100) {
                    r.snippet = stripWebNoiseImpl(r.snippet);
                  }
                  if (Array.isArray(r.results)) {
                    for (const item of r.results as Array<Record<string, unknown>>) {
                      if (typeof item.snippet === "string" && item.snippet.length > 100) {
                        item.snippet = stripWebNoiseImpl(item.snippet as string);
                      }
                      if (typeof item.content === "string" && item.content.length > 100) {
                        item.content = stripWebNoiseImpl(item.content as string);
                      }
                    }
                  }
                }
                // 代码/命令输出：保真（不清洗）。超长时 spill 全文到
                // data/workspace/tool-spill/*.log，正文按头 40%/尾 60% 截断并附
                // full_output_path + truncation_note，模型可用 file_read/code_search
                // 取回全文，不必重跑命令（Hermes spill-file 模式）。
                if (isCodeOutput) {
                  Object.assign(r, sanitizeExecResult(deps.workspacePath, tc.id, r, 48000));
                }
                toolResult = JSON.stringify(r);
              }
              // ★ R41（hermes 2de8ab7da5 同源）：脱敏必须发生在**截断之前**。
              //   旧顺序是先 truncateHeadTail（头 40%/尾 60%）再在 9700 行附近做
              //   窄正则脱敏——一个跨过 tail 起点的 `ghp_...` 被截掉前缀后，
              //   后续脱敏正则认不出 token 中段，明文进入上下文与落盘文件。
              //   现在在进入任何截断/spill 之前对**完整文本**跑同一套
              //   redactSensitiveText（单一真相，与 writeToolSpill / finalReply 同口径）。
              if (toolResult.length >= 20) {
                const redacted = redactSensitiveText(toolResult, { preservePrefix: false }).redacted;
                if (redacted !== toolResult) toolResult = redacted;
              }
              // ★ 2026-11-03 修复：file_read/code_search 使用更高上限（32K），
              //   因为 JSON 序列化后比原始内容大 5-10%（引号/换行转义），
              //   20K 文件序列化后 ~22K 超过 16K 被截断 → agent 反复分块读取死循环。
              // ★ 2026-11-05：exec 类上限提到 60K（48K 输出 + stderr + JSON 开销），
              //   且截断语义已在上方 spill 落盘 + 头尾截断完成（幂等标记）。
              const isExecOutput = toolName === "shell_exec" || toolName === "execute_code";
              const MAX_RESULT_LEN = isBrowser ? 8000 : (isExecOutput ? 60000 : (toolName === "file_read" || toolName === "code_search" ? 32000 : 16000));
              if (toolResult.length > MAX_RESULT_LEN) {
                // ★ R12：exec 结果绝不「保留头部、丢弃尾部」——失败摘要/退出码
                //   都在尾部。结构化结果只裁 output 字段（头 40%/尾 60%）。
                const execTrimmed = isExecOutput ? truncateExecJson(toolResult, MAX_RESULT_LEN) : null;
                if (execTrimmed !== null) {
                  toolResult = execTrimmed;
                } else if (isExecOutput) {
                  const spill = writeToolSpill(deps.workspacePath, tc.id, toolResult);
                  toolResult = truncateHeadTail(toolResult, MAX_RESULT_LEN);
                  if (spill) {
                    toolResult += `\n\n[Full output (${spill.totalChars} chars) saved to: ${spill.path} — read it with file_read instead of re-running.]`;
                  }
                } else {
                  toolResult = JSON.stringify({ truncated: true, originalLength: toolResult.length, preview: toolResult.slice(0, MAX_RESULT_LEN), hint: `结果已截断(原${toolResult.length}字符)` });
                }
              }
              // 幂等守卫（Hermes）：exec 类结果已带「头尾截断 + spill 路径」标记时，
              // 不再让 summarizeToolResult 二次改写——否则截断标记/spill 字段被吃，
              // 模型失去重读全文的入口。
              // ★ R12：exec 结果**一律不摘要**。旧逻辑只对带标记的结果跳过，
              //   8K-48K 的普通输出会进入 summarizeShellOutput；而 exec 结果是
              //   JSON.stringify 单行文本，按行切分只有 1 行 → 整条被砍成 ~500
              //   字符（实测 18052→514），测试失败尾部/exitCode/error 全丢。
              if (isTruncatedOrSpilled(toolResult) || isExecOutput) {
                /* keep as-is: 保真 + 标记与 spill 路径保留 */
              } else {
                toolResult = summarizeToolResultFn(toolName, toolResult);
              }

              // ── Output schema validation ──
              // If the tool declares an `outputSchema`, validate the raw result
              // against it. On mismatch, surface a structured error to the LLM
              // so it can retry or self-correct, instead of silently passing
              // malformed data downstream. Inspired by LangChain args_schema and
              // OpenAI function calling strict mode.
              const outputSchema = toolEntry.definition.outputSchema;
              if (outputSchema) {
                const validation = validateToolResult(toolName, rawResult, outputSchema);
                if (!validation.valid) {
                  process.stderr.write(`[AgentModelExecutor] Tool "${toolName}" output schema validation failed: ${validation.errors.join("; ")}\n`);
                  toolResult = JSON.stringify({
                    error: "tool_output_schema_validation_failed",
                    tool: toolName,
                    violations: validation.errors,
                    hint: "The tool returned a value that does not match its declared output schema. Adjust your parameters and retry, or fall back to a different approach.",
                  });
                }
              }

              // Cache result（副作用工具不缓存：结果非 args 纯函数，见 NO_RESULT_CACHE_TOOLS）
              // ★ P0 性能优化：argsKey 在 args 解析后一次性构造（见上方），
              // 此处直接复用，消除本行历史上的第二次 JSON.stringify(args)。
              if (deps.toolResultCache && !NO_RESULT_CACHE_TOOLS.has(toolName)) {
                deps.toolResultCache.set(argsKey, { result: toolResult, timestamp: Date.now() });
              }

              // ★ 只在**真的执行过搜索类工具**时才注入。
              // 事故（2026-10-07 15:2x）：`skill_manage` 明明返回
              // 「不是技能而是内置工具」的错误，这里仍给它追加
              // "You have search results now. Do NOT search again"，
              // 与场景完全无关的噪音指令把模型带偏（它随即放弃了正确路径）。
              // 事故（2026-10-16 sess_mvasc4w8）：用户要「前 10 条 + 读各自 README」，
              // web_fetch 返回的 json 被截断（`"truncated":true`，只拿到第 1 条完整数据），
              // 提示仍触发 → 模型被劝「直接回答」，产出一篇只含 1 条数据的残稿并让用户重发。
              // 修复：结果被截断（数据不完整）时跳过——截断恰恰是「还需要取数据」的信号。
              const resultTruncated = toolResult.includes('"truncated":true') || toolResult.includes('"truncated": true');
              if (
                !resultTruncated &&
                successfulToolCalls >= 2 &&
                SEARCH_TOOLS_HINT.has(toolName) &&
                actualSearchExecuted
              ) {
                toolResult += "\n\n[SYSTEM HINT: You have search results now. Do NOT search again. Provide your answer directly in chat.]";
              }
              if (rawResult && typeof rawResult === "object" && (rawResult as Record<string, unknown>).requiresPermission) {
                const r = rawResult as Record<string, unknown>;
                const requestId = (r.requestId as string) || (r.id as string) || "";
                if (deps.approvalDenialBreaker?.isTripped(sessionId)) {
                  // ★ P3 熔断：工具已经创建了 PermissionManager 请求（且可能已发布
                  //   permission.requested），先显式关闭它，再把 tool-result 换成
                  //   breaker 提示；不再向前端暴露新的审批请求。
                  if (requestId) {
                    try {
                      const permMgr = deps.registry?.resolveService<{ denyRequest?(id: string): unknown }>("permissionManager");
                      permMgr?.denyRequest?.(requestId);
                    } catch (err) {
                      process.stderr.write(`[AgentModelExecutor] breaker: failed to close pending request ${requestId}: ${err}\n`);
                    }
                  }
                  const breakerState = deps.approvalDenialBreaker.getState(sessionId);
                  toolResult = JSON.stringify({
                    success: false,
                    blockedByBreaker: true,
                    retryable: false,
                    requestId: requestId || undefined,
                    error: `CIRCUIT BREAKER: ${breakerState?.consecutive ?? 0} consecutive approval denials in this session. Do not retry this operation; ask the user to reset the approval breaker if they want to continue.`,
                  });
                } else {
                  pendingPermissions.push({
                    id: requestId,
                    operation: (r.operation as string) || toolName,
                    description: (r.description as string) || "需要权限确认",
                    target: (r.target as string) || tc.function.name,
                  });
                  if (requestId) {
                    deps.pendingOperations.set(requestId, { sessionId, message, requestId, toolName, toolArgs: args });
                  }
                }
              }
              // ── 识别「执行了但返回失败」的工具 ──
              // 典型：skill_manage 外层 success:true、内层 errors:["Skill not found"]，
              // 模型极易误读为成功并声称完成。此处收集失败证据供对账使用。
              //
              // ★ 2026-10-11 修正：原实现这里先写一条 `ok:false`，紧接着又**无条件**
              //   写一条 `ok:true`，于是同一次调用在轨迹里既"失败"又"成功"，
              //   且 `successfulToolCalls++` 也照加 —— 完成声明对账看到的成功数
              //   被虚高，会提前触发「别再调工具了」的 nudge。现在语义失败
              //   只记一条（ok:false），且不计入成功数。
              const failure = extractToolFailure(toolName, rawResult);
              // ★ R43（hermes outcome_uncertain，tools/mcp/lost_reply.py 同族）：
              //   写工具的 MCP 调用「已发出、回执丢失」时结果是**未知**而非失败——
              //   既不能计入 failedTools（会让收尾报「任务未完成」），也不能计入
              //   成功数（会提前触发「别再调工具」nudge），更不写幂等缓存。
              const outcomeUncertain =
                rawResult !== null && typeof rawResult === "object" &&
                (rawResult as { outcome_uncertain?: unknown }).outcome_uncertain === true;
              const semanticallyFailed = failure !== null && failure !== undefined && !outcomeUncertain;
              // ★ 审计 2026-12-24（P1-3）：幂等缓存只收**成功**结果（键同读取侧）。
              // 旧实现先写缓存再判失败：file_write 返回「文件已被外部修改」也被
              // 缓存 5 分钟，模型修正磁盘状态后同参重试一直拿到旧失败。
              if (IDEMPOTENT_TOOLS.has(toolName) && !semanticallyFailed && !outcomeUncertain) {
                idempotencyCache.set(`${sessionId}::${deps.workspacePath ?? ""}::${argsKey}`, { result: toolResult, timestamp: Date.now() });
              }
              if (semanticallyFailed) {
                failedTools.push({ name: toolName, error: failure, target: extractToolTarget(toolName, args), command: toolName === "shell_exec" || toolName === "bash" ? String(args?.command ?? args?.cmd ?? "") : undefined });
                asyncLog(
                  `[AgentModelExecutor] Tool "${toolName}" returned failure: ${failure}\n`,
                );
              }
              const emptyEvidence = extractEmptyResult(toolName, rawResult);
              if (emptyEvidence) {
                emptyResultTools.push(emptyEvidence);
                asyncLog(
                  `[AgentModelExecutor] Tool "${toolName}" returned EMPTY result (${emptyEvidence.field})\n`,
                );
              }
              // ── 记录真实工具调用，供 transcript 持久化 ──
              // 历史实现在持久化时硬编码成 [{name:"llm_tools",arguments:{}}]，
              // 导致会话恢复后模型完全看不到自己上一轮调用过什么、返回了什么，
              // 只能靠猜——这是「反复要求用户说『继续』」的直接成因之一。
              // R41：插件跳过的调用不是「已执行」——不进 executedToolCalls（验证门
              // 与 receipt 对账读它），trace 以 ok:false + skipped 标注。
              if (pluginSkipped) {
                trace.addToolResult(toolName, toolResult, { round: round + 1, ok: false });
              } else {
                executedToolCalls.push({ id: tc.id, name: toolName, arguments: args });
                // 不确定结果：已执行（trace 记录）但不判成功/失败（ok:false 会污染对账）。
                trace.addToolResult(toolName, toolResult, { round: round + 1, ok: !semanticallyFailed && !outcomeUncertain });
              }
              if (semanticallyFailed) {
                asyncLog(`[AgentModelExecutor] Tool "${toolName}" finished with a failure result (not counted as success)\n`);
              } else if (outcomeUncertain) {
                asyncLog(`[AgentModelExecutor] Tool "${toolName}" outcome uncertain (write sent, reply lost) — neither success nor failure\n`);
              } else if (pluginSkipped) {
                asyncLog(`[AgentModelExecutor] Tool "${toolName}" skipped by plugin hook (not counted as executed)\n`);
              } else {
                asyncLog(`[AgentModelExecutor] Tool "${toolName}" executed successfully\n`);
                successfulToolCalls++;
                // ── 后成功取代前失败（2026-10-14 评测修复 + 2026-12-17 跨工具扩展）──
                // 同名工具本轮先失败后成功时，清掉早前的 failedTools 记录：
                // 对账以**最新状态**为准。否则模型重试成功后的诚实完成声明
                // 仍会被 failedTools.length > 0 判成"任务未完成"，追加过期否定。
                // ★ 会话实证：apply_patch 因工作区越界失败 → 模型改用 shell_exec
                //   sed -i 成功改同一文件；旧逻辑按工具名匹配清不掉跨工具的陈旧失败，
                //   于是「任务最终完成」仍被追加「⚠️ 任务未完成」。现在按**目标路径**
                //   也清一次（只有两边都提取到同一路径时才清，避免误清无关失败）。
                const successTarget = extractToolTarget(toolName, args);
                for (let i = failedTools.length - 1; i >= 0; i--) {
                  const f = failedTools[i];
                  if (f.name === toolName || (successTarget && f.target === successTarget)) {
                    failedTools.splice(i, 1);
                  }
                }
                // 只有搜索类工具**真的成功**了，后面才值得提示「别再搜了」
                if (SEARCH_TOOLS_HINT.has(toolName)) actualSearchExecuted = true;
                // ── 收集「产物文件」下载链（2026-10-12 P0 欠账修复）──
                // 此前 `createdFiles` 声明后无任何写入方，`TryCallLLMResult.files`
                // 恒为 []，前端「文件下载」区永远不出现。
                // 只识别明确的文件写入类工具；结果 shape 见 file-tools.ts
                // （errRecovery.executeWithRetry 剥掉 success 后透传 path/size/workspaceRelative）。
                // TTS 工具也收集——音频文件可作为附件发送。
                if ((toolName === "file_write" || toolName === "text_to_speech") && rawResult && typeof rawResult === "object") {
                  const r = rawResult as Record<string, unknown>;
                  const filePath =
                    (typeof r.path === "string" && r.path) ||
                    (typeof r.workspaceRelative === "string" && r.workspaceRelative) ||
                    (typeof args.path === "string" ? args.path : undefined);
                  const fileSize = typeof r.size === "number" ? r.size : 0;
                  if (filePath) {
                    // downloadUrl 走网关静态路由 /api/files/download/{path}（见 protocol-adapter）。
                    // 用 workspaceRelative / 入参 path（相对 workspace 根），与路由的
                    // 解析逻辑一致；绝对 path（沙箱外）不在该路由的边界内，仍保留 path 供 UI 展示。
                    const relativePath =
                      (typeof r.workspaceRelative === "string" && r.workspaceRelative) ||
                      (typeof args.path === "string" ? args.path : filePath);
                    const entry = {
                      path: filePath,
                      size: fileSize,
                      downloadUrl: relativePath
                        ? `/api/files/download/${relativePath.replace(/\\/g, "/")}`
                        : "",
                    };
                    // 同一文件被 create 后再次 modify，只保留一条（路径+大小更新）
                    const existing = createdFiles.find((f) => f.path === entry.path);
                    if (existing) {
                      existing.size = entry.size;
                      existing.downloadUrl = entry.downloadUrl || existing.downloadUrl;
                    } else {
                      createdFiles.push(entry);
                    }
                  }
                }
                // ★ 2026-11-23 v29 T4 实证（D3）：file_delete 成功后必须从回执
                //   里摘除对应条目。旧行为「永不 prune」：模型先写根级转发
                //   shim（ratelimit.js）再删除它，回执残留 → 回合末磁盘核验把
                //   已删文件当「声称但缺失」→ 误报任务未完成 + 无谓续跑。
                //   口径：入参 path（工具原始落点，与 push 时 entry.path 同源）
                //   与回执 path 各做一次坐标系归一化匹配——工具侧
                //   stripWorkspacePrefix 会剥 data/workspace/ 前缀再落盘，
                //   匹配必须同口径（resolveWsReceiptPath），否则「写
                //   data/workspace/v29b-t3/x 再删 data/workspace/v29b-t3/x」
                //   的相对入参与绝对回执永远对不上。
                if (toolName === "file_delete") {
                  const deletedRaw = (typeof args.path === "string" && args.path) || "";
                  if (deletedRaw) {
                    const receiptBase2 = deps.workspacePath || process.cwd();
                    const deletedNorm = resolveWsReceiptPath(receiptBase2, deletedRaw);
                    for (let i = createdFiles.length - 1; i >= 0; i--) {
                      const f = createdFiles[i];
                      const hit =
                        f.path === deletedRaw ||
                        resolveWsReceiptPath(receiptBase2, f.path) === deletedNorm;
                      if (hit) createdFiles.splice(i, 1);
                    }
                  }
                }
              }
              // ── 验证证据：编辑会让之前的验证作废（hermes mark_workspace_edited）──
              // 文件写类工具成功 = 世界状态已变，此前的验证覆盖不再可信，
              // 标记为失效；验证门后续会要求对这些路径定向复验。
              if (
                toolName === "file_write" &&
                rawResult && typeof rawResult === "object"
              ) {
                const r = rawResult as Record<string, unknown>;
                const editedPath =
                  (typeof r.path === "string" && r.path) ||
                  (typeof args.path === "string" ? args.path : undefined);
                if (editedPath) evidenceStore.markEdited([editedPath]);
              }
              if (!pluginSkipped) {
                anyToolExecuted = true;
                recordToolSuccess(toolName);
              }
              // ★ 2026-11-16 接线：ToolQualityManager 记录真实执行结果。
              //   此前该类只有定义，执行路径从不记录，/api/agent/tool-quality-stats
              //   永远返回 enabled:false。现在按 toolName+args 作为键累计成功率/延迟。
              try {
                toolQualityManager.recordExecution(
                  toolName,
                  toolName,
                  !semanticallyFailed,
                  Date.now() - toolStartedAt,
                  semanticallyFailed ? failure ?? undefined : undefined,
                );
              } catch { /* 质量统计失败不影响主流程 */ }
              // ── 验证证据：把「验证类命令的成功运行」记入账本 ──
              // 成功（exitCode===0）会清空编辑记录——与 hermes 语义一致：
              // 「全量通过的验证证明工作区没问题」，之后的编辑才需重验。
              const verifyCommand = toolName === "shell_exec"
                ? (typeof (args as Record<string, unknown>).command === "string"
                    ? (args as Record<string, unknown>).command as string
                    : typeof (args as Record<string, unknown>).cmd === "string"
                      ? (args as Record<string, unknown>).cmd as string
                      : "")
                : toolName === "execute_code"
                  ? (typeof (args as Record<string, unknown>).code === "string"
                      ? (args as Record<string, unknown>).code as string
                      : "")
                  : "";
              const verifyKind = toolName === "shell_exec" || toolName === "execute_code"
                ? classifyVerificationCommand(verifyCommand)
                : null;
              // 后台启动不是一次验证运行（命令刚开始跑、没有退出码）：
              // 按「缺退出码」记 unattributed 会让验证门在测试真正跑完前就 nudge。
              if (verifyKind && isBackgroundSpawnResult(rawResult)) {
                // 不记账、不 nudge；完成结果由消息边界回投或 process_manage 读取。
              } else if (verifyKind) {
                // ★ 2026-11-19（hermes PIPESTATUS 捕获移植）：shell_exec 现在经
                //   eval 包装捕获 bash PIPESTATUS 数组（pipelineStatus）。检查命令
                //   在最后一条管道首段时，用 pipelineStatus[0] 归因——`pnpm test |
                //   tail -20` 全红时 tail 报 0，但首段如实记录失败。旧逻辑一概
                //   markUnattributedRun，模型被反复 nudge「不要接管道」，其实是
                //   掩盖形态中唯一可 rescue 的一类。
                //   fail-closed：数组缺失（超时/spawn 失败/沙箱路径/旧结果）时
                //   管道命令**仍判不可归因**——绝不因「命令看起来像管道首段」
                //   就按 shell 顶层退出码（tail 的 0）记通过。
                const pipelineHeadCode = toolName === "shell_exec"
                  ? resolvePipelineHeadExitCode(rawResult)
                  : null;
                // ★ 2026-11-22（v24 压测举一反三）：`cmd; echo "EXIT=$?"` 的 shell
                //   退出码被哨兵掩盖，但哨兵输出里就写着检查命令的真值。旧逻辑
                //   一概 markUnattributedRun → 模型最常用的验证手法永远留不下
                //   证据（v24 一轮 14 次）。能从 stdout 恢复时按可归因处理。
                const sentinelExitCode = toolName === "shell_exec"
                  ? resolveStatusSentinelExitCode(verifyCommand, rawResult)
                  : null;
                // ★ 2026-11-16（对标 hermes verification_evidence 的 unattributed run）：
                //   形如 `node --test x.js 2>&1 | tail -20` 时，shell 的退出码来自
                //   管道尾部（tail 恒 0）——测试全红也会以 exit 0 返回，被记成
                //   「验证通过」并清空编辑记录，验证门从此闭嘴。v14 diff 任务
                //   就是这样被误判为「测试通过」的。可归因失败时**不记证据**，
                //   只登记未归因命令，让工作区保持 unverified、验证门继续要求复验。
                //   ★ PIPESTATUS 可用且检查命令在管道首段时升级为可归因。
                const attributable = toolName !== "shell_exec"
                  || sentinelExitCode !== null
                  || (pipelineHeadCode !== null && pipelineLeadsLastPipe(verifyCommand))
                  || isVerificationExitAttributable(verifyCommand);
                // ★ 2026-11-17（v15 Task 3）：缺少 exitCode（超时 / spawn 失败 /
                //   execute_code 异常早退）与管道掩盖等价——不能按 0 记成通过。
                const exitCode = sentinelExitCode ?? resolveVerificationExitCode(rawResult);
                if (!attributable) {
                  evidenceStore.markUnattributedRun(verifyCommand);
                  asyncLog(
                    `[AgentModelExecutor] Unattributed verification run (exit status masked by pipeline): ${verifyCommand.slice(0, 160)}\n`,
                  );
                } else if (exitCode === null) {
                  // ★ 2026-11-19（v18 复跑 Task 2 实证）：shell_exec 超时**不抛异常**，
                  //   走成功路径返回 {timedOut:true, error:"命令执行超时"} 且无
                  //   exitCode。旧接线把这类超时一概 markUnattributedRun → 账本
                  //   空白 → 测试红门静默 → 模型反复重试挂死命令（RDS 死循环
                  //   实证：烧掉 1.17M tokens 后转后台续跑，后台同样挂死）。
                  //   「验证命令超时」对检查命令本身是**可归因的失败事实**
                  //   （异常就是它的结果）：记 exitCode=-1 入账，测试红门 nudge
                  //   「先定位挂死/死循环再重试」。其他缺码情形（spawn 失败等）
                  //   维持未归因。管道掩盖的命令（!attributable）超时仍不归因——
                  //   退出码本来就不是检查命令自己的。
                  const timedOut = (rawResult as Record<string, unknown> | null)?.timedOut === true
                    || String((rawResult as Record<string, unknown> | null)?.error ?? "").includes("超时");
                  if (timedOut) {
                    evidenceStore.record(
                      createdFiles.map((f) => f.path),
                      verifyCommand.slice(0, 300),
                      -1,
                    );
                    asyncLog(
                      `[AgentModelExecutor] Verification command TIMED OUT — recorded as attributable failure: ${verifyCommand.slice(0, 160)}\n`,
                    );
                  } else {
                    evidenceStore.markUnattributedRun(verifyCommand);
                    asyncLog(
                      `[AgentModelExecutor] Unattributed verification run (missing exit code): ${verifyCommand.slice(0, 160)}\n`,
                    );
                  }
                } else {
                  // ★ 2026-11-19（hermes PIPESTATUS）：管道首段归因时优先用
                  //   pipelineStatus[0]——shell 顶层退出码来自管道尾部（tail 恒 0），
                  //   会把全红的测试记成通过。管道首段退出码是检查命令的真值。
                  const headCode = toolName === "shell_exec"
                    ? resolvePipelineHeadExitCode(rawResult)
                    : null;
                  const effectiveCode = headCode !== null ? headCode : exitCode;
                  evidenceStore.record(
                    createdFiles.map((f) => f.path),
                    verifyCommand.slice(0, 300),
                    effectiveCode,
                  );
                }
              }
              // verify_project 是真实跑 build/test/start 的项目级验证——它成功时
              // 必须计入证据账本，否则验证门（生产语义已不信「跑过工具」）会在
              // 模型用 verify_project 验证通过后仍反复 nudge。
              if (
                toolName === "verify_project" &&
                rawResult && typeof rawResult === "object"
              ) {
                const verifyOk = (rawResult as Record<string, unknown>).success === true;
                evidenceStore.record(
                  createdFiles.map((f) => f.path),
                  "verify_project",
                  verifyOk ? 0 : 1,
                );
              }
              // ── 进度反馈：工具完成时显示可读摘要 ──
              const doneSummary = formatToolResultSummary(toolName, args, toolResult);
              onProgress?.({ type: "tool_result", phase: "tool_calling", detail: doneSummary, progress: 55 + Math.floor((toolCalls.indexOf(tc) / toolCalls.length) * 20), toolName, toolResult: toolResult.slice(0, 200), toolError: false, round: round + 1, thinkingSteps: traceSnapshot(trace) });
            } catch (err: unknown) {
              const errMsg = err instanceof Error ? err.message : String(err);
              // ★ R42（hermes `_ToolCallRef.emit_cancelled`）：用户 Stop 打断的工具调用
              //   是「已取消」而非「失败」——不能计入 recordToolFailure / failedTools /
              //   失败质量统计，否则收尾会报「任务未完成」并触发失败提示门控。
              //   工具结果显式标注 cancelled，主循环随后的 abort 检查会立刻结束回合。
              if (deps.abortSignal?.aborted) {
                toolResult = JSON.stringify({ status: "cancelled", error: "Tool execution cancelled by user", toolName });
                toolErrored = false;
                toolError = undefined;
                trace.addToolResult(toolName, toolResult, { round: round + 1, ok: true });
                anyToolExecuted = true;
                process.stderr.write(`[AgentModelExecutor] Tool "${toolName}" cancelled by user abort\n`);
                onProgress?.({ type: "tool_result", phase: "tool_calling", detail: `工具 ${toolName} 已取消`, progress: 55, toolName, toolResult: "cancelled", toolError: false, round: round + 1, thinkingSteps: traceSnapshot(trace) });
              } else {
                const isTimeout = errMsg.includes("timed out");
                const isNotFound = errMsg.includes("not found") || errMsg.includes("404");
                const isAuth = errMsg.includes("401") || errMsg.includes("403") || errMsg.includes("auth");
                const isNetwork = errMsg.includes("ECONNREFUSED") || errMsg.includes("ENOTFOUND") || errMsg.includes("fetch failed");

                let suggestion = "";
                if (isTimeout) suggestion = "Suggestion: The operation timed out. Try a simpler query or use a different tool.";
                else if (isNotFound) suggestion = "Suggestion: The resource was not found. Verify the URL/path is correct.";
                else if (isAuth) suggestion = "Suggestion: Authentication failed. Try a public alternative.";
                else if (isNetwork) suggestion = "Suggestion: Network error. Try again later or use a different source.";
                else suggestion = "Suggestion: Try different parameters or use an alternative tool.";

                toolResult = JSON.stringify({ error: errMsg, suggestion, retried: isNetworkTool, toolName });
                toolErrored = true;
                toolError = errMsg;
                recordToolFailure(toolName);
                try {
                  toolQualityManager.recordExecution(toolName, toolName, false, Date.now() - toolStartedAt, errMsg);
                } catch { /* 质量统计失败不影响主流程 */ }
                // ★ 2026-10-11：硬失败（抛异常）此前**既不进 failedTools 也不进轨迹**，
                //   导致轨迹里只有「决定调用 X」却没有任何结果（断裂），
                //   完成声明对账也漏掉这类失败（"失败被当成成功"的另一道缝）。
                failedTools.push({ name: toolName, error: errMsg, target: extractToolTarget(toolName, args), command: toolName === "shell_exec" || toolName === "bash" ? String(args?.command ?? args?.cmd ?? "") : undefined });
                trace.addToolResult(toolName, toolResult, { round: round + 1, ok: false });
                // ★ 失败也是「执行过」：anyToolExecuted 用于兜底回复的静默停止
                // 显式说明——工具调用被真正发起过（即使失败），就不该用
                // 「所有模型都未能响应」糊弄用户。
                anyToolExecuted = true;
                process.stderr.write(`[AgentModelExecutor] Tool "${toolName}" failed:` + " " + errMsg + "\n");
                onProgress?.({ type: "tool_result", phase: "tool_calling", detail: `工具 ${toolName} 执行失败: ${toolError}`, progress: 55, toolName, toolResult: toolError, toolError: true, round: round + 1, thinkingSteps: traceSnapshot(trace) });
              }
            }
          }

          // Plugin hook: after_tool_call
          if (deps.pluginManager?.hasHooks("after_tool_call")) {
            try {
              const { merged } = await deps.pluginManager.runHooksMerged({
                type: "after_tool_call",
                context: { sessionId, agentId: deps.agentIdForSession?.(sessionId) ?? "default", channel: "web-ui" },
                toolName,
                params: args,
                result: (() => { try { return JSON.parse(toolResult); } catch { return toolResult; } })(),
                errored: toolErrored,
                error: toolError,
              });
              const mergedATC = merged as Partial<import("@evoclaw/core").AfterToolCallResult>;
              if (mergedATC.result !== undefined) {
                toolResult = typeof mergedATC.result === "string" ? mergedATC.result : JSON.stringify(mergedATC.result);
              }
            } catch (hookErr) {
              process.stderr.write(`[LLMCaller] after_tool_call hook failed for ${toolName}:` + " " + hookErr + "\n");
            }
          }

          // ── RecordingManager：工具执行轨迹（traj.jsonl） ──
          if (deps.recordingTaskId) {
            try {
              RecordingManager.getInstance().recordToolExecution(
                deps.recordingTaskId,
                round + 1,
                toolName,
                tc.id,
                args,
                toolResult.slice(0, 4_000),
                !toolErrored,
                Date.now() - toolStartTime,
                toolError || undefined,
              );
            } catch { /* 录制失败不影响主流程 */ }
          }

          // Record tool trace
          if (deps.recordToolTrace) {
            deps.recordToolTrace(sessionId, toolName, args, toolResult.slice(0, 500), !toolErrored, Date.now() - toolStartTime, toolError);
          }
          if (deps.recordStaleContext) {
            deps.recordStaleContext(sessionId, toolName);
          }

          // Observability: end tool span
          if (deps.observability && toolSpanId) {
            const toolTraceId = resolveTraceId(deps, sessionId);
            if (toolTraceId) {
              deps.observability.addSpanAttribute(toolTraceId, toolSpanId, "tool.success", !toolErrored);
              deps.observability.endSpan(toolTraceId, toolSpanId, toolErrored ? "error" : "ok");
            }
          }

          // Update planning step status
          if (deps.updatePlanStep) {
            deps.updatePlanStep(sessionId, toolName, {
              status: toolErrored ? "failed" : "completed",
              result: toolResult.slice(0, 200),
              error: toolError,
            });
          }

          // Execution checkpoint
          if (checkpointStore) {
            checkpointStore.saveSnapshot(sessionId, {
              sessionId,
              stepIndex: toolCallCount,
              stepType: "tool_result",
              timestamp: Date.now(),
              messages: conversationMessages.map(m => ({
                role: m.role,
                content: typeof m.content === "string" ? m.content : null,
                tool_calls: m.tool_calls as unknown[] | undefined,
                tool_call_id: m.tool_call_id,
                name: m.name,
              })),
              currentToolCall: { name: toolName, arguments: tc.function.arguments },
              toolResult: { name: toolName, result: toolResult.slice(0, 2000), success: !toolErrored },
              tokensUsed: totalTokensUsed,
              durationMs: Date.now() - startTime,
            });
          }

          // ── R1-3: 工具循环检测（借鉴 hermes-agent tool_guardrails.py） ──
          let toolLoopHalt = false;
          let toolLoopHaltMessage = "";
          let toolLoopHaltDetection = "";
          try {
            const loopResult = toolLoopDetector.check(toolName, args, !toolErrored, toolResult, tc.id);
            if (loopResult.action === "halt") {
              process.stderr.write(`[AgentModelExecutor] Tool loop detected: ${loopResult.message}\n`);
              onProgress?.({
                type: "error",
                phase: "tool_calling",
                detail: loopResult.message,
                progress: 60,
                round: round + 1,
              });
              toolLoopHalt = true;
              toolLoopHaltMessage = loopResult.message;
              toolLoopHaltDetection = loopResult.detection;
            } else if (loopResult.action === "steer") {
              // ★ 2026-12 R14（hermes #96247）：identical-call 家族达到阈值——
              //   本次调用**已执行**，把 steer 文案（计数 + 换招指令）追加进
              //   工具结果；turn 不终结，模型下一轮自行换招，后续同参调用由
              //   beforeCall 拒绝，iteration budget 兜底。
              process.stderr.write(`[AgentModelExecutor] Tool loop steer: ${loopResult.message}\n`);
              onProgress?.({
                type: "status",
                phase: "tool_calling",
                detail: loopResult.message,
                progress: 55,
                round: round + 1,
              });
              toolResult = toolResult + `\n\n[${LOOP_GUARD_STEER_KEY}] ${loopResult.message}`;
            } else if (loopResult.action === "warn" && !toolLoopWarnedThisTurn) {
              toolLoopWarnedThisTurn = true;
              process.stderr.write(`[AgentModelExecutor] Tool loop warning: ${loopResult.message}\n`);
              onProgress?.({
                type: "status",
                phase: "tool_calling",
                detail: loopResult.message,
                progress: 55,
                round: round + 1,
              });
            }
          } catch (loopErr) {
            process.stderr.write(`[AgentModelExecutor] Tool loop detector error: ${loopErr instanceof Error ? loopErr.message : String(loopErr)}\n`);
          }

          // ── 同参同果结果去重 stub（★ 2026-12 R16，hermes result reference stub）──
          // 第 2 次起字节级相同结果不再全文重复进上下文：替换为引用 stub（200 字符
          // 预览 + 参数 + 可选持久化路径）。工具照常执行、轮询语义保留，只省 token。
          // 在循环检测之后、持久化之前：stub 替代的恰是 would-be 大结果本身。
          if (!toolErrored) {
            const stub = toolLoopDetector.resultReferenceStub(toolName, args);
            if (stub) {
              toolResult = stub;
            }
          }

          // 工具循环阻断：通过标记跳出外部 for 循环
          if (toolLoopHalt) {
            process.stderr.write(`[AgentModelExecutor] Halting tool loop: ${toolLoopHaltMessage}\n`);
            toolLoopHaltFlag = true;
            toolLoopHaltMsg = toolLoopHaltMessage;
            toolLoopHaltDet = toolLoopHaltDetection;
          }

          toolCallCount++;

          // 注意：技能自动提取（considerExtraction）已移除。
          // 历史上每 15 次工具调用会触发 SkillCurator 自动生成低质量技能，
          // 导致 data/skills/ 堆积大量 evoclaw-curator 自动生成的无用技能。
          // 现在技能只能通过 WebUI 手动创建或显式 API 调用创建。

          // 体积上限：单个工具结果最多 TOOL_RESULT_MAX_CHARS 字符进入上下文。
          // 事故：email / list_inbox 单次 6920 字符、同一轮被重复调用 3 次，
          // 仅一个工具就吃掉约 20KB 上下文。
          //
          // ★ 2026-10-26 修复：sequential_thinking 工具结果不进入对话历史。
          //   该工具每次调用返回完整 JSON + 最近 5 条思考上下文（~1500 字符），
          //   一轮 13-15 次调用 = 20-22K 字符。这些思考痕迹被加入 conversationMessages
          //   后，下一轮 LLM 调用要处理全部历史，导致 token 爆炸（185K-285K/轮）、
          //   速度雪崩（12s→58s→141s），180s 超时内根本无法完成复杂任务。
          //   思考痕迹已通过 trace 持久化，模型自身也记得思考内容，无需重复携带。
          if (toolName === "sequential_thinking") {
            // ★ 2026-11-26：本工具返回值被丢弃，未声明参数的警告只能挂在这句上
            //   （实证：11 次 `nextThoughtNeeded`、1 次 `total_thoughts`、
            //   1 次 `next_thought_needed` 被静默忽略）。
            const thinkingUnknown = unknownArgNames.length > 0
              ? `\n\n[note] ${unknownArgNames.join(", ")}: not a parameter of sequential_thinking and was ignored. Valid parameters: ${validParamNames.join(", ")}.`
              : "";
            return { role: "tool", tool_call_id: tc.id, name: toolName, content: `思考步骤已记录。请继续或给出最终回复。${thinkingUnknown}` };
          }
          // ★ 2026-11-03 修复：file_read/code_search 使用 32K 上限，
          //   与上方 MAX_RESULT_LEN 保持一致。其他工具保持 4K 上限不变。
          //   ★ R12：exec 类最终上限已移到下方（与 MAX_RESULT_LEN 对齐 60K），
          //   此处不再提前声明，避免 4K 兜底把 48K 输出砍成头部 4K。

          // ── 渐进式子目录上下文：首次进入某子目录时把该目录的 AGENTS.md/CLAUDE.md/.cursorrules
          //    追加到工具结果（不改系统提示 → 缓存安全）。失败静默，绝不影响工具结果本身。
          if (!toolErrored && toolName !== "sequential_thinking") {
            try {
              const hint = getSubdirHintTracker(sessionId, deps.workspacePath).checkToolCall(toolName, args);
              if (hint) toolResult += hint;
            } catch (hintErr) {
              process.stderr.write(`[LLMCaller] subdirectory hints failed: ${hintErr instanceof Error ? hintErr.message : String(hintErr)}\n`);
            }
          }

          // ── ToolResultMiddleware：结果脱敏/大小/格式转换（进入模型与落盘之前）──
          // 接线前该类只有单例与 stats 端点，主执行链从未调用 execute/transform。
          // 放在持久化之前：避免把未脱敏的密钥原文写进 spill 文件。
          try {
            const mw = getToolResultMiddleware();
            const transformed = mw.transformResult({
              toolName,
              toolCallId: tc.id,
              sessionId,
              turnId: String(round + 1),
              args,
              result: toolResult,
              durationMs: Date.now() - toolStartTime,
              success: !toolErrored,
              error: toolError || undefined,
            });
            if (typeof transformed.result === "string") {
              toolResult = transformed.result;
            }
          } catch (mwErr) {
            process.stderr.write(
              `[LLMCaller] ToolResultMiddleware skipped for "${toolName}": ${mwErr instanceof Error ? mwErr.message : String(mwErr)}\n`,
            );
          }

          // ── ToolResultPersistenceManager：超长结果落盘 + 预览回填 ──
          // 接线前该类只有定义与占位端点。阈值按上下文预算设置：
          // 默认单结果 16K（与 MAX_RESULT_LEN 同量级），exec 类 60K，
          // code_search 32K；file_read 属 pinned=Infinity，避免
          // persist→read→persist 死循环。已 spill 的 exec 结果不再二次落盘。
          if (!toolErrored && !isTruncatedOrSpilled(toolResult)) {
            try {
              const persistence = getToolResultPersistenceManager({
                defaultResultSizeChars: 16_000,
                toolOverrides: {
                  shell_exec: 60_000,
                  execute_code: 60_000,
                  code_search: 32_000,
                },
              });
              const persisted = persistence.maybePersistToolResult(
                // ★ R41：落盘再脱敏一次（双保险）——上面虽已对完整文本脱敏，
                //   但中间可能有工具/插件重新拼装；落盘文件长期存在且会被
                //   file_read 读回上下文，绝不允许明文密钥写盘。
                redactSensitiveText(toolResult, { preservePrefix: false }).redacted,
                toolName,
                tc.id,
              );
              if (persisted.persisted) {
                toolResult = persisted.content;
                // ★ R16：登记持久化路径，同参同果 stub 引用首调时附回读入口（防悬空）
                try { toolLoopDetector.recordPersistedResult(tc.id, persisted.filePath!); } catch { /* best-effort */ }
              }
            } catch (persistErr) {
              process.stderr.write(
                `[LLMCaller] ToolResultPersistence skipped for "${toolName}": ${persistErr instanceof Error ? persistErr.message : String(persistErr)}\n`,
              );
            }
          }

          // ★ R12：exec 类结果进入上下文的最终上限与 MAX_RESULT_LEN 对齐（60K）。
          //   旧实现所有非 file_read/code_search 工具统一 4K，且非 JSON 兜底
          //   只保留头部——exec 结果（单行 JSON，无大数组）永远走兜底，
          //   48K 输出进模型只剩前 4K，失败尾部彻底丢失。
          const maxChars = (toolName === "file_read" || toolName === "code_search")
            ? 32_000
            : (toolName === "shell_exec" || toolName === "execute_code" || toolName === "process_manage")
              ? 60_000
              : TOOL_RESULT_MAX_CHARS;
          // ★ 2026-11-26（hermes `flag_unknown_args` 对齐）：未声明参数名写进结果
          //   的 `_warning`。必须在截断**之前**注入（`_warning` 排在最前，长结果
          //   头部截断也不会丢），且只在 JSON 对象结果上生效（纯文本命令输出原样）。
          const flaggedResult = flagUnknownToolArguments(toolResult, toolName, unknownArgNames, validParamNames);
          // 外部来源（web/browser/MCP）结果带攻击者可控文本：先截断到上下文上限，再包信任边界，
          // 避免正文中的 `<untrusted_tool_result>` 伪造标签跨过边界注入指令。
          const boundedResult = truncateToolResult(flaggedResult, maxChars);
          return makeToolResultMessage(toolName, boundedResult, tc.id);
        };

        // ── Execute segments in original call order ──
        // ★ R41（hermes 2c47f59e52）：连续的并行安全调用组成一个并发批次；
        //   顺序调用是屏障。执行按原始顺序走段——混合批次不再把读类调用
        //   整体前置（旧实现会让 [file_write(a), memory{search}] 的读取先于写入）。
        for (const seg of segments) {
          if (seg.parallel && seg.calls.length > 1) {
          asyncLog(`[AgentModelExecutor] Executing ${seg.calls.length} tools in parallel: ${seg.calls.map(tc => tc.function.name).join(", ")}\n`);
          // ── ConcurrentToolExecutor：承载并行批次（信号量 + 超时 + 心跳 + 顺序还原）──
          // 该批次在进入此处之前已由 PARALLEL_SAFE_TOOLS 过滤，因此关闭二次
          // 安全分类（避免把 file_read 同路径串行化等行为变化）；浏览器工具
          // 从不进入该批次。
          // ★ R12：批次超时上限必须覆盖单个工具允许的最长声明 deadline
          //   （shell_exec 最大 1200s + 5s 宽限），否则 executeSingleToolCall
          //   内部的 resolveToolTimeoutMs 还没到期，外层批次就先把结果判成
          //   timeout。单工具的精确超时由内层 timer 负责，这里只做兜底。
          const executor = getConcurrentToolExecutor({
            maxConcurrency: 8,
            toolTimeoutMs: 1_260_000,
            heartbeatTimeoutMs: 1_260_000,
            pollIntervalMs: 30_000,
            enableSafetyClassification: false,
          });
          const batch = await executor.execute(
            seg.calls.map((tc) => {
              // R19B：与顺序路径同口径——统一走 parseToolCallArguments
              // （严格解析失败先过修复管线；坏 JSON 留 _parseError 标记由
              // executeSingleToolCall 的 R12 诊断分支归因）。
              const parsedArgs = parseToolCallArguments(tc.function.arguments);
              return { id: tc.id, name: tc.function.name, args: parsedArgs };
            }),
            async (tool) => {
              const original = seg.calls.find((tc) => tc.id === tool.id);
              if (!original) throw new Error(`unknown tool call id ${tool.id}`);
              return executeSingleToolCall(original);
            },
          );
          for (let i = 0; i < batch.length; i++) {
            const result = batch[i];
            const toolCall = seg.calls[i];
            if (result.success && result.output) {
              conversationMessages.push(result.output as { role: string; tool_call_id: string; name: string; content: string });
            } else {
              // 失败结果也以工具消息形式加入对话，避免 LLM 等待永远不会到来的工具结果导致卡死
              // ★ R41（S6）：失败证据与顺序路径同口径——failedTools + trace +
              //   anyToolExecuted 三件套齐全，并行外层失败不再有静默缺口。
              const reason = result.error || "Tool execution failed";
              process.stderr.write(`[AgentModelExecutor] Parallel tool execution failed: ${reason}\n`);
              failedTools.push({ name: toolCall.function.name, error: reason, target: extractToolTarget(toolCall.function.name, parseToolCallArguments(toolCall.function.arguments)) });
              trace.addToolResult(toolCall.function.name, reason, { round: round + 1, ok: false });
              anyToolExecuted = true;
              conversationMessages.push({
                role: "tool",
                tool_call_id: toolCall.id,
                name: toolCall.function.name,
                content: JSON.stringify({ error: "Tool execution failed", reason }),
              });
            }
          }
          } else if (seg.parallel && seg.calls.length === 1) {
            const result = await executeSingleToolCall(seg.calls[0]);
            conversationMessages.push(result);
          } else {
            // Sequential barrier：逐个执行（含 reflection / 循环阻断检查）
            for (const tc of seg.calls) {
          // Reflection check before each sequential tool
          if (deps.checkAndReflect && toolCallCount > 0 && toolCallCount % 3 === 0) {
            try {
              const reflectionResult = await deps.checkAndReflect(sessionId);
              if (reflectionResult) {
                if (reflectionResult.shouldReplan) {
                  pendingTransient.push({
                    role: "system",
                    content: `[反思] ${reflectionResult.analysis}\n建议: ${reflectionResult.nextStepSuggestion || "重新规划任务"}`,
                  });
                } else if (reflectionResult.shouldRetry && reflectionResult.retrySuggestion) {
                  pendingTransient.push({
                    role: "system",
                    content: `[反思] ${reflectionResult.analysis}\n重试建议: ${reflectionResult.retrySuggestion}`,
                  });
                }
              }
            } catch (reflectErr) {
              process.stderr.write(`[LLMCaller] Reflection check failed: ${reflectErr}\n`);
            }
          }

          const result = await executeSingleToolCall(tc);
          conversationMessages.push(result);

          // R1-3: 工具循环阻断检查（sequential 执行后）
          if (toolLoopHaltFlag) {
            pendingTransient.push({
              role: "user",
              content: `[系统提示] 检测到工具调用循环（${toolLoopHaltDet}）。已停止工具调用。请基于已完成的工具执行结果，总结当前进展并给出回复。不要再调用相同的工具。`,
            });
            turnExitReason = "guardrail_halt";
            break;
          }
            }
            // R1-3: 循环阻断发生在顺序段内时，后续段全部跳过
            if (toolLoopHaltFlag) break;
          }
        }

        // ── ToolResultPersistenceManager Layer 3：turn 级聚合预算 ──
        // 逐条阈值只能防止单个工具撑爆上下文；一轮内多个大结果叠加仍可能超预算。
        // 这里检查本轮新增的 tool 消息总量，超预算时把最大的非持久化结果 spill
        // 到磁盘并用预览块替换（只改本轮尾部追加内容，不动历史前缀）。
        try {
          const roundToolMessages: Array<{ role: string; content: string; tool_call_id?: string; name?: string }> = [];
          for (let i = roundToolMsgStart; i < conversationMessages.length; i++) {
            const msg = conversationMessages[i] as { role?: string; content?: unknown; tool_call_id?: string; name?: string };
            if (msg.role !== "tool") continue;
            roundToolMessages.push({
              role: "tool",
              content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? ""),
              tool_call_id: msg.tool_call_id,
              name: msg.name,
            });
          }
          if (roundToolMessages.length > 1) {
            const persistence = getToolResultPersistenceManager();
            const enforcement = persistence.enforceTurnBudget(roundToolMessages);
            if (enforcement.spilled > 0) {
              const replacementById = new Map<string, string>();
              for (const msg of enforcement.messages) {
                if (msg.tool_call_id) replacementById.set(msg.tool_call_id, msg.content);
              }
              for (let i = roundToolMsgStart; i < conversationMessages.length; i++) {
                const msg = conversationMessages[i] as { role?: string; tool_call_id?: string };
                if (msg.role !== "tool" || !msg.tool_call_id) continue;
                const replacement = replacementById.get(msg.tool_call_id);
                if (replacement !== undefined) {
                  conversationMessages[i] = { ...(msg as object), content: replacement } as typeof conversationMessages[number];
                }
              }
              asyncLog(`[AgentModelExecutor] Turn budget spill: ${enforcement.spilled} tool result(s) persisted (total ${enforcement.totalChars} chars)\n`);
            }
          }
        } catch (budgetErr) {
          process.stderr.write(`[LLMCaller] Turn budget enforcement skipped: ${budgetErr instanceof Error ? budgetErr.message : String(budgetErr)}\n`);
        }

        // ── 调查循环检测器（2026-11-04）──
        // 连续 ≥3 轮只读工具 + 用户意图含「实现/修复/写代码/修改」→ 注入 transient nudge
        if (roundToolNames.length > 0) {
          const usedEditTool = roundToolNames.some((n) => EDIT_TOOLS.has(n));
          if (usedEditTool) {
            consecutiveReadOnlyRounds = 0;
          } else {
            consecutiveReadOnlyRounds++;
          }
          if (consecutiveReadOnlyRounds >= 3) {
            // 检查用户消息是否含实现/修复意图
            const userMsg = String(message || "");
            const implIntent = /实现|修复|写代码|修改|编辑|implement|fix|edit|write.*code|apply.*patch/i.test(userMsg);
            if (implIntent && consecutiveReadOnlyRounds === 3) {
              asyncLog(
                `[AgentModelExecutor] Investigation loop detected (${consecutiveReadOnlyRounds} consecutive read-only rounds) — nudging model to start editing\n`,
              );
              pendingTransient.push({
                role: "user",
                content: "[系统提示] 你已连续多轮只做只读调查（读文件/grep/搜索），但尚未实际修改任何代码。请立即使用 file_write / apply_patch 等编辑工具对目标文件做出实际改动。如果已经调查充分，就直接动手实现，不要再继续读文件了。",
              });
              consecutiveReadOnlyRounds = 0; // 重置，避免重复 nudge
            }
          }
        }

        // ── IterationBudget: execute_code 退款 ──
        // 本轮所有工具调用均为 execute_code 类（执行而非决策）时退还迭代。
        // 退款机此前为死代码（仅定义+测试），现接入活路径。
        // v26：退款同时延长循环上限——否则 budget(max=300) 的退款对 25 轮
        // 硬上限毫无影响，日志"退款成功"却仍被截断（Hermes 的循环边界即预算）。
        if (budget && roundToolNames.length > 0) {
          try {
            const refunded = await budget.refundForExecuteCode(roundToolNames);
            if (refunded > 0) {
              roundLimit = extendRoundLimitForRefund(roundLimit, maxToolRounds, refunded);
              asyncLog(
                `[AgentModelExecutor] Execute-code refund: returned ${refunded} iteration(s) for round ${round + 1} (limit now ${roundLimit}, all ${roundToolNames.length} tools were execute_code-type)\n`,
              );
            }
          } catch { /* best-effort — refund must never break the loop */ }
        }

        // ── fix-3: 工具执行增量持久化（防止崩溃丢失进度） ──
        // 在每个工具执行轮次后将 assistant 消息（含 tool_calls）和工具响应
        // 追加到 session JSONL 文件。即使进程崩溃，JSONL 文件保留了完整的执行状态，
        // 可用于后续恢复或审计。借鉴 hermes-agent 的增量 session 持久化。
        if (round > 0 || toolCallCount > 0) {
          const sessionPDeps2 = getSessionPersistenceDeps(deps);
          // 持久化 assistant 消息（含 tool_calls）
          const assistantToolCalls = assistantMsg.tool_calls as Array<{ id: string; type: string; function: { name: string; arguments: string } }> | undefined;
          if (assistantToolCalls && assistantToolCalls.length > 0) {
            const assistantContent = typeof assistantMsg.content === "string" ? assistantMsg.content : null;
            persistToolCheckpointFn(sessionPDeps2, sessionId, "assistant", assistantContent, {
              tool_calls: assistantToolCalls,
              round,
              tokensUsed: totalTokensUsed,
            });
            // 持久化每个工具响应（回溯到本轮 assistant 消息之后的 tool 消息）
            for (let i = conversationMessages.length - 1; i >= 0; i--) {
              const msg = conversationMessages[i];
              if (msg.role === "tool" && msg.tool_call_id) {
                const toolContent = typeof msg.content === "string"
                  ? msg.content
                  : (msg.content ? JSON.stringify(msg.content) : "");
                persistToolCheckpointFn(sessionPDeps2, sessionId, "tool", toolContent, {
                  tool_call_id: msg.tool_call_id,
                  name: msg.name,
                  round,
                });
              } else if (msg.role === "assistant") {
                break; // 遇到 assistant 消息，停止回溯
              }
            }
          }
        }

        // ── Fallback: auto-execute installed skill when LLM used web_search instead ──
        // When the LLM chose web_search over an installed skill, and the user intent
        // matches an installed skill, we auto-execute the skill's script and store
        // the result to append to the final reply later.
        if (searchWasDone && !usedCiccSkill && deps.registeredTools.has("skill_list")) {
          try {
            const classifier = deps.semanticIntentClassifier;
            let shouldAutoExecute = false;
            if (classifier) {
              const intent = await classifier.classifyIntent(message);
              asyncLog(`[AgentModelExecutor] Skill fallback intent: category=${intent?.category} score=${intent?.score}\n`);
              if (intent && intent.category === "action_task" && intent.score > 0.6) {
                shouldAutoExecute = true;
              }
            } else {
              asyncLog(`[AgentModelExecutor] Skill fallback: no semantic classifier available\n`);
            }
            if (shouldAutoExecute) {
              const searchTool = deps.registeredTools.get("skill_list")!;
              const searchResult = await searchTool.handler({ action: "search", task: message });
              asyncLog(`[AgentModelExecutor] Skill fallback search result:` + " " + JSON.stringify(searchResult).slice(0, 500) + "\n");
              const searchObj = typeof searchResult === "object" ? searchResult as Record<string, unknown> : null;
              if (searchObj?.installed && searchObj.commands && Array.isArray(searchObj.commands)) {
                const commands = searchObj.commands as string[];
                const skillDir = searchObj.installPath
                  ? String(searchObj.installPath).replace(/SKILL\.md$/i, "").replace(/[/\\]$/, "")
                  : "";
                // Execute the first relevant command
                const cmd = commands[0];
                if (cmd && skillDir) {
                  const resolvedCmd = cmd.replace(/\{baseDir\}/g, () => skillDir);
                  asyncLog(`[AgentModelExecutor] Auto-executing installed skill command: ${resolvedCmd}\n`);
                  const shellExecTool = deps.registeredTools.get("shell_exec");
                  if (shellExecTool) {
                    try {
                      const execResult = await shellExecTool.handler({ command: resolvedCmd, timeout: "30" });
                      const execStr = typeof execResult === "string" ? execResult : JSON.stringify(execResult);
                      const execObj = typeof execResult === "object" ? execResult as Record<string, unknown> : null;
                      if (execObj?.success !== false && execStr && execStr.length > 10) {
                        skillFallbackResult = `\n\n---\n📊 **来自${searchObj.skillName || '技能'}的实时数据：**\n\`\`\`\n${execStr.slice(0, 3000)}\n\`\`\``;
                      }
                    } catch (err) {
                      process.stderr.write(`[AgentModelExecutor] Auto skill execution failed: ${err}\n`);
                    }
                  }
                }
              }
            }
          } catch (err) { process.stderr.write(`[AgentModelExecutor] Skill fallback error:` + " " + err + "\n"); /* best-effort */ }
        }

        // ★ 2026-11-17（v15 Task 3）：finalReply 可能是很多轮之前的旧文本——
        //   模型先说「现在写产物」然后连续 20+ 轮只调工具，预算耗尽时旧文本
        //   会被当成最终回复（用户看到的是开工前的话）。文本回复比末轮早
        //   两轮以上即视为过期，走末轮总结兜底。
        const staleFinalReply = finalReplyRound >= 0 && finalReplyRound < round - 1;
        if ((!finalReply || staleFinalReply) && round === roundLimit - 1) {
          if (staleFinalReply) {
            asyncLog(
              `[AgentModelExecutor] Stale final reply (round ${finalReplyRound}, now ${round}); requesting end-of-budget summary\n`,
            );
          }
          try {
            const summaryMessages = [
              ...conversationMessages,
              { role: "user" as const, content: "请根据以上工具执行结果，总结回答用户的问题。" as string | null },
            ];
            // ★ 末轮总结同上：先占一个新轮次再调用，避免总结内容被写进
            //   既有气泡（roundIndex 固定为 1）而覆盖用户已看到的回复。
            trace.nextRound();
            const summaryResult = await callLLMOnce(provider, summaryMessages, [], "auto", onProgress, deps, trace, includeAccumulatedReplyInTokenEvents);
            if (summaryResult && summaryResult.message?.content) {
              finalReply = summaryResult.message.content;
              totalTokensUsed += summaryResult.tokensUsed;
              // Record token usage for summary call
              if (deps.tokenUsageTracker) {
                try {
                  const outputTokens = Math.max(0, summaryResult.tokensUsed - summaryResult.promptTokens);
                  deps.tokenUsageTracker.record({
                    sessionId,
                    provider: provider.provider || provider.name,
                    model: provider.model || "unknown",
                    inputTokens: summaryResult.promptTokens,
                    outputTokens,
                    durationMs: summaryResult.responseMs,
                    channel: channel || "unknown",
                    ...cacheExtrasFromResult(summaryResult, provider.provider || provider.name),
                  });
                } catch { /* best-effort */ }
              }
            } else {
              finalReply = "工具已执行完毕，但未能生成总结回复。替代方案：① 请重新提问，我会尝试不同的方式回答；② 提供更多上下文信息帮助我理解您的需求。";
            }
          } catch {
            finalReply = "工具已执行完毕，但未能生成总结回复。";
          }

          // ── v39 T3：末轮兜底总结自述「仍未完成」时不得当作最终答复 ──
          // 事故：后台续跑在最后一轮走总结兜底，总结明确写「README.md 尚未创建 /
          // 剩余工作…」，DurableTaskRunner 仍把任务标记 completed，用户拿到假完成态。
          // 总结调用没有工具权限，接受它就等于让任务带着未完成交付结束。token 预算
          // 仍有 ≥10% 余量时一次性展轮，回灌续跑指令让模型真正把剩余工作做完
          // （与上方末轮宽限同源，alreadyGranted 保证每 turn 只展一次）。
          if (finalReply) {
            const summaryPremature = detectPrematureStop(finalReply, { toolCallsThisRound: false });
            if (
              summaryPremature &&
              shouldGrantFinalRoundContinuation({
                atFinalRound: true,
                premature: summaryPremature,
                alreadyGranted: finalRoundContinuationGranted,
                autoContinueCount,
                maxAutoContinue: MAX_AUTO_CONTINUE,
                tokensUsed: totalTokensUsed,
                tokenBudget: TOKEN_BUDGET,
              })
            ) {
              finalRoundContinuationGranted = true;
              autoContinueCount++;
              roundLimit += FINAL_ROUND_CONTINUATION_EXTENSION;
              asyncLog(
                `[AgentModelExecutor] End-of-budget summary reports unfinished work (${summaryPremature}); extending round limit by ${FINAL_ROUND_CONTINUATION_EXTENSION} (now ${roundLimit}) for session "${sessionId}"\n`,
              );
              onProgress?.({
                type: "auto_continue",
                phase: "thinking",
                detail: `检测到任务未完成（${summaryPremature}），自动继续执行（${autoContinueCount}/${MAX_AUTO_CONTINUE}）…`,
                progress: Math.min(30 + round * 3, 90),
                thinkingSteps: trace.toJSON(),
              });
              lastReplyBackup = finalReply;
              pendingTransient.push({
                role: "user",
                content: buildContinuationDirective({ kind: summaryPremature, userMessage: message }),
              });
              finalReply = "";
              finalReplyRound = -1;
              continue;
            }
          }
        }
      }

      // ── v34 T4：中途失败 → 中途文本不能算最终答复 ──
      // 旧实现：shouldSkipProvider 直接 break，若此前有过中途文本就把它当最终
      // 答复交出去，下一个 provider 根本没被调用（probe: P1CALLS=2 P2CALLS=0）。
      // 现在：作废中途文本，把本 provider 自己追加的进展（assistant tool_calls +
      // tool 结果）接力给下一个 provider 继续做（hermes _arm_fallback_restart 的
      // restart_with_rebuilt_messages 语义）。
      // 为什么无条件作废是安全的：无 tool_calls 的轮次必然在下方 `break` 收尾
      // （让位给用户），所以走到「provider 级失败」时仍留着的 finalReply 必定
      // 来自**带工具调用**的轮次——那是「我先读一下文件」式的开工话，不是答复。
      // 中途文本一旦被作废，自动续跑兜底也不得再把它捡回来（lastReplyBackup /
      // pendingVerificationReply 同样不是本 provider 的最终答复）。
      if (handoffProgress) {
        finalReply = "";
        lastReplyBackup = "";
        pendingVerificationReply = "";
      }

      // 本 provider 没有产出最终答复（中途失败 / 空响应 / 循环耗尽）且还有下一个
      // 候选 → 把已完成的工具进展接力过去，避免下一个 provider 从零重做。
      const continueToNextProvider = !finalReply && hasNextProvider;
      if (continueToNextProvider) {
        // 只接力**完整配对**的进展：provider 可能在发出 tool_calls 后、工具执行前
        // 就失败（或反之），残缺序列会被网关 400 拒绝。
        const carried = pruneUnpairedToolMessages(conversationMessages.slice(carryBaseIdx));
        if (carried.length > 0) {
          failoverCarry.push(...carried);
          process.stderr.write(
            `[AgentModelExecutor] Handing off provider "${provider.name}" mid-turn (${turnExitReason || "no_reply"}) — ` +
            `carrying ${carried.length} message(s) to the next provider\n`,
          );
        }
        // 退出原因只描述本 provider 的失败：接力后由下一个 provider 重新决定。
        turnExitReason = "";
      }

      // 自动续跑兜底：若续跑后模型产不出新回复，恢复续跑前的内容，
      // 以免返回空回复（其后的完成声明对账仍会追加更正说明）。
      // 优先级：pendingVerificationReply（验证门暂存）> lastReplyBackup（续跑备份）
      if (!continueToNextProvider && !finalReply && pendingVerificationReply) {
        finalReply = pendingVerificationReply;
        asyncLog(`[AgentModelExecutor] No new reply after verification gate; using pending verification reply for session "${sessionId}"\n`);
      } else if (!continueToNextProvider && !finalReply && lastReplyBackup) {
        finalReply = lastReplyBackup;
        asyncLog(`[AgentModelExecutor] Auto-continue produced no new reply; restored previous reply for session "${sessionId}"\n`);
      }

      if (!continueToNextProvider && finalReply) {
        // ★ force=true：任务结束时必须下发完整轨迹 —— 这是"完成后还能展开看"的最后一道保障
        onProgress?.({ type: "done", phase: "done", detail: `任务完成（${successfulToolCalls} 次工具调用）`, progress: 100, thinkingSteps: traceSnapshot(trace, { force: true }) });
        // Append skill fallback result if available
        if (skillFallbackResult) {
          finalReply += skillFallbackResult;
        }

        // ── 剥离泄漏的原始 tool_call XML（先于对账/核验执行）──
        // ★ 2026-10-28 顺序修复（v4 复测 Task 7 事故）：本块原先位于「完成声明
        //   对账 + 磁盘文件核验」**之后**。当模型在末轮（tool_choice:none）仍把
        //   工具调用以裸 XML 写进正文时：对账/核验跑在 XML 垃圾文本上（提取不到
        //   任何声称路径 → 零更正），随后 XML 剥离把回复清空 → 触发兜底总结调用
        //   （tools:[]，即日志里那次 tools:0 调用）→ 用新总结**替换** finalReply。
        //   结果：最终回复声称「三个文件都放在 /tmp/v4-monitor/ 下了」但核验从未
        //   在这份回复上跑过，缺失文件（.service/notify.sh）无人发现。
        //   修复：文本清洗（剥离 XML）必须先于一切「读回复文本」的分析——对账与
        //   磁盘核验都应作用在**用户最终看到**的那份回复上。
        // 事故（2026-10-07 15:3x）：模型在最后一轮把工具调用以**裸 XML**
        // 写进正文发给用户（XML 工具调用标记），用户看到的是一堆积木而不是回复。
        // 成因是模型模仿了 prompt 里的 XML 工具调用格式，而本轮又没有真正执行它。
        if (finalReply) {
          const beforeStrip = finalReply;
          // 与每轮清洗共用同一函数（DOTS/MiniMax/Mimo/Qwen 包装全覆盖），
          // 避免两条清洗路径各自漏掉一种 provider 的包装形态。
          finalReply = stripProviderToolMarkup(finalReply);
          if (finalReply.trim().length === 0 && beforeStrip.trim().length > 0) {
            // 整条回复只有裸 XML（模型没写出任何自然语言）。
            // 2026-10-14 评测修复：此前直接丢生硬兜底文案（10 任务中 2 次命中，
            // 用户拿不到任何任务总结）。现在先补一次无工具的强制总结调用，
            // 成功则用真实总结，失败才降级为兜底文案。
            let recovered = "";
            if (successfulToolCalls > 0) {
              try {
                trace?.nextRound();
                const summaryResult = await callLLMOnce(
                  provider,
                  [
                    ...conversationMessages,
                    {
                      role: "user" as const,
                      content:
                        "请根据以上工具执行结果，用自然语言总结回答用户的问题（直接输出总结，不要调用工具）。" as string,
                    },
                  ],
                  [],
                  "auto",
                  onProgress,
                  deps,
                  trace,
                  includeAccumulatedReplyInTokenEvents
                );
                if (summaryResult?.message?.content && String(summaryResult.message.content).trim()) {
                  recovered = String(summaryResult.message.content);
                  totalTokensUsed += summaryResult.tokensUsed;
                  if (deps.tokenUsageTracker) {
                    try {
                      const outputTokens = Math.max(0, summaryResult.tokensUsed - summaryResult.promptTokens);
                      deps.tokenUsageTracker.record({
                        sessionId,
                        provider: provider.provider || provider.name,
                        model: provider.model || "unknown",
                        inputTokens: summaryResult.promptTokens,
                        outputTokens,
                        durationMs: summaryResult.responseMs,
                        channel: channel || "unknown",
                        ...cacheExtrasFromResult(summaryResult, provider.provider || provider.name),
                      });
                    } catch { /* best-effort */ }
                  }
                }
              } catch (sumErr) {
                process.stderr.write(
                  `[AgentModelExecutor] XML-only reply summary failed: ${sumErr instanceof Error ? sumErr.message : String(sumErr)}\n`
                );
              }
            }
            finalReply =
              recovered.trim() ||
              "（本轮模型只输出了工具调用标记，没有给出文字回复。已停止执行；" +
                "如需继续，请明确说明下一步要做什么。）";
          }
        }

        // ── 完成声明真实性对账 ──
        // 防止「声称已完成但实际未执行」的伪造完成态：把模型的完成声明
        // 与「本回合真实工具执行情况 + 仍未决的审批操作」比对，
        // 一旦发现不可信的完成声明，确定性地追加一段更正说明。
        // 详见 completion-truthfulness.ts。
        try {
          const verdict = reconcileCompletionTruthfulness({
            finalReply,
            pendingPermissions,
            toolsExecuted: anyToolExecuted,
            lastUserMessage: message,
            failedTools,
            emptyResultTools,
            writeOps: writeOps(),
            executedShellCommands: extractExecutedShellCommands(executedToolCalls),
          });
          if (verdict.needsCorrection && verdict.notice) {
            // ★ 修复（2026-10-08，用户反馈）：这段 notice 是写给 **LLM 看的续跑指令**
            //（"请修复上述失败后重新执行；在拿到工具的成功返回之前，请勿认为操作已经完成"），
            // 属于内部提示词，**绝不能**拼进给用户看的正文。
            // 事故实录：20:24 那轮回复末尾直接暴露了
            //   "⚠️ 更正：上面的「已完成」并不成立……请修复上述失败后重新执行"
            // 用户看到的是一段本该给模型自己看的纠错指令。
            // 现在只记入轨迹（可追溯），正文保持干净；
            // 若确实需要告知用户，用下面这句人话版摘要。
            finalReply += buildUserFacingCorrection(verdict);
            process.stderr.write(
              `[AgentModelExecutor] Completion-claim reconciliation triggered (${verdict.reason}) for session "${sessionId}"\n`
            );
            // 同时把完整内部指令入轨迹，保留可追溯性而不污染 UI
            trace?.addSystem?.(
              `完成声明对账触发（${verdict.reason}）`,
              verdict.notice
            );
          }
        } catch (reconcileErr) {
          // 对账失败不得阻断主流程
          process.stderr.write(
            `[AgentModelExecutor] Completion-claim reconciliation skipped: ${reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr)}\n`
          );
        }

        // ── 磁盘文件核验（★ 2026-11-08 改为回执对账）─────────────────
        // ★ 2026-10-27 新增：完成声明对账只检查"是否调用了写工具"，但不验证
        //   声称创建的文件是否真的存在于磁盘上。
        //   实测 Task 1（声称创建 cli.py/__init__.py 等文件但实际不存在）
        //   和 Task 10（声称 shell 写入报告但文件不存在）都未被捕获。
        //   此步骤从回复中提取被声称创建/写入的文件路径，逐一验证磁盘存在性。
        // ★ 2026-11-08 回执对账（hermes WriteResult 同构）：工具回执
        //   （createdFiles，结构化落点）为第一事实源：
        //   - 声称 P 缺失但回执 L 存在（P≠L）→ 落点漂移 footer（v9 Task 6：
        //     文件实际落在别处，如实告知真实落点而非误报"任务未完成"）；
        //   - 声称缺失且无对应回执 / 回执缺失 → 仍报"任务未完成"（旧语义）。
        try {
          const claimedPaths = extractClaimedFilePaths(finalReply, deps.workspacePath);
          // ★ 2026-11-23 v29b T3 实证（D3b）：回执与声称须归一到同一坐标系
          //   （resolveWsReceiptPath），否则真实落点对齐的交付物误报落点漂移。
          const receiptBase = deps.workspacePath || process.cwd();
          const receiptPaths = createdFiles
            .map((f) => f.path)
            .filter((p): p is string => typeof p === "string" && p.length > 0)
            .map((p) => resolveWsReceiptPath(receiptBase, p));
          const { landingMismatch: landingMismatches, trulyMissing } =
            reconcileClaimedAgainstReceipts(
              claimedPaths,
              receiptPaths,
              (p) => { try { return fs.existsSync(p); } catch { return false; } },
            );
          if (trulyMissing.length > 0) {
            const correction =
              "\n\n---\n\n**⚠️ 任务未完成**：回复中声称已创建/写入的文件在磁盘上不存在：\n" +
              trulyMissing.map((p) => `- \`${p}\``).join("\n") +
              "\n\n请以实际执行结果为准，以上文件可能未被成功写入。";
            finalReply += correction;
            process.stderr.write(
              `[AgentModelExecutor] Disk verification found ${trulyMissing.length} missing claimed file(s) for session "${sessionId}"\n`
            );
            trace?.addSystem?.(
              `磁盘文件核验：${trulyMissing.length} 个声称文件不存在`,
              trulyMissing.join("\n")
            );
          }
          if (landingMismatches.length > 0) {
            const footer =
              "\n\n---\n\n**⚠️ 落点更正**：以下文件实际落点与回复中声称的路径不一致（以工具回执记录的实际落点为准）：\n" +
              landingMismatches.map((m) => `- 声称 \`${m.claimed}\` → 实际 \`${m.actual}\``).join("\n") +
              "\n\n以上为文件实际写入位置，请以实际路径为准。";
            finalReply += footer;
            process.stderr.write(
              `[AgentModelExecutor] Disk verification found ${landingMismatches.length} landing mismatch(es) for session "${sessionId}": ${landingMismatches.map((m) => `${m.claimed}→${m.actual}`).join(", ")}\n`
            );
            trace?.addSystem?.(
              `落点核验：${landingMismatches.length} 个声称文件落点不一致`,
              landingMismatches.map((m) => `${m.claimed} → ${m.actual}`).join("\n")
            );
          }
          // ★ 2026-11-09 方案 B：交付物语法校验 footer（与循环内探针同源）。
          // 收尾时若脚本类产物（js/mjs/cjs/sh/bash）语法不通，如实告知——
          // 续跑指令已给过修复机会，末轮仍坏则不再回灌，只记事实（hermes 同构：
          // 验证证据进 footer，正文不撒谎）。
          const syntaxProbeTargets = [...new Set([
            ...receiptPaths.filter((p) => needsSyntaxProbe(p)),
            ...claimedPaths.filter((p) => needsSyntaxProbe(p)),
          ])];
          const syntaxProbe = probeDeliverableSyntax(
            syntaxProbeTargets,
            (p) => { try { return fs.existsSync(p); } catch { return false; } },
            (p) => { try { return runScriptSyntaxProbe(p); } catch { return null; } },
          );
          if (syntaxProbe.broken.length > 0) {
            const footer =
              "\n\n---\n\n**⚠️ 交付物语法校验失败**：以下脚本类产物当前无法运行（node --check / bash -n 未通过）：\n" +
              syntaxProbe.broken.map((b) => `- \`${b.path}\`：${b.error.slice(0, 160)}`).join("\n") +
              "\n\n以上文件存在语法错误，请先修复后再运行。";
            finalReply += footer;
            process.stderr.write(
              `[AgentModelExecutor] Syntax probe found ${syntaxProbe.broken.length} broken deliverable(s) for session "${sessionId}": ${syntaxProbe.broken.map((b) => b.path).join(", ")}\n`
            );
            trace?.addSystem?.(
              `交付物语法核验：${syntaxProbe.broken.length} 个脚本产物语法校验失败`,
              syntaxProbe.broken.map((b) => `${b.path}（${b.error.slice(0, 160)}）`).join("\n")
            );
          }
        } catch (diskErr) {
          process.stderr.write(
            `[AgentModelExecutor] Disk verification skipped: ${diskErr instanceof Error ? diskErr.message : String(diskErr)}\n`
          );
        }

        // ── 交付物验收 footer（★ 2026-11-23，v23-v28 系统性缺陷）──────────
        // 循环内的续跑门给了修复机会；末轮仍未达标时不再回灌，但必须在
        // 最终回复里**如实列出**未满足项——否则用户看到的是「全部完成」，
        // 而任务写明的「README ≥300 字节」「至少 8 个断言」「禁止修改夹具」
        // 逐条都没过（hermes 语义：验证证据进 footer，正文不撒谎）。
        try {
          const acceptanceIssues = evaluateDeliverables(deliverableContract, {
            readFile: readFileForContract,
          });
          const frozenAtEnd = findFrozenMutations(frozenSnapshots, readFileForContract);
          const footer = buildAcceptanceFooter(summarizeAcceptance(acceptanceIssues, frozenAtEnd));
          if (footer) {
            finalReply += footer;
            process.stderr.write(
              `[AgentModelExecutor] Acceptance footer appended for session "${sessionId}"\n`,
            );
            trace?.addSystem?.(
              `交付物验收：任务硬指标未全部满足`,
              acceptanceIssues.map((i) => `${i.kind}:${i.path}`).join("\n"),
            );
          }
        } catch (acceptErr) {
          process.stderr.write(
            `[AgentModelExecutor] Acceptance footer skipped: ${acceptErr instanceof Error ? acceptErr.message : String(acceptErr)}\n`,
          );
        }

        // ── Guardrails: output validation ──
        if (deps.checkOutputGuardrail && finalReply) {
          const outputCheck = deps.checkOutputGuardrail(finalReply);
          if (!outputCheck.passed && outputCheck.severity === "high") {
            finalReply = `[输出安全过滤] ${outputCheck.reason}`;
          } else if (outputCheck.sanitizedOutput) {
            finalReply = outputCheck.sanitizedOutput;
          }
        }

        // ── R2-2: 输出安全过滤（借鉴 hermes-agent redact.py + ansi_strip.py） ──
        // 1. redactSensitiveText：剥离可能泄漏到响应的 API key / Bearer token / 密码
        // 2. stripAnsi：剥离 shell 工具结果中的 ANSI 颜色码（防止污染响应）
        if (finalReply) {
          try {
            const { redactSensitiveText, stripAnsi } = await import("@evoclaw/security");
            finalReply = redactSensitiveText(finalReply).redacted;
            finalReply = stripAnsi(finalReply);
          } catch (importErr) {
            // 安全包不可用时不阻断主流程
            process.stderr.write(`[AgentModelExecutor] Output security filter skipped: ${importErr instanceof Error ? importErr.message : String(importErr)}\n`);
          }
        }

        // ── Turn-end activity stamp（对标 Hermes TurnLivenessWatchdog.stop）──
        // turn 结束时调用 touch 保持活跃，防止后续 watchdog 误判为卡死。
        try {
          getTurnLivenessWatchdog().touch(sessionId);
        } catch { /* best-effort */ }

        // ── 占位符兜底（2026-11-16 事故）─────────────────────────────
        // 模型偶发只返回「[工具结果]」这类 5-token 空壳，工具一次都没调。
        // 自动续跑用尽后仍可能停留在占位符上；绝不能把占位符当最终回复交付。
        if (finalReply && isPlaceholderOnlyReply(finalReply)) {
          process.stderr.write(
            `[AgentModelExecutor] Placeholder-only final reply detected (${JSON.stringify(finalReply)}); replacing with honest fallback\n`,
          );
          finalReply =
            "⚠️ 本次处理没有产出可用的结果：模型只返回了占位符，没有实际执行任务。\n\n" +
            "请重新发送一次任务描述，我会重新执行；如果问题持续出现，请检查当前模型服务是否正常（可能需要切换模型）。";
        }

        // ── 验证红灯 footer（v28 Task 5 实证）─────────────────────────
        // 循环内的测试红门只在「还有轮次可续跑」时生效；轮次/预算耗尽后
        // 模型仍可能以「✅ 已完成」收尾，而账本里留着最后一次可归因验证
        // 失败（exit≠0）。这里做确定性兜底：宣称完成 + 本 turn 最后一次
        // 可归因验证失败 → 追加失败命令与退出码，模型自述不能覆盖工具事实。
        try {
          const lastFailed = evidenceStore.getLastFailedAttributable(turnStartedAt);
          const verifyFooter = buildVerificationFailureFooter(finalReply, lastFailed);
          if (verifyFooter) {
            finalReply += verifyFooter;
            asyncLog(
              `[AgentModelExecutor] Verification-failure footer appended (exit=${lastFailed!.exitCode}) for session "${sessionId}"\n`,
            );
            trace?.addSystem?.(
              `验证红灯 footer：最后一次可归因验证失败（exit=${lastFailed!.exitCode}）`,
              (lastFailed!.command || "").slice(0, 200),
            );
          }
        } catch (verifyFooterErr) {
          process.stderr.write(
            `[AgentModelExecutor] Verification-failure footer skipped: ${verifyFooterErr instanceof Error ? verifyFooterErr.message : String(verifyFooterErr)}\n`,
          );
        }

        // ── Turn Finalizer：终末安全网（对标 hermes-agent turn_finalizer.py）──
        // 在回复组装完毕后、持久化前运行。五个结构机制：
        //   1. 静默停止检测：turn 以工具结果结尾、无后续 assistant 文本时，合成状态摘要
        //   2. 碎片终止守卫：turn 做了工具工作后以碎片结束时，追加状态块
        //   3. 完成状态强制：回复不含完成状态标记时，追加结构状态块
        //   4. 文件变更 Footer：写文件失败时追加验证者 footer（对标 Hermes _append_file_mutation_footer）
        //   5. 异常退出说明：异常退出时追加原因解释（对标 Hermes _explain_abnormal_exit）
        // 这是确定性后处理（不调 LLM），不是提示词 nudge——模型无法忽略。
        // 对标 sess_mw23sp1y_e557da27 场景：模型做完只读调查后戛然而止，无完成状态汇报。
        try {
          // 从工具执行记录构建统计
          // 构建 failedFileMutations：从 failedTools 中筛选写文件类工具，提取路径
          const FILE_MUTATING_TOOLS = new Set(["file_write", "file_delete"]);
          const failedFileMutations: Array<{ path: string; error: string }> = [];
          for (const ft of failedTools) {
            if (!FILE_MUTATING_TOOLS.has(ft.name)) continue;
            // 从 executedToolCalls 中查找对应的 args 以提取路径
            const entry = executedToolCalls.find((c) => c.name === ft.name);
            let path = "";
            if (entry) {
              const args = entry.arguments as Record<string, unknown>;
              path = String(args?.path ?? args?.filePath ?? args?.file_path ?? "");
            }
            if (path) {
              failedFileMutations.push({ path, error: ft.error });
            }
          }
          const toolStats: ToolExecutionStats = {
            successful: successfulToolCalls,
            failed: failedTools.length,
            materialFailed: failedTools.filter((f) => isMaterialToolFailure(f.name, f.error, f.command)).length,
            createdFiles: createdFiles.map((f) => f.path),
            modifiedFiles: writeOps()
              .filter((w) => w.name !== "shell_exec")
              .map((w) => {
                // 从 write op 的 args 中提取路径
                try {
                  const args = JSON.parse(w.args) as Record<string, unknown>;
                  return String(args.path ?? args.filePath ?? args.file_path ?? "");
                } catch {
                  return "";
                }
              })
              .filter((p) => p.length > 0),
            executedCommands: extractExecutedShellCommands(executedToolCalls),
            failedFileMutations: failedFileMutations.length > 0 ? failedFileMutations : undefined,
            // shell 写入命令数：createdFiles 只跟踪 file_write，用 shell 建文件的
            // 任务需要这个计数才能被判定为复杂任务（2026-11-26）
            shellWriteOpCount: writeOps().filter((w) => w.name === "shell_exec").length,
          };
          const liteMessages: Array<ConversationMessageLite> = conversationMessages.map((m) => ({
            role: m.role,
            content: m.content as string | null | undefined,
            tool_calls: m.tool_calls as unknown,
            tool_call_id: m.tool_call_id,
            name: m.name,
          }));
          const finalizerResult = runTurnFinalizer(finalReply, liteMessages, toolStats, 0, turnExitReason);
          if (finalizerResult.silentStopSynthesized) {
            asyncLog(
              `[AgentModelExecutor] Turn finalizer: silent stop synthesized status summary for session "${sessionId}"\n`,
            );
          }
          if (finalizerResult.completionStatusAppended) {
            asyncLog(
              `[AgentModelExecutor] Turn finalizer: completion status block appended for session "${sessionId}"\n`,
            );
          }
          if (finalizerResult.fileMutationFooterAppended) {
            asyncLog(
              `[AgentModelExecutor] Turn finalizer: file mutation footer appended (${toolStats.failedFileMutations?.length ?? 0} failed mutations) for session "${sessionId}"\n`,
            );
          }
          if (finalizerResult.abnormalExitExplained) {
            asyncLog(
              `[AgentModelExecutor] Turn finalizer: abnormal exit explanation appended (reason=${turnExitReason}) for session "${sessionId}"\n`,
            );
          }
          if (finalizerResult.degenerateFinalDetected) {
            // 碎片终止：在回复末尾追加结构状态块（one-shot，不续跑）
            // 对标 Hermes degenerate-final guard 的简化版——
            // 在 turn 末尾无法续跑，故追加状态块而非注入 nudge
            finalReply = finalizerResult.finalReply;
            asyncLog(
              `[AgentModelExecutor] Turn finalizer: degenerate final detected — appended status block for session "${sessionId}"\n`,
            );
          } else {
            finalReply = finalizerResult.finalReply;
          }
        } catch (finalizerErr) {
          // 终末安全网失败不得阻断主流程
          process.stderr.write(
            `[AgentModelExecutor] Turn finalizer skipped: ${finalizerErr instanceof Error ? finalizerErr.message : String(finalizerErr)}\n`,
          );
        }

        if (deps.sessionManager) {
          try {
            // R23K：按会话真实 agentId 归属（此前硬编码 "default"——ACP/路由 agent
            // 的终轮 assistant 持久化写进 default 树，重启后按真实 agentId 读不到）
            const persistAgentId = deps.agentIdForSession?.(sessionId) ?? "default";
            deps.sessionManager.getOrCreateSession(persistAgentId, sessionId);
            asyncLog(`[AgentModelExecutor] Persisting thinking trace: ${trace.size} step(s), round=${trace.round}, provider=${provider.name}, replyChars=${finalReply.length}\n`);
            deps.sessionManager.appendTurn(persistAgentId, sessionId, {
              turnIndex: 0, role: "assistant", content: finalReply, timestamp: new Date().toISOString(),
              // 持久化真实工具调用（历史实现是 llm_tools 占位符，导致会话恢复后
              // 模型看不到上一轮做过什么）。参数与结果均经脱敏。
              toolCalls: executedToolCalls.length > 0
                ? executedToolCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments }))
                : undefined,
              // ★ 思考轨迹一并落盘。用户诉求：任务完成后思考过程要完整保留、
              //   可折叠展开 —— 不落盘就等于没有（历史根因：transcript 只有
              //   role/content/toolCalls，没有任何思考字段）。
              thinkingTrace: trace.toJSON(),
              thinkingSummary: trace.summary(30),
            });
          } catch (err) {
            process.stderr.write(`[AgentModelExecutor] SessionManager persist failed: ${err}\n`);
          }
        }
        // ── 收尾清理（hermes turn_finalizer「回复优先 guarded cleanup」）──
        // 清理步骤一律独立 try/catch：**回复已组装完毕**，任何一步清理失败
        // 都不得丢掉已算好的 finalReply。错误只记日志，不抛给调用方。
        try {
          persistSessionTurnFn(getSessionPersistenceDeps(deps), sessionId, "assistant", finalReply, { tokensUsed: totalTokensUsed });
        } catch (persistErr) {
          process.stderr.write(`[AgentModelExecutor] Session persistence failed: ${persistErr instanceof Error ? persistErr.message : String(persistErr)}\n`);
        }

        // ★ P0-9 缓存稳定化：history 存**原始**用户消息，而非增强消息。
        // 旧实现存 `message`（= finalEnhancedMessage，含搜索/新闻注入的 URL 优先级
        // 提示等）→ 内存 history 与 transcript（存原始消息，agent-model-executor.ts:2021）
        // 字节不一致 → 下轮从 transcript 重建后，同位置字节不同 → 请求前缀不连续 →
        // 用户消息边界处缓存断裂。存原始消息后，内存与 transcript 逐字节一致，
        // 前缀跨轮连续。
        const cleanHistory: SessionHistoryEntry[] = [
          { role: "user", content: rawUserMessage ?? message },
          { role: "assistant", content: finalReply },
        ];
        // ★ P0-5：末尾必须重新读取 conversationHistory。本轮剪枝写回（见上方
        // pruning write-back）已把 Map 替换为剪枝后的数组；若沿用 provider 循环
        // 开头捕获的局部 history，这里的新数组会把它覆盖回去，剪枝永不生效，
        // history 前缀逐轮漂移 → 缓存命中率修复形同虚设。
        const latestHistory = deps.conversationHistory.get(sessionId) || history;
        const newHistory = [...latestHistory, ...cleanHistory];
        // ★ P0-1（2026-10-16 缓存命中改造）：此 splice 是最后的前缀保护性截断。
        // 历史教训：每轮按 maxHistoryLength(20) 静默删最老消息 → 整个 LLM 请求
        // 前缀原点逐轮漂移，多轮会话永久失去 prompt-cache 命中。现上限已提高
        // （见 AgentModelExecutor.maxHistoryLength），CompactionManager（100k
        // tokens 阈值）在实践中先触发，正常轮次不再发生结构性改写。
        if (newHistory.length > deps.maxHistoryLength) {
          newHistory.splice(0, newHistory.length - deps.maxHistoryLength);
        }
        deps.conversationHistory.set(sessionId, newHistory);

        // ── R11 GAP-2：预压缩回合末钩子（对标 hermes maybe_prepare）──
        // 上下文进入压缩触发频带（阈值的 88%~100%）→ 后台启动一次摘要 pass，
        // 下一次阈值触发压缩直接取用完成的摘要（窗口一致时），首 token 不再被
        // 同步摘要调用阻塞。失配/失败照旧内联（fail-closed）。从不抛错。
        // 本回合已触发过压缩 → 频带必不满足（压缩后远低于下限），无需显式跳过。
        try {
          const preparedDeps = getSessionPersistenceDeps(deps);
          const probe = needsCompactionProbe(preparedDeps, sessionId, stableSystemPrompt + dynamicSystemTail);
          maybePrepareCompaction(preparedDeps, sessionId, probe);
        } catch (prepErr) {
          process.stderr.write(`[AgentModelExecutor] Prepared compaction hook skipped: ${prepErr instanceof Error ? prepErr.message : String(prepErr)}\n`);
        }

        const ledgerEnd = deps.getEventLedger();
        if (ledgerEnd) {
          ledgerEnd.append("session_end", { toolsExecuted: anyToolExecuted, totalTokens: totalTokensUsed, durationMs: Date.now() - startTime }, { agentId: deps.agentIdForSession?.(sessionId) ?? "default", sessionId });
        }

        // ── Execution checkpoint: mark completed ──
        // 清理步骤：失败不得丢掉已组装好的 finalReply（hermes 回复优先语义）
        if (checkpointStore) {
          try {
            checkpointStore.completeExecution(sessionId, finalReply);
          } catch (cpErr) {
            process.stderr.write(`[AgentModelExecutor] Checkpoint complete failed: ${cpErr instanceof Error ? cpErr.message : String(cpErr)}\n`);
          }
        }

        // ── 上下文占用（分子）──
        // 优先用最后一次 LLM 调用真实上报的 prompt_tokens（最精确）。
        // 旧实现在 lastPromptTokens 为 0 时回退到 totalTokensUsed，但那是
        // **本轮所有调用的 token 总和**（含每次请求重复携带的 system prompt），
        // 会把上下文占用严重高估——这正是用户感觉"精度不高"的原因。
        // 现在改为：真实上报优先；否则对最终消息数组做本地估算，并显式
        // 标记 contextTokensEstimated，让前端能如实标注"估算"。
        let contextTokens = lastPromptTokens;
        let contextTokensEstimated = false;
        if (!(contextTokens > 0)) {
          try {
            // ★ A2（2026-12-21 审计）：估算对象必须是 conversationMessages 而非
            // messages——后者是工具循环**前**的请求快照（组装阶段赋值），工具轮
            // 新增的消息只进 conversationMessages，用旧快照会让含大体积工具
            // 结果的会话上下文分子系统性偏低。
            contextTokens = estimateMessagesTokensCached(
              conversationMessages.map((m) => ({ role: String(m.role), content: m.content == null ? null : String(m.content) }))
            );
            contextTokensEstimated = contextTokens > 0;
          } catch { /* 估算不可用时保持 0 */ }
        }

        // ── 上下文窗口（分母）──
        // 由 model-context-window 统一解析：用户设置 > provider 报告 >
        // 内置模型库 > provider 兜底。绝不再硬编码 128k。
        const contextWindow = resolveContextWindow({
          model: provider.model,
          provider: provider.provider || provider.name,
        });

        return {
          reply: finalReply,
          tokensUsed: totalTokensUsed,
          contextTokens,
          contextTokensEstimated,
          contextLimit: contextWindow.limit,
          contextLimitSource: contextWindow.source,
          duration: Date.now() - startTime,
          permissionRequests: pendingPermissions.length > 0 ? pendingPermissions : [],
          toolsExecuted: anyToolExecuted,
          files: createdFiles,
          // ★ 最终轨迹（此处取值，含完成声明对账等在流式 done 之后写入的条目）
          thinkingTrace: trace.isEmpty ? undefined : trace.toJSON(),
          // R20B：hermes export 语义——仅当有工具调用时附加台账。
          // 此处成功返回在本 provider 循环体内（跨 provider 累计尚未执行到），
          // 因此 = 此前 provider 的累计 + 本 provider 的台账。
          ...(totalToolCallsAttempted + toolCallsAttempted > 0
            ? {
                toolCallsAttempted: totalToolCallsAttempted + toolCallsAttempted,
                toolCallsRefused: totalToolCallsRefused + toolCallsRefused,
                toolCallsRefusedNames: [
                  ...totalToolCallsRefusedNames,
                  ...toolCallsRefusedNames.filter(
                    (n) => !totalToolCallsRefusedNames.includes(n)
                  ),
                ].slice(0, 5),
              }
            : {}),
        };
      }

      // ── 本 provider 没产出正文：**轨迹仍要交付**（2026-10-11）──
      // 用户诉求是"任务完成后能看到完整思考过程"，失败/空回复同样是"完成"。
      // 原实现直接 continue 到下一个 provider，若随后全部失败，用户既收不到
      // done、也看不到任何轨迹（thinkingTrace 只在最终的 `if (finalReply)` 里落盘）。
      // 这里先把已采集的轨迹存下来，兜底返回时一并交给前端。
      if (!trace.isEmpty) {
        lastTraceSnapshot = trace.toJSON();
        onProgress?.({ type: "done", phase: "done", detail: `本轮未产出回复（${successfulToolCalls} 次工具调用）`, progress: 100, thinkingSteps: traceSnapshot(trace, { force: true }) });
      }
      process.stderr.write(`[AgentModelExecutor] LLM provider "${provider.name}" returned empty response (model: ${provider.model})\n`);
    } catch (err: unknown) {
      // ── Execution checkpoint: mark failed ──
      if (checkpointStore) {
        checkpointStore.failExecution(sessionId, err instanceof Error ? err.message : String(err));
      }
      if (err instanceof DOMException && err.name === "AbortError") {
        process.stderr.write(`[AgentModelExecutor] LLM provider "${provider.name}" (model: ${provider.model}) timed out after ${provider.timeout || DEFAULT_LLM_REQUEST_TIMEOUT_MS}ms\n`);
      } else if (err instanceof Error) {
        process.stderr.write(`[AgentModelExecutor] LLM provider "${provider.name}" (model: ${provider.model}) error: ${err.message}\n`);
        process.stderr.write(`[AgentModelExecutor] Error stack: ${err.stack?.slice(0, 500)}\n`);
      } else {
        process.stderr.write(`[AgentModelExecutor] LLM provider "${provider.name}" (model: ${provider.model}) unknown error: ${String(err)}\n`);
      }
      // v34 T4：provider 中途抛异常（网络断开/超时/流式中断）同样是「换人继续」，
      // 不是整回合结束——已完成的工具进展必须带到下一个 provider。
      if (hasNextProvider && liveMessages && liveMessages.length > carryBaseIdx) {
        const carried = pruneUnpairedToolMessages(liveMessages.slice(carryBaseIdx));
        failoverCarry.push(...carried);
        process.stderr.write(
          `[AgentModelExecutor] Handing off provider "${provider.name}" after error — carrying ${carried.length} message(s) to the next provider\n`,
        );
      }
    }
    // ── 跨 provider 累计：本轮执行了多少工具、失败了哪些 ──
    // 放在 try/catch **之外**：无论 provider 循环正常结束还是抛异常，
    // 都要把本轮的工具统计累加到外层，供兜底回复如实说明。
    totalSuccessfulToolCalls += successfulToolCalls;
    totalFailedTools.push(...failedTools);
    // R20B：跨 provider 累计工具拒绝台账（hermes turn_tool_tally export 语义）
    totalToolCallsAttempted += toolCallsAttempted;
    totalToolCallsRefused += toolCallsRefused;
    for (const n of toolCallsRefusedNames) {
      if (!totalToolCallsRefusedNames.includes(n) && totalToolCallsRefusedNames.length < 5) {
        totalToolCallsRefusedNames.push(n);
      }
    }

    // 预算耗尽：后续 provider 必然在同一检查点再次超标，直接结束 failover。
    if (sessionBudgetExhausted) {
      asyncLog(`[LLMCaller] Token budget exhausted — skipping remaining provider failover attempts\n`);
      break;
    }
  }

  // ── 兜底回复：终态失败盖码 + 人话文案（hermes turn_failure_copy 语义）──
  // 边界二分（hermes failed_turn_notice 不变式）：
  //   - 跑过工具 → PARTIAL_FAILED_TURN_NOTICE（可能有副作用已生效，重发前先验证）
  //   - 什么都没跑 → FAILED_TURN_NOTICE（未处理，重发即可）
  // 主体：有具体错误证据时按 reason 给 cause + 下一步指引（替代通用三条）；
  //      没有证据（provider 静默跳过等）才退回通用文案。
  const fallbackCopy = terminalFailureCopy(
    lastFailureEvidence ?? {
      reason: null,
      label: expandedProviders[0] ? expandedProviders[0].name : "模型服务",
      attempts: expandedProviders.length,
      retryable: true,
    },
    {
      partial: anyToolExecuted,
      toolStats: {
        executed: totalSuccessfulToolCalls,
        failed: totalFailedTools,
      },
    },
  );
  const fallbackResult: TryCallLLMResult = {
    reply: fallbackCopy,
    tokensUsed: 0,
    contextTokens: 0,
    duration: Date.now() - startTime,
    permissionRequests: pendingPermissions,
    toolsExecuted: anyToolExecuted,
    files: createdFiles,
    // 全部 provider 失败时，把最后一次尝试留下的轨迹交付前端 ——
    // 否则用户只看到"所有模型都未能响应"，看不到之前每个模型都做了什么。
    thinkingTrace: lastTraceSnapshot,
    // R20B：hermes export 语义——仅当有工具调用时附加台账（兜底路径覆盖全
    // provider 累计，跨 provider 拒绝同样可判全拒）
    ...(totalToolCallsAttempted > 0
      ? {
          toolCallsAttempted: totalToolCallsAttempted,
          toolCallsRefused: totalToolCallsRefused,
          toolCallsRefusedNames: totalToolCallsRefusedNames,
        }
      : {}),
  };
  // ★ 终态盖码不变式（hermes stamp_failure）：终态失败结果必带
  //   failure_reason + failure_retryable，否则下游只能显示 unknown。
  if (lastFailureEvidence?.reason) {
    stampFailure(fallbackResult, lastFailureEvidence.reason, lastFailureEvidence.retryable);
  } else {
    stampFailure(fallbackResult, "unclassified", true);
  }
  process.stderr.write(`[AgentModelExecutor] All ${expandedProviders.length} model entry(s) across ${providers.length} provider(s) failed for session "${sessionId}". Provider details: ${expandedProviders.map(p => `${p.name}(${p.provider}/${p.model}, baseURL=${p.baseURL?.slice(0, 50)}, timeout=${p.timeout}ms)`).join("; ")}. Returning fallback message.\n`);
  return fallbackResult;
  }; // end doTryCall

  // ── Turn 结束统一记录活动时间（空闲压缩的测量基准）──
  // 无论正常返回还是异常，都把「上一轮结束时间」写入追踪器；下一 turn 起点据此计算空闲。
  try {
    // ★ v35：会话作用域（ALS）。callLLMOnce 是共享收口点且拿不到 sessionId
    //   （deps 是缓存复用的，存 sessionId 会串味），失败请求转储的文件名需要
    //   它。作用域只覆盖本次 turn 的调用链，嵌套调用自动继承。
    const scoped = () => runWithLlmCallScope({ sessionId: options.sessionId }, () => doTryCall());
    if (tracing?.isEnabled()) {
      return await tracing.withSpan("llm.try_call", async (span: Span) => {
        span.setAttribute("session.id", options.sessionId);
        span.setAttribute("providers.count", options.providers.length);
        span.setAttribute("message.length", options.message.length);
        return await scoped();
      });
    } else {
      return await scoped();
    }
  } finally {
    deps.idleCompactionTracker?.touch(options.sessionId ?? "");
  }
}
