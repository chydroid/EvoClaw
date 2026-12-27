import { ServiceRegistry, EventBus, type DAGNode, type Skill, type PersonaConfig, resolveRegisteredToolName, applyImpliedToolAction } from "@evoclaw/core";
import type { ToolPolicyManager, AgentToolPolicy } from "@evoclaw/security";
import type { Span } from "@opentelemetry/api";
import { buildAgentSystemPrompt, buildCompactSkillsPrompt, type SystemPromptParams, type PromptMode } from "./system-prompt";
import { PromptRegistry } from "./prompt-registry";
import { classifyLLMError, LLMErrorType, type ClassifiedError } from "./error-classifier";
import type { LedgerEntry, LedgerEventType } from "./event-ledger";
import type { ChatContent } from "@evoclaw/plugin-sdk";
import { truncateCommandOutput, tryCallLLM as tryCallLLMFn, callLLMOnce as callLLMOnceFn, parseStreamingResponse as parseStreamingResponseFn, buildOpenAITools as buildOpenAIToolsFn, nativeFetch, type LLMCallerDeps, type LLMMessage, type NativeFetchResponse } from "./llm-caller";
import { callAuxLLM, type AuxChatFn, type AuxTask } from "./auxiliary-client";
import { runBackgroundReview, resolveReviewRuntime, type ReviewChatFn, type ReviewMessage, type ReviewAction } from "./background-review";
// P0-2：共享异步日志（替代热路径同步 process.stdout/stderr.write，16ms 批量刷新）
import { asyncLog, asyncErr } from "./async-log";
import { getTurnLivenessWatchdog } from "./turn-liveness";
import { toolQualityManager } from "./enhancement-runtime";
import { RecordingManager } from "./recording-manager";
import { getProcessTimeZone, getCachedLocaleDateString } from "./local-time";
import * as fs from "fs";
import * as path from "path";
import {
  handleSkillInstall as handleSkillInstallFn,
  extractSkillNames as extractSkillNamesFn,
  extractApiKey as extractApiKeyFn,
  configureSkillApiKey as configureSkillApiKeyFn,
  handleBatchSkillInstall as handleBatchSkillInstallFn,
  downloadAndExtractSkill as downloadAndExtractSkillFn,
  downloadFile as downloadFileFn,
  extractZip as extractZipFn,
  execCommand as execCommandFn,
  findSkillMd as findSkillMdFn,
  type SkillInstallerDeps,
} from "./skill-installer";
import { ModelConfig, ProviderConfig, AgentExecutionResult, ToolDefinition, DEFAULT_PERSONA, DEFAULT_MODEL_CONFIG, TaskStatus, AgentProgressEvent, AgentProgressCallback, AutoSplitConfig, type ToolSource } from "./types";
import { taskStatusTracker } from "./task-status-tracker";
import { TaskCheckpoint, taskCheckpointManager } from "./task-checkpoint-manager";
import { ExecutionCheckpointStore } from "./execution-checkpoint";
import { collapseNewlines as collapseNewlinesImpl, stripWebNoise as stripWebNoiseImpl, summarizeToolResult as summarizeToolResultFn, stripHtml, compactJson, compactJsonValue, smartTruncateString, filterPlainText, normalizeUrls, groupSimilarLines, extractCodeSignatures, deduplicateLines, smartTruncate } from "./text-processor";
import { tryQuickReply as tryQuickReplyFn, tryQuickReplyExtended as tryQuickReplyExtendedFn, tryUtilityReply as tryUtilityReplyFn, tryAstronomyReply as tryAstronomyReplyFn, generateChatResponse as generateChatResponseFn, hasActionIntent as hasActionIntentFn, type QuickReplyDeps, type SkillManagerLike } from "./quick-reply";
import { handleSlashCommand as handleSlashCommandFn, type SlashCommandDeps, type SlashCommandResult } from "./slash-commands";
import { HeartbeatManager, type HeartbeatHandlerDeps } from "./heartbeat";
import { sessionFilePath as sessionFilePathFn, persistSessionTurn as persistSessionTurnFn, persistEarlyReturn as persistEarlyReturnFn, loadSessionHistory as loadSessionHistoryFn, needsCompaction as needsCompactionFn, compactConversationHistory as compactConversationHistoryFn, clearSessionContext as clearSessionContextFn, getUsageAnchorRegistry as getUsageAnchorRegistryFn, type SessionPersistenceDeps } from "./session-persistence";
import { detectAndConfigureEmailAccount as detectAndConfigureEmailAccountFn, handleEmailOperation as handleEmailOperationFn, type EmailHandlerDeps } from "./email-handler";
import { onPermissionApproved as onPermissionApprovedFn, approveAndExecute as approveAndExecuteFn, rejectPermission as rejectPermissionFn, type PermissionHandlerDeps, type PendingOperation } from "./permission-handler";
import { handleSystemConfigQuery as handleSystemConfigQueryFn, type ConfigQueryDeps } from "./config-query";
import { analyzeUserIntent as analyzeUserIntentFn, decomposeTaskWithLLM as decomposeTaskWithLLMFn, parseMultipleTasks as parseMultipleTasksFn, handleMultipleTasks as handleMultipleTasksFn, decomposeTaskForAutoSplit as decomposeTaskForAutoSplitFn, executeSubtasksFromCheckpoint as executeSubtasksFromCheckpointFn, computeDynamicToolLimit as computeDynamicToolLimitFn, type TaskAnalyzerDeps } from "./task-analyzer";
import { preprocessSearch as preprocessSearchFn, buildEnhancedMessage as buildEnhancedMessageFn, type SearchPreprocessorDeps } from "./search-preprocessor";
import { generateBriefUnderstanding as generateBriefUnderstandingFn, type BriefUnderstandingDeps } from "./brief-understanding";
import { registerSequentialThinkingTool as registerSequentialThinkingToolFn, type ThinkingHistoryMap } from "./sequential-thinking-tool";
import { execute as dagExecute, executeSkillDirectly as dagExecuteSkillDirectly, generateReasoning as dagGenerateReasoning, extractToolParams as dagExtractToolParams, generateDefaultOutput as dagGenerateDefaultOutput, extractKeywords as dagExtractKeywords, type DAGExecutionDeps } from "./dag-execution";
import { HumanApprovalManager, type PendingApproval, type ApprovalConfig, type TrustRule, type RiskLevel } from "./human-approval";
import { ApprovalDenialBreaker, resolveDenialBreakerConfig, type DenialBreakerState } from "./approval-denial-breaker";
import { IdleCompactionTracker } from "./idle-compaction";
import { SemanticQuickReply } from "./semantic-quick-reply";
import { CopilotRouter, type CopilotRouterConfig, type RoutingDecision } from "./copilot-router";
import { IterationBudget, DEFAULT_CHILD_BUDGET, type IterationBudgetConfig, type IterationBudgetStatus } from "./iteration-budget";
import { classifySkillError, isEmptySkillOutput, formatSkillReply, sanitizeSkillOutput } from "./skill-dispatch-error-handler";
import { ToolResultCache, type CacheStats } from "./tool-result-cache";
import { TokenBudgetOptimizer, type BudgetReport } from "./token-budget";
import * as crypto from "crypto";
import { DurableTaskRunner, getDurableTaskRunner, type DurableTask, hasUnfinishedOutcome } from "./durable-task-runner";
import { SessionArchiveStore, computeKeepFromIndex, DEFAULT_WINDOW_ROUNDS } from "./session-archive";
import { ReadTracker } from "./read-tracker";
import { resolveContextWindow } from "./model-context-window";
import { normalizeToolActionArg } from "./tool-arg-normalization";

// Re-export types and singletons from extracted modules for backward compatibility
export type { ModelConfig, ProviderConfig, AgentExecutionResult, ToolDefinition, TaskStatus, AgentProgressEvent, AgentProgressCallback, AutoSplitConfig, ToolSource } from "./types";
export { DEFAULT_PERSONA, DEFAULT_MODEL_CONFIG } from "./types";
export { taskStatusTracker } from "./task-status-tracker";
export type { TaskCheckpoint } from "./task-checkpoint-manager";
export { taskCheckpointManager } from "./task-checkpoint-manager";
export type { LLMCallerDeps, TryCallLLMOptions, TryCallLLMResult, CallLLMOnceResult, ParseStreamingResponseResult, OpenAIToolEntry, ConversationMessage, ToolCallEntry, LLMMessage } from "./llm-caller";
export { tryCallLLM, callLLMOnce, parseStreamingResponse, buildOpenAITools } from "./llm-caller";
export { HumanApprovalManager } from "./human-approval";
export type { PendingApproval, ApprovalConfig, TrustRule, RiskLevel } from "./human-approval";

/**
 * 判断消息是否为「技能安装请求」。
 *   any: 是否触发安装快速路径；compound: 是否含多步指示词（应交给 LLM 完整流程）。
 *
 * installKeywords: "安装技能"、"下载技能"、"安装 weather 技能"。
 * installRequest: "帮我安装一个翻译技能"。
 * installSpecificSkill: "安装 weather"（弱信号，仅凭动词 + 拉丁词）。
 * batchInstall: "批量安装"、"一键下载"。
 * findAndInstallSkill: "查找可以查股市行情的技能并安装"（查找 + 技能 + 安装）。
 *
 * ★ 2026-10-28 修复（v5 Task 7 事故）：installSpecificSkill 去掉「配置」——"logging 配置 max-size"
 *   这类名词性搭配会被误判为"安装 max-size"技能请求，整个 docker-compose 任务被技能安装助手
 *   劫持（0 token、0 工具调用，只返回技能列表）。"配置 weather 技能"仍由 installKeywords 兜住。
 * ★ 2026-11-16 修复（v14 Round5 Task18 事故）："不得添加 profile 未要求的不安全指令" 中的
 *   「添加 profile」被 installSpecificSkill 误判成「安装 profile 技能」，整个 CSP 响应头交付任务
 *   被劫持（0 token、0 LLM 调用，只返回「未找到技能 profile」）。installSpecificSkill 是弱信号，
 *   当消息本身是代码交付/技术任务（交付/实现/编写 + 脚本/文件/CLI，或 CommonJS/无第三方依赖/
 *   fixtures/代码块/命令行参数）时不得据此走快速路径。强信号（安装…技能、批量、查找并安装）不受影响。
 * ★ 2026-10-27 修复：复合多步任务不走快速路径——"用 skill_list 搜索…安装一个技能…然后用 skill_manage
 *   执行" 会命中 installKeywords，0-token 只返回技能列表而不安装/执行；含多步指示词时交给 LLM。
 */
