import dotenv from "dotenv";
import * as path from "path";
import * as fs from "fs";
import * as dns from "dns";
import { randomBytes } from "node:crypto";
import { initTracing, shutdownTracing, spanCollector } from "./tracing";
import { WorkspaceManager } from "./workspace-manager";
import { resolveToolSessionId } from "./tool-session";

// IPv4 优先：避免 IPv6 DNS 解析延迟（借鉴 hermes-agent apply_ipv4_preference）
dns.setDefaultResultOrder("ipv4first");

dotenv.config({ path: path.resolve(__dirname, "..", "..", "..", ".env") });

function getServerVersion(): string {
  try {
    // Try multiple paths to find root package.json
    const candidates = [
      path.resolve(__dirname, "../../../../package.json"),
      path.resolve(__dirname, "../../../package.json"),
      path.resolve(__dirname, "../../package.json"),
      path.resolve(process.cwd(), "package.json"),
    ];
    for (const pkgPath of candidates) {
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
        if (pkg.version && pkg.name === "evoclaw") return pkg.version;
      }
    }
  } catch { /* version detection failed, using fallback */ }
  return "0.0.0-unknown";
}
const SERVER_VERSION = getServerVersion();
// 设置全局版本号，供 gateway健康检查和 /api/version 端点使用
(globalThis as Record<string, unknown>).__EVOCLAW_VERSION__ = SERVER_VERSION;

import { ServiceRegistry, EventBus, SystemEvents, ConfigManager, PluginManager, ConfigValidator, ConfigWatcher, CONFIG_SCHEMA, printMigrationHints, FeatureFlagStore, discoverExtensions, loadExtensions, classifyExtension, PersonaManager, EnvManager, getWorkspaceDir, type BeforeModelResolveHook } from "@evoclaw/core";
import { GatewayServer, ChannelManager, ProtocolHandler, WeixinPluginAdapter, ReplyReferenceManager, DeadLetterQueue, VoiceService, GatewayMetadataCache, WebhookManager, drainChatInput, retryDeadLetter, classifySendFailure } from "@evoclaw/gateway";
import type { ChannelMessage } from "@evoclaw/gateway";
import { TaskOrchestrator, AgentPoolManager, ActorSystem, AgentModelExecutor, TaskPlanner, BootstrapManager, CompactionManager, AgentLifecycleManager, QueueManager, SessionManager, ContextEngine, AgentRouter, SubagentRegistry, DelegateEngine, drainPendingResults, AutoReplyEngine, CommitmentManager, EventLedger, ExecutionCheckpointStore, HumanApprovalManager, TokenUsageTracker, RoomManager, getClarifyGateway, ContextPruningManager, PipelineRunner, createXssSanitizeStage, createSystemTagSanitizeStage, createLengthGuardStage, createEchoDetectionStage, createAttachmentInjectionStage, createGuardrailsStage, createPluginPreProcessStage, ConversationFlow, createConversationFlowStage } from "@evoclaw/agent";
import { DurableTaskRunner, getDurableTaskRunner, resetDurableTaskRunner, ModelFailoverManager } from "@evoclaw/agent";
import type { DurableTask } from "@evoclaw/agent";
import { GitOperations, CodeIntelligence, VisionAnalyzer, BrowserVault, runBackgroundReview, shouldRunBackgroundReview, DEFAULT_REVIEW_CONFIG } from "@evoclaw/agent";
import type { VisionChatFn, BatchToolExecutorFn, DLQRetryHandler, ReviewChatFn, ReviewMessage, BackgroundReviewConfig } from "@evoclaw/agent";
import { KanbanBoard, MoaEngine, ToolSearchEngine, toolQualityManager } from "@evoclaw/agent";
import type { MoaConfig, ModelRef } from "@evoclaw/agent";
import { SkillManager, AutoSkillManager, SkillDispatcher, SkillCurator, SkillLearner, SkillCircuitBreaker, SkillCapabilityEvaluator, LineageStore, probeSqlitePersistence } from "@evoclaw/skills";
import { EvolutionEngine, EvolutionTriggers, ExecutionAnalyzer, SkillQualityStore, SkillEvolver, EvolutionCoordinator, type SkillMetrics } from "@evoclaw/evolution";
import { MemoryHub, SemanticMemoryStore, MemoryHost } from "@evoclaw/memory";
import { SecurityGovernor, AuditCenter, TenantManager, SelfHealingManager, PermissionManager, ErrorRecoveryManager, ToolPolicyManager, DMPairingManager, PermissionRelay, TranscriptRedactor, MCPToolPoisoningScanner, ApprovalTimeoutManager, DevicePairingManager, setActiveSecurityLevel } from "@evoclaw/security";
import { MessageQueue, ProcessManager, FileSystemManager, BrowserController, PlaywrightBrowser, Logger, Crestodian, Observability, SandboxManager, CodeKernelRegistry, ShutdownForensics, createDefaultTTSProvider, TTSPlaybackRegistry, createTTSRegistry, createSttRegistry, processRegistry, ProcessCheckpointStore, SourceUpdater, installSafeIOHandlers } from "@evoclaw/infrastructure";
import { EmailClient } from "@evoclaw/email";
import { ScheduleManager, CronSuggestionManager, CronScheduler, RunLogStore, SchedulerExecutionStore, listBlueprints, getBlueprint, fillBlueprint, type ScheduledTask, type SqliteDatabaseLike } from "@evoclaw/scheduler";
import { ReportGenerator } from "@evoclaw/reporting";
import type { ReportData, ReportSection } from "@evoclaw/reporting";
import { TaskClassifier, SkillOrchestrator } from "@evoclaw/intelligence";
import { SecurityMiddleware } from "@evoclaw/security";
import { CopilotRouter, CredentialPool, A2AClient, A2AServer, EvalRunner, BUILTIN_EVAL_CASES, PromptRegistry, registerBuiltinPromptTemplates, destroyHttpAgents, findHydratableTodoResult } from "@evoclaw/agent";
import { SkillIndex } from "@evoclaw/skills";
import {
  registerFileTools,
  registerAutoSkillTools,
  registerBrowserTools,
  registerWebTools,
  registerEmailTools,
  registerSchedulerTools,
  registerShellMediaTools,
  registerProcessTools,
  registerSkillIndexTools,
  registerDocumentTools,
  registerVideoTools,
  registerImageTools,
  registerCodeIntelTools,
  registerVisionBatchTools,
  registerDevTools,
  registerMemoryTools,
  registerSessionSearchTools,
  registerClarifyTools,
  registerTtsTools,
  registerSttTools,
  registerKanbanTools,
  registerVerifyTools,
  registerTodoTools,
  getTodoStore,
  clearTodoStore,
  registerDelegateTools,
  registerBrowserCompletionTools,
  registerDiscordTools,
  registerXSearchTools,
} from "./tools";
import { withReviewOrigin } from "./review-origin";
import { computerUseDoctor, ensureClosedCodeFences, type ComputerUseDoctorReport } from "@evoclaw/core";
import { NativeComputerBackend, RobotJsComputerBackend, NutJsComputerBackend, registerComputerUseTools } from "./tools";
import type { ComputerBackend } from "./tools";
import { loadAndRegisterToolExtensions } from "./tools";

// ★ R41（hermes 9dd4f051ee）：stdout/stderr 管道断开（EPIPE）不是服务崩溃。
//   server 有多处 process.stdout.write + uncaughtException→exit(1)，不加监听
//   时日志管道关闭会打掉整个服务。只吞 EPIPE/流已销毁族。
//   ★ R42：必须放在**全部 import 之后**——TS 把 import 提升为 CJS require，
//   写在 import 之前的调用在 CJS 下是 TDZ（Cannot access 'infrastructure_1' before
//   initialization），服务直接启动崩溃。
installSafeIOHandlers();

export class EvoClawServer {
  /** 启动看门狗的阶段上报钩子（由 main() 注入；无看门狗时为 null）。 */
  startupPhaseReporter: ((phase: string) => void) | null = null;
  private registry: ServiceRegistry;
  private eventBus: EventBus;
  private configManager: ConfigManager;
  private personaManager: PersonaManager;
  private envManager: EnvManager;
  private logger: Logger;

  private gateway: GatewayServer;
  private taskOrchestrator: TaskOrchestrator;
  private agentPool: AgentPoolManager;
  private actorSystem: ActorSystem;
  private sandboxManager: SandboxManager;
  private codeKernelRegistry: CodeKernelRegistry;
  private conversationFlow: any;
  private agentModelExecutor: AgentModelExecutor;
  private durableRunner: DurableTaskRunner;
  private skillManager: SkillManager;
  private skillTranslateTimer: ReturnType<typeof setTimeout> | null = null;
  private evolutionEngine: EvolutionEngine;
  private evolutionTriggers: EvolutionTriggers | null = null;
  private evolutionMonitorTimer: ReturnType<typeof setInterval> | null = null;
  /** 后台复盘轮次计数（仅计数已产生有效回复的直接会话轮） */
  private reviewTurnCounters = new Map<string, number>();
  private skillQualityStore: SkillQualityStore | null = null;
  private executionAnalyzer: ExecutionAnalyzer | null = null;
  private skillEvolver: SkillEvolver | null = null;
  private evolutionCoordinator: EvolutionCoordinator | null = null;
  private memoryHub: MemoryHub;
  private securityGovernor: SecurityGovernor;
  private auditCenter: AuditCenter;
  private tenantManager: TenantManager;
  private selfHealing: SelfHealingManager;
  private messageQueue: MessageQueue;
  private processManager: ProcessManager;
  private fileSystemManager: FileSystemManager;
  private autoSkillManager: AutoSkillManager;
  private skillDispatcher: SkillDispatcher;
  private taskPlanner: TaskPlanner;
  private permissionManager: PermissionManager;
  private errorRecoveryManager: ErrorRecoveryManager;
  private browserController: BrowserController;
  private playwrightBrowser: PlaywrightBrowser;
  private browserToolsCleanup: (() => void) | null = null;
  private computerUseToolsCleanup: (() => void) | null = null;
  private emailClient: EmailClient;
  private scheduleManager: ScheduleManager;
  private cronSuggestionManager: CronSuggestionManager;
  private bootstrapManager: BootstrapManager;
  private workspaceManager: WorkspaceManager;
  private compactionManager: CompactionManager;
  private lifecycleManager: AgentLifecycleManager;
  private queueManager: QueueManager;
  private pluginManager: PluginManager;
  private sessionManager: SessionManager;
  private contextEngine: ContextEngine;
  private channelManager: ChannelManager;
  private failoverManager: ModelFailoverManager;
  private protocolHandler: ProtocolHandler;
  private reportGenerator: ReportGenerator;
  private taskClassifier: TaskClassifier;
  private skillOrchestrator: SkillOrchestrator;

  // Weixin plugin adapter
  private weixinPluginAdapter: WeixinPluginAdapter;

  // ── New modules (OpenClaw parity) ──
  private agentRouter: AgentRouter;
  private roomManager!: RoomManager;
  private toolPolicyManager: ToolPolicyManager;
  private dmPairingManager: DMPairingManager;
  private semanticMemory: SemanticMemoryStore;
  private subagentRegistry: SubagentRegistry;
  /** delegate_task 子代理执行引擎（对标 Hermes delegate_tool.py；配置默认值对齐 Hermes delegate_tool_config.py） */
  private delegateEngine: DelegateEngine;
  private cronScheduler: CronScheduler;
  private configValidator: ConfigValidator;
  private configWatcher: ConfigWatcher;
  /** 配置文件绝对路径（构造函数解析，start() 与持久化共用） */
  private configFilePath: string = path.resolve(process.cwd(), "config.json");

  // ── New P0/P1 modules ──
  private autoReplyEngine: AutoReplyEngine;
  private commitmentManager: CommitmentManager;
  private memoryHost: MemoryHost;

  // ── P2-2 签名出站 Webhook ──
  private webhookManager!: WebhookManager;
  private webhookDispose: (() => void) | null = null;
  private webhookPersistencePath: string = "";

  // ── ACP + Operations modules (Round 4) ──
  private eventLedger: EventLedger;
  private permissionRelay: PermissionRelay;
  private devicePairingManager: DevicePairingManager;
  private crestodian: Crestodian;
  private observability: Observability;
  private securityMiddleware: SecurityMiddleware;
  private copilotRouter: CopilotRouter;
  private credentialPool: CredentialPool;
  private skillIndex: SkillIndex;
  private featureFlagStore: FeatureFlagStore;
  private evalRunner: EvalRunner;

  // ── v0.70: 一线 AI Agent 能力对齐模块 ──
  private gitOperations: GitOperations;
  private codeIntelligence: CodeIntelligence;
  private visionAnalyzer: VisionAnalyzer;
  private browserVault: BrowserVault;
  private shutdownForensics: ShutdownForensics;

  // ── v0.77.0: Previously-unregistered services exposed via WebUI ──
  private kanbanBoard!: KanbanBoard;
  private moaEngine?: MoaEngine;
  private toolSearchEngine!: ToolSearchEngine;
  private computerBackend?: ComputerBackend;
  private computerUseDoctorReport?: ComputerUseDoctorReport;

  constructor() {
    this.registry = new ServiceRegistry();
    this.eventBus = new EventBus();
    // Expose the in-memory OTel span collector as a registry service so the
    // gateway can surface live traces via the /api/tracing/* endpoints.
    this.registry.registerService("spanCollector", spanCollector);
    // 注册 packageJson 供 /api/version 等端点读取版本号
    this.registry.registerService("packageJson", { version: SERVER_VERSION, name: "evoclaw" });
    // R40：源码更新器（git + pnpm）。只在 registry 中暴露；Server 本身不执行更新/重启。
    const sourceUpdater = new SourceUpdater({
      rootDir: process.cwd(),
      channel: (process.env.EVOCLAW_UPDATE_CHANNEL as "stable" | "beta" | "dev") || "stable",
    });
    this.registry.registerService("sourceUpdater", sourceUpdater);
    this.configManager = new ConfigManager();
    this.configManager.loadFromEnv();

    // ── Initialize structured logger (OpenClaw parity) ──
    this.logger = Logger.getInstance({
      minLevel: (process.env.LOG_LEVEL as any) || "info",
      prettyPrint: process.env.NODE_ENV !== "production",
    });
    this.registry.registerService("logger", this.logger);

    // ── ShutdownForensics — 关闭取证快照 ──
    this.shutdownForensics = new ShutdownForensics();
    this.registry.registerService("shutdownForensics", this.shutdownForensics);

    this.observability = new Observability({ metricsPrefix: "evoclaw" });
    this.observability.registerMetric({ name: "evoclaw_llm_calls_total", type: "counter", help: "Total LLM API calls", labels: ["provider", "model", "status"] });
    this.observability.registerMetric({ name: "evoclaw_llm_latency_ms", type: "histogram", help: "LLM call latency in milliseconds", labels: ["provider", "model", "status"] });
    this.observability.registerMetric({ name: "evoclaw_tool_calls_total", type: "counter", help: "Total tool invocations", labels: ["tool", "status"] });
    this.observability.registerMetric({ name: "evoclaw_tool_latency_ms", type: "histogram", help: "Tool invocation latency in milliseconds", labels: ["tool", "status"] });
    this.observability.registerMetric({ name: "evoclaw_active_sessions", type: "gauge", help: "Currently active sessions" });
    this.observability.registerMetric({ name: "evoclaw_evolution_cycles_total", type: "counter", help: "Total evolution engine cycles" });
    this.registry.registerService("observability", this.observability);
    // Agent-layer observability will be registered after agentModelExecutor is created
    this.observability.registerHealthComponent("gateway");
    this.observability.registerHealthComponent("taskOrchestrator");
    this.observability.registerHealthComponent("agentPool");
    this.observability.registerHealthComponent("skillManager");
    this.observability.registerHealthComponent("evolutionEngine");
    this.observability.registerHealthComponent("memoryHub");
    this.observability.registerHealthComponent("securityGovernor");
    this.observability.registerHealthComponent("messageQueue");

    // ── SQLite 技能持久化健康探针 ──
    // better-sqlite3 原生模块可用性为进程级事实：加载失败（典型为
    // NODE_MODULE_VERSION 不匹配）会导致技能持久化静默降级（no-op）。
    // 注册为 Observability 组件健康，初始探测 + 周期性刷新，使降级在
    // /api/health/report 与可观测性面板可见。
    this.observability.registerHealthComponent("skills:sqlite-store");
    const refreshSqliteHealth = () => {
      const probe = probeSqlitePersistence();
      this.observability.setComponentHealth(
        "skills:sqlite-store",
        probe.available ? "up" : "degraded",
        probe.available
          ? "SQLite persistence backend available"
          : `SQLite persistence backend unavailable: ${probe.reason ?? "unknown"}`,
      );
    };
    refreshSqliteHealth();
    const sqliteHealthTimer = setInterval(refreshSqliteHealth, 5 * 60 * 1000);
    sqliteHealthTimer.unref?.();

    this.securityMiddleware = new SecurityMiddleware(this.registry, this.eventBus);

    this.copilotRouter = new CopilotRouter();
    this.registry.registerService("copilotRouter", this.copilotRouter);

    this.credentialPool = new CredentialPool();
    this.registry.registerService("credentialPool", this.credentialPool);

    this.skillIndex = new SkillIndex();
    this.registry.registerService("skillIndex", this.skillIndex);

    // ── v0.70: 一线 AI Agent 能力对齐模块初始化 ──
    const projectRoot = path.resolve(__dirname, "..", "..", "..");
    this.gitOperations = new GitOperations({ cwd: projectRoot });
    this.codeIntelligence = new CodeIntelligence(projectRoot);
    this.visionAnalyzer = new VisionAnalyzer(this.createVisionChatFn());
    this.registry.registerService("gitOperations", this.gitOperations);
    this.registry.registerService("codeIntelligence", this.codeIntelligence);
    this.registry.registerService("visionAnalyzer", this.visionAnalyzer);

    // ── BrowserVault — 浏览器凭据保险库（对标 Hermes vault_store.py + vault_backends/local.py）──
    // AES-256-GCM 静态加密：密钥 data/vault/vault.key（0600 首次生成），库文件 data/vault/vault.json（0600）
    this.browserVault = new BrowserVault(path.resolve(projectRoot, "data", "vault"));
    this.registry.registerService("browserVault", this.browserVault);

    // ── Feature Flag Store (runtime feature toggles) ──
    this.featureFlagStore = new FeatureFlagStore({
      environment: process.env.NODE_ENV || "development",
      auditEvaluations: true,
      defaultEnabled: false,
    });
    this.featureFlagStore.registerAll([
      { key: "evolution", description: "自进化引擎 — 自动优化Agent行为和配置", enabled: true, owner: "core", updatedAt: Date.now() },
      { key: "compaction", description: "上下文压缩 — 长对话自动摘要以节省Token", enabled: true, owner: "core", updatedAt: Date.now() },
      { key: "sandbox", description: "技能沙箱 — 在隔离环境中执行用户自定义技能", enabled: true, owner: "security", updatedAt: Date.now() },
      { key: "mcp", description: "MCP协议支持 — Model Context Protocol工具集成", enabled: true, owner: "integration", updatedAt: Date.now() },
      { key: "a2ui", description: "A2UI协议 — Agent驱动的Canvas可视化界面", enabled: true, owner: "canvas", updatedAt: Date.now() },
      { key: "autoSkill", description: "自动技能发现与安装 — 根据任务自动匹配技能", enabled: true, owner: "skills", updatedAt: Date.now() },
      { key: "permissionFastTrack", description: "权限快速通道 — 白名单目录操作自动审批", enabled: true, owner: "security", updatedAt: Date.now() },
      { key: "copilotRouter", description: "Copilot路由 — 低价值任务自动降级到廉价模型", enabled: true, owner: "optimization", updatedAt: Date.now() },
      { key: "hotReload", description: "热重载 — 配置文件变更自动生效无需重启", enabled: true, owner: "devops", updatedAt: Date.now() },
      { key: "semanticMemory", description: "语义记忆 — 基于TF-IDF的语义搜索记忆存储", enabled: true, owner: "memory", updatedAt: Date.now() },
      { key: "selfHealing", description: "自愈管理 — 自动检测和恢复服务异常", enabled: true, owner: "devops", updatedAt: Date.now() },
      { key: "weixinIntegration", description: "微信集成 — 微信公众号/企业微信消息通道", enabled: false, owner: "integration", updatedAt: Date.now() },
      { key: "playwrightBrowser", description: "Playwright浏览器 — 高级网页自动化操作", enabled: true, owner: "browser", updatedAt: Date.now() },
      { key: "emailIntegration", description: "邮件集成 — 邮件收发与分析功能", enabled: false, owner: "integration", updatedAt: Date.now() },
      { key: "scheduledTasks", description: "定时任务 — Cron定时执行预设操作", enabled: true, owner: "scheduler", updatedAt: Date.now() },
      { key: "rolloutCanary", description: "金丝雀发布 — 百分比灰度发布新功能（仅对10%请求启用）", enabled: false, rolloutPercent: 10, owner: "devops", updatedAt: Date.now() },
      { key: "humanApproval", description: "人工审批 — 高风险工具操作需人工确认后执行", enabled: true, owner: "security", updatedAt: Date.now() },
      { key: "a2a", description: "A2A协议 — Agent-to-Agent跨框架通信协议支持", enabled: true, owner: "integration", updatedAt: Date.now() },
      { key: "botModeGroupRouting", description: "Bot Mode群聊路由 — 群消息经Room路由到命名智能体（@mention优先）", enabled: false, owner: "integration", updatedAt: Date.now() },
    ]);
    this.registry.registerService("featureFlagStore", this.featureFlagStore);

    // ── Config validation (OpenClaw parity) ──
    this.configValidator = new ConfigValidator(CONFIG_SCHEMA);
    this.registry.registerService("configValidator", this.configValidator);
    this.registry.registerService("config", this.configManager);

    // ── Persona（多角色管理，对标 hermes Profile 的「身份」子集） ──
    this.personaManager = new PersonaManager(path.resolve(process.cwd(), "data", "personas.json"));
    this.registry.registerService("personaManager", this.personaManager);

    // ── Env（运行时环境变量管理，对标 hermes EnvPage 的 env var 子集） ──
    this.envManager = new EnvManager(path.resolve(process.cwd(), "data", "env.json"));
    this.registry.registerService("envManager", this.envManager);

    this.configWatcher = new ConfigWatcher();
    const configFilePath = path.resolve(process.cwd(), "config.json");
    this.configFilePath = configFilePath;
    if (fs.existsSync(configFilePath)) {
      this.configManager.startWatching(configFilePath, this.configWatcher);
    } else {
      this.logger.info("config", `Optional config file not found, skipping hot-reload: ${configFilePath}`);
    }
    this.configManager.onChange((change) => {
      this.eventBus.publish("config.changed", change, "config-manager").catch(() => {});
    });
    this.configWatcher.onChange((filePath) => {
      this.logger.info("config", `Config file changed: ${filePath}, reloading...`);
    });
    this.registry.registerService("configWatcher", this.configWatcher);

    // ── Agent Router (OpenClaw parity) ──
    this.agentRouter = new AgentRouter({
      defaultAgentId: "default",
      baseWorkspaceDir: path.resolve(__dirname, "..", "..", "..", "data", "workspace"),
      baseSessionsDir: path.resolve(__dirname, "..", "..", "..", "data", "sessions"),
    });
    // Register the default agent
    this.agentRouter.registerAgent({
      id: "default",
      name: "EvoClaw",
      persona: this.configManager.get("persona") || {},
      workspace: path.resolve(__dirname, "..", "..", "..", "data", "workspace"),
      sessionsDir: path.resolve(__dirname, "..", "..", "..", "data", "sessions"),
      enabled: true,
      dmPolicy: "open",
      sandbox: "off",
    });
    this.registry.registerService("agentRouter", this.agentRouter);

    // ── RoomManager (P1-1 Bot Mode 群聊房间) ──
    this.roomManager = new RoomManager(path.resolve(__dirname, "..", "..", "..", "data"));
    this.roomManager.loadAll();
    this.registry.registerService("roomManager", this.roomManager);

    // ── Tool Policy Manager (OpenClaw parity) ──
    this.toolPolicyManager = new ToolPolicyManager();
    this.toolPolicyManager.assignPolicy("default", "main-agent-full-access");
    this.registry.registerService("toolPolicyManager", this.toolPolicyManager);

    // ── DM Pairing Manager (OpenClaw parity) ──
    this.dmPairingManager = new DMPairingManager(this.eventBus, {
      pairingStorePath: path.resolve(__dirname, "..", "..", "..", "data", "pairing-store.json"),
    });
    this.dmPairingManager.setChannelPolicy({
      channel: "webchat",
      policy: (process.env.DM_POLICY as any) || "open",
    });
    this.registry.registerService("dmPairingManager", this.dmPairingManager);

    // ── Semantic Memory (OpenClaw parity, TF-IDF based) ──
    this.semanticMemory = new SemanticMemoryStore({
      threshold: 0.05,
      defaultLimit: 10,
    });
    this.registry.registerService("semanticMemory", this.semanticMemory);

    // ── Subagent Registry (OpenClaw parity) ──
    this.subagentRegistry = new SubagentRegistry(this.eventBus, 10);
    this.registry.registerService("subagentRegistry", this.subagentRegistry);

    // ── Enhanced Cron Scheduler (OpenClaw parity) ──
    // P1-3：Cron 每次运行落 SQLite 持久 runId（RunLogStore 此前只有测试调用）。
    // better-sqlite3 不可用时（NODE_MODULE_VERSION 不匹配等）RunLogStore 创建会抛，
    // 此时跳过注入——CronScheduler 无 store 即退回历史行为（不记 runLog），不影响调度。
    let cronRunLogStore: RunLogStore | undefined;
    try {
      if (probeSqlitePersistence().available) {
        const Database = require("better-sqlite3") as new (file: string, opts?: Record<string, unknown>) => SqliteDatabaseLike;
        const dataDirRunLog = path.resolve(__dirname, "..", "..", "..", "data");
        fs.mkdirSync(dataDirRunLog, { recursive: true });
        const db = new Database(path.join(dataDirRunLog, "cron-run-logs.db"), { fileMustExist: false });
        cronRunLogStore = new RunLogStore(db as unknown as SqliteDatabaseLike);
      } else {
        this.logger.warn("cron", "RunLogStore 跳过：better-sqlite3 不可用，Cron 运行日志仅走内存 history");
      }
    } catch (err) {
      this.logger.warn("cron", `RunLogStore 初始化失败，Cron 运行日志仅走内存 history: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.cronScheduler = new CronScheduler({ maxConcurrentJobs: 5, runLogStore: cronRunLogStore });
    this.cronScheduler.on("job:start", (record) => {
      this.logger.info("cron", `Job "${record.jobName}" started`, { jobId: record.jobId });
    });
    this.cronScheduler.on("job:complete", (record) => {
      this.logger.info("cron", `Job "${record.jobName}" completed`, { jobId: record.jobId, duration: record.duration });
      // P1-3 Cron 运行间学习闭环：把成功运行沉淀进 memoryHub，下次运行前可继承。
      // 回调在 job 实际触发时执行（远晚于 memoryHub 初始化），此处直接引用安全。
      void this.memoryHub
        .rememberCronRun({
          jobId: record.jobId,
          jobName: record.jobName,
          success: true,
          result: record.result,
          durationMs: record.duration,
          sessionId: record.sessionId,
        })
        .catch((err) => this.logger.error("cron", `记忆沉淀失败（job:complete, jobId=${record.jobId}）: ${err instanceof Error ? err.message : String(err)}`));
    });
    this.cronScheduler.on("job:error", (record) => {
      this.logger.error("cron", `Job "${record.jobName}" failed`, record.error);
      // 失败运行同样入记忆（高 importance），并广播 TASK_FAILED 让 EvolutionEngine
      // 走既有的 LearningJournal.recordLearning 通道——复用而非新写一条失败处理链。
      void this.memoryHub
        .rememberCronRun({
          jobId: record.jobId,
          jobName: record.jobName,
          success: false,
          error: record.error,
          durationMs: record.duration,
          sessionId: record.sessionId,
        })
        .catch((err) => this.logger.error("cron", `记忆沉淀失败（job:error, jobId=${record.jobId}）: ${err instanceof Error ? err.message : String(err)}`));
      void this.eventBus.publish(
        SystemEvents.TASK_FAILED,
        { source: "cron", taskId: record.jobId, description: `Cron 任务「${record.jobName}」执行失败`, error: record.error, skillId: record.jobId },
        "server",
      );
    });
    this.registry.registerService("cronScheduler", this.cronScheduler);

    // 批次①（Hermes 对齐）：Cron 运行间学习闭环此前只挂在空转的 CronScheduler 上
    // （生产无任何 addJob 调用方）→ recall_runs 恒空、记忆无输入。现把学习闭环接到
    // 生产主力 ScheduleManager 的事件上：task_completed/task_failed → rememberCronRun
    // （运行间学习）；task_failed 另广播 TASK_FAILED（EvolutionEngine 学习通道）。
    // failure_streak_review 经 WebhookManager 默认事件表出站（批次②投递闭环）。
    this.eventBus.subscribe("scheduler.task_completed", async (event: { data?: { taskId?: string; name?: string; duration?: number; silent?: boolean } }) => {
      const d = event?.data ?? {};
      // R19C：静默 tick（agent_prompt 的 [SILENT] 判定）不进学习闭环——
      // 无实质输出的空转沉淀成记忆只会稀释「运行间学习」信号（hermes 同款）。
      if (d.silent === true) return;
      void this.memoryHub
        .rememberCronRun({
          jobId: d.taskId ?? "",
          jobName: d.name ?? "",
          success: true,
          durationMs: d.duration,
        })
        .catch((err) => this.logger.error("cron", `记忆沉淀失败（scheduler.task_completed, taskId=${d.taskId}）: ${err instanceof Error ? err.message : String(err)}`));
    });
    this.eventBus.subscribe("scheduler.task_failed", async (event: { data?: { taskId?: string; name?: string; error?: string } }) => {
      const d = event?.data ?? {};
      void this.memoryHub
        .rememberCronRun({
          jobId: d.taskId ?? "",
          jobName: d.name ?? "",
          success: false,
          error: d.error,
        })
        .catch((err) => this.logger.error("cron", `记忆沉淀失败（scheduler.task_failed, taskId=${d.taskId}）: ${err instanceof Error ? err.message : String(err)}`));
      void this.eventBus.publish(
        SystemEvents.TASK_FAILED,
        { source: "cron", taskId: d.taskId, description: `Cron 任务「${d.name}」执行失败`, error: d.error, skillId: d.taskId },
        "server",
      );
    });

    // ── Auto-Reply Engine (OpenClaw parity) ──
    this.autoReplyEngine = new AutoReplyEngine(this.eventBus);
    this.autoReplyEngine.configure({
      enabled: true,
      globalCooldownMs: 10_000,
      rules: [
        {
          id: "dm-welcome",
          label: "DM Welcome",
          trigger: "dm",
          template: "你好 {{sender}}！我是 EvoClaw 助手。请问有什么可以帮你的？",
          priority: 10,
          cooldownMs: 60_000,
        },
      ],
    });
    this.registry.registerService("autoReplyEngine", this.autoReplyEngine);

    // ── Commitment Manager (OpenClaw parity) ──
    this.commitmentManager = new CommitmentManager(this.eventBus, {
      storePath: path.resolve(__dirname, "..", "..", "..", "data", "commitments.json"),
    });
    this.registry.registerService("commitmentManager", this.commitmentManager);

    // ── Memory Host SDK (OpenClaw parity) ──
    this.memoryHost = new MemoryHost(
      {
        maxEntries: 10_000,
        defaultTtlMs: 86_400_000, // 24 hours
        storePath: path.resolve(__dirname, "..", "..", "..", "data", "memory-host.json"),
      },
      this.eventBus,
    );
    this.registry.registerService("memoryHost", this.memoryHost);

    // ── Event Ledger (ACP: event sourcing) ──
    this.eventLedger = new EventLedger({
      storeDir: path.resolve(__dirname, "..", "..", "..", "data", "ledger"),
      maxEntriesPerFile: 10_000,
      autoFlushMs: 5_000,
    });
    this.registry.registerService("eventLedger", this.eventLedger);

    // ── Permission Relay (ACP: centralized permission control) ──
    this.permissionRelay = new PermissionRelay(
      {
        autoApprovePatterns: ["file_read", "file_list", "task_plan", "skill_list", "error_stats", "permission_status"],
        autoDenyPatterns: [],
        defaultTimeoutMs: 30_000,
        maxPending: 50,
      },
      this.eventBus,
    );
    this.registry.registerService("permissionRelay", this.permissionRelay);

    // ── Device Pairing（可信设备配对：web/mobile/desktop/cli） ──
    this.devicePairingManager = new DevicePairingManager(this.eventBus);
    this.registry.registerService("devicePairingManager", this.devicePairingManager);

    // ── Crestodian (Daemon Operations Manager) ──
    this.crestodian = new Crestodian(
      {
        checkIntervalMs: 60_000,
        maxOperationHistory: 500,
      },
      this.eventBus,
    );
    // Register all key services with Crestodian for Ops tab health monitoring
    this.crestodian.setServiceHealth("agentModelExecutor", "ok", { version: "1.0" });
    this.crestodian.setServiceHealth("gatewayServer", "ok", { port: process.env.EvoClaw_PORT || "27788" });
    this.crestodian.setServiceHealth("autoSkillManager", "ok");
    this.crestodian.setServiceHealth("skillDispatcher", "ok");
    this.crestodian.setServiceHealth("eventLedger", "ok");
    this.crestodian.setServiceHealth("permissionManager", "ok");
    this.crestodian.setServiceHealth("taskOrchestrator", "ok");
    this.crestodian.setServiceHealth("featureFlagStore", "ok");
    this.registry.registerService("crestodian", this.crestodian);

    this.registry.registerService("registry", this.registry);
    this.registry.registerService("eventBus", this.eventBus);

    const dataDir = path.resolve(__dirname, "..", "..", "..", "data");

    // ── Voice Service (local speech recognition + P2-1 输出侧 TTS/barge-in) ──
    const voiceService = new VoiceService(path.join(dataDir, "voice"));
    this.registry.registerService("voiceService", voiceService);
    // P2-1 TTS provider + barge-in 会话注册表：缺 key 自动降级静音（不报错），
    // gateway 的 /api/voice/tts、/api/voice/barge-in 惰性 resolve 这两个服务
    this.registry.registerService("ttsProvider", createDefaultTTSProvider(process.env));
    this.registry.registerService("ttsPlaybackRegistry", new TTSPlaybackRegistry());
    // TTS/STT Provider Registry（Hermes 对齐 Step 5：edge/local 免费默认链）——
    // 工具层 + 状态面通过 resolveService 取用；无 key 只是 isAvailable=false（不抛）。
    this.registry.registerService("ttsRegistry", createTTSRegistry(process.env));
    this.registry.registerService("sttRegistry", createSttRegistry(process.env));

    // R30：把桌面控制 doctor 报告作为只读服务暴露，供 gateway REST /api/computer-use/status 使用。
    this.registry.registerService("computerUseDoctor", {
      report: (): ComputerUseDoctorReport =>
        this.computerUseDoctorReport ?? computerUseDoctor(this.computerBackend?.name ?? ""),
    });
    this.gateway = new GatewayServer(this.registry, this.eventBus);
    this.agentPool = new AgentPoolManager(this.registry, this.eventBus);
    this.registry.registerService("agentPool", this.agentPool);
    this.taskOrchestrator = new TaskOrchestrator(this.registry, this.eventBus);
    this.registry.registerService("taskOrchestrator", this.taskOrchestrator);
    this.actorSystem = new ActorSystem();
    this.registry.registerService("actorSystem", this.actorSystem);
    // ── SandboxManager（沙箱一等公民） ──
    // DockerSandbox/SSHSandbox 已在 packages/infrastructure 完整实现（含安全加固：
    // --read-only / --cap-drop=ALL / --network=none / --memory / --cpu-shares / -u nobody /
    // --tmpfs /workspace:noexec,nosuid），此处注册为服务让 execute_code 工具与
    // /api/sandbox/* REST 端点可用。Docker 不可用时降级返回 not-available，不影响启动。
    this.sandboxManager = new SandboxManager();
    this.registry.registerService("sandboxManager", this.sandboxManager);
    // ── 会话持久代码 kernel（execute_code persistent:true；Hermes code_kernel 对齐） ──
    // LRU 池（每 owner+interpreter+cwd 一键一常驻解释器）；宿主崩溃由子进程看门狗 +
    // 低频 reaper 回收，无需显式 shutdown 也不会泄漏；显式关停同样销毁全部内核。
    this.codeKernelRegistry = new CodeKernelRegistry();
    this.codeKernelRegistry.sweepStaleDirs();
    this.registry.registerService("codeKernel", this.codeKernelRegistry);
    this.sandboxManager.listBackends().then((backends) => {
      const available = backends.filter((b) => b.available).map((b) => b.type).join(",") || "none";
      this.logger.info("server", `SandboxManager registered; available backends: ${available}`);
    }).catch((err) => {
      this.logger.warn("server", `SandboxManager backend probe failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    // ── hermes 式软超时预算（ms）──
    // 预算到后存检查点 + 转后台续跑（enterDurablePause），HTTP 立即返回
    // 阶段性回复（⏳），而不是让长任务一直跑到真完成才响应——后者会让
    // 等待中的 HTTP 客户端先超时（v7 压测实测 600~720s 的任务全部被
    // 客户端 500s 超时误判）。默认 6 分钟（DEFAULT_MODEL_CONFIG）；
    // CHAT_TIMEOUT_MS=0 显式禁用，CHAT_TIMEOUT_MS=600000 等可调整。
    const chatTimeoutRaw = process.env.CHAT_TIMEOUT_MS?.trim();
    const chatTimeoutMs =
      chatTimeoutRaw !== undefined && chatTimeoutRaw !== "" && /^\d+$/.test(chatTimeoutRaw)
        ? Number.parseInt(chatTimeoutRaw, 10)
        : undefined;
    this.agentModelExecutor = new AgentModelExecutor(
      this.registry,
      this.eventBus,
      chatTimeoutMs !== undefined ? { chatTimeoutMs } : undefined,
      this.personaManager.getActivePersonaConfig(),
      { storeDir: dataDir }
    );

    // ── DelegateEngine（delegate_task 子代理执行引擎，对标 Hermes delegate_tool.py）──
    // 必须在 agentModelExecutor 之后创建（依赖其 chat/abortSession 执行面）。
    // 默认值对齐 Hermes delegate_tool_config.py：max_concurrent_children=10、
    // max_spawn_depth=1（flat）、orchestrator_enabled=true。config.yaml 的
    // delegation.* 接线留待 ConfigManager schema 扩展。
    this.delegateEngine = new DelegateEngine({
      executor: this.agentModelExecutor,
      eventBus: this.eventBus,
      subagentRegistry: this.subagentRegistry,
      sessionsDir: path.resolve(__dirname, "..", "..", "..", "data", "sessions"),
    });
    this.registry.registerService("delegateEngine", this.delegateEngine);

    // ── 可持久化超长任务引擎（断点续跑）：消除「超时即失败 + 请简化请求」──
    // 复用单例，确保 executor 内部与 server 拿到同一实例；用 dataDir 定位落盘点，
    // 进程重启后 runner.resumeAll() 会重新把未完成任务转入后台续跑。
    resetDurableTaskRunner();
    this.durableRunner = getDurableTaskRunner(dataDir);
    // ★ 审计 Q4：续跑驱动由 executor 统一提供（runner.resume 单飞），这里不再
    // 直接 chat——直接 chat 会绕过 activeResume 去重与有界续跑循环。
    this.agentModelExecutor.setDurableTaskRunner(this.durableRunner);
    // 注册为服务：网关 durable-tasks REST 端点通过 registry 解析，
    // 前端（web-ui 无 WebSocket 连接）才能轮询后台续跑任务直至拿到 finalReply。
    this.registry.registerService("durableTaskRunner", this.durableRunner);

    // Wire GatewayMetadataCache → agentModelExecutor → tokenUsageTracker so
    // real-time cost estimation uses actual provider prices (not the stub
    // getModelCost: () => undefined that previously forced fallback defaults).
    const gatewayMetadataCache = new GatewayMetadataCache();
    this.registry.registerService("gatewayMetadataCache", gatewayMetadataCache);
    this.agentModelExecutor.setGatewayMetadataCache(gatewayMetadataCache);
    // Register TokenUsageTracker for real-time token/cost tracking
    const tokenUsageTracker = new TokenUsageTracker({
      retainCount: 10000,
      cache: this.agentModelExecutor.getModelCostProvider?.() as any,
      storeDir: path.join(dataDir, "token-usage"),
    });
    this.registry.registerService("tokenUsageTracker", tokenUsageTracker);
    // Wire token usage recording into the LLM call flow
    this.agentModelExecutor.setTokenUsageTracker(tokenUsageTracker);
    // Register PromptRegistry singleton and load built-in templates.
    // Centralised prompt management: templates can be overridden by files in
    // data/prompts/*.md and versioned for A/B testing.
    const promptRegistry = PromptRegistry.getInstance({
      promptsDir: path.join(dataDir, "prompts"),
    });
    registerBuiltinPromptTemplates(promptRegistry);
    this.registry.registerService("promptRegistry", promptRegistry);
    // Register agent-layer observability for /metrics endpoint
    const agentObs = this.agentModelExecutor.getAgentObservability();
    if (agentObs) {
      this.registry.registerService("agentObservability", agentObs);
    }
    // Register the execution checkpoint store as a service for system-wide access
    const executionCheckpointStore = this.agentModelExecutor.getExecutionCheckpointStore();
    this.registry.registerService("executionCheckpointStore", executionCheckpointStore);
    this.skillManager = new SkillManager(this.registry, this.eventBus);
    // SkillCurator: 技能生命周期管理（使用跟踪、自动归档、进化记录、恢复）
    // 之前从未实例化，导致 /api/skills/:id/evolution、/api/skills/curate 永远 503，
    // 且 EvolutionEngine 的 curateFromEvolutionCandidate/curateImproveFromFeedback 静默返回。
    // 此处实例化后会自注册为 "skillCurator" 服务，并启动自动归档定时器。
    const skillCurator = new SkillCurator(
      this.registry,
      this.eventBus,
      path.resolve(dataDir, "skills"),
      path.resolve(dataDir, "skills-archive"),
      path.resolve(dataDir, "skill-curator"),
    );
    skillCurator.start();
    // SkillCircuitBreaker: 技能熔断器，失败技能自动熔断避免浪费 LLM 配额
    new SkillCircuitBreaker(this.registry, this.eventBus);
    // SkillCapabilityEvaluator: TF-IDF 能力评估，用于技能调度择优
    new SkillCapabilityEvaluator(this.registry, this.eventBus);
    this.evolutionEngine = new EvolutionEngine(this.registry, this.eventBus, { storeDir: dataDir });
    // EvolutionEngine self-registers in its constructor — no manual registerService needed
    this.crestodian.setServiceHealth("evolutionEngine", "ok");

    // ── EvolutionTriggers 接线（三触发器：post-analysis / tool-degradation / metric-monitor）──
    // 源码曾被当作死代码删除（1c29f4a），现恢复并挂到真实运行时：
    //   1. 每 10 分钟读取 ToolQualityManager 报告 + SkillManager 技能统计；
    //   2. 触发建议先经 LLMReflector.confirmSuggestion 二次确认（防循环/防误报）；
    //   3. 已确认建议送入 EvolutionEngine.startEvolutionCycle（评估→沙箱→发布）。
    this.evolutionTriggers = new EvolutionTriggers({}, (suggestion) =>
      this.evolutionEngine.confirmEvolutionSuggestion(suggestion),
    );
    this.registry.registerService("evolutionTriggers", this.evolutionTriggers);
    this.agentModelExecutor.setEvolutionTriggerStatsProvider(() => this.evolutionTriggers?.getStats() ?? null);

    // ── OpenSpace 对齐闭环接线（2026-11-22）──
    // 录制已由 AgentModelExecutor/RecordingManager 落盘；此处补上消费端：
    //   任务结束 → ExecutionAnalyzer（LLM 独立判定）→ SkillQualityStore（四计数器）
    //   → 演化建议（LLM 二次确认）→ SkillEvolver（FIX/DERIVED/CAPTURED 直接写盘）。
    // 全部后台化，不阻塞回复、不修改 prompt/history（缓存神圣）。
    const auxComplete = async (input: {
      systemPrompt: string;
      prompt: string;
      maxTokens?: number;
      deadlineMs?: number;
    }): Promise<string> =>
      this.agentModelExecutor.runAuxiliaryPrompt({
        systemPrompt: input.systemPrompt,
        prompt: input.prompt,
        maxTokens: input.maxTokens,
        timeoutMs: input.deadlineMs,
        task: "background_review",
        sessionId: "evolution",
      });

    this.skillQualityStore = new SkillQualityStore({ dataDir });
    this.registry.registerService("skillQualityStore", this.skillQualityStore);
    this.executionAnalyzer = new ExecutionAnalyzer(auxComplete);
    this.skillEvolver = new SkillEvolver({
      skillsRoot: path.resolve(dataDir, "skills"),
      dataDir,
      complete: auxComplete,
      lineageStore: new LineageStore(dataDir),
      skillManager: this.skillManager,
      eventBus: this.eventBus,
    });
    this.evolutionCoordinator = new EvolutionCoordinator({
      analyzer: this.executionAnalyzer,
      qualityStore: this.skillQualityStore,
      evolver: this.skillEvolver,
      confirmSuggestion: (suggestion) =>
        this.evolutionEngine.confirmEvolutionSuggestion(suggestion),
      toolQuality: toolQualityManager,
      eventBus: this.eventBus,
    });
    this.registry.registerService("evolutionCoordinator", this.evolutionCoordinator);
    this.agentModelExecutor.setPostRunAnalysisHook((input) =>
      this.evolutionCoordinator?.handleRun(input).then(() => undefined) ?? Promise.resolve(),
    );
    this.agentModelExecutor.setSkillQualityProvider({
      isLowQuality: (name) => this.skillQualityStore?.isLowQuality(name) ?? false,
    });

    this.evolutionTriggers.on("evolution:confirmed", (suggestion: { reason: string; type: string; targetSkillIds: string[]; proposedChange: string; triggeredBy: string; triggerMetrics?: Record<string, unknown> }) => {
      void this.evolutionEngine
        .submitTriggeredEvolution(suggestion)
        .catch((err: unknown) => this.logger.warn("evolution", `submitTriggeredEvolution failed: ${err instanceof Error ? err.message : String(err)}`));
    });
    const runEvolutionTriggerMonitor = async () => {
      try {
        const triggers = this.evolutionTriggers;
        if (!triggers) return;
        // A/B 闭环：消费到期的回滚判定并发 EVOLUTION_ROLLBACK
        // （放在 startTask 前，不占用触发器的迭代/防循环预算）。
        await this.evolutionEngine.consumeABRollbacks();
        // 后台周期监控不是新任务：不得清空 addressed/迭代上限，否则防循环失效。
        triggers.startTask(`monitor:${Date.now()}`, {
          resetAddressed: false,
          resetIterations: false,
        });
        await triggers.processToolDegradation(this.agentModelExecutor.getToolQualityReport());
        // 指标来源：持久化质量库（技能 × 任务结果归因）；冷启动无样本时跳过。
        const metrics: SkillMetrics[] = this.skillQualityStore?.toTriggerMetrics() ?? [];
        if (metrics.length > 0) {
          await triggers.processMetricCheck(metrics);
        }
        triggers.endTask();
      } catch (err) {
        this.logger.warn("evolution", `trigger monitor failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    this.evolutionMonitorTimer = setInterval(() => { void runEvolutionTriggerMonitor(); }, 10 * 60 * 1000);
    this.evolutionMonitorTimer.unref?.();
    this.memoryHub = new MemoryHub(this.registry, this.eventBus);
    // MemoryHub self-registers in its constructor — no manual registerService needed
    this.agentModelExecutor.setMemoryHub(this.memoryHub);
    this.bootstrapManager = new BootstrapManager(this.configManager);
    this.agentModelExecutor.setBootstrapManager(this.bootstrapManager);
    this.registry.registerService("bootstrapManager", this.bootstrapManager);
    // 工作区运行时切换：admin API（POST /api/workspace）通过 registry 解析此服务。
    // 顺序：先注册 service → 实际的 executor/bootstrap setter 调用在 switchTo/reset 时于 manager 内触发。
    this.workspaceManager = new WorkspaceManager(this.agentModelExecutor, this.bootstrapManager, this.eventBus);
    this.registry.registerService("workspaceManager", this.workspaceManager);
    this.bootstrapManager.initialize().then((ctx) => {
      this.logger.info("server", `Bootstrap initialized: bootstrapPending=${ctx.bootstrapPending}, missingFiles=${ctx.missingFiles.join(",") || "none"}`);
    }).catch((err) => {
      this.logger.error("server", `Bootstrap initialization failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    this.compactionManager = new CompactionManager();
    this.agentModelExecutor.setCompactionManager(this.compactionManager);
    this.registry.registerService("compactionManager", this.compactionManager);
    this.lifecycleManager = new AgentLifecycleManager(this.eventBus);
    this.agentModelExecutor.setLifecycleManager(this.lifecycleManager);
    this.registry.registerService("lifecycleManager", this.lifecycleManager);
    this.queueManager = new QueueManager(this.eventBus);
    this.agentModelExecutor.setQueueManager(this.queueManager);
    this.registry.registerService("queueManager", this.queueManager);
    this.queueManager.loadPersistedQueues();
    this.pluginManager = new PluginManager(path.resolve(__dirname, "..", "..", "..", "data", "plugins"));
    this.pluginManager.setEventBus(this.eventBus);
    this.pluginManager.setRegistry(this.registry);
    this.agentModelExecutor.setPluginManager(this.pluginManager);
    this.registry.registerService("pluginManager", this.pluginManager);
    this.sessionManager = new SessionManager({
      sessionsDir: path.resolve(__dirname, "..", "..", "..", "data", "sessions"),
      writeLockTimeoutMs: 60000,
      truncateAfterCompaction: true,
    });
    this.agentModelExecutor.setSessionManager(this.sessionManager);
    this.registry.registerService("sessionManager", this.sessionManager);

    this.contextEngine = new ContextEngine({
      workspacePath: path.resolve(__dirname, "..", "..", "..", "data", "workspace"),
      maxContextTokens: 128000,
      reserveTokens: 4000,
      // ★ P0-4：配置 timezone/platformHint 使 CE ephemeral suffix 非空，
      // 与 llm-caller fallback 路径的 ephemeralSuffix 逐字节一致——
      // CE/非-CE 两路径切换不失效 provider 缓存。
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
      platformHint: process.platform,
    });
    this.agentModelExecutor.setContextEngine(this.contextEngine);
    this.registry.registerService("contextEngine", this.contextEngine);

    // ── ContextPruning: trim large tool results and clear old ones ──
    const contextPruningManager = new ContextPruningManager({
      softTrimThreshold: 4000,
      hardClearTurnThreshold: 10,
      enableSoftTrim: true,
      enableHardClear: true,
    });
    this.agentModelExecutor.setContextPruningManager(contextPruningManager);
    this.registry.registerService("contextPruningManager", contextPruningManager);
    process.stdout.write(`[Server] ContextPruning initialized\n`);

    // ── InputPipeline: sequential stage-based input processing ──
    // （ESM 下不要再写 require("@evoclaw/agent")：同文件顶部已静态 import，
    //   CJS require 走 workspace 包的 dist 入口，源码测试环境/未构建环境直接
    //   MODULE_NOT_FOUND——与 shell-media-tools 审计写入是同一族。）
    // 对话流护栏（NeMo Guardrails 风格）：维护多轮对话状态机，
    // 意图分类 + 状态转移规则 + 话题白名单 + 渐进式 jailbreak 检测
    this.conversationFlow = new ConversationFlow({ suspicionThreshold: 5 });
    const inputPipeline = new PipelineRunner([
      createXssSanitizeStage(),
      createSystemTagSanitizeStage(),
      createLengthGuardStage(4000),
      createEchoDetectionStage(),
      createAttachmentInjectionStage(),
      createGuardrailsStage(this.agentModelExecutor.getGuardrailsManager()),
      createConversationFlowStage(this.conversationFlow),
      createPluginPreProcessStage(this.pluginManager),
    ]);
    this.agentModelExecutor.setInputPipeline(inputPipeline);
    this.registry.registerService("inputPipeline", inputPipeline);
    this.registry.registerService("conversationFlow", this.conversationFlow);
    process.stdout.write(`[Server] InputPipeline initialized with 8 stages (incl. conversation-flow)\n`);

    // ── CopilotRouter: route simple tasks to cheaper models ──
    // v0.42.0: No longer defaults to gpt-4o-mini. Uses user's LLM config order.
    // ★ 2026-11-23 修复（双实例缺陷）：这里曾用 setCopilotRouter({...}) 新建一个
    //   实例，而网关 applyLLMConfig() 的 updateUserProviders() 只灌到构造期
    //   注册的 `copilotRouter` 服务（上面 this.copilotRouter）——执行器那份
    //   userProviders 永远为空，降级从未发生。现在把同一引用交给执行器。
    this.agentModelExecutor.setCopilotRouter(this.copilotRouter);
    process.stdout.write(`[Server] CopilotRouter wired to executor (same instance; respects user LLM config order)\n`);

    // ── R11 P0 死码接线：ModelFailoverManager ──
    // 台账：类完整（707 行）+ 两 API 路由（/api/system/failover/status|reset）+
    // web-ui OpsPage 消费面俱全，但 0 实例化 → 路由恒 503。
    // hermes-first 差异：hermes 的 failover 管理器直接参与请求路径（execWithFallback
    // 包裹每次调用）；EvoClaw 生产已有活熔断（llm-caller ProviderHealthTracker 30s 冷却
    // + skip list + CrossSessionRateGuard），语义重叠但键域/响应速度不同。
    // 决策：manager 作为「记账镜像 + 统一状态面」接线，不做第二套请求路径熔断：
    //  1. executor 转发每次 provider 成功/失败 → manager 健康分/熔断统计
    //  2. status 路由：manager 视图 + 活 tripped 态合并（OpsPage 显示真实熔断）
    //  3. reset 路由：manager 熔断 + 活 ProviderHealthTracker 一并重置（真重置）
    this.failoverManager = new ModelFailoverManager();
    this.registry.registerService("failoverManager", this.failoverManager);
    this.agentModelExecutor.setFailoverManager(this.failoverManager);

    this.channelManager = new ChannelManager(this.eventBus);
    this.agentModelExecutor.setChannelManager(this.channelManager as any);
    this.registry.registerService("channelManager", this.channelManager);
    // P2 接线（2026-11-23）：把 PluginManager 注入渠道层，使
    // message_received / message_sending / message_sent 钩子真正派发
    // （Security Middleware 的 ContentGuard 入站/出站扫描此前是死码）。
    // 注意：security-middleware 插件在下方 registerHooks 阶段才注册，
    // 但 setPluginManager 只存引用，hasHooks() 在消息流经时才求值 → 顺序无碍。
    this.channelManager.setPluginManager(this.pluginManager);
    // R11 P0：入站分发去重（channel+messageId，处理失败不记账允许平台重投）
    this.channelManager.enableDispatchDedupe({
      persistPath: path.resolve(__dirname, "..", "..", "..", "data", "dispatch-dedupe.json"),
      persistEnabled: true,
    });

    // ── Dead Letter Queue ──
    const dlq = new DeadLetterQueue({ storageDir: path.resolve(__dirname, "..", "..", "..", "data", "dlq") });
    this.registry.registerService("deadLetterQueue", dlq);
    this.channelManager.onSendFailure((channel, target, text, error, options) => {
      // ★ R42：被 message_sending 钩子主动拦截的消息不进 DLQ——不是投递故障，重投只会被
      //   再次拦截（hermes 投递终态 suppressed 与 failed 分开记）。失败按错误文本归类，
      //   此前恒写 "unknown" 使 DLQ 面板的类型列/筛选/统计全部失效。
      if (options?.blockedByPolicy) {
        process.stdout.write(`[Server] Outbound send suppressed by message_sending hook (${channel}/${target}): ${error}\n`);
        return;
      }
      try {
        dlq.enqueue({
          channel,
          target,
          content: text,
          contentType: "text",
          error,
          retryCount: 0,
          originalSentAt: new Date().toISOString(),
          failureType: classifySendFailure(error),
        });
      } catch { /* non-critical */ }
    });

    // ── Reply Reference Manager ──
    const replyRefManager = new ReplyReferenceManager({ autoClean: true, cleanIntervalMs: 300_000 });
    this.registry.registerService("replyReferenceManager", replyRefManager);

    // ── Human-in-the-Loop Approval Manager (feature-flagged, default: off) ──
    if (this.featureFlagStore.isEnabled("humanApproval")) {
      // storePath：信任规则 + 审批配置（超时/默认动作）持久化到磁盘，
      // 否则 WebUI「已保存」重启后丢失。
      const humanApprovalManager = new HumanApprovalManager({
        storePath: path.resolve(__dirname, "..", "..", "..", "data", "human-approval.json"),
      });
      this.agentModelExecutor.setHumanApprovalManager(humanApprovalManager);
      this.registry.registerService("humanApprovalManager", humanApprovalManager);
      this.logger.info("server", "Human-in-the-Loop approval system enabled");
    }

    // ── A2A (Agent-to-Agent) Protocol (feature-flagged, default: off) ──
    const a2aClient = new A2AClient();
    this.registry.registerService("a2aClient", a2aClient);

    const a2aAuthType = (process.env.EVOCLAW_A2A_AUTH as "none" | "api_key") || "api_key";
    const a2aValidApiKeys = process.env.EVOCLAW_A2A_API_KEYS?.split(",").map(k => k.trim()).filter(Boolean);
    let a2aEnabled = this.featureFlagStore.isEnabled("a2a");
    if (a2aEnabled && a2aAuthType === "api_key" && (!a2aValidApiKeys || a2aValidApiKeys.length === 0)) {
      process.stderr.write("[Server] A2A authType is api_key but no API keys configured, disabling A2A\n");
      a2aEnabled = false;
    }
    const a2aServer = new A2AServer({
      publicUrl: process.env.EVOCLAW_A2A_URL || `http://localhost:${process.env.EvoClaw_PORT || "27788"}`,
      enabled: a2aEnabled,
      authType: a2aAuthType,
      validApiKeys: a2aValidApiKeys,
    });
    a2aServer.setTaskHandler(async (task) => {
      const input = typeof task.input === "string" ? task.input : JSON.stringify(task.input);
      const sessionId = `a2a-${task.id}`;
      const drain = this.prependPendingResults(sessionId, input);
      const result = await this.delegateEngine.withSession(sessionId, () =>
        this.agentModelExecutor.chat(drain.input, { sessionId }),
      );
      drain.ackPendingResults();
      return result;
    });
    a2aServer.buildCapabilitiesFromTools(this.agentModelExecutor.getRegisteredTools());
    this.registry.registerService("a2aServer", a2aServer);
    if (a2aServer.isEnabled()) {
      this.logger.info("server", "A2A protocol server enabled");
    }

    this.protocolHandler = new ProtocolHandler({
      serverVersion: SERVER_VERSION,
      autoApproveLoopback: true,
    });
    this.protocolHandler.setEventBus(this.eventBus);
    this.registry.registerService("protocolHandler", this.protocolHandler);
    // 后台超长任务完成/失败/取消时，通过 WebSocket 广播通知前端
    this.durableRunner.setDeliver((sessionId: string, event: string, payload: Record<string, unknown>) => {
      try {
        this.protocolHandler.broadcast(event, payload);
      } catch (err) {
        process.stderr.write(`[Server] durable deliver broadcast failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
      // R42：Weixin 会话此前只拿到「后台继续，完成后自动通知你」的占位回复，完成结果只走 WS 广播（微信端收不到）。
      // 按 sessionId（weixin-<userId>）回投到微信：完成发 finalReply，失败/取消如实告知原因。
      if (sessionId.startsWith("weixin-")) {
        const toUserId = sessionId.slice("weixin-".length);
        const text = event === "durable_task_completed"
          ? `✅ 后台任务已完成：\n\n${String(payload.reply ?? "")}`
          : event === "durable_task_failed"
            ? `⚠️ 后台任务未能完成：${String(payload.error ?? "未知错误")}`
            : event === "durable_task_cancelled" ? "⏹️ 后台任务已取消。" : "";
        if (text && toUserId) {
          this.weixinPluginAdapter.sendProactiveToUser(toUserId, text).then((ok) => {
            if (!ok) process.stderr.write(`[Server] durable weixin delivery failed for ${toUserId}\n`);
          }).catch((err: unknown) => {
            process.stderr.write(`[Server] durable weixin delivery error: ${err instanceof Error ? err.message : String(err)}\n`);
          });
        }
      }
    });
    this.securityGovernor = new SecurityGovernor(this.registry, this.eventBus);
    this.auditCenter = new AuditCenter(this.registry, this.eventBus);
    this.tenantManager = new TenantManager(this.registry, this.eventBus);
    this.selfHealing = new SelfHealingManager(this.registry, this.eventBus);
    this.messageQueue = new MessageQueue(this.registry, this.eventBus);
    this.processManager = new ProcessManager(this.registry, this.eventBus);
    this.fileSystemManager = new FileSystemManager(this.registry, this.eventBus);
    this.autoSkillManager = new AutoSkillManager(this.registry, this.eventBus, path.resolve(__dirname, "..", "..", "..", "data", "skills"));
    this.skillDispatcher = new SkillDispatcher(this.registry, this.eventBus);
    this.skillDispatcher.initialize();
    this.taskPlanner = new TaskPlanner(this.registry, this.eventBus);
    this.permissionManager = new PermissionManager(this.registry, this.eventBus);
    this.registry.registerService("permissionManager", this.permissionManager);
    this.errorRecoveryManager = new ErrorRecoveryManager(this.registry, this.eventBus);

    // Security services: TranscriptRedactor, MCPToolPoisoningScanner, ApprovalTimeoutManager
    const transcriptRedactor = new TranscriptRedactor();
    this.registry.registerService("transcriptRedactor", transcriptRedactor);
    const mcpPoisoningScanner = new MCPToolPoisoningScanner();
    this.registry.registerService("mcpPoisoningScanner", mcpPoisoningScanner);
    const approvalTimeoutManager = new ApprovalTimeoutManager({ askFallback: "fail-closed" });
    this.registry.registerService("approvalTimeoutManager", approvalTimeoutManager);

    this.browserController = new BrowserController(this.registry, this.eventBus);
    this.playwrightBrowser = new PlaywrightBrowser(this.registry, this.eventBus, {
      headless: true,
      cookieStorageDir: path.resolve(__dirname, "..", "..", ".."),
    });
    this.registry.registerService("playwrightBrowser", this.playwrightBrowser);
    this.emailClient = new EmailClient(this.registry, this.eventBus);
    this.registry.registerService("emailClient", this.emailClient);
    // 投递闭环：ScheduleManager 生产主力接 SQLite 执行台账（对标 hermes executions）。
    // better-sqlite3 不可用时跳过注入——ScheduleManager 无 store 即回退内存历史，不影响调度。
    let schedulerExecutionStore: SchedulerExecutionStore | undefined;
    try {
      if (probeSqlitePersistence().available) {
        const Database = require("better-sqlite3") as new (file: string, opts?: Record<string, unknown>) => SqliteDatabaseLike;
        const dataDirSchedExec = path.resolve(__dirname, "..", "..", "..", "data");
        fs.mkdirSync(dataDirSchedExec, { recursive: true });
        const db = new Database(path.join(dataDirSchedExec, "scheduler-executions.db"), { fileMustExist: false });
        schedulerExecutionStore = new SchedulerExecutionStore(db as unknown as SqliteDatabaseLike);
      } else {
        this.logger.warn("scheduler", "SchedulerExecutionStore 跳过：better-sqlite3 不可用，执行历史仅走内存");
      }
    } catch (err) {
      this.logger.warn("scheduler", `SchedulerExecutionStore 初始化失败，执行历史仅走内存: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.scheduleManager = new ScheduleManager(this.registry, this.eventBus, {
      dataDir: path.resolve(__dirname, "..", "..", "..", "data", "scheduler"),
      executionStore: schedulerExecutionStore,
    });
    this.registry.registerService("scheduleManager", this.scheduleManager);
    // 2026-10-25 P2：建议式定时任务系统（对标 hermes cron/suggestions.py）
    this.cronSuggestionManager = new CronSuggestionManager({
      dataDir: path.resolve(__dirname, "..", "..", "..", "data", "scheduler"),
    });
    this.cronSuggestionManager.bindScheduleManager(this.scheduleManager, this.eventBus);
    this.registry.registerService("cronSuggestionManager", this.cronSuggestionManager);
    // 2026-10-25 P2：参数化自动化蓝图（对标 hermes cron/blueprint_catalog.py）
    const blueprintCatalog = {
      listBlueprints: () => listBlueprints().map((b) => ({
        key: b.key, title: b.title, description: b.description, category: b.category, slotCount: b.slots.length,
      })),
      getBlueprint: (key: string) => {
        const b = getBlueprint(key);
        if (!b) return null;
        return {
          key: b.key, title: b.title, description: b.description,
          scheduleTemplate: b.scheduleTemplate, promptTemplate: b.promptTemplate,
          slots: b.slots.map((s) => ({
            name: s.name, label: s.label, type: s.type, default: s.default,
            options: s.options, help: s.help,
          })),
        };
      },
      fillBlueprint: (key: string, values: Record<string, string>) => {
        const b = getBlueprint(key);
        if (!b) throw new Error("未找到蓝图: " + key);
        return fillBlueprint(b, values);
      },
      // ★ 审计 Q10：/blueprint 必须真正落一个定时任务（此前只生成配置就回复「已创建」）
      createTask: (filled: { name: string; cronExpression: string; description: string; handlerType: string; handlerConfig: Record<string, unknown> }) => {
        const task = this.scheduleManager.createTask({
          name: filled.name,
          cronExpression: filled.cronExpression,
          description: filled.description,
          handlerType: filled.handlerType as ScheduledTask["handlerType"],
          handlerConfig: filled.handlerConfig,
        });
        return { id: task.id };
      },
    };
    this.registry.registerService("blueprintCatalog", blueprintCatalog);
    this.reportGenerator = new ReportGenerator(this.registry, this.eventBus, {
      templateDir: path.resolve(__dirname, "..", "..", "..", "packages", "reporting", "src", "templates"),
    });
    this.registry.registerService("reportGenerator", this.reportGenerator);
    this.taskClassifier = new TaskClassifier(this.registry, this.eventBus);
    this.registry.registerService("taskClassifier", this.taskClassifier);
    this.skillOrchestrator = new SkillOrchestrator(this.registry, this.eventBus);
    this.registry.registerService("skillOrchestrator", this.skillOrchestrator);

    // ── Eval Runner (Agent behavior evaluation) ──
    this.evalRunner = new EvalRunner();
    this.evalRunner.addCases(BUILTIN_EVAL_CASES);
    this.registry.registerService("evalRunner", this.evalRunner);
    this.agentModelExecutor.setEvalRunner(this.evalRunner);

    // ── v0.77.0: Register previously-orphaned services exposed via WebUI ──
    // These classes existed but were never instantiated, causing their WebUI
    // pages to receive 503 / empty data from the protocol-adapter endpoints.

    // KanbanBoard — persistent SQLite multi-agent work queue.
    // init() is called in start(); here we just register the instance so
    // /api/kanban/* endpoints can resolve the service immediately.
    this.kanbanBoard = new KanbanBoard(
      this.registry,
      this.eventBus,
      path.join(dataDir, "kanban.db"),
    );
    this.registry.registerService("kanbanBoard", this.kanbanBoard);

    // ToolSearchEngine — progressive tool disclosure (BM25 catalog).
    // Registered empty; tools can be added later via registerTools().
    this.toolSearchEngine = new ToolSearchEngine({ mode: "auto" });
    this.registry.registerService("toolSearchEngine", this.toolSearchEngine);

    // MoaEngine — 4-stage Mixture-of-Agents inference pipeline.
    // Only register when at least one LLM provider is configured, so the WebUI
    // truthfully reports "available: true" only when MoA can actually run.
    {
      const enabledProviders = this.agentModelExecutor.getProviders().filter(p => p.enabled);
      if (enabledProviders.length > 0) {
        const primary = enabledProviders[0];
        const modelRef: ModelRef = {
          provider: primary.provider,
          model: primary.model,
        };
        const moaConfig: MoaConfig = {
          proposers: [modelRef],
          synthesizer: modelRef,
          aggregationStrategy: "concat",
          verificationEnabled: false,
        };
        // MoaEngine self-registers as "moaEngine" when registry is provided.
        this.moaEngine = new MoaEngine(moaConfig, { registry: this.registry });
        this.logger.info("server", `MoA engine initialized with provider: ${primary.provider}/${primary.model}`);
      } else {
        this.logger.info("server", "MoA engine not registered (no LLM providers configured)");
      }
    }

    // Initialize Weixin plugin adapter
    this.weixinPluginAdapter = new WeixinPluginAdapter(this.eventBus, this.agentModelExecutor, (sessionId, message) => drainChatInput(this.registry, sessionId, message));
    this.registry.registerService("weixinPluginAdapter", this.weixinPluginAdapter);
  }

  /**
   * ComputerBackend — 桌面自动化后端初始化。
   *
   * 按 robotjs > nut-js > native 优先级探测，命中第一个可用者后注册
   * "computerBackend" 服务。isAvailable() 只能同步探测模块是否存在；
   * 对 ESM 原生模块（nut.js）还需 await warmup() 完成真实加载，
   * 否则探测通过但首次调用才失败。
   */
  private async initComputerBackend(): Promise<void> {
    const backends: ComputerBackend[] = [
      new RobotJsComputerBackend(),
      new NutJsComputerBackend(),
      new NativeComputerBackend(),
    ];
    for (const backend of backends) {
      try {
        if (!backend.isAvailable()) continue;
        if (backend.warmup) {
          const warmed = await backend.warmup();
          if (!warmed) continue;
        }
        this.computerBackend = backend;
        this.registry.registerService("computerBackend", backend);
        this.logger.info("server", `ComputerBackend initialized: ${backend.name}`);
        this.computerUseDoctorReport = computerUseDoctor(backend.name);
        if (!this.computerUseDoctorReport.ready) {
          this.logger.warn("server", `ComputerBackend 能力不完整: ${this.computerUseDoctorReport.hints.join("；") || "见诊断报告"}`);
        }
        return;
      } catch { /* try next backend */ }
    }
    this.logger.info("server", "ComputerBackend: no available backend (robotjs/nut-js/native all unavailable)");
    this.computerUseDoctorReport = computerUseDoctor("");
  }

  /** R30：桌面控制 readiness 报告（含能力矩阵与可操作提示） */
  getComputerUseDoctorReport(): ComputerUseDoctorReport {
    return this.computerUseDoctorReport ?? computerUseDoctor(this.computerBackend?.name ?? "");
  }

  /**
   * 注册 computer_use 复合工具（截图/鼠标/键盘/窗口管理）。
   * 后端不可用时 checkFn 门控 —— 工具不暴露给模型。
   */
  private async registerComputerUseTools(): Promise<void> {
    this.computerUseToolsCleanup = await registerComputerUseTools({
      executor: this.agentModelExecutor,
      registry: this.registry,
    });
  }

  async start(): Promise<void> {
    this.startupPhaseReporter?.("tracing");
    // Initialize OpenTelemetry tracing before any other initialization
    initTracing("evoclaw", SERVER_VERSION, process.env.EVOCLAW_OTLP_ENDPOINT);

    this.logger.info("server", "============================================");
    this.logger.info("server", `  EvoClaw v${SERVER_VERSION} - Self-Evolving Agent OS`);
    this.logger.info("server", "============================================");

    await this.eventBus.publish(SystemEvents.SYSTEM_STARTING, null, "server");

    // ── Compat layer: check for legacy env vars ──
    printMigrationHints();

    const jwtSecret = process.env.JWT_SECRET || "";
    const jwtValidation = this.securityMiddleware.validateJWTSecret(jwtSecret);
    if (!jwtValidation.valid) {
      this.logger.warn("security", `JWT secret validation failed: ${jwtValidation.reason}. Please set a strong JWT_SECRET environment variable.`);
      if (process.env.NODE_ENV === "production") {
        this.logger.fatal("security", "Refusing to start in production with weak JWT secret");
        process.exit(1);
      }
    }

    this.logger.info("server", "Starting all services...");

    // ── 桌面控制后端（须在工具注册前完成，否则 computer_use 永远门控关闭）──
    await this.initComputerBackend();
    await this.registerComputerUseTools();

    // ── 后台进程 checkpoint 恢复（崩溃恢复接线，对标 Hermes recover_from_checkpoint）──
    // 前代服务崩溃（OOM/kill -9）时，shell_exec(background=true) 的进程还活在本机。
    // 启动即认领：detached 会话 + PID 存活/host_start_time 双探针，PID 被复用（reused）
    // 或已死（gone）的记录直接记 lost，绝不向陌生 PID 发信号。
    // 同时把该目录挂给 registry：此后 spawn/完成/kill 都会自动原子写 checkpoint。
    try {
      const checkpointDir = path.resolve(__dirname, "..", "..", "..", "data");
      const checkpointStore = new ProcessCheckpointStore(checkpointDir);
      processRegistry.setCheckpointStore(checkpointStore);
      const adopted = await processRegistry.adoptFromCheckpoint();
      if (adopted > 0) {
        this.logger.info("server", `Process checkpoint: adopted ${adopted} session(s) from previous run`);
      }
    } catch (err) {
      // checkpoint 是保险路径，失败绝不阻塞启动（Hermes _write_checkpoint 同语义）
      this.logger.warn("server", `Process checkpoint adopt failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    this.logger.info("server", "Gateway server starting...");
    this.startupPhaseReporter?.("gateway_start");
    await this.gateway.start();

    // ── 跨重启续跑：把上次未完成的超长任务（paused/running）转入后台继续，
    //    不再因超时失败，即使服务重启/跨天也会自动恢复。 ──
    try {
      this.durableRunner.resumeAll();
    } catch (err) {
      this.logger.error("server", `durableRunner.resumeAll failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Initialize KanbanBoard SQLite database (schema + event subscriptions)
    try {
      await this.kanbanBoard.init();
      this.logger.info("server", "KanbanBoard initialized");
    } catch (e) {
      this.logger.error("server", `KanbanBoard init failed: ${e instanceof Error ? e.message : String(e)}`);
    }

    this.logger.info("server", "Starting Weixin plugin adapter...");
    this.weixinPluginAdapter.startAllConfiguredMonitors();

    // Listen for Weixin monitor start events
    this.eventBus.subscribe("weixin:start-monitor", async (_event) => {
      this.logger.info("server", "Received Weixin monitor start request");
      this.weixinPluginAdapter.startAllConfiguredMonitors();
    });

    this.logger.info("server", "Loading persisted configuration...");
    this.gateway.loadPersistedConfig();

    // Initialize migration system (detect version changes, load persisted records)
    // 修复：裸 path.resolve("data") 锚定在**启动 cwd**——从仓库外启动时
    // 会在启动目录旁生出一个游离 ./data。与全服务其余 data 路径一致，
    // 锚定在 __dirname（dist/ 与 src/ 同深，上溯三层 = 仓库根）。
    this.gateway.initMigrations(path.resolve(__dirname, "..", "..", "..", "data"), SERVER_VERSION);

    // Connect channel message handler to agent
    this.channelManager.setMessageHandler(async (msg) => {
      // 5 分钟默认超时，避免消息处理后既不成功也不报失败
      const CHANNEL_TIMEOUT = 5 * 60 * 1000;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        this.logger.info("channel", `Message from ${msg.channel}: ${msg.from} -> ${msg.text?.slice(0, 50)}`);
        const sessionId = `${msg.channel}-${msg.from}`;

        // ── Clarify 响应拦截：如果该 session 有待响应的 clarify 问题，
        // 把用户消息作为答案解析，不启动新 chat ──
        const clarifyGateway = getClarifyGateway();
        if (clarifyGateway.hasPending(sessionId) && msg.text) {
          if (clarifyGateway.resolveTextResponseForSession(sessionId, msg.text)) {
            this.logger.info("channel", `Resolved pending clarify for session ${sessionId}`);
            return;
          }
        }

        // ── P1-1 Bot Mode 群聊房间路由（feature flag botModeGroupRouting 兜底，默认关闭）──
        // 群消息此前被静默丢弃；现改为：命中已注册 Room → resolveSpeaker（@mention 优先）
        // → 用该 agent 的 AgentConfig 调 chat() 回复回群；未命中房间则维持现有 default agent 行为。
        if (msg.isGroup && this.featureFlagStore.isEnabled("botModeGroupRouting")) {
          await this.handleGroupMessageViaRoom(msg);
          return;
        }

        // ── 后台 delegate_task / 后台 shell 进程结果回投（Hermes between-turns 语义）：
        //    结果暂存；此处在下一个消息边界取走并 prepend 为新消息，
        //    让父代理在回复用户前先看到完成结果。──
        const drain = this.prependPendingResults(sessionId, msg.text ?? "");

        const result = await Promise.race([
          this.delegateEngine.withSession(sessionId, () =>
            this.agentModelExecutor.chat(drain.input, {
              sessionId,
              channel: msg.channel,
              peerId: msg.from,
            }),
          ),
          new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(() => {
              // 超时后取消后台 chat，避免 agentModelExecutor.chat 继续消耗资源
              this.agentModelExecutor.abortSession(sessionId);
              reject(new Error("CHANNEL_CHAT_TIMEOUT"));
            }, CHANNEL_TIMEOUT);
            timeoutHandle?.unref?.();
          }),
        ]);
        if (timeoutHandle) clearTimeout(timeoutHandle);
        drain.ackPendingResults(); // ★ R42：chat 成功才出队回投结果

        if (result?.reply && msg.isDirect) {
          let replyText = result.reply;
          // For IM channels, append file info if files were created
          if (result.files && result.files.length > 0 && msg.channel !== "webchat" && msg.channel !== "cli") {
            const fileInfo = result.files
              .filter(f => f.path)
              .map(f => `📄 文件已保存至本地: ${f.path}`)
              .join("\n");
            if (fileInfo) {
              replyText += "\n\n" + fileInfo;
            }
          }
          // ★ Hermes 对齐：截断在代码块中间的回复必须补闭合围栏，
          //   否则 IM 客户端会把后续内容全渲染成代码（finish_reason=length 实证）。
          await this.channelManager.sendMessage(msg.channel, msg.from, ensureClosedCodeFences(replyText));
        } else if (msg.isDirect && !result?.reply) {
          // 空回复时通知用户，避免用户等待无响应
          await this.channelManager.sendMessage(
            msg.channel,
            msg.from,
            "🤔 AI 未生成有效回复，请尝试重新表述您的问题。",
          );
        }

        // ── Background Review: turn 后自我反思 fork（fire-and-forget）──
        // 对标 Hermes background_review.py：后台子 Agent 重放对话快照并问自己
        // "是否应保存/更新 skill 或 memory"。默认 enabled=false（显式 feature flag）。
        // R38 对齐：使用 shouldRunBackgroundReview 的 intervalTurns 节流，避免每轮
        // 都 fork 产生无界成本；只统计有有效回复的直接会话轮。
        if (result?.reply && this.featureFlagStore.isEnabled("backgroundReview") && msg.isDirect) {
          const turnIndex = (this.reviewTurnCounters.get(sessionId) ?? 0) + 1;
          this.reviewTurnCounters.set(sessionId, turnIndex);
          const reviewConfig: BackgroundReviewConfig = {
            ...DEFAULT_REVIEW_CONFIG,
            enabled: true,
          };
          const shouldReview = shouldRunBackgroundReview(turnIndex, reviewConfig);
          if (shouldReview) {
            try {
              const historyMap = (this.agentModelExecutor as unknown as {
                conversationHistory: Map<string, Array<{ role: string; content: string | null }>>;
              }).conversationHistory;
              const conversationMessages = historyMap.get(sessionId) || [];

              if (conversationMessages.length > 0) {
                const providers = (this.agentModelExecutor as unknown as {
                  providers: Array<{ provider?: string; model: string }>;
                }).providers;
                const parentProvider = providers[0]?.provider ?? null;
                const parentModel = providers[0]?.model ?? null;

                void runBackgroundReview({
                  parentProvider,
                  parentModel,
                  messagesSnapshot: conversationMessages as unknown as ReviewMessage[],
                  chatFn: this.createReviewChatFn(),
                  config: reviewConfig,
                  onComplete: (actions) => {
                    if (actions.length > 0) {
                      this.logger.info("channel", `Background review completed: ${actions.length} actions taken for session ${sessionId}`);
                    }
                  },
                  onError: (err) => {
                    this.logger.warn("channel", `Background review failed for session ${sessionId}: ${err}`);
                  },
                }).catch(() => { /* fire-and-forget — never block the main conversation */ });
              }
            } catch {
              // best-effort — background review must never break the main flow
            }
          }
        }
      } catch (err) {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        const errMsg = err instanceof Error ? err.message : String(err);
        this.logger.error("channel", `Failed to handle channel message: ${err}`);
        if (msg.isDirect) {
          let userMsg: string;
          if (errMsg === "CHANNEL_CHAT_TIMEOUT") {
            userMsg = "⏰ 处理超时，任务可能过于复杂。\n\n建议：\n1. 尝试将任务拆分为更小的步骤\n2. 简化问题描述\n3. 稍后重试";
          } else {
            userMsg = `⚠️ 处理您的消息时出现错误：${errMsg}\n\n请稍后重试，或联系管理员。`;
          }
          try {
            await this.channelManager.sendMessage(msg.channel, msg.from, userMsg);
          } catch (sendErr) {
            this.logger.error("channel", `Failed to send error notification: ${sendErr}`);
          }
        }
      }
    });

    this.logger.info("server", "Agent pool starting...");
    this.logger.info("server", "Agent pool initialized");

    this.logger.info("server", "Skill manager starting...");
    this.logger.info("server", "Skill manager ready");

    const workspaceDir = path.resolve(__dirname, "..", "..", "..", "data", "workspace");
    if (!fs.existsSync(workspaceDir)) {
      fs.mkdirSync(workspaceDir, { recursive: true });
    }
    const skillsDir = path.resolve(__dirname, "..", "..", "..", "data", "skills");
    if (!fs.existsSync(skillsDir)) {
      fs.mkdirSync(skillsDir, { recursive: true });
    }
    // 加载持久化的技能索引（如存在），加速冷启动期间的技能搜索
    const skillIndexPath = path.resolve(__dirname, "..", "..", "..", "data", "skill-index.json");
    try {
      await this.skillIndex.loadFrom(skillIndexPath);
    } catch (e) {
      this.logger.error("server", `SkillIndex load failed: ${e}`);
    }
    // ── 技能自动扫描已取消 ──
    // 历史上每 5 分钟自动扫描 data/skills 与 packages/skills/bundled，
    // 会在后台反复安装并触发 tryGenerateCuratedSkill 自动生成低质量技能
    // （evoclaw-curator 作者标记）。现在改为：
    // 1. 服务器启动时仅进行一次性扫描，加载已有技能到内存
    // 先订阅 SKILL_INSTALLED/SKILL_UNINSTALLED 事件，再扫描安装
    // （否则启动时扫描安装发出的 SKILL_INSTALLED 事件无人监听，SkillIndex 为空）
    this.eventBus.subscribe(SystemEvents.SKILL_INSTALLED, async (event: any) => {
      try {
        const skill = event?.data;
        if (skill) this.skillIndex.indexSkill(skill);
      } catch { /* non-critical */ }
    });

    // R39：原地更新（SkillEvolver FIX / EvolutionApplier 补丁）也必须刷新索引；
    // 此前只有 INSTALLED/UNINSTALLED 有订阅，SKILL_UPDATED 全仓无人消费，
    // 演化的 SKILL.md 对 skill_view / skill_list retrieve 要等重启才可见。
    this.eventBus.subscribe(SystemEvents.SKILL_UPDATED, async (event: any) => {
      try {
        const skill = event?.data;
        if (skill?.id) this.skillIndex.indexSkill(skill);
      } catch { /* non-critical */ }
    });

    this.eventBus.subscribe(SystemEvents.SKILL_UNINSTALLED, async (event: any) => {
      try {
        const skill = event?.data;
        if (skill?.id) this.skillIndex.removeSkill(skill.id);
      } catch { /* non-critical */ }
    });

    // ── P2-2 签名出站 Webhook：桥接 EventBus → WebhookManager.dispatch() ──
    // 订阅任务完成/失败/取消、Cron 运行结束、系统告警/错误、安全事件，
    // 转发到已注册的出站 webhook（HMAC-SHA256 签名，SSRF 校验在注册时执行）。
    // 持久化配置到 data/webhooks.json（原子写，重启后自动恢复注册）。
    this.webhookManager = new WebhookManager();
    const webhookPersistencePath = path.resolve(__dirname, "..", "..", "..", "data", "webhooks.json");
    this.webhookPersistencePath = webhookPersistencePath;
    const loadedWebhooks = this.webhookManager.loadConfig(webhookPersistencePath);
    if (loadedWebhooks > 0) {
      this.logger.info("server", `WebhookManager loaded ${loadedWebhooks} persisted webhook(s)`);
    }
    this.webhookDispose = this.webhookManager.subscribeToEventBus(this.eventBus);
    this.registry.registerService("webhookManager", this.webhookManager);
    // 持久化路径注册到 registry，供 gateway 的 /api/webhooks 端点在增删后回写 data/webhooks.json
    this.registry.registerService("webhookPersistencePath", { path: this.webhookPersistencePath });
    // 注册成功后回写磁盘（新增/删除经 API 端点调用 saveConfig）

    // 2. 之后只有在 WebUI 技能页面手动点击「刷新」按钮时才会再次扫描安装
    //    （对应 /api/skills/refresh 端点 → SkillManager.scanAndInstall）
    try {
      await this.skillManager.scanAndInstall(skillsDir);
    } catch (err) {
      this.logger.error("server", `Startup skill scan failed for "${skillsDir}": ${err}`);
    }
    // /learn 命令（Hermes R38 对齐）：SkillLearner 此前从未实例化 → 命令恒报"未注册"。
    // 用户主动触发的目录/URL/对话学习，走正式技能目录 + 已有质量门控，不碰被否决的自动提取路径。
    this.agentModelExecutor.setSkillLearner(new SkillLearner(skillsDir));
    const bundledSkillsDir = path.resolve(__dirname, "..", "..", "..", "packages", "skills", "bundled");
    if (fs.existsSync(bundledSkillsDir)) {
      try {
        await this.skillManager.scanAndInstall(bundledSkillsDir);
      } catch (err) {
        this.logger.error("server", `Startup bundled skill scan failed: ${err}`);
      }
    }

    // 3. ★ 市场安装的技能目录也必须在启动时扫描（已连续两次发生「装完在、
    //    重建启动后就消失」）。
    //    根因：SkillMarketplace 把技能解压到 data/marketplace/installed/<name>/，
    //    但上述两个扫描根是 data/skills（空）与 packages/skills/bundled，
    //    **都不覆盖该目录**；市场安装只通过 installSkill() 写进内存 Map，
    //    进程一重启就没人回收它 → 技能凭空消失。
    //    磁盘文件其实一直都在（installed/<name>/SKILL.md），只是没人去读。
    const marketplaceInstalledDir = path.resolve(__dirname, "..", "..", "..", "data", "marketplace", "installed");
    if (fs.existsSync(marketplaceInstalledDir)) {
      try {
        const r = await this.skillManager.scanAndInstall(marketplaceInstalledDir);
        if (r.installed.length > 0) {
          this.logger.info("server", `Restored ${r.installed.length} marketplace skill(s) on startup: ${r.installed.map(s => s.name).join(", ")}`);
        }
      } catch (err) {
        this.logger.error("server", `Startup marketplace skill scan failed: ${err}`);
      }
    }

    // 启动监测：在所有技能扫描完成后，输出结构化启动报告（含可操作解决方案）
    const startupWarnings = this.skillManager.getStartupWarnings();
    if (startupWarnings.length > 0) {
      const summary = this.skillManager.formatStartupSummary();
      process.stdout.write(summary);
      this.logger.info("server", `SkillManager startup scan complete with ${startupWarnings.length} warning(s) — see report above for solutions`);
    }

    this.eventBus.subscribe(SystemEvents.SKILL_EXECUTED, async (event: any) => {
      try {
        const data = event?.data;
        if (data?.skillId) this.skillIndex.updateStats(data.skillId, true);
      } catch { /* non-critical */ }
    });

    this.eventBus.subscribe(SystemEvents.SKILL_FAILED, async (event: any) => {
      try {
        const data = event?.data;
        if (data?.skillId) this.skillIndex.updateStats(data.skillId, false);
      } catch { /* non-critical */ }
    });

    this.skillTranslateTimer = setTimeout(async () => {
      try {
        await this.skillManager.checkAndTranslateInstalledSkills();
      } catch { /* non-critical */ }
    }, 10000);
    this.skillTranslateTimer.unref();

    const bootstrapFiles = ["AGENTS.md", "SOUL.md", "TOOLS.md", "IDENTITY.md"];
    for (const fileName of bootstrapFiles) {
      const fpath = path.join(workspaceDir, fileName);
      if (!fs.existsSync(fpath)) {
        const content = `# ${fileName.replace(".md", "")}\n\nSee ${workspaceDir}/${fileName} for documentation.\n`;
        // Atomic write: temp file + fsync + rename to avoid partial/corrupt files on crash
        const tmpPath = `${fpath}.tmp.${process.pid}`;
        const fd = fs.openSync(tmpPath, "w");
        try {
          fs.writeSync(fd, content);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(tmpPath, fpath);
      }
    }
    this.agentModelExecutor.setWorkspacePath(workspaceDir);
    this.logger.info("server", `Workspace initialized at ${workspaceDir}`);

    // 仅白名单 workspace 和 skills 目录 — file operations within these paths
    // are auto-approved without user confirmation.
    // 安全注意：不白名单整个 project root，否则 agent 可修改源码、.env 等任意项目文件。
    this.permissionManager.addDirectoryWhitelist(workspaceDir, ["file_create", "file_modify", "file_delete"]);
    this.permissionManager.addDirectoryWhitelist(skillsDir, ["file_create", "file_modify", "file_delete"]);
    this.logger.info("server", `File operations whitelisted for workspace & skills directories`);

    // ── 注入「总体安全等级」──
    // 文件工具 / shell 工具 / human-approval 三处都读同一个运行时策略。

    // ★ 必须先把 config.json 读进来。此前构造函数只调了 loadFromEnv()，
    //   loadFromFile() 从未被调用 → get("security") 永远只有默认值，
    //   于是这里无论用户在设置页选了什么，重启后一律回落 normal，
    //   表现为「设置根本没生效」。
    if (fs.existsSync(this.configFilePath)) {
      try {
        await this.configManager.loadFromFile(this.configFilePath);
        this.logger.info("config", `Loaded config file: ${this.configFilePath}`);
      } catch (err) {
        // 配置损坏不应阻止服务启动：退回默认安全等级，并明确告警
        this.logger.error(
          "config",
          `Failed to load ${this.configFilePath}: ${err instanceof Error ? err.message : String(err)} — ` +
          `falling back to default security level`,
        );
      }
    }

    const applySecurityLevel = () => {
      // 优先级：.env（核心配置）> config.json > 默认值
      const fromEnv = process.env.EVOCLAW_SECURITY_LEVEL;
      const secCfg = this.configManager.get("security") as { securityLevel?: string } | undefined;
      const raw = fromEnv && fromEnv.trim() ? fromEnv : secCfg?.securityLevel;
      const policy = setActiveSecurityLevel(raw);
      this.logger.info(
        "server",
        `Overall security level: ${policy.level} (${policy.label}) — ${policy.summary}` +
        `${fromEnv ? " [source: .env]" : secCfg?.securityLevel ? " [source: config.json]" : " [source: default]"}`,
      );
    };
    applySecurityLevel();

    // 配置文件被外部修改时热更新等级（configManager 的 file watcher 会触发）
    this.configManager.onChange((change) => {
      if (change.path === "security.securityLevel") {
        this.logger.info("server", `security.securityLevel changed via "${change.source}" — re-applying`);
        applySecurityLevel();
      }
    });

    const fsBase = path.resolve(__dirname, "..", "..", "..");
    this.fileSystemManager.setBasePath(fsBase);
    this.registerFileTools(fsBase);
    this.registerDocumentTools(fsBase);
    this.registerAutoSkillTool();
    this.registerSkillIndexTools();
    this.registerTaskPlannerTool();
    this.registerBootstrapTool();
    this.registerPermissionTools();
    this.registerBrowserTools();
    // v0.70: 注册代码智能 + VLM + 批量执行 + 工作流 + 检查点 + DLQ 工具
    this.registerCodeIntelToolsV70();
    this.registerVisionBatchToolsV70();

    await this.emailClient.initialize();
    await this.scheduleManager.initialize();
    this.cronSuggestionManager.load();
    this.cronSuggestionManager.seedCatalogSuggestions();
    await this.reportGenerator.initialize();
    this.registerSchedulerTools();
    this.registerReportingTools();
    this.registerKanbanTools();
    this.registerTodoTools();
    this.registerDelegateTools();
    this.registerIntelligenceTools();
    this.registerMarkItDownTools();

    // P2 插件准入护栏：内置工具全部注册完成后封存核心工具名快照。
    // 之后加载的插件/扩展/MCP 撞名核心工具默认被 AgentModelExecutor 拒绝。
    const sealedToolCount = this.agentModelExecutor.sealCoreToolSet();
    this.logger.info("server", `[plugins] core tool set sealed (${sealedToolCount} tools)`);

    this.scheduleManager.start();

    // Register all built-in plugins
    try {
      const { BUILTIN_PLUGIN_FACTORIES } = await import("@evoclaw/agent/plugins");
      for (const factory of BUILTIN_PLUGIN_FACTORIES) {
        try {
          const plugin = factory();
          await this.pluginManager.registerPlugin(plugin);
        } catch (err) {
          this.logger.error("server", `Failed to register built-in plugin: ${err}`);
        }
      }
    } catch (err) {
      this.logger.error("server", `Failed to load built-in plugins: ${err}`);
    }

    // ── Round 5: 发现并注册工具扩展（对标 OpenClaw extensions 机制） ──
    await this.registerDiscoveredToolExtensions();

    this.securityMiddleware.registerHooks(this.pluginManager);

    // copilot-router：路由决策的唯一实现是执行器内联调用（agent-model-executor
    // 每轮 `copilotRouter.route(...)`）。此插件只做「可见性 + 可审计」：把同一
    // 实例的最近决策暴露到 /api/plugins，不再重复挂 before_model_resolve
    // （该钩子自 2026-11-23 起才真正派发；双份路由会互相覆盖）。
    await this.pluginManager.registerPlugin({
      manifest: { name: "copilot-router", version: "1.1.0", description: "Routes low-value tasks to cheaper models" },
      hooks: [
        {
          hookType: "before_model_resolve",
          priority: "normal" as const,
          handler: async (hook) => {
            // 兜底路径：执行器内联路由之外的调用方（如直接走 llm-caller 的
            // 请求）也能拿到降级决策。与内联路径共享同一实例，结果幂等。
            const h = hook as BeforeModelResolveHook;
            const taskDesc = h.text || "";
            if (!taskDesc || !this.copilotRouter) return undefined;
            const decision = this.copilotRouter.route(taskDesc, h.model, h.provider);
            if (!decision.shouldDowngrade) return undefined;
            this.logger.info(
              "copilot",
              `Routed to ${decision.routedModel} (${decision.routedProvider}): ${decision.reason}`,
            );
            return { model: decision.routedModel, provider: decision.routedProvider };
          },
        },
      ],
    });

    this.eventBus.subscribe("agent_end", async (event: any) => {
      try {
        const data = event?.data;
        if (!data?.userMessage || !data?.agentResponse) {
          return;
        }
        // sessionId 传入 context：dialectic 用户建模按会话累计 claim 需要它
        await this.memoryHub.curateFromTurn(
          data.userMessage,
          data.agentResponse,
          { ...(data.context || {}), sessionId: data.sessionId },
        );
        // ── 自动 commit（默认关闭，EVOCLAW_AUTO_COMMIT=1 才启用）──
        await this.autoCommitAfterTask(data.userMessage, data.agentResponse);
      } catch (err) {
        process.stderr.write(`[agent_end] handler failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    });

    this.eventBus.subscribe(SystemEvents.MEMORY_STORED, async () => {
      try {
        // R39：新记忆（含后台 review 沉淀）立即进入下一轮检索，
        // 不再等默认的 4 轮 tail 粘性窗口；无写入时缓存仍逐轮稳定。
        this.agentModelExecutor.invalidateTailMemoryCache();
        this.memoryHub.freezeMemorySnapshot();
        if (this.contextEngine) {
          this.contextEngine.invalidateFrozen();
        }
      } catch { /* non-critical */ }
    });

    this.logger.info("server", "Evolution engine starting...");
    this.logger.info("server", "Evolution engine online");

    this.logger.info("server", "Memory hub starting...");
    this.logger.info("server", "Memory hub active");

    this.logger.info("server", "Security governor engaged");
    this.logger.info("server", "Audit center online");

    this.logger.info("server", "Tenant manager starting...");
    this.logger.info("server", "Tenant manager ready");

    this.logger.info("server", "Self-healing monitor starting...");
    this.selfHealing.start();

    this.tenantManager.createTenant("default", {
      defaultLanguage: "zh-CN",
      timezone: "Asia/Shanghai",
    });

    this.startupPhaseReporter?.("system_ready");
    await this.eventBus.publish(SystemEvents.SYSTEM_READY, {
      version: SERVER_VERSION,
      serviceCount: this.registry.getRegisteredServices().length,
    }, "server");

    this.logger.info("server", "All systems ready!");
    this.logger.info("server", `Registered services: ${this.registry.getRegisteredServices().join(", ")}`);

    this.eventBus.subscribe("system.shutdown", async () => {
      try {
        await this.shutdown();
      } catch (err) {
        this.logger.error("server", "Shutdown via eventBus failed", err instanceof Error ? err : new Error(String(err)));
      }
    });

    let sigintCount = 0;
    process.on("SIGINT", async () => {
      sigintCount++;
      this.logger.info("server", `Received SIGINT (count: ${sigintCount})`);
      // 关闭取证：同步快照上下文
      try { this.shutdownForensics.snapshotShutdownContext("SIGINT"); } catch { /* best-effort */ }
      // Second SIGINT force-exits immediately — useful when shutdown is hung
      if (sigintCount >= 2) {
        this.logger.warn("server", "Force-exiting immediately on second SIGINT");
        process.exit(1);
      }
      // Hard timeout: force-exit after 45s if shutdown hangs.
      // gateway.stop() 最坏 20s（channel 10s + HTTP 10s）+ killAll() 并行后 5s + registry.stopAll() 10s
      const force = setTimeout(() => {
        this.logger.error("server", "Shutdown timed out after 45s, force-exiting");
        process.exit(1);
      }, 45000);
      force.unref();
      try { await this.shutdown(); } catch (err) { this.logger.error("server", "Shutdown error", err instanceof Error ? err : new Error(String(err))); }
      clearTimeout(force);
      process.exit(0);
    });

    let sigtermCount = 0;
    process.on("SIGTERM", async () => {
      sigtermCount++;
      this.logger.info("server", `Received SIGTERM (count: ${sigtermCount})`);
      // 关闭取证：同步快照上下文
      try { this.shutdownForensics.snapshotShutdownContext("SIGTERM"); } catch { /* best-effort */ }
      // Second SIGTERM force-exits immediately
      if (sigtermCount >= 2) {
        this.logger.warn("server", "Force-exiting immediately on second SIGTERM");
        process.exit(1);
      }
      // Hard timeout: force-exit after 45s if shutdown hangs
      const force = setTimeout(() => {
        this.logger.error("server", "Shutdown timed out after 45s, force-exiting");
        process.exit(1);
      }, 45000);
      force.unref();
      try { await this.shutdown(); } catch (err) { this.logger.error("server", "Shutdown error", err instanceof Error ? err : new Error(String(err))); }
      clearTimeout(force);
      process.exit(0);
    });

    process.on("uncaughtException", async (err) => {
      this.logger.fatal("server", "Uncaught exception", err);
      try {
        // 30s 超时：之前 5s 永远先于 shutdown() 完成，导致资源未清理就退出
        let shutdownTimeout: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<void>((resolve) => {
          shutdownTimeout = setTimeout(resolve, 30000);
          shutdownTimeout.unref();
        });
        await Promise.race([this.shutdown(), timeoutPromise]);
      } catch { /* best-effort */ }
      process.exit(1);
    });

    process.on("unhandledRejection", (reason) => {
      this.logger.error("server", "Unhandled rejection", reason instanceof Error ? reason : new Error(String(reason)));
    });
  }

  private shuttingDown = false;

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.logger.info("server", "Shutting down...");
    if (this.skillTranslateTimer) {
      clearTimeout(this.skillTranslateTimer);
      this.skillTranslateTimer = null;
    }
    // 自进化子系统关停（Hermes R38 对齐）：清理 10min 触发器定时器，
    // 显式停引擎（取消 EventBus 订阅 + 落盘）与技能 curator（清归档定时器）。
    // 之前两者都只在进程退出时靠 unref 兜底，重启会丢在飞 A/B 判定。
    if (this.evolutionMonitorTimer) {
      clearInterval(this.evolutionMonitorTimer);
      this.evolutionMonitorTimer = null;
    }
    try { this.evolutionEngine.stop(); } catch { /* ignore */ }
    try { this.registry.resolveService<{ stop(): void }>("skillCurator")?.stop(); } catch { /* ignore */ }
    this.selfHealing.stop();
    this.scheduleManager.stop();
    // P2-2 WebhookManager：取消 EventBus 桥接订阅 + 清理重试定时器
    if (this.webhookDispose) {
      this.webhookDispose();
      this.webhookDispose = null;
    }
    this.webhookManager?.dispose();
    // 清理浏览器健康检查 interval，避免定时器泄漏
    try { this.browserToolsCleanup?.(); this.browserToolsCleanup = null; } catch { /* ignore */ }
    try { this.computerUseToolsCleanup?.(); this.computerUseToolsCleanup = null; } catch { /* ignore */ }
    this.configWatcher.stopAll();
    // Stop Weixin plugin adapter
    this.weixinPluginAdapter.stopAllMonitors();
    // 停止技能自动扫描，避免与持久化产生竞态
    try { this.skillManager.stopAutoScan(); } catch { /* ignore */ }
    // 持久化技能索引到磁盘，加速下次冷启动
    try {
      const skillIndexPath = path.resolve(__dirname, "..", "..", "..", "data", "skill-index.json");
      await this.skillIndex.persistTo(skillIndexPath);
    } catch (e) { this.logger.error("server", `SkillIndex persist failed: ${e}`); }
    // 演化协调器：等待质量库/在飞分析落盘（最多 3s，避免关闭被 LLM 超时拖住）
    if (this.evolutionCoordinator) {
      try {
        await Promise.race([
          this.evolutionCoordinator.flush(),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 3_000);
            timer.unref?.();
          }),
        ]);
      } catch { /* ignore */ }
    }
    this.logger.info("server", "Stopping subsystems...");
    try { await this.eventBus.publish(SystemEvents.SYSTEM_SHUTTING_DOWN, null, "server"); } catch (e) { this.logger.error("server", `Shutdown publish failed: ${e}`); }
    // 先停止 gateway（HTTP 监听 + 通道清理），再 kill 子进程，最后停止注册服务。
    // 若先 killAll 会关闭子进程依赖的句柄，导致 gateway.stop() 清理失败。
    try { await this.gateway.stop(); } catch (e) { this.logger.error("server", `gateway stop failed: ${e}`); }
    // 销毁共享的 keep-alive HTTP/HTTPS agent，防止 socket 文件描述符泄漏
    try { destroyHttpAgents(); } catch { /* ignore */ }
    try { await this.processManager.killAll(); } catch (e) { this.logger.error("server", `killAll failed: ${e}`); }
    // 后台 shell 进程（shell_exec background=true）：整树终止 + 幸存者复查。
    // 上限 5s，避免关闭被进程树 settle 拖住；未杀死的进程由 OS 侧兜底。
    try {
      await Promise.race([
        processRegistry.killAll(),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 5_000);
          timer.unref?.();
        }),
      ]);
    } catch (e) { this.logger.error("server", `background process killAll failed: ${e}`); }
    // 正常关停：后台进程全清 → 删 checkpoint，下次启动不会认领陈旧记录。
    // 若 killAll 超时仍有幸存者（残留 running），补写一次 checkpoint（原子写当前
    // running 状态）——幸存者正是崩溃恢复要追的对象，下次启动 adopt 时双探针判定。
    if (processRegistry.listRunning().length === 0) {
      processRegistry.clearCheckpoint();
    } else {
      void processRegistry.saveCheckpoint().catch(() => {});
    }
    try { processRegistry.dispose(); } catch { /* ignore */ }
    // 会话持久 kernel（execute_code persistent=true）：干净的主动 kill，避免孤儿解释器
    try { this.codeKernelRegistry.shutdownAll(); } catch (e) { this.logger.error("server", `codeKernel shutdown failed: ${e}`); }
    // 清理插件：在 registry.stopAll() 之前调用插件的 unregisterPlugin/shutdown，避免资源泄漏
    try {
      const plugins = this.pluginManager.getPlugins();
      for (const p of plugins) {
        try { await this.pluginManager.unregisterPlugin(p.manifest.name); }
        catch (e) { this.logger.error("server", `Plugin shutdown failed: ${e}`); }
      }
    } catch (e) { /* ignore if pluginManager not initialized */ }
    // Close KanbanBoard SQLite handle before registry.stopAll() tears down services
    try { this.kanbanBoard?.close(); } catch { /* ignore */ }
    try { await this.registry.stopAll(); } catch (e) { this.logger.error("server", `registry stopAll failed: ${e}`); }
    try { await this.memoryHub.close(); } catch { /* ignore */ }
    try { await shutdownTracing(); } catch (e) { this.logger.error("server", `shutdownTracing failed: ${e}`); }
    this.logger.info("server", "Goodbye!");
  }

  /**
   * P1-1 Bot Mode：把群消息经 Room 路由到命名智能体。
   * - 命中已注册 Room（channel + groupId）→ resolveSpeaker（@mention 优先，否则 selectorFn/轮询）
   * - 用目标 agent 的 AgentConfig 调 chat()（agentId 透传，保持该 agent 的模型/工具策略/skills 隔离）
   * - 回复经 channelManager.sendMessage(channel, groupId, text) 回群
   * - 未命中房间 / 房间无可用成员 → 回退 default agent 行为（向后兼容）
   */
  private async handleGroupMessageViaRoom(msg: ChannelMessage): Promise<void> {
    const groupId = msg.groupId ?? msg.to;
    const room = this.roomManager.getRoomByGroup(msg.channel, groupId);

    // 未命中房间 → 维持现有 default agent 行为（静默处理，不回群，避免未注册群刷屏）
    if (!room || room.agentIds.length === 0) {
      this.logger.info("channel", `Group message in ${msg.channel}/${groupId}: no room registered, dropped (Bot Mode fallback)`);
      return;
    }

    const targetAgentId = this.roomManager.resolveSpeaker(room.id, { text: msg.text ?? "", from: msg.from });
    // 房间内无可用成员 → 同样回退丢弃
    if (!targetAgentId) {
      this.logger.info("channel", `Group message in room ${room.id}: no speaker resolved, dropped`);
      return;
    }

    const agent = this.agentRouter.getAgent(targetAgentId);
    if (!agent || !agent.enabled) {
      this.logger.warn("channel", `Group room ${room.id}: agent "${targetAgentId}" not found/disabled, dropped`);
      return;
    }

    // 会话隔离：以 room + agent 维度建 session，同一房间内同 agent 共享上下文（常驻会话语义）
    const sessionId = `room-${room.id}-${agent.id}`;

    // P1-1 Bot Mode：把该 agent 的 skills 白名单注册到 executor，
    // 后续 skills prompt 构建将按此过滤（未配置 allowedSkills 的 agent 不受限）
    if (agent.allowedSkills) {
      this.agentModelExecutor.setAgentSkillFilter(agent.id, agent.allowedSkills);
    }

    const CHANNEL_TIMEOUT = 5 * 60 * 1000;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const drain = this.prependPendingResults(sessionId, msg.text ?? "");
      const result = await Promise.race([
        this.delegateEngine.withSession(sessionId, () =>
          this.agentModelExecutor.chat(drain.input, {
            sessionId,
            channel: msg.channel,
            peerId: msg.from,
            agentId: agent.id,
            groupId,
          }),
        ),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            this.agentModelExecutor.abortSession(sessionId);
            reject(new Error("CHANNEL_CHAT_TIMEOUT"));
          }, CHANNEL_TIMEOUT);
          timeoutHandle?.unref?.();
        }),
      ]);
      if (timeoutHandle) clearTimeout(timeoutHandle);
      drain.ackPendingResults(); // ★ R42：chat 成功才出队回投结果

      const reply = result?.reply;
      if (reply) {
        // 记录本轮发言到房间历史（供后续 @mention 路由轮询/selector 参考）
        this.roomManager.appendTurn(room.id, {
          agentId: agent.id,
          agentName: agent.name,
          role: agent.name,
          content: reply,
          timestamp: Date.now(),
        });
        await this.channelManager.sendMessage(msg.channel, groupId, ensureClosedCodeFences(reply));
      }
    } catch (err) {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      this.logger.error("channel", `Failed to route group message via room ${room.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private registerFileTools(fsBase: string): void {
    registerFileTools(
      this.agentModelExecutor,
      this.permissionManager,
      this.permissionRelay,
      this.errorRecoveryManager,
      this.fileSystemManager,
      fsBase,
      // 相对路径基准 = workspace（动态）：管理员 API 切换工作区后立即生效，
      // 与 shell_exec 的 cwd 保持一致（shell_exec 始终用 getWorkspaceDir()）。
      // 传函数引用而非字符串常量 —— file-tools 每次调用时求值。
      getWorkspaceDir
    );
  }

  /**
   * Word/Excel/PPT 生成工具统一走 `document` 复合工具
   * （action: create_docx / create_xlsx / create_pptx）。
   * 相对路径基准 = workspace（动态，与 file-tools 一致），避免产物污染仓库根目录。
   * 实例任务真实事故：docx_create 相对路径落在仓库根 inst_eval2/，
   * 模型误判「/home/chy/test 下旧成品已更新」，任务对账为「未完成」。
   */
  private registerDocumentTools(fsBase: string): void {
    registerDocumentTools(this.agentModelExecutor, fsBase, getWorkspaceDir);
  }

  /**
   * Round 5: 发现并注册工具扩展。
   *
   * 扫描 node_modules 和 workspace packages 目录下的 evoclaw.extensions /
   * openclaw.extensions 声明，加载工具扩展并桥接到 AgentModelExecutor。
   * 失败的扩展不阻断启动（warn + skip），与 OpenClaw 行为一致。
   */
  private async registerDiscoveredToolExtensions(): Promise<void> {
    try {
      const projectRoot = path.resolve(__dirname, "..", "..", "..");
      const roots = [
        path.join(projectRoot, "node_modules"),
        path.join(projectRoot, "packages"),
        path.join(projectRoot, "apps"),
      ];
      const discoveries = discoverExtensions(roots, {
        warn: (msg: string) => this.logger.warn("server", msg),
      });
      if (discoveries.length === 0) return;

      const { loaded, failed } = await loadExtensions(discoveries, {
        warn: (msg: string) => this.logger.warn("server", msg),
      });
      if (failed.length > 0) {
        this.logger.warn("server", `[extensions] ${failed.length} extension(s) failed to load`);
      }

      // 仅处理工具类扩展
      const toolEntries = loaded
        .map((l) => ({ entry: l.entry, packageName: l.discovery.packageName, kind: classifyExtension(l.entry) }))
        .filter((l) => l.kind === "tool" || l.kind === "plugin");

      if (toolEntries.length === 0) return;

      const result = await loadAndRegisterToolExtensions(
        this.agentModelExecutor,
        toolEntries.map((t) => ({ entry: t.entry, packageName: t.packageName })),
        {
          logger: {
            warn: (msg: string) => this.logger.info("server", msg),
          },
        },
      );

      if (result.registered > 0) {
        this.logger.info("server", `[extensions] registered ${result.registered} tool extension(s)`);
      }
      if (result.failed.length > 0) {
        for (const f of result.failed) {
          this.logger.warn("server", `[extensions] tool "${f.toolName}" registration failed: ${f.error}`);
        }
      }
    } catch (err) {
      // 扩展加载失败不应阻断启动
      this.logger.error("server", `Tool extension discovery failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private registerAutoSkillTool(): void {
    registerAutoSkillTools(
      this.agentModelExecutor,
      this.autoSkillManager,
      this.skillManager,
      this.registry
    );
  }

  /**
   * 每次 agent 任务完成后自动 commit（默认关闭，仅 EVOCLAW_AUTO_COMMIT=1 启用）。
   * 具体 git 调用在 auto-commit.ts（execFileSync 参数数组，不经 shell），
   * 失败时仅记录日志不中断主流程。
   */
  private async autoCommitAfterTask(userMessage: string, agentResponse: string): Promise<void> {
    const { autoCommit, isAutoCommitEnabled } = await import("./auto-commit.js");
    // 默认关闭，显式 EVOCLAW_AUTO_COMMIT=1 才提交（见 auto-commit.ts 注释）
    if (!isAutoCommitEnabled()) return;
    const res = autoCommit(process.cwd(), userMessage, agentResponse);
    if (res.committed) {
      this.logger.info("server", `auto-commit: ${(res.message ?? "").slice(0, 60)}...`);
    } else if (res.reason === "error") {
      this.logger.warn("server", `auto-commit failed: ${res.error}`);
    }
  }

  private registerTaskPlannerTool(): void {
    const planner = this.taskPlanner;

    // 原 task_decompose handler，逻辑逐字保留
    const handleTaskDecompose = async (params: Record<string, unknown>) => {
      const task = String(params.task || "");
      const plan = planner.decompose(task);
      return {
        planId: plan.id,
        task: plan.task,
        subtaskCount: plan.subtasks.length,
        subtasks: plan.subtasks.map((s) => ({
          id: s.id,
          description: s.description,
          tool: s.tool,
          dependencies: s.dependencies,
          status: s.status,
        })),
      };
    };

    // 原 task_status handler，逻辑逐字保留
    const handleTaskStatus = async (params: Record<string, unknown>) => {
      const planId = String(params.planId || "");
      const plan = planner.getPlan(planId);
      if (!plan) return { error: "Plan not found" };
      return {
        planId: plan.id,
        status: plan.status,
        progress: plan.progress,
        subtasks: plan.subtasks.map((s) => ({
          id: s.id,
          description: s.description,
          status: s.status,
          result: s.result,
          error: s.error,
          retryCount: s.retryCount,
        })),
      };
    };

    // 原 task_templates handler，逻辑逐字保留
    const handleTaskTemplates = async () => {
      const templates = planner.getAvailableTemplates();
      return { success: true, templates, count: templates.length };
    };

    // 原 task_decompose_with_template handler，逻辑逐字保留
    const handleTaskDecomposeWithTemplate = async (params: Record<string, unknown>) => {
      const task = String(params.task || "");
      const template = String(params.template || "");
      const plan = planner.decomposeWithTemplate(task, template);
      return {
        planId: plan.id,
        task: plan.task,
        subtaskCount: plan.subtasks.length,
        subtasks: plan.subtasks.map((s) => ({
          id: s.id,
          description: s.description,
          tool: s.tool,
          dependencies: s.dependencies,
        })),
        structure: planner.getTemplateStructure(template),
      };
    };

    this.agentModelExecutor.registerTool(
      "task_plan",
      {
        name: "task_plan",
        description:
          "复合任务规划工具（composite task planning tool），通过 action 参数选择具体操作，默认 decompose。" +
          "actions: " +
          "decompose（默认，将复杂任务分解为带依赖顺序的可执行子任务）； " +
          "status（查看任务计划状态、进度与子任务结果）； " +
          "templates（列出可用的项目任务分解模板）； " +
          "decompose_with_template（使用指定项目模板分解任务，并返回模板结构）。",
        parameters: {
          action: {
            type: "string",
            description: "要执行的任务规划操作。action to perform: decompose (default) / status / templates / decompose_with_template",
            enum: ["decompose", "status", "templates", "decompose_with_template"],
            required: true,
          },
          task: { type: "string", description: "The task description to decompose（decompose / decompose_with_template 用）", required: false },
          planId: { type: "string", description: "The plan ID to check（status 用）", required: false },
          template: { type: "string", description: "Template name: static_website, react_app, api_server, cli_tool, fullstack_app, data_pipeline（decompose_with_template 用）", required: false },
        },
      },
      async (params: Record<string, unknown>) => {
        const action = String(params.action || "decompose");
        if (action === "decompose") return await handleTaskDecompose(params);
        if (action === "status") return await handleTaskStatus(params);
        if (action === "templates") return await handleTaskTemplates();
        if (action === "decompose_with_template") return await handleTaskDecomposeWithTemplate(params);
        return { success: false, error: `未知 task_plan action: ${action}（仅支持 decompose / status / templates / decompose_with_template）` };
      }
    );
  }

  private registerBootstrapTool(): void {
    const bm = this.bootstrapManager;
    const mh = this.memoryHub;
    this.agentModelExecutor.registerTool(
      "complete_bootstrap",
      {
        name: "complete_bootstrap",
        description: "Complete the initial bootstrap ritual. Call after finishing the first-run setup in BOOTSTRAP.md. Deletes BOOTSTRAP.md permanently.",
        parameters: {
          // required:false 必须显式标注：llm-caller 的 flat-schema 校验把「没写
          // required:false 且没有 default」的参数一律当必填。summary 在 handler
          // 里本就有默认值（"Bootstrap completed"），标错会让模型白丢一次调用。
          summary: { type: "string", description: "Brief summary of what was accomplished（可省略，默认 Bootstrap completed）", required: false, default: "Bootstrap completed" },
        },
      },
      async (params: Record<string, unknown>) => {
        if (!bm) return { error: "Bootstrap manager not initialized" };
        const ctx = bm.getContext();
        if (!ctx.bootstrapPending) return { completed: false, message: "Bootstrap not pending." };
        bm.completeBootstrap();
        const summary = String(params.summary || "Bootstrap completed");
        if (mh) {
          try {
            await mh.getLongTerm().store({
              content: `Bootstrap: ${summary}`, type: "system",
              metadata: { source: "bootstrap", sessionId: "bootstrap", userId: "default", tags: ["bootstrap"], importance: 0.9, associations: [], entities: [] },
              ttl: 365 * 24 * 3600 * 1000, embedding: null, id: "", createdAt: new Date(), accessedAt: new Date(),
            });
          } catch { /* bootstrap memory store failure is non-critical */ }
        }
        return { completed: true, message: "Bootstrap ritual completed. Workspace initialized.", summary };
      }
    );
  }

  private registerPermissionTools(): void {
    const permMgr = this.permissionManager;

    this.agentModelExecutor.registerTool(
      "permission_status",
      {
        name: "permission_status",
        description: "Check the status of pending permission requests",
        parameters: {},
      },
      async () => {
        const pending = permMgr.getPendingRequests();
        return {
          pendingCount: pending.length,
          requests: pending.map((r) => ({
            id: r.id,
            operation: r.operation,
            target: r.target,
            description: r.description,
            status: r.status,
            requestedAt: r.requestedAt,
          })),
        };
      }
    );

    this.agentModelExecutor.registerTool(
      "error_stats",
      {
        name: "error_stats",
        description: "Get error statistics and recovery status",
        parameters: {},
      },
      async () => {
        return this.errorRecoveryManager.getErrorStats();
      }
    );
  }

  private registerBrowserTools(): void {
    this.browserToolsCleanup = registerBrowserTools(
      this.agentModelExecutor,
      this.browserController,
      this.playwrightBrowser,
      this.registry,
      this.eventBus,
      this.fileSystemManager
    );
    // Browser 补全工具集（对标 Hermes Tier 7：back/press/get_images/vision/cdp/dialog/vault/exec）
    registerBrowserCompletionTools({
      executor: this.agentModelExecutor,
      playwrightBrowser: this.playwrightBrowser,
      registry: this.registry,
      eventBus: this.eventBus,
    });
    registerWebTools(
      this.agentModelExecutor,
      this.skillManager,
      this.registry
    );
    registerDiscordTools(this.agentModelExecutor, this.registry);
    registerXSearchTools(this.agentModelExecutor);
    registerEmailTools(
      this.agentModelExecutor,
      this.emailClient,
      this.permissionManager
    );
  }

  private registerSchedulerTools(): void {
    registerSchedulerTools(
      this.agentModelExecutor,
      this.scheduleManager,
      this.emailClient,
      this.eventBus,
      this.reportGenerator,
      this.playwrightBrowser,
      this.registry,
      this.createDlqHandler()
    );
  }
  private registerReportingTools(): void {
    const reportGen = this.reportGenerator;

    /** 验证报告输出路径在允许的目录内，防止路径穿越写入任意文件。
     *  允许目录：data/reports/ 或其子目录。 */
    const validateOutputPath = (outputPath: string): string | null => {
      if (!outputPath) return null;
      const allowedBase = path.resolve(process.cwd(), "data", "reports");
      const resolved = path.resolve(outputPath);
      // 必须在 allowedBase 内（normalizedBase + sep 或完全相等）
      if (resolved !== allowedBase && !resolved.startsWith(allowedBase + path.sep)) {
        return `Output path must be within ${allowedBase}`;
      }
      // 解析符号链接后二次校验，防止通过 data/reports/ 内部 symlink 写到外部目录
      let realResolved: string;
      try {
        realResolved = fs.realpathSync(resolved);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          realResolved = resolved;
        } else {
          return `Cannot resolve output path: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      if (realResolved !== allowedBase && !realResolved.startsWith(allowedBase + path.sep)) {
        return `Output path must be within ${allowedBase}`;
      }
      return null;
    };

    // 原 report_generate handler，逻辑逐字保留
    const handleReportGenerate = async (params: Record<string, unknown>) => {
      const title = String(params.title || "Report");
      const templateName = String(params.templateName || "default-report");
      let sections: ReportSection[] = [];
      try {
        sections = JSON.parse(String(params.sections || "[]"));
      } catch {
        return { error: "sections must be a valid JSON array" };
      }
      let summary: ReportData["summary"] | undefined;
      try {
        if (params.summary) {
          summary = JSON.parse(String(params.summary));
        }
      } catch {
        return { error: "summary must be valid JSON" };
      }
      const outputPath = String(params.outputPath || "");
      // 路径穿越防护
      const pathError = validateOutputPath(outputPath);
      if (pathError) {
        return { success: false, error: pathError };
      }
      try {
        const html = reportGen.generateReport(
          { title, generatedAt: new Date().toLocaleString("zh-CN"), sections, summary },
          { templateName, outputPath: outputPath || undefined }
        );
        if (outputPath) {
          return { success: true, outputPath, length: html.length };
        }
        return { success: true, html: html.substring(0, 5000) + (html.length > 5000 ? "... [truncated]" : ""), length: html.length };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    };

    // 原 report_templates handler，逻辑逐字保留
    const handleReportTemplates = async () => {
      const names = reportGen.getTemplateNames();
      const templates = names.map((n) => {
        const t = reportGen.getTemplate(n);
        return { name: t?.name, title: t?.title, description: t?.description };
      });
      return { success: true, templates };
    };

    // 原 report_email_digest handler，逻辑逐字保留
    const handleReportEmailDigest = async (params: Record<string, unknown>) => {
      let emails: unknown[] = [];
      try {
        emails = JSON.parse(String(params.emails || "[]"));
      } catch {
        return { error: "emails must be a valid JSON array" };
      }
      const dateRange = String(params.dateRange || "");
      const outputPath = String(params.outputPath || "");
      // 路径穿越防护
      const pathError = validateOutputPath(outputPath);
      if (pathError) {
        return { success: false, error: pathError };
      }

      const categoriesBreakdown: Record<string, number> = {};
      for (const e of emails as Array<{ categories?: string[] }>) {
        for (const cat of e.categories || []) {
          categoriesBreakdown[cat] = (categoriesBreakdown[cat] || 0) + 1;
        }
      }

      const templateData = {
        title: "邮件摘要报告",
        totalEmails: emails.length,
        dateRange: dateRange || undefined,
        categoriesBreakdown: Object.entries(categoriesBreakdown).map(([name, count]) => ({ name, count })),
        emails,
        generatedAt: new Date().toLocaleString("zh-CN"),
      };

      try {
        const html = reportGen.generateReport(
          {
            title: "邮件摘要报告",
            generatedAt: new Date().toLocaleString("zh-CN"),
            sections: [
              {
                id: "overview",
                title: "概览",
                type: "table" as const,
                data: {
                  headers: ["指标", "值"],
                  rows: [
                    ["邮件总数", String(templateData.totalEmails)],
                    ["时间范围", templateData.dateRange || "全部"],
                    ["分类数", String(templateData.categoriesBreakdown.length)],
                  ],
                },
              },
              {
                id: "categories",
                title: "分类统计",
                type: "table" as const,
                data: {
                  headers: ["分类", "数量"],
                  rows: templateData.categoriesBreakdown.map(c => [c.name, String(c.count)]),
                },
              },
            ],
          },
          { templateName: "email-digest", outputPath: outputPath || undefined }
        );
        return { success: true, outputPath: outputPath || "(not saved)", length: html.length };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    };

    // 原 report_weekly handler，逻辑逐字保留
    const handleReportWeekly = async (params: Record<string, unknown>) => {
      const title = String(params.title || "周报");
      const periodStart = String(params.periodStart || "");
      const periodEnd = String(params.periodEnd || "");
      let metrics: unknown[] = [];
      try {
        metrics = JSON.parse(String(params.metrics || "[]"));
      } catch {
        return { error: "metrics must be valid JSON array" };
      }
      let sections: ReportSection[] = [];
      try {
        sections = JSON.parse(String(params.sections || "[]"));
      } catch {
        return { error: "sections must be valid JSON array" };
      }
      const outputPath = String(params.outputPath || "");
      // 路径穿越防护
      const pathError = validateOutputPath(outputPath);
      if (pathError) {
        return { success: false, error: pathError };
      }

      try {
        const html = reportGen.generateReport(
          {
            title: title,
            generatedAt: new Date().toLocaleString("zh-CN"),
            sections: [
              ...(metrics.length > 0
                ? [{
                    id: "key-metrics",
                    title: "关键指标",
                    type: "metrics" as const,
                    data: { metrics, periodStart, periodEnd },
                  }]
                : []),
              ...sections,
            ],
          },
          { templateName: "weekly-report", outputPath: outputPath || undefined }
        );
        return { success: true, outputPath: outputPath || "(not saved)", length: html.length };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    };

    this.agentModelExecutor.registerTool(
      "report",
      {
        name: "report",
        description:
          "复合报告工具（composite report tool），通过 action 参数选择具体操作，默认 generate。" +
          "actions: " +
          "generate（默认，从数据 sections 生成 HTML 报告，可指定模板与输出路径）； " +
          "templates（列出可用报告模板）； " +
          "email_digest（从邮件数据生成邮件摘要报告）； " +
          "weekly（生成带关键指标与表格数据的周报）。",
        parameters: {
          action: {
            type: "string",
            description: "要执行的报告操作。action to perform: generate (default) / templates / email_digest / weekly",
            enum: ["generate", "templates", "email_digest", "weekly"],
            required: true,
          },
          title: { type: "string", description: "Report title（generate / weekly 用）", required: false },
          templateName: { type: "string", description: "Template name: default-report, email-digest, weekly-report（generate 用）", required: false },
          sections: { type: "string", description: "JSON array of report sections（generate / weekly 用）", required: false },
          summary: { type: "string", description: "JSON object for summary {totalItems, highlights[], recommendations[]}（generate 用）", required: false },
          outputPath: { type: "string", description: "File path to save the report HTML（generate / email_digest / weekly 用）", required: false },
          emails: { type: "string", description: "JSON array of email summaries with from, subject, date, snippet, categories, priority, hasAttachments（email_digest 用）", required: false },
          dateRange: { type: "string", description: "Date range label for the report（email_digest 用）", required: false },
          periodStart: { type: "string", description: "Period start date string（weekly 用）", required: false },
          periodEnd: { type: "string", description: "Period end date string（weekly 用）", required: false },
          metrics: { type: "string", description: "JSON array of metric items: {label, value, change?, trend?, unit?}（weekly 用）", required: false },
        },
      },
      async (params: Record<string, unknown>) => {
        const action = String(params.action || "generate");
        if (action === "generate") return await handleReportGenerate(params);
        if (action === "templates") return await handleReportTemplates();
        if (action === "email_digest") return await handleReportEmailDigest(params);
        if (action === "weekly") return await handleReportWeekly(params);
        return { success: false, error: `未知 report action: ${action}（仅支持 generate / templates / email_digest / weekly）` };
      }
    );
  }

  /** 注册 Kanban 多 Agent 工作队列工具 */
  private registerKanbanTools(): void {
    registerKanbanTools({
      executor: this.agentModelExecutor,
      kanbanBoard: this.kanbanBoard,
    });
  }

  /** 注册 Todo 任务跟踪工具 */
  private registerTodoTools(): void {
    registerTodoTools({
      executor: this.agentModelExecutor,
      // ★ P1-3：优先 ALS 上下文 sessionId（详见 resolveToolSessionId）
      getSessionId: () => resolveToolSessionId(this.agentModelExecutor),
    });
    // R11 GAP-23：todo 压缩后重注入——formatForInjection 此前是死码
    // （getTodoStore 导出零消费，头注释声称已实现）。压缩边界把活跃
    // （pending/in_progress）todo 折进压缩后历史，防模型重做已完成工作。
    this.agentModelExecutor.setTodoSnapshotProvider((sessionId) => {
      try {
        return getTodoStore(sessionId).formatForInjection();
      } catch {
        return null;
      }
    });
    // R19E：会话重载/重启后水合 todo store（hermes `_hydrate_todo_store`）——
    // 模块 Map 重启即空，此前压缩重注入（R11 GAP-23）静默丢活跃计划。
    // revision 门控：历史携带的 revision 必须严格大于当前 store 的 revision
    // 才 restore（空 todos = 权威清空），避免旧水合盖住进程内新写入。
    this.agentModelExecutor.setTodoHydrator((sessionId: string, history: ReadonlyArray<{ role?: string; content?: string | null; tool_calls?: Array<{ id?: string; type?: string; function?: { name?: string } }>; tool_call_id?: string; name?: string }>) => {
      const hit = findHydratableTodoResult(history);
      if (!hit) return;
      const store = getTodoStore(sessionId);
      if (hit.revision > store.snapshot().revision) {
        store.restore(hit.todos, hit.revision);
      }
    });
    // R19E：clearTodoStore 死码接线——会话删除/retention 清理（clearChatHistory
    // 会话分支）时同步清工具层 TodoStore，根除每 sessionId 一个的 Map 泄漏。
    this.agentModelExecutor.addSessionCleanupHook((sessionId) => {
      clearTodoStore(sessionId);
    });
  }

  /** delegate_task 子代理派发工具（对标 Hermes delegate_tool.py） */
  private registerDelegateTools(): void {
    registerDelegateTools({
      executor: this.agentModelExecutor,
      delegateEngine: this.delegateEngine,
      // ALS 会话上下文未接线时的回退（channel/web/room/a2a 入口已用 withSession 包裹）
      getSessionId: () => resolveToolSessionId(this.agentModelExecutor),
    });
  }

  /**
   * 消息边界统一回投：取走后台子代理 + 后台 shell 进程的完成结果。
   * 无待回投内容时原样返回 input（保持既有路径逐字节不变）。
   * ★ R27（F1 反双份表）：格式与拼接收口到 @evoclaw/agent drainPendingResults，
   * gateway protocol-adapter 走同一实现——此前 web/SSE 入口整条缺失（后台
   * 子代理结果对 web 会话永不回投 + 队列键位停在 "web-ui" 兜底串）。
   */
  private prependPendingResults(sessionId: string, input: string): import("@evoclaw/agent").PendingDrainResult {
    // ★ R42：peek/ack 两段式——调用方在 chat 成功后调 ackPendingResults() 出队；
    //   chat 抛错（超时/Stop/provider 全挂）时结果保留，下条消息重投。
    return drainPendingResults(
      {
        delegateEngine: this.delegateEngine,
        peekProcessEvents: (sid) =>
          processRegistry.peekNotificationsForSession(sid).map((e) => ({
            sessionId: e.sessionId,
            type: e.type,
            exitCode: e.exitCode,
            match: e.match,
            output: e.output,
            command: (processRegistry.get(e.sessionId)?.command ?? "").slice(0, 120) || undefined,
          })),
        ackProcessEvents: (sid) => { processRegistry.takeNotificationsForSession(sid); },
      },
      sessionId,
      input,
    );
  }

  private registerMarkItDownTools(): void {
    const { execFile } = require("child_process");
    const { promisify } = require("util");
    const fs = require("fs");
    const path = require("path");
    const os = require("os");
    const execFileAsync = promisify(execFile);

    let mdAvailable: string[] | null = null;

    const checkAvailable = async (): Promise<boolean> => {
      if (mdAvailable !== null) return mdAvailable.length > 0;
      try {
        await execFileAsync("markitdown", ["--version"], { timeout: 5000 });
        mdAvailable = ["markitdown"];
      } catch {
        try {
          await execFileAsync("python", ["-m", "markitdown", "--version"], { timeout: 5000 });
          mdAvailable = ["python", "-m", "markitdown"];
        } catch {
          try {
            await execFileAsync("python3", ["-m", "markitdown", "--version"], { timeout: 5000 });
            mdAvailable = ["python3", "-m", "markitdown"];
          } catch {
            mdAvailable = [];
            process.stdout.write("[MarkItDown] markitdown not found. Install: pip install 'markitdown[all]'\n");
          }
        }
      }
      return mdAvailable.length > 0;
    };

    const doConvert = async (inputPath: string): Promise<string | null> => {
      const available = await checkAvailable();
      if (!available || !mdAvailable || mdAvailable.length === 0) return null;
      try {
        const [cmd, ...baseArgs] = mdAvailable;
        const args = [...baseArgs, inputPath];
        const { stdout } = await execFileAsync(cmd, args, { timeout: 30000, maxBuffer: 10 * 1024 * 1024, encoding: "utf-8", env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" } });
        return stdout || null;
      } catch (err: unknown) {
        process.stderr.write(`[MarkItDown] conversion error: ${err instanceof Error ? err.message : String(err)}\n`);
        return null;
      }
    };

    this.agentModelExecutor.registerTool(
      "markitdown_convert",
      {
        name: "markitdown_convert",
        description: "Convert documents (PDF, Word, Excel, PowerPoint, HTML, etc.) or web pages to Markdown format for better readability. Uses microsoft/markitdown. Supports: .pdf .docx .pptx .xlsx .html .csv .json .xml .epub and more. Does NOT support images or videos.",
        parameters: {
          // required:true 显式声明（handler 缺 source 直接报错）；output_format 有
          // 默认值 'markdown'，必须标 required:false，否则 flat-schema 校验会把它
          // 当必填——模型只传 source 时被「Missing required parameter」白拒一次。
          source: { type: "string", description: "File path or URL to convert. Can be a local file path or an HTTP/HTTPS URL.", required: true },
          output_format: { type: "string", description: "Output format: 'markdown' (default) or 'text' (plain text without markdown formatting)", required: false, default: "markdown" },
        },
      },
      async (params: Record<string, unknown>) => {
        const source = String(params.source || "");
        const outputFormat = String(params.output_format || "markdown");
        if (!source) return { error: "Source file path or URL is required" };

        const skipExts = [".png", ".jpg", ".jpeg", ".gif", ".bmp", ".svg", ".webp", ".ico",
          ".mp4", ".avi", ".mkv", ".mov", ".mp3", ".wav", ".ogg", ".flac",
          ".zip", ".tar", ".gz", ".7z", ".rar", ".exe", ".dll"];
        const ext = path.extname(source.split("?")[0]).toLowerCase();
        if (skipExts.includes(ext)) {
          return { error: `File type '${ext}' is not supported. MarkItDown converts documents (PDF, Word, Excel, PPT, HTML, etc.), not images/videos/archives.` };
        }

        const isUrl = source.startsWith("http://") || source.startsWith("https://");

        if (isUrl) {
          // SSRF protection: validate URL before fetching (fail-closed).
          // ssrfProtection 未注册时拒绝请求，避免绕过安全检查。
          const ssrfProtection = this.registry.resolveService<import("@evoclaw/security").SSRFProtection>("ssrfProtection");
          if (!ssrfProtection) {
            return { error: "SSRF protection service unavailable", source };
          }
          const ssrfResult = await ssrfProtection.checkURL(source);
          if (!ssrfResult.allowed) {
            return { error: `URL blocked by security policy: ${ssrfResult.reason}`, source };
          }

          const tmpDir = os.tmpdir();
          // 临时文件名使用 CSPRNG 生成不可预测后缀，防止攻击者预先创建同名符号链接劫持写入
          const tmpFile = path.join(tmpDir, `evoclaw-md-${Date.now()}-${randomBytes(8).toString("hex")}${ext || ".html"}`);
          try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 15000);
            timeout.unref?.();
            try {
              // 使用 redirect: "manual" 手动跟随重定向，对每个 Location 重新做 SSRF 校验，
              // 防止攻击者通过 302 重定向到内网地址绕过初始 SSRF 检查。
              const MAX_REDIRECTS = 5;
              let currentUrl = source;
              let response = await fetch(currentUrl, {
                headers: { "User-Agent": "Mozilla/5.0 (compatible; EvoClaw/1.0; +markitdown)" },
                signal: controller.signal,
                redirect: "manual",
              });
              let redirects = 0;
              while ([301, 302, 303, 307, 308].includes(response.status) && redirects < MAX_REDIRECTS) {
                const locationHeader = response.headers.get("location");
                if (!locationHeader) {
                  return { error: "Redirect response missing Location header", source };
                }
                // 相对重定向需基于当前 URL 解析为绝对地址
                const nextUrl = new URL(locationHeader, currentUrl).toString();
                // 对重定向目标重新校验 SSRF
                const redirectSsrf = await ssrfProtection.checkURL(nextUrl);
                if (!redirectSsrf.allowed) {
                  return { error: `Redirect URL blocked by security policy: ${redirectSsrf.reason}`, source };
                }
                currentUrl = nextUrl;
                response = await fetch(currentUrl, {
                  headers: { "User-Agent": "Mozilla/5.0 (compatible; EvoClaw/1.0; +markitdown)" },
                  signal: controller.signal,
                  redirect: "manual",
                });
                redirects++;
              }
              if ([301, 302, 303, 307, 308].includes(response.status)) {
                return { error: `Too many redirects (max ${MAX_REDIRECTS})`, source };
              }
              if (!response.ok) {
                return { error: `HTTP ${response.status} fetching URL`, source };
              }
              const MAX_DOWNLOAD_SIZE = 50 * 1024 * 1024;
              const contentLengthHeader = response.headers.get("content-length");
              if (contentLengthHeader) {
                const contentLength = parseInt(contentLengthHeader, 10);
                if (!isNaN(contentLength) && contentLength > MAX_DOWNLOAD_SIZE) {
                  return { error: `Download too large: ${contentLength} bytes. Maximum: ${MAX_DOWNLOAD_SIZE} bytes.`, source };
                }
              }
              // 在 body 读取完成前保持超时保护（原代码在 fetch 返回后立即 clear，body 下载无保护）
              const buffer = await response.arrayBuffer();
              clearTimeout(timeout);
              if (buffer.byteLength > MAX_DOWNLOAD_SIZE) {
                return { error: `Download too large: ${buffer.byteLength} bytes. Maximum: ${MAX_DOWNLOAD_SIZE} bytes.`, source };
              }
              fs.writeFileSync(tmpFile, Buffer.from(buffer));
              const markdown = await doConvert(tmpFile);
              if (!markdown) {
                return { error: "markitdown conversion failed. Ensure markitdown is installed: pip install 'markitdown[all]'", source };
              }
              const result = outputFormat === "text"
                ? markdown.replace(/[#*_\[\](){}|`~>-]/g, "").replace(/\n{3,}/g, "\n\n")
                : markdown;
              return { source, format: "markdown", length: result.length, content: result.slice(0, 30000), truncated: result.length > 30000 };
            } finally {
              clearTimeout(timeout);
            }
          } catch (err: unknown) {
            return { error: err instanceof Error ? err.message : String(err), source };
          } finally {
            try { fs.unlinkSync(tmpFile); } catch { /* temp file cleanup failure is non-critical */ }
          }
        }

        // 路径穿越防护：本地文件必须在项目根目录内，防止访问 /etc/passwd 等敏感文件
        const mdAllowedBase = path.resolve(__dirname, "..", "..", "..");
        const mdResolved = path.resolve(source);
        if (mdResolved !== mdAllowedBase && !mdResolved.startsWith(mdAllowedBase + path.sep)) {
          return { error: `Path traversal blocked: "${source}" is outside the allowed project directory.` };
        }
        // 解析符号链接后二次校验，防止通过项目内 symlink 访问外部目录
        let realSource: string;
        try {
          realSource = fs.realpathSync(mdResolved);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            realSource = mdResolved;
          } else {
            return { error: `Cannot resolve source path: ${err instanceof Error ? err.message : String(err)}` };
          }
        }
        if (realSource !== mdAllowedBase && !realSource.startsWith(mdAllowedBase + path.sep)) {
          return { error: `Path traversal blocked: "${source}" is outside the allowed project directory.` };
        }

        if (!fs.existsSync(source)) {
          return { error: `File not found: ${source}` };
        }
        const stat = fs.statSync(source);
        if (stat.size > 50 * 1024 * 1024) {
          return { error: `File too large: ${(stat.size / 1024 / 1024).toFixed(1)}MB. Maximum: 50MB.` };
        }

        const markdown = await doConvert(source);
        if (!markdown) {
          return { error: "markitdown conversion failed. Ensure markitdown is installed: pip install 'markitdown[all]'", source };
        }
        const result = outputFormat === "text"
          ? markdown.replace(/[#*_\[\](){}|`~>-]/g, "").replace(/\n{3,}/g, "\n\n")
          : markdown;
        return { source, format: "markdown", length: result.length, content: result.slice(0, 30000), truncated: result.length > 30000 };
      }
    );
  }

  private registerIntelligenceTools(): void {
    const classifier = this.taskClassifier;

    // 原 classify_task handler，逻辑逐字保留
    const handleClassifyTask = async (params: Record<string, unknown>) => {
      const task = String(params.task || "");
      const result = classifier.classify(task);
      return {
        success: true,
        primaryCategory: result.primaryCategory,
        categories: result.categories,
        confidence: result.confidence,
        complexity: result.complexity,
        suggestedTools: result.suggestedTools,
        suggestedSkills: result.suggestedSkills,
        keywords: result.keywords,
        estimatedSteps: result.estimatedSteps,
        language: result.language,
        hasCode: result.hasCode,
        requiresAuth: result.requiresAuth,
        entities: result.entities,
      };
    };

    // 原 classification_stats handler，逻辑逐字保留
    const handleClassificationStats = async (params: Record<string, unknown>) => {
      let tasks: string[] = [];
      try {
        tasks = JSON.parse(String(params.tasks || "[]"));
      } catch {
        return { error: "tasks must be a valid JSON array of strings" };
      }

      const results = tasks.map((t) => classifier.classify(t));
      const categoryStats: Record<string, number> = {};
      const complexityStats: Record<string, number> = { simple: 0, medium: 0, complex: 0 };

      for (const r of results) {
        categoryStats[r.primaryCategory] = (categoryStats[r.primaryCategory] || 0) + 1;
        complexityStats[r.complexity] = (complexityStats[r.complexity] || 0) + 1;
      }

      return {
        success: true,
        totalTasks: tasks.length,
        categoryDistribution: categoryStats,
        complexityDistribution: complexityStats,
        averageConfidence: results.length > 0 ? results.reduce((sum, r) => sum + r.confidence, 0) / results.length : 0,
      };
    };

    this.agentModelExecutor.registerTool(
      "classify_task",
      {
        name: "classify_task",
        description:
          "Classify a user task to determine category, complexity, and suggest tools/skills. " +
          "复合分类工具，通过 action 参数选择具体操作，默认 classify。" +
          "actions: " +
          "classify（默认，分类单个任务并返回类别、复杂度、建议工具/技能等）； " +
          "stats（批量任务分类统计：类别分布、复杂度分布、平均置信度）。",
        parameters: {
          action: {
            type: "string",
            description: "要执行的分类操作。action to perform: classify (default) / stats",
            enum: ["classify", "stats"],
            required: true,
          },
          task: { type: "string", description: "The task description to classify（classify 用）", required: false },
          tasks: { type: "string", description: "JSON array of task descriptions（stats 用）", required: false },
        },
      },
      async (params: Record<string, unknown>) => {
        const action = String(params.action || "classify");
        if (action === "classify") return await handleClassifyTask(params);
        if (action === "stats") return await handleClassificationStats(params);
        return { success: false, error: `未知 classify_task action: ${action}（仅支持 classify / stats）` };
      }
    );

    // orchestrate_skills 已迁入 skill_manage(action=orchestrate)（见 skill-tools.ts），
    // 此处不再单独注册，避免与 skill_manage 的 orchestrate action 并存。
    // task_templates / task_decompose_with_template 已并入 task_plan 复合工具
    // （见 registerTaskPlannerTool），此处不再单独注册。
  }

  private registerSkillIndexTools(): void {
    registerSkillIndexTools(
      this.agentModelExecutor,
      this.skillIndex,
      this.autoSkillManager,
      this.skillManager,
      this.skillQualityStore ?? undefined,
    );
    registerShellMediaTools(
      this.agentModelExecutor,
      this.registry
    );
    // 后台进程观测/控制（shell_exec background=true 的配套工具面）
    registerProcessTools({
      executor: this.agentModelExecutor,
      registry: processRegistry,
      getSessionId: () => resolveToolSessionId(this.agentModelExecutor),
    });
    registerVideoTools(
      this.agentModelExecutor
    );
    registerImageTools(
      this.agentModelExecutor
    );
    registerDevTools(this.agentModelExecutor);
    registerMemoryTools(this.agentModelExecutor);
    registerSessionSearchTools(this.agentModelExecutor);
    registerClarifyTools(this.agentModelExecutor);
    registerTtsTools(this.agentModelExecutor, this.registry);
    registerSttTools(this.agentModelExecutor, this.registry);
    registerVerifyTools(this.agentModelExecutor);
  }

  // ── v0.70: 一线 AI Agent 能力对齐工具注册 ──

  /** 注册代码智能工具（git + code search + apply_patch） */
  private registerCodeIntelToolsV70(): void {
    registerCodeIntelTools({
      executor: this.agentModelExecutor,
      permissionManager: this.permissionManager,
      gitOps: this.gitOperations,
      codeIntel: this.codeIntelligence,
      fsBase: path.resolve(__dirname, "..", "..", ".."),
    });
  }

  /**
   * 创建后台审查的 ReviewChatFn。
   *
   * 用 executor 内部的 callLLMOnce + registeredTools 实现最小 agent loop：
   * 调用 LLM → 执行工具白名单 → 循环直到 LLM 不再调用工具。
   * 系统 prompt 用 opts.systemPrompt（review 指令），不继承父级 persona。
   */
  private createReviewChatFn(): ReviewChatFn {
    return async (opts) => {
      const executor = this.agentModelExecutor as unknown as {
        providers: Array<{ name: string; provider?: string; model: string; apiKey?: string; baseURL?: string; timeout?: number }>;
        registeredTools: Map<string, {
          definition: { name: string; description: string; parameters: Record<string, unknown> };
          handler: (params: Record<string, unknown>) => Promise<unknown>;
        }>;
        callLLMOnce: (
          provider: unknown,
          messages: unknown[],
          tools: unknown[],
          toolChoice: "auto" | "required" | "none",
          onProgress: unknown,
        ) => Promise<{
          message: { role: string; content: string | null; tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }> };
          classifiedError?: unknown;
        } | null>;
      };

      const providers = executor.providers;
      const registeredTools = executor.registeredTools;
      const callLLMOnce = executor.callLLMOnce;
      const toolWhitelist = new Set(opts.toolWhitelist ?? []);
      // R38 对齐 Hermes dispatch-side whitelist：白名单不只是「给模型看的菜单」，
      // 还是执行闸门。模型伪造/幻觉出的工具名即使已注册也必须拒绝。
      const isWhitelisted = (name: string): boolean => toolWhitelist.has(name);

      if (!providers || providers.length === 0) return opts.messages;

      // 匹配 opts.provider，否则取第一个
      const provider = providers.find(p => p.name === opts.provider) ?? providers[0];

      // 从工具白名单构建 OpenAI tool definitions
      const tools = opts.toolWhitelist
        ? opts.toolWhitelist
            .filter(name => registeredTools.has(name))
            .map(name => {
              const entry = registeredTools.get(name)!;
              return {
                type: "function" as const,
                function: {
                  name: entry.definition.name,
                  description: entry.definition.description,
                  parameters: entry.definition.parameters,
                },
              };
            })
        : [];

      // 构建 messages：system prompt + review 消息
      const messages: Array<Record<string, unknown>> = [
        { role: "system", content: opts.systemPrompt || "" },
        ...opts.messages.map(m => ({
          role: m.role,
          content: m.content,
          tool_calls: m.tool_calls,
          tool_call_id: m.tool_call_id,
        })),
      ];

      // 最小 agent loop
      const allMessages = [...messages];
      const maxIterations = opts.maxIterations ?? 16;

      for (let i = 0; i < maxIterations; i++) {
        const result = await callLLMOnce(provider, allMessages as unknown[], tools as unknown[], "auto", undefined);
        if (!result || result.classifiedError) break;

        const assistantMsg = result.message;
        allMessages.push({
          role: "assistant",
          content: assistantMsg.content,
          tool_calls: assistantMsg.tool_calls,
        });

        if (!assistantMsg.tool_calls || assistantMsg.tool_calls.length === 0) break;

        // 执行工具调用
        for (const tc of assistantMsg.tool_calls) {
          const toolName = tc.function.name;
          let args: Record<string, unknown> = {};
          try { args = JSON.parse(tc.function.arguments || "{}"); } catch { /* ignore */ }

          // R38 闸门：仅 white-listed 工具可执行（读/写均在此收口）
          if (!isWhitelisted(toolName)) {
            allMessages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify({ error: `Tool ${toolName} is not allowed in background review` }),
            });
            continue;
          }
          const toolEntry = registeredTools.get(toolName);
          if (!toolEntry) {
            allMessages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify({ error: `Tool ${toolName} not found` }),
            });
            continue;
          }

          try {
            const toolResult = await withReviewOrigin("background_review", () => toolEntry.handler(args));
            allMessages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify(toolResult),
            });
          } catch (err) {
            allMessages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
            });
          }
        }
      }

      return allMessages as unknown as ReviewMessage[];
    };
  }

  /** 注册 VLM + 批量执行 + 工作流 + 检查点 + DLQ 工具 */
  private registerVisionBatchToolsV70(): void {
    registerVisionBatchTools({
      executor: this.agentModelExecutor,
      visionAnalyzer: this.visionAnalyzer,
      toolExecutorFn: this.createToolExecutorFn(),
      checkpointBaseDir: path.resolve(__dirname, "..", "..", "..", "data", "checkpoints"),
      dlqHandler: this.createDlqHandler(),
    });
  }

  /**
   * 创建 VisionChatFn — VLM 调用入口
   *
   * 优先使用 OpenAI 兼容 API（OPENAI_API_KEY + OPENAI_BASE_URL）。
   * 如果未配置 OPENAI_API_KEY，返回一个抛错的 chatFn，让 vision_analyze 工具优雅失败。
   */
  private createVisionChatFn(): VisionChatFn {
    return async (messages: Array<{ role: string; content: unknown }>, options?: { image?: { base64: string; mimeType: string }; maxTokens?: number }) => {
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) {
        throw new Error("Vision analysis requires OPENAI_API_KEY environment variable. Configure it to enable vision_analyze / vision_describe_screen / vision_find_elements / vision_detect_issues / vision_compare_images tools.");
      }
      const baseURL = process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
      const model = process.env.OPENAI_VISION_MODEL || "gpt-4o";
      const maxTokens = options?.maxTokens ?? 1000;

      // 构建 OpenAI 兼容的消息格式（content 支持 text + image_url 数组）
      const formattedMessages = messages.map((m) => ({
        role: m.role,
        content: m.content,
      }));

      // 如果提供了 image，将其附加到第一条 user 消息
      if (options?.image) {
        const userMsg = formattedMessages.find((m) => m.role === "user");
        if (userMsg && typeof userMsg.content === "string") {
          userMsg.content = [
            { type: "text", text: userMsg.content },
            { type: "image_url", image_url: { url: `data:${options.image!.mimeType};base64,${options.image!.base64}` } },
          ];
        }
      }

      const url = `${baseURL}/chat/completions`;
      const headers = {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      };
      const body = JSON.stringify({
        model,
        messages: formattedMessages,
        max_tokens: maxTokens,
      });

      let lastError: Error | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 30000);
        timeout.unref();
        try {
          const response = await fetch(url, {
            method: "POST",
            headers,
            body,
            signal: controller.signal,
          });
          if (response.ok) {
            const data = await response.json() as {
              choices?: Array<{ message?: { content?: string } }>;
              usage?: { prompt_tokens?: number; completion_tokens?: number };
            };
            const content = data.choices?.[0]?.message?.content;
            // hermes alignment round4：视觉 VLM 是绕过 callLLMOnce 的独立
            // HTTP 调用，此前连 usage 都不解析、成本完全丢失。在成功响应
            // 的单一收口点补记；失败/无 usage 时静默跳过（best-effort）。
            try {
              const tracker = this.registry.resolveService<{
                record(usage: Record<string, unknown>): unknown;
              }>("tokenUsageTracker");
              const inputTokens = Math.max(0, Number(data.usage?.prompt_tokens) || 0);
              const outputTokens = Math.max(0, Number(data.usage?.completion_tokens) || 0);
              if (tracker && (inputTokens > 0 || outputTokens > 0)) {
                const sessionId = String(this.delegateEngine.getCurrentContext()?.sessionId ?? "vision");
                tracker.record({
                  sessionId,
                  provider: "openai-vision",
                  model,
                  inputTokens,
                  outputTokens,
                  channel: "vision",
                });
              }
            } catch (err) {
              process.stderr.write(`[VisionChatFn] usage record failed: ${String(err)}\n`);
            }
            if (!content) {
              throw new Error("Vision API returned empty content");
            }
            return content;
          }
          const errText = await response.text().catch(() => "");
          const err = new Error(`Vision API error ${response.status}: ${errText.slice(0, 200)}`);
          if (response.status >= 500 && response.status < 600) {
            lastError = err;
          } else {
            throw err;
          }
        } catch (err) {
          lastError = err instanceof Error ? err : new Error(String(err));
          if (attempt === 2) throw lastError;
        } finally {
          clearTimeout(timeout);
        }
        if (attempt < 2) {
          const delay = Math.min(1000 * 2 ** attempt, 30000);
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
        }
      }
      throw lastError ?? new Error("Vision API request failed");
    };
  }

  /**
   * 创建 ToolExecutorFn — 用于 batch_execute 和 workflow_execute
   *
   * 委托给 AgentModelExecutor.executeToolByName()，从 registeredTools 中
   * 查找工具并调用其 handler。
   */
  private createToolExecutorFn(): BatchToolExecutorFn {
    return async (toolName: string, params: Record<string, unknown>) => {
      return await this.agentModelExecutor.executeToolByName(toolName, params);
    };
  }

  /**
   * 创建 DLQRetryHandler — 用于 dlq_retry_batch
   *
   * 委托给 registry 中的 DeadLetterQueue，通过 markReplayed(id, false) 标记条目
   * 为未重放（递增 retryCount），让 DLQ 的重试机制处理后续投递。
   * 如果 DLQ 未配置或不可用，返回 undefined（dlq_retry_batch 工具会优雅失败）。
   */
  private createDlqHandler(): DLQRetryHandler | undefined {
    return async (entry) => {
      // R42：旧实现只 markReplayed(id,false) 从不真投递，却让工具回报 success:true/recovered——
      // 模型据此告诉用户「死信已重发」而一条也没发出去。现在走 retryDeadLetter 真发送；
      // 未送达（发送失败 / 被安全钩子拦截 / 无适配器）一律抛错，让批量重试如实计入 stillFailed。
      const dlq = this.registry.resolveService("deadLetterQueue") as DeadLetterQueue | null;
      if (!dlq) {
        throw new Error("DeadLetterQueue service not available in registry");
      }
      if (!dlq.get(entry.id)) {
        throw new Error(`DLQ entry ${entry.id} not found`);
      }
      const result = await retryDeadLetter(this.registry, entry.id);
      if (!result) throw new Error(`DLQ entry ${entry.id} not found`);
      if (!result.success) {
        throw new Error(result.error ?? "Dead letter replay failed");
      }
    };
  }

  getRegistry(): ServiceRegistry {
    return this.registry;
  }

  getEventBus(): EventBus {
    return this.eventBus;
  }
}

// ── 启动看门狗（Hermes hermes_startup_watchdog.py 对齐）──
// 事件循环尚未存活时，其他 liveness 机制（loop watchdog / 心跳）都尚未安装。
// 这里在 main() 之前装一个 unref 定时器：若启动在超时前未走到 SYSTEM_READY，
// 打印诊断（进程/阶段/各线程栈近似）并以服务重启码退出，交由 supervisor 拉起。
// 设计约束：绝不能让看门狗本身影响启动——定时器 unref，触发路径只写 stderr。
const STARTUP_WATCHDOG_ENV = "EVOCLAW_STARTUP_WATCHDOG";
const STARTUP_WATCHDOG_TIMEOUT_ENV = "EVOCLAW_STARTUP_WATCHDOG_TIMEOUT_MS";
const STARTUP_WATCHDOG_DEFAULT_MS = 300_000;
const STARTUP_WATCHDOG_MIN_MS = 30_000;
const STARTUP_WATCHDOG_RESTART_EXIT_CODE = 75;
let startupPhase = "process_entry";

interface StartupWatchdogHandle {
  disarm: () => void;
  report: (phase: string) => void;
}

function armStartupWatchdog(): StartupWatchdogHandle | null {
  const flag = String(process.env[STARTUP_WATCHDOG_ENV] ?? "").trim().toLowerCase();
  if (flag === "0" || flag === "false" || flag === "no" || flag === "off") return null;
  const raw = String(process.env[STARTUP_WATCHDOG_TIMEOUT_ENV] ?? "").trim();
  const parsed = raw ? Number(raw) : NaN;
  const timeoutMs = Number.isFinite(parsed) && parsed > 0
    ? Math.max(parsed, STARTUP_WATCHDOG_MIN_MS)
    : STARTUP_WATCHDOG_DEFAULT_MS;
  const armedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disarmed = false;
  timer = setTimeout(() => {
    if (disarmed) return;
    const detail = [
      `[EvoClaw] 启动看门狗触发：${timeoutMs}ms 内未就绪`,
      `pid=${process.pid} phase=${startupPhase} armedAt=${new Date(armedAt).toISOString()}`,
      `uptime=${process.uptime().toFixed(1)}s rss=${Math.round(process.memoryUsage().rss / 1048576)}MB`,
    ].join("\n");
    process.stderr.write(detail + "\n");
    try { process.emitWarning(`startup watchdog fired at phase ${startupPhase}`); } catch { /* best-effort */ }
    process.exit(STARTUP_WATCHDOG_RESTART_EXIT_CODE);
  }, timeoutMs);
  timer.unref?.();
  return {
    disarm: () => {
      disarmed = true;
      if (timer) clearTimeout(timer);
    },
    report: (phase: string) => {
      // 阶段推进即视作启动仍在活动：重置 deadline 并记录真实阶段，
      // 让慢启动（迁移/恢复）不会误触发，且超时诊断能定位卡点。
      startupPhase = phase;
      if (timer) {
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (disarmed) return;
          const detail = [
            `[EvoClaw] 启动看门狗触发：${timeoutMs}ms 内未就绪`,
            `pid=${process.pid} phase=${startupPhase} armedAt=${new Date(armedAt).toISOString()}`,
            `uptime=${process.uptime().toFixed(1)}s rss=${Math.round(process.memoryUsage().rss / 1048576)}MB`,
          ].join("\n");
          process.stderr.write(detail + "\n");
          try { process.emitWarning(`startup watchdog fired at phase ${startupPhase}`); } catch { /* best-effort */ }
          process.exit(STARTUP_WATCHDOG_RESTART_EXIT_CODE);
        }, timeoutMs);
        timer.unref?.();
      }
    },
  };
}

async function main(): Promise<void> {
  const watchdog = armStartupWatchdog();
  const server = new EvoClawServer();
  server.startupPhaseReporter = watchdog?.report ?? null;
  await server.start();
  watchdog?.disarm();
}

main().catch((err) => {
  const logger = Logger.getInstance();
  logger.fatal("server", "Failed to start", err);
  // 直接落到 stderr，避免被 LOG_LEVEL 过滤导致启动失败无任何提示
  const detail = err instanceof Error ? (err.stack || err.message) : String(err);
  process.stderr.write(`\n[EvoClaw] 启动失败（进程即将退出）：\n${detail}\n`);
  process.exit(1);
});

export { main };