export function classifySkillInstallIntent(message: string): { any: boolean; compound: boolean } {
  const installKeywords = /(?:安装|下载|添加|配置|装)\s*(?:一下|一个)?\s*(?:技能|skill|skills?)/i;
  const installRequest = /(?:给我|帮我|需要|想要|如果).*?(?:安装|下载|添加|配置|装)\s*(?:一下|一个)?\s*.*?(?:技能|skill|skills?)/i;
  const installSpecificSkill = /(?:安装|下载|添加|装)\s+([a-zA-Z][\w\-]{1,})/i;
  const batchInstall = /(?:全部|批量|一键|所有)\s*(?:安装|下载)/i;
  const findAndInstallSkill = /(?:查找?|找一下|搜索|查一下|看看|有没有).{0,30}?(?:技能|skill).{0,15}?(?:并\s*)?(?:安装|下载|添加|装(?:上|一下)?)/i;

  // 强信号：显式提到「技能 / skill」并有安装类动词（允许动词与技能之间有名词，
  // 如「安装 weather 技能」——installKeywords 因中间隔词匹配不到）。
  const explicitSkillWord = /(?:技能|skill|skills?)/i.test(message);
  const installVerb = /(?:安装|下载|添加|装)/i.test(message);
  const strongSignal = installKeywords.test(message) || installRequest.test(message)
    || batchInstall.test(message) || findAndInstallSkill.test(message)
    || (explicitSkillWord && installVerb);

  // 技术交付任务信号：出现即为代码交付，不得被「动词 + 拉丁词」弱信号劫持。
  const technicalDeliveryTask = /(?:交付|实现|编写|开发|创建|生成|重构|修复).{0,16}?(?:脚本|模块|文件|工具|函数|服务|CLI|程序|代码|库)|无第三方依赖|CommonJS|node\s+--test|fixtures[\/\\]|[A-Za-z0-9_-]+\.(?:js|ts|mjs|cjs|json|py|sh|go|sql|yaml|yml|md)\b|```|--(?:out|input|root|policy|profile)\b/i.test(message);

  // 弱信号仅在非技术交付任务时有效。
  const any = strongSignal || (installSpecificSkill.test(message) && !technicalDeliveryTask);
  const compoundIndicators = /(?:然后|接着|之后|其次|最后|首先|再|之后用|然后用|执行一次|执行一个)/;
  return { any, compound: any && compoundIndicators.test(message) };
}

/** 本轮实际注入 prompt 的技能（按需选择子集；供后置分析逐条判定）。 */
export interface InjectedSkillRef {
  skillId: string;
  name: string;
  description?: string;
}

/** 任务结束后的后置分析载荷（Recording 已落盘，LLM 已返回）。 */
export interface PostRunAnalysisInput {
  taskId: string;
  sessionId: string;
  message: string;
  reply: string;
  status: "completed" | "failed" | "cancelled";
  durationMs: number;
  selectedSkills?: InjectedSkillRef[];
  isSubagent?: boolean;
}

export type PostRunAnalysisHook = (
  input: PostRunAnalysisInput,
) => void | Promise<void>;

/** 质量提示提供者（由 evolution 侧注入；避免 agent → evolution 反向依赖）。 */
export interface SkillQualityHintProvider {
  isLowQuality(skillIdOrName: string): boolean;
}

export class AgentModelExecutor {
  private config: ModelConfig;
  private providers: ProviderConfig[] = [];
  private providerStats = new Map<string, {
    successCount: number;
    failureCount: number;
    lastError?: string;
    lastErrorType?: string;
  }>();
  private persona: PersonaConfig;
  private greeted = false;
  private registeredTools = new Map<string, {
    definition: ToolDefinition;
    handler: (params: Record<string, unknown>) => Promise<unknown>;
    checkFn?: () => boolean;
    dynamicSchemaOverrides?: () => Partial<ToolDefinition>;
    /** 注册来源（P2 插件准入护栏）：非 core 来源默认不得覆盖已封存的核心工具 */
    source: ToolSource;
  }>();
  /** 核心工具名快照；null = 尚未封存（内置注册阶段，扩展/插件撞名天然豁免） */
  private coreToolSnapshot: ReadonlySet<string> | null = null;
  /** 是否允许非核心来源覆盖核心工具（默认 false，env 可开） */
  private readonly allowCoreToolOverride: boolean;
  private conversationHistory = new Map<string, Array<{ role: string; content: string | null; tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>; tool_call_id?: string; name?: string }>>();
  // ★ 200（原 20）：缓存命中改造。旧值 20 使会话在第 11 轮起每轮 splice 最老
  // 消息、前缀原点漂移。200 条 user/assistant 对 ≈ 远超 100k tokens 压缩阈值，
  // CompactionManager 必先触发，正常轮次不再发生静默截断。
  private maxHistoryLength = 200;
  /** 当前会话 ID（由 dispatchCommand 维护，chat() 在 context.sessionId 缺失时回退使用） */
  public currentSessionId: string | undefined;
  private sessionDataDir: string;
  private sessionPersistenceEnabled = true;
  private compactionTokenThreshold: number;
  private thinkingLevel: "off" | "low" | "medium" | "high" = "medium";
  private sequentialThinkingHistory: ThinkingHistoryMap = new Map();
  private autoCompactionEnabled = true;
  /**
   * 空闲触发压缩阈值（秒）。0 = 关闭（默认，对齐 hermes
   * `compression.idle_compact_after_seconds` 默认 0 的 opt-in 语义）。
   * 开启后，会话从上一次活动到本次 turn 起点的墙钟间隔 ≥ 该值且 token 超过 floor 时，
   * 提前压缩历史（而非等到 token 触及 compactionTokenThreshold）。
   */
  private idleCompactAfterSeconds = 0;
  /** 空闲触发压缩的会话级活动/产出追踪器（借鉴 hermes `_last_activity_ts` + `last_compression_rough_tokens`）。 */
  private readonly idleCompactionTracker = new IdleCompactionTracker();
  /**
   * /learn 技能学习器注入（Hermes R38 对齐）：此前 SkillLearner 从未实例化，
   * slash-commands.ts 的 deps.skillLearner 永远为空 → /learn 恒返回"未注册"。
   * 服务器在技能目录就绪后调用本 setter 注入。
   */
  private skillLearner?: import("./slash-commands").SlashCommandDeps["skillLearner"];
  setSkillLearner(learner: NonNullable<import("./slash-commands").SlashCommandDeps["skillLearner"]>): void {
    this.skillLearner = learner;
  }

  private memoryHub: {
    getLongTerm(): {
      store(entry: import("@evoclaw/core").MemoryEntry): Promise<import("@evoclaw/core").MemoryEntry>;
      search(query: import("@evoclaw/core").MemorySearchQuery): Promise<import("@evoclaw/core").MemorySearchResult[]>;
    };
    remember?(entry: Omit<import("@evoclaw/core").MemoryEntry, "id" | "createdAt" | "accessedAt">): Promise<import("@evoclaw/core").MemoryEntry>;
    /** 分层记忆（L0→L1→L2→L3）。MemoryHub 暴露的可选接口。 */
    getLayeredMemory?(): {
      captureTurn(turn: {
        userText: string;
        assistantText: string;
        sessionKey: string;
        sessionId?: string;
        metadata?: Record<string, unknown>;
      }): Promise<unknown>;
      recall(query: string): {
        prependContext: string;
        appendSystemContext: string;
        l1Memories: unknown[];
        strategy: string;
      };
      getCanvas?(): unknown;
      startCanvas?(sessionKey: string, userRequest: string): unknown;
    } | null;
    captureTurnToLayeredMemory?(turn: {
      userText: string;
      assistantText: string;
      sessionKey: string;
      sessionId?: string;
      metadata?: Record<string, unknown>;
    }): Promise<{
      prependContext: string;
      appendSystemContext: string;
      l1Memories: unknown[];
      strategy: string;
    } | null>;
    recallFromLayeredMemory?(query: string): {
      prependContext: string;
      appendSystemContext: string;
      l1Memories: unknown[];
      strategy: string;
    } | null;
    /** 记录工具调用节点到符号画布（消除死代码，接入生产流程）。 */
    recordToolNodeToCanvas?(params: {
      toolName: string;
      params?: Record<string, unknown>;
      success: boolean;
      error?: string;
      resultPreview?: string;
      sessionId: string;
    }): { nodeId: string; mermaid: string } | null;
    getCanvasSnapshot?(): { nodes: unknown[]; edges: unknown[]; sessionKey: string; createdAt: number } | null;
    getCanvasMermaid?(): string;
    /** 第二轮借鉴（v0.68.0）—— 工程鲁棒性 + 召回质量 */
    /** 剥离消息历史中的召回标签（防止污染历史）。 */
    stripRecallTagsFromHistory?(messages: Array<{ role?: string; content?: string | unknown }>): void;
    /** 等待所有后台任务完成（进程关闭前调用）。 */
    drainLayeredMemory?(): Promise<{
      completed: number;
      timedOut: number;
      errors: Array<{ description: string; error: unknown }>;
    }>;
    /** 检查场景数量三级预警。 */
    checkSceneWarning?(): {
      level: "green" | "yellow" | "orange" | "red";
      currentCount: number;
      maxScenes: number;
      recommendation: string;
    } | null;
    /** 扫描场景中的 Persona Update Signal。 */
    collectPersonaUpdateSignals?(): string[];
    /** Honcho dialectic 用户建模（Hermes 对标 P2）：跨会话辩证画像注入文本。 */
    getDialecticContext?(): string;
  } | null = null;
  private bootstrapManager: import("./bootstrap-manager").BootstrapManager | null = null;
  private compactionManager: import("./compaction-manager").CompactionManager | null = null;
  private lifecycleManager: import("./agent-lifecycle").AgentLifecycleManager | null = null;
  private queueManager: import("./queue-manager").QueueManager | null = null;
  private sessionManager: import("./session-manager").SessionManager | null = null;
  /**
   * 会话窗口 + 归档存储。用于把超出活动窗口的历史轮次卸载到长期记忆，
   * 从而让长任务不受 LLM 最大上下文长度限制。
   */
  private sessionArchive: import("./session-archive").SessionArchiveStore | null = null;
  /** 活动窗口保留轮数；<=0 表示不限制（沿用全量历史） */
  private windowRounds: number = DEFAULT_WINDOW_ROUNDS;
  private contextEngine: import("./context-engine").ContextEngine | null = null;
  private copilotRouter: CopilotRouter | null = null;
  private iterationBudgets = new Map<string, IterationBudget>();
  /**
   * ★ P0-2（2026-10-16 缓存命中改造）：每会话已激活的工具组（单调并集）。
   * 旧行为：buildOpenAITools 按**当前消息**做关键词激活，话题一换 tools JSON
   * 逐轮漂移 → 请求体末尾的 tools 段（≈18K 字符 ≈5K token）每轮重算。
   * ★ 2026-10-27 更正：tools 在请求体**末尾**（key 插入序位于 messages 之后），
   * 因此旧行为丢掉的只是 tools 段自身的命中，**messages 前缀从未失配**。
   * 现行为：激活只增不减（会话级并集），同一会话稳态下 tools JSON 字节恒定，
   * 仅在首次有新组被激活时前移一次分叉点；clearChatHistory 时清空。
   */
  private sessionToolGroups = new Map<string, Set<string>>();
  // ★ P0-6 缓存稳定化（2026-10-28）：动态尾（记忆/画像检索结果）会话粘性缓存。
  // 旧行为每轮重新检索 → memoryContext/personaContext 随查询漂移 → 动态尾字节
  // 逐轮变化 → 网关前缀缓存在动态尾处断掉，history 段永远无法命中。
  // 现在：检索结果按会话缓存，每 refreshEvery 轮（EVOCLAW_TAIL_MEMORY_REFRESH_EVERY，
  // 默认 4）才刷新一次；1 = 旧行为（每轮刷新）。clearChatHistory 时清空。
  private _tailMemoryCache = new Map<string, { memory: string; persona: string; refreshEvery: number; turn: number }>();

  /**
   * 记忆写入后让所有会话的 tail 检索缓存失效（R39 对齐）。
   * 自进化（后台 review / curateFromTurn）刚写入的记忆必须在下一轮可被检索，
   * 而默认 4 轮粘性缓存会让新记忆最多滞后 4 轮。只在写入时失效，
   * 无写入时仍保持逐字节稳定，不破坏 prompt cache。
   */
  invalidateTailMemoryCache(): void {
    this._tailMemoryCache.clear();
  }
  private pluginManager: import("@evoclaw/core").PluginManager | null = null;
  // ChannelManager integration — avoids cross-package import using any
  private channelManager: { getDMPolicy?: (...args: unknown[]) => unknown; getAllStatuses?: () => Array<unknown> } | null = null;

  /** Execution checkpoint store for durable execution & crash recovery */
  private executionCheckpointStore: ExecutionCheckpointStore;

  /** Human-in-the-Loop approval manager for high-risk tool operations */
  private humanApprovalManager: HumanApprovalManager | null = null;

  /** 审批连续拒绝熔断器（P3）：会话级计数，批准清零，阈值默认 3 */
  private denialBreaker: ApprovalDenialBreaker = new ApprovalDenialBreaker(resolveDenialBreakerConfig());

  /** Semantic quick-reply classifier using local Transformers embedding */
  private semanticQuickReply = new SemanticQuickReply();

  /** Planning engine for explicit Plan→Verify→Execute */
  private planningEngine: import("./planning-engine").PlanningEngine | null = null;

  /** Reflection engine for Reflect→Replan mechanism */
  private reflectionEngine: import("./reflection-engine").ReflectionEngine | null = null;

  /** Active execution plans per session */
  private activePlans = new Map<string, import("./planning-engine").ExecutionPlan>();

  /** Tool execution traces per session for reflection */
  private executionTraces = new Map<string, import("./reflection-engine").ToolExecutionTrace[]>();

  /**
   * 反思历史（持久化，喂 LLM 上下文）— 借鉴 page-agent 的 history 流。
   * 每条记录包含 stepIndex / reflection / action / result，渲染为 <step_N> 格式
   * 注入到 LLM 上下文，让 LLM 看到自己之前每步的判定、记忆、目标。
   */
  private reflectionHistory = new Map<string, import("./reflection-contract").ReflectionHistoryEntry[]>();

  /**
   * 活动事件流（瞬态，仅 UI 反馈）— 借鉴 page-agent 的 activity 流。
   * 不进 LLM 上下文，避免瞬态错误污染推理。订阅者可用于实时 UI 更新。
   */
  private activityStreams = new Map<string, Array<(event: import("./reflection-contract").DualStreamEvent["activity"]) => void>>();

  /** Swarm orchestrator for multi-agent delegation */
  private swarmOrchestrator: import("./swarm-orchestrator").SwarmOrchestrator | null = null;

  /** ToolChain registry for predefined tool chain matching */
  private toolChainRegistry: import("./tool-chain-registry").ToolChainRegistry | null = null;

  /** Eval runner for agent behavior evaluation */
  private evalRunner: import("./evals").EvalRunner | null = null;

  private guardrailsManager: import("./guardrails").GuardrailsManager | null = null;
  private structuredOutputParser: import("./structured-output").StructuredOutputParser | null = null;
  private schemaRegistry: import("./structured-output").SchemaRegistry | null = null;
  private promptCache: import("./prompt-cache").PromptCache | null = null;
  /** ★ P0-4：运行时缓存稳定性分析器——每轮 API 调用前评估 request prefix
   *  稳定性，检测 anti-pattern（tools 抖动 / system 漂移 / message 顺序变更），
   *  输出命中/未命中原因日志。未接入 request path 前为死代码。 */
  private promptCacheStability: import("./prompt-cache-stability").PromptCacheStabilityManager | null = null;
  /** ★ P0-5：真实 cache 命中追踪器（provider usage cache_read_input_tokens 真值） */
  private cacheTracer: import("./cache-trace").CacheTracer | null = null;
  private acpHandler: import("./acp-delegation").ACPProtocolHandler | null = null;
  private observability: import("./agent-observability").AgentObservability | null = null;
  private computedStatusEngine: import("./computed-status").ComputedStatusEngine | null = null;
  private staleContextManager: import("./stale-context").StaleContextManager | null = null;
  private steerManager: import("./steer-command").SteerManager | null = null;
  private workboard: import("./workboard").Workboard | null = null;

  /** Per-session observability trace IDs (keyed by sessionId).
   *  此前为单一实例字段 _currentTraceId，并发 chat() 调用会互相覆盖，
   *  导致跨会话 trace ID 泄漏。改为 Map 后每个会话拥有独立的 trace ID。 */
  private _currentTraceIds = new Map<string, string | undefined>();

  /** P1-1 Bot Mode：agentId → allowedSkills 白名单（由 RoomManager/AgentRouter 在 chat 前注入）。
   *  未注册的 agentId 不受限（全量 skills 可见，向后兼容）。 */
  private _agentSkillFilters = new Map<string, string[]>();
  /** P1-1 Bot Mode：sessionId → 当前路由到的 agentId（chatInner 进入时设置，供 LLM deps 按 agent 过滤 skills） */
  private _currentAgentBySession = new Map<string, string>();

  /** Current ContextEngine result keyed by sessionId (set by chatInner).
   *  此前为单一实例字段，并发 chatInner 调用会互相覆盖，导致跨会话上下文泄漏。
   *  改为 Map 后每个会话拥有独立的上下文引擎结果。 */
  private _contextEngineResults = new Map<string, import("./context-engine").LayeredContextResult | null>();

  /** 工具结果缓存，避免相同工具+参数的重复 LLM 调用 */
  private toolResultCache = new Map<string, { result: string; timestamp: number }>();
  private static TOOL_CACHE_TTL = 5 * 60 * 1000; // 5 分钟
  private static TOOL_CACHE_MAX = 100;

  /**
   * 新版工具结果缓存（ToolResultCache 模块，LRU + TTL + 白/黑名单）。
   * 与上面简易 Map 缓存并存：简易缓存服务于 LLM 调用去重，此模块服务于
   * WebUI 统计与未来工具调用层接入。命名为 V2 以避免与现有字段冲突。
   * 懒初始化，首次访问时通过 ensureToolResultCacheV2() 创建。
   */
  private toolResultCacheV2: ToolResultCache | null = null;

  /**
   * Token Budget 优化器（TokenBudgetOptimizer 模块）。
   * 懒初始化；保留最近一次 BudgetReport 供 WebUI 展示。
   */
  private tokenBudgetOptimizer: TokenBudgetOptimizer | null = null;
  private lastBudgetReport: BudgetReport | null = null;

  /** 三触发器演化统计提供者（服务端注入；避免 agent → evolution 循环依赖）。 */
  private evolutionTriggerStatsProvider: (() => unknown) | null = null;

  /** P1-2：sessionId → 已执行的 LLM 调用次数（TokenBudget 报告降频计数器） */
  private _budgetReportCounters = new Map<string, number>();

  /**
   * P1-2：SkillDispatcher 并行预热——sessionId → 后台 dispatch promise。
   * LLM 主路径不 await（省 ~200ms 串行等待）；仅当 LLM 全 provider 熔断
   * 走 generateChatResponse 兜底分支时 await 它做技能/web_search 兜底。
   */
  private pendingSkillDispatch = new Map<string, Promise<unknown>>();

  /**
   * 可持久化、可恢复的超长任务引擎。
   * 超时不再是失败 —— 超时只意味着「存检查点 + 转入后台续跑」。
   * 状态落盘到 data/durable-tasks/，进程重启后可由 resumeAll() 继续。
   */
  private durableRunner: DurableTaskRunner = getDurableTaskRunner();

  /**
   * 每个会话的「软超时 / 中断」暂停请求标记。
   * 看门狗（或浏览器关闭）设置它，主循环在下一轮边界停下后，chat() 据此转入后台续跑，
   * 而不是以失败告终。
   */
  // 值记录「暂停意图归属的 turn 令牌」（每个 chat() 调用一个唯一 token）。
  // ★ 2026-12-24 压测实证（Stop 按钮/断连竞态）：原先只存 boolean，会话键位不带
  // turn 归属——旧 turn 未收尾时用户发了新消息，新 turn 会把旧 turn 的暂停标志
  // 误读为自己的，导致刚发的消息立刻「⏳ 转入后台续跑」而前台空转。
  private durablePauseRequested = new Map<string, object>();
  // 当前在飞 turn 的令牌 + 已被用户显式取消的 turn 令牌集合。
  private currentTurnToken = new Map<string, object>();
  private userCancelledTurns = new Set<object>();
  // 每会话「用户显式取消」单调计数：turn 开始时采样，turn 结束时若发生变化，
  // 说明本轮期间收到过显式取消——绝不能再把该轮转入 durable 后台续跑。
  private userCancelEpoch = new Map<string, number>();

  /**
   * 会话 → 当前在飞续跑任务 id 的映射。
   * 用于在「用户发来新消息打断后台任务」时把它 parked 为可恢复态，避免进度丢失。
   */
  private activeTaskBySession = new Map<string, string>();

  /**
   * Service-gated tools: check_fn TTL 缓存。
   * 灵感来自 hermes-agent registry._check_fn_cached（30s TTL，fail-safe）。
   * check_fn 探测外部状态（API key、服务在线等），在长生命周期进程内
   * 重复探测是浪费；缓存 30s 让环境变量变更在一个 turn 内自然传播。
   */
  private static CHECK_FN_TTL_MS = 30_000;
  private checkFnCache = new Map<() => boolean, { timestamp: number; result: boolean }>();

  /** P0-1a：上次 cleanToolCache 执行时间戳（清理降频，避免热路径每次全量遍历 Map） */
  private lastToolCacheCleanAt = 0;
  /** P0-1a：清理最小间隔（ms）——TTL 本身是 5 分钟惰性过期，30s 内的重复清理无收益 */
  private static TOOL_CACHE_CLEAN_INTERVAL_MS = 30_000;

  /** 清理过期和超量的工具缓存。P0-1a：缓存未超限且距上次清理 <30s 时直接短路
   *  （原先每次 getLLMCallerDeps 都全量遍历 + 可能 O(n log n) 排序重建）。 */
  private cleanToolCache(): void {
    const now = Date.now();
    if (this.toolResultCache.size <= AgentModelExecutor.TOOL_CACHE_MAX
      && now - this.lastToolCacheCleanAt < AgentModelExecutor.TOOL_CACHE_CLEAN_INTERVAL_MS) {
      return;
    }
    this.lastToolCacheCleanAt = now;
    for (const [key, entry] of this.toolResultCache) {
      if (now - entry.timestamp > AgentModelExecutor.TOOL_CACHE_TTL) {
        this.toolResultCache.delete(key);
      }
    }
    if (this.toolResultCache.size > AgentModelExecutor.TOOL_CACHE_MAX) {
      const entries = Array.from(this.toolResultCache.entries())
        .sort((a, b) => b[1].timestamp - a[1].timestamp);
      this.toolResultCache.clear();
      for (let i = 0; i < AgentModelExecutor.TOOL_CACHE_MAX && i < entries.length; i++) {
        this.toolResultCache.set(entries[i][0], entries[i][1]);
      }
    }
  }

  /** Set memory hub for session/memory integration */
  setMemoryHub(hub: {
    getLongTerm(): { store(entry: import("@evoclaw/core").MemoryEntry): Promise<import("@evoclaw/core").MemoryEntry>; search(query: import("@evoclaw/core").MemorySearchQuery): Promise<import("@evoclaw/core").MemorySearchResult[]> };
    remember?(entry: Omit<import("@evoclaw/core").MemoryEntry, "id" | "createdAt" | "accessedAt">): Promise<import("@evoclaw/core").MemoryEntry>;
    getEmbeddingProvider?(): { embed(text: string): Promise<number[]>; embedBatch?(texts: string[]): Promise<number[][]>; dimensions?: number } | null;
  }): void {
    this.memoryHub = hub;
    process.stdout.write(`[AgentModelExecutor] Memory hub integrated\n`);
    // Wire up the semantic quick-reply classifier with the embedding provider
    // so it can classify user intent locally without calling the LLM.
    try {
      const provider = hub.getEmbeddingProvider?.();
      if (provider && typeof provider.embed === "function") {
        // Bind the embed method to preserve the `this` context of the
        // original TransformersEmbeddingProvider instance. Without binding,
        // calling embed() loses the `this` pointer and getPipeline() fails.
        const boundEmbed = provider.embed.bind(provider);
        this.semanticQuickReply.setProvider({ embed: boundEmbed, dimensions: provider.dimensions });
        process.stdout.write(`[AgentModelExecutor] Semantic quick-reply enabled (embedding dims=${provider.dimensions ?? "?"})\n`);
      }
    } catch {
      // Non-fatal: semantic quick reply is best-effort
    }
  }

  /** Set bootstrap manager */
  setBootstrapManager(bm: import("./bootstrap-manager").BootstrapManager): void {
    this.bootstrapManager = bm;
    process.stdout.write(`[AgentModelExecutor] Bootstrap manager integrated\n`);
  }

  /** Get bootstrap manager for tool registration */
  getBootstrapManager(): import("./bootstrap-manager").BootstrapManager | null {
    return this.bootstrapManager;
  }

  /** Set compaction manager */
  setCompactionManager(cm: import("./compaction-manager").CompactionManager): void {
    this.compactionManager = cm;
    process.stdout.write(`[AgentModelExecutor] Compaction manager integrated\n`);
  }

  /** Set lifecycle manager */
  setLifecycleManager(lm: import("./agent-lifecycle").AgentLifecycleManager): void {
    this.lifecycleManager = lm;
    process.stdout.write(`[AgentModelExecutor] Lifecycle manager integrated\n`);
  }

  /** Set queue manager */
  setQueueManager(qm: import("./queue-manager").QueueManager): void {
    this.queueManager = qm;
    process.stdout.write(`[AgentModelExecutor] Queue manager integrated\n`);
  }

  /** Set session manager */
  setSessionManager(sm: import("./session-manager").SessionManager): void {
    this.sessionManager = sm;
    process.stdout.write(`[AgentModelExecutor] Session manager integrated\n`);
  }

  /**
   * 每轮 chat() 入口从 transcript 重载活动历史（窗口化 + 只保留 user/assistant）。
   *
   * ★ 2026-11-26（v33 续跑实证）：重载时 **tool 结果不进入活动上下文**（resume 还会
   *   进一步裁到最近 3 轮）。但 ReadTracker 的 dedup 是 per-session 的：它把
   *   「文件未变、内容仍在上下文里」当作去重依据，直接回 stub/BLOCK——可上一轮的
   *   工具结果其实已被丢弃。模型拿不到内容却被告知「内容仍是最新的」，只能改用
   *   `cat` 绕过，白白多一轮（task-6/10 实证）。与压缩边界同理：上下文一旦被
   *   重载/裁剪，前进 read generation，让每个 key 的首次读回全文。dedup 因此只在
   *   「同一回合内」生效——这正是它成立的唯一前提。
   */
  private async reloadSessionHistory(agentId: string, sessionId: string, isResume: boolean): Promise<void> {
    let session = this.sessionManager?.loadSessionMeta(agentId, sessionId) ?? null;
    if (!session) {
      session = this.sessionManager?.createSession(agentId, { sessionId }) ?? null;
      if (session) {
        this.eventBus.publish("session.created", { agentId, sessionId }, "agent-model-executor");
      }
    }
    if (!this.sessionManager || !sessionId) return;
    const loadedHistory = this.sessionManager.loadTranscript(agentId, sessionId);
    if (loadedHistory.length === 0) return;

    // R19E：todo store 水合（hermes `_hydrate_todo_store`）——重启/重载后工具层
    // 模块 Map 为空，此处从 JSONL 历史倒找最新可信 todo 结果 restore（tool 轮
    // 只落 JSONL、不在 SessionManager transcript 里，故水合源是 JSONL），让
    // R11 GAP-23 的压缩重注入不再静默丢活跃计划。未注入 hydrator 时零开销；
    // 失败不阻断加载。
    if (this.todoHydrator) {
      try {
        // JSONL 历史（tool 轮只落 JSONL，不在 SessionManager transcript 里）；
        // hydrator 参数全字段可选，{ role, content } 形态直接结构兼容。
        this.todoHydrator(sessionId, this.loadSessionHistory(sessionId));
      } catch (err) {
        asyncErr(`[AgentModelExecutor] Todo hydrate failed for "${sessionId}": ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }

    // 上下文被重载 → 旧工具结果不再可见，读去重必须重新计代。
    ReadTracker.getInstance().advanceGeneration(sessionId);

    // ── 会话窗口化 ──
    // 活动上下文只保留最近 windowRounds 轮；更早轮次卸载到长期记忆，
    // 解除"长任务受最大上下文长度封顶"的限制。归档为 fire-and-forget，
    // 失败不影响本次会话加载。
    // ★ 2026-10-26 修复：resume 调用使用更小的对话窗口（3 轮而非默认 10 轮）。
    //   续跑任务的历史包含上一轮尝试的完整对话，10 轮会携带大量无用上下文
    //   （重复的工具调用结果、失败的尝试等），导致每次 LLM 调用输入变大、
    //   速度变慢、token 消耗指数级增长。3 轮足够保留"原始请求 + 最近进度"。
    const effectiveWindow = isResume ? Math.min(this.windowRounds, 3) : this.windowRounds;
    let windowedHistory = loadedHistory;
    if (this.sessionArchive && effectiveWindow > 0) {
      // ★ P1-3：归档不再阻塞会话加载。原来 `await archiveOlderTurns(...)`
      // 让会话加载关键路径多一次串行 I/O，把 LLM 调用启动往后推。
      //
      // 改为：先用纯函数 `computeKeepFromIndex` 同步快算 keepFrom（无 I/O），
      // 立刻把 windowedHistory 切片并 set 进 conversationHistory；真正的
      // 持久化归档（写长期记忆 + 事件日志）放到后台 fire-and-forget，
      // 失败只记日志不影响本次会话加载。
      //
      // 语义等价性：`slice(keepFrom)` 与 `archiveOlderTurns` 内部算出的
      // keepFrom 完全一致（同一纯函数），windowedHistory 在归档完成前
      // 就已就绪，LLM 调用不再等待归档 I/O。
      const keepFrom = computeKeepFromIndex(loadedHistory.map((t) => t.role), effectiveWindow);
      if (keepFrom > 0) {
        windowedHistory = loadedHistory.slice(keepFrom);
        this.sessionArchive
          .archiveOlderTurns(sessionId, loadedHistory, this.memoryHub?.getLongTerm(), effectiveWindow)
          .then(({ newlyArchived }) => {
            if (newlyArchived > 0) {
              asyncLog(
                `[AgentModelExecutor] Session window (${isResume ? "resume" : "normal"}): archived ${newlyArchived} old turn(s) to long-term memory, ` +
                `active window = last ${effectiveWindow} round(s) (${windowedHistory.length} entries) for session "${sessionId}"\n`
              );
            }
          })
          .catch((err: unknown) => {
            asyncErr(
              `[AgentModelExecutor] Background session archive failed for "${sessionId}": ` +
              `${err instanceof Error ? err.message : String(err)}\n`
            );
          });
      }
    }

    this.conversationHistory.set(sessionId, windowedHistory.filter(t => t.role === "user" || t.role === "assistant").map(t => {
      const entry: Record<string, unknown> = {
        role: t.role,
        content: t.content,
      };
      // Preserve tool_calls for assistant messages to maintain conversation context.
      // ★ R23J：SessionManager 的 SessionTurn 存的是 camelCase `toolCalls`
      // （session-manager.ts:86），旧读法 `(t as any).tool_calls` 恒 undefined
      // → 重启后 assistant 工具调用从未恢复进对话历史（注释说的意图静默失效）。
      // 两种键形都收（JSONL 重载路径历史上写过 snake_case），映射为出站 wire 形
      if (t.role === "assistant") {
        const src = t as unknown as { toolCalls?: Array<{ id: string; name: string; arguments?: Record<string, unknown> }>; tool_calls?: Array<{ id: string; name: string; arguments?: Record<string, unknown> | string }> };
        const rawCalls = src.toolCalls ?? src.tool_calls;
        if (Array.isArray(rawCalls) && rawCalls.length > 0) {
          entry.tool_calls = rawCalls.map((c) => ({
            id: c.id,
            type: "function",
            function: {
              name: c.name,
              arguments: typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments ?? {}),
            },
          }));
        }
      }
      return entry as any;
    }));
  }

  /** Set context engine */
  setContextEngine(ce: import("./context-engine").ContextEngine): void {
    this.contextEngine = ce;
    process.stdout.write(`[AgentModelExecutor] Context engine integrated\n`);
  }

  /**
   * Set copilot router.
   *
   * ★ 2026-11-23 修复（双实例缺陷）：旧签名只接受 Partial<Config>，内部 new 出一个
   * 新实例。而 server 另有一个注册为 `copilotRouter` 服务的实例，网关的
   * `updateUserProviders()` 只灌到那个实例上 —— 真正做路由的执行器手里这份
   * userProviders 永远是 []，`shouldDowngrade` 恒为 false，降级从未发生。
   * 现在优先接受现成实例（同一引用），config 形式保留以兼容旧调用。
   */
  setCopilotRouter(routerOrConfig?: CopilotRouter | Partial<CopilotRouterConfig>): void {
    this.copilotRouter = routerOrConfig instanceof CopilotRouter
      ? routerOrConfig
      : new CopilotRouter(routerOrConfig);
    process.stdout.write(`[AgentModelExecutor] Copilot router integrated (enabled=${this.copilotRouter !== null})\n`);
  }

  /** Accessor for wiring/tests: the instance actually used for routing */
  getCopilotRouter(): CopilotRouter | null {
    return this.copilotRouter;
  }

  /** Token usage tracker for recording LLM call metrics */
  private tokenUsageTracker: import("./token-usage-tracker").TokenUsageTracker | null = null;

  /** Set token usage tracker */
  setTokenUsageTracker(tracker: import("./token-usage-tracker").TokenUsageTracker): void {
    this.tokenUsageTracker = tracker;
  }

  /**
   * Gateway metadata cache, used to look up real-time model cost info.
   * Injected from apps/server during wiring; falls back to undefined which
   * causes TokenUsageTracker to use its defaultInputCostPer1k/defaultOutputCostPer1k.
   *
   * Typed structurally (not via `import("@evoclaw/gateway")`) so the agent
   * package does not need a static dependency on the gateway package.
   * The server wires a real GatewayMetadataCache instance at runtime.
   */
  private gatewayMetadataCache?: { getModelCost(provider: string, model: string): import("./token-usage-tracker").ModelCostInfo | undefined };

  /** Set gateway metadata cache (called during server wiring) */
  setGatewayMetadataCache(cache: { getModelCost(provider: string, model: string): import("./token-usage-tracker").ModelCostInfo | undefined }): void {
    this.gatewayMetadataCache = cache;
  }

  /** Get model cost provider backed by the gateway metadata cache (real prices, not stub) */
  getModelCostProvider(): import("./token-usage-tracker").ModelCostProvider | undefined {
    if (!this.gatewayMetadataCache) return undefined;
    const cache = this.gatewayMetadataCache;
    return {
      getModelCost: (provider: string, model: string) => cache.getModelCost(provider, model),
    };
  }

  /** Record token usage after an LLM call */
  private recordTokenUsage(sessionId: string, provider: string, model: string, inputTokens: number, outputTokens: number, durationMs: number, channel?: string): void {
    if (!this.tokenUsageTracker) return;
    try {
      this.tokenUsageTracker.record({
        sessionId,
        provider,
        model,
        inputTokens,
        outputTokens,
        durationMs,
        channel: channel || "web-ui",
      });
    } catch {
      // Best-effort: don't break the LLM call flow
    }
  }

  /**
   * Get or create iteration budget for a session.
   *
   * 子会话（sessionId 以 `subsession_` 开头，由 SubagentRegistry 生成）使用
   * 独立的 DEFAULT_CHILD_BUDGET（300，可由 config.childMaxIterations 覆盖）预算
   * 而非父配置值——借鉴 hermes-agent
   * subagent 生命周期「子代理预算隔离」语义：
   *   - 子代理拥有自己的迭代配额，不会因与父共享配置而耗尽（或反之被父
   *     的放宽配置拉爆上下文）；
   *   - 显式覆盖路径：调用方仍可在 getIterationBudget 前先预置一个带
   *     自定义 maxIterations 的预算，或用 context.maxIterations 覆盖。
   */
  getIterationBudget(sessionId: string, isChildSession = false): IterationBudget {
    let budget = this.iterationBudgets.get(sessionId);
    if (!budget) {
      // R21B（hermes d1e3afb569e）：子代理预算可被 config.childMaxIterations 覆盖，
      // 省略时沿用 DEFAULT_CHILD_BUDGET 默认（行为不变）。此前硬编码，无法按任务调。
      const maxIter = isChildSession
        ? (this.config.childMaxIterations ?? DEFAULT_CHILD_BUDGET)
        : (this.config.maxIterations ?? 300);
      budget = new IterationBudget({ maxIterations: maxIter, enableGraceCall: true });
      this.iterationBudgets.set(sessionId, budget);
    }
    return budget;
  }

  /**
   * 子会话判定：SubagentRegistry 生成的子会话 ID 形如 `subsession_<uuid>`。
   * 与 subagent-registry.ts 的 sessionId 生成规则保持单一事实源——
   * 该前缀同时是 clearChatHistory / 会话归属清理的约定标记。
   */
  isSubagentSessionId(sessionId: string): boolean {
    return sessionId.startsWith("subsession_");
  }

  /** Reset iteration budget for a session (call at start of new turn) */
  resetIterationBudget(sessionId: string): void {
    const budget = this.iterationBudgets.get(sessionId);
    if (budget) {
      budget.reset();
    }
  }

  /** Set plugin manager */
  setPluginManager(pm: import("@evoclaw/core").PluginManager): void {
    this.pluginManager = pm;
    process.stdout.write(`[AgentModelExecutor] Plugin manager integrated\n`);
  }

  /** Get guardrails manager */
  getGuardrailsManager(): import("./guardrails").GuardrailsManager | null {
    return this.guardrailsManager;
  }

  /** Set channel manager */
  setChannelManager(cm: { getDMPolicy?: (...args: unknown[]) => unknown; getAllStatuses?: () => Array<unknown> }): void {
    this.channelManager = cm;
    process.stdout.write(`[AgentModelExecutor] Channel manager integrated\n`);
  }

  /** Set context pruning manager */
  setContextPruningManager(pm: import("./context-pruning").ContextPruningManager): void {
    (this as any).contextPruningManager = pm;
    process.stdout.write(`[AgentModelExecutor] Context pruning manager integrated\n`);
  }

  /** Set input pipeline */
  setInputPipeline(pipeline: import("./input-pipeline").PipelineRunner): void {
    (this as any).inputPipeline = pipeline;
    process.stdout.write(`[AgentModelExecutor] Input pipeline integrated\n`);
  }

  /** Set human approval manager */
  setHumanApprovalManager(manager: HumanApprovalManager): void {
    this.humanApprovalManager = manager;
    // P3：审批决策 → 熔断器。覆盖所有决策来源（HTTP 路由、/approve、/reject、
    // 渠道审批），不只 executor 自己的 approveOperation/rejectOperation。
    manager.setDecisionObserver((decision) => {
      if (decision.decision === "rejected") {
        this.denialBreaker.recordDenial(decision.sessionId, decision.id);
      } else {
        this.denialBreaker.recordApproval(decision.sessionId);
      }
    });
    process.stdout.write(`[AgentModelExecutor] Human approval manager integrated\n`);
  }

  /** Get the approval denial breaker (observability / tests) */
  getDenialBreaker(): ApprovalDenialBreaker {
    return this.denialBreaker;
  }

  /** Replace the breaker (tests / custom thresholds) */
  setDenialBreaker(breaker: ApprovalDenialBreaker): void {
    this.denialBreaker = breaker;
  }

  /**
   * 记录一次审批拒绝（requestId 优先；找不到映射时把入参当 sessionId）。
   * 三个 deny 路由最终都汇聚到这里（事件订阅或直接调用）。
   */
  recordApprovalDenial(requestIdOrSessionId: string, sessionId?: string): DenialBreakerState {
    const resolvedSessionId =
      sessionId ??
      this.pendingOperations.get(requestIdOrSessionId)?.sessionId ??
      this.humanApprovalManager?.getApproval(requestIdOrSessionId)?.sessionId ??
      requestIdOrSessionId;
    return this.denialBreaker.recordDenial(resolvedSessionId, requestIdOrSessionId);
  }

  /** 会话被批准/用户明确同意 → 清零；不传 sessionId 清全部 */
  resetApprovalDenials(sessionId?: string): number {
    return this.denialBreaker.reset(sessionId);
  }

  /** 熔断器快照（GET /api/approvals/breaker） */
  getApprovalBreakerSnapshot(): {
    config: { threshold: number; idleTtlMs: number; maxSessions: number };
    sessions: Array<DenialBreakerState & { sessionId: string }>;
  } {
    return {
      config: { ...this.denialBreaker.getConfig() },
      sessions: this.denialBreaker.snapshot(),
    };
  }

  /** Set eval runner */
  setEvalRunner(runner: import("./evals").EvalRunner): void {
    this.evalRunner = runner;
    process.stdout.write(`[AgentModelExecutor] Eval runner integrated\n`);
  }

  /** Get the eval runner */
  getEvalRunner(): import("./evals").EvalRunner | null {
    return this.evalRunner;
  }

  /** Get the human approval manager */
  getHumanApprovalManager(): HumanApprovalManager | null {
    return this.humanApprovalManager;
  }

  /** Approve a pending HITL operation */
  approveOperation(approvalId: string, decidedBy: string, trustFuture?: boolean, modifiedArgs?: Record<string, unknown>): boolean {
    if (!this.humanApprovalManager) return false;
    // 先取快照：approve() 会流转状态，但 getApproval 仍保留记录
    const pending = this.humanApprovalManager.getApproval(approvalId);
    const ok = this.humanApprovalManager.approve(approvalId, decidedBy, trustFuture, modifiedArgs);
    if (!ok) return false;
    // 统一事件出口：onPermissionApproved 会清理 pendingOperations；P3 在此复位熔断
    this.eventBus.publish("permission.approved", {
      requestId: approvalId,
      operation: pending?.toolName ?? "",
      target: pending?.toolName ?? "",
      sessionId: pending?.sessionId,
    }, "agent-model-executor").catch((err) => process.stderr.write("[AgentModelExecutor] permission.approved publish failed: " + err + "\n"));
    return true;
  }

  /** Reject a pending HITL operation */
  rejectOperation(approvalId: string, decidedBy: string, reason?: string): boolean {
    if (!this.humanApprovalManager) return false;
    const pending = this.humanApprovalManager.getApproval(approvalId);
    const ok = this.humanApprovalManager.reject(approvalId, decidedBy, reason);
    if (!ok) return false;
    // 与 PermissionManager/PermissionRelay 的统一契约：拒绝必须发布 permission.denied，
    // 宿主据此清理 pendingOperations（P3 再据此累计连续拒绝）。
    this.eventBus.publish("permission.denied", {
      requestId: approvalId,
      operation: pending?.toolName ?? "",
      target: pending?.toolName ?? "",
      sessionId: pending?.sessionId,
    }, "agent-model-executor").catch((err) => process.stderr.write("[AgentModelExecutor] permission.denied publish failed: " + err + "\n"));
    return true;
  }

  /** Get pending HITL approvals for a session */
  getPendingApprovals(sessionId?: string): PendingApproval[] {
    if (!this.humanApprovalManager) return [];
    return this.humanApprovalManager.getPendingApprovals(sessionId);
  }

  /** Get the execution checkpoint store for durable execution & crash recovery */
  getExecutionCheckpointStore(): ExecutionCheckpointStore {
    return this.executionCheckpointStore;
  }

  // ── R11 P0 台账第 5 项：Resume API 下线（选项 B「补全或下线」取下线）──
  // 台账判定：resumeExecution/listResumableExecutions 0 调用者；store.resume()
  // 只回快照不重启 LLM 循环 → 「断点续跑」实质不存在。
  // 复核结论（2026-11-20）：真实断点续跑已由 DurableTaskRunner 全链路承接
  // （resumeAll 启动恢复 + durable-tasks REST + web-ui 轮询闭环，见 apps/server
  // index.ts durableRunner 接线）——这就是本仓库的 resume 语义，与 hermes
  // durable task 对位一致。被移除的 resumeExecution 还有一层正确性缺陷：
  // 快照 messages 是**请求形状**（含增强消息/工具流量），直接 set 进持久
  // history 后 chat() 又会追加一次 user 轮 → 重复 user + 形状串位。
  // ExecutionCheckpointStore 本体保留：快照/观测面（/api/executions 路由消费）
  // 与崩溃后 interrupted 状态标记仍在服务。

  private runIdCounter = 0;
  private workspacePath: string;
  private bootstrapFiles: Array<{ path: string; content: string }> = [];
  private _cachedSkillNames: Set<string> = new Set();
  /** P0-4 缓存稳定化：skills prompt 字符串缓存（避免每次调用重新构建） */
  private _cachedSkillsPrompt: string | null = null;
  private _cachedSkillsPromptHash: string | null = null;
  /**
   * ★ P0-9 缓存稳定化：bootstrap 前缀按 sessionId 缓存。
   * 旧实现每轮 buildSystemPrompt → bootstrapManager.getContext() 重读 6 个
   * bootstrap 文件 → agent 按 AGENTS.md 指令自改文件后，冻结字节变化 →
   * 全部 4 个缓存断点 miss。现按 session 缓存首读结果，agent 的修改在
   * 下一 session 生效（长期记忆的合理延迟）。
   */
  private _bootstrapPrefixBySession = new Map<string, string>();
  /**
   * ★ P0-9 缓存稳定化：工具链匹配上下文按 session 粘性缓存。
   * 旧实现每轮 findRelevantChain → 本轮命中、下轮不命中 → tail 字节变化 →
   * history 缓存 miss。现首次命中后缓存，后续轮复用，保证 tail 字节稳定。
   */
  private _chainContextBySession = new Map<string, string>();

  /**
   * ★ P0-5（skill 按需加载）：已安装 skill > 阈值时，每轮只注入**相关性选中**
   * 的 skill 元数据（top-K 相关 + 最近使用 top-3，上限 ~12），而非全量。
   * 选择结果按 sessionId 粘性缓存——仅在 skill 集合变化或话题切换时重算，
   * 避免逐轮漂移击穿 sys_skills 消息之后的缓存前缀。
   */
  private _skillSelectionBySession = new Map<string, {
    names: string[];
    topicHash: string;
    skillSetHash: string;
  }>();
  /** 本轮实际注入的技能（后置分析/录制用）；按 session 覆盖写，体量 ≤12。 */
  private _injectedSkillsBySession = new Map<string, InjectedSkillRef[]>();
  /** 任务结束后置分析钩子（后台，fire-and-forget；不阻塞响应）。 */
  private postRunAnalysisHook?: PostRunAnalysisHook;
  /** 技能质量提示（低质技能在重算选择时降权/剔除）。 */
  private skillQualityProvider?: SkillQualityHintProvider;
  /** skill 按需选择阈值：≤ 此数维持全量元数据（反正不大，且避免漏掉该用的 skill） */
  private static readonly SKILL_SELECTION_THRESHOLD = 30;
  /** 相关性命中上限（SkillIndex.search top-K） */
  private static readonly SKILL_SELECTION_TOP_K = 8;
  /** 最近使用保底数（useCount top-N，合并去重） */
  private static readonly SKILL_SELECTION_RECENT = 3;
  /** 选中总数上限 */
  private static readonly SKILL_SELECTION_MAX = 12;
  /** 话题切换信号阈值：top-1 命中 relevanceScore ≥ 此值且不在已选集合 → 重算 */
  private static readonly SKILL_TOPIC_SWITCH_SCORE = 0.3;
  
  private pendingOperations = new Map<string, { sessionId: string; message: string; requestId: string; toolName: string; toolArgs: Record<string, unknown> }>();
  private pendingApprovalCommands = new Map<string, { command: string; rejectedAt: number }>();
  private isProcessingQueue = false;

  // ── Heartbeat mechanism ──
  private heartbeatManager = new HeartbeatManager();

  // Lazily resolve EventLedger to avoid circular dependency (it's registered after this class)
  private _eventLedger: { append(type: LedgerEventType, data: Record<string, unknown>, opts?: { agentId?: string; sessionId?: string; causedBy?: number; duration?: number }): number; recordToolExecution(toolName: string, params: Record<string, unknown>, result: unknown, duration: number, opts?: { agentId?: string; sessionId?: string }): { callSeq: number; resultSeq: number }; query(q: Record<string, unknown>): LedgerEntry[]; snapshot(): Record<string, unknown> } | null = null;
  private getEventLedger() {
    if (!this._eventLedger) {
      this._eventLedger = this.registry.resolveService("eventLedger") as typeof this._eventLedger;
    }
    return this._eventLedger;
  }

  constructor(
    private registry: ServiceRegistry,
    private eventBus: EventBus,
    config?: Partial<ModelConfig>,
    persona?: Partial<PersonaConfig>,
    private runtimeOptions: { storeDir?: string; allowCoreToolOverride?: boolean } = {}
  ) {
    this.config = { ...DEFAULT_MODEL_CONFIG, ...config };
    // P2：默认拒绝非核心来源覆盖核心工具；显式配置或 env 可临时放开
    this.allowCoreToolOverride = runtimeOptions.allowCoreToolOverride
      ?? /^(1|true|yes)$/i.test(String(process.env.EVOCLAW_ALLOW_CORE_TOOL_OVERRIDE ?? ""));
    this.persona = { ...DEFAULT_PERSONA, ...persona };
    this.sessionDataDir = path.resolve(process.cwd(), "data", "sessions");
    this.workspacePath = path.resolve(process.cwd(), "data", "workspace");
    this.compactionTokenThreshold = 100000; // 100K tokens — trigger compaction when context exceeds this
    // 空闲触发压缩：默认 0（关闭）；env 可开启，见 hermes compression.idle_compact_after_seconds。
    const idleAfterRaw = Number.parseInt(String(process.env.EVOCLAW_IDLE_COMPACT_AFTER_SECONDS ?? ""), 10);
    this.idleCompactAfterSeconds = Number.isFinite(idleAfterRaw) && idleAfterRaw > 0 ? idleAfterRaw : 0;
    this.executionCheckpointStore = new ExecutionCheckpointStore(
      path.resolve(process.cwd(), "data", "execution-checkpoints")
    );
    this.loadBootstrapFiles();
    registry.registerService("agentModelExecutor", this);
    this.setupEventListeners();
    this.registerBuiltinTools();
    this.initPlanningAndReflection();
  }

  /** Initialize Planning and Reflection engines */
  private initPlanningAndReflection(): void {
    try {
      const { PlanningEngine } = require("./planning-engine") as { PlanningEngine: new (deps: import("./planning-engine").PlanningEngineDeps) => import("./planning-engine").PlanningEngine };
      this.planningEngine = new PlanningEngine({
        providers: this.providers,
        persona: this.persona,
        recordProviderSuccess: (id: string, latencyMs?: number) => this.recordProviderSuccess(id, latencyMs),
        recordProviderFailure: (id: string, error: string, errorType?: string) => this.recordProviderFailure(id, error, errorType ?? "UNKNOWN"),
      });
    } catch { /* planning-engine not available in test env */ }

    try {
      const { ReflectionEngine } = require("./reflection-engine") as { ReflectionEngine: new (config?: Partial<import("./reflection-engine").ReflectionConfig>, callLLMFn?: (prompt: string, systemPrompt: string) => Promise<string>) => import("./reflection-engine").ReflectionEngine };
      this.reflectionEngine = new ReflectionEngine(
        { enabled: true, reflectAfterNTools: 3, reflectOnFailure: true, maxReflections: 3, confidenceThreshold: 0.3 },
        async (prompt: string, _systemPrompt: string) => {
          // Use the first enabled provider for reflection LLM calls
          const enabled = this.providers.filter(p => p.enabled).sort((a, b) => a.order - b.order);
          if (enabled.length === 0) return '{"shouldContinue":true,"shouldReplan":false,"shouldRetry":false,"analysis":"No LLM available for reflection","confidence":0.3}';
          try {
            const resp = await nativeFetch(`${enabled[0].baseURL}/chat/completions`, {
              method: "POST",
              headers: { "Content-Type": "application/json", "Authorization": `Bearer ${enabled[0].apiKey}` },
              body: JSON.stringify({ model: enabled[0].model, messages: [{ role: "user", content: prompt }], max_tokens: 500, temperature: 0.3 }),
              signal: AbortSignal.timeout(15000),
            });
            const json = await resp.json() as { choices?: Array<{ message?: { content?: string } }> };
            return json.choices?.[0]?.message?.content ?? '{"shouldContinue":true,"shouldReplan":false,"shouldRetry":false,"analysis":"Empty response","confidence":0.3}';
          } catch {
            return '{"shouldContinue":true,"shouldReplan":false,"shouldRetry":false,"analysis":"Reflection LLM call failed","confidence":0.3}';
          }
        }
      );
    } catch { /* reflection-engine not available in test env */ }

    try {
      const { SwarmOrchestrator } = require("./swarm-orchestrator") as { SwarmOrchestrator: new (eventBus: EventBus, config?: import("./swarm-orchestrator").SwarmConfig) => import("./swarm-orchestrator").SwarmOrchestrator };
      this.swarmOrchestrator = new SwarmOrchestrator(this.eventBus, { maxAgents: 10, defaultTimeoutMs: 60000 });
      this.registerBuiltinSwarmAgents();
    } catch { /* swarm-orchestrator not available in test env */ }

    try {
      const { createBuiltinToolChainRegistry } = require("./tool-chain-registry") as { createBuiltinToolChainRegistry: () => import("./tool-chain-registry").ToolChainRegistry };
      this.toolChainRegistry = createBuiltinToolChainRegistry();
    } catch { /* tool-chain-registry not available */ }

    // Guardrails
    try {
      const { GuardrailsManager } = require("./guardrails");
      this.guardrailsManager = new GuardrailsManager();
    } catch (err) { console.debug("[AgentModelExecutor] guardrails not available:", err instanceof Error ? err.message : String(err)); }

    // Structured Output
    try {
      const { StructuredOutputParser, SchemaRegistry } = require("./structured-output");
      this.structuredOutputParser = new StructuredOutputParser();
      this.schemaRegistry = new SchemaRegistry();
    } catch { /* structured output not available */ }

    // Prompt Cache
    try {
      const { PromptCache } = require("./prompt-cache");
      this.promptCache = new PromptCache();
    } catch { /* prompt cache not available */ }

    // Prompt Cache Stability Analyzer
    try {
      const { PromptCacheStabilityManager } = require("./prompt-cache-stability");
      this.promptCacheStability = new PromptCacheStabilityManager();
    } catch { /* prompt cache stability not available */ }

    // CacheTracer（P0-5：真实 cache 命中 token 追踪）
    try {
      const { CacheTracer } = require("./cache-trace");
      this.cacheTracer = new CacheTracer();
    } catch { /* cache tracer not available */ }

    // ACP Delegation
    try {
      const { ACPProtocolHandler } = require("./acp-delegation");
      this.acpHandler = new ACPProtocolHandler();
    } catch { /* ACP not available */ }

    // Observability
    try {
      const { AgentObservability } = require("./agent-observability");
      this.observability = new AgentObservability({
        storeDir: this.runtimeOptions.storeDir
          ? path.join(this.runtimeOptions.storeDir, "observability")
          : undefined,
      });
    } catch { /* observability not available */ }

    // ── 会话窗口化 + 长期记忆归档 ──
    // 解除"不限时长任务受最大上下文长度封顶"：活动上下文只保留最近
    // windowRounds 轮（默认 20），更早轮次归档到长期记忆，需要时再检索读回。
    this.sessionArchive = new SessionArchiveStore(
      this.runtimeOptions.storeDir || path.join(process.cwd(), "data")
    );

    // Computed Status Engine
    try {
      const { ComputedStatusEngine } = require("./computed-status");
      this.computedStatusEngine = new ComputedStatusEngine();
    } catch (err) { console.debug("[AgentModelExecutor] computed status not available:", err instanceof Error ? err.message : String(err)); }

    // Stale Context Manager
    try {
      const { StaleContextManager } = require("./stale-context");
      this.staleContextManager = new StaleContextManager();
    } catch { /* stale context not available */ }

    // Steer Manager
    try {
      const { SteerManager } = require("./steer-command");
      this.steerManager = new SteerManager();
    } catch { /* steer not available */ }

    // Workboard
    try {
      const { Workboard } = require("./workboard");
      this.workboard = new Workboard();
    } catch { /* workboard not available */ }
  }

  /** Register built-in virtual agents in the swarm */
  private registerBuiltinSwarmAgents(): void {
    if (!this.swarmOrchestrator) return;
    // 每个内置 agent 的 handler 调用 back into AgentModelExecutor 执行任务。
    // 这样 swarm delegate() 不再是桩——实际执行委托的任务。
    const execTask = async (task: string, context?: string): Promise<string> => {
      // 使用 AgentModelExecutor 自身的 chat() 执行委托任务
      const sessionId = `swarm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const result = await this.chat(
        `[Swarm delegation] ${context ? `Context: ${context}\n` : ""}Task: ${task}`,
        { sessionId, agentId: "swarm-delegated", channel: "web-ui" },
      );
      return result.reply;
    };

    const builtinAgents: Array<{ name: string; role: import("./swarm-orchestrator").AgentRole; capabilities: string[] }> = [
      { name: "PlannerAgent", role: "planner", capabilities: ["planning", "decomposition", "task-analysis"] },
      { name: "ResearchAgent", role: "researcher", capabilities: ["web-search", "web-fetch", "browser-navigate", "information-retrieval"] },
      { name: "CodeAgent", role: "executor", capabilities: ["shell-exec", "file-create", "file-modify", "file-read", "coding", "programming"] },
      { name: "BrowserAgent", role: "executor", capabilities: ["browser-navigate", "browser-click", "browser-fill-form", "browser-select", "browser-check", "browser-wait", "browser-screenshot", "web-automation"] },
      { name: "ReviewAgent", role: "reviewer", capabilities: ["review", "quality-check", "validation", "verification"] },
    ];
    for (const agent of builtinAgents) {
      try {
        const registered = this.swarmOrchestrator.registerAgent(agent);
        // 给已注册的 agent 设置执行 handler
        registered.handler = execTask;
      } catch (err) { console.debug("[AgentModelExecutor] max agents reached:", err instanceof Error ? err.message : String(err)); }
    }
  }

  private registerBuiltinTools(): void {
    registerSequentialThinkingToolFn(this, this.sequentialThinkingHistory);

    this.registeredTools.set("execute_tool_chain", {
      source: "core",
      definition: {
        name: "execute_tool_chain",
        description: "Execute a predefined tool chain by name. Use this when the task matches a known workflow pattern.",
        parameters: {
          // required:true 显式声明——handler 缺 chain_name 会去查 undefined，
          // 报「Tool chain "undefined" not found」。校验层提前拒绝更省一轮。
          chain_name: { type: "string", description: "Name of the tool chain to execute", required: true },
          initial_params: { type: "object", description: "Optional initial parameters for the chain", required: false },
        },
      },
      handler: async (params: Record<string, unknown>) => {
        if (!this.toolChainRegistry) return JSON.stringify({ error: "ToolChain system not available" });
        const chain = this.toolChainRegistry.get(params.chain_name as string);
        if (!chain) return JSON.stringify({ error: `Tool chain "${params.chain_name}" not found. Available: ${this.toolChainRegistry.list().map(c => c.name).join(", ")}` });
        const { ToolChainExecutor } = require("./tool-chain") as { ToolChainExecutor: new (registry: Map<string, { handler: (params: Record<string, unknown>) => Promise<unknown> }>) => import("./tool-chain").ToolChainExecutor };
        // Build a compatible map: registeredTools has { definition, handler }, ToolChainExecutor expects { handler }
        const toolMap = new Map<string, { handler: (params: Record<string, unknown>) => Promise<unknown> }>();
        for (const [name, entry] of this.registeredTools) {
          toolMap.set(name, { handler: entry.handler });
        }
        const executor = new ToolChainExecutor(toolMap);
        const result = await executor.execute(chain, params.initial_params as Record<string, unknown> | undefined);
        return JSON.stringify(result);
      },
    });
  }

  private setupEventListeners(): void {
    this.eventBus.subscribe(
      "permission.approved",
      async (event: { data: { requestId?: string; id?: string; sessionId?: string; operation?: string; target?: string } }) => {
        const data = event.data ?? {};
        const requestId = data.requestId ?? data.id;
        if (!requestId) return;
        // 批准即清零：先解析会话（onPermissionApproved 会删掉映射）
        const sessionId =
          data.sessionId ??
          this.pendingOperations.get(requestId)?.sessionId ??
          this.humanApprovalManager?.getApproval(requestId)?.sessionId;
        await this.onPermissionApproved(requestId);
        if (sessionId) this.denialBreaker.recordApproval(sessionId);
      }
    );
    // 拒绝统一收口：无论拒绝来自 /api/permission/deny（PermissionManager）、
    // /api/permission-relay/:id/deny（PermissionRelay）还是 /api/approvals/:id/reject
    // （HumanApprovalManager），都从这里清理 requestId → session 映射并累计拒绝。
    this.eventBus.subscribe(
      "permission.denied",
      async (event: { data: { requestId?: string; id?: string; sessionId?: string } }) => {
        const data = event.data ?? {};
        const requestId = data.requestId ?? data.id;
        if (!requestId) return;
        const sessionId =
          data.sessionId ??
          this.pendingOperations.get(requestId)?.sessionId ??
          this.humanApprovalManager?.getApproval(requestId)?.sessionId;
        this.pendingOperations.delete(requestId);
        if (sessionId) this.denialBreaker.recordDenial(sessionId, requestId);
      }
    );
  }

  setSessionDataDir(dir: string): void {
    this.sessionDataDir = dir;
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  setSessionPersistence(enabled: boolean): void {
    this.sessionPersistenceEnabled = enabled;
  }

  setAutoCompaction(enabled: boolean): void {
    this.autoCompactionEnabled = enabled;
  }

  setCompactionTokenThreshold(tokens: number): void {
    this.compactionTokenThreshold = tokens;
  }

  /**
   * ★ R15（hermes _compute_threshold_tokens #14690 / #43547 对齐）：
   * 压缩阈值的**有效值** = min(显式阈值, 75%×(真实窗口 − 输出保留))。
   *
   * 100K 硬编码（DEFAULT）的问题：32K 窗口本地模型要等 context **溢出**
   * （provider 413/400 循环）才触发压缩；1M 窗口模型又过早压缩（摘要浪费）。
   * hermes 同语义取最小对位：可用输入预算 = 有效窗口 − max_tokens（provider
   * 与 provider 共享同一窗口），触发点 = 预算的 75%（hermes 小窗口
   * effective threshold percent 下限 0.75）。**只降不升**：大窗口模型或
   * 显式调高的阈值保持现值。
   *
   * 在 deps 构建点调用（而非 chat() 内突变实例字段）：P0-1 的 LLMCallerDeps
   * 缓存冻结构建时快照，突变无法穿透缓存；构建时重算保证每份 deps 携带
   * 当前窗口解析结果（窗口解析每次走 resolveContextWindow，成本 O(catalog)）。
   * 异常/解析失败 → 回退显式阈值（保守：不改变既有行为）。
   */
  effectiveCompactionTokenThreshold(): number {
    const explicit = this.compactionTokenThreshold;
    try {
      const window = resolveContextWindow({
        model: this.getActiveModelName(),
        userOverride: this.readConfiguredContextWindow(),
      });
      const outputReservation = Number.isFinite(this.config?.maxTokens) ? this.config.maxTokens : 0;
      const inputBudget = Math.max(0, window.limit - outputReservation);
      if (inputBudget <= 0) return explicit;
      const windowBound = Math.floor(inputBudget * 0.75);
      if (windowBound < explicit) return windowBound;
      return explicit;
    } catch {
      return explicit;
    }
  }

  /**
   * 设置空闲触发压缩阈值（秒）。<=0 关闭（默认）。
   * 对标 hermes `compression.idle_compact_after_seconds`。
   */
  setIdleCompactAfterSeconds(seconds: number): void {
    this.idleCompactAfterSeconds = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  }

  /** 获取空闲触发压缩阈值（秒）；0 = 关闭。 */
  getIdleCompactAfterSeconds(): number {
    return this.idleCompactAfterSeconds;
  }

  /** 空闲压缩活动追踪器（测试/诊断用）。 */
  getIdleCompactionTracker(): IdleCompactionTracker {
    return this.idleCompactionTracker;
  }

  /**
   * R11 GAP-23：注册 todo 快照提供器（压缩后重注入活跃 todo）。
   * TodoStore 实例归工具层所有（apps/server todo-tools.ts），executor 无法
   * import → 启动时由 server 注入回调。未注入时压缩不注入 todo（零成本）。
   */
  private todoSnapshotProvider: ((sessionId: string) => string | null) | null = null;
  setTodoSnapshotProvider(provider: (sessionId: string) => string | null): void {
    this.todoSnapshotProvider = provider;
  }

  /**
   * R19E：会话重载时水合 todo store（hermes `_hydrate_todo_store` 对位）。
   * TodoStore 实例归工具层所有（apps/server todo-tools.ts 模块 Map，重启即空），
   * 水合规则（配对信任/上限/revision 门控）已抽成 agent 侧纯函数
   * `findHydratableTodoResult`（todo-store.ts），server 启动时注入「取最新可信
   * todo 结果 → restore」回调。会话重载（含续跑）执行后，压缩重注入
   * （R11 GAP-23）不再因 store 为空而静默丢活跃计划。未注入时零开销。
   */
  private todoHydrator: ((sessionId: string, history: ReadonlyArray<{ role?: string; content?: string | null; tool_calls?: Array<{ id?: string; type?: string; function?: { name?: string } }>; tool_call_id?: string; name?: string }>) => void) | null = null;
  setTodoHydrator(hydrator: NonNullable<AgentModelExecutor["todoHydrator"]> | null): void {
    this.todoHydrator = hydrator;
  }

  /**
   * R19E：会话清理钩子（DELETE /api/sessions 与 retention 自动删除在
   * clearChatHistory 之外补一次工具层会话资源清理——此前 todo-tools 的
   * 模块 Map 只有 clearTodoStore 导出、全仓零调用，每个碰过的 sessionId
   * 的 TodoStore 泄漏到进程终身）。未注入时零开销。
   */
  private sessionCleanupHooks: Array<(sessionId: string) => void> = [];
  addSessionCleanupHook(hook: (sessionId: string) => void): void {
    this.sessionCleanupHooks.push(hook);
  }

  /**
   * R11 P0 死码接线：注入 ModelFailoverManager（记账镜像模式）。
   * 生产请求路径熔断已有 ProviderHealthTracker（llm-caller 模块级），manager
   * 不参与请求路径决策；仅接收 recordProviderSuccess/Failure 转发以维护
   * 健康分/熔断统计，供 /api/system/failover/* 路由读取。未注入则零开销。
   *
   * 参数用结构化类型而非 import ModelFailoverManager：executor 只依赖记账/
   * 查询面（recordSuccess/recordFailure/getHealth/registerProvider），避免
   * 为类型引入整类依赖（与 setChannelManager 的鸭子类型 setter 同风格）。
   */
  private failoverManager: {
    recordSuccess(providerId: string, latencyMs: number): void;
    recordFailure(providerId: string, error: string): void;
    getHealth(providerId: string): { circuitState: string; active: boolean } | undefined;
    registerProvider(provider: { id: string; name: string; enabled: boolean; order: number; healthCheck: () => Promise<boolean> }): void;
  } | null = null;
  setFailoverManager(manager: NonNullable<AgentModelExecutor["failoverManager"]> | null): void {
    this.failoverManager = manager;
    if (manager) {
      // 把当前 provider 配置注册进 manager（镜像键域 = provider.id）
      for (const p of this.providers) {
        if (!manager.getHealth(p.id)) {
          manager.registerProvider({
            id: p.id, name: p.name, enabled: p.enabled, order: p.order,
            healthCheck: async () => true,
          });
        }
      }
    }
  }

  setWorkspacePath(dir: string): void {
    this.workspacePath = dir;
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.loadBootstrapFiles();
    // ★ P0-9：workspace 变更后清空 bootstrap 前缀缓存（下一 session 重新读取）
    this._bootstrapPrefixBySession.clear();
  }

  getWorkspacePath(): string {
    return this.workspacePath;
  }

  private loadBootstrapFiles(): void {
    this.bootstrapFiles = [];
    const fileNames = ["AGENTS.md", "SOUL.md", "TOOLS.md", "IDENTITY.md"];
    const maxFileChars = 12000;
    let totalChars = 0;
    const totalMaxChars = 60000;

    for (const fileName of fileNames) {
      const filePath = path.join(this.workspacePath, fileName);
      if (!fs.existsSync(filePath)) continue;

      try {
        let content = fs.readFileSync(filePath, "utf-8").trim();
        if (!content) continue;

        if (content.length > maxFileChars) {
          content = content.slice(0, maxFileChars) + "\n\n[Content truncated...]";
        }

        if (totalChars + content.length > totalMaxChars) {
          const remaining = totalMaxChars - totalChars;
          if (remaining > 100) {
            content = content.slice(0, remaining) + "\n\n[Content truncated due to total limit...]";
          } else {
            break;
          }
        }

        totalChars += content.length;
        this.bootstrapFiles.push({ path: fileName, content });
        asyncLog(`[AgentModelExecutor] Loaded bootstrap file: ${fileName} (${content.length} chars)\n`);
      } catch (err) {
        asyncErr(`[AgentModelExecutor] Failed to read bootstrap file ${fileName}: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  }

  getBootstrapFiles(): Array<{ path: string; content: string }> {
    return [...this.bootstrapFiles];
  }

  private sessionFilePath(sessionId: string): string {
    return sessionFilePathFn(this.getSessionPersistenceDeps(), sessionId);
  }

  private persistSessionTurn(sessionId: string, role: string, content: string | null, metadata?: Record<string, unknown>): void {
    persistSessionTurnFn(this.getSessionPersistenceDeps(), sessionId, role, content, metadata);
  }

  /** Persist a conversation turn for early-return paths (skill install, config query, etc.) */
  private persistEarlyReturn(sessionId: string, userMessage: string, assistantReply: string): void {
    persistEarlyReturnFn(this.getSessionPersistenceDeps(), sessionId, userMessage, assistantReply);
  }

  private loadSessionHistory(sessionId: string): Array<{ role: string; content: string | null }> {
    return loadSessionHistoryFn(this.getSessionPersistenceDeps(), sessionId);
  }

  private needsCompaction(sessionId: string, systemPrompt: string, maxTokens: number): boolean {
    return needsCompactionFn(this.getSessionPersistenceDeps(), sessionId, systemPrompt, maxTokens);
  }

  private async compactConversationHistory(sessionId: string, keepRecentTurns: number = 3): Promise<void> {
    await compactConversationHistoryFn(this.getSessionPersistenceDeps(), sessionId, keepRecentTurns);
  }

  /** Build the deps object for session persistence module */
  private getSessionPersistenceDeps(): SessionPersistenceDeps {
    return {
      sessionDataDir: this.sessionDataDir,
      sessionPersistenceEnabled: this.sessionPersistenceEnabled,
      autoCompactionEnabled: this.autoCompactionEnabled,
      compactionTokenThreshold: this.effectiveCompactionTokenThreshold(),
      idleCompactAfterSeconds: this.idleCompactAfterSeconds,
      idleCompactionTracker: this.idleCompactionTracker,
      // R11 GAP-23：todo 压缩后重注入（见 setTodoSnapshotProvider）
      todoSnapshotProvider: (sid: string) => this.todoSnapshotProvider?.(sid) ?? null,
      conversationHistory: this.conversationHistory,
      compactionManager: this.compactionManager,
      lifecycleManager: this.lifecycleManager,
      sessionManager: this.sessionManager,
      memoryHub: this.memoryHub,
      // P2 接线：压缩前后派发 before/after_compaction 插件钩子
      pluginManager: this.pluginManager,
      compactionReason: "auto",
      // LLM 摘要生成器：调用 callLLMOnce 用第一个 provider 生成摘要。
      // 对标 Hermes ContextCompressor 的辅助 LLM 调用。
      llmSummarizer: async (prompt: string): Promise<string> => {
        const outcome = await this.invokeSummaryLLM(prompt);
        return outcome.text;
      },
      // ★ R15（hermes finish_reason 守卫 + compression_deadline）：携带
      // finish_reason 的摘要结果生成器——截断摘要（max_tokens 切断）在
      // session-persistence 侧视同失败（回退规则摘要 + 失败记账），不再静默入库。
      llmSummarizerOutcome: (prompt: string) => this.invokeSummaryLLM(prompt),
      // R23K：会话 → agentId 动态解析（persistEarlyReturn 的 SessionManager 写入
      // 归属到真实 agent 树；未装配时回落 "default" 保持旧行为）
      agentIdForSession: (sid: string) => this._currentAgentBySession.get(sid) ?? "default",
    };
  }

  /**
   * R15：摘要 LLM 调用（llmSummarizer / llmSummarizerOutcome 的共享实现）。
   * 返回 `{ text, truncated }`：`truncated` 透传 callLLMOnce 的 truncatedByLength
   * （finish_reason==="length"，llm-caller.ts:4386 已计算但此前零消费方）。
   */
  private async invokeSummaryLLM(prompt: string): Promise<{ text: string; truncated: boolean }> {
    const provider = this.providers[0];
    if (!provider) return { text: "", truncated: false };
    // 调用失败直接抛给上层 try/catch（回退规则摘要）——与旧 llmSummarizer 同语义。
    const result = await callLLMOnceFn(
      provider,
      [{ role: "user", content: prompt }],
      [],
      "none",
      undefined,
      this.getLLMCallerDeps(),
    );
    return {
      text: result?.message?.content ?? "",
      truncated: result?.truncatedByLength === true,
    };
  }

  /** Build the deps object for LLM caller module */
  /** P0-1：会话级 deps 缓存——deps 字段均为 this.* 引用（闭包捕获 this），会话内 10~30 轮工具循环内容不变，命中缓存直接复用 */
  private _llmDepsCache: LLMCallerDeps | undefined;
  private getLLMCallerDeps(sessionId?: string): LLMCallerDeps {
    if (this._llmDepsCache) return this._llmDepsCache;
    // 仅在新建 deps 时清理过期缓存（cleanToolCache 有 P0-1a TTL 降频）
    this.cleanToolCache();
    const deps: LLMCallerDeps = {
      config: this.config,
      providers: this.providers,
      persona: this.persona,
      registeredTools: this.registeredTools,
      conversationHistory: this.conversationHistory,
      maxHistoryLength: this.maxHistoryLength,
      providerStats: this.providerStats,
      pluginManager: this.pluginManager,
      registry: this.registry,
      sessionManager: this.sessionManager,
      pendingOperations: this.pendingOperations,
      pendingApprovalCommands: this.pendingApprovalCommands,
      toolResultCache: this.toolResultCache,
      sessionDataDir: this.sessionDataDir,
      // 磁盘文件核验用它把回复中声称的相对路径解析到工作区根目录下验证存在性
      workspacePath: this.workspacePath,
      sessionPersistenceEnabled: this.sessionPersistenceEnabled,
      autoCompactionEnabled: this.autoCompactionEnabled,
      compactionTokenThreshold: this.effectiveCompactionTokenThreshold(),
      idleCompactAfterSeconds: this.idleCompactAfterSeconds,
      idleCompactionTracker: this.idleCompactionTracker,
      // R11 GAP-23：todo 压缩后重注入（见 setTodoSnapshotProvider）
      todoSnapshotProvider: (sid: string) => this.todoSnapshotProvider?.(sid) ?? null,
      compactionManager: this.compactionManager,
      lifecycleManager: this.lifecycleManager,
      memoryHub: this.memoryHub,
      recordProviderSuccess: (id: string, latencyMs?: number) => this.recordProviderSuccess(id, latencyMs),
      recordProviderFailure: (id: string, error: string, errorType?: string) => this.recordProviderFailure(id, error, errorType ?? "UNKNOWN"),
      getEventLedger: () => this.getEventLedger(),
      // ★ P0-5：buildSkillsPromptForRun 不再经 deps 传给 llm-caller——skills 段
      // 现在由 executor 构建为 skillsMessage 独立消息传入（见 chat() 中构建处），
      // 不再拼进 stableSystemPrompt / CE frozen 段。
      executionCheckpointStore: this.executionCheckpointStore,
      humanApprovalManager: this.humanApprovalManager ?? undefined,
      // P3：审批连续拒绝熔断（HITL 预检 + 工具级 requiresPermission 分支）
      approvalDenialBreaker: this.denialBreaker,
      resetApprovalDenials: (sid: string) => { this.denialBreaker.recordApproval(sid); },
      recordToolTrace: (sessionId: string, toolName: string, params: Record<string, unknown>, result: unknown, success: boolean, duration: number, error?: string) => this.recordToolTrace(sessionId, toolName, params, result, success, duration, error),
      checkAndReflect: (sessionId: string) => this.checkAndReflect(sessionId),
      updatePlanStep: (sessionId: string, stepId: string, update: { status: string; result?: string; error?: string }) => this.updatePlanStep(sessionId, stepId, update),
      checkInputGuardrail: this.guardrailsManager ? (input: string) => this.guardrailsManager!.checkInput(input) : undefined,
      checkOutputGuardrail: this.guardrailsManager ? (output: string) => this.guardrailsManager!.checkOutput(output) : undefined,
      checkToolGuardrail: this.guardrailsManager ? (toolName: string, args: Record<string, unknown>) => this.guardrailsManager!.checkToolCall(toolName, args) : undefined,
      observability: this.observability ?? undefined,
      // ★ P0-1 副作用修复（2026-11-06）：deps 被会话级缓存复用时，外部不能
      //   把构建时刻的 traceId 写死进缓存——传函数，调用点按入参 sessionId
      //   每次动态解析（llm-caller 侧已适配，见其 resolveTraceId）。
      currentTraceId: (sid: string) => this._currentTraceIds.get(sid),
      // R23K：会话 → agentId 动态解析（与 currentTraceId 同一「按入参解析、不钉死
      // 在缓存构建时刻」纪律）。llm-caller 的 assistant 轮持久化 / 插件钩子 context
      // 据此归属到真实 agent 会话树（此前硬编码 "default"）。
      agentIdForSession: (sid: string) => this._currentAgentBySession.get(sid) ?? "default",
      // ★ R28：agent 工具策略接线。AgentRouter.getEffectiveToolPolicy（per-agent
      // allow/denylist）+ ToolPolicyManager.canUseTool（命名策略）合成为单一谓词，
      // tools[] 装配与 handler 执行共用；注册表未装配时保持旧行为（全放行）。
      isToolAllowedForAgent: (agentId: string, toolName: string) => {
        const router = this.registry.resolveService<{
          getEffectiveToolPolicy?(id: string): AgentToolPolicy;
        }>("agentRouter");
        const manager = this.registry.resolveService<ToolPolicyManager>("toolPolicyManager");
        const agentPolicy = router?.getEffectiveToolPolicy?.(agentId);
        if (manager) return manager.canUseTool(agentId, toolName, agentPolicy);
        if (!agentPolicy) return true;
        return agentPolicy.mode === "denylist"
          ? !agentPolicy.tools.includes(toolName)
          : agentPolicy.tools.includes("*") || agentPolicy.tools.includes(toolName);
      },
      recordStaleContext: this.staleContextManager ? (sessionId: string, toolName: string) => this.staleContextManager!.recordToolResult(sessionId, toolName) : undefined,
      getSteerMessage: this.steerManager ? (sessionId: string) => this.steerManager!.formatSteerMessage(sessionId) : undefined,
      semanticIntentClassifier: this.semanticQuickReply,
      tokenUsageTracker: this.tokenUsageTracker ?? undefined,
      checkFnEvaluator: (fn: () => boolean) => this.evaluateCheckFn(fn),
      // P0-2：会话级工具组单调并集存储，buildOpenAITools 回写、下一轮复用
      toolGroupStore: this.sessionToolGroups,
      // P0-4：运行时缓存稳定性分析器
      promptCacheStability: this.promptCacheStability ?? undefined,
      // P0-5：真实 cache 命中追踪器
      cacheTracer: this.cacheTracer ?? undefined,
    };
    this._llmDepsCache = deps;
    return deps;
  }

  /** Build the deps object for permission handler module */
  private _permissionHandlerDeps(): PermissionHandlerDeps {
    return {
      pendingOperations: this.pendingOperations,
      registeredTools: this.registeredTools,
      registry: this.registry,
      eventBus: this.eventBus,
      getEventLedger: () => this.getEventLedger(),
    };
  }

  /** Build the deps object for email handler module */
  private _emailHandlerDeps(): EmailHandlerDeps {
    return {
      registeredTools: this.registeredTools,
      registry: this.registry,
    };
  }

  /** Build the deps object for config query module */
  private _configQueryDeps(): ConfigQueryDeps {
    return {
      providers: this.providers,
      registeredTools: this.registeredTools,
      persona: this.persona,
      maxHistoryLength: this.maxHistoryLength,
      autoCompactionEnabled: this.autoCompactionEnabled,
      compactionTokenThreshold: this.compactionTokenThreshold,
      memoryHub: this.memoryHub,
    };
  }

  /** Build the deps object for DAG execution module */
  private getDAGExecutionDeps(): DAGExecutionDeps {
    return {
      registeredTools: this.registeredTools,
      config: this.config,
      providers: this.providers,
      eventBus: this.eventBus,
      registry: this.registry,
      estimateTokenCount: (text: string) => this.estimateTokenCount(text),
    };
  }

  private async onPermissionApproved(requestId: string): Promise<void> {
    await onPermissionApprovedFn(this._permissionHandlerDeps(), requestId);
  }

  /**
   * 权限批准快速通道：直接重新执行被阻塞的工具，不经过 LLM
   * 返回工具执行结果，由调用方直接反馈给用户
   */
  async approveAndExecute(requestId: string, addToWhitelist: boolean = true): Promise<{ success: boolean; reply: string; toolName?: string }> {
    return approveAndExecuteFn(this._permissionHandlerDeps(), requestId, addToWhitelist);
  }

  /**
   * 权限拒绝快速通道：清理 pending 状态，返回拒绝确认
   */
  rejectPermission(requestId: string): { success: boolean; reply: string } {
    return rejectPermissionFn(this._permissionHandlerDeps(), requestId);
  }

  /**
   * Detect email credentials in user input and auto-configure email account
   * Supported patterns:
   * - "xxx@163.com 密码是：xxxxx"
   * - "xxx@gmail.com password: xxxxx"
   * - "邮箱地址: xxx@xxx.com, 密码: xxxxx"
   * - "邮箱账号xxx@163.com 授权码：xxxxx"
   */
  private async detectAndConfigureEmailAccount(message: string): Promise<{ reply: string; tokensUsed: number; duration: number; permissionRequests: Array<{ id: string; operation: string; description: string; target: string }>; toolsExecuted: boolean } | null> {
    return detectAndConfigureEmailAccountFn(this._emailHandlerDeps(), message);
  }

  /**
   * Handle email inbox operations: list emails, summarize, analyze
   * This is called when the task classifier detects email_handling intent
   */
  private async handleEmailOperation(message: string): Promise<{ reply: string; tokensUsed: number; duration: number; permissionRequests: Array<{ id: string; operation: string; description: string; target: string }>; toolsExecuted: boolean } | null> {
    return handleEmailOperationFn(this._emailHandlerDeps(), message);
  }

  configure(config: Partial<ModelConfig>): void {
    this.config = { ...this.config, ...config };
    // P0-1：config 变更使 deps 缓存失效
    this._llmDepsCache = undefined;
  }

  configureProviders(providers: ProviderConfig[]): void {
    this.providers = providers
      .filter((p) => p.enabled)
      .sort((a, b) => a.order - b.order);
    // P0-1：providers 变更使 deps 缓存失效
    this._llmDepsCache = undefined;

    // 初始化或保留统计数据
    for (const provider of this.providers) {
      if (!this.providerStats.has(provider.id)) {
        this.providerStats.set(provider.id, {
          successCount: 0,
          failureCount: 0,
        });
      }
    }
  }

  getProviders(): ProviderConfig[] {
    return this.providers.map(provider => {
      const stats = this.providerStats.get(provider.id) || { successCount: 0, failureCount: 0 };
      return {
        ...provider,
        successCount: stats.successCount,
        failureCount: stats.failureCount,
        lastError: stats.lastError,
        lastErrorType: stats.lastErrorType,
      };
    });
  }

  /**
   * 注册工具。
   *
   * P2 插件准入护栏：核心工具注册完成后调用 `sealCoreToolSet()` 快照工具名。
   * 之后非 `core` 来源（plugin/extension/mcp）撞名核心工具默认拒绝，避免
   * 插件静默替换 `execute_code`/`shell_exec`/`file_write` 等。封存前的注册
   * （内置工具、内置插件）天然豁免；非核心之间同名仍允许覆盖（MCP 重连会
   * 重复注册同一批工具），仅告警。
   */
  registerTool(
    name: string,
    definition: ToolDefinition,
    handler: (params: Record<string, unknown>) => Promise<unknown>,
    checkFn?: () => boolean,
    dynamicSchemaOverrides?: () => Partial<ToolDefinition>,
    source: ToolSource = "core",
  ): void {
    const existing = this.registeredTools.get(name);
    if (existing) {
      const overridesSealedCore = source !== "core" && this.coreToolSnapshot?.has(name) === true;
      if (overridesSealedCore && !this.allowCoreToolOverride) {
        asyncErr(
          `[AgentModelExecutor] Refused ${source} tool "${name}": overriding a core tool is disabled ` +
          `(set EVOCLAW_ALLOW_CORE_TOOL_OVERRIDE=1 only if you trust the source).\n`,
        );
        return;
      }
      asyncErr(
        `[AgentModelExecutor] Warning: tool "${name}" is already registered and will be overwritten by ${source}.\n`,
      );
    }
    this.registeredTools.set(name, { definition, handler, checkFn, dynamicSchemaOverrides, source });
    // P0-1：工具表变更使 deps 缓存失效（deps 内闭包在下次重建时读取最新状态）
    this._llmDepsCache = undefined;
  }

  /**
   * 封存核心工具集：快照当前已注册工具名（P2）。
   * 服务器应在全部内置工具注册完成后、加载插件/扩展/MCP 之前调用。
   * @returns 快照中的工具数量
   */
  sealCoreToolSet(): number {
    this.coreToolSnapshot = new Set(this.registeredTools.keys());
    return this.coreToolSnapshot.size;
  }

  /** 核心工具集是否已封存（测试/诊断用） */
  isCoreToolSetSealed(): boolean {
    return this.coreToolSnapshot !== null;
  }

  /** 工具注册来源（诊断用；未注册返回 undefined） */
  getToolSource(name: string): ToolSource | undefined {
    return this.registeredTools.get(name)?.source;
  }

  /**
   * 按名称执行已注册的工具。供 workflow（batch / execute）等外部调用方使用，
   * 避免直接访问内部 registeredTools Map。
   *
   * ⚠️ **安全警告：本方法直接调用 handler，不经过 humanApprovalManager 审批门禁。**
   * 审批逻辑位于 llm-caller 的 executeSingleToolCall 中、entry.handler 之前；
   * 走这里等于跳过审批。
   *
   * 真实事故：skill_manage 曾用它把「被误当成技能的工具名」自动转发到真工具，
   * 结果 git / shell_exec 等 high风险工具可以借 skill_manage 逃掉人工确认。
   * 该转发已改为「只指引、不执行」。**新增调用方前请自行确认审批是否已在上游完成**，
   * 绝不要把它当成"少一轮往返"的快捷通道。
   */
  async executeToolByName(name: string, params: Record<string, unknown>): Promise<unknown> {
    // 与 llm-caller 主循环同源的旧名/别名修复（hermes turn_tool_validation 语义）：
    // 脚本侧 tools.call() / 扩展转发可能沿用历史工具名。
    const resolvedName = resolveRegisteredToolName(
      name,
      (candidate) => this.registeredTools.has(candidate),
    );
    const entry = this.registeredTools.get(resolvedName);
    if (!entry) {
      throw new Error(`Tool not found or not executable: ${name}`);
    }
    // 与 llm-caller 主循环同源的 action 归一化（v10 Task 6）：脚本侧
    // tools.call()/扩展转发同样可能传入被模型写坏的 action 取值。
    // 旧名（write_file/file_edit…）改名后还要补齐隐含 action（v26 T7）。
    const aliased = applyImpliedToolAction(name, resolvedName, params);
    const normalized = normalizeToolActionArg(entry.definition, aliased);
    return await entry.handler(normalized.args);
  }

  /**
   * 判断指定名称的工具是否已注册。
   * 供 skill_manage 等工具识别「模型把内置工具误当成技能调用」的情况。
   */
  hasTool(name: string): boolean {
    return this.registeredTools.has(name);
  }

  /**
   * 列出全部已注册工具名。
   * 供 skill_manage 在「安装外部技能之前」确认内置工具是否已覆盖该能力。
   */
  listToolNames(): string[] {
    return Array.from(this.registeredTools.keys());
  }

  unregisterTool(name: string): void {
    const entry = this.registeredTools.get(name);
    if (entry?.checkFn) {
      // 清理 checkFn 缓存，避免内存泄漏（旧 fn 引用残留）
      this.checkFnCache.delete(entry.checkFn);
    }
    this.registeredTools.delete(name);
    // P0-1：工具表变更使 deps 缓存失效
    this._llmDepsCache = undefined;
  }

  /**
   * 评估工具的 check_fn，带 TTL 缓存。
   * 异常视为"不可用"（fail-safe），与 hermes-agent 行为一致。
   */
  private evaluateCheckFn(fn: () => boolean): boolean {
    const now = Date.now();
    const cached = this.checkFnCache.get(fn);
    if (cached && now - cached.timestamp < AgentModelExecutor.CHECK_FN_TTL_MS) {
      return cached.result;
    }
    let result: boolean;
    try {
      result = !!fn();
    } catch {
      result = false;
    }
    this.checkFnCache.set(fn, { timestamp: now, result });
    return result;
  }

  /**
   * 清空 check_fn 缓存。在配置变更（如环境变量更新）后调用，
   * 让下一次工具列表构建时重新探测服务可用性。
   */
  invalidateCheckFnCache(): void {
    this.checkFnCache.clear();
  }

  configurePersona(persona: Partial<PersonaConfig>): void {
    this.persona = { ...DEFAULT_PERSONA, ...persona };
  }

  getPersona(): PersonaConfig {
    return { ...this.persona };
  }

  /**
   * 记录 Provider 成功调用
   */
  private recordProviderSuccess(providerId: string, latencyMs?: number): void {
    const stats = this.providerStats.get(providerId) || { successCount: 0, failureCount: 0 };
    stats.successCount += 1;
    this.providerStats.set(providerId, stats);
    // R11 P0：转发 failover manager（记账镜像；未注入则零开销）
    if (this.failoverManager) {
      try { this.failoverManager.recordSuccess(providerId, latencyMs ?? 0); } catch { /* 尽力而为 */ }
    }
  }

  /**
   * 记录 Provider 失败调用
   */
  private recordProviderFailure(providerId: string, errorMessage: string, errorType: string): void {
    const stats = this.providerStats.get(providerId) || { successCount: 0, failureCount: 0 };
    stats.failureCount += 1;
    stats.lastError = errorMessage;
    stats.lastErrorType = errorType;
    this.providerStats.set(providerId, stats);
    // R11 P0：转发 failover manager（记账镜像；未注入则零开销）
    if (this.failoverManager) {
      try { this.failoverManager.recordFailure(providerId, `${errorType}: ${errorMessage}`); } catch { /* 尽力而为 */ }
    }
  }

  buildSystemPrompt(promptMode?: PromptMode, context?: { skillsPrompt?: string; workspacePath?: string; bootstrapFiles?: Array<{ path: string; content: string }>; channel?: string; sessionId?: string }): string {
    const toolNames = Array.from(this.registeredTools.keys());
    const mode = promptMode || "full";

    // Inject bootstrap context (AGENTS.md, SOUL.md, IDENTITY.md, etc.) at the top
    // ★ P0-9：按 sessionId 缓存 bootstrap 前缀，避免逐轮重读磁盘导致冻结字节漂移。
    let bootstrapPrefix = "";
    if (this.bootstrapManager) {
      try {
        const sessionId = context?.sessionId;
        if (sessionId) {
          const cached = this._bootstrapPrefixBySession.get(sessionId);
          if (cached !== undefined) {
            bootstrapPrefix = cached;
          } else {
            const ctx = this.bootstrapManager.getContext();
            bootstrapPrefix = this.bootstrapManager.buildSystemPromptInjection(ctx);
            this._bootstrapPrefixBySession.set(sessionId, bootstrapPrefix);
          }
        } else {
          // 无 sessionId（外部直接调用）：每次重读（不缓存）
          const ctx = this.bootstrapManager.getContext();
          bootstrapPrefix = this.bootstrapManager.buildSystemPromptInjection(ctx);
        }
        if (bootstrapPrefix.trim()) {
          bootstrapPrefix += "\n\n---\n\n";
        }
      } catch (err) {
        asyncErr(`[AgentModelExecutor] Failed to load bootstrap context: ${err}\n`);
      }
    }

    const skillNames = this.getCachedSkillNames();
    const skillsPrompt = context?.skillsPrompt ||
      (this.registeredTools.size > 0
        ? buildCompactSkillsPrompt(
            Array.from(this.registeredTools.entries())
              .filter(([_, t]) => t.definition.description.includes("skill") || skillNames.has(t.definition.name))
              .map(([name, t]) => ({
                name,
                description: t.definition.description,
                location: `tool://${name}`,
              }))
          )
        : undefined);

    const workspacePath = context?.workspacePath || this.workspacePath;
    const effectiveBootstrapFiles = context?.bootstrapFiles !== undefined ? context.bootstrapFiles : this.bootstrapFiles;

    return bootstrapPrefix + buildAgentSystemPrompt({
      promptMode: mode,
      personaName: this.persona.name,
      personaTitle: this.persona.title,
      masterTerm: this.persona.masterTerm,
      personaTone: this.persona.tone,
      registeredToolNames: toolNames,
      skillsPrompt,
      workspacePath,
      userTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
      timeFormat: "24",
      hostInfo: {
        os: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
      },
      repoRoot: workspacePath,
      bootstrapFiles: effectiveBootstrapFiles.length > 0 ? effectiveBootstrapFiles : undefined,
      channel: context?.channel,
      thinkingLevel: this.thinkingLevel,
    });
  }

  private async isSkillTool(name: string): Promise<boolean> {
    const skillManager = this.registry?.resolveService<{ listSkills(): Promise<Array<{ name: string }>> }>("skillManager");
    if (skillManager) {
      const skills = await skillManager.listSkills();
      return Array.isArray(skills) && skills.some((s) => s.name === name);
    }
    return false;
  }

  private getCachedSkillNames(): Set<string> {
    return this._cachedSkillNames;
  }

  /**
   * ★ P0-9 缓存稳定化：在 buildSystemPrompt 之前预填充 _cachedSkillNames。
   * 旧实现 _cachedSkillNames 初始为空 → 首轮 buildSystemPrompt 用空集合过滤
   * skills（只匹配 description.includes("skill")）→ 次轮起匹配名称 → frozen
   * 字节不同 → 每会话一次性 frozen miss。现首轮前预填，消除漂移。
   */
  private async prewarmSkillNames(): Promise<void> {
    if (this._cachedSkillNames.size > 0) return;
    const skillManager = this.registry?.resolveService<{ listSkills(): Promise<Array<{ name: string }>> }>("skillManager");
    if (skillManager) {
      try {
        const installed = await skillManager.listSkills();
        if (Array.isArray(installed)) {
          this._cachedSkillNames = new Set(installed.map((s) => s.name));
        }
      } catch { /* best-effort */ }
    }
  }

  async buildSkillsPromptForRun(allowedSkillNames?: string[], message?: string, sessionId?: string): Promise<string> {
    const skills: Array<{ id: string; name: string; description: string; location: string }> = [];
    const skillManager = this.registry?.resolveService<{ listSkills(): Promise<Array<{ id: string; name: string; description: string; installPath: string }>> }>("skillManager");
    if (skillManager) {
      const installed = await skillManager.listSkills();
      if (Array.isArray(installed)) {
        this._cachedSkillNames = new Set(installed.map((s) => s.name));
        const allowSet = allowedSkillNames && allowedSkillNames.length > 0 ? new Set(allowedSkillNames) : null;
        for (const s of installed) {
          // P1-1 Bot Mode：allowedSkills 白名单过滤（null = 不过滤，全量可见，向后兼容）
          if (allowSet && !allowSet.has(s.name)) continue;
          skills.push({
            id: s.id || s.name,
            name: s.name,
            description: s.description || `Execute ${s.name} skill`,
            location: s.installPath || `skills/${s.name}/SKILL.md`,
          });
        }
      }
    }

    // ★ P0-5（skill 按需加载）：已安装 skill > 阈值时，只注入**相关性选中**的
    // skill 元数据（top-K 相关 + 最近使用 top-3，上限 ~12），而非全量。
    // 300 skill 全量元数据 ≈ 15-25K tokens/请求；选中后 ≈ 600-1200 tokens。
    // 选择结果按 sessionId 粘性缓存（_skillSelectionBySession），仅在
    // skill 集合变化 / 话题切换时重算——重算只击穿 sys_skills 消息之后的
    // 缓存前缀，frozen + history 不受影响。
    let selected = skills;
    if (
      skills.length > AgentModelExecutor.SKILL_SELECTION_THRESHOLD &&
      message && sessionId
    ) {
      const selection = this.selectSkillsForSession(skills, message, sessionId);
      selected = skills.filter((s) => selection.names.includes(s.name));
      // 记录本轮实际注入的技能（供录制 traj + 后置分析逐条判定）。
      this._injectedSkillsBySession.set(
        sessionId,
        selected.map((s) => ({ skillId: s.id, name: s.name, description: s.description })),
      );
    } else if (sessionId) {
      // 全量注入不属于「按需选择」，避免后置分析逐条判定几十个技能。
      this._injectedSkillsBySession.delete(sessionId);
    }

    // P0-4 缓存稳定化（2026-10-26）：按内容哈希记忆化渲染后的 skills prompt。
    // skills 列表由调用方 listSkills 取得（见上方 resolveService 调用），本层
    // 缓存并不省掉那次异步调用，只保证「同一技能集合 → 逐字节相同的 prompt
    // 字符串」，避免重渲染产生的微小差异击穿 skills 消息之后的缓存前缀。
    // ★ P0-5：按需选择时哈希基于**选中子集**（selection.names 排序后拼接），
    // 会话粘性下逐轮字节稳定；跨会话不同选择 → 缓存 miss → 重建（廉价）。
    const hash = selected.length > 0
      ? selected.map(s => `${s.name}:${s.description}:${s.location}`).join("|")
      : "";
    const allowKey = allowedSkillNames ? allowedSkillNames.slice().sort().join(",") : "";
    const cacheKey = `${hash}::${allowKey}`;

    if (this._cachedSkillsPrompt !== null && this._cachedSkillsPromptHash === cacheKey) {
      return this._cachedSkillsPrompt;
    }

    const prompt = buildCompactSkillsPrompt(selected);
    this._cachedSkillsPrompt = prompt;
    this._cachedSkillsPromptHash = cacheKey;
    return prompt;
  }

  /**
   * ★ P0-5：skill 按需选择——TF-IDF 相关性（SkillIndex.search top-K）+ 最近使用
   * top-3（useCount）合并去重，上限 SKILL_SELECTION_MAX。
   *
   * 会话粘性：选择结果缓存于 _skillSelectionBySession[sessionId]，仅在以下情况重算：
   * 1. 会话首条消息（无缓存）；
   * 2. skill 集合变化（listSkills hash 变化）且新装 skill 命中当前 topic；
   * 3. 话题切换信号：当前消息 top-1 命中不在已选集合且 relevanceScore ≥ 阈值。
   *
   * 无 SkillIndex（未接线）时安全兜底为全量（不过滤）。
   */
  private selectSkillsForSession(
    skills: Array<{ name: string; description: string; location: string }>,
    message: string,
    sessionId: string,
  ): { names: string[]; topicHash: string; skillSetHash: string } {
    const skillSetHash = skills.map(s => `${s.name}:${s.description}`).join("|");
    const cached = this._skillSelectionBySession.get(sessionId);
    const skillIndex = this.registry?.resolveService<{
      search(query: string, limit?: number): Array<{ entry: { name: string }; relevanceScore: number }>;
      getAll(): Array<{ name: string; useCount: number; lastUsedAt: number | null }>;
    }>("skillIndex");

    if (!skillIndex) {
      // 安全兜底：无索引 → 全量（不过滤）
      return { names: skills.map((s) => s.name), topicHash: "", skillSetHash };
    }

    // 搜索查询截断到前 500 字符：相关性信号在开头，且限制 TF-IDF 扫描成本
    const query = message.slice(0, 500);
    const results = skillIndex.search(query, AgentModelExecutor.SKILL_SELECTION_TOP_K + AgentModelExecutor.SKILL_SELECTION_RECENT);
    const top1 = results[0];
    const topicHash = top1 ? top1.entry.name : "";

    // ── 会话粘性：可复用则直接返回 ──
    if (cached) {
      // 条件 3：话题切换信号——top-1 命中不在已选集合且 relevanceScore ≥ 阈值
      const topicSwitched =
        !!top1 &&
        cached.topicHash !== topicHash &&
        top1.relevanceScore >= AgentModelExecutor.SKILL_TOPIC_SWITCH_SCORE &&
        !cached.names.includes(top1.entry.name);

      if (!topicSwitched) {
        if (cached.skillSetHash === skillSetHash) {
          // 集合未变 → 完全复用
          return { names: cached.names, topicHash: cached.topicHash, skillSetHash };
        }
        // 条件 2：skill 集合变化——仅当新装 skill 命中当前 topic 时重算，
        // 否则沿用旧选择（更新 skillSetHash 避免逐轮重算）。
        const skillNames = new Set(skills.map((s) => s.name));
        const hasNewHit = results.some(
          (r) => !cached.names.includes(r.entry.name) && skillNames.has(r.entry.name) &&
            r.relevanceScore >= AgentModelExecutor.SKILL_TOPIC_SWITCH_SCORE,
        );
        if (!hasNewHit) {
          const entry = { ...cached, skillSetHash };
          this._skillSelectionBySession.set(sessionId, entry);
          return entry;
        }
      }
    }

    // ── 重算：top-K 相关性 + 最近使用 top-3 合并去重，上限 MAX ──
    // 质量过滤（对标 OpenSpace quality-filtered selection）：仅在新选/话题切换时
    // 生效，不主动打破会话粘性（粘性复用保持逐字节稳定，避免缓存击穿）。
    const isLow = (name: string): boolean => {
      try {
        return this.skillQualityProvider?.isLowQuality(name) === true;
      } catch {
        return false;
      }
    };
    const relevance = results
      .slice(0, AgentModelExecutor.SKILL_SELECTION_TOP_K)
      .map((r) => r.entry.name);
    const filteredRelevance = relevance.filter((name) => !isLow(name));
    const byRelevance = filteredRelevance.length > 0 ? filteredRelevance : relevance;
    const recent = skillIndex
      .getAll()
      .slice()
      .sort((a, b) => (b.useCount || 0) - (a.useCount || 0) || (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))
      .slice(0, AgentModelExecutor.SKILL_SELECTION_RECENT)
      .map((e) => e.name);
    const filteredRecent = recent.filter((name) => !isLow(name));
    const byRecent = filteredRecent.length > 0 ? filteredRecent : recent;
    const names = [...new Set([...byRelevance, ...byRecent])].slice(0, AgentModelExecutor.SKILL_SELECTION_MAX);

    const entry = { names, topicHash, skillSetHash };
    this._skillSelectionBySession.set(sessionId, entry);
    return entry;
  }

  /**
   * 注册任务结束后置分析钩子。钩子异步执行且永不阻塞回复；内部异常由
   * 调用方（evolution 协调器）吞掉。传 undefined 取消。
   */
  setPostRunAnalysisHook(hook?: PostRunAnalysisHook): void {
    this.postRunAnalysisHook = hook;
  }

  /** 注入技能质量提示（低质技能在新选时降权/剔除）。 */
  setSkillQualityProvider(provider?: SkillQualityHintProvider): void {
    this.skillQualityProvider = provider;
  }

  /** 本轮实际注入 prompt 的技能（按需选择子集）。 */
  getInjectedSkills(sessionId: string): InjectedSkillRef[] {
    return this._injectedSkillsBySession.get(sessionId) ?? [];
  }

  getInjectedSkillNames(sessionId: string): string[] {
    return this.getInjectedSkills(sessionId).map((s) => s.name);
  }

  /**
   * P1-1 Bot Mode：注册某 agent 的 skills 白名单（透传自 AgentConfig.allowedSkills）。
   * 下一轮该 agent 会话的 skills prompt 构建将按此白名单过滤；传 undefined 清除限制。
   */
  setAgentSkillFilter(agentId: string, allowedSkills?: string[]): void {
    if (allowedSkills === undefined || allowedSkills.length === 0) {
      this._agentSkillFilters.delete(agentId);
    } else {
      this._agentSkillFilters.set(agentId, allowedSkills);
    }
  }

  getGreeting(): string | null {
    if (this.greeted) return null;
    this.greeted = true;

    return this.persona.introduction || [
      `您好${this.persona.masterTerm}！我是 ${this.persona.name}，${this.persona.title} 🧬`,
      ``,
      `很高兴为您服务！我可以帮您：`,
      ``,
      `✨ 日常对话与问答`,
      `🛠️ 运行 Skills 技能`,
      `🚀 编排复杂任务`,
      `🔬 自我学习与进化`,
      `📡 多平台消息对接`,
      ``,
      `有什么需要，随时吩咐我！`,
    ].join("\n");
  }

  hasBeenGreeted(): boolean {
    return this.greeted;
  }

  resetGreeting(): void {
    this.greeted = false;
  }

  clearChatHistory(sessionId?: string): void {
    if (sessionId) {
      // P2 接线：会话被清理 = 会话终止信号。派发 session_end（Memory Enhancer
      // 借此把会话洞察落盘）。全局清理（无 sessionId）不逐个派发，避免洪泛。
      this.runSessionEndHook(sessionId, "reset");
      this.conversationHistory.delete(sessionId);
      this.sequentialThinkingHistory.delete(sessionId);
      this.executionTraces.delete(sessionId);
      this.activePlans.delete(sessionId);
      this.iterationBudgets.delete(sessionId);
      this.pendingApprovalCommands.delete(sessionId);
      this.reflectionHistory.delete(sessionId);
      this.activityStreams.delete(sessionId);
      // pendingOperations 按 requestId 索引，需遍历清理该会话的条目
      for (const [key, val] of this.pendingOperations) {
        if (val.sessionId === sessionId) this.pendingOperations.delete(key);
      }
      // 清理会话级上下文引擎缓存；abort 控制器属于在途轮次生命周期（F5），
      // 不可由 clearChatHistory 直接抹除——否则在途轮次无法 abort 且 isSessionBusy 假空闲。
      // R45：usage anchor 绑定已清历史的指纹，须与 conversationHistory 同步清理
      getUsageAnchorRegistryFn().clear(sessionId);
      this._contextEngineResults.delete(sessionId);
      this.sessionToolGroups.delete(sessionId);
      this._tailMemoryCache.delete(sessionId);
      this._bootstrapPrefixBySession.delete(sessionId);
      this._chainContextBySession.delete(sessionId);
      // R19E：工具层会话资源清理钩子（todo-tools 模块 Map 的 clearTodoStore——
      // 此前全仓零调用，每个碰过的 sessionId 泄漏一个 TodoStore 到进程终身）
      for (const hook of this.sessionCleanupHooks) {
        try { hook(sessionId); } catch { /* 单个钩子失败不影响其余清理 */ }
      }
    } else {
      this.conversationHistory.clear();
      this.sequentialThinkingHistory.clear();
      this.executionTraces.clear();
      this.activePlans.clear();
      this.iterationBudgets.clear();
      this.pendingApprovalCommands.clear();
      this.pendingOperations.clear();
      this.reflectionHistory.clear();
      this.activityStreams.clear();
      // 全局清理：上下文引擎缓存一并清空；abort 控制器留给在途轮次自行清理（F5）
      for (const sid of this.conversationHistory.keys()) {
        getUsageAnchorRegistryFn().clear(sid);
      }
      this._contextEngineResults.clear();
      this.sessionToolGroups.clear();
      this._bootstrapPrefixBySession.clear();
      this._chainContextBySession.clear();
    }
  }

  getChatHistory(sessionId: string): Array<{ role: string; content: string | null }> {
    const history = this.conversationHistory.get(sessionId) || [];
    return history.map((h) => ({ role: h.role, content: h.content }));
  }

  getRegisteredTools(): ToolDefinition[] {
    return Array.from(this.registeredTools.values()).map((t) => t.definition);
  }

  /**
   * 工具当前是否可用：注册存在且 checkFn 通过（异常按不可用处理）。
   * 供 execute_code programmatic 的硬 allowlist 与「本会话启用工具」取交集
   * （Hermes `code_execution_tool._sandbox_tools_for` 语义）。
   */
  isToolEnabled(name: string): boolean {
    const entry = this.registeredTools.get(name);
    if (!entry) return false;
    if (!entry.checkFn) return true;
    return this.evaluateCheckFn(entry.checkFn);
  }

  /** Backward-compatible static delegates for extracted text-processor functions */
  static stripWebNoise(input: string): string {
    return stripWebNoiseImpl(input);
  }

  static collapseNewlines(text: string): string {
    return collapseNewlinesImpl(text);
  }

  async generateBriefUnderstanding(userMessage: string): Promise<string> {
    const deps: BriefUnderstandingDeps = {
      providers: this.providers,
      persona: this.persona,
      recordProviderSuccess: (id: string, latencyMs?: number) => this.recordProviderSuccess(id, latencyMs),
      recordProviderFailure: (id: string, error: string, errorType?: string) => this.recordProviderFailure(id, error, errorType ?? "UNKNOWN"),
    };
    return generateBriefUnderstandingFn(deps, userMessage);
  }

  async chat(
    message: string,
    context?: Record<string, unknown>,
    onProgress?: AgentProgressCallback
  ): Promise<{ reply: string; tokensUsed: number; contextTokens?: number; contextTokensEstimated?: boolean; contextLimit?: number; contextLimitSource?: "user" | "provider" | "catalog" | "fallback"; duration: number; permissionRequests: Array<{ id: string; operation: string; description: string; target: string }>; toolsExecuted: boolean; files?: Array<{ path: string; size: number; downloadUrl: string }>; durableTaskId?: string; toolCallsAttempted?: number; toolCallsRefused?: number; toolCallsRefusedNames?: string[] }> {
    const startTime = Date.now();
    const sessionId = (context?.sessionId as string) || "default";
    const pendingPermissions: Array<{ id: string; operation: string; description: string; target: string }> = [];
    const agentId = (context?.agentId as string) || "default";
    const channel = (context?.channel as string) || "web-ui";
    const peerId = (context?.peerId as string) || "user";

    // ── 若当前有「后台续跑中」的任务，且用户发来新消息：先把后台任务 parked 为可恢复态，
    //    再让新消息接管（用户指令优先，但长任务进度不丢失）。 ──
    const isResumeCall = !!(context?.resume);
    const prevTaskId = isResumeCall ? undefined : this.activeTaskBySession.get(sessionId);
    if (prevTaskId) {
      this.durableRunner.pause(prevTaskId);
      this.activeTaskBySession.delete(sessionId);
    }

    // ── 超长任务专用指令 ──
    const slashResult = this.handleDurableSlashCommand(message, sessionId, channel);
    if (slashResult) return slashResult;

    // ── 中断同 session 的旧任务，防止新请求与旧任务并发导致状态混乱 ──
    this.abortSession(sessionId);

    // Resolve TracingService for OpenTelemetry span creation
    const observability = this.registry?.resolveService?.("observability") as any;
    const tracing = observability?.getTracingService?.();

    // ── 软超时预算（不再以「请简化请求」失败告终）──
    // hermes 风格：不设「失败式」硬超时。仅当显式配置 chatTimeoutMs > 0 时，
    // 超时 = 存检查点 + 转入后台续跑（后台续跑不受软超时约束，直到真正完成）。
    const chatTimeoutMs = this.config.chatTimeoutMs ?? 0;
    const effectiveTimeoutMs = isResumeCall ? 0 : chatTimeoutMs;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    // 竞速用：软超时触发时 resolve，让 chat() 立即返回 ⏳ checkpoint
    let resolveTimeout: (() => void) | undefined;
    const timeoutPromise = new Promise<void>((resolve) => { resolveTimeout = resolve; });
    // 本轮 chat 的 turn 令牌：暂停意图只归属发起请求时的在飞 turn（显式取消后不再误伤新 turn）。
    const turnHandle = {};
    this.currentTurnToken.set(sessionId, turnHandle);
    const cancelEpochAtStart = this.userCancelEpoch.get(sessionId) ?? 0;
    const cancelledByUser = () =>
      this.userCancelledTurns.has(turnHandle) || (this.userCancelEpoch.get(sessionId) ?? 0) !== cancelEpochAtStart;

    const runChat = async () => {
      if (tracing?.isEnabled()) {
        return tracing.withSpan("agent.chat", async (span: Span) => {
          span.setAttribute("session.id", sessionId);
          span.setAttribute("message.length", message.length);
          span.setAttribute("channel", channel);
          return this.chatInner(message, context, wrappedOnProgress, startTime, sessionId, pendingPermissions, agentId, channel, peerId, tracing, span);
        });
      } else {
        return this.chatInner(message, context, wrappedOnProgress, startTime, sessionId, pendingPermissions, agentId, channel, peerId, null, null);
      }
    };

    // 软预算看门狗：到达预算后「请求暂停」（标记 + 中止在飞 LLM），
    // 主循环在下一轮边界干净停下，再由下方逻辑转入后台续跑。
    if (effectiveTimeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        this.requestDurablePause(sessionId, message, context, turnHandle);
        resolveTimeout?.();
      }, effectiveTimeoutMs);
      // turnHandle 在 runChat 开始前已创建；闭包在计时器触发时才执行，时序安全。
      timeoutHandle?.unref?.();
    }

    // ── Turn 存活看门狗（hermes turn_liveness.py 语义）──
    // 一个 turn 在飞行中**无声卡死**（无错误、无进展）时，软超时可能还没到，
    // 会话却已永不释放。这里启动看门狗：每次有进展（onProgress）就 touch，
    // 超过 timeoutMs 无进展时报告停滞（不硬取消——对齐 hermes
    // 「已恢复的 turn 绝不会被硬取消」，只通知，由 durable pause 接管）。
    const liveness = getTurnLivenessWatchdog();
    const wrappedOnProgress = onProgress
      ? (event: Parameters<NonNullable<typeof onProgress>>[0]) => {
          liveness.touch(sessionId);
          return onProgress(event);
        }
      : onProgress;
    liveness.start(sessionId, (event) => {
      const waitedMin = Math.round(event.waitedMs / 60_000);
      wrappedOnProgress?.({
        type: "status",
        phase: "thinking",
        detail: `任务仍在进行中，已等待 ${waitedMin} 分钟无进展——可能是遇到复杂操作或临时卡死，我会继续等待。`,
        progress: 50,
      });
    });

    try {
      // 竞速：runChat vs 软超时。超时先到则立即返回 ⏳ checkpoint，
      // 不再等待 runChat() 完成——provider 可能不支持 abort，LLM 调用
      // 会一直跑到自然结束（实测 3.7M tokens / >500s），远超客户端超时。
      const runPromise = runChat();
      // 防止 runChat 在后台继续运行后抛出 unhandled rejection
      runPromise.catch(() => { /* swallowed — durable resume handles completion */ });

      const raceResult = await Promise.race([
        runPromise.then(r => ({ type: 'result' as const, value: r })),
        timeoutPromise.then(() => ({ type: 'timeout' as const })),
      ]);

      if (raceResult.type === 'timeout') {
        this.durablePauseRequested.delete(sessionId);
        if (cancelledByUser()) {
          return this.buildEarlyResult(sessionId, "⏹ 已取消当前任务。", channel);
        }
        return this.enterDurablePause(sessionId, message, context, null, wrappedOnProgress, startTime, channel, peerId);
      }

      const result = raceResult.value;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      // 若本次运行期间被请求暂停（软超时 / 浏览器关闭），转入后台续跑而不是失败。
      // 仅当暂停标志属于本 turn 的 turnHandle 且期间未发生用户显式取消时才消费。
      if (this.durablePauseRequested.get(sessionId) === turnHandle && !isResumeCall) {
        this.durablePauseRequested.delete(sessionId);
        if (cancelledByUser()) return result;
        const pauseResult = this.enterDurablePause(sessionId, message, context, result, wrappedOnProgress, startTime, channel, peerId);
        return pauseResult;
      }
      return result;
    } catch (err) {
      // ★ 2026-10-30 修复：chatInner 在 ABORT 后抛异常时（如后处理 guardrails/
      //   memory/observability 失败），此前异常直接传播到 protocol adapter，
      //   durablePauseRequested 的 ⏳ checkpoint 回复被跳过。此处兜底：
      //   若暂停意图已标记，仍返回 ⏳ checkpoint 回复。
      if (this.durablePauseRequested.get(sessionId) === turnHandle && !isResumeCall) {
        this.durablePauseRequested.delete(sessionId);
        if (cancelledByUser()) throw err;
        return this.enterDurablePause(sessionId, message, context, null, wrappedOnProgress, startTime, channel, peerId);
      }
      throw err;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      liveness.stop(sessionId);
      if (this.currentTurnToken.get(sessionId) === turnHandle) {
        this.currentTurnToken.delete(sessionId);
      }
      // 本 turn 结束时清理只属于它的暂停标志（若已消费则 delete 为无操作）
      if (this.durablePauseRequested.get(sessionId) === turnHandle) {
        this.durablePauseRequested.delete(sessionId);
      }
      this.userCancelledTurns.delete(turnHandle);
    }
  }

  /** Inner implementation of chat() — separated to allow tracing span wrapping */
  private async chatInner(
    message: string,
    context: Record<string, unknown> | undefined,
    onProgress: AgentProgressCallback | undefined,
    startTime: number,
    sessionId: string,
    pendingPermissions: Array<{ id: string; operation: string; description: string; target: string }>,
    agentId: string,
    channel: string,
    peerId: string,
    tracing: any,
    parentSpan: any,
  ): Promise<{ reply: string; tokensUsed: number; contextTokens?: number; contextTokensEstimated?: boolean; contextLimit?: number; contextLimitSource?: "user" | "provider" | "catalog" | "fallback"; duration: number; permissionRequests: Array<{ id: string; operation: string; description: string; target: string }>; toolsExecuted: boolean; files?: Array<{ path: string; size: number; downloadUrl: string }>; durableTaskId?: string; toolCallsAttempted?: number; toolCallsRefused?: number; toolCallsRefusedNames?: string[] }> {

    // Mark session as active for heartbeat pausing
    this.markSessionActive(sessionId);
    // Register a fresh abort controller for this session so callers can
    // invoke abortSession(sessionId) at any time to cancel in-flight LLM
    // fetches and stop the tryCallLLM loop at the next round boundary.
    const controller = this.registerSessionAbortController(sessionId);

    try {
    // P1-1 Bot Mode：注册当前会话的 agentId，供 getLLMCallerDeps 按 agent 过滤 skills prompt
    this._currentAgentBySession.set(sessionId, agentId);

    // Record session start in EventLedger
    const ledger = this.getEventLedger();
    if (ledger) {
      ledger.append("session_start", { channel, peerId }, { agentId, sessionId });
    }

    // ── P2 接线：session_start 插件钩子 ──
    // ★ 2026-11-23：此前零派发点，注册 session_start 的插件（如跨会话记忆
    //   预热）从不触发。此处每轮 chat() 入口触发一次；handler 自行决定是否
    //   只在新会话首轮回执（幂等），执行器不替它判断。
    if (this.pluginManager?.hasHooks("session_start")) {
      this.pluginManager
        .runHooks({
          type: "session_start",
          context: { sessionId, agentId, channel, peerId },
        })
        .catch((err) => asyncErr(`[AgentModelExecutor] session_start hook failed: ${err}\n`));
    }

    // ── Input Pipeline: run through preprocessing stages ──
    // Inspired by OpenClaw's pipeline pattern. The pipeline handles:
    // 1. XSS sanitization
    // 2. System tag sanitization (prevent prompt injection)
    // 3. Length guard
    // 4. Echo detection (prevent self-reply loops)
    // 5. Attachment injection
    // 6. Guardrails input validation
    // 7. Plugin pre-process hooks
    let effectiveMessage = message;
    /** before_agent_start 插件返回的追加 system 上下文（动态尾注入） */
    let pluginAppendSystemContext = "";
    const attachments = context?.attachments as Array<{ name: string; type: string; size: number; data?: string | null }> | undefined;
    
    const inputPipeline = (this as any).inputPipeline as import("./input-pipeline").PipelineRunner | undefined;
    if (inputPipeline) {
      // Use the registered pipeline instance (OpenClaw-style pluggable design)
      // Pass session context via metadata for stages that need it (e.g., echo detection)
      const pipelineContext = {
        message,
        effectiveMessage: message,
        sessionId,
        channel,
        peerId,
        agentId,
        attachments,
        metadata: {
          conversationHistory: this.conversationHistory.get(sessionId) || [],
          guardrailsManager: this.guardrailsManager,
          pluginManager: this.pluginManager,
        },
        shortCircuit: false,
        warnings: [],
      };
      
      const result = await inputPipeline.run(pipelineContext);
      
      // Handle pipeline warnings
      if (result.warnings.length > 0) {
        asyncLog(`[AgentModelExecutor] Input pipeline warnings: ${result.warnings.join("; ")}\n`);
      }
      
      // Handle short-circuit (echo detection, guardrails block, etc.)
      if (result.shortCircuit && result.shortCircuitReply) {
        this.persistEarlyReturn(sessionId, message, result.shortCircuitReply);
        return { reply: result.shortCircuitReply, tokensUsed: 0, contextTokens: 0, duration: Date.now() - startTime, permissionRequests: [], toolsExecuted: false, files: [] };
      }
      
      effectiveMessage = result.effectiveMessage;
      // before_agent_start 插件返回的 appendSystemContext（如 Memory Enhancer
      // 的跨会话恢复）在管线阶段无法落位——此时 system prompt 尚未组装。
      // 暂存到本次调用的局部变量，稍后并入 dynamicSystemTail。
      const pluginAppend = result.metadata.pluginAppendSystemContext;
      if (typeof pluginAppend === "string" && pluginAppend.length > 0) {
        pluginAppendSystemContext = pluginAppend;
      }
    } else {
      // Fallback: inline processing (original behavior)
      // ── Plugin hook: before_agent_start ──
      if (this.pluginManager?.hasHooks("before_agent_start")) {
        const pluginResult = tracing?.isEnabled()
          ? await tracing.withSpan("agent.plugin.before_start", async (s: Span) => {
              s.setAttribute("session.id", sessionId);
              return this.pluginManager!.runHooksMerged({
                type: "before_agent_start",
                context: { sessionId, agentId, channel, peerId },
                message,
                attachments: context?.attachments as Array<{ name: string; type: string; url?: string; data?: Buffer }> | undefined,
              });
            })
          : await this.pluginManager.runHooksMerged({
              type: "before_agent_start",
              context: { sessionId, agentId, channel, peerId },
              message,
              attachments: context?.attachments as Array<{ name: string; type: string; url?: string; data?: Buffer }> | undefined,
            });
        const { blocked, blockReason, merged } = pluginResult;
        if (blocked) {
          this.persistEarlyReturn(sessionId, message, blockReason ?? "Message blocked by plugin");
          return { reply: blockReason ?? "Message blocked by plugin", tokensUsed: 0, contextTokens: 0, duration: 0, permissionRequests: [], toolsExecuted: false, files: [] };
        }
        const mergedBA = merged as Partial<import("@evoclaw/core").BeforeAgentStartResult>;
        if (mergedBA.syntheticReply) {
          this.persistEarlyReturn(sessionId, message, mergedBA.syntheticReply);
          return { reply: mergedBA.syntheticReply, tokensUsed: 0, contextTokens: 0, duration: Date.now() - startTime, permissionRequests: [], toolsExecuted: false, files: [] };
        }
        if (mergedBA.message) effectiveMessage = mergedBA.message;
        const fallbackAppend = (merged as Partial<{ appendSystemContext: string }>).appendSystemContext;
        if (typeof fallbackAppend === "string" && fallbackAppend.length > 0) {
          pluginAppendSystemContext = fallbackAppend;
        }
      }

      // ── Inject attachment content into the message ──
      if (attachments && attachments.length > 0) {
        const parts: string[] = [];
        parts.push("\n\n---\n📎 **用户上传了以下文件：**\n");
        for (const att of attachments) {
          const sizeStr = att.size > 1024 * 1024 
            ? `${(att.size / (1024 * 1024)).toFixed(1)}MB` 
            : att.size > 1024 
              ? `${(att.size / 1024).toFixed(1)}KB` 
              : `${att.size}B`;
          parts.push(`\n### 📄 ${att.name} (${sizeStr}, ${att.type})`);
          
          if (att.data) {
            if (att.type.startsWith("image/")) {
              // Image: attached as vision input — model can analyze it directly
              parts.push(`  - 类型: 图片 (${att.type})`);
              parts.push(`  - 上传为 vision 输入，请直接分析图片内容`);
            } else if (att.type.startsWith("text/") || att.type === "application/json") {
              // Text file: include content inline (truncated to 8000 chars)
              const maxLen = 8000;
              const content = att.data.length > maxLen 
                ? att.data.substring(0, maxLen) + `\n...(共 ${att.data.length} 字符，已截断)` 
                : att.data;
              parts.push(`\n\`\`\`\n${content}\n\`\`\``);
            } else {
              parts.push(`  - (二进制文件，内容不可直接读取)`);
            }
          } else {
            parts.push(`  - (文件数据不可直接读取)`);
          }
        }
        parts.push("\n---\n");
        
        // Prepend attachment context before user message so LLM knows about files
        const userMsgLine = effectiveMessage.trim() ? `\n\n📝 **用户消息**: ${effectiveMessage}` : "\n\n📝 **用户未附带文字说明**";
        effectiveMessage = parts.join("\n") + userMsgLine;
      }

      // ── Guardrails: input validation ──
      if (this.guardrailsManager) {
        const inputCheck = this.guardrailsManager.checkInput(effectiveMessage);
        if (!inputCheck.passed && inputCheck.severity === "high") {
          return { reply: `[安全拦截] ${inputCheck.reason}`, tokensUsed: 0, contextTokens: 0, duration: 0, permissionRequests: [], toolsExecuted: false, files: [] };
        }
        if (inputCheck.sanitizedInput) {
          effectiveMessage = inputCheck.sanitizedInput;
        }
      }
    }

    // ── Steer: check for real-time instructions ──
    // ★ R42：独立变量。旧写法把 steer 消息追加进 planContext，而下方规划块
    // （activePlan / generatePlan 分支）用 `planContext = formatPlanForContext(...)`
    // **整体覆盖**——首轮注入的实时指令在存在执行计划时被静默丢弃。
    // 实时指令与计划块语义不同（用户指令 > 计划），必须单独进动态尾。
    let planContext = "";
    let steerContext = "";
    if (this.steerManager) {
      const steerMessage = this.steerManager.formatSteerMessage(sessionId);
      if (steerMessage) {
        steerContext = steerMessage;
      }
    }

    // ── Observability: start trace ──
    let currentTraceId: string | undefined;
    if (this.observability) {
      // 可观测性：为 trace 附上会话标题与当前消息摘录（≤50 字），
      // 让 WebUI 追踪页能分辨是哪个会话，而不只是会话 ID
      let sessionTitle: string | undefined;
      try {
        sessionTitle = this.sessionManager?.loadSessionMeta(agentId, sessionId)?.title;
      } catch { /* 标题解析失败不影响主流程 */ }
      // 优先用管线后的 effectiveMessage（含回声检测/合并改写），取不到回退原始 message
      const excerptSrc = typeof effectiveMessage === "string" && effectiveMessage.trim() ? effectiveMessage : message;
      const messageExcerpt = excerptSrc.replace(/\s+/g, " ").trim().slice(0, 50);
      const trace = this.observability.startTrace(sessionId, {
        userId: sessionId.split("-")[0] || "unknown",
        ...(sessionTitle ? { sessionTitle } : {}),
        ...(messageExcerpt ? { messageExcerpt } : {}),
      });
      currentTraceId = trace.traceId;
      this._currentTraceIds.set(sessionId, currentTraceId);

      // ── OTel ↔ AgentObservability 桥接 ──
      // 两套 trace 体系独立运行（OTel traceId 是 32 hex，自研 traceId 是 base36+连字符）。
      // 此处建立双向关联：把自研 traceId 写到 OTel span attribute，
      // 把 OTel traceId 写到自研 trace metadata，便于在任一体系中跳转到另一体系。
      try {
        const otelTraceId = tracing?.getCurrentTraceId?.();
        if (otelTraceId && parentSpan?.setAttribute) {
          parentSpan.setAttribute("agent.trace_id", currentTraceId);
        }
        if (otelTraceId && this.observability) {
          this.observability.addTraceMetadata?.(currentTraceId, "otel.trace_id", otelTraceId);
        }
      } catch {
        // 桥接失败不影响主流程
      }
    }

    // ── Session management ──
    const sessionLoadFn = () => this.reloadSessionHistory(agentId, sessionId, !!(context?.resume));
    if (tracing?.isEnabled()) {
      await tracing.withSpan("agent.session.load", async (s: Span) => {
        s.setAttribute("session.id", sessionId);
        await sessionLoadFn();
      });
    } else {
      await sessionLoadFn();
    }

    // ── Persist user message immediately so it survives page refresh during streaming ──
    // 续跑调用（context.resume=true）的 message 是 buildContinuePrompt 生成的
    // 断点续跑指令（内含原始请求全文），并非用户本人输入。落盘时打上
    // checkpointResume 标记，前端可据此把它归为「系统续跑」而非「用户又发了一遍」。
    const resumeTurnMetadata: Record<string, unknown> | undefined =
      context?.resume === true ? { checkpointResume: true } : undefined;
    if (this.sessionManager && sessionId) {
      try {
        this.sessionManager.getOrCreateSession(agentId, sessionId);
        this.sessionManager.appendTurn(agentId, sessionId, {
          turnIndex: 0, role: "user", content: message, timestamp: new Date().toISOString(),
          ...(resumeTurnMetadata ? { metadata: resumeTurnMetadata } : {}),
        });
      } catch (err) {
        asyncErr(`[AgentModelExecutor] Failed to persist user message early: ${err}\n`);
      }
    }
    this.persistSessionTurn(sessionId, "user", message, resumeTurnMetadata);

    const emitProgress = (event: AgentProgressEvent) => {
      if (event.phase) {
        taskStatusTracker.set(sessionId, event.phase, event.detail, event.progress ?? 0);
      }
      onProgress?.(event);
    };

    // ── Task status: initial thinking phase ──
    taskStatusTracker.set(sessionId, "thinking", "正在分析您的请求...", 10);
    onProgress?.({ type: "status", phase: "thinking", detail: "正在分析您的请求...", progress: 10 });

    // ── Slash command dispatch: intercept /command before LLM ──
    const slashResult = await this.handleSlashCommand(message.trim(), sessionId, startTime);
    if (slashResult) {
      // ── /plan 注入：计划模式提示词替换 slash 消息，继续主 turn 常规流程，不早退 ──
      // 原消息 "/plan xxx" 已在 chat() 入口持久化（persistSessionTurn，见上文），
      // 此处替换请求输入后主循环照常推进（意图分析/工具/LLM 请求均用替换后的消息）：
      // 回复 = 模型产出的计划本身（对齐 Hermes plan_prompt 的注入语义）。
      if (slashResult.injectedMessage !== undefined) {
        message = slashResult.injectedMessage;
        effectiveMessage = message;
      } else {
        this.persistEarlyReturn(sessionId, message, slashResult.reply);
        return slashResult;
      }
    }

    // ── 自然语言状态查询：拦截"任务怎么样了"等查询，不触发 LLM ──
    // 防止用户在复杂任务执行中询问进度时，新 chat() 看到混乱的上下文给出乱码回复
    const STATUS_QUERY_PATTERNS = [
      /^(任务|进度|执行).{0,4}(怎么样|如何|怎样|得怎么样|到哪里).{0,2}[?？]?$/,
      /^(how|what).{0,10}(status|progress|going|update).{0,2}\??$/i,
      /^(怎么样了|进度|状态|进度如何|进行得|执行得)[?？]?$/,
      /^(check|get|show)\s+(status|progress)\s*$/i,
      /^(查看|查询|检查)\s*(任务|进度|状态|执行)\s*$/,
    ];
    const isStatusQuery = STATUS_QUERY_PATTERNS.some(p => p.test(effectiveMessage.trim()));
    if (isStatusQuery) {
      const taskStatus = taskStatusTracker.get(sessionId);
      const ts = new Date().toLocaleString("zh-CN", {
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
      });
      let reply: string;
      if (taskStatus) {
        const phaseLabels: Record<string, string> = {
          thinking: "正在分析您的请求",
          tool_calling: "正在执行工具调用",
          generating: "正在生成回复",
          done: "任务已完成",
          error: "任务执行出错",
          splitting: "正在拆分任务",
          subtask_executing: "正在执行子任务",
          resuming: "正在恢复执行",
          waiting_approval: "等待审批",
          planning: "正在制定计划",
          reflecting: "正在反思执行结果",
        };
        const phaseLabel = phaseLabels[taskStatus.phase] || taskStatus.phase;
        reply = [
          `**📊 任务执行状态**`,
          ``,
          `📅 ${ts}`,
          `🔹 阶段: ${phaseLabel}`,
          `📝 详情: ${taskStatus.detail}`,
          `📈 进度: ${taskStatus.progress}%`,
          taskStatus.subtaskIndex !== undefined
            ? `📋 子任务: ${taskStatus.subtaskIndex}/${taskStatus.subtaskTotal}${taskStatus.subtaskLabel ? ` — ${taskStatus.subtaskLabel}` : ""}`
            : "",
          ``,
          `💡 提示: 可随时使用 \`/status\` 查看完整状态。`,
        ].filter(Boolean).join("\n");
      } else {
        reply = `📅 ${ts}\n\n当前没有正在执行的任务。输入 \`/help\` 查看可用命令。`;
      }
      this.persistEarlyReturn(sessionId, message, reply);
      return { reply, tokensUsed: 0, contextTokens: 0, duration: Date.now() - startTime, permissionRequests: [], toolsExecuted: false, files: [] };
    }

    // ── Chat-based approval: if user says "同意/执行/yes/approve",
    //    auto-execute the pending rejected shell command ──
    //    This MUST run BEFORE SemanticQuickReply, which would otherwise
    //    classify "同意" as a mood/greeting and return a chat reply.
    const APPROVAL_PATTERNS = /^(同意|批准|允许|执行|确认|yes|approve|confirm|go ahead|do it|run it|ok|okay|好的|可以|没问题)[\s!.。！？?]*$/i;
    const isApprovalIntent = APPROVAL_PATTERNS.test(effectiveMessage.trim());
    const pendingCmd = this.pendingApprovalCommands.get(sessionId);
    if (isApprovalIntent && pendingCmd) {
      const PENDING_CMD_TTL = 30 * 60 * 1000;
      if (Date.now() - pendingCmd.rejectedAt > PENDING_CMD_TTL) {
        asyncLog(`[AgentModelExecutor] Pending command expired, discarding: ${pendingCmd.command}\n`);
        this.pendingApprovalCommands.delete(sessionId);
      } else {
        asyncLog(`[AgentModelExecutor] User approved pending command: ${pendingCmd.command}\n`);
        this.pendingApprovalCommands.delete(sessionId);
        // P3：用户明确同意 → 清零该会话连续拒绝计数
        this.denialBreaker.recordApproval(sessionId);
        // Add temporary trust rule
        if (this.humanApprovalManager) {
          this.humanApprovalManager.addTrustRule({
            toolName: "shell_exec",
            argPattern: { command: pendingCmd.command },
            trustedBy: "chat_approval",
            createdAt: Date.now(),
            expiresAt: Date.now() + 5 * 60 * 1000,
          });
        }
        // Execute the pending command directly
        try {
          const shellExecTool = this.registeredTools.get("shell_exec");
          if (shellExecTool) {
            const execResult = await shellExecTool.handler({ command: pendingCmd.command, timeout: "30" });
            const execStr = typeof execResult === "string" ? execResult : JSON.stringify(execResult);
            const execObj = typeof execResult === "object" ? execResult as Record<string, unknown> : null;
            let reply: string;
            if (execObj?.success !== false && execStr && execStr.length > 0) {
              // Try to format the output as a readable table
              reply = this.formatCommandOutput(execObj, execStr);
            } else {
              reply = `⚠️ 命令执行失败：${execStr.slice(0, 500)}`;
            }
            this.persistEarlyReturn(sessionId, message, reply);
            return { reply, tokensUsed: 0, contextTokens: 0, duration: Date.now() - startTime, permissionRequests: [], toolsExecuted: true, files: [] };
          }
        } catch (err) {
          asyncErr(`[AgentModelExecutor] Pending command execution failed: ${err}\n`);
          const reply = `❌ 命令执行出错：${err instanceof Error ? err.message : String(err)}`;
          this.persistEarlyReturn(sessionId, message, reply);
          return { reply, tokensUsed: 0, contextTokens: 0, duration: Date.now() - startTime, permissionRequests: [], toolsExecuted: false, files: [] };
        }
      }
    }

    // ── Astronomy quick reply (sunrise/sunset — local calculation via Open-Meteo) ──
    // Bypasses LLM content filters and avoids unreliable web search for
    // time-sensitive astronomical calculations.
    const astronomyReply = await tryAstronomyReplyFn(effectiveMessage);
    if (astronomyReply) {
      const timestamp = new Date().toLocaleString("zh-CN", {
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit",
      });
      const finalReply = `📅 ${timestamp}\n\n${astronomyReply}`;
      this.persistEarlyReturn(sessionId, message, finalReply);
      return { reply: finalReply, tokensUsed: 0, contextTokens: 0, duration: Date.now() - startTime, permissionRequests: [], toolsExecuted: false, files: [] };
    }

    // ── Utility quick reply (date/calculator — no LLM needed) ──
    const utilityReply = tryUtilityReplyFn(effectiveMessage);
    if (utilityReply) {
      const timestamp = new Date().toLocaleString("zh-CN", {
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit",
      });
      const finalReply = `📅 ${timestamp}\n\n${utilityReply}`;
      this.persistEarlyReturn(sessionId, message, finalReply);
      return { reply: finalReply, tokensUsed: 0, contextTokens: 0, duration: Date.now() - startTime, permissionRequests: [], toolsExecuted: false, files: [] };
    }

    // ── 续做意图保护：极短的「继续/去/开干」不应被当成闲聊 ──
    // 真实事故：上一轮 assistant 明确说「你回个『继续』，我立刻抓日志」，
    // 用户回「继续」/「去」后却被 quickReply 判为闲聊，回复「晚安 / 有什么事跟我说」，
    // 任务卡死在确认循环里。此处在 quickReply 之前拦截，
    // 使其直接走正常 LLM 流程继续执行。
    const continuationContext = this.detectContinuationContext(sessionId, effectiveMessage, agentId);
    if (continuationContext.isContinuation) {
      asyncLog(
        `[AgentModelExecutor] Continuation intent detected ("${effectiveMessage.slice(0, 20)}"), ` +
        `skipping quick replies to resume work\n`,
      );
      // ── 把「上一轮未完成到哪一步」显式带进上下文 ──
      // 只跳过 quickReply 是不够的：模型进入 LLM 流程后看到的仍是历史消息，
      // 而历史里工具结果早已丢失，它依然不知道自己做到哪、还差什么，
      // 于是又回一句「你回个继续我就开工」——本次会话中这种循环发生了 5 次。
      const pending = this.extractPendingProgress(continuationContext.lastAssistantReply);
      if (pending) {
        effectiveMessage =
          `${effectiveMessage}\n\n[系统提示·续做上下文] 上一轮被中断的任务，系统从上一轮回复中提取到的进度如下` +
          `（这是上一轮的真实状态，请据此**直接继续执行下一步**，不要再次请求用户确认，也不要重复已完成的部分）：\n${pending}`;
      }
    }

    // ── Quick reply for simple greetings and queries (no LLM needed) ──
    // Use the extended version which adds a capability block for hello/identity
    // categories, so first-time users get a useful self-introduction.
    const quickReply = continuationContext.isContinuation ? null : (() => {
      const result = this.tryQuickReplyExtended(effectiveMessage);
      if (result && tracing?.isEnabled()) {
        parentSpan?.setAttribute("agent.quick_reply", true);
        parentSpan?.setAttribute("agent.quick_reply.length", result.length);
      }
      return result;
    })();
    if (quickReply) {
      const timestamp = new Date().toLocaleString("zh-CN", {
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit",
      });
      const finalReply = `📅 ${timestamp}\n\n${quickReply}`;
      this.persistEarlyReturn(sessionId, message, finalReply);
      return { reply: finalReply, tokensUsed: 0, contextTokens: 0, duration: Date.now() - startTime, permissionRequests: [], toolsExecuted: false, files: [] };
    }

    // ── Semantic quick reply (local Transformers embedding) ──
    // Catches paraphrased greetings / simple intents that the regex table
    // misses (e.g. "你今天有没有空帮我看看", "how are you doing today").
    // Best-effort: if the embedding provider is not ready, this is a no-op.
    const semanticReply = continuationContext.isContinuation
      ? null
      : await this.semanticQuickReply.classify(effectiveMessage, this.persona);
    if (semanticReply) {
      const timestamp = new Date().toLocaleString("zh-CN", {
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit",
      });
      const finalReply = `📅 ${timestamp}\n\n${semanticReply}`;
      if (tracing?.isEnabled()) {
        parentSpan?.setAttribute("agent.semantic_quick_reply", true);
      }
      this.persistEarlyReturn(sessionId, message, finalReply);
      return { reply: finalReply, tokensUsed: 0, contextTokens: 0, duration: Date.now() - startTime, permissionRequests: [], toolsExecuted: false, files: [] };
    }

    // ── Skill install detection: handle skill installation requests early ──
    const skillManager = this.registry?.resolveService<{
      searchLocalSkills(query: Record<string, unknown>): Promise<unknown[]>;
      listSkills(): unknown[];
      executeSkill(skillId: string, params: Record<string, unknown>): Promise<unknown>;
    }>("skillManager");

    const skillInstallIntent = classifySkillInstallIntent(message);
    if (skillInstallIntent.compound) {
      asyncLog(`[AgentModelExecutor] Skill install compound task detected — skipping early path, going to LLM\n`);
    } else if (skillInstallIntent.any) {
      asyncLog(`[AgentModelExecutor] Skill install request detected: "${message}"\n`);
      const skillInstallerDeps: SkillInstallerDeps = { registry: this.registry, workspacePath: this.workspacePath };
      const installResult = await handleSkillInstallFn(skillInstallerDeps, message, skillManager, startTime, sessionId);
      if (installResult) {
        // Persist the skill install conversation turn
        this.persistEarlyReturn(sessionId, message, installResult.reply);
        return installResult;
      }
      // If handleSkillInstall returned null, fall through to LLM processing
    }

    // ── System config query: handle "查配置", "check config", "system info" etc. ──
    const configQueryResult = this.handleSystemConfigQuery(message, skillManager, startTime, sessionId);
    if (configQueryResult) {
      this.persistEarlyReturn(sessionId, message, configQueryResult.reply);
      return configQueryResult;
    }

    // ── Email account detection: detect email credentials in user input ──
    const emailAccountResult = await this.detectAndConfigureEmailAccount(message);
    if (emailAccountResult) {
      this.persistEarlyReturn(sessionId, message, emailAccountResult.reply);
      return emailAccountResult;
    }

    // ── Email inbox operations: handle email list/summarize/analyze requests ──
    const emailOperationResult = await this.handleEmailOperation(message);
    if (emailOperationResult) {
      this.persistEarlyReturn(sessionId, message, emailOperationResult.reply);
      return emailOperationResult;
    }

    // ── SkillDispatcher: try to auto-dispatch task via skill matching (before LLM) ──
    // Skip SkillDispatcher when user explicitly requests a claude-code-tools tool
    // Skip SkillDispatcher when user provides a URL — go directly to LLM for URL-based tasks
    const claudeCodeToolNames = ["execute_programming_task", "decompose_programming_task", "assess_coding_capability", "get_task_result"];
    const isExplicitToolCall = claudeCodeToolNames.some(name => message.includes(name));
    const userProvidedUrl = /https?:\/\/[^\s<>"']+/i.test(message);
    if (userProvidedUrl) {
      asyncLog(`[AgentModelExecutor] User provided URL detected — skipping SkillDispatcher, going directly to LLM\n`);
    }
    // ★ 2026-10-27 修复：复合多步任务不走 SkillDispatcher 快速路径。
    //   实测 10 任务压测中，Task 6（安装+执行技能）走了 SkillDispatcher
    //   快速路径（tokensUsed=0），只返回技能列表但未安装/执行。
    //   当消息包含多步操作指示词（然后/再/接着/首先…）时，说明是复合任务，
    //   应走 LLM 完整流程而非快速路径。
    const compoundStepIndicators = /(?:然后|接着|之后|其次|最后|首先|再|之后用|然后用)/;
    const hasCompoundIntent = this.hasActionIntent(message) && compoundStepIndicators.test(message);
    if (this.hasActionIntent(message) && !isExplicitToolCall && !userProvidedUrl && !hasCompoundIntent) {
      const skillDispatchFn = async () => {
        try {
        const skillDispatcher = this.registry?.resolveService<{
          dispatch(ctx: { task: string; sessionId: string; allowAutoInstall?: boolean; fallbackToWebSearch?: boolean }): Promise<{
            success: boolean;
            path: string;
            skillName?: string;
            output?: unknown;
            reasoning: string;
            duration: number;
            error?: string;
          }>;
        }>("skillDispatcher");
        
        if (skillDispatcher) {
          asyncLog(`[AgentModelExecutor] SkillDispatcher: analyzing task "${message.slice(0, 60)}"\n`);
          taskStatusTracker.set(sessionId, "thinking", "技能调度中，正在匹配最合适的技能...", 20);
          const dispatchResult = await skillDispatcher.dispatch({
            task: message,
            sessionId,
            allowAutoInstall: true,
            fallbackToWebSearch: true,
          });

          // Use unified error handler
          const outputStr = sanitizeSkillOutput(dispatchResult.output);
          const classifiedError = classifySkillError(dispatchResult, outputStr);
          const outputHasError = !dispatchResult.success && classifiedError !== null;
          const isEmptyOutput = isEmptySkillOutput(dispatchResult.output);

          if (dispatchResult.path === "skill" && dispatchResult.success && !isEmptyOutput && !outputHasError) {
            asyncLog(`[AgentModelExecutor] SkillDispatcher handled via "${dispatchResult.skillName}": ${dispatchResult.output}\n`);
            const skillReply = formatSkillReply(dispatchResult, outputStr);
            this.persistEarlyReturn(sessionId, message, skillReply);
            return {
              reply: skillReply,
              tokensUsed: 0,
              duration: Date.now() - startTime,
              permissionRequests: [],
              toolsExecuted: true,
            };
          } else if (dispatchResult.path === "web_search" && dispatchResult.success && !isEmptyOutput && !outputHasError) {
            asyncLog(`[AgentModelExecutor] SkillDispatcher used web_search fallback\n`);
            const searchReply = formatSkillReply(dispatchResult, outputStr);
            this.persistEarlyReturn(sessionId, message, searchReply);
            return {
              reply: searchReply,
              tokensUsed: 0,
              duration: Date.now() - startTime,
              permissionRequests: [],
              toolsExecuted: true,
            };
          } else if (dispatchResult.path === "none") {
            // 正常的「无技能匹配」路径（success:false 但没有技能参与），
            // 必须先于 outputHasError 判断——否则会被误分类成
            // skill "undefined" 的 unknown error（2026-10-14 评测发现）。
            asyncLog(`[AgentModelExecutor] SkillDispatcher: no matching skill found — falling through to LLM\n`);
          } else if (outputHasError) {
            if (classifiedError!.shouldFallbackToLLM) {
              asyncLog(`[AgentModelExecutor] SkillDispatcher: skill "${dispatchResult.skillName ?? "(unknown)"}" returned ${classifiedError!.category} error — falling through to LLM without showing error to user\n`);
              // Do not return an error to the user; let the LLM retry or handle the task.
            } else {
              asyncLog(`[AgentModelExecutor] SkillDispatcher: skill "${dispatchResult.skillName}" returned ${classifiedError!.category} error — returning error to user\n`);
              const errorReply = `⚠️ ${classifiedError!.userMessage}`;
              this.persistEarlyReturn(sessionId, message, errorReply);
              return {
                reply: errorReply,
                tokensUsed: 0,
                duration: Date.now() - startTime,
                permissionRequests: [],
                toolsExecuted: true,
              };
            }
          } else if (isEmptyOutput && dispatchResult.path === "skill") {
            asyncLog(`[AgentModelExecutor] SkillDispatcher: skill "${dispatchResult.skillName}" returned empty output — falling through to LLM\n`);
          } else {
            // Skill matched but execution failed — fall through to LLM
            asyncLog(`[AgentModelExecutor] SkillDispatcher: skill "${dispatchResult.skillName}" matched but execution failed (path=${dispatchResult.path}, success=${dispatchResult.success}) — falling through to LLM\n`);
          }
        }
      } catch (err) {
        asyncErr(`[AgentModelExecutor] SkillDispatcher dispatch failed: ${err}\n`);
        // Fall through to LLM
      }
      };
      // ★ P1-2：SkillDispatcher 并行预热。原来在 LLM 之前串行 await，
      // 命中才跳过 LLM（收益），miss（~90% 场景）时纯浪费 100-200ms；
      // 且 LLM 主路径（90% 场景）根本不使用其结果。
      //
      // 改为：立即 start，不 await。结果存入局部变量 skillDispatchPromise。
      // LLM 调用返回 undefined（全 provider 熔断兜底）时，await 它做技能/
      // web_search 兜底。功能不变：LLM 全挂时仍能走技能；LLM 可用时不
      // 阻塞首响延迟（省 ~200ms）。
      const skillDispatchPromise = (tracing?.isEnabled()
        ? tracing.withSpan("agent.skill.dispatch", async (s: Span) => {
            s.setAttribute("session.id", sessionId);
            s.setAttribute("message.length", message.length);
            await skillDispatchFn();
          })
        : skillDispatchFn()).catch((err: unknown) => {
          // 吞掉未处理 rejection，避免 LLM 主路径返回后 promise 仍悬挂导致
          // Node 进程退出前报 unhandledRejection。skillDispatchFn 内部已
          // try/catch 兜底，这里只为保险（Promise 链本身不 throw，但
          // await skillDispatchFn() 仍可能抛未捕获异常）。
          asyncErr(`[AgentModelExecutor] Background skill dispatch rejected: ${err instanceof Error ? err.message : String(err)}\n`);
        });
      // 记录该 promise 供 tryCallLLM 返回 undefined 时 await 做兜底（见下方）
      this.pendingSkillDispatch.set(sessionId, skillDispatchPromise);
    }

    const tasks = await this.analyzeUserIntent(effectiveMessage, sessionId);
    
    if (tasks.length > 1) {
      const multiResult = await this.handleMultipleTasks(tasks, sessionId, pendingPermissions, startTime, context?.attachments as Array<{ name: string; type: string; size: number; data?: string | null }> | undefined, onProgress, channel);
      multiResult.reply = AgentModelExecutor.collapseNewlines(multiResult.reply);
      this.persistEarlyReturn(sessionId, message, multiResult.reply);
      this.pendingSkillDispatch.delete(sessionId);
      return multiResult;
    }

    // ── Auto-split mechanism for complex tasks ──
    const autoSplitConfig: AutoSplitConfig = {
      complexity: (context?.complexity as AutoSplitConfig["complexity"]) || "simple",
      shouldAutoSplit: (context?.shouldAutoSplit as boolean) || false,
      maxSubtasks: (context?.maxSubtasks as number) ?? 3,
    };

    if (autoSplitConfig.shouldAutoSplit && autoSplitConfig.complexity !== "simple") {
      asyncLog(`[AgentModelExecutor] Auto-split enabled for complexity "${autoSplitConfig.complexity}", maxSubtasks: ${autoSplitConfig.maxSubtasks}\n`);

      const existingCheckpoint = taskCheckpointManager.get(sessionId);
      if (existingCheckpoint && existingCheckpoint.completedCount < existingCheckpoint.totalSubtasks) {
        asyncLog(`[AgentModelExecutor] Resuming task from checkpoint: ${existingCheckpoint.completedCount}/${existingCheckpoint.totalSubtasks} completed\n`);
        taskStatusTracker.set(sessionId, "resuming", `从检查点恢复任务 (${existingCheckpoint.completedCount}/${existingCheckpoint.totalSubtasks})`, 50);
        onProgress?.({ type: "task_resumed", phase: "resuming", detail: `从检查点恢复任务，已完成 ${existingCheckpoint.completedCount}/${existingCheckpoint.totalSubtasks} 个子任务`, progress: 50 });

        const resumeResult = await this.executeSubtasksFromCheckpoint(existingCheckpoint, sessionId, pendingPermissions, startTime, context?.attachments as Array<{ name: string; type: string; size: number; data?: string | null }> | undefined, onProgress, channel);
        if (resumeResult) {
          taskCheckpointManager.delete(sessionId);
          this.persistEarlyReturn(sessionId, message, resumeResult.reply);
          return resumeResult;
        }
      }

      const subtaskDescriptions = await this.decomposeTaskWithLLM(effectiveMessage, autoSplitConfig.maxSubtasks);
      if (subtaskDescriptions.length > 1) {
        asyncLog(`[AgentModelExecutor] Task decomposed into ${subtaskDescriptions.length} subtasks:` + " " + subtaskDescriptions.map(s => s.description.slice(0, 40)) + "\n");

        taskStatusTracker.set(sessionId, "splitting", `任务已拆分为 ${subtaskDescriptions.length} 个子任务`, 15);
        onProgress?.({ type: "status", phase: "splitting", detail: `任务已拆分为 ${subtaskDescriptions.length} 个子任务，开始逐个执行...`, progress: 15 });

        const checkpoint: TaskCheckpoint = {
          sessionId,
          originalMessage: effectiveMessage,
          subtasks: subtaskDescriptions.map((st, i) => ({
            id: `sub-${i + 1}`,
            description: st.description,
            status: "pending" as const,
          })),
          completedCount: 0,
          totalSubtasks: subtaskDescriptions.length,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        taskCheckpointManager.save(sessionId, checkpoint);

        onProgress?.({ type: "checkpoint_saved", phase: "splitting", detail: `检查点已保存，共 ${subtaskDescriptions.length} 个子任务`, progress: 20 });

        const splitResult = await this.executeSubtasksFromCheckpoint(checkpoint, sessionId, pendingPermissions, startTime, context?.attachments as Array<{ name: string; type: string; size: number; data?: string | null }> | undefined, onProgress, channel);
        if (splitResult) {
          taskCheckpointManager.delete(sessionId);
          this.persistEarlyReturn(sessionId, message, splitResult.reply);
          return splitResult;
        }
      }
    }

    // Recall relevant past memories for contextual awareness
    // ── 优先使用分层记忆（L1+L3），失败时回退到 LongTermMemory 全类型检索 ──
    // 注意：原实现写死 `type: "system"`，但 rememberInteraction 存的是
    // `type: "conversation"`，导致永远召不出记忆。这里修复为：
    // 1. 先尝试 LayeredMemory（命中 L1 原子记忆 + L3 画像）
    // 2. 若分层记忆未启用或无结果，再无 type 限制地检索 LongTermMemory
    let memoryContext = "";
    let personaContext = "";
    // ★ P0-6 缓存稳定化（2026-10-28）：记忆/画像检索结果**会话粘性**。
    // 检索结果随查询漂移，直接注入动态尾会让 tail 字节逐轮变化 → 网关前缀缓存
    // 在 tail 处断掉（实测：chitchat 会话 history 段永远不命中，hit 恒为 sys+tools）。
    // 现在按会话缓存检索结果，每 refreshEvery 轮才真正刷新一次，其余轮次复用
    // 缓存字节。EVOCLAW_TAIL_MEMORY_REFRESH_EVERY=1 恢复旧行为（每轮刷新）。
    const refreshEvery = Math.max(1, Number(process.env.EVOCLAW_TAIL_MEMORY_REFRESH_EVERY ?? 4) || 4);
    const tailCache = this._tailMemoryCache.get(sessionId);
    const nextTurn = (tailCache?.turn ?? 0) + 1;
    if (tailCache && nextTurn % refreshEvery !== 0) {
      // 非刷新轮：复用缓存字节，跳过检索（检索本身是本地搜索，省的是 tail 稳定性）
      memoryContext = tailCache.memory;
      personaContext = tailCache.persona;
      tailCache.turn = nextTurn;
    } else if (this.memoryHub) {
      const memorySearchFn = async () => {
        try {
          // 0. 归档层读回：把已卸载到长期记忆的旧轮次按当前问题召回，
          //    这正是"其它内容放长期记忆、需要时再读"的读取路径。
          let archivedBlock = "";
          if (this.sessionArchive) {
            const archived = await this.sessionArchive.recallArchived(
              this.memoryHub!.getLongTerm(),
              sessionId,
              message,
              5
            );
            if (archived.length > 0) {
              archivedBlock = "\n[历史归档（更早的会话轮次）]\n" + archived.map((m, i) =>
                `  ${i + 1}. ${m.entry.content.slice(0, 300)}`
              ).join("\n") + "\n";
            }
          }

          // 1. 优先分层记忆
          if (this.memoryHub!.recallFromLayeredMemory) {
            const layered = this.memoryHub!.recallFromLayeredMemory(message);
            if (layered) {
              memoryContext = (layered.prependContext || "") + archivedBlock;
              personaContext = layered.appendSystemContext || "";
              if (memoryContext || personaContext) return;
            }
          }
          // 2. 回退：LongTermMemory 全类型检索（不再写死 type: "system"）
          const longTerm = this.memoryHub!.getLongTerm();
          const memories = await longTerm.search({
            query: message,
            limit: 5,
          });
          if (memories.length > 0) {
            memoryContext = "\n[相关历史记忆]\n" + memories.map((m, i) =>
              `  ${i + 1}. [${m.entry.type}] ${m.entry.content.slice(0, 300)}`
            ).join("\n") + "\n" + archivedBlock;
          } else if (archivedBlock) {
            memoryContext = archivedBlock;
          }
        } catch (err) {
          // memory is optional but errors should be diagnosable
          asyncErr(
            `[AgentModelExecutor] memory search failed: ${err instanceof Error ? err.message : String(err)}\n`
          );
        }
      };
      if (tracing?.isEnabled()) {
        await tracing.withSpan("agent.memory.search", async (s: Span) => {
          s.setAttribute("session.id", sessionId);
          s.setAttribute("memory.strategy", this.memoryHub!.recallFromLayeredMemory ? "layered" : "longterm-flat");
          await memorySearchFn();
        });
      } else {
        await memorySearchFn();
      }

      // Honcho dialectic 用户建模（Hermes 对标 P2）：跨会话辩证画像注入系统提示尾部，
      // 与 L3 画像（personaContext）并列；空模型返回 ""，零成本降级。
      // ★ 必须在刷新轮内完成并随结果一起缓存——否则非刷新轮复用旧画像时
      //   又拼上新的 dialectic 前缀，tail 照样漂移。
      try {
        personaContext = (this.memoryHub.getDialecticContext?.() ?? "") + personaContext;
      } catch { /* best-effort */ }

      this._tailMemoryCache.set(sessionId, { memory: memoryContext, persona: personaContext, refreshEvery, turn: nextTurn });
    }

    // P0-3 缓存稳定化（2026-10-16）：system 主体保持**逐轮字节恒定**——
    // persona/memory 是逐轮检索的动态内容，移出主体、并入动态尾
    // （dynamicSystemTail → 第二条 system 消息，见 tryCallLLM），
    // 让 provider 前缀缓存命中稳定的主体段。
    // ★ P0-9：buildSystemPrompt 前预填 _cachedSkillNames，消除首轮/次轮 frozen 漂移。
    await this.prewarmSkillNames();
    const systemPrompt = this.buildSystemPrompt(undefined, { channel, sessionId });

    // ── Plugin hook: before_prompt_build ──
    // ★ 2026-11-23 接线：此前该钩子零派发点，Memory Enhancer 的跨会话恢复、
    //   Conversation Summarizer 的滚动摘要、Claude Code Tools 的工具指引
    //   全部从未生效。
    // 缓存安全：插件对 systemPrompt 的追加/前置**不进稳定主体**，而是转成
    //   动态尾增量（dynamicSystemTail）——主体保持逐轮字节恒定，前缀缓存不失效。
    let pluginPromptPrepend = "";
    let pluginPromptAppend = "";
    if (this.pluginManager?.hasHooks("before_prompt_build")) {
      try {
        const promptHook = {
          type: "before_prompt_build" as const,
          context: { sessionId, agentId, channel },
          messages: (this.conversationHistory.get(sessionId) || []).map((m) => ({
            role: m.role,
            content: m.content,
          })),
          systemPrompt,
        };
        const { merged } = await this.pluginManager.runHooksMerged(promptHook);
        const mergedPB = merged as Partial<{
          appendSystemContext: string;
          prependSystemContext: string;
          prependContext: string;
        }>;
        // 插件可能直接改写 hook.systemPrompt（如 Memory Enhancer），
        // 也可能是返回值。两种都取，只取相对稳定主体的**增量**。
        let appended = promptHook.systemPrompt;
        if (appended.startsWith(systemPrompt)) appended = appended.slice(systemPrompt.length);
        else appended = "";
        pluginPromptAppend = [appended, mergedPB.appendSystemContext ?? ""].filter(Boolean).join("\n");
        pluginPromptPrepend = mergedPB.prependSystemContext ?? "";
        // prependContext 是「本轮 user 消息前缀」语义，与 system 无关，
        // 直接并入动态尾即可（不污染历史）。
        if (mergedPB.prependContext) pluginPromptAppend += `\n${mergedPB.prependContext}`;
      } catch (err) {
        asyncErr(`[AgentModelExecutor] before_prompt_build hook failed: ${err}\n`);
      }
    }

    // ── 解析本次生效的上下文窗口（分母）──
    // 顺序：用户显式设置 > 内置模型库按当前模型解析 > 兜底。
    // 这个值同时用于 ContextEngine 的截断预算，避免 1M 窗口的模型
    // 仍在 128k 处被静默丢弃历史（丢弃即永久丢失）。
    const userContextOverride = this.readConfiguredContextWindow();
    const resolvedContextWindow = resolveContextWindow({
      model: this.getActiveModelName(),
      userOverride: userContextOverride,
    });
    const effectiveContextWindow = resolvedContextWindow.limit;

    // ── ContextEngine: use layered context assembly when available ──
    // This replaces the manual message assembly with ContextEngine.assembleContext()
    // which provides frozen/ephemeral prompt separation, bootstrap file loading,
    // token-aware context truncation, and cache control annotations.
    //
    // ★ P0-7：skills 段构建为**独立消息**（skillsMessage），不再拼进 CE frozen
    // 段（skillsContext）或 fallback 的 stableSystemPrompt 后缀——由 llm-caller
    // 放在首条 system 之后、history 之前的固定位置。跨轮布局纯追加，前缀缓存
    // 逐轮不击穿。构建时机在 CE 块外（两条路径都需要）。
    // P1-1 Bot Mode：按当前会话路由到的 agent 过滤 skills 白名单（与旧
    // deps.buildSkillsPromptForRun 包装器行为一致）。
    const agentSkillAllowlist = this._agentSkillFilters.get(agentId);
    // ★ P0-7：传入当前消息 + sessionId 启用 skill 按需选择（>阈值时相关性 + 粘性）。
    const skillsPrompt = await this.buildSkillsPromptForRun(agentSkillAllowlist, effectiveMessage, sessionId);
    const skillsMessage = skillsPrompt
      ? `## Available Capabilities\n\n### Tools\nYou have access to tools including: **web_search** (search the web for live information), **web_fetch** (fetch and extract content from web pages), **skill_manage** (execute installed skills like tavily-search, baidu-search), and many more.\n\n${PromptRegistry.getInstance().format("web.tool_strategy", {})}\n\n### Skills\nScan the available skills below. If one clearly applies, use skill_manage to invoke it. For search tasks, prefer **tavily-search** or **baidu-search** over generic web_search.\nOne skill up front max. Never guess or fabricate skill paths.\nWhen you need a skill's full instructions, call skill_view with level 2 before executing it.\nSkills not listed here can still be discovered via skill_list.\n${skillsPrompt}`
      : "";

    let contextEngineResult: import("./context-engine").LayeredContextResult | null = null;
    if (this.contextEngine) {
      try {
        const history = this.conversationHistory.get(sessionId) || [];
        contextEngineResult = this.contextEngine.assembleContext({
          conversationHistory: history,
          systemPrompt,
          // ★ P0-5：skills 段不再进 CE frozen（独立消息，见上）
          skillsContext: undefined,
          // P0-3：记忆段改走动态尾（dynamicSystemTail），不再进 CE frozen 段
          memoryContext: undefined,
          compactionSummary: undefined, // handled by compactionManager separately
        pluginPrependContext: undefined,
        pluginAppendContext: undefined,
        currentTask: effectiveMessage,
        maxContextTokens: effectiveContextWindow,
        // P0-3：天级「今天是」放进 CE ephemeral 尾部（主体不再带分钟时钟）
        userTimezone: getProcessTimeZone(),
      });
        if (contextEngineResult.warnings.length > 0) {
          asyncLog(`[AgentModelExecutor] ContextEngine warnings: ${contextEngineResult.warnings.join("; ")}\n`);
        }
        if (contextEngineResult.truncated) {
          asyncLog(`[AgentModelExecutor] ContextEngine truncated history for session "${sessionId}"\n`);
        }
        asyncLog(`[AgentModelExecutor] ContextEngine assembled context: ${contextEngineResult.tokenEstimate} tokens, frozen hash=${contextEngineResult.frozenHash?.slice(0, 12)}...\n`);
        // Store for use by tryCallLLM (per-session to avoid cross-session leak)
        this._contextEngineResults.set(sessionId, contextEngineResult);
      } catch (err) {
        asyncErr(`[AgentModelExecutor] ContextEngine assembly failed, falling back to manual assembly:` + " " + (err instanceof Error ? err.message : String(err)) + "\n");
        contextEngineResult = null;
      }
    }

    // ── Stale Context: warn about expired tool results ──
    // ★ R42：同 steer——旧写法追加进 planContext，会被下方规划块的
    //   `planContext = formatPlanForContext(...)` 整体覆盖（有计划时陈旧警告丢失）。
    let staleContext = "";
    if (this.staleContextManager) {
      const staleWarnings = this.staleContextManager.generateStaleWarnings(sessionId);
      if (staleWarnings.length > 0) {
        staleContext = staleWarnings.join("\n");
      }
    }

    // ── Prompt Cache: check for cached prefix ──
    let cacheEntry: import("./prompt-cache").CacheEntry | null = null;
    let cacheMessages: Array<{role: string; content: string}> = [];
    if (this.promptCache) {
      const historyEntries = (this.conversationHistory.get(sessionId) || []).map(h => ({ role: h.role, content: h.content || "" }));
      cacheMessages = [{ role: "system", content: systemPrompt }, ...historyEntries];
      cacheEntry = this.promptCache.findMatchingPrefix(cacheMessages);
      if (cacheEntry) {
        asyncLog(`[AgentModelExecutor] Prompt cache hit: saved ~${cacheEntry.tokenCount} tokens\n`);
      }
    }

    // ── Prompt Cache: write prefix to cache for future reuse ──
    if (this.promptCache && !cacheEntry && cacheMessages.length > 0) {
      const estimatedTokens = this.promptCache.estimateTokenCount(
        cacheMessages.map(m => m.content || "").join("")
      );
      this.promptCache.cachePrefix(cacheMessages, estimatedTokens);
    }

    const installedSkills = await skillManager?.listSkills() || [];

    // ── ToolChain: check if a predefined tool chain matches this request ──
    // ★ P0-9 缓存稳定化：工具链匹配上下文按 session 粘性缓存。
    // 旧实现每轮 findRelevantChain(effectiveMessage) → 本轮命中、下轮不命中 →
    // chainContext 从 "[工具链匹配]..." 变 "" → tail 字节变化 → history 缓存 miss。
    // 现首次命中后缓存，后续轮复用（即使当前消息不再命中也保留），保证 tail 字节稳定。
    let chainContext = this._chainContextBySession.get(sessionId) ?? "";
    if (this.toolChainRegistry) {
      const matchedChain = this.toolChainRegistry.findRelevantChain(effectiveMessage);
      if (matchedChain) {
        chainContext = `[工具链匹配] 检测到任务可使用预定义工具链 "${matchedChain.name}" (${matchedChain.description})，包含 ${matchedChain.steps.length} 个步骤。建议按此链执行。`;
        // 仅在缓存值变化时更新（首次命中或切换到不同链 → 一次性 tail 漂移）
        if (chainContext !== this._chainContextBySession.get(sessionId)) {
          this._chainContextBySession.set(sessionId, chainContext);
        }
        asyncLog(`[AgentModelExecutor] ToolChain matched: ${matchedChain.name} for session "${sessionId}"\n`);
        onProgress?.({ type: "status", phase: "planning", detail: `匹配到工具链: ${matchedChain.name}`, progress: 20 });
      }
    }

    // ── Planning: generate explicit execution plan for complex tasks ──
    // ★ P0-6 缓存稳定化（2026-10-28）：计划**会话粘性**。
    // 旧行为：每个 action-intent 轮都重新 generatePlan → plan.id 是
    // 「时间戳+随机数」，formatPlanForContext 里的 Plan ID 行逐轮变化 →
    // 动态尾字节漂移 → 前缀缓存在 tail 处断掉，history 段无法命中。
    // 现在：有未耗尽的 active plan 就直接复用（并且每轮都注入 tail，
    // 包括非 action-intent 轮，避免 plan 块在 tail 里时隐时现）；
    // 只有没有计划或计划已耗尽（全部 completed/failed/skipped）才生成新计划。
    const activePlan = this.activePlans.get(sessionId);
    const planExhausted =
      activePlan !== undefined &&
      activePlan.steps.every(
        (s) => s.status === "completed" || s.status === "failed" || s.status === "skipped",
      );
    if (activePlan && !planExhausted && this.planningEngine) {
      planContext = this.planningEngine.formatPlanForContext(activePlan);
    }
    if (this.planningEngine && this.hasActionIntent(effectiveMessage) && (!activePlan || planExhausted)) {
      const toolNames = Array.from(this.registeredTools.keys());
      try {
        const plan = await this.planningEngine.generatePlan(effectiveMessage, toolNames, sessionId);
        const validation = this.planningEngine.validatePlan(plan);
        if (validation.valid) {
          plan.status = "validated";
          this.activePlans.set(sessionId, plan);
          planContext = this.planningEngine.formatPlanForContext(plan);
          asyncLog(`[AgentModelExecutor] Plan generated for session "${sessionId}": ${plan.steps.length} steps, complexity=${validation.complexity}\n`);
          taskStatusTracker.set(sessionId, "planning", `已生成执行计划：${plan.steps.length} 个步骤`, 25);
          onProgress?.({ type: "status", phase: "planning", detail: `已生成执行计划：${plan.steps.length} 个步骤`, progress: 25 });

          // ── For complex plans (5+ steps), offer DAG execution context ──
          if (plan.steps.length >= 5) {
            try {
              // Inline DAG conversion: each PlanStep becomes a DAGNode
              const dagNodes = plan.steps.map((step) => ({
                id: step.id,
                action: step.description,
                skill: step.toolHint,
                dependencies: step.dependsOn ?? [],
                params: {},
                timeout: 30000,
              }));
              planContext += `\n\n[DAG任务图] 该计划已转换为DAG任务图，共 ${dagNodes.length} 个节点，支持并行执行无依赖步骤。`;
            } catch { /* dag conversion failed */ }
          }

          // ── Swarm delegation: delegate to specialized agent if plan has clear tool group ──
          if (this.swarmOrchestrator) {
            const delegatedContext = await this.trySwarmDelegation(plan, effectiveMessage, sessionId);
            if (delegatedContext) {
              planContext += "\n\n" + delegatedContext;
            }

            // ── ACP Delegation: try external agent delegation if swarm didn't handle it ──
            if (this.acpHandler && !delegatedContext) {
              try {
                const acpAgent = this.acpHandler.findBestDelegate(effectiveMessage);
                if (acpAgent) {
                  const acpResult = await this.acpHandler.delegate({
                    fromAgent: "evoclaw-main",
                    toAgent: acpAgent.id,
                    task: effectiveMessage,
                    priority: "normal",
                    timeoutMs: 60000,
                  });
                  // ACP-FIX：只有委派结果携带**实质输出**（output/summary/文本结果）时
                  // 才注入 planContext。本地代理 executeLocalDelegation 只回
                  // {status:"delegated", suggestedTools, message:"Task delegated..."}——
                  // 没有实际执行结果（本地代理并未跑过任务）。把这段提示注入计划后，
                  // 模型会误信「任务已被子代理完成」，直接复述提示、一条工具都不跑
                  // （eval10-t04 实例：ESM 模块任务 20s 结束、文件未产出）。
                  // 远程/有实产结果的委派保持原行为。
                  const acpOut = (acpResult.result ?? {}) as Record<string, unknown>;
                  const hasSubstance = ["output", "summary", "result", "text"].some(
                    (k) => typeof acpOut[k] === "string" && (acpOut[k] as string).length > 20
                  );
                  if (acpResult.success && acpOut && hasSubstance) {
                    planContext += `\n\n[ACP委派] 任务已委派给 ${acpAgent.name}。${JSON.stringify(acpResult.result)}`;
                  }
                }
              } catch (err) {
                asyncErr(`[AgentModelExecutor] ACP delegation failed: ${err}\n`);
              }
            }
          }
        } else {
          asyncErr(`[AgentModelExecutor] Plan validation failed: ${validation.issues.join("; ")}\n`);
        }
      } catch (err) {
        asyncErr(`[AgentModelExecutor] Planning failed: ${err}\n`);
      }
    }

    // P0-3 缓存稳定化（2026-10-16）：易变成分（画像/记忆/计划/工具链/日期）全部并入
    // **动态尾**（第二条 system 消息），稳定主体（buildSystemPrompt）保持逐轮
    // 字节恒定。记忆不再交给 ContextEngine.assembleContext 拼进 frozen 段
    // （旧行为每轮随检索结果漂移 frozen hash），改由动态尾携带——同一份内容
    // 只出现一次（tail），CE 的 system 消息因此也保持稳定。
    // 日期上下文从 system-prompt.ts frozen 主体移出，跨日变化只影响动态尾。
    // P0-1 性能优化（2026-11-04）：时区进程内恒定、日期字符串天级不变——
    // 模块级缓存（local-time.ts），输出字节与旧实现完全一致。
    const _tz = getProcessTimeZone();
    const _dateStr = getCachedLocaleDateString();
    const dateContext = `## Current Date & Time\nToday is: ${_dateStr} (timezone: ${_tz})\nWhen the user says '今天/昨天/明天/前天/后天' etc., interpret them as actual dates based on the date above.`;
    let dynamicSystemTail = [
      dateContext,
      personaContext,
      memoryContext,
      steerContext,
      planContext ? "\n\n[执行计划]\n" + planContext : "",
      staleContext ? "\n\n[上下文陈旧警告]\n" + staleContext : "",
      chainContext,
      // before_agent_start 插件追加的上下文（如跨会话记忆恢复）。
      // 放在动态尾而非稳定主体，保持前缀缓存逐轮字节恒定。
      pluginAppendSystemContext,
      // before_prompt_build 插件的前置/追加内容（Memory Enhancer 恢复、
      // Conversation Summarizer 摘要、Claude Code Tools 指引）。
      pluginPromptPrepend,
      pluginPromptAppend,
    ].filter(Boolean).join("");

    // ── Structured Output: inject schema instruction if applicable ──
    // ★ 2026-10-28 修复（v5 Task 5/8/10 事故）：旧触发词（格式/format/json/
    //   structured/schema/表格/table）过于宽泛——复杂任务里"用表格呈现"
    //   "返回 JSON 格式"等交付物/验证要求会把整个对话劫持成"只输出 JSON
    //   总结"模式（实测 0 工具调用、纯 JSON 总结声称写文件成功、文件从未
    //   落盘）。现在只认明确的结构化输出请求：JSON 后必须跟 格式/形式/总结/
    //   结果/数据/回复/呈现 等"输出形态"词，避免 "验证返回 JSON 且字段完整"
    //   这类服务行为描述误触发。
    if (this.structuredOutputParser && this.schemaRegistry) {
      const structuredHint = effectiveMessage.match(
        /(?:以|用|输出|返回|给我)\s*(?:json|JSON)\s*(?:格式|形式|总结|结果|数据|回复|呈现)|structured\s*output|结构化输出/i,
      );
      if (structuredHint) {
        const schema = this.schemaRegistry.get("task-result");
        if (schema) {
          const schemaInstruction = this.structuredOutputParser.formatSchemaForPrompt(schema);
          // P0-3：schema 说明属于动态内容——直接并入动态尾（此刻 planContext 已冻结，
          // 再往 planContext 追加不会进入任何 system 段，属死代码）。
          dynamicSystemTail += "\n\n" + schemaInstruction;
        }
      }
    }

    // ── Semantic intent detection + real-time search pre-processing ──
    const searchDeps: SearchPreprocessorDeps = {
      registry: this.registry!,
      registeredTools: this.registeredTools,
      stripWebNoiseFn: AgentModelExecutor.stripWebNoise,
    };
    let newsContext: string;
    let searchReason: string;
    let shouldSearch: boolean;
    if (tracing?.isEnabled()) {
      ({ newsContext, searchReason, shouldSearch } = await tracing.withSpan("agent.search.preprocess", async (s: Span) => {
        s.setAttribute("session.id", sessionId);
        s.setAttribute("message.length", message.length);
        return preprocessSearchFn(searchDeps, message, onProgress);
      }));
    } else {
      ({ newsContext, searchReason, shouldSearch } = await preprocessSearchFn(searchDeps, message, onProgress));
    }

    // ── Build enhanced message with search context and task-type hints ──
    const finalEnhancedMessage = buildEnhancedMessageFn(message, newsContext, searchReason, shouldSearch);

    if (newsContext) {
      asyncLog(`[AgentModelExecutor] News context added: ${newsContext.length} chars for session "${sessionId}"\n`);
    }

    const enabledProviders = this.providers.filter((p) => p.enabled).sort((a, b) => a.order - b.order);
    asyncLog(`[AgentModelExecutor] Session "${sessionId}": ${enabledProviders.length} enabled providers, message length: ${finalEnhancedMessage.length} chars, history turns: ${(this.conversationHistory.get(sessionId) || []).length}\n`);

    // ── CopilotRouter: route simple tasks to cheaper models ──
    // Inspired by Hermes's stable/ephemeral prompt separation and OpenClaw's
    // model routing. When a simple task is detected, downgrade to a cheaper
    // model to save costs while preserving quality for complex tasks.
    let routedProviders = enabledProviders;
    let routingDecision: RoutingDecision | null = null;

    if (enabledProviders.length > 0) {
      const primaryProvider = enabledProviders[0];
      // ★ 传 provider.id（不是 provider.provider 类型名）：CopilotRouter 的
      //   userProviders 以 id 为键，用类型名比较会让 shouldDowngrade 永远为真。
      routingDecision = this.copilotRouter
        ? this.copilotRouter.route(effectiveMessage, primaryProvider.model, primaryProvider.id)
        : null;

      // ── Plugin hook: before_model_resolve ──
      // ★ 2026-11-23 接线：该钩子此前零派发点，内置 copilot-router 插件是死码。
      //   插件可覆盖路由决策（自定义规则 / 成本策略）；未覆盖时沿用内联路由。
      if (this.pluginManager?.hasHooks("before_model_resolve")) {
        try {
          const { merged } = await this.pluginManager.runHooksMerged({
            type: "before_model_resolve",
            context: { sessionId, agentId, channel },
            text: effectiveMessage,
            model: routingDecision?.routedModel ?? primaryProvider.model,
            provider: routingDecision?.routedProvider ?? primaryProvider.id,
          });
          const resolved = merged as Partial<{ model: string; provider: string }>;
          if (resolved.model || resolved.provider) {
            const base = routingDecision ?? {
              shouldDowngrade: false,
              originalModel: primaryProvider.model,
              originalProvider: primaryProvider.id,
              routedModel: primaryProvider.model,
              routedProvider: primaryProvider.id,
              reason: "before_model_resolve plugin override",
            };
            routingDecision = {
              ...base,
              routedModel: resolved.model ?? base.routedModel,
              routedProvider: resolved.provider ?? base.routedProvider,
              shouldDowngrade:
                (resolved.model ?? base.routedModel) !== primaryProvider.model ||
                (resolved.provider ?? base.routedProvider) !== primaryProvider.id,
              reason: "before_model_resolve plugin override",
            };
          }
        } catch (err) {
          asyncErr(`[AgentModelExecutor] before_model_resolve hook failed: ${err}\n`);
        }
      }

      if (routingDecision?.shouldDowngrade) {
        // 命中目标 provider 时把它提到队首，并只改它的 model；找不到时
        // 退化为「沿用原 provider、只换 model」（如自定义规则指定了别名模型）。
        const targetId = routingDecision.routedProvider;
        const targetIdx = enabledProviders.findIndex((p) => p.id === targetId);
        if (targetIdx >= 0) {
          const target = enabledProviders[targetIdx];
          const rest = enabledProviders.filter((_, i) => i !== targetIdx);
          routedProviders = [{ ...target, model: routingDecision.routedModel }, ...rest];
        } else {
          routedProviders = [
            { ...primaryProvider, model: routingDecision.routedModel },
            ...enabledProviders.slice(1),
          ];
        }
        asyncLog(
          `[AgentModelExecutor] CopilotRouter: downgrading ${routingDecision.originalProvider}/${routingDecision.originalModel}` +
          ` → ${routingDecision.routedProvider}/${routingDecision.routedModel} (${routingDecision.reason})\n`,
        );
      } else if (routingDecision) {
        asyncLog(`[AgentModelExecutor] CopilotRouter: no downgrade (${routingDecision.reason})\n`);
      }
    }

    // ── IterationBudget: reset for new turn ──
    // Each user turn gets a fresh iteration budget. The budget is consumed
    // by tool calls in the LLM loop and supports Grace Call when exhausted.
    this.resetIterationBudget(sessionId);

    if (routedProviders.length > 0) {
      const primaryProvider = routedProviders[0];
      taskStatusTracker.set(sessionId, "thinking", `正在调用 ${primaryProvider.name} (${primaryProvider.model})...`, 30);
      const result = await this.tryCallLLM(finalEnhancedMessage, systemPrompt, installedSkills, routedProviders, startTime, sessionId, pendingPermissions, context?.attachments as Array<{ name: string; type: string; size: number; data?: string | null }> | undefined, onProgress, !!newsContext, channel, dynamicSystemTail || undefined, skillsMessage || undefined, message);
      if (result) {
        // ★ P1-2 清理：主路径 LLM 调用成功后立即删除预加热条目——否则
        //   (a) Map 项随成功轮累积不释放； (b) 熔断边界场景（下一轮开始时
        //   跳过硬失败路径直接走兜底）会 await 到**上一轮**的过期 promise，
        //   把「对旧消息的判读」当成新消息的回复。
        this.pendingSkillDispatch.delete(sessionId);
        taskStatusTracker.set(sessionId, "done", "响应完成", 100);
        onProgress?.({ type: "final", phase: "done", detail: "响应完成", progress: 100, reply: result.reply, tokensUsed: result.tokensUsed, duration: result.duration });
        // Token 用量记账统一由 llm-caller 在**每次 LLM 调用**后逐条写入
        // （主循环/grace/总结/恢复 4 处 record，含 cache 命中明细）——
        // 此处**不再**二次记录：旧实现在本轮所有调用的 total_tokens 之和
        // 上又写一条「inputTokens=tokensUsed、outputTokens=tokensUsed-contextTokens」，
        // 同一轮被计 2 遍以上且量纲错（total_tokens 当 inputTokens 用），
        // WebUI TokenUsagePage 总量/成本/cacheHitRate 全部虚高。
        // 本方法保留给 skill-fallback 本地路径（LLM 全挂时 llm-caller 无记录）。
        const timestamp = new Date().toLocaleString("zh-CN", {
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        });
        const reply = `📅 ${timestamp}\n\n${AgentModelExecutor.collapseNewlines(result.reply)}`;
        // Save the interaction to long-term memory (and mirror into the
        // vector store when the memory hub exposes remember()).
        this.rememberInteraction(message.slice(0, 200), reply.slice(0, 200), sessionId);

        // ── Guardrails: output validation ──
        let guardrailedReply = reply;
        if (this.guardrailsManager && guardrailedReply) {
          const outputCheck = this.guardrailsManager.checkOutput(guardrailedReply);
          if (!outputCheck.passed && outputCheck.severity === "high") {
            guardrailedReply = `[输出安全过滤] ${outputCheck.reason}`;
          } else if (outputCheck.sanitizedOutput) {
            guardrailedReply = outputCheck.sanitizedOutput;
          }
        }

        // ── Plugin hook: before_agent_reply ──
        // ★ 2026-11-23 接线：此前零派发点，Response Validator 的自动修复
        //   （截断补注、重复句清理）、Code Analyzer 的回复期报告全部失效。
        // 位置在 guardrails 之后、返回之前：插件只处理已通过安全过滤的文本，
        // 且改写结果直接作为最终回复。合成回复（syntheticReply）可整轮接管。
        if (this.pluginManager?.hasHooks("before_agent_reply") && guardrailedReply) {
          try {
            const replyMessages = [
              ...(this.conversationHistory.get(sessionId) || []).map((m) => ({
                role: m.role,
                content: m.content,
              })),
              { role: "assistant", content: guardrailedReply },
            ];
            const { merged } = await this.pluginManager.runHooksMerged({
              type: "before_agent_reply",
              context: { sessionId, agentId, channel },
              messages: replyMessages,
              model: this.getActiveModelName() ?? "unknown",
              provider: "auto",
            });
            const mergedBAR = merged as Partial<{
              syntheticReply: string;
              appendSystemContext: string;
            }>;
            if (typeof mergedBAR.syntheticReply === "string" && mergedBAR.syntheticReply.length > 0) {
              guardrailedReply = mergedBAR.syntheticReply;
            } else {
              // 插件按约定原地修改 messages 末条 assistant 内容（Response
              // Validator 就是这样修截断的），取其结果作为最终回复。
              const lastAssistant = [...replyMessages].reverse().find((m) => m.role === "assistant");
              if (typeof lastAssistant?.content === "string" && lastAssistant.content.length > 0) {
                guardrailedReply = lastAssistant.content;
              }
            }
          } catch (err) {
            asyncErr(`[AgentModelExecutor] before_agent_reply hook failed: ${err}\n`);
          }
        }

        // ── Structured Output: parse if schema is requested ──
        if (this.structuredOutputParser && this.schemaRegistry) {
          // Check if the conversation hints at structured output need
          const structuredHint = effectiveMessage.match(/(?:格式|format|json|structured|schema|表格|table)/i);
          if (structuredHint) {
            const schema = this.schemaRegistry.get("task-result");
            if (schema && guardrailedReply) {
              const parsed = this.structuredOutputParser.parse(guardrailedReply, schema);
              if (parsed.success && parsed.data) {
                guardrailedReply = JSON.stringify(parsed.data, null, 2);
              }
            }
          }
        }

        // ── Observability: end trace ──
        if (this.observability && currentTraceId) {
          this.observability.endTrace(currentTraceId);
        }

        // ★ 2026-10-11：这里原来是逐字段手抄的返回对象，漏掉了
        //   `contextTokensEstimated` / `contextLimit` / `contextLimitSource`
        //   / `thinkingTrace` —— 上游（gateway 的终结 done 事件）明明在用
        //   这几个字段，却永远拿到 undefined：前端「上下文窗口分母来源」
        //   标注（user/provider/catalog/fallback）从未显示过，最终思考轨迹
        //   也传不到前端。改为展开 result 再覆盖，新增字段自动透传，不再漏。
        //
        // ★ 2026-10-14 修复：此 guardrails 包装 return 此前**绕过了 agent_end**
        //   （插件钩子 + EventBus 发布只存在于下面 LLM 不可用的兜底分支）——
        //   正常 LLM 路径的 agent_end 从未发布过，MemoryCurator 会话策展、
        //   dialectic 用户建模、agent_end 插件钩子在主路径上全部静默失效。
        //   现在两条出口统一先发 agent_end 再返回。
        const guardedResult = {
          ...result,
          reply: guardrailedReply,
          permissionRequests:
            pendingPermissions.length > 0 ? [...pendingPermissions] : [],
          contextLimit: effectiveContextWindow,
          contextLimitSource: resolvedContextWindow.source,
        };
        this.runAgentEndHook(sessionId, agentId, channel, {
          reply: guardrailedReply,
          tokensUsed: result.tokensUsed,
          duration: Date.now() - startTime,
          permissionRequests: guardedResult.permissionRequests,
        });
        this.eventBus.publish("agent_end", {
          userMessage: message,
          agentResponse: guardrailedReply,
          sessionId,
          context: { agentId, channel },
        }, "agent-model-executor").catch(err => asyncErr(`[AgentModelExecutor] agent_end event publish failed: ${err}\n`));
        return guardedResult;
      }
    }

    // LLM unavailable: try skill-based execution for actionable tasks
    taskStatusTracker.set(sessionId, "error", "模型服务暂不可用，切换到本地规则响应", 60);
    const msg = message.toLowerCase();
    if (this.hasActionIntent(message)) {
      asyncLog(`[AgentModelExecutor] LLM unavailable, trying skill-based execution for: "${message.slice(0, 80)}"\n`);
    }
    // P1-2：LLM 全 provider 熔断兜底——await 之前并行预热的 SkillDispatcher
    // 结果（命中则直接返回技能执行结果，未命中则由 generateChatResponse 兜底）。
    // 主路径（LLM 可用）不经过这里，技能结果被丢弃前 Map 清项防内存泄漏。
    {
      const pending = this.pendingSkillDispatch.get(sessionId);
      this.pendingSkillDispatch.delete(sessionId);
      if (pending) {
        try {
          const skillResult = await pending as
            | { reply?: string; tokensUsed?: number; duration?: number; permissionRequests?: unknown[]; toolsExecuted?: boolean }
            | undefined;
          if (skillResult?.reply) {
            const out = skillResult.reply;
            asyncLog(`[AgentModelExecutor] P1-2: skill preheat hit on LLM-fallback, returning skill output\n`);
            this.rememberInteraction(message.slice(0, 200), out.slice(0, 200), sessionId);
            this.recordTokenUsage(sessionId, "local", "skill-preheat", skillResult.tokensUsed ?? 0, skillResult.tokensUsed ?? 0, Date.now() - startTime, channel);
            return {
              reply: out,
              tokensUsed: skillResult.tokensUsed ?? 0,
              duration: skillResult.duration ?? Date.now() - startTime,
              permissionRequests: (skillResult.permissionRequests ?? []) as Array<{ id: string; operation: string; description: string; target: string }>,
              // chat() 出口契约的必填字段（2026-11-06 构建修复：此前漏传导致
              // @evoclaw/agent 编译失败，整个仓库 build/pm2 重启被阻塞）。
              toolsExecuted: skillResult.toolsExecuted ?? false,
            };
          }
        } catch {
          // 预热 promise 异常已在其 .catch 中记录；这里兜底继续走 generateChatResponse
        }
      }
    }
    let reply = AgentModelExecutor.collapseNewlines(await this.generateChatResponse(message, msg, installedSkills, skillManager, pendingPermissions));
    const tokensUsed = this.estimateTokenCount(systemPrompt + message + reply);
    // Record token usage for fallback skill-based execution
    this.recordTokenUsage(sessionId, "local", "skill-fallback", tokensUsed, tokensUsed, Date.now() - startTime, channel);

    // Add timestamp prefix to the reply
    const timestamp = new Date().toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    reply = `📅 ${timestamp}\n\n${reply}`;
    
    // Save important interaction to long-term memory
    this.rememberInteraction(message.slice(0, 200), reply.slice(0, 200), sessionId);

    // ── Guardrails: output validation ──
    if (this.guardrailsManager && reply) {
      const outputCheck = this.guardrailsManager.checkOutput(reply);
      if (!outputCheck.passed && outputCheck.severity === "high") {
        reply = `[输出安全过滤] ${outputCheck.reason}`;
      } else if (outputCheck.sanitizedOutput) {
        reply = outputCheck.sanitizedOutput;
      }
    }

    // ── Plugin hook: before_agent_reply（skill-fallback 出口同样派发）──
    if (this.pluginManager?.hasHooks("before_agent_reply") && reply) {
      try {
        const replyMessages = [{ role: "assistant", content: reply }];
        const { merged } = await this.pluginManager.runHooksMerged({
          type: "before_agent_reply",
          context: { sessionId, agentId, channel },
          messages: replyMessages,
          model: this.getActiveModelName() ?? "unknown",
          provider: "local",
        });
        const synthetic = (merged as Partial<{ syntheticReply: string }>).syntheticReply;
        if (typeof synthetic === "string" && synthetic.length > 0) {
          reply = synthetic;
        } else {
          const lastAssistant = [...replyMessages].reverse().find((m) => m.role === "assistant");
          if (typeof lastAssistant?.content === "string" && lastAssistant.content.length > 0) {
            reply = lastAssistant.content;
          }
        }
      } catch (err) {
        asyncErr(`[AgentModelExecutor] before_agent_reply hook failed (fallback path): ${err}\n`);
      }
    }

    // ── Observability: end trace ──
    if (this.observability && currentTraceId) {
      this.observability.endTrace(currentTraceId);
    }

    // ── Plugin hook: agent_end ──
    const finalResult = { reply, tokensUsed, duration: Date.now() - startTime, permissionRequests: [...pendingPermissions], toolsExecuted: false, contextLimit: effectiveContextWindow, contextLimitSource: resolvedContextWindow.source };
    if (tracing?.isEnabled()) {
      await tracing.withSpan("agent.plugin.end", async (s: Span) => {
        s.setAttribute("session.id", sessionId);
        s.setAttribute("tokens.used", tokensUsed);
        this.runAgentEndHook(sessionId, agentId, channel, finalResult);
      });
    } else {
      this.runAgentEndHook(sessionId, agentId, channel, finalResult);
    }

    // ── Publish agent_end to EventBus (enables memory curation & other subscribers) ──
    this.eventBus.publish("agent_end", {
      userMessage: message,
      agentResponse: reply,
      sessionId,
      context: { agentId, channel },
    }, "agent-model-executor").catch(err => asyncErr(`[AgentModelExecutor] agent_end event publish failed: ${err}\n`));

    return finalResult;
    } finally {
      // Mark session as idle so heartbeat can resume
      this.markSessionIdle(sessionId);
      this._currentTraceIds.delete(sessionId);
      // 清除会话级上下文引擎结果，避免跨会话泄漏
      this._contextEngineResults.delete(sessionId);
      // 仅当登记的仍是本轮 controller 时才清除：重叠 chat()（客户端重发 /
      // cancel 后立刻新发 / durable resume 与旧 turn 收尾重叠）会让旧 turn 的
      // finally 无条件 delete 掉新 turn 的 controller，使新 turn 不可取消、
      // isSessionBusy() 误报空闲、round-boundary 中止检查失效。
      this.clearSessionAbortController(sessionId, controller);
    }
  }

  /** Run the agent_end plugin hook asynchronously (fire and forget) */
  private runAgentEndHook(
    sessionId: string,
    agentId: string,
    channel: string,
    result: { reply: string; tokensUsed: number; duration: number; permissionRequests: Array<{ id: string; operation: string; description: string; target: string }> },
  ): void {
    if (!this.pluginManager?.hasHooks("agent_end")) return;
    // ★ 2026-11-23 P2 修复：此前只传 [{role:"assistant"}] + toolCalls:0，
    //   Conversation Summarizer 的 userTurnCount 恒为 0（永不触发摘要），
    //   Cost Tracker 拿不到模型名（恒按通用价估算）。
    //   现在：真实会话历史 + 本轮模型 + 真实工具调用数。
    const history = this.conversationHistory.get(sessionId) || [];
    const toolCalls = history.reduce((n, m) => n + (Array.isArray((m as { tool_calls?: unknown[] }).tool_calls) ? (m as { tool_calls: unknown[] }).tool_calls.length : 0), 0);
    const messages = [
      ...history.map((m) => ({ role: m.role, content: m.content })),
      { role: "assistant", content: result.reply },
    ];
    this.pluginManager.runHooks({
      type: "agent_end",
      context: { sessionId, agentId, channel },
      messages,
      metadata: {
        tokensUsed: result.tokensUsed,
        duration: result.duration,
        toolCalls,
        success: true,
        model: this.getActiveModelName(),
      },
    }).catch(err => asyncErr(`[AgentModelExecutor] agent_end hook failed: ${err}\n`));
  }

  /** Run the session_end plugin hook asynchronously (fire and forget) */
  private runSessionEndHook(sessionId: string, reason: "completed" | "timeout" | "error" | "reset" | "new_session"): void {
    if (!this.pluginManager?.hasHooks("session_end")) return;
    const agentId = this._currentAgentBySession.get(sessionId) ?? "default";
    this.pluginManager
      .runHooks({
        type: "session_end",
        context: { sessionId, agentId },
        reason,
      })
      .catch((err) => asyncErr(`[AgentModelExecutor] session_end hook failed: ${err}\n`));
  }

  /** Asynchronously save an interaction to long-term memory */
  private rememberInteraction(userMsg: string, agentReply: string, sessionId: string): void {
    if (!this.memoryHub) {
      asyncErr(`[AgentModelExecutor] rememberInteraction: memoryHub is null\n`);
      return;
    }
    try {
      // 借鉴 TencentDB-Agent-Memory 的 before_message_write hook：
      // 写入 L0 / LongTermMemory 前剥离召回标签，防止召回内容污染历史。
      // 召回时注入的 <relevant-memories> 和 <task-canvas> 只对当前轮次可见，
      // 不应进入长期记忆（否则后续召回会"召回召回"，形成正反馈噪音）。
      const cleanUserMsg = this.memoryHub.stripRecallTagsFromHistory
        ? (() => {
            const tmp: Array<{ content?: string }> = [{ content: userMsg }];
            this.memoryHub!.stripRecallTagsFromHistory!(tmp);
            return (tmp[0].content as string) ?? userMsg;
          })()
        : userMsg;
      const cleanAgentReply = this.memoryHub.stripRecallTagsFromHistory
        ? (() => {
            const tmp: Array<{ content?: string }> = [{ content: agentReply }];
            this.memoryHub!.stripRecallTagsFromHistory!(tmp);
            return (tmp[0].content as string) ?? agentReply;
          })()
        : agentReply;

      const content = `User: ${cleanUserMsg}\nAgent: ${cleanAgentReply}`;
      const entry: Omit<import("@evoclaw/core").MemoryEntry, "id" | "createdAt" | "accessedAt"> = {
        content,
        type: "conversation",
        metadata: {
          source: "chat",
          sessionId,
          userId: "default",
          tags: ["chat"],
          importance: 0.4,
          associations: [],
          entities: [],
        },
        ttl: 7 * 24 * 3600 * 1000, // 7 days
        embedding: null,
      };
      const useRemember = !!this.memoryHub.remember;
      const useLayered = !!this.memoryHub.captureTurnToLayeredMemory;
      asyncLog(`[AgentModelExecutor] rememberInteraction: session=${sessionId} useRemember=${useRemember} useLayered=${useLayered}\n`);
      // Prefer memory hub's remember() so the entry is mirrored into the
      // vector store (Transformers embeddings). Fallback to longTerm.store
      // when remember() is not provided by the injected hub.
      const persist = this.memoryHub.remember
        ? this.memoryHub.remember(entry)
        : this.memoryHub.getLongTerm().store({
            ...entry,
            id: `mem-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
            createdAt: new Date(),
            accessedAt: new Date(),
          } as import("@evoclaw/core").MemoryEntry);
      persist.then((stored) => {
        asyncLog(`[AgentModelExecutor] Memory saved: id=${stored.id} session=${sessionId}\n`);
      }, (err) => {
        asyncErr(`[AgentModelExecutor] Memory save failed: ${err}\n`);
      });

      // 同时写入分层记忆（L0→L1→L2→L3），由 LayeredMemory 内部周期触发 L2/L3 聚合。
      // 失败 best-effort，不影响主流程。
      if (this.memoryHub.captureTurnToLayeredMemory) {
        this.memoryHub.captureTurnToLayeredMemory({
          userText: cleanUserMsg,
          assistantText: cleanAgentReply,
          sessionKey: sessionId,
        }).catch(err => {
          asyncErr(`[AgentModelExecutor] LayeredMemory captureTurn failed: ${err}\n`);
        });
      }
    } catch (err) {
      asyncErr(`[AgentModelExecutor] rememberInteraction threw: ${err}\n`);
    }
  }

  private getTaskAnalyzerDeps(): TaskAnalyzerDeps {
    return {
      providers: this.providers,
      config: this.config,
      persona: this.persona,
      conversationHistory: this.conversationHistory,
      callLLMOnce: this.callLLMOnce.bind(this),
      tryCallLLM: this.tryCallLLM.bind(this),
      buildSystemPrompt: this.buildSystemPrompt.bind(this),
      generateChatResponse: this.generateChatResponse.bind(this),
      estimateTokenCount: this.estimateTokenCount.bind(this),
      resolveService: <T>(name: string) => this.registry?.resolveService<T>(name) as T | undefined,
      // eval23 o09 事故修复（2026-10-18）：子任务执行前领新迭代预算，
      // 避免与父 turn 共享已耗尽的 budget 导致「迭代预算已耗尽（0 轮）」。
      resetIterationBudget: this.resetIterationBudget.bind(this),
    };
  }

  /**
   * LLM-driven task understanding: delegates to task-analyzer module.
   */
  private async analyzeUserIntent(message: string, sessionId: string): Promise<string[]> {
    return analyzeUserIntentFn(this.getTaskAnalyzerDeps(), message, sessionId);
  }

  /**
   * LLM-driven task decomposition: delegates to task-analyzer module.
   */
  private async decomposeTaskWithLLM(message: string, maxSubtasks: number): Promise<Array<{ id: string; description: string }>> {
    return decomposeTaskWithLLMFn(this.getTaskAnalyzerDeps(), message, maxSubtasks);
  }

  private parseMultipleTasks(message: string): string[] {
    return parseMultipleTasksFn(message);
  }

  private async handleMultipleTasks(
    tasks: string[],
    sessionId: string,
    pendingPermissions: Array<{ id: string; operation: string; description: string; target: string }>,
    startTime: number,
    attachments?: Array<{ name: string; type: string; size: number; data?: string | null }>,
    onProgress?: AgentProgressCallback,
    channel?: string
  ): Promise<{ reply: string; tokensUsed: number; duration: number; permissionRequests: Array<{ id: string; operation: string; description: string; target: string }>; toolsExecuted: boolean }> {
    return handleMultipleTasksFn(this.getTaskAnalyzerDeps(), tasks, sessionId, pendingPermissions, startTime, attachments, onProgress, channel);
  }

  private decomposeTaskForAutoSplit(message: string, maxSubtasks: number): Array<{ id: string; description: string }> {
    return decomposeTaskForAutoSplitFn(message, maxSubtasks);
  }

  private async executeSubtasksFromCheckpoint(
    checkpoint: TaskCheckpoint,
    sessionId: string,
    pendingPermissions: Array<{ id: string; operation: string; description: string; target: string }>,
    startTime: number,
    attachments: Array<{ name: string; type: string; size: number; data?: string | null }> | undefined,
    onProgress?: AgentProgressCallback,
    channel?: string
  ): Promise<{ reply: string; tokensUsed: number; duration: number; permissionRequests: Array<{ id: string; operation: string; description: string; target: string }>; toolsExecuted: boolean; files?: Array<{ path: string; size: number; downloadUrl: string }> } | null> {
    return executeSubtasksFromCheckpointFn(this.getTaskAnalyzerDeps(), checkpoint, sessionId, pendingPermissions, startTime, attachments, onProgress, channel);
  }

  // ── Slash Command Handler: intercept /command before LLM ──
  private async handleSlashCommand(
    message: string,
    sessionId: string,
    startTime: number,
  ): Promise<{ reply: string; tokensUsed: number; duration: number; permissionRequests: Array<{ id: string; operation: string; description: string; target: string }>; toolsExecuted: boolean; files?: Array<{ path: string; size: number; downloadUrl: string }>; injectedMessage?: string } | null> {
    const deps: SlashCommandDeps = {
      persona: this.persona,
      providers: this.providers,
      config: this.config,
      registeredTools: this.registeredTools,
      conversationHistory: this.conversationHistory,
      sequentialThinkingHistory: this.sequentialThinkingHistory,
      workspacePath: this.workspacePath,
      thinkingLevel: this.thinkingLevel,
      autoCompactionEnabled: this.autoCompactionEnabled,
      // 用于 /health 区分「已注册工具数」与「当前实际下发数」
      buildDispatchedTools: (msg?: string) => this.buildOpenAITools(msg),
      registry: this.registry,
      memoryHub: this.memoryHub,
      compactionManager: this.compactionManager,
      compactHistory: async (sid) => compactConversationHistoryFn(this.getSessionPersistenceDeps(), sid),
      // ★ Q1：/reset、/new 清当前会话持久层（transcript + JSONL），否则下一轮重载复活旧上下文
      clearSessionContext: (sid) => clearSessionContextFn(this.getSessionPersistenceDeps(), sid),
      sessionManager: this.sessionManager,
      executionCheckpointStore: this.executionCheckpointStore,
      humanApprovalManager: this.humanApprovalManager ?? undefined,
      evalRunner: this.evalRunner ?? undefined,
      cronSuggestionManager: this.registry.resolveService("cronSuggestionManager") as import("./slash-commands").CronSuggestionManagerLike | undefined,
      blueprintCatalog: this.registry.resolveService("blueprintCatalog") as import("./slash-commands").BlueprintCatalogLike | undefined,
      durableTaskRunner: this.durableRunner,
      // ── Hermes products 对齐（hermes-alignment-round2 Step 2）：
      // /btw 侧问通道（callAuxLLM 回退链，task="side_question"）；/review 后台评审
      // fork 通道（runBackgroundReview + callLLMOnce 单次调用，见 runReviewFork）。
      sideQuestionFn: async (req) => {
        const main = this.providers.find((p) => p.enabled) ?? this.providers[0];
        if (!main) throw new Error("侧问通道不可用：无已启用模型");
        const aux = await callAuxLLM(
          {
            task: "side_question",
            messages: [{
              role: "user",
              content: req.transcript
                ? `[主会话摘录]\n${req.transcript}\n\n[侧问] ${req.question}`
                : `[侧问] ${req.question}`,
            }],
          },
          {
            provider: main.provider,
            model: main.model,
            apiKey: main.apiKey ?? undefined,
            baseUrl: main.baseURL ?? undefined,
          },
          this.buildAuxChatFn(sessionId),
          this.buildAuxConfig(),
        );
        return { answer: aux.content, tokensUsed: aux.usage?.totalTokens ?? 0 };
      },
      reviewForkFn: (snapshot) => this.runReviewFork(sessionId, snapshot),
      skillLearner: this.skillLearner,
    };
    const result = await handleSlashCommandFn(deps, message, sessionId, startTime);
    if (!result) return null;
    // Apply side-effect: update thinking level if changed
    if (result.thinkingLevel) {
      this.thinkingLevel = result.thinkingLevel;
    }
    return {
      reply: result.reply,
      tokensUsed: result.tokensUsed,
      duration: result.duration,
      permissionRequests: result.permissionRequests,
      toolsExecuted: result.toolsExecuted,
      files: result.files,
      // /plan 注入消息透出给 chat() 主循环（计划模式提示词替换用户消息）。
      injectedMessage: result.injectedMessage,
    };
  }

  /**
   * P6：为 MCP sampling 构造 LLM 回调。
   *
   * 远端 MCP server 通过 sampling/createMessage 请求本客户端代调 LLM。这里只做
   * **单次** callLLMOnce（可携带 server 提供的 tools），不读取也不写入主会话
   * history / system prompt，避免远端请求污染会话上下文与 prompt 缓存。
   * token 记账在固定 sessionId "mcp-sampling" 下，保持单点收口。
   */
  createMcpSamplingLlm(): (req: {
    model?: string;
    systemPrompt?: string;
    messages: Array<{ role: "user" | "assistant"; content: string }>;
    maxTokens: number;
    temperature?: number;
    stopSequences?: string[];
    tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
    signal?: AbortSignal;
  }) => Promise<{
    model: string;
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: string | Record<string, unknown> }>;
    usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
  }> {
    return async (req) => {
      const main = this.providers.find((p) => p.enabled) ?? this.providers[0];
      if (!main) throw new Error("MCP sampling 不可用：无已启用模型");
      const model = req.model ?? main.model;
      if (!model) throw new Error("MCP sampling 不可用：无可用模型名");

      const providerConfig: ProviderConfig = {
        ...main,
        model,
        maxTokens: req.maxTokens,
        temperature: req.temperature ?? 0,
        timeout: 30_000,
      };
      const messages: Array<{ role: string; content: string }> = req.systemPrompt
        ? [{ role: "system", content: req.systemPrompt }, ...req.messages]
        : [...req.messages];
      const tools = (req.tools ?? []).map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description ?? "",
          parameters: t.inputSchema ?? { type: "object", properties: {} },
        },
      }));

      const deps = req.signal
        ? { ...this.getLLMCallerDeps(), abortSignal: req.signal }
        : this.getLLMCallerDeps();
      const result = await callLLMOnceFn(
        providerConfig,
        messages,
        tools,
        tools.length > 0 ? "auto" : "none",
        undefined,
        deps,
      );
      if (!result) throw new Error("MCP sampling LLM 返回空结果");

      const promptTokens = result.promptTokens ?? 0;
      const totalTokens = result.tokensUsed ?? 0;
      this.recordTokenUsage(
        "mcp-sampling",
        providerConfig.provider,
        model,
        promptTokens,
        Math.max(0, totalTokens - promptTokens),
        result.responseMs ?? 0,
      );

      const toolCalls = result.message?.tool_calls?.map((tc) => ({
        id: tc.id,
        name: tc.function.name,
        arguments: tc.function.arguments,
      }));
      return {
        model,
        text: result.message?.content ?? "",
        ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
        usage: {
          promptTokens,
          completionTokens: Math.max(0, totalTokens - promptTokens),
          totalTokens,
        },
      };
    };
  }

  /**
   * 构建 AuxChatFn（side-task 单次调用实现）。
   * 把 callAuxLLM 回退链解析出的 runtime 映射为 ProviderConfig 并调用 callLLMOnce。
   * 传输映射：anthropic → anthropic；openrouter/zai/kimi/minimax/custom_endpoint/unknown
   * → openai（OpenAI 兼容 POST + runtime baseURL）。runtime.model 为空（env 回退供应商）
   * 时借用主模型；两者皆缺则抛错（callAuxLLM 对非 402 错误直接 rethrow，fail-fast）。
   */
  /**
   * ★ 2026-11-30（v38）：为 aux 回退链提供**全部已启用 provider**。
   * 此前链上只有第一个 enabled provider；主 provider 403/402/429 时侧任务直接失败。
   */
  private buildAuxConfig(): { configuredProviders: Array<{ id: string; name: string; provider: string; model: string; apiKey?: string | null; baseURL?: string | null }> } {
    return {
      configuredProviders: this.providers.map((p) => ({
        id: p.id,
        name: p.name,
        provider: p.provider,
        model: p.model,
        apiKey: p.apiKey ?? null,
        baseURL: p.baseURL ?? null,
      })),
    };
  }

  private buildAuxChatFn(sessionId: string, channel?: string): AuxChatFn {
    const main = this.providers.find((p) => p.enabled) ?? this.providers[0];
    return async (runtime, req) => {
      const model = runtime.model ?? main?.model ?? "";
      if (!model) throw new Error("side-task 通道无可用模型（runtime.model 与主模型均缺失）");
      const providerConfig: ProviderConfig = {
        id: `aux-${runtime.provider}`,
        // ★ v38：用 runtime.label 归因（此前一律 aux:unknown，两条失败无法区分）。
        name: `aux:${runtime.label ?? runtime.provider}`,
        provider: runtime.provider === "anthropic" ? "anthropic" : "openai",
        model,
        apiKey: runtime.apiKey ?? undefined,
        baseURL: runtime.baseUrl ?? undefined,
        maxTokens: main?.maxTokens ?? 8192,
        temperature: 0,
        timeout: main?.timeout ?? 300_000,
        enabled: true,
        order: 0,
      };
      const content = [
        typeof req.systemPrompt === "string" && req.systemPrompt.trim()
          ? req.systemPrompt
          : null,
        ...req.messages.map((m) =>
          typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
        ),
      ]
        .filter((part): part is string => typeof part === "string" && part.length > 0)
        .join("\n\n");
      const result = await callLLMOnceFn(
        providerConfig,
        [{ role: "user", content }],
        [],
        "none",
        undefined,
        this.getLLMCallerDeps(),
      );
      const promptTokens = result?.promptTokens ?? 0;
      const totalTokens = result?.tokensUsed ?? 0;
      // hermes alignment round4：callLLMOnce 本身不记账（主循环在 llm-caller 层
      // 记账），辅助侧问通道必须在此单一收口点补记，既不丢失也不重复计入主 turn。
      this.recordTokenUsage(
        sessionId,
        providerConfig.provider,
        model,
        promptTokens,
        Math.max(0, totalTokens - promptTokens),
        result?.responseMs ?? 0,
        channel,
      );
      // ★ 2026-11-30（v38 实证，F3 分类不完备同族）：callLLMOnce 在 HTTP 失败时
      //   **不抛错**，而是返回 {message:{content:null}, classifiedError}。此前这里
      //   只看 content → 失败被吞成「空串成功」，callAuxLLM 的回退链一次也不会
      //   触发（实测 403 侧任务返回空内容，上层当成正常结果）。转成带 status 的
      //   错误抛出，让回退链按 isAuxFailoverError 判定是否换人。
      if (result?.classifiedError) {
        const ce = result.classifiedError;
        throw Object.assign(new Error(`aux LLM failed: ${ce.reason ?? ce.message} (${ce.type})`), {
          code: ce.type,
          retryable: ce.retryable,
        });
      }
      return {
        content: result?.message?.content ?? "",
        model,
        provider: runtime.provider,
        usage: {
          promptTokens,
          completionTokens: Math.max(0, totalTokens - promptTokens),
          totalTokens,
        },
        runtime,
      };
    };
  }

  /**
   * 辅助 LLM 单次调用（供 evolution 分析器/反思器/技能演化器使用）。
   *
   * 走 callAuxLLM 的供应商回退链（402/429 自动换 provider），并复用
   * buildAuxChatFn 的 token 记账。调用方只关心纯文本输出与超时。
   */
  async runAuxiliaryPrompt(input: {
    systemPrompt: string;
    prompt: string;
    task?: AuxTask;
    maxTokens?: number;
    temperature?: number;
    timeoutMs?: number;
    sessionId?: string;
    channel?: string;
  }): Promise<string> {
    const main = this.providers.find((p) => p.enabled) ?? this.providers[0];
    if (!main) throw new Error("辅助 LLM 通道不可用：无已启用模型");
    const sessionId = input.sessionId || "auxiliary";
    const run = callAuxLLM(
      {
        task: input.task ?? "generic",
        systemPrompt: input.systemPrompt,
        messages: [{ role: "user", content: input.prompt }],
        maxTokens: input.maxTokens,
        temperature: input.temperature,
      },
      {
        provider: main.provider,
        model: main.model,
        apiKey: main.apiKey ?? undefined,
        baseUrl: main.baseURL ?? undefined,
      },
      this.buildAuxChatFn(sessionId, input.channel),
      this.buildAuxConfig(),
    );
    const timeoutMs = input.timeoutMs ?? 90_000;
    return withTimeout(run.then((r) => r.content), timeoutMs, "辅助 LLM 调用超时");
  }

  /**
   * /review 后台评审 fork（对齐 Hermes review_engine 触发语义 + EvoClaw runBackgroundReview）：
   * 继承父级 runtime（routed=false → 全量重放 warm cache）→ chatFn 单次 callLLMOnce
   * （tools=[] 文本契约）→ summarizeBackgroundReviewActions 提取 memory/skill 动作。
   *
   * 已知限制（首期接线）：runBackgroundReview 传递 toolWhitelist 但 chatFn 单次调用
   * 不执行工具循环——评审者通过自然语言输出"应保存记忆/更新技能"的文本，不落盘写入。
   * 后续升级为完整 tool loop（Hermes 对齐第二轮设计稿，本地归档不入库）。
   */
  private async runReviewFork(
    sessionId: string,
    snapshot: Array<{ role: string; content: string }>,
  ): Promise<{ summary: string; actions: ReviewAction[]; tokensUsed: number }> {
    const main = this.providers.find((p) => p.enabled) ?? this.providers[0];
    if (!main) throw new Error("评审 fork 不可用：无已启用模型");
    const runtime = resolveReviewRuntime({
      parentProvider: main.provider,
      parentModel: main.model,
      parentApiKey: main.apiKey ?? null,
      parentBaseUrl: main.baseURL ?? null,
      config: null, // ModelConfig 暂无 auxiliary 路由段，继承父级即 routed=false
    });
    const providerConfig: ProviderConfig = {
      id: `review-${runtime.provider}`,
      name: `review:${runtime.provider}`,
      provider: runtime.provider === "anthropic" ? "anthropic" : "openai",
      model: runtime.model ?? main.model,
      apiKey: runtime.apiKey ?? undefined,
      baseURL: runtime.baseUrl ?? undefined,
      maxTokens: main.maxTokens,
      temperature: 0,
      timeout: main.timeout,
      enabled: true,
      order: 0,
    };
    let tokens = 0;
    let reviewText = "";
    const chatFn: ReviewChatFn = async (opts) => {
      const messages: LLMMessage[] = [
        ...(opts.systemPrompt ? [{ role: "system", content: opts.systemPrompt }] : []),
        ...opts.messages
          .filter((m) => m.role !== "system")
          .map((m) => ({
            role: m.role,
            content: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
          })),
      ];
      const result = await callLLMOnceFn(
        providerConfig,
        messages,
        [],
        "none",
        undefined,
        this.getLLMCallerDeps(),
      );
      tokens = result?.tokensUsed ?? 0;
      reviewText = result?.message?.content ?? "";
      // hermes alignment round4：/review fork 独立 LLM 调用同样补记成本，
      // 不并入主 turn 的 tokensUsed（slash 命令只用于展示，不触发 llm-caller 记账）。
      const promptTokens = result?.promptTokens ?? 0;
      this.recordTokenUsage(
        sessionId,
        providerConfig.provider,
        providerConfig.model,
        promptTokens,
        Math.max(0, tokens - promptTokens),
        result?.responseMs ?? 0,
      );
      return reviewText ? [{ role: "assistant", content: reviewText }] : [];
    };
    const actions = await runBackgroundReview({
      parentProvider: main.provider,
      parentModel: main.model,
      parentApiKey: main.apiKey ?? null,
      parentBaseUrl: main.baseURL ?? null,
      messagesSnapshot: snapshot as ReviewMessage[],
      chatFn,
      config: { enabled: true }, // 手动 /review 触发：不受一律默认关闭的自动评审配置限制
      auxConfig: null,
    });
    const summary = actions.length > 0
      ? actions.map((a) => `- [${a.action}] ${a.tool} → ${a.target}`).join("\n")
      : (reviewText.slice(0, 1200) || "评审者无返回内容。");
    return { summary, actions, tokensUsed: tokens };
  }

  // ── Format command output into readable text ──
  private formatNum(v: unknown, digits = 2): string {
    const n = Number(v);
    if (!Number.isFinite(n)) return String(v);
    return n.toFixed(digits);
  }

  private fmtMoney(v: unknown): string {
    const n = Number(v);
    if (!Number.isFinite(n)) return String(v);
    if (Math.abs(n) >= 1e8) return `${(n / 1e8).toFixed(2)}亿`;
    if (Math.abs(n) >= 1e4) return `${(n / 1e4).toFixed(2)}万`;
    return n.toFixed(2);
  }

  private formatCommandOutput(execObj: Record<string, unknown> | null, execStr: string): string {
    // Try to parse the output field if it contains JSON
    let outputData: unknown = null;
    const rawOutput = String(execObj?.output || execStr);

    try {
      outputData = JSON.parse(rawOutput);
    } catch {
      // Not JSON, return as-is
      return `✅ 已执行您批准的命令，结果如下：\n\`\`\`\n${truncateCommandOutput(rawOutput)}\n\`\`\``;
    }

    // Check if it's a market ranking result (has items array with stock data)
    if (this.isMarketRankingData(outputData)) {
      return this.formatMarketRanking(outputData as Record<string, unknown>);
    }

    // Check if it's a news/hot topics result
    if (this.isNewsData(outputData)) {
      return this.formatNewsData(outputData as Record<string, unknown>);
    }

    // Check if it's financial indicator data
    if (this.isFinanceData(outputData)) {
      return this.formatFinanceData(outputData as Record<string, unknown>);
    }

    // Check if it's an array of items
    if (Array.isArray(outputData)) {
      return this.formatArrayData(outputData);
    }

    // Generic JSON formatting: pretty print with key highlights
    try {
      const pretty = JSON.stringify(outputData, null, 2);
      return `✅ 已执行您批准的命令，结果如下：\n\`\`\`json\n${truncateCommandOutput(pretty)}\n\`\`\``;
    } catch {
      return `✅ 已执行您批准的命令，结果如下：\n\`\`\`\n${truncateCommandOutput(rawOutput)}\n\`\`\``;
    }
  }

  private isFinanceData(data: unknown): boolean {
    if (!data || typeof data !== "object" || Array.isArray(data)) return false;
    const d = data as Record<string, unknown>;
    if (!Array.isArray(d.items) || d.items.length === 0) return false;
    const first = d.items[0];
    if (!first || typeof first !== "object") return false;
    const f = first as Record<string, unknown>;
    return "rq" in f && ("yysr" in f || "jlr" in f || "xsmll" in f || "jzzsyl" in f || "kfjlr" in f);
  }

  private formatFinanceData(data: Record<string, unknown>): string {
    const items = (data.items as Array<Record<string, unknown>>) || [];
    const statementName = String(data.statement_name || "财务数据");
    const code = String(data.code || "");
    const colMap: Array<{ key: string; label: string; fmt?: (v: unknown) => string }> = [
      { key: "rq", label: "报告期" },
      { key: "yysr", label: "营业收入", fmt: (v) => this.fmtMoney(v) },
      { key: "lrze", label: "利润总额", fmt: (v) => this.fmtMoney(v) },
      { key: "kfjlr", label: "扣非净利润", fmt: (v) => this.fmtMoney(v) },
      { key: "mgsy", label: "每股收益", fmt: (v) => `${this.formatNum(v, 2)}元` },
      { key: "xsmll", label: "毛利率", fmt: (v) => `${this.formatNum(v, 2)}%` },
      { key: "xsjll", label: "净利率", fmt: (v) => `${this.formatNum(v, 2)}%` },
      { key: "jzzsyl", label: "ROE", fmt: (v) => `${this.formatNum(v, 2)}%` },
      { key: "zcfzl", label: "资产负债率", fmt: (v) => `${this.formatNum(v, 2)}%` },
    ];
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

  private isMarketRankingData(data: unknown): boolean {
    if (!data || typeof data !== "object") return false;
    const d = data as Record<string, unknown>;
    return Array.isArray(d.items) && d.items.length > 0 &&
      typeof d.items[0] === "object" && d.items[0] !== null &&
      ("code" in (d.items[0] as object)) && ("name" in (d.items[0] as object));
  }

  private isNewsData(data: unknown): boolean {
    if (!data || typeof data !== "object") return false;
    const d = data as Record<string, unknown>;
    // Direct items array
    if (Array.isArray(d.items) && d.items.length > 0 &&
      typeof d.items[0] === "object" && d.items[0] !== null &&
      ("title" in (d.items[0] as object))) return true;
    // CICC hot-news: data.rsp.content_list
    if (d.data && typeof d.data === "object") {
      const rsp = (d.data as Record<string, unknown>).rsp as Record<string, unknown> | undefined;
      if (rsp && Array.isArray(rsp.content_list) && rsp.content_list.length > 0 &&
        typeof rsp.content_list[0] === "object" &&
        ("title" in (rsp.content_list[0] as object))) return true;
    }
    return false;
  }

  private formatMarketRanking(data: Record<string, unknown>): string {
    const items = (data.items as Array<Record<string, unknown>>) || [];
    const sortName = String(data.sort_name || "排行");
    const total = data.total || items.length;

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

  private formatNewsData(data: Record<string, unknown>): string {
    // CICC hot-news response wraps content under data.rsp.content_list
    let items: Array<Record<string, unknown>> = [];
    let specName = "";
    const d = data as Record<string, unknown>;
    if (Array.isArray(d.items)) {
      items = d.items as Array<Record<string, unknown>>;
    } else if (d.data && typeof d.data === "object") {
      const inner = (d.data as Record<string, unknown>).rsp as Record<string, unknown> | undefined;
      if (inner && Array.isArray(inner.content_list)) {
        items = inner.content_list as Array<Record<string, unknown>>;
        specName = String(inner.spec_subject_name || "");
      } else if (Array.isArray((d.data as Record<string, unknown>).content_list)) {
        items = (d.data as Record<string, unknown>).content_list as Array<Record<string, unknown>>;
      }
    }

    if (items.length === 0) return "✅ 已执行您批准的命令，资讯接口未返回可用数据。";

    const total = String(data.page_size || items.length);
    let result = `📰 **${specName || "资讯热榜"}**（共 ${total} 条，显示前 ${items.length} 条）\n\n`;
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

  private formatArrayData(data: unknown[]): string {
    if (data.length === 0) return "✅ 命令执行成功，返回结果为空。";

    let result = `✅ 已执行您批准的命令，返回 ${data.length} 条结果：\n\n`;
    for (let i = 0; i < Math.min(data.length, 20); i++) {
      const item = data[i];
      if (typeof item === "object" && item !== null) {
        const entries = Object.entries(item as Record<string, unknown>).slice(0, 6);
        const summary = entries.map(([k, v]) => `${k}=${String(v).slice(0, 30)}`).join(", ");
        result += `${i + 1}. ${summary}\n`;
      } else {
        result += `${i + 1}. ${String(item).slice(0, 100)}\n`;
      }
    }
    if (data.length > 20) result += `\n... 还有 ${data.length - 20} 条结果`;
    return result;
  }

  // ── System Config Query: direct response without LLM ──
  private handleSystemConfigQuery(
    message: string,
    skillManager: { searchLocalSkills(query: Record<string, unknown>): Promise<unknown[]>; listSkills(): unknown[]; executeSkill(skillId: string, params: Record<string, unknown>): Promise<unknown>; } | undefined,
    startTime: number,
    sessionId: string,
  ): { reply: string; tokensUsed: number; duration: number; permissionRequests: Array<{ id: string; operation: string; description: string; target: string }>; toolsExecuted: boolean } | null {
    return handleSystemConfigQueryFn(this._configQueryDeps(), message, skillManager, startTime, sessionId);
  }

  private async handleSkillInstall(
    message: string,
    skillManager: { searchLocalSkills(query: Record<string, unknown>): Promise<unknown>; listSkills(): unknown[]; installSkill?(path: string): Promise<unknown> } | undefined,
    startTime: number,
    sessionId: string
  ): Promise<{ reply: string; tokensUsed: number; duration: number; permissionRequests: Array<{ id: string; operation: string; description: string; target: string }>; toolsExecuted: boolean } | null> {
    const deps: SkillInstallerDeps = { registry: this.registry, workspacePath: this.workspacePath };
    return handleSkillInstallFn(deps, message, skillManager, startTime, sessionId);
  }

  /**
   * Extract skill names or URLs from user message for batch install.
   * Supports: skill names, URLs ending in .zip, backtick-wrapped URLs.
   */
  private extractSkillNames(message: string, regexMatch: RegExpMatchArray | null): string[] {
    return extractSkillNamesFn(message, regexMatch);
  }

  /**
   * Extract API key from user message.
   * Matches patterns like "API key为xxx", "API key: xxx", "apikey=xxx", "密钥是xxx", etc.
   */
  private extractApiKey(message: string): string | null {
    return extractApiKeyFn(message);
  }

  /**
   * Configure API key for installed skills.
   * Writes to skill's _config.json and/or external config files declared in SKILL.md.
   */
  private async configureSkillApiKey(skillIds: string[], apiKey: string): Promise<Array<{ skillId: string; configured: boolean; message: string }>> {
    const deps: SkillInstallerDeps = { registry: this.registry, workspacePath: this.workspacePath };
    return configureSkillApiKeyFn(deps, skillIds, apiKey);
  }

  /**
   * Handle batch installation of specific skills.
   * Supports both skill names and URLs (http/https ending in .zip).
   */
  private async handleBatchSkillInstall(
    selectedSkills: string[],
    installedNames: Set<string>,
    startTime: number,
    apiKey?: string | null
  ): Promise<{ reply: string; tokensUsed: number; duration: number; permissionRequests: Array<{ id: string; operation: string; description: string; target: string }>; toolsExecuted: boolean }> {
    const deps: SkillInstallerDeps = { registry: this.registry, workspacePath: this.workspacePath };
    return handleBatchSkillInstallFn(deps, selectedSkills, installedNames, startTime, apiKey);
  }

  /**
   * Download a skill zip from URL, extract it to the skills directory,
   * and return the path to the SKILL.md file with detailed error info.
   */
  private async downloadAndExtractSkill(url: string): Promise<{ skillPath: string | null; error?: string }> {
    const deps: SkillInstallerDeps = { registry: this.registry, workspacePath: this.workspacePath };
    return downloadAndExtractSkillFn(deps, url);
  }

  /**
   * Download a file from URL to a local path.
   */
  private downloadFile(url: string, destPath: string): Promise<void> {
    return downloadFileFn(url, destPath);
  }

  /**
   * Extract a zip file to a target directory.
   * Uses `tar` (available on Windows 10+ and all Unix) as primary method,
   * falls back to PowerShell Expand-Archive, then adm-zip.
   */
  private async extractZip(zipPath: string, targetDir: string): Promise<void> {
    return extractZipFn(zipPath, targetDir);
  }

  /**
   * Execute a command and return a promise.
   */
  private execCommand(cmd: string, args: string[], timeout: number): Promise<void> {
    return execCommandFn(cmd, args, timeout);
  }

  /**
   * Recursively find SKILL.md in a directory.
   * If a hint is provided, checks hint/SKILL.md first for efficiency.
   */
  private findSkillMd(dir: string, hint?: string): string | null {
    return findSkillMdFn(dir, hint);
  }

  private computeDynamicToolLimit(message: string, baseLimit: number, cap: number): number {
    return computeDynamicToolLimitFn(this.getTaskAnalyzerDeps(), message, baseLimit, cap, "default");
  }

  private hasActionIntent(message: string): boolean {
    return hasActionIntentFn(message);
  }

  private async tryCallLLM(
    message: string,
    systemPrompt: string,
    installedSkills: unknown[],
    providers: ProviderConfig[],
    startTime: number,
    sessionId: string,
    pendingPermissions: Array<{ id: string; operation: string; description: string; target: string }>,
    attachments?: Array<{ name: string; type: string; size: number; data?: string | null }>,
    onProgress?: AgentProgressCallback,
    searchPreDone: boolean = false,
    channel?: string,
    dynamicSystemTail?: string,
    skillsMessage?: string,
    rawUserMessage?: string,
  ): Promise<{ reply: string; tokensUsed: number; contextTokens?: number; contextTokensEstimated?: boolean; contextLimit?: number; contextLimitSource?: "user" | "provider" | "catalog" | "fallback"; duration: number; permissionRequests: Array<{ id: string; operation: string; description: string; target: string }>; toolsExecuted: boolean; files: Array<{ path: string; size: number; downloadUrl: string }>; toolCallsAttempted?: number; toolCallsRefused?: number; toolCallsRefusedNames?: string[] } | null> {
    // 懒初始化 ToolResultCache / TokenBudgetOptimizer（best-effort，失败不影响主流程）
    this.ensureToolResultCacheV2();
    this.ensureTokenBudgetOptimizer();
    // 用当前请求内容生成一次预算报告（不修改 messages，仅记录供 WebUI 展示）。
    // P1-2：报告降频——仅每 5 轮（会话内 LLM 调用计数）生成一次，消除每轮
    // history.map() 全量拷贝。WebUI 报告是纯展示数据，降频不影响 LLM 行为。
    if (this.tokenBudgetOptimizer) {
      const budgetCounterKey = `${sessionId}`;
      const prevCount = this._budgetReportCounters.get(budgetCounterKey) ?? 0;
      const newCount = prevCount + 1;
      this._budgetReportCounters.set(budgetCounterKey, newCount);
      if (prevCount === 0 || newCount % 5 === 0) {
        try {
          const history = this.conversationHistory.get(sessionId) ?? [];
          const report = this.tokenBudgetOptimizer.allocate({
            systemPrompt,
            memories: [],
            history: history.map((m) => ({ role: m.role, content: m.content })),
            toolResults: [],
            userMessage: message,
          });
          this.lastBudgetReport = report.report;
        } catch {
          // best-effort：报告失败不影响 LLM 调用
        }
      }
    }

    const depsCache = this.getLLMCallerDeps(sessionId);
    // ★ P0-1 共享缓存修正（2026-11-06）：_llmDepsCache 为单实例、多会话共用；
    //   此前把 iterationBudget / contextEngineResult / abortSignal 直接写回缓存对象会串味：
    //   ① 并发会话 B 入口改写后，A 会话在飞的 callLLMOnce（CE 切片 4293+/预算 4888+/
    //      取消信号 3561 读取）读到 B 的值；
    //   ② abortSignal 一旦写入共享 cache，llm-caller 的浅拷贝守卫 `!deps.abortSignal`
    //      （4034）恒失效，后续调用全部直接读共享对象，串味被永久化；
    //   ③ 汇总路径 llmSummarizer（~1051）拿同一缓存对象调 callLLMOnceFn，会继承
    //      上次聊天残留的 contextEngineResult → 用别的会话的 CE 切片构建 messages。
    //   修复：遵循 llm-caller 自身既有模式（见其 4033 注释「创建 deps 浅拷贝再设置
    //   abortSignal，避免修改调用方共享的 deps 对象」）——每轮浅拷贝注入当前会话
    //   字段：闭包仍复用缓存（零重建开销），值不再跨会话共享。
    const sessionDeps: LLMCallerDeps = {
      ...depsCache,
      // Inject iteration budget and context engine result for this session
      // 子会话（subagent）使用隔离的子预算（DEFAULT_CHILD_BUDGET），
      // 不与父会话共享父配置值。
      iterationBudget: this.getIterationBudget(sessionId, this.isSubagentSessionId(sessionId)),
      contextEngineResult: this._contextEngineResults.get(sessionId) ?? undefined,
    };
    // Wire per-session abort signal (set by abortSession) so callLLMOnce and
    // the tryCallLLM main loop can react to cancellation.
    const sessionController = this.sessionAbortControllers.get(sessionId);
    if (sessionController) {
      sessionDeps.abortSignal = sessionController.signal;
    }
    // ── RecordingManager：每个 chat run 一个录制任务 ──
    // 接线前该类只有定义，metadata.json 只会在测试里出现。录制只写
    // data/recordings/<taskId>/（JSONL + metadata），失败不影响 LLM 调用。
    const recordingManager = RecordingManager.getInstance();
    const recordingTaskId = RecordingManager.generateTaskId();
    try {
      recordingManager.startRecording(recordingTaskId, sessionId);
      recordingManager.recordConversationSetup(
        recordingTaskId,
        systemPrompt,
        Array.from(depsCache.registeredTools.values()).map((t) => t.definition),
        sessionId,
      );
      // 录制本轮实际注入的技能（后置分析据此逐技能判定 applied/completed）。
      const injected = this.getInjectedSkills(sessionId);
      if (injected.length > 0) {
        try {
          recordingManager.recordSkillSelection(
            recordingTaskId,
            0,
            injected.map((s) => ({
              skillId: s.skillId,
              name: s.name,
              score: 0,
              source: "selection",
            })),
            (rawUserMessage ?? message).slice(0, 500),
          );
        } catch { /* 录制失败不影响主流程 */ }
      }
      sessionDeps.recordingTaskId = recordingTaskId;
    } catch (recErr) {
      process.stderr.write(
        `[AgentModelExecutor] recording setup failed: ${recErr instanceof Error ? recErr.message : String(recErr)}\n`,
      );
    }

    try {
      const result = await tryCallLLMFn(sessionDeps, {
        message, systemPrompt, skillsMessage, dynamicSystemTail, installedSkills, providers, startTime,
        sessionId, pendingPermissions, attachments, onProgress,
        searchPreDone, channel,
        abortSignal: sessionController?.signal,
        rawUserMessage,
      });
      try {
        recordingManager.endRecording(recordingTaskId, result ? "completed" : "failed", result ? undefined : "no result");
      } catch { /* 录制收尾失败不影响结果 */ }
      // 后置分析（fire-and-forget）：仅消费已落盘 recording，不阻塞回复。
      this.notifyPostRunAnalysis({
        taskId: recordingTaskId,
        sessionId,
        message: rawUserMessage ?? message,
        reply: result?.reply ?? "",
        status: result ? "completed" : "failed",
        durationMs: Date.now() - startTime,
        selectedSkills: this.getInjectedSkills(sessionId),
        isSubagent: this.isSubagentSessionId(sessionId),
      });
      return result;
    } catch (err) {
      const cancelled = /abort|cancel/i.test(err instanceof Error ? err.message : String(err));
      try {
        recordingManager.endRecording(
          recordingTaskId,
          cancelled ? "cancelled" : "failed",
          err instanceof Error ? err.message : String(err),
        );
      } catch { /* ignore */ }
      this.notifyPostRunAnalysis({
        taskId: recordingTaskId,
        sessionId,
        message: rawUserMessage ?? message,
        reply: "",
        status: cancelled ? "cancelled" : "failed",
        durationMs: Date.now() - startTime,
        selectedSkills: this.getInjectedSkills(sessionId),
        isSubagent: this.isSubagentSessionId(sessionId),
      });
      throw err;
    }
  }

  /** 后台触发后置分析钩子；异常只记录，不影响主流程。 */
  private notifyPostRunAnalysis(input: PostRunAnalysisInput): void {
    const hook = this.postRunAnalysisHook;
    if (!hook) return;
    void Promise.resolve()
      .then(() => hook(input))
      .catch((err: unknown) => {
        process.stderr.write(
          `[AgentModelExecutor] post-run analysis hook failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      });
  }

  /** 懒初始化 ToolResultCacheV2（best-effort，失败返回 null）。 */
  private ensureToolResultCacheV2(): void {
    if (this.toolResultCacheV2) return;
    try {
      this.toolResultCacheV2 = new ToolResultCache({ maxEntries: 200, defaultTtlMs: 5 * 60 * 1000 });
    } catch {
      this.toolResultCacheV2 = null;
    }
  }

  /** 懒初始化 TokenBudgetOptimizer（best-effort，失败返回 null）。 */
  private ensureTokenBudgetOptimizer(): void {
    if (this.tokenBudgetOptimizer) return;
    try {
      this.tokenBudgetOptimizer = new TokenBudgetOptimizer({ contextWindow: 200_000, reservedOutput: 4096 });
    } catch {
      this.tokenBudgetOptimizer = null;
    }
  }

  /**
   * 获取 ToolResultCache 统计快照（用于 WebUI / API）。
   * 未启用时返回 null。
   */
  getToolResultCacheStats(): CacheStats | null {
    if (!this.toolResultCacheV2) return null;
    try {
      return this.toolResultCacheV2.getStats();
    } catch {
      return null;
    }
  }

  /**
   * 获取最近一次 Token Budget 报告（用于 WebUI / API）。
   * 未启用或尚未生成报告时返回 null。
   */
  getTokenBudgetReport(): BudgetReport | null {
    return this.lastBudgetReport;
  }

  /**
   * 工具质量报告（/api/agent/tool-quality-stats）。
   * 数据来自 llm-caller 每次工具执行后的 ToolQualityManager.recordExecution。
   */
  getToolQualityReport(): ReturnType<typeof toolQualityManager.getQualityReport> {
    return toolQualityManager.getQualityReport();
  }

  /** 任务录制统计（/api/agent/recording-stats）。 */
  getRecordingStats(): ReturnType<RecordingManager["getStats"]> {
    return RecordingManager.getInstance().getStats();
  }

  /**
   * 三触发器演化统计（/api/agent/evolution-trigger-stats）。
   * 通过 provider 注入，避免 agent → evolution 的循环依赖；
   * 服务端创建 EvolutionTriggers 后调用 setEvolutionTriggerStatsProvider。
   */
  setEvolutionTriggerStatsProvider(provider: (() => unknown) | null): void {
    this.evolutionTriggerStatsProvider = provider;
  }

  getEvolutionTriggerStats(): unknown | null {
    return this.evolutionTriggerStatsProvider ? this.evolutionTriggerStatsProvider() : null;
  }

  // ── End-to-end cancellation ─────────────────────────────────────────────
  //
  // Per-session AbortControllers. When abortSession(sessionId) is called, the
  // in-flight LLM fetch is aborted (via the signal wired into callLLMOnce) and
  // the tryCallLLM loop short-circuits at the next round boundary, returning
  // the best reply accumulated so far (or a cancellation notice).
  //
  // Inspired by:
  // - OpenAI Agents SDK CancellationToken
  // - LangGraph interrupt()
  // - AutoGen agent.cancel()
  private sessionAbortControllers = new Map<string, AbortController>();

  /**
   * Abort the in-flight chat for a session. Safe to call when no chat is in
   * flight (no-op). The aborted signal is consumed by the next tryCallLLM
   * invocation for this session; the controller is cleared after consumption.
   * Returns true if a controller was found and aborted.
   */
  abortSession(sessionId: string): boolean {
    return this.abortSessionInternal(sessionId, false);
  }

  private abortSessionInternal(sessionId: string, byUser: boolean): boolean {
    if (byUser) {
      // 标记当前 turn 被用户显式取消，并清掉其残留暂停意图（晚到的断连 pause 也不再续跑）。
      const tok = this.currentTurnToken.get(sessionId);
      if (tok) {
        this.userCancelledTurns.add(tok);
        this.durablePauseRequested.delete(sessionId);
      }
    }
    const controller = this.sessionAbortControllers.get(sessionId);
    if (!controller) return false;
    controller.abort(new Error(byUser ? `Session ${sessionId} cancelled by user` : `Session ${sessionId} aborted`));
    this.sessionAbortControllers.delete(sessionId);
    asyncLog(`[AgentModelExecutor] Abort signal fired for session "${sessionId}"\n`);
    return true;
  }

  /**
   * R19E：会话是否有在途 chat（hermes mutation-guard 最小切片——live lease 上
   * 拒绝破坏性会话操作）。读 sessionAbortControllers：chat 开始时注册、
   * 结束时清除，故「有 controller ≈ 有在途 turn」。删除/retention 命中在途
   * 会话时：DELETE 路由 409，retention 跳过本轮——避免删目录后在途 turn 的
   * appendTurn 落 ENOENT/幽灵复活。
   */
  isSessionBusy(sessionId: string): boolean {
    return this.sessionAbortControllers.has(sessionId);
  }

  /**
   * Register a fresh abort controller for a session at chat start.
   * Replaces any pre-existing controller (e.g., from a previous turn that
   * completed normally without being aborted).
   */
  private registerSessionAbortController(sessionId: string): AbortController {
    const controller = new AbortController();
    this.sessionAbortControllers.set(sessionId, controller);
    return controller;
  }

  /** Clear abort controller after chat completes, only if it still belongs to this turn. */
  private clearSessionAbortController(sessionId: string, controller: AbortController): void {
    if (this.sessionAbortControllers.get(sessionId) === controller) {
      this.sessionAbortControllers.delete(sessionId);
    }
  }

  // ── 超长任务：可持久化、可恢复的执行 ───────────────────────────────────────
  //
  // 核心思想：超时 / 浏览器关闭 / 进程重启 都不再是「失败」，而是「存检查点 + 转入后台续跑」。
  // 后台续跑复用 chatInner（基于已落盘的对话历史重新加载），无需用户重新组织请求。

  /** 注入可持久化任务引擎（server wiring 时设置，便于共享单例与测试替换）。 */
  /**
   * 注入 durable runner，并把它自己的续跑循环接到本 executor 上。
   *
   * ★ 审计 Q4：续跑驱动必须指向 runner.resume（单飞 + resumeCount + 完成判定 +
   * 自述未完成时的有界续跑），而不是直接 chat()——否则 executor 侧的 /resume、
   * 前台超时转后台、启动 resumeAll 三条入口互相并发，状态机无人仲裁。
   */
  setDurableTaskRunner(runner: DurableTaskRunner): void {
    this.durableRunner = runner;
    runner.setResumeDriver(this.createDurableResumeDriver());
  }

  /**
   * 设置活动上下文窗口轮数。
   *
   * 默认 10 轮：更早的会话轮次会被归档到长期记忆（不再占用 prompt），
   * 需要时由归档层检索读回，从而让长任务不受 LLM 最大上下文长度封顶。
   * 传 0 或负数表示关闭窗口化（沿用全量历史）。
   */
  setSessionWindowRounds(rounds: number): void {
    this.windowRounds = Number.isFinite(rounds) ? Math.floor(rounds) : DEFAULT_WINDOW_ROUNDS;
    asyncLog(
      `[AgentModelExecutor] Session window set to ${this.windowRounds} round(s)\n`
    );
  }

  /** 当前活动窗口轮数（<=0 表示不限制） */
  getSessionWindowRounds(): number {
    return this.windowRounds;
  }

  /**
   * 读取用户在配置中显式设置的上下文窗口上限。
   * 支持 config.contextWindowOverride 与环境变量 EVOCLAW_CONTEXT_WINDOW；
   * 缺省或非法值返回 undefined（视为"自动检测"）。
   */
  private readConfiguredContextWindow(): number | undefined {
    const raw = process.env.EVOCLAW_CONTEXT_WINDOW;
    if (raw) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
    }
    try {
      const cfg = this.registry?.resolveService<{ get(key: string): unknown }>("configManager");
      const v = cfg?.get("contextWindowOverride");
      const n = typeof v === "number" ? v : Number(v);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
    } catch { /* 未配置 → 自动检测 */ }
    return undefined;
  }

  /**
   * 取当前启用的模型名，用于解析真实的上下文窗口。
   * 读不到时返回 undefined，由 resolveContextWindow 走 provider/兜底分支。
   */
  private getActiveModelName(): string | undefined {
    try {
      const providers = this.getProviders?.() ?? [];
      const active = providers.find((p) => p.enabled);
      return active?.model || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 请求暂停：标记会话的暂停意图，并中止在飞 LLM 调用。
   * 主循环（llm-caller 的 round 边界）检测到 abort 后会干净停下，
   * chat() 随后据此转入后台续跑 —— 而不是以失败告终。
   */
  requestDurablePause(sessionId: string, _message?: string, _context?: Record<string, unknown>, turnToken?: object): void {
    // 归属到发起请求时指定的 turn（软超时传自身 token；断连/看门狗默认取当前在飞 turn）。
    // 若该 turn 已被用户显式取消（abortSession / Stop 按钮），忽略后到的暂停请求，
    // 防止「用户点了停止，任务却转后台续跑」。
    const tok = turnToken ?? this.currentTurnToken.get(sessionId);
    if (!tok || this.userCancelledTurns.has(tok)) return;
    this.durablePauseRequested.set(sessionId, tok);
    this.abortSessionInternal(sessionId, false);
  }

  /** 用户显式取消：中止在飞 LLM + 清除暂停标志 + 取消后台 durable 续跑，确保「停就是停」。 */
  cancelSessionByUser(sessionId: string): boolean {
    this.userCancelEpoch.set(sessionId, (this.userCancelEpoch.get(sessionId) ?? 0) + 1);
    const aborted = this.abortSessionInternal(sessionId, true);
    // ★ R41（hermes `/stop` → interrupt_all / interrupt_for_session）：用户按 Stop
    //   同时中止本会话派生的运行中子代理。旧实现只 abort 父会话 turn（父会话空闲
    //   时连 controller 都没有，直接返回 false），后台子代理照跑不误。
    try {
      this.registry?.resolveService<{ stopByParentSession?(sid: string): number }>("delegateEngine")
        ?.stopByParentSession?.(sessionId);
    } catch { /* best-effort */ }
    const prevId = this.activeTaskBySession.get(sessionId);
    if (prevId) {
      // 显式取消 = 用户不想再继续这条后台任务：置 cancelled（complete/pause 均无法把它改回）
      this.durableRunner.cancel(prevId);
      this.activeTaskBySession.delete(sessionId);
    }
    return aborted;
  }

  /**
   * 进入「暂停 → 后台续跑」流程：记录/复用 durable task，返回阶段性回复，
   * 并在后台 fire-and-forget 地续跑直到完成。绝不返回「请简化请求」式失败。
   */
  private enterDurablePause(
    sessionId: string,
    message: string,
    context: Record<string, unknown> | undefined,
    partialResult: Awaited<ReturnType<AgentModelExecutor["chat"]>> | null,
    _onProgress: AgentProgressCallback | undefined,
    startTime: number,
    channel: string,
    _peerId: string,
  ): Awaited<ReturnType<AgentModelExecutor["chat"]>> {
    const duration = Date.now() - startTime;
    // 找到或创建 durable task
    const existingId = context?.durableTaskId as string | undefined;
    let task: DurableTask | undefined = existingId ? this.durableRunner.get(existingId) : undefined;
    const userRequest = message || (context?.originalMessage as string) || "(续跑任务)";
    if (!task) {
      task = this.durableRunner.create(userRequest, sessionId, channel);
    } else {
      this.durableRunner.pause(task.id);
    }
    this.durableRunner.appendProgress(
      task.id,
      `前台运行在超时/中断后存盘并转入后台续跑（已用 ${Math.round(duration / 1000)}s，已续跑 ${task.resumeCount} 次）`,
    );
    // 后台续跑（不阻塞 HTTP 响应）
    this.activeTaskBySession.set(sessionId, task.id);
    void this.resumeDurableTask(task.id);

    const reply =
      `⏳ 为避免超时失败，我已保存检查点并在后台继续完成。\n\n` +
      `- 任务 ID：\`${task.id}\`\n` +
      `- 输入 \`/tasks\` 查看进度\n` +
      `- 输入 \`/resume\` 可立即在后台续跑\n` +
      `- 任务完成后会自动通知你（即使中途重启服务也会自动续跑）\n\n` +
      `你也可以继续发新消息，我会优先处理新指令；长任务始终保持可恢复状态。`;
    return {
      reply,
      tokensUsed: partialResult?.tokensUsed ?? 0,
      contextTokens: partialResult?.contextTokens ?? 0,
      duration,
      permissionRequests: [],
      toolsExecuted: true,
      files: partialResult?.files ?? [],
      // 携带任务 ID 让调用方（网关 SSE done）透传给前端，
      // 使前端能轮询 /api/durable-tasks/:id 直至拿到 finalReply。
      durableTaskId: task.id,
    };
  }

  /**
   * 续跑一个 durable task（fire-and-forget）。
   *
   * ★ 审计 Q4（2026-12-24）：状态机与单飞去重统一收敛到 DurableTaskRunner.resume。
   * 此前这里自带一套 markRunning/complete/pause 推进，与 runner.resume 的续跑循环
   * 互不知情：/resume 与 startup resumeAll 可对同一任务并发续跑、已完成任务也被
   * 再次拉起来。现在 executor 只负责把「续跑驱动」注入 runner（见 setDurableTaskRunner
   * 接线处），这里仅做会话侧簿记后委托。
   */
  private async resumeDurableTask(taskId: string): Promise<void> {
    const task = this.durableRunner.get(taskId);
    if (!task) return;
    this.activeTaskBySession.set(task.sessionId, task.id);
    try {
      await this.durableRunner.resume(task.id);
    } finally {
      if (this.activeTaskBySession.get(task.sessionId) === task.id) {
        this.activeTaskBySession.delete(task.sessionId);
      }
    }
  }

  /**
   * 将 durable 续跑驱动注入 runner：单飞、resumeCount、完成判定全由 runner 维护，
   * executor 只提供「跑一轮续跑对话」。app/server 的启动驱动复用同一实现。
   */
  createDurableResumeDriver(): (task: DurableTask) => Promise<string> {
    return async (task: DurableTask): Promise<string> => {
      const continuePrompt = this.buildContinuePrompt(task);
      const result = await this.chat(
        continuePrompt,
        {
          sessionId: task.sessionId,
          channel: task.channel,
          resume: true,
          durableTaskId: task.id,
          originalMessage: task.userRequest,
        },
        (ev) => {
          const detail = (ev as { detail?: unknown })?.detail;
          if (detail) this.durableRunner.appendProgress(task.id, String(detail));
        },
      );
      return result.reply;
    };
  }

  /** 续跑时注入给 LLM 的指令：基于已有进度继续，不要重复已完成的工作。 */
  buildContinuePrompt(task: DurableTask): string {
    return (
      `我们之前在处理一个任务但没有完成（已保存检查点，可恢复）。\n\n` +
      `原始请求：\n"""${task.userRequest}"""\n\n` +
      `请基于对话历史中已有的进度（前面的步骤、工具结果都还在）继续推进，不要重复已经完成的工作。` +
      `如果任务已经实质完成，请直接给出最终总结与交付物；如果还有剩余工作，请继续完成它。`
    );
  }

  /** 超长任务专用指令：/tasks、/resume、/cancel-task。返回结构化结果或 null。 */
  private handleDurableSlashCommand(
    message: string,
    sessionId: string,
    channel: string,
  ): Awaited<ReturnType<AgentModelExecutor["chat"]>> | null {
    const m = message.trim();
    if (m === "/tasks" || m.startsWith("/tasks ")) {
      const tasks = this.durableRunner.list(sessionId);
      if (tasks.length === 0) {
        return this.buildEarlyResult(sessionId, "📋 当前会话没有进行中的超长任务。", channel);
      }
      const lines: string[] = ["📋 **超长任务状态**\n"];
      for (const t of tasks.slice(0, 20)) {
        const icon =
          t.status === "completed" ? "✅" : t.status === "failed" ? "❌" : t.status === "cancelled" ? "🚫" : t.status === "running" ? "🔄" : "⏸️";
        lines.push(
          `${icon} \`${t.id}\` — ${t.status}（续跑 ${t.resumeCount} 次，更新于 ${new Date(t.updatedAt).toLocaleString("zh-CN")}）`,
        );
        lines.push(`   请求：${t.userRequest.slice(0, 80)}`);
        if (t.status === "completed" && t.finalReply) {
          lines.push(`   结论：${t.finalReply.slice(0, 240)}`);
        }
      }
      lines.push("\n输入 `/resume <任务ID>` 立即在后台续跑；`/cancel-task <任务ID>` 取消。");
      return this.buildEarlyResult(sessionId, lines.join("\n"), channel);
    }
    if (m === "/resume" || m.startsWith("/resume")) {
      const idArg = m.replace("/resume", "").trim();
      let task: DurableTask | undefined;
      if (idArg) {
        task = this.durableRunner.get(idArg);
        // ★ 审计 Q4：指定 ID 时必须属于当前会话——此前可跨会话拉起别人的任务，
        //   回复却投递到对方会话。与 /cancel-task 同样加归属校验。
        if (task && task.sessionId !== sessionId) {
          return this.buildEarlyResult(sessionId, `⚠️ 任务 \`${idArg}\` 不属于当前会话，无法续跑。`, channel);
        }
      } else {
        task = this.durableRunner.list(sessionId).find((t) => t.status === "paused" || t.status === "running");
      }
      if (!task) {
        return this.buildEarlyResult(sessionId, "⚠️ 没有可续跑的任务。", channel);
      }
      if (task.status === "completed" || task.status === "cancelled") {
        return this.buildEarlyResult(sessionId, `⚠️ 任务 \`${task.id}\` 已${task.status === "completed" ? "完成" : "取消"}，无法续跑。`, channel);
      }
      this.activeTaskBySession.set(sessionId, task.id);
      void this.resumeDurableTask(task.id);
      return this.buildEarlyResult(
        sessionId,
        `🔄 已将该任务 \`${task.id}\` 转入后台续跑，完成后会通知你。输入 \`/tasks\` 查看进度。`,
        channel,
      );
    }
    if (m.startsWith("/cancel-task")) {
      const idArg = m.replace("/cancel-task", "").trim();
      if (!idArg) {
        return this.buildEarlyResult(sessionId, "⚠️ 请提供任务 ID：\n`/cancel-task <任务ID>`", channel);
      }
      const target = this.durableRunner.get(idArg);
      if (target && target.sessionId !== sessionId) {
        return this.buildEarlyResult(sessionId, `⚠️ 任务 \`${idArg}\` 不属于当前会话，无法取消。`, channel);
      }
      // ★ 审计 Q4：取消必须同时中止在飞续跑会话，否则 runner.cancel 只改状态、
      //   后台 chat 继续跑到 complete()/pause() 再把它改回 running/paused。
      if (target) this.abortSession(target.sessionId);
      const ok = this.durableRunner.cancel(idArg);
      return this.buildEarlyResult(
        sessionId,
        ok ? `🚫 已取消任务 \`${idArg}\`。` : `⚠️ 任务 \`${idArg}\` 不存在或已终态，无法取消。`,
        channel,
      );
    }
    return null;
  }

  /** 构造一个「早返回」式结构化结果（用于指令类回复，不进入主 agent 流程）。 */
  private buildEarlyResult(
    _sessionId: string,
    reply: string,
    _channel: string,
  ): Awaited<ReturnType<AgentModelExecutor["chat"]>> {
    return {
      reply,
      tokensUsed: 0,
      contextTokens: 0,
      duration: 0,
      permissionRequests: [],
      toolsExecuted: false,
      files: [],
    };
  }

  /**
   * 构建下发给模型的工具列表。
   *
   * @param message 真实的用户消息。**必须传**，否则工具会按「不裁剪」分支全量下发，
   *   与实际请求中模型拿到的列表不一致（/health 的工具数统计就踩过这个坑）。
   */
  private buildOpenAITools(message?: string): Array<{ type: string; function: { name: string; description: string; parameters: { type: string; properties: Record<string, unknown>; required: string[] } } }> {
    return buildOpenAIToolsFn(this.registeredTools, message, (fn: () => boolean) => this.evaluateCheckFn(fn));
  }

  private async callLLMOnce(
    provider: ProviderConfig,
    messages: Array<{ role: string; content: string | null | ChatContent[]; tool_calls?: unknown[]; tool_call_id?: string; name?: string }>,
    tools: Array<{ type: string; function: Record<string, unknown> }>,
    toolChoice: "auto" | "required" | "none" = "auto",
    onProgress?: AgentProgressCallback
  ): Promise<{ message: { role: string; content: string | null; tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }> }; tokensUsed: number; promptTokens: number; classifiedError?: ClassifiedError } | null> {
    return callLLMOnceFn(provider, messages, tools, toolChoice, onProgress, this.getLLMCallerDeps());
  }

  // ── 续做意图检测（continuation intent）──

  /**
   * 上一轮 assistant 回复中「任务挂起、等你回复」的信号词。
   * 命中说明上一轮有未完成的工作在等用户确认。
   */
  private static readonly CONTINUATION_HANGING_SIGNALS = [
    "你回个", "回个", "等你", "等你的", "等待你", "请你确认", "需要你确认",
    "就差这一步", "下一步", "剩余工作", "还没", "尚未", "等待审批",
    "回我", "你说继续", "你确认后", "确认后我就", "告诉我", "你选",
    "A 还是 B", "二选一", "请二选一",
  ];

  /** 用户侧的「继续做下去」信号（允许短句，如「继续完成刚才的任务」） */
  private static readonly CONTINUATION_WORDS =
    /(继续|接着|往下|开干|开工|搞起|来吧|去做|去吧|开始吧|proceed|continue|go on|go ahead|next step|keep going)/i;

  /**
   * 判断本轮是否为「接着上一轮未完成的工作继续做」。
   *
   * 判定条件（两者同时满足）：
   *   1. 用户消息较短（≤ 24 字符）且含有继续类词语——短句正是最容易被
   *      quickReply / 语义分类误判为闲聊的形态；
   *   2. 上一轮 assistant 回复里存在"等你确认 / 还差一步"之类的挂起信号。
   *
   * 命中时调用方应跳过 quickReply 与 semanticQuickReply，让请求进入正常 LLM 流程。
   */
  private detectContinuationContext(
    sessionId: string,
    message: string,
    agentId: string,
  ): { isContinuation: boolean; lastAssistantReply?: string } {
    try {
      const trimmed = String(message || "").trim();
      if (!trimmed || trimmed.length > 24) return { isContinuation: false };
      if (!AgentModelExecutor.CONTINUATION_WORDS.test(trimmed)) return { isContinuation: false };

      const lastAssistant = this.getLastAssistantReply(sessionId, agentId);
      if (!lastAssistant) return { isContinuation: false };

      const isHanging = AgentModelExecutor.CONTINUATION_HANGING_SIGNALS.some((s) =>
        lastAssistant.includes(s),
      );
      return isHanging
        ? { isContinuation: true, lastAssistantReply: lastAssistant }
        : { isContinuation: false };
    } catch {
      // 检测失败不得阻断主流程
      return { isContinuation: false };
    }
  }

  /**
   * 从上一轮回复中提取「未完成进度」，供续做时注入上下文。
   *
   * 只挑带明确未完成的标记行（❌ / 还没 / 未 / 等待审批 / 只差 / 卡在 …），
   * 最多 6 行，避免把整段回复塞回去。
   */
  private extractPendingProgress(lastAssistantReply: string | undefined): string {
    if (!lastAssistantReply) return "";
    const PENDING_MARKERS = [
      "❌", "⚠️", "还没", "尚未", "未真正", "未执行", "未成功", "未抓到", "未取到",
      "等待", "只差", "卡在", "卡住", "下一步", "接下来", "剩余",
    ];
    const lines = lastAssistantReply.split("\n");
    const picked = lines
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && l.length <= 300)
      .filter((l) => PENDING_MARKERS.some((m) => l.includes(m)))
      .slice(0, 6);
    if (picked.length === 0) return "";
    return picked.map((l) => `- ${l}`).join("\n");
  }

  /** 读取该会话最近一条 assistant 回复（用于判断是否存在挂起工作） */
  private getLastAssistantReply(sessionId: string, agentId: string): string | null {
    if (!sessionId || !this.sessionManager) return null;
    try {
      const turns = this.sessionManager.loadTranscript(agentId || "default", sessionId);
      for (let i = turns.length - 1; i >= 0; i--) {
        const t = turns[i];
        if (t && t.role === "assistant" && typeof t.content === "string" && t.content.trim()) {
          return t.content;
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  private async parseStreamingResponse(
    response: NativeFetchResponse,
    provider: ProviderConfig,
    startTime: number,
    onProgress: AgentProgressCallback
  ): Promise<{ message: { role: string; content: string | null; tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }> }; tokensUsed: number; promptTokens: number } | null> {
    return parseStreamingResponseFn(response, provider, startTime, onProgress, this.getLLMCallerDeps());
  }

  /**
   * Quick reply for simple greetings and common queries — no LLM needed.
   * Returns null if the message doesn't match any quick-reply pattern.
   */
  private tryQuickReply(message: string): string | null {
    const deps: QuickReplyDeps = {
      persona: this.persona,
      registeredTools: this.registeredTools,
      config: this.config,
      providers: this.providers,
      hasBeenGreeted: this.greeted,
      workspacePath: this.workspacePath,
    };
    return tryQuickReplyFn(deps, message);
  }

  /**
   * Extended quick reply that also appends a capability block for hello /
   * identity / capability categories so the user gets a useful first-time
   * introduction. Mirrors the WeChat channel's reply style.
   */
  private tryQuickReplyExtended(message: string): string | null {
    const deps: QuickReplyDeps = {
      persona: this.persona,
      registeredTools: this.registeredTools,
      config: this.config,
      providers: this.providers,
      hasBeenGreeted: this.greeted,
      workspacePath: this.workspacePath,
    };
    return tryQuickReplyExtendedFn(deps, message);
  }

  private async generateChatResponse(
    message: string,
    msg: string,
    installedSkills: unknown[],
    skillManager: { searchLocalSkills(query: Record<string, unknown>): Promise<unknown[]>; listSkills(): unknown[]; executeSkill(skillId: string, params: Record<string, unknown>): Promise<unknown>; } | undefined,
    pendingPermissions: Array<{ id: string; operation: string; description: string; target: string }>
  ): Promise<string> {
    const deps: QuickReplyDeps = {
      persona: this.persona,
      registeredTools: this.registeredTools,
      config: this.config,
      providers: this.providers,
      hasBeenGreeted: this.greeted,
      workspacePath: this.workspacePath,
    };
    return generateChatResponseFn(deps, message, msg, installedSkills, skillManager, pendingPermissions);
  }

  async execute(
    prompt: string,
    node: DAGNode,
    options?: {
      tools?: string[];
      context?: Record<string, unknown>;
      modelOverride?: Partial<ModelConfig>;
    }
  ): Promise<AgentExecutionResult> {
    return dagExecute(this.getDAGExecutionDeps(), prompt, node, options);
  }

  async executeSkillDirectly(
    skill: Skill,
    params: Record<string, unknown>
  ): Promise<AgentExecutionResult> {
    return dagExecuteSkillDirectly(this.getDAGExecutionDeps(), skill, params);
  }

  private generateReasoning(
    prompt: string,
    node: DAGNode,
    context?: Record<string, unknown>
  ): string {
    return dagGenerateReasoning(this.config, prompt, node, context);
  }

  private extractToolParams(
    prompt: string,
    definition: ToolDefinition
  ): Record<string, unknown> {
    return dagExtractToolParams(prompt, definition);
  }

  private generateDefaultOutput(
    prompt: string,
    reasoning: string
  ): unknown {
    return dagGenerateDefaultOutput(this.config, prompt, reasoning);
  }

  private extractKeywords(text: string): string[] {
    return dagExtractKeywords(text);
  }

  private estimateTokenCount(text: string): number {
    if (!text) return 0;
    // CJK characters typically use 1-2 tokens each (not 0.25)
    // Count CJK characters separately
    let cjkCount = 0;
    let asciiCount = 0;
    for (const ch of text) {
      const code = ch.codePointAt(0)!;
      if ((code >= 0x4E00 && code <= 0x9FFF) ||   // CJK Unified Ideographs
          (code >= 0x3040 && code <= 0x30FF) ||   // Japanese Kana
          (code >= 0xAC00 && code <= 0xD7AF) ||   // Korean Hangul
          (code >= 0x3400 && code <= 0x4DBF)) {   // CJK Extension A
        cjkCount++;
      } else {
        asciiCount++;
      }
    }
    // CJK: ~1.5 tokens per character, ASCII: ~0.25 tokens per character
    return Math.ceil(cjkCount * 1.5 + asciiCount / 4);
  }

  async healthCheck(): Promise<boolean> {
    try {
      // Check if core services are available
      if (!this.providers || this.providers.length === 0) return false;
      // Check if at least basic tools are registered
      if (this.registeredTools.size === 0) return false;
      return true;
    } catch {
      return false;
    }
  }

  // ====== Heartbeat Mechanism ======

  /** Configure heartbeat settings */
  configureHeartbeat(config: { intervalMs?: number; enabled?: boolean }): void {
    this.heartbeatManager.configure(config);
  }

  /** Start the heartbeat timer */
  startHeartbeat(): void {
    // Ensure handler deps are set before starting
    this.heartbeatManager.setHandlerDeps({
      registry: this.registry,
      eventBus: this.eventBus,
      queueManager: this.queueManager,
      lifecycleManager: this.lifecycleManager,
      memoryHub: this.memoryHub,
      processChatMessage: (message, options) => this.chat(message, options),
    });
    this.heartbeatManager.start();
  }

  /** Stop the heartbeat timer */
  stopHeartbeat(): void {
    this.heartbeatManager.stop();
  }

  /** Mark a session as actively processing (pauses heartbeat for that session) */
  markSessionActive(sessionId: string): void {
    this.heartbeatManager.markSessionActive(sessionId);
  }

  /** Mark a session as idle (resumes heartbeat eligibility) */
  markSessionIdle(sessionId: string): void {
    this.heartbeatManager.markSessionIdle(sessionId);
  }

  /** Check if the agent is currently idle (no active conversations) */
  isAgentIdle(): boolean {
    return this.heartbeatManager.isIdle();
  }

  /** Get current heartbeat status */
  getHeartbeatStatus(): {
    enabled: boolean;
    active: boolean;
    intervalMs: number;
    lastFireTime: Date | null;
    nextFireTime: Date | null;
    isIdle: boolean;
    activeConversations: number;
  } {
    return this.heartbeatManager.getStatus();
  }

  // ====== Planning & Reflection Integration ======

  /** Try to delegate subtasks to specialized swarm agents */
  private async trySwarmDelegation(
    plan: import("./planning-engine").ExecutionPlan,
    userMessage: string,
    sessionId: string
  ): Promise<string | null> {
    if (!this.swarmOrchestrator) return null;

    // Analyze plan steps to find delegation opportunities
    const delegationHints: string[] = [];
    const toolHints = plan.steps.map(s => s.toolHint).filter(Boolean) as string[];

    // Map tool hints to agent capabilities
    const capabilityMap: Record<string, string> = {
      "web_search": "web-search", "web_fetch": "web-fetch", "browser_navigate": "browser-navigate",
      "browser_act": "browser-act",
      "browser_wait": "browser-wait", "browser_screenshot": "browser-screenshot",
      "shell_exec": "shell-exec", "file_write": "file-write",
      "file_read": "file-read", "file_delete": "file-delete",
    };

    const requiredCapabilities = toolHints
      .map(h => capabilityMap[h] || h)
      .filter(Boolean);

    if (requiredCapabilities.length === 0) return null;

    // Find the best agent for these capabilities
    const bestAgent = this.swarmOrchestrator.findBestAgent(requiredCapabilities, "medium");
    if (!bestAgent) return null;

    // Delegate the task（delegate() 现在会实际执行）
    try {
      const delegationResult = await this.swarmOrchestrator.delegate({
        fromAgentId: "main",
        toAgentId: bestAgent.id,
        task: userMessage,
        context: plan.steps.map(s => s.description).join("; "),
        requiredCapabilities,
        priority: "medium",
        timeoutMs: 120000,
      });

      if (delegationResult.success && delegationResult.result) {
        // 委托实际执行成功——把结果作为上下文返回给主 agent
        delegationHints.push(`[Swarm] ${bestAgent.name} (${bestAgent.role}) 已完成委托任务。结果:\n${delegationResult.result}`);
        asyncLog(`[AgentModelExecutor] Swarm delegation completed: ${bestAgent.name} finished in ${delegationResult.timeSpentMs}ms for session "${sessionId}"\n`);
      } else if (delegationResult.success) {
        // delegate() 返回 success 但无 handler 执行（桩模式）
        delegationHints.push(`[Swarm] 任务已委派给 ${bestAgent.name} (${bestAgent.role})，专长: ${bestAgent.capabilities.join(", ")}`);
        asyncLog(`[AgentModelExecutor] Swarm delegation: ${bestAgent.name} assigned (stub mode) for session "${sessionId}"\n`);
      } else {
        delegationHints.push(`[Swarm] 委派失败: ${delegationResult.error ?? "unknown error"}`);
      }
    } catch (err) {
      asyncErr(`[AgentModelExecutor] Swarm delegation failed: ${err}\n`);
    }

    return delegationHints.length > 0 ? delegationHints.join("\n") : null;
  }

  /** Record a tool execution trace for reflection */
  recordToolTrace(sessionId: string, toolName: string, params: Record<string, unknown>, result: unknown, success: boolean, duration: number, error?: string): void {
    const traces = this.executionTraces.get(sessionId) || [];
    traces.push({
      toolName,
      params,
      result: typeof result === "string" ? result.slice(0, 500) : JSON.stringify(result).slice(0, 500),
      success,
      duration,
      timestamp: Date.now(),
      error,
    });
    // Keep last 20 traces per session
    if (traces.length > 20) traces.splice(0, traces.length - 20);
    this.executionTraces.set(sessionId, traces);

    // 同步记录到符号画布（借鉴 Infinite-Canvas CanvasAgentOp：Agent 操作 → 画布节点）
    // 把 SymbolicMemoryCanvas 从死代码变为生产可用，工具调用自动形成可视化任务图。
    if (this.memoryHub?.recordToolNodeToCanvas) {
      try {
        const resultPreview = typeof result === "string" ? result.slice(0, 80) : JSON.stringify(result).slice(0, 80);
        this.memoryHub.recordToolNodeToCanvas({
          toolName,
          params,
          success,
          error,
          resultPreview,
          sessionId,
        });
      } catch (err) {
        asyncErr(`[AgentModelExecutor] recordToolNodeToCanvas failed: ${err}\n`);
      }
    }

    // 发射活动事件（瞬态，仅 UI）— 借鉴 page-agent 双流架构的 activity 流
    this.emitActivity(sessionId, {
      type: "executed",
      tool: toolName,
      duration,
      success,
    });
  }

  // ── 反思契约（借鉴 page-agent MacroTool "Reflection-Before-Action"） ──

  /**
   * 记录反思+行动历史条目（持久化，喂 LLM 上下文）。
   *
   * 借鉴 page-agent PageAgentCore 的 #emitHistoryChange：每步完成后把反思
   * (evaluation/memory/nextGoal) + 行动 (toolName/input) + 结果推入历史，
   * 下一步组装 prompt 时渲染为 <step_N> 格式注入。
   */
  recordReflectionEntry(sessionId: string, entry: import("./reflection-contract").ReflectionHistoryEntry): void {
    const history = this.reflectionHistory.get(sessionId) || [];
    history.push(entry);
    // 保留最近 30 步（避免上下文膨胀）
    if (history.length > 30) history.splice(0, history.length - 30);
    this.reflectionHistory.set(sessionId, history);
  }

  /** 获取会话的反思历史。 */
  getReflectionHistory(sessionId: string): import("./reflection-contract").ReflectionHistoryEntry[] {
    return this.reflectionHistory.get(sessionId) || [];
  }

  /**
   * 渲染反思历史为 LLM 上下文文本。
   *
   * 借鉴 page-agent 的 #assembleUserPrompt：把 history 渲染为
   * <step_N>Evaluation/Memory/NextGoal/Action/Result</step_N> 格式。
   */
  renderReflectionHistory(sessionId: string): string {
    const history = this.reflectionHistory.get(sessionId) || [];
    if (history.length === 0) return "";
    // 用动态导入避免循环依赖
    const rendered = history.map((entry) => {
      // 内联 renderHistoryEntry 逻辑避免循环依赖
      const lines: string[] = [`<step_${entry.stepIndex}>`];
      if (entry.reflection.evaluationPreviousGoal) {
        lines.push(`Evaluation of Previous Step: ${entry.reflection.evaluationPreviousGoal}`);
      }
      if (entry.reflection.memory) {
        lines.push(`Memory: ${entry.reflection.memory}`);
      }
      if (entry.reflection.nextGoal) {
        lines.push(`Next Goal: ${entry.reflection.nextGoal}`);
      }
      const inputStr = JSON.stringify(entry.actionInput).slice(0, 200);
      lines.push(`Action: ${entry.actionName}(${inputStr})`);
      if (entry.actionOutput) {
        lines.push(`Result: ${entry.success ? "✅" : "❌"} ${entry.actionOutput}`);
      }
      if (entry.error) {
        lines.push(`Error: ${entry.error}`);
      }
      lines.push(`</step_${entry.stepIndex}>`);
      return lines.join("\n");
    });
    return `<agent_history>\n${rendered.join("\n")}\n</agent_history>`;
  }

  /** 清空会话的反思历史。 */
  clearReflectionHistory(sessionId: string): void {
    this.reflectionHistory.delete(sessionId);
  }

  // ── 双流信息架构：活动事件（瞬态，仅 UI，不进 LLM 上下文） ──

  /**
   * 订阅会话的活动事件流。
   * 借鉴 page-agent PageAgentCore 的 activity 事件：thinking/executing/executed/error/retrying。
   * 订阅者用于实时 UI 反馈（如进度条、状态栏），不应影响 LLM 推理。
   */
  subscribeActivity(
    sessionId: string,
    handler: (event: import("./reflection-contract").DualStreamEvent["activity"]) => void
  ): () => void {
    const handlers = this.activityStreams.get(sessionId) || [];
    handlers.push(handler);
    this.activityStreams.set(sessionId, handlers);
    return () => {
      const arr = this.activityStreams.get(sessionId);
      if (!arr) return;
      const idx = arr.indexOf(handler);
      if (idx >= 0) arr.splice(idx, 1);
    };
  }

  /** 发射活动事件（瞬态）。 */
  emitActivity(sessionId: string, event: import("./reflection-contract").DualStreamEvent["activity"]): void {
    const handlers = this.activityStreams.get(sessionId);
    if (!handlers || handlers.length === 0) return;
    for (const h of handlers) {
      try { h(event); } catch { /* 订阅者错误不影响主流程 */ }
    }
  }

  /** 清空会话的活动事件订阅。 */
  clearActivityStream(sessionId: string): void {
    this.activityStreams.delete(sessionId);
  }

  /** Update planning step status after tool execution */
  private updatePlanStep(sessionId: string, toolName: string, update: { status: string; result?: string; error?: string }): void {
    const plan = this.activePlans.get(sessionId);
    if (!plan || !this.planningEngine) return;
    // Find the step that matches this tool
    const matchingStep = plan.steps.find(s => s.toolHint === toolName && s.status === "in_progress");
    if (matchingStep) {
      this.planningEngine.updateStep(plan.id, matchingStep.id, {
        status: update.status as "completed" | "failed",
        result: update.result,
        error: update.error,
      });
    } else {
      // Mark the next pending step as in_progress if this tool matches its hint
      const nextStep = plan.steps.find(s => s.toolHint === toolName && s.status === "pending");
      if (nextStep) {
        this.planningEngine.updateStep(plan.id, nextStep.id, {
          status: update.status as "completed" | "failed",
          result: update.result,
          error: update.error,
        });
      }
    }
  }

  /** Check if reflection should be triggered and execute it */
  async checkAndReflect(sessionId: string): Promise<import("./reflection-engine").ReflectionResult | null> {
    if (!this.reflectionEngine) return null;
    const traces = this.executionTraces.get(sessionId) || [];
    if (!this.reflectionEngine.shouldReflect(traces)) return null;

    const plan = this.activePlans.get(sessionId);
    const planContext = plan ? this.planningEngine?.formatPlanForContext(plan) : undefined;

    try {
      // Try quick reflection first (no LLM cost)
      const quickResult = this.reflectionEngine.quickReflect(traces);
      if (quickResult.shouldReplan || quickResult.shouldRetry) {
        asyncLog(`[AgentModelExecutor] Quick reflection triggered: ${quickResult.analysis}\n`);
        return quickResult;
      }

      // Use LLM-based reflection for deeper analysis
      const result = await this.reflectionEngine.reflect(traces, planContext);
      asyncLog(`[AgentModelExecutor] Reflection result: continue=${result.shouldContinue}, replan=${result.shouldReplan}, retry=${result.shouldRetry}, confidence=${result.confidence}\n`);

      // Handle replan
      if (result.shouldReplan && plan && this.planningEngine) {
        const failedSteps = plan.steps.filter(s => s.status === "failed").length;
        if (this.planningEngine.shouldReplan(plan, failedSteps)) {
          const toolNames = Array.from(this.registeredTools.keys());
          const newPlan = await this.planningEngine.replan(plan, plan.goal, toolNames);
          this.activePlans.set(sessionId, newPlan);
          asyncLog(`[AgentModelExecutor] Replanned: ${newPlan.steps.length} steps (replan #${newPlan.replanCount})\n`);
        }
      }

      return result;
    } catch (err) {
      asyncErr(`[AgentModelExecutor] Reflection failed: ${err}\n`);
      return null;
    }
  }

  /** Get the active plan for a session */
  getActivePlan(sessionId: string): import("./planning-engine").ExecutionPlan | undefined {
    return this.activePlans.get(sessionId);
  }

  /** Get execution traces for a session */
  getExecutionTraces(sessionId: string): import("./reflection-engine").ToolExecutionTrace[] {
    return this.executionTraces.get(sessionId) || [];
  }

  /** Get swarm status */
  getSwarmStatus(): { agentCount: number; activeDelegations: number; agents: Array<{ id: string; name: string; role: string; status: string }> } {
    if (!this.swarmOrchestrator) return { agentCount: 0, activeDelegations: 0, agents: [] };
    return this.swarmOrchestrator.getStatus();
  }

  getGuardrailsStatus(): { enabled: boolean; stats?: import("./guardrails").GuardrailStats } {
    if (!this.guardrailsManager) return { enabled: false };
    return { enabled: true, stats: this.guardrailsManager.getStats() };
  }

  getObservabilityTraces(): import("./agent-observability").Trace[] {
    if (!this.observability) return [];
    return this.observability.getActiveTraces();
  }

  getAgentObservability(): import("./agent-observability").AgentObservability | null {
    return this.observability;
  }

  getPromptCacheStats(): import("./prompt-cache").CacheStats | null {
    if (!this.promptCache) return null;
    return this.promptCache.getCacheStats();
  }

  getACPAgents(): import("./acp-delegation").ACPAgent[] {
    if (!this.acpHandler) return [];
    return this.acpHandler.listAgents();
  }

  getWorkboard(): import("./workboard").Workboard | null {
    return this.workboard;
  }

  getComputedStatus(): import("./computed-status").ComputedStatusEngine | null {
    return this.computedStatusEngine;
  }

  getSteerManager(): import("./steer-command").SteerManager | null {
    return this.steerManager;
  }

  steer(sessionId: string, instruction: string, priority?: "low" | "normal" | "high" | "critical"): import("./steer-command").SteerResult | null {
    if (!this.steerManager) return null;
    return this.steerManager.steer(sessionId, instruction, { priority });
  }
}
/** Promise 超时包装（timer unref，测试环境不悬挂）。 */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
