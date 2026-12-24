import express, { Express, Request, Response, NextFunction } from "express";
import cors from "cors";
import crypto from "crypto";
import http from "http";
import path from "path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import type { Observability, SourceUpdater } from "@evoclaw/infrastructure";
import { TTSPlaybackRegistry, createDefaultTTSProvider } from "@evoclaw/infrastructure";
import type { VoiceStreamProvider } from "@evoclaw/infrastructure";
import type { TokenUsageTracker } from "@evoclaw/agent";
import type {
  TranscriptRedactor,
  RedactionResult,
  MCPToolPoisoningScanner,
  PoisoningScanResult,
} from "@evoclaw/security";
import { AuthProvider } from "./auth-provider";
import { ProtocolAdapter, drainChatInput } from "./protocol-adapter";
import { MCPGateway } from "./mcp-gateway";
import { MCPClientManager } from "./mcp-client-manager";
import { createOAuthManager, type McpOAuthManager } from "./mcp-oauth-manager";
import { WebhookManager, type WebhookConfig } from "./webhook-manager";
import { ProtocolHandler } from "./ws-protocol";
import { WSServerTransport } from "./ws-server-transport";
import type { ChannelManager } from "./channel-manager";
import { VoiceService } from "./voice/voice-service";
import { MCP_BLOCKED_TOOLS } from "./mcp-protocol-handler";

export interface GatewayConfig {
  port: number;
  host: string;
  corsOrigins: string[];
  jwtSecret: string;
  enableMCP: boolean;
  enableREST: boolean;
  enableWS: boolean;
  rateLimitWindow: number;
  rateLimitMax: number;
  /** Maximum time in ms to wait for each shutdown phase. Defaults to 10s. */
  shutdownTimeoutMs?: number;
}

const DEFAULT_CORS_ORIGINS = (process.env.CORS_ORIGINS || "http://localhost:5173").split(",").map((s) => s.trim());
// 生产环境 CORS 安全告警：默认 dev URL（localhost:5173）若出现在生产环境，
// 会允许开发机浏览器跨域访问生产 API，存在 CSRF/数据泄露风险。
if (process.env.NODE_ENV === "production" && DEFAULT_CORS_ORIGINS.some((o) => o.includes("localhost") || o.includes("127.0.0.1"))) {
  process.stderr.write(
    `[Gateway] WARNING: CORS_ORIGINS includes localhost/loopback in production mode. ` +
    `Set CORS_ORIGINS to your production frontend URL(s) to prevent CSRF attacks.\n`,
  );
}
// 端口解析含 NaN 校验，防止 EvoClaw_PORT=abc 导致 listen(NaN) 失败
const _parsedPort = parseInt(process.env.EvoClaw_PORT || "27788", 10);
const DEFAULT_PORT = (!isNaN(_parsedPort) && _parsedPort > 0 && _parsedPort <= 65535) ? _parsedPort : 27788;
const DEFAULT_HOST = process.env.EvoClaw_HOST || "0.0.0.0";

// ── Install Policy 结构面窄化 ─────────────────────────────────────
// 实现面是 @evoclaw/skills 的 InstallPolicyManager（由 SkillManager 以
// 服务名 "installPolicyManager" 注册）；gateway 不依赖 skills 包，
// 这里只取路由用到的方法结构。
type InstallPolicyRuleAction = "allow" | "block" | "review";
type SkillsInstallPolicyManager = {
  listPolicies(): Array<{ id: string; name: string; description: string; defaultAction: InstallPolicyRuleAction; rules: unknown[] }>;
  listRules(): Array<{ id: string; pattern: string; action: InstallPolicyRuleAction; reason: string; scope: string; priority: number; policyId: string; policyName: string }>;
  getStats(): { totalEvaluations: number; allowed: number; blocked: number; pendingReview: number };
  addRule(rule: { id?: string; pattern: string; action: InstallPolicyRuleAction; reason: string; scope: "name" | "author" | "source" | "capability"; priority: number }): { id: string; pattern: string; action: InstallPolicyRuleAction; reason: string; scope: string; priority: number };
  removeRule(ruleId: string): boolean;
  updateRule(ruleId: string, updates: { pattern?: string; action?: InstallPolicyRuleAction; reason?: string; priority?: number }): boolean;
  evaluate(context: { skillName: string; source: "clawhub" | "npm" | "archive" | "source" | "cli"; capabilities?: string[]; hasFileAccess?: boolean; hasNetworkAccess?: boolean; hasShellAccess?: boolean; author?: string }): { action: InstallPolicyRuleAction; reason: string; matchedRule?: { id: string }; policyId: string };
  getAuditLog(limit?: number): Array<{ action: InstallPolicyRuleAction; reason: string; matchedRule?: { id: string }; policyId: string; context: { skillName: string; source: string } }>;
};

export class GatewayServer {
  private app: Express;
  private server: http.Server | null = null;
  private config: GatewayConfig;
  private authProvider: AuthProvider;
  private protocolAdapter: ProtocolAdapter;
  private mcpGateway: MCPGateway;
  private mcpClientManager: MCPClientManager | null = null;
  /** MCP OAuth token 管理器（P5；与 mcpClientManager 同一 dataDir 生命周期） */
  private mcpOAuthManager: McpOAuthManager | null = null;
  private protocolHandler: ProtocolHandler;
  private wsTransport: WSServerTransport | null = null;
  private requestCounts: Map<string, { count: number; resetAt: number }> = new Map();
  /** requestCounts Map 大小上限，防止无界增长导致内存泄漏 */
  private readonly requestCountsMaxSize = 10_000;
  private mcpProtocolHandler: import("./mcp-protocol-handler").MCPProtocolHandler | null = null;
  private avatarConfig: { user: string; bot: string; userNickname: string; botNickname: string; botByAgent?: Record<string, string> } = {
    user: "assets/images/user.png",
    bot: "assets/images/favicon-32x32.png",
    userNickname: "Me",
    botNickname: "EvoClaw",
  };

  constructor(
    private registry: ServiceRegistry,
    private eventBus: EventBus
  ) {
    this.app = express();
    this.config = {
      port: DEFAULT_PORT,
      host: DEFAULT_HOST,
      corsOrigins: DEFAULT_CORS_ORIGINS,
      jwtSecret: process.env.JWT_SECRET || "",
      enableMCP: true,
      enableREST: true,
      enableWS: true,
      rateLimitWindow: 60000,
      // rateLimitMax 含 NaN 校验，防止 RATE_LIMIT_MAX=abc 导致 NaN 永远 < count 从而静默禁用限流
      rateLimitMax: (() => {
        const m = parseInt(process.env.RATE_LIMIT_MAX || "100", 10);
        return (!isNaN(m) && m > 0) ? m : 100;
      })(),
    };

    if (!this.config.jwtSecret || this.config.jwtSecret.length === 0) {
      this.config.jwtSecret = crypto.randomBytes(32).toString("hex");
      // 仅在 debug 级别输出，避免与 apps/server/src/index.ts 的 authoritative 检查重复告警
      // 用户启动时已经看到 server 主流程的 JWT 警告，此处不再重复打扰
      if (process.env.EVOCLAW_VERBOSE === "true" || process.env.NODE_ENV === "test") {
        process.stderr.write("[Gateway] JWT secret not set; using temporary random secret for this session.\n");
      }
    }

    this.authProvider = new AuthProvider(this.config.jwtSecret, registry);
    this.registry.registerService("authProvider", this.authProvider);
    this.protocolAdapter = new ProtocolAdapter(registry, eventBus);
    this.mcpGateway = new MCPGateway(registry, eventBus);

    this.protocolHandler = new ProtocolHandler({
      serverVersion: "0.4.0",
      authToken: this.config.jwtSecret,
      autoApproveLoopback: true,
    });
    this.protocolHandler.setEventBus(eventBus);

    this.registerWSMethodHandlers();
  }

  configure(config: Partial<GatewayConfig>): void {
    this.config = { ...this.config, ...config };
    if (config.jwtSecret) {
      this.authProvider.updateSecret(config.jwtSecret);
    }
  }

  loadPersistedConfig(): void {
    this.protocolAdapter.loadPersistedConfig();
  }

  initMigrations(dataDir: string, currentVersion: string): void {
    this.protocolAdapter.initMigrations(dataDir, currentVersion);
    // Initialize external MCP client manager with the same data dir
    this.mcpClientManager = new MCPClientManager(dataDir);
    // P5：token 落在 dataDir/mcp-oauth（getTokenPath 自动追加），
    // 刷新栅栏锁文件在 dataDir/locks；注入后再 connectAll。
    this.mcpOAuthManager = createOAuthManager(dataDir);
    this.mcpClientManager.setOAuthManager(this.mcpOAuthManager);
  }

  /** Initialize and connect external MCP servers from config */
  private async initializeExternalMCPServers(): Promise<void> {
    if (!this.mcpClientManager) return;
    const agentExecutor = this.registry.resolveService<{
      registerTool: (
        name: string,
        definition: { name: string; description: string; parameters: Record<string, unknown> },
        handler: (params: Record<string, unknown>) => Promise<unknown>,
        checkFn?: () => boolean,
      ) => void;
      unregisterTool: (name: string) => void;
      registeredTools: Map<string, unknown>;
      invalidateCheckFnCache?: () => void;
    }>("agentModelExecutor");
    this.mcpClientManager.setDependencies(this.mcpGateway, agentExecutor);
    // P6：sampling LLM 回调（executor 就绪后解析；缺失时 sampling 保持关闭）
    const samplingFactory = (agentExecutor as {
      createMcpSamplingLlm?: () => Parameters<MCPClientManager["setSamplingLlm"]>[0];
    } | null)?.createMcpSamplingLlm;
    if (agentExecutor && typeof samplingFactory === "function") {
      this.mcpClientManager.setSamplingLlm(samplingFactory.call(agentExecutor));
    }
    // 投毒门：注入 MCPToolPoisoningScanner（P1-4 注册门前置安全门）
    const scanner = this.registry.resolveService<MCPToolPoisoningScanner>("mcpPoisoningScanner");
    if (scanner) {
      this.mcpClientManager.setPoisoningScanner(scanner);
    }
    try {
      await this.mcpClientManager.connectAll();
    } catch (err) {
      process.stderr.write(
        `[Gateway] Error initializing external MCP servers: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  async start(): Promise<void> {
    this.setupMiddleware();
    this.setupRoutes();

    if (this.config.enableMCP) {
      this.mcpGateway.initialize();
      await this.initializeExternalMCPServers();
    }

    const { port, host } = this.config;
    await new Promise<void>((resolve, reject) => {
      // 先创建 server 实例（不监听），注册 error 监听器后再 listen()，
      // 避免 listen() 同步抛错（如 EADDRINUSE）时错误未被捕获。
      this.server = http.createServer(this.app);

      this.server.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE") {
          process.stderr.write(
            `[Gateway] 端口 ${port} 已被占用（很可能另一个 EvoClaw 实例或进程仍在使用）。` +
              `请先结束占用进程：netstat -ano | findstr :${port} 找到 PID 后 taskkill /PID <PID> /F\n`,
          );
        }
        reject(err);
      });

      this.server.listen(port, host, () => {
        process.stdout.write(`[Gateway] EvoClaw Gateway listening on http://${host}:${port}\n`);

        if (this.server) {
          this.server.requestTimeout = 1_800_000;
          this.server.headersTimeout = 120_000;
          this.server.keepAliveTimeout = 30_000;
          process.stdout.write(`[Gateway] Server timeouts: request=${this.server.requestTimeout}ms, headers=${this.server.headersTimeout}ms\n`);
        }

        if (this.config.enableWS && this.server) {
          this.wsTransport = new WSServerTransport(this.protocolHandler, this.eventBus);
          this.wsTransport.attach(this.server);
          process.stdout.write(`[Gateway] WebSocket server listening at ws://${host}:${port}/ws\n`);
        }

        this.eventBus.publish("system.ready", { port, host }, "gateway").catch((err) => { process.stderr.write('[GatewayServer] system.ready publish failed: ' + err + '\n'); });
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    process.stdout.write("[Gateway] Shutting down...\n");
    const shutdownTimeoutMs = this.config.shutdownTimeoutMs ?? 10_000;

    // 1. Stop channel adapters first so they stop accepting new messages.
    try {
      const channelManager = this.registry.resolveService<{ stop?: () => Promise<void> | void }>("channelManager");
      if (channelManager && typeof channelManager.stop === "function") {
        let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
        const stopPromise: Promise<void> = Promise.resolve(channelManager.stop());
        stopPromise.catch(() => {}); // 防止超时后 unhandledRejection
        try {
          await Promise.race([
            stopPromise,
            new Promise<void>((_, reject) => {
              shutdownTimer = setTimeout(() => reject(new Error("channelManager stop timed out")), shutdownTimeoutMs);
              if (shutdownTimer.unref) shutdownTimer.unref();
            }),
          ]);
        } finally {
          if (shutdownTimer) clearTimeout(shutdownTimer);
        }
      }
    } catch (err) {
      process.stderr.write(`[Gateway] Error stopping channel manager: ${err instanceof Error ? err.message : String(err)}\n`);
    }

    // 2. Tear down external MCP servers.
    try {
      await this.mcpClientManager?.disconnectAll();
    } catch (err) {
      process.stderr.write(`[Gateway] Error disconnecting external MCP servers: ${err instanceof Error ? err.message : String(err)}\n`);
    }

    // 3. Tear down MCP gateway.
    try {
      this.mcpGateway?.dispose?.();
    } catch (err) {
      process.stderr.write(`[Gateway] Error disposing MCP gateway: ${err instanceof Error ? err.message : String(err)}\n`);
    }

    // 4. Detach WebSocket transport and stop protocol handler.
    if (this.wsTransport) {
      this.wsTransport.detach();
      this.wsTransport = null;
    }
    try {
      this.protocolHandler?.stop?.();
    } catch (err) {
      process.stderr.write(`[Gateway] Error stopping protocol handler: ${err instanceof Error ? err.message : String(err)}\n`);
    }

    // 5. Close HTTP server.
    if (this.server) {
      await new Promise<void>((resolve) => {
        const server = this.server!;
        const timer = setTimeout(() => {
          process.stdout.write("[Gateway] Force closing server after timeout\n");
          server.closeAllConnections?.();
          resolve();
        }, shutdownTimeoutMs);

        server.close((err) => {
          clearTimeout(timer);
          if (err) {
            process.stderr.write(`[Gateway] Error during close: ${err.message}\n`);
          } else {
            process.stdout.write("[Gateway] All connections closed gracefully\n");
          }
          resolve();
        });
      });
      this.server = null;
    }

    // 5. Clear runtime state.
    this.requestCounts.clear();
  }

  /**
   * Aggregated health across gateway subsystems.
   * Returns a structured report suitable for load balancers and monitoring.
   */
  getAggregatedHealth(): {
    status: "healthy" | "degraded" | "unhealthy";
    subsystems: Record<string, { status: "healthy" | "degraded" | "unhealthy"; details?: unknown }>;
  } {
    const subsystems: Record<string, { status: "healthy" | "degraded" | "unhealthy"; details?: unknown }> = {};

    // HTTP server
    subsystems.http = {
      status: this.server && this.server.listening ? "healthy" : "unhealthy",
    };

    // WebSocket transport
    subsystems.websocket = {
      status: this.wsTransport ? "healthy" : "degraded",
      details: { connectedCount: this.wsTransport?.getConnectedCount() ?? 0 },
    };

    // Protocol handler
    subsystems.protocol = {
      status: this.protocolHandler ? "healthy" : "unhealthy",
      details: { connectionCount: this.protocolHandler?.getConnectionCount() ?? 0 },
    };

    // Channel manager
    try {
      const channelManager = this.registry.resolveService<{
        getAllStatuses: () => Array<{ type: string; enabled: boolean; connected: boolean }>;
      }>("channelManager");
      const statuses = channelManager?.getAllStatuses?.() ?? [];
      const connected = statuses.filter((s) => s.connected).length;
      const enabled = statuses.filter((s) => s.enabled).length;
      // 渠道「启用未连接」（如等扫码/对端离线）是预期运行态，不应判 unhealthy：
      // 503 会导致 Docker healthcheck/负载均衡摘除整个进程，而渠道可独立重连。
      // 只有 HTTP/protocol 等进程级故障才值得 503。部分或全部未连接 → degraded。
      subsystems.channels = {
        status: enabled === 0 ? "healthy" : connected === enabled ? "healthy" : "degraded",
        details: { enabled, connected, channels: statuses },
      };
    } catch {
      subsystems.channels = { status: "degraded", details: "channelManager not registered" };
    }

    // MCP gateway
    subsystems.mcp = {
      status: this.config.enableMCP ? (this.mcpGateway ? "healthy" : "degraded") : "healthy",
    };

    // Auth provider
    subsystems.auth = {
      status: this.config.jwtSecret ? "healthy" : "degraded",
      details: { configured: !!this.config.jwtSecret },
    };

    const values = Object.values(subsystems);
    if (values.some((v) => v.status === "unhealthy")) {
      return { status: "unhealthy", subsystems };
    }
    if (values.some((v) => v.status === "degraded")) {
      return { status: "degraded", subsystems };
    }
    return { status: "healthy", subsystems };
  }

  private setupMiddleware(): void {
    this.app.use(cors({ origin: this.config.corsOrigins, credentials: true }));
    // ★ 2026-12-23 审计：webhook 签名（Feishu/Slack/WhatsApp）校验的是原始 HTTP 字节，
    //   必须在 body-parser 的 verify 回调里捕获 rawBody；否则退回 JSON.stringify(req.body)
    //   会因空白/键序/转义差异导致合法签名被误判为伪造。
    this.app.use(express.text({ type: ["text/xml", "application/xml"], limit: "10mb" }));
    this.app.use(express.json({
      limit: "10mb",
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: string }).rawBody = buf.toString("utf8");
      },
    }));
    this.app.use(express.urlencoded({ extended: true }));

    // Handle JSON parse errors gracefully
    this.app.use((err: any, _req: Request, res: Response, next: NextFunction): void => {
      if (err.type === "entity.parse.failed" || err instanceof SyntaxError) {
        res.status(400).json({ error: "Invalid JSON in request body" });
        return;
      }
      next(err);
    });

    this.app.use(this.requestLogger.bind(this));
    this.app.use(this.rateLimiter.bind(this));
    this.app.use(this.authProvider.authenticate.bind(this.authProvider));

    // 安全：/metrics 端点移到认证中间件之后，避免公开暴露 Prometheus 指标
    // （含请求延迟、错误率、内部服务名、连接数等侦察信息）。
    this.app.get("/metrics", (_req: Request, res: Response) => {
      const observability = this.registry.resolveService<Observability>("observability");
      if (!observability) {
        res.status(503).set("Content-Type", "text/plain").send("observability service unavailable");
        return;
      }
      let output = observability.exportPrometheus();
      // Merge agent-layer metrics if available
      const agentObs = this.registry.resolveService<{ exportMetrics: () => string }>("agentObservability");
      if (agentObs) {
        output += "\n" + agentObs.exportMetrics();
      }
      res.status(200).set("Content-Type", "text/plain; version=0.0.4; charset=utf-8").send(output);
    });
  }

  private rateLimiter(req: Request, res: Response, next: NextFunction): void {
    // Bypass rate limiting for health checks — they must always respond
    const healthPaths = ["/healthz", "/live", "/readyz", "/ready", "/health", "/api/health"];
    if (healthPaths.includes(req.path)) {
      next();
      return;
    }

    const key = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();

    this.cleanupRateLimitEntries(now);

    const entry = this.requestCounts.get(key);

    if (!entry || now > entry.resetAt) {
      // Map 达到上限时淘汰最旧的 entry，防止无界增长
      if (this.requestCounts.size >= this.requestCountsMaxSize) {
        const oldestKey = this.requestCounts.keys().next().value;
        if (oldestKey !== undefined) {
          this.requestCounts.delete(oldestKey);
        }
      }
      this.requestCounts.set(key, { count: 1, resetAt: now + this.config.rateLimitWindow });
      next();
      return;
    }

    if (entry.count >= this.config.rateLimitMax) {
      res.status(429).json({ error: "Too Many Requests", retryAfter: Math.ceil((entry.resetAt - now) / 1000) });
      return;
    }

    entry.count++;
    next();
  }

  private cleanupRateLimitEntries(now: number): void {
    for (const [key, entry] of this.requestCounts) {
      if (now > entry.resetAt) {
        this.requestCounts.delete(key);
      }
    }
  }

  private registerWSMethodHandlers(): void {
    this.protocolHandler.registerMethod("health", async () => {
      return { status: "ok", timestamp: new Date().toISOString() };
    });

    this.protocolHandler.registerMethod("status", async () => {
      return {
        uptime: process.uptime(),
        wsConnections: this.wsTransport?.getConnectedCount() ?? 0,
        protocolConnections: this.protocolHandler.getConnectionCount(),
        memory: process.memoryUsage(),
      };
    });

    this.protocolHandler.registerMethod("channels.list", async () => {
      const channelManager = this.registry.resolveService<{
        getAllStatuses(): Array<{ type: string; enabled: boolean; connected: boolean }>;
      }>("channelManager");
      if (!channelManager) return { channels: [] };
      return { channels: channelManager.getAllStatuses() };
    });

    this.protocolHandler.registerMethod("channels.status", async () => {
      const channelManager = this.registry.resolveService<{
        getAllStatuses(): Array<{ type: string; enabled: boolean; connected: boolean }>;
      }>("channelManager");
      if (!channelManager) return { channels: [] };
      return { channels: channelManager.getAllStatuses() };
    });

    this.protocolHandler.registerMethod("config.get", async (params) => {
      const key = params.key as string | undefined;
      return { key: key ?? "*", value: "config retrieval via WebSocket" };
    });

    this.protocolHandler.registerMethod("sessions.list", async () => {
      const sessionManager = this.registry.resolveService<{
        listSessions(): Array<{ id: string; status: string; createdAt: Date }>;
      }>("sessionManager");
      if (!sessionManager) return { sessions: [] };
      return { sessions: sessionManager.listSessions() };
    });

    this.protocolHandler.registerMethod("plugins.list", async () => {
      const pluginSystem = this.registry.resolveService<{
        listPlugins(): Array<{ id: string; name: string; enabled: boolean }>;
      }>("pluginSystem");
      if (!pluginSystem) return { plugins: [] };
      return { plugins: pluginSystem.listPlugins() };
    });

    this.protocolHandler.registerMethod("cron.list", async () => {
      const scheduleManager = this.registry.resolveService<{
        listTasks(): Array<{ id: string; name: string; enabled: boolean; cronExpression: string }>;
      }>("scheduleManager");
      if (!scheduleManager) return { tasks: [] };
      return { tasks: scheduleManager.listTasks() };
    });

    this.protocolHandler.registerMethod("agent", async (params, client) => {
      const agentExecutor = this.registry.resolveService<{
        chat(message: string, context?: Record<string, unknown>): Promise<{ reply: string }>;
      }>("agentModelExecutor");
      if (!agentExecutor) {
        throw new Error("Agent executor not available");
      }
      const message = params.message as string;
      if (!message || typeof message !== "string") {
        throw new Error("message parameter is required");
      }
      const ctx: Record<string, unknown> = {};
      if (params.sessionId) ctx.sessionId = params.sessionId;
      // ★ R28：WS `agent` 入口补齐后台结果回投（R27 只修了 HTTP/SSE）。
      // 与 web/SSE 共用 drainChatInput 单一真相：先取走后台子代理/进程结果
      // 前置到消息，再用 delegateEngine.withSession 包住 chat 让后台回投到正确父会话。
      const sessionId = String(params.sessionId || "web-ui");
      ctx.sessionId = sessionId;
      const drained = drainChatInput(this.registry, sessionId, message);
      const run = () => agentExecutor.chat(drained.input, ctx);
      const result = await (drained.withSession
        ? drained.withSession(sessionId, run)
        : run());
      return { response: result.reply };
    });

    this.protocolHandler.registerMethod("message.send", async (params) => {
      const channelManager = this.registry.resolveService<{
        sendMessage(channelType: string, target: string, text: string): Promise<unknown>;
      }>("channelManager");
      if (!channelManager) {
        throw new Error("Channel manager not available");
      }
      const { channel, target, text } = params as { channel: string; target: string; text: string };
      if (!channel || !target || !text) {
        throw new Error("channel, target, and text are required");
      }
      const result = await channelManager.sendMessage(channel, target, text);
      // delivered 必须反映 ChannelSendResult.success——原实现恒为 true，
      // 渠道适配器下线/发送失败时 WS 客户端会把失败当成功（GW-MSG-1）。
      const delivered = !(result && typeof result === "object" && (result as { success?: boolean }).success === false);
      return { delivered, result };
    });
  }

  private setupRoutes(): void {
    // ── Health Probes (K8s-compatible, public, no auth required) ──

    // Liveness: process is alive (minimal check)
    this.app.get("/healthz", (_req: Request, res: Response) => {
      res.status(200).set("Content-Type", "text/plain").send("ok");
    });

    this.app.get("/live", (_req: Request, res: Response) => {
      res.status(200).json({ status: "alive", uptime: process.uptime() });
    });

    // Readiness: all critical services are healthy
    this.app.get("/readyz", (_req: Request, res: Response) => {
      const serviceInfos = this.registry.getAllServiceInfos?.() || [];
      const unhealthy = serviceInfos.filter((info: { status: string }) => info.status === "error");
      if (unhealthy.length > 0) {
        res.status(503).json({
          status: "not_ready",
          unhealthy: unhealthy.map((s: { name: string }) => s.name),
        });
      } else {
        res.status(200).set("Content-Type", "text/plain").send("ready");
      }
    });

    this.app.get("/ready", (_req: Request, res: Response) => {
      const serviceInfos = this.registry.getAllServiceInfos?.() || [];
      const unhealthyServices = serviceInfos.filter(
        (info: { status: string }) => info.status === "error"
      );
      if (unhealthyServices.length > 0) {
        res.status(503).json({ status: "not ready", unhealthyServices: unhealthyServices.map((s: { name: string }) => s.name) });
      } else {
        res.json({ status: "ready", services: serviceInfos.length });
      }
    });

    // Detailed health with version + metrics + subsystem aggregation
    this.app.get("/health", (_req: Request, res: Response) => {
      const serviceInfos = this.registry.getAllServiceInfos?.() || [];
      const unhealthy = serviceInfos.filter((info: { status: string }) => info.status === "error");
      const memUsage = process.memoryUsage();
      const observability = this.registry.resolveService<Observability>("observability");
      const healthReport = observability?.getHealthReport();
      const aggregated = this.getAggregatedHealth();
      // P8：配置降级可见（健康端点只暴露 degraded/reason，完整状态走鉴权路由）
      const configStatus = this.registry.resolveService<{ getStatus?: () => { degraded?: boolean; reason?: string } }>("config")?.getStatus?.();
      const degraded = configStatus?.degraded === true;
      // 配置降级不掩盖真正的 unhealthy；其余情况降级优先于 aggregated.status
      const overallStatus = aggregated.status === "unhealthy"
        ? "unhealthy"
        : degraded || unhealthy.length > 0
          ? "degraded"
          : aggregated.status;
      res.status(aggregated.status === "unhealthy" ? 503 : 200).json({
        status: overallStatus,
        version: (globalThis as Record<string, unknown>).__EVOCLAW_VERSION__ ?? process.env.npm_package_version ?? "0.0.0",
        uptime: process.uptime(),
        timestamp: new Date().toISOString(),
        node: process.version,
        platform: process.platform,
        memory: {
          rss: Math.round(memUsage.rss / 1024 / 1024) + "MB",
          heapUsed: Math.round(memUsage.heapUsed / 1024 / 1024) + "MB",
          heapTotal: Math.round(memUsage.heapTotal / 1024 / 1024) + "MB",
        },
        services: {
          total: serviceInfos.length,
          healthy: serviceInfos.length - unhealthy.length,
          unhealthy: unhealthy.map((s: { name: string }) => s.name),
        },
        subsystems: aggregated.subsystems,
        metrics: healthReport?.metrics,
        config: { degraded, reason: configStatus?.reason },
      });
    });

    // Full health report from Observability (P50/P90/P99, error rate, component status)
    this.app.get("/health/report", (_req: Request, res: Response) => {
      const observability = this.registry.resolveService<Observability>("observability");
      if (!observability) {
        res.status(503).json({ error: "observability service unavailable" });
        return;
      }
      res.json(observability.getHealthReport());
    });

    // ── Auth endpoints (public, no JWT required) ───────────────────
    // Simple username/password login. Credentials come from env (with safe
    // defaults so local dev works out of the box). In production, set
    // EVOCLAW_ADMIN_USER and EVOCLAW_ADMIN_PASSWORD.
    this.app.post("/api/auth/login", (req: Request, res: Response) => {
      const { username, password } = (req.body ?? {}) as { username?: string; password?: string };
      if (!username || !password) {
        res.status(400).json({ error: "Username and password are required" });
        return;
      }
      const expectedUser = process.env.EVOCLAW_ADMIN_USER || (process.env.NODE_ENV === "production" ? "" : "admin");
      const expectedPass = process.env.EVOCLAW_ADMIN_PASSWORD || (process.env.NODE_ENV === "production" ? "" : "admin");
      if (!expectedUser || !expectedPass) {
        res.status(403).json({ error: "Login disabled: admin credentials not configured. Set EVOCLAW_ADMIN_USER and EVOCLAW_ADMIN_PASSWORD environment variables." });
        return;
      }
      // Constant-time comparison for both username and password to avoid timing leaks
      // 安全：限制凭证长度，防止超长输入导致 Buffer.alloc OOM
      const MAX_CRED_LEN = 4096;
      if (String(username).length > MAX_CRED_LEN || String(password).length > MAX_CRED_LEN) {
        res.status(400).json({ error: "Credential too long" });
        return;
      }
      const userBuf = Buffer.from(String(username));
      const expectedUserBuf = Buffer.from(String(expectedUser));
      const maxUserLen = Math.max(userBuf.length, expectedUserBuf.length);
      const paddedUser = Buffer.alloc(maxUserLen);
      const paddedExpectedUser = Buffer.alloc(maxUserLen);
      userBuf.copy(paddedUser, maxUserLen - userBuf.length);
      expectedUserBuf.copy(paddedExpectedUser, maxUserLen - expectedUserBuf.length);
      const userMatch = crypto.timingSafeEqual(paddedUser, paddedExpectedUser);
      const passBuf = Buffer.from(String(password));
      const expectedBuf = Buffer.from(String(expectedPass));
      const maxLen = Math.max(passBuf.length, expectedBuf.length);
      const paddedPass = Buffer.alloc(maxLen);
      const paddedExpected = Buffer.alloc(maxLen);
      passBuf.copy(paddedPass, maxLen - passBuf.length);
      expectedBuf.copy(paddedExpected, maxLen - expectedBuf.length);
      const passMatch = crypto.timingSafeEqual(paddedPass, paddedExpected);
      if (!userMatch || !passMatch) {
        res.status(401).json({ error: "Invalid credentials" });
        return;
      }
      const token = this.authProvider.generateToken(username, ["admin", "user"]);
      res.json({ token, user: { id: username, roles: ["admin", "user"] } });
    });

    this.app.post("/api/auth/register", (_req: Request, res: Response) => {
      // EvoClaw runs in single-tenant mode by default. Registration is
      // disabled; point users to the admin user configured in .env.
      res.status(403).json({ error: "Registration is disabled; contact your admin" });
    });

    this.app.post("/api/auth/refresh", (req: Request, res: Response) => {
      const body = (req.body ?? {}) as { token?: unknown };
      const token = typeof body.token === "string" ? body.token : undefined;
      if (!token) {
        res.status(400).json({ error: "token is required" });
        return;
      }
      try {
        const decoded = this.authProvider.verifyToken(token);
        if (decoded.type !== "refresh") {
          res.status(401).json({ error: "Not a refresh token" });
          return;
        }
        // 兼容旧的 refresh token（不带 roles）：缺失时回退为 ["user"]。
        const roles = Array.isArray(decoded.roles) && decoded.roles.length > 0 ? decoded.roles : ["user"];
        const fresh = this.authProvider.generateToken(decoded.userId, roles);
        res.json({ token: fresh });
      } catch {
        res.status(401).json({ error: "Invalid or expired token" });
      }
    });

    // GET /api/channels — list all registered channels
    this.app.get("/api/channels", (_req: Request, res: Response) => {
      const channelMgr = this.registry.resolveService<ChannelManager>("channelManager");
      if (!channelMgr) {
        res.status(503).json({ error: "channelManager not available" });
        return;
      }
      try {
        const statuses = channelMgr.getAllStatuses?.() || {};
        const active = channelMgr.getActiveChannels?.() || [];
        res.json({ channels: statuses, activeChannels: active, count: Object.keys(statuses).length });
      } catch {
        res.json({ channels: [], count: 0 });
      }
    });

    this.app.get("/api/health", (_req: Request, res: Response) => {
      const serviceInfos = this.registry.getAllServiceInfos?.() || [];
      // 附 observability 指标快照，供 WebUI 使用分析页 HTTP 卡片消费
      let metrics: unknown;
      try {
        const obs = this.registry.resolveService<{ getHealthReport?: () => { metrics?: unknown } }>("observability");
        metrics = obs?.getHealthReport?.().metrics;
      } catch { /* 指标快照失败不影响健康检查本身 */ }
      res.json({
        status: "ok",
        version: (globalThis as Record<string, unknown>).__EVOCLAW_VERSION__ ?? "unknown",
        uptime: process.uptime(),
        timestamp: new Date().toISOString(),
        serviceCount: serviceInfos.length,
        // 前端 HealthInfo / Dashboard 期望 nodeVersion 和 platform 字段
        nodeVersion: process.versions.node,
        platform: process.platform,
        ...(metrics ? { metrics } : {}),
      });
    });

    this.app.get("/api/config/avatars", (req: Request, res: Response) => {
      // P1-1 Bot Mode：支持 ?agentId=<id> 查询某 agent 的专属头像
      const agentId = req.query.agentId as string | undefined;
      if (agentId) {
        const byAgent = this.avatarConfig.botByAgent?.[agentId];
        res.json({ agentId, avatar: byAgent ?? null, fallback: byAgent ? null : this.avatarConfig.bot });
        return;
      }
      res.json({ avatars: this.avatarConfig });
    });

    // GET /api/config — general configuration info
    this.app.get("/api/config", (_req: Request, res: Response) => {
      // persona 数据实际存储在 ConfigManager (注册名 "config") 的 "persona" 键下
      const configManager = this.registry.resolveService<{ get?(key: string): unknown }>("config");
      const personaRaw = configManager?.get ? configManager.get("persona") : undefined;
      const persona = (personaRaw && typeof personaRaw === "object") ? personaRaw as { name?: string; masterTerm?: string } : undefined;
      const featureFlags = this.registry.resolveService<{ getAll?(): Record<string, unknown> }>("featureFlagStore");
      res.json({
        version: (globalThis as Record<string, unknown>).__EVOCLAW_VERSION__ ?? "unknown",
        persona: persona ? { name: persona.name, masterTerm: persona.masterTerm } : null,
        features: featureFlags?.getAll?.() ?? {},
        avatars: this.avatarConfig,
      });
    });

    // GET /api/config/status — P8 配置加载/降级状态（完整版，需鉴权）
    this.app.get("/api/config/status", (_req: Request, res: Response) => {
      const configManager = this.registry.resolveService<{ getStatus?(): unknown }>("config");
      if (!configManager?.getStatus) {
        res.status(503).json({ error: "config manager unavailable" });
        return;
      }
      res.json(configManager.getStatus());
    });

    this.app.put("/api/config/avatars", (req: Request, res: Response) => {
      try {
        const body = (req.body || {}) as {
          avatars?: {
            user?: string; bot?: string; userNickname?: string; botNickname?: string;
            /** P1-1 Bot Mode：agentId → 头像 URL 映射 */
            botByAgent?: Record<string, string>;
          };
        };
        if (body.avatars && typeof body.avatars === "object") {
          // 过滤原型污染危险键 + 值类型校验（仅接受 string 值）
          const safe: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(body.avatars)) {
            if (k !== "__proto__" && k !== "constructor" && k !== "prototype" && typeof v === "string") {
              safe[k] = v;
            }
          }
          // botByAgent 单独处理：只接受 agentId → string 映射（过滤原型污染键），与现有映射合并
          const rawByAgent = body.avatars.botByAgent;
          delete safe.botByAgent; // string 值校验已将其排除，此处显式确保不参与后续 spread
          if (rawByAgent && typeof rawByAgent === "object") {
            const byAgent: Record<string, string> = {};
            for (const [k, v] of Object.entries(rawByAgent)) {
              if (k !== "__proto__" && k !== "constructor" && k !== "prototype" && typeof v === "string") {
                byAgent[k] = v;
              }
            }
            this.avatarConfig = { ...this.avatarConfig, ...safe, botByAgent: { ...this.avatarConfig.botByAgent, ...byAgent } };
          } else {
            this.avatarConfig = { ...this.avatarConfig, ...safe };
          }
        }
        res.json({ avatars: this.avatarConfig });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    if (this.config.enableREST) {
      this.protocolAdapter.mountREST(this.app);
    }

    this.setupApprovalRoutes();

    this.setupA2ARoutes();

    // ── New feature endpoints registered before the 404 catch-all ─────
    this.setupTracingRoutes();
    this.setupEvalsRoutes();
    this.setupExecutionRoutes();
    this.setupMemoryRoutes();
    this.setupTokenUsageRoutes();
    this.setupInstallPolicyRoutes();
    this.setupTranscriptRedactorRoutes();
    this.setupMCPScannerRoutes();
    this.setupWebhookRoutes();
    this.setupUpdateRoutes();

    // ── Agent Capabilities API (v0.19.0+) ──

    // Guardrails stats
    this.app.get("/api/guardrails/stats", async (_req: any, res: any) => {
      try {
        const executor = this.registry.resolveService("agentModelExecutor") as any;
        if (!executor) { res.status(503).json({ error: "agentModelExecutor not available" }); return; }
        const status = executor.getGuardrailsStatus?.();
        res.json(status || { enabled: false });
      } catch { res.json({ enabled: false }); }
    });

    // Guardrails config & rules
    this.app.get("/api/guardrails/config", async (_req: any, res: any) => {
      try {
        const executor = this.registry.resolveService("agentModelExecutor") as any;
        if (!executor?.guardrailsManager) { res.status(503).json({ error: "guardrailsManager not available" }); return; }
        const config = executor.guardrailsManager.getConfig();
        const rules = {
          input: (config.inputRules || []).map((r: any) => ({
            id: r.id, severity: r.severity, action: r.action, description: r.description,
          })),
          output: (config.outputRules || []).map((r: any) => ({
            id: r.id, severity: r.severity, action: r.action, description: r.description,
          })),
          tool: (config.toolRules || []).map((r: any) => ({
            id: r.id, severity: r.severity, action: r.action, description: r.description,
            toolPattern: r.toolPattern.source,
          })),
        };
        res.json({
          enabled: config.enabled,
          inputEnabled: config.inputEnabled,
          outputEnabled: config.outputEnabled,
          toolEnabled: config.toolEnabled,
          defaultSeverity: config.defaultSeverity,
          rules,
        });
      } catch { res.json({ enabled: false }); }
    });

    // Guardrails test — check content against all rules
    this.app.post("/api/guardrails/test", async (req: any, res: any) => {
      try {
        const { content, layer } = req.body || {};
        if (!content) { res.status(400).json({ error: "content is required" }); return; }
        const executor = this.registry.resolveService("agentModelExecutor") as any;
        if (!executor?.guardrailsManager) { res.status(503).json({ error: "guardrailsManager not available" }); return; }
        const gm = executor.guardrailsManager;
        let result: any;
        if (layer === "output") {
          result = gm.checkOutput(content);
        } else if (layer === "tool") {
          // Use a tool name that matches common toolPatterns (shell/exec/command)
          // so the guardrail rules can actually inspect the content
          result = gm.checkToolCall("shell_exec", { command: content, input: content });
        } else {
          result = gm.checkInput(content);
        }
        res.json({ result, layer: layer || "input" });
      } catch (err) { this.handleError(res, err); }
    });

    // Guardrails toggle layer
    this.app.post("/api/guardrails/toggle", async (req: any, res: any) => {
      try {
        const { layer, enabled } = req.body || {};
        const executor = this.registry.resolveService("agentModelExecutor") as any;
        if (!executor?.guardrailsManager) { res.status(503).json({ error: "guardrailsManager not available" }); return; }
        const config = executor.guardrailsManager.getConfig();
        if (layer === "input") config.inputEnabled = enabled;
        else if (layer === "output") config.outputEnabled = enabled;
        else if (layer === "tool") config.toolEnabled = enabled;
        else if (layer === "all") { config.enabled = enabled; }
        res.json({ success: true, layer, enabled });
      } catch (err) { this.handleError(res, err); }
    });

    // Guardrails reset stats
    this.app.post("/api/guardrails/reset-stats", async (_req: any, res: any) => {
      try {
        const executor = this.registry.resolveService("agentModelExecutor") as any;
        if (!executor?.guardrailsManager) { res.status(503).json({ error: "guardrailsManager not available" }); return; }
        executor.guardrailsManager.resetStats();
        res.json({ success: true });
      } catch (err) { this.handleError(res, err); }
    });

    // Prompt Cache stats
    this.app.get("/api/prompt-cache/stats", async (_req: any, res: any) => {
      try {
        const executor = this.registry.resolveService("agentModelExecutor") as any;
        if (!executor) { res.status(503).json({ error: "agentModelExecutor not available" }); return; }
        const stats = executor.getPromptCacheStats?.();
        res.json(stats || { enabled: false });
      } catch { res.json({ enabled: false }); }
    });

    // ACP Agents
    this.app.get("/api/acp/agents", async (_req: any, res: any) => {
      try {
        const executor = this.registry.resolveService("agentModelExecutor") as any;
        if (!executor) { res.status(503).json({ error: "agentModelExecutor not available" }); return; }
        const agents = executor.getACPAgents?.();
        res.json(agents || []);
      } catch { res.json([]); }
    });

    // Observability traces
    this.app.get("/api/observability/traces", async (_req: any, res: any) => {
      try {
        const executor = this.registry.resolveService("agentModelExecutor") as any;
        if (!executor) { res.status(503).json({ error: "agentModelExecutor not available" }); return; }
        const observability = executor.getAgentObservability?.();
        if (observability && typeof observability.getRecentTraces === "function") {
          res.json(observability.getRecentTraces(100));
          return;
        }
        const traces = executor.getObservabilityTraces?.();
        res.json(traces || []);
      } catch { res.json([]); }
    });

    // Steer - inject real-time instruction
    this.app.post("/api/steer", async (req: any, res: any) => {
      try {
        const { sessionId, instruction, priority } = req.body || {};
        if (!sessionId || !instruction) {
          res.status(400).json({ error: "sessionId and instruction are required" });
          return;
        }
        const executor = this.registry.resolveService("agentModelExecutor") as any;
        if (!executor) { res.status(503).json({ error: "Agent not available" }); return; }
        const result = executor.steer?.(sessionId, instruction, priority);
        res.json(result || { accepted: false, message: "Steer not available" });
      } catch (err) {
        this.handleError(res, err);
      }
    });

    // Steer - get active instructions for a session
    this.app.get("/api/steer/instructions", async (req: any, res: any) => {
      try {
        const executor = this.registry.resolveService("agentModelExecutor") as any;
        if (!executor) { res.status(503).json({ error: "agentModelExecutor not available" }); return; }
        const steerManager = executor.getSteerManager?.();
        if (!steerManager) { res.status(503).json({ error: "steerManager not available" }); return; }
        const sessionId = req.query.sessionId as string | undefined;
        const instructions = sessionId
          ? steerManager.getInstructions?.(sessionId) || []
          : steerManager.getAllInstructions?.() || [];
        res.json({ instructions });
      } catch { res.json({ instructions: [] }); }
    });

    // Version info
    this.app.get("/api/version", async (_req: any, res: any) => {
      try {
        const pkg = this.registry.resolveService("packageJson") as Record<string, unknown> | null;
        const version = pkg?.version || "unknown";
        res.json({ version, name: pkg?.name || "evoclaw" });
      } catch {
        res.json({ version: "unknown", name: "evoclaw" });
      }
    });

    // Voice (local speech recognition) configuration & status
    this.app.get("/api/voice", async (_req: any, res: any) => {
      try {
        const voice = this.registry.resolveService<VoiceService>("voiceService");
        if (!voice) { res.status(503).json({ error: "Voice service unavailable" }); return; }
        res.json({ config: voice.getConfig(), status: voice.getStatus() });
      } catch (err) {
        this.handleError(res, err);
      }
    });

    this.app.put("/api/voice", async (req: any, res: any) => {
      try {
        const voice = this.registry.resolveService<VoiceService>("voiceService");
        if (!voice) { res.status(503).json({ error: "Voice service unavailable" }); return; }
        const result = await voice.updateConfig(req.body || {});
        res.json({ status: result });
      } catch (err) {
        this.handleError(res, err);
      }
    });

    this.app.post("/api/voice/verify", async (_req: any, res: any) => {
      try {
        const voice = this.registry.resolveService<VoiceService>("voiceService");
        if (!voice) { res.status(503).json({ error: "Voice service unavailable" }); return; }
        const result = await voice.verify();
        res.json(result);
      } catch (err) {
        this.handleError(res, err);
      }
    });

    this.app.post("/api/voice/toggle", async (req: any, res: any) => {
      try {
        const voice = this.registry.resolveService<VoiceService>("voiceService");
        if (!voice) { res.status(503).json({ error: "Voice service unavailable" }); return; }
        const { enabled } = req.body || {};
        if (typeof enabled !== "boolean") {
          res.status(400).json({ error: "enabled boolean is required" }); return;
        }
        const result = await voice.toggle(enabled);
        res.json({ status: result });
      } catch (err) {
        this.handleError(res, err);
      }
    });

    this.app.post("/api/voice/reset", async (_req: any, res: any) => {
      try {
        const voice = this.registry.resolveService<VoiceService>("voiceService");
        if (!voice) { res.status(503).json({ error: "Voice service unavailable" }); return; }
        const result = await voice.reset();
        res.json({ status: result });
      } catch (err) {
        this.handleError(res, err);
      }
    });

    // ── P2-1 语音输出侧：流式 TTS + barge-in 打断 ─────────────────────────
    // TTS 播放会话注册到 TTSPlaybackRegistry；barge-in 按 sessionId 取消该流

    // POST /api/voice/tts — 把文本合成音频，SSE 推 audio chunk 事件
    // 事件类型: tts_start / tts_chunk / tts_degraded / done / error
    this.app.post("/api/voice/tts", async (req: any, res: any) => {
      const body = (req.body || {}) as { text?: string; sessionId?: string };
      const text = (body.text ?? "").trim();
      if (!text) {
        res.status(400).json({ error: "text is required" });
        return;
      }
      const sessionId = body.sessionId || `tts-${Date.now()}`;

      // 惰性获取/创建 provider + 会话注册表（避免构造期缺 env 时崩溃，缺 key 自动降级静音）
      let ttsProvider = this.registry.resolveService<VoiceStreamProvider>("ttsProvider");
      let ttsRegistry = this.registry.resolveService<TTSPlaybackRegistry>("ttsPlaybackRegistry");
      if (!ttsProvider || !ttsRegistry) {
        ttsProvider = ttsProvider ?? createDefaultTTSProvider(process.env);
        ttsRegistry = ttsRegistry ?? new TTSPlaybackRegistry();
        try { this.registry.registerService("ttsProvider", ttsProvider); } catch { /* 已注册则忽略 */ }
        try { this.registry.registerService("ttsPlaybackRegistry", ttsRegistry); } catch { /* 已注册则忽略 */ }
      }

      // 若该 session 已有活动 TTS 流（前端未先 barge-in），先取消旧流避免叠音
      if (ttsRegistry.has(sessionId)) ttsRegistry.cancel(sessionId);
      const controller = ttsRegistry.register(sessionId);

      // SSE 响应头（复用 /api/mcp/stream 的 SSE 惯例）
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();
      const sendEvent = (event: string, data: Record<string, unknown>) => {
        try {
          res.write(`event: ${event}\n`);
          res.write(`data: ${JSON.stringify(data)}\n\n`);
        } catch { /* 连接已断开 */ }
      };

      sendEvent("tts_start", { sessionId, provider: ttsProvider.name, degraded: !ttsProvider.isAvailable() });
      try {
        for await (const chunk of ttsProvider.synthesize(text, { signal: controller.signal })) {
          if (controller.signal.aborted) break;
          sendEvent(chunk.degraded ? "tts_degraded" : "tts_chunk", {
            audio: chunk.audio,
            sampleRate: chunk.sampleRate,
            textFragment: chunk.textFragment,
            degraded: chunk.degraded,
          });
        }
        ttsRegistry.complete(sessionId);
        sendEvent("done", { sessionId });
      } catch (err) {
        ttsRegistry.complete(sessionId);
        const aborted = controller.signal.aborted;
        sendEvent("error", {
          sessionId,
          aborted,
          message: aborted ? "barge-in" : (err instanceof Error ? err.message : String(err)),
        });
      } finally {
        try { res.end(); } catch { /* 已关闭 */ }
      }
    });

    // POST /api/voice/barge-in — 用户开口打断正在播的 TTS 流
    // 前端检测到用户说话（VAD / Web Speech interim）即调用，按 sessionId 取消对应流
    this.app.post("/api/voice/barge-in", (req: any, res: any) => {
      const body = (req.body || {}) as { sessionId?: string; all?: boolean };
      let ttsRegistry = this.registry.resolveService<TTSPlaybackRegistry>("ttsPlaybackRegistry");
      if (!ttsRegistry) {
        ttsRegistry = new TTSPlaybackRegistry();
        try { this.registry.registerService("ttsPlaybackRegistry", ttsRegistry); } catch { /* 已注册则忽略 */ }
      }
      if (body.all) {
        const cancelled = ttsRegistry.cancelAll();
        res.json({ cancelled });
        return;
      }
      if (!body.sessionId) {
        res.status(400).json({ error: "sessionId (or all=true) is required" });
        return;
      }
      const cancelled = ttsRegistry.cancel(body.sessionId);
      res.json({ cancelled });
    });

    // Workboard
    this.app.get("/api/workboard", async (_req: any, res: any) => {
      try {
        const executor = this.registry.resolveService("agentModelExecutor") as any;
        if (!executor) { res.status(503).json({ error: "agentModelExecutor not available" }); return; }
        const board = executor.getWorkboard?.();
        if (!board) { res.status(503).json({ error: "workboard not available" }); return; }
        res.json({ tasks: board.getBoardView(), stats: board.getStats() });
      } catch { res.json({ tasks: {}, stats: null }); }
    });

    this.app.post("/api/workboard/tasks", async (req: any, res: any) => {
      try {
        const executor = this.registry.resolveService("agentModelExecutor") as any;
        if (!executor) { res.status(503).json({ error: "Agent not available" }); return; }
        const board = executor.getWorkboard?.();
        if (!board) { res.status(503).json({ error: "Workboard not available" }); return; }
        const task = board.createTask(req.body);
        res.json(task);
      } catch (err) {
        this.handleError(res, err);
      }
    });

    // Update task status
    this.app.post("/api/workboard/tasks/:id/status", async (req: any, res: any) => {
      try {
        const { id } = req.params;
        const { status } = req.body || {};
        const executor = this.registry.resolveService("agentModelExecutor") as any;
        if (!executor) { res.status(503).json({ error: "Agent not available" }); return; }
        const board = executor.getWorkboard?.();
        if (!board) { res.status(503).json({ error: "Workboard not available" }); return; }
        // ★ 审计 2026-12-24：Workboard 只有 updateTask(id, updates)，没有 updateTaskStatus
        // ——旧实现 `board.updateTaskStatus?.()` 的可选链把拼写错吞掉，恒 404，
        // 看板拖拽改状态整体不可用。
        const task = typeof status === "string" ? board.updateTask?.(id, { status }) : null;
        if (!task) { res.status(404).json({ error: "Task not found" }); return; }
        res.json(task);
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // Delete task
    this.app.delete("/api/workboard/tasks/:id", async (req: any, res: any) => {
      try {
        const { id } = req.params;
        const executor = this.registry.resolveService("agentModelExecutor") as any;
        if (!executor) { res.status(503).json({ error: "Agent not available" }); return; }
        const board = executor.getWorkboard?.();
        if (!board) { res.status(503).json({ error: "Workboard not available" }); return; }
        board.deleteTask?.(id);
        res.json({ success: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // Memory Dreaming
    this.app.get("/api/memory/dreaming", async (_req: any, res: any) => {
      try {
        const memoryHub = this.registry.resolveService("memoryHub") as any;
        if (!memoryHub) { res.status(503).json({ error: "memoryHub not available" }); return; }
        const diary = memoryHub.getDreamDiary?.();
        const shouldDream = memoryHub.shouldDream?.();
        res.json({ enabled: true, diary, shouldDream });
      } catch { res.json({ enabled: false }); }
    });

    this.app.post("/api/memory/dreaming/trigger", async (req: any, res: any) => {
      try {
        const memoryHub = this.registry.resolveService("memoryHub") as any;
        if (!memoryHub) { res.status(503).json({ error: "Memory not available" }); return; }
        const { phase } = req.body || {};
        const session = await memoryHub.dream?.(phase);
        res.json(session);
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // Computed Status
    this.app.get("/api/computed-status", async (_req: any, res: any) => {
      try {
        const executor = this.registry.resolveService("agentModelExecutor") as any;
        if (!executor) { res.status(503).json({ error: "agentModelExecutor not available" }); return; }
        const engine = executor.getComputedStatus?.();
        if (!engine) { res.status(503).json({ error: "computedStatusEngine not available" }); return; }
        res.json({ sources: engine.getSources() });
      } catch { res.json({ sources: [] }); }
    });

    // MCP JSON-RPC endpoint
    try {
      const { MCPProtocolHandler } = require("./mcp-protocol-handler");
      // Create a toolRegistry that bridges to the agent's registered tools
      const toolRegistry = this.registry ? {
        listTools: () => {
          const tools: Array<{name: string; description: string; inputSchema: Record<string, unknown>}> = [];
          // Access registered tools from the agent executor
          const executor = this.registry.resolveService<any>("agentModelExecutor");
          if (executor?.registeredTools) {
            for (const [name, entry] of executor.registeredTools) {
              tools.push({
                name,
                description: entry.definition?.description || name,
                inputSchema: entry.definition?.parameters || { type: "object", properties: {} },
              });
            }
          }
          return tools;
        },
        executeTool: async (name: string, args: Record<string, unknown>) => {
          const executor = this.registry.resolveService<any>("agentModelExecutor");
          if (!executor?.registeredTools || !executor.registeredTools.has(name)) {
            return { error: `Tool "${name}" not found` };
          }
          try {
            const entry = executor.registeredTools.get(name);
            const result = await entry.handler(args);
            return { result: typeof result === "string" ? result : JSON.stringify(result) };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
          }
        },
      } : undefined;

      this.mcpProtocolHandler = new MCPProtocolHandler({
        serverName: "EvoClaw-Gateway",
        serverVersion: "1.0.0",
        toolRegistry,
        resources: [],
        prompts: [],
      });

      this.app.post("/api/mcp", async (req: Request, res: Response) => {
        if (!this.mcpProtocolHandler) return res.status(503).json({ error: "MCP not available" });
        try {
          const result = await this.mcpProtocolHandler.routeMessage(req.body);
          res.json(result);
        } catch (err) {
          res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        }
      });

    } catch (err) {
      process.stderr.write(`[Gateway] Failed to initialize MCP protocol handler: ${err instanceof Error ? err.message : String(err)}\n`);
    }

    // MCP 流式端点（SSE）— 为长时间运行的工具调用提供进度反馈
    // 事件类型: tool_call_start / tool_progress / tool_result / tool_error / done
    // 客户端断开连接时通过 AbortController 取消工具执行
    // 独立于 MCPProtocolHandler：直接通过 registry 查找工具，
    // 即使 /api/mcp 同步端点初始化失败，流式端点仍可用
    this.app.post("/api/mcp/stream", async (req: Request, res: Response) => {
      const { method, params } = req.body || {};
      if (method !== "tools/call") {
        res.status(400).json({ error: "Only tools/call is supported on /api/mcp/stream" });
        return;
      }

      // 设置 SSE 响应头
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no", // 禁用 nginx 缓冲
      });
      res.flushHeaders?.();

      const callId = `mcp-stream-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
      const abortController = new AbortController();
      const startTime = Date.now();

      // 客户端断开时取消工具执行
      // 注意：必须监听 res 的 close 事件（连接断开），而不是 req 的 close 事件
      // （req close 在请求体接收完毕后立即触发，对 SSE 会误取消工具执行）
      const onClose = () => {
        // 如果响应已正常结束，则忽略 close 事件
        if (res.writableEnded) return;
        abortController.abort();
      };
      res.on("close", onClose);

      const sendEvent = (eventType: string, data: Record<string, unknown>): void => {
        try {
          res.write(`event: ${eventType}\n`);
          res.write(`data: ${JSON.stringify(data)}\n\n`);
        } catch {
          // 连接已断开，忽略写入错误
        }
      };

      // 心跳 interval 在 try 内赋值，在 finally 中清理（声明在外层以便 finally 访问）
      let heartbeat: ReturnType<typeof setInterval> | undefined;

      try {
        const toolName = params?.name as string;
        const toolArgs = (params?.arguments as Record<string, unknown>) || {};

        sendEvent("tool_call_start", {
          callId,
          toolName,
          timestamp: Date.now(),
        });

        // 安全：MCP 黑名单必须与同步路径共用同一集合——stream 是默认 MCP
        // 工具调用路径，此前绕过 MCPProtocolHandler 直接调 handler，使
        // shell_exec / execute_code / file_write 等危险工具在 MCP 通道全网放行。
        // 模块级 import 的静态集合，两条路径共用且不受 SSR 下 require 波动影响。
        if (MCP_BLOCKED_TOOLS.has(toolName)) {
          sendEvent("tool_error", {
            callId,
            error: `Tool "${toolName}" is blocked over MCP for security`,
            timestamp: Date.now(),
          });
          sendEvent("done", { callId, success: false, durationMs: Date.now() - startTime });
          res.end();
          return;
        }

        // 通过 registry 直接查找工具（独立于 MCPProtocolHandler）
        const executor = this.registry.resolveService<any>("agentModelExecutor");
        if (!executor?.registeredTools || !executor.registeredTools.has(toolName)) {
          sendEvent("tool_error", {
            callId,
            error: `Tool "${toolName}" not found`,
            timestamp: Date.now(),
          });
          sendEvent("done", { callId, success: false, durationMs: Date.now() - startTime });
          res.end();
          return;
        }

        const entry = executor.registeredTools.get(toolName);

        // 发送进度心跳（每 5 秒，直到工具完成）
        // 长时间运行的工具（browser/shell/fetch）执行期间无中间事件，
        // 通过心跳让客户端知道调用仍在进行
        heartbeat = setInterval(() => {
          sendEvent("tool_progress", {
            callId,
            toolName,
            elapsedMs: Date.now() - startTime,
            timestamp: Date.now(),
          });
        }, 5000);
        // unref 防止 interval 阻止进程退出
        heartbeat.unref();

        // 包装工具调用以支持取消
        const argsWithSignal = { ...toolArgs, _signal: abortController.signal };
        const toolPromise = entry.handler(argsWithSignal);
        // 防止取消/超时后底层 rejection 成为 unhandledRejection
        toolPromise.catch(() => {});
        const abortPromise = new Promise<never>((_, reject) => {
          abortController.signal.addEventListener("abort", () => {
            reject(new Error("Tool execution cancelled by client"));
          }, { once: true });
        });

        const result = await Promise.race([toolPromise, abortPromise]);

        const resultStr = typeof result === "string" ? result : JSON.stringify(result);
        sendEvent("tool_result", {
          callId,
          toolName,
          result: resultStr,
          timestamp: Date.now(),
        });
        sendEvent("done", {
          callId,
          success: true,
          durationMs: Date.now() - startTime,
        });
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        const cancelled = abortController.signal.aborted;
        sendEvent("tool_error", {
          callId,
          error: errorMsg,
          cancelled,
          timestamp: Date.now(),
        });
        sendEvent("done", {
          callId,
          success: false,
          durationMs: Date.now() - startTime,
        });
      } finally {
        // 所有路径均清理 heartbeat interval，避免泄漏
        if (heartbeat) clearInterval(heartbeat);
        res.off("close", onClose);
        try { res.end(); } catch { /* 已关闭 */ }
      }
    });

    // ── External MCP Server Management ──────────────────────────
    // 管理 EvoClaw 消费的外部 MCP server（如 firecrawl、github 等）

    // GET /api/mcp-external/list — 列出所有外部 MCP server 及其状态
    this.app.get("/api/mcp-external/list", (_req: Request, res: Response) => {
      if (!this.mcpClientManager) {
        res.json({ servers: [], configPath: null });
        return;
      }
      res.json({
        servers: this.mcpClientManager.listServers(),
        configPath: this.mcpClientManager.getConfigPath(),
      });
    });

    // POST /api/mcp-external/add — 添加并连接外部 MCP server
    this.app.post("/api/mcp-external/add", async (req: Request, res: Response) => {
      if (!this.mcpClientManager) {
        res.status(503).json({ error: "MCP client manager not initialized" });
        return;
      }
      const { name, config } = (req.body || {}) as {
        name: string;
        config: {
          type: "stdio" | "sse" | "streamable-http";
          command?: string;
          args?: string[];
          env?: Record<string, string>;
          cwd?: string;
          url?: string;
          headers?: Record<string, string>;
          enabled?: boolean;
          /** P5：OAuth 配置（仅 sse / streamable-http） */
          oauth?: { enabled: boolean; scopes?: string[]; clientId?: string };
        };
      };
      if (!name || !config || !config.type) {
        res.status(400).json({ error: "name and config.type are required" });
        return;
      }
      try {
        const state = await this.mcpClientManager.addServer(name, config);
        res.json({
          success: true,
          name: state.name,
          connected: state.connected,
          toolCount: state.tools.length,
          tools: state.tools.map((t) => t.name),
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // DELETE /api/mcp-external/:name — 移除外部 MCP server
    this.app.delete("/api/mcp-external/:name", async (req: Request, res: Response) => {
      if (!this.mcpClientManager) {
        res.status(503).json({ error: "MCP client manager not initialized" });
        return;
      }
      const { name } = req.params as { name: string };
      const removed = await this.mcpClientManager.removeServer(name);
      res.json({ success: removed });
    });

    // POST /api/mcp-external/:name/reconnect — 重新连接外部 MCP server
    this.app.post("/api/mcp-external/:name/reconnect", async (req: Request, res: Response) => {
      if (!this.mcpClientManager) {
        res.status(503).json({ error: "MCP client manager not initialized" });
        return;
      }
      const { name } = req.params as { name: string };
      try {
        const state = await this.mcpClientManager.reconnectServer(name);
        if (!state) {
          res.status(404).json({ error: `MCP server "${name}" not found in config` });
          return;
        }
        res.json({
          success: true,
          name: state.name,
          connected: state.connected,
          toolCount: state.tools.length,
          tools: state.tools.map((t) => t.name),
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // ── P5 MCP OAuth：状态 / 发起认证 / 注销 ───────────────────
    // token 永远不出现在响应里；status 只含 hasToken/hasRefreshToken 等布尔量。

    const resolveOAuthServer = (
      name: string,
    ): { serverUrl: string; scopes?: string[]; clientId?: string; enabled: boolean } | null => {
      const cfg = this.mcpClientManager?.getServerConfig(name);
      if (!cfg || !cfg.url || cfg.type === "stdio") return null;
      return {
        serverUrl: cfg.url,
        scopes: cfg.oauth?.scopes,
        clientId: cfg.oauth?.clientId,
        enabled: cfg.oauth?.enabled === true,
      };
    };

    // GET /api/mcp-oauth/:server/status
    this.app.get("/api/mcp-oauth/:server/status", (req: Request, res: Response) => {
      if (!this.mcpClientManager || !this.mcpOAuthManager) {
        res.status(503).json({ error: "MCP OAuth manager not initialized" });
        return;
      }
      const { server } = req.params as { server: string };
      const target = resolveOAuthServer(server);
      if (!target) {
        res.status(404).json({ error: `MCP server "${server}" not found or not an HTTP transport with url` });
        return;
      }
      const state = this.mcpOAuthManager.getStatus(target.serverUrl);
      res.json({
        server,
        enabled: target.enabled,
        status: state.status,
        hasToken: state.hasToken,
        hasRefreshToken: state.hasRefreshToken,
        needsRefresh: state.needsRefresh,
        lastError: state.lastError,
      });
    });

    // POST /api/mcp-oauth/:server/authenticate
    // 立即返回授权 URL / device code（202），认证流程在后台继续；
    // 完成后调用方可用 status 查询，或 reconnect 让新 token 生效。
    this.app.post("/api/mcp-oauth/:server/authenticate", async (req: Request, res: Response) => {
      if (!this.mcpClientManager || !this.mcpOAuthManager) {
        res.status(503).json({ error: "MCP OAuth manager not initialized" });
        return;
      }
      const { server } = req.params as { server: string };
      const target = resolveOAuthServer(server);
      if (!target) {
        res.status(404).json({ error: `MCP server "${server}" not found or not an HTTP transport with url` });
        return;
      }
      const body = (req.body || {}) as { deviceCode?: boolean };
      const useDeviceCode = body.deviceCode === true;

      let authorizationUrl: string | undefined;
      let deviceCode:
        | { userCode: string; verificationUri: string; verificationUriComplete?: string }
        | undefined;
      let flowError: string | undefined;

      const oauth = this.mcpOAuthManager;
      const baseOpts = {
        serverUrl: target.serverUrl,
        scope: target.scopes?.join(" "),
        clientId: target.clientId,
      };
      const flow = useDeviceCode
        ? oauth.authenticateDeviceCode({
            ...baseOpts,
            onDeviceCode: (info) => { deviceCode = info; },
          })
        : oauth.authenticate({
            ...baseOpts,
            onAuthorizationUrl: (url) => { authorizationUrl = url; },
          });
      // 后台流程失败只记录，不产生 unhandled rejection
      void flow.catch((err) => {
        flowError = err instanceof Error ? err.message : String(err);
      });

      // 回调在 metadata 发现 / device code 请求之后触发，最多等 10 秒
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && !authorizationUrl && !deviceCode && !flowError) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      if (flowError) {
        res.status(502).json({ error: `OAuth flow failed: ${flowError}` });
        return;
      }
      if (!authorizationUrl && !deviceCode) {
        res.status(502).json({ error: "OAuth flow did not produce an authorization URL or device code in time" });
        return;
      }
      res.status(202).json({
        success: true,
        status: "pending",
        ...(authorizationUrl ? { authorizationUrl } : {}),
        ...(deviceCode ? { deviceCode } : {}),
      });
    });

    // POST /api/mcp-oauth/:server/logout — 删除本地 token（不可恢复）
    this.app.post("/api/mcp-oauth/:server/logout", (req: Request, res: Response) => {
      if (!this.mcpClientManager || !this.mcpOAuthManager) {
        res.status(503).json({ error: "MCP OAuth manager not initialized" });
        return;
      }
      const { server } = req.params as { server: string };
      const target = resolveOAuthServer(server);
      if (!target) {
        res.status(404).json({ error: `MCP server "${server}" not found or not an HTTP transport with url` });
        return;
      }
      this.mcpOAuthManager.logout(target.serverUrl);
      res.json({ success: true, server });
    });

    // ── P1-4 MCP 指挥中心：仪表盘 + 工具级动态挂载 ──────────────

    // GET /api/mcp/dashboard — 各外部 server 的工具列表 + 动态挂载开关状态 + 投毒门拒绝记录
    this.app.get("/api/mcp/dashboard", (_req: Request, res: Response) => {
      if (!this.mcpClientManager) {
        res.status(503).json({ error: "MCP client manager not initialized" });
        return;
      }
      res.json({ servers: this.mcpClientManager.getDashboard() });
    });

    // POST /api/mcp/dashboard/toggle — 动态挂载/卸载单个外部工具（P1-4）
    // 只改 checkFn 判定，不重新注册，遵守 AGENTS.md"延迟失效"约定（下一轮工具列表构建生效）
    this.app.post("/api/mcp/dashboard/toggle", (req: Request, res: Response) => {
      if (!this.mcpClientManager) {
        res.status(503).json({ error: "MCP client manager not initialized" });
        return;
      }
      const { server, tool, enabled } = (req.body || {}) as { server?: string; tool?: string; enabled?: boolean };
      if (!server || !tool || typeof enabled !== "boolean") {
        res.status(400).json({ error: "server, tool, and enabled (boolean) are required" });
        return;
      }
      const ok = this.mcpClientManager.toggleTool(server, tool, enabled);
      res.json({ success: ok });
    });

    this.setupWebUI();

    this.app.use(this.errorHandler.bind(this));
    this.app.use((_req: Request, res: Response) => {
      res.status(404).json({ error: "Not Found" });
    });
  }

  private setupApprovalRoutes(): void {
    // GET /api/approvals/pending — list all pending approvals
    // 映射后端 ApprovalRequest 字段为前端 PendingRequest 契约：
    //   toolName→operation, reason→description, requestedBy→requester,
    //   createdAt(number)→requestedAt(ISO string), 追加 expiresAt/target/channel。
    this.app.get("/api/approvals/pending", (req: Request, res: Response) => {
      const agentExecutor = this.registry.resolveService<{
        getPendingApprovals(sessionId?: string): Array<{
          id: string; sessionId: string; toolName: string; toolArgs: Record<string, unknown>;
          riskLevel: string; reason: string; createdAt: number; requestedBy: string; status: string;
          expiresAt?: number;
        }>;
        getHumanApprovalManager(): { getConfig(): { riskLevels: Record<string, string>; requireApproval: Record<string, boolean>; approvalTimeout: number; maxPendingPerSession: number }; getTrustRules(): Array<{ toolName: string; trustedBy: string; createdAt: number; expiresAt: number }> } | null;
      }>("agentModelExecutor");

      if (!agentExecutor) {
        res.status(503).json({ error: "Agent executor not available" });
        return;
      }

      const sessionId = req.query.sessionId as string | undefined;
      const rawPending = agentExecutor.getPendingApprovals(sessionId);
      // 投影为前端 PendingRequest 形状
      const pending = rawPending.map((p) => {
        const requestedAt = new Date(p.createdAt).toISOString();
        const expiresAt = p.expiresAt
          ? new Date(p.expiresAt).toISOString()
          : new Date(p.createdAt + 300_000).toISOString(); // 默认 5min 超时
        const target =
          (typeof p.toolArgs?.target === "string" && p.toolArgs.target) ||
          (typeof p.toolArgs?.path === "string" && p.toolArgs.path) ||
          (typeof p.toolArgs?.file === "string" && p.toolArgs.file) ||
          "";
        return {
          id: p.id,
          operation: p.toolName,
          target,
          description: p.reason || undefined,
          channel: undefined,
          requester: p.requestedBy,
          requestedAt,
          expiresAt,
          riskLevel: p.riskLevel as "critical" | "high" | "medium" | "low",
        };
      });
      res.json({ pending, count: pending.length });
    });

    // GET /api/approvals/breaker — 审批连续拒绝熔断状态（P3）
    // 只读观测：会话级连续拒绝计数 + 是否已熔断 + 阈值配置。
    this.app.get("/api/approvals/breaker", (_req: Request, res: Response) => {
      const agentExecutor = this.registry.resolveService<{
        getApprovalBreakerSnapshot(): {
          config: { threshold: number; idleTtlMs: number; maxSessions: number };
          sessions: Array<{ sessionId: string; consecutive: number; lastDeniedAt: number; trippedAt?: number }>;
        };
      }>("agentModelExecutor");
      if (!agentExecutor) {
        res.status(503).json({ error: "Agent executor not available" });
        return;
      }
      res.json(agentExecutor.getApprovalBreakerSnapshot());
    });

    // POST /api/approvals/breaker/reset — 重置熔断（全部或指定 sessionId）
    this.app.post("/api/approvals/breaker/reset", (req: Request, res: Response) => {
      const agentExecutor = this.registry.resolveService<{
        resetApprovalDenials(sessionId?: string): number;
      }>("agentModelExecutor");
      if (!agentExecutor) {
        res.status(503).json({ error: "Agent executor not available" });
        return;
      }
      const body = (req.body || {}) as { sessionId?: unknown };
      const sessionId = typeof body.sessionId === "string" && body.sessionId ? body.sessionId : undefined;
      res.json({ success: true, reset: agentExecutor.resetApprovalDenials(sessionId), sessionId: sessionId ?? null });
    });

    // POST /api/approvals/:id/approve — approve an operation
    this.app.post("/api/approvals/:id/approve", (req: Request, res: Response) => {
      try {
        const agentExecutor = this.registry.resolveService<{
          approveOperation(approvalId: string, decidedBy: string, trustFuture?: boolean, modifiedArgs?: Record<string, unknown>): boolean;
        }>("agentModelExecutor");

        if (!agentExecutor) {
          res.status(503).json({ error: "Agent executor not available" });
          return;
        }

        const { id } = req.params as { id: string };
        const body = req.body || {};
        const decidedBy = typeof body.decidedBy === "string" ? body.decidedBy : "api-user";
        const trustFuture = typeof body.trustFuture === "boolean" ? body.trustFuture : undefined;
        // 过滤原型污染危险键
        let modifiedArgs: Record<string, unknown> | undefined;
        if (body.modifiedArgs && typeof body.modifiedArgs === "object" && !Array.isArray(body.modifiedArgs)) {
          modifiedArgs = {};
          for (const [k, v] of Object.entries(body.modifiedArgs)) {
            if (k !== "__proto__" && k !== "constructor" && k !== "prototype") modifiedArgs[k] = v;
          }
        }

        const success = agentExecutor.approveOperation(id, decidedBy, trustFuture, modifiedArgs);

        if (success) {
          res.json({ success: true, approvalId: id, decision: "approved" });
        } else {
          res.status(404).json({ error: "Approval not found or already processed", approvalId: id });
        }
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // POST /api/approvals/:id/reject — reject an operation
    this.app.post("/api/approvals/:id/reject", (req: Request, res: Response) => {
      try {
        const agentExecutor = this.registry.resolveService<{
          rejectOperation(approvalId: string, decidedBy: string, reason?: string): boolean;
        }>("agentModelExecutor");

        if (!agentExecutor) {
          res.status(503).json({ error: "Agent executor not available" });
          return;
        }

        const { id } = req.params as { id: string };
        const body = req.body || {};
        const decidedBy = typeof body.decidedBy === "string" ? body.decidedBy : "api-user";
        const reason = typeof body.reason === "string" ? body.reason : undefined;

        const success = agentExecutor.rejectOperation(id, decidedBy, reason);

        if (success) {
          res.json({ success: true, approvalId: id, decision: "rejected" });
        } else {
          res.status(404).json({ error: "Approval not found or already processed", approvalId: id });
        }
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/approvals/history — approval history
    // 数据源是真实的 HumanApprovalManager（HITL 审批），不是无人调用的
    // ApprovalTimeoutManager——后者没有 request 调用方，历史恒为空。
    this.app.get("/api/approvals/history", (_req: Request, res: Response) => {
      const agentExecutor = this.registry.resolveService<{
        getHumanApprovalManager(): {
          getDecisionHistory(limit?: number): Array<{
            id: string; sessionId: string; toolName: string; riskLevel: string;
            decision: "approved" | "rejected" | "expired"; decidedBy?: string;
            decidedAt: number; responseMs: number;
          }>;
          getPendingApprovals(): Array<{ id: string }>;
        } | null;
      }>("agentModelExecutor");
      const manager = agentExecutor?.getHumanApprovalManager();
      if (!manager) {
        res.json({ history: [], stats: { total: 0, approved: 0, denied: 0, expired: 0 } });
        return;
      }
      const decisions = manager.getDecisionHistory(100);
      const history = decisions.map((d) => ({
        id: d.id,
        timestamp: new Date(d.decidedAt).toISOString(),
        operation: d.toolName,
        target: "",
        requester: d.decidedBy ?? d.sessionId,
        decision: d.decision === "rejected" ? "denied" : d.decision,
        responseTime: Math.round((d.responseMs / 1000) * 10) / 10,
        channel: "webui",
      }));
      const stats = {
        total: decisions.length,
        approved: decisions.filter((d) => d.decision === "approved").length,
        denied: decisions.filter((d) => d.decision === "rejected").length,
        expired: decisions.filter((d) => d.decision === "expired").length,
        pendingCount: manager.getPendingApprovals().length,
      };
      res.json({ history, stats });
    });

    // GET /api/approvals/timeout-config — get timeout configuration
    // 旧字段名（askFallback）保留兼容，值来自真实审批管理器。
    this.app.get("/api/approvals/timeout-config", (_req: Request, res: Response) => {
      const agentExecutor = this.registry.resolveService<{
        getHumanApprovalManager(): {
          getConfig(): { approvalTimeout: number; timeoutAction?: "deny" | "allow"; maxPendingPerSession: number };
        } | null;
      }>("agentModelExecutor");
      const manager = agentExecutor?.getHumanApprovalManager();
      if (manager) {
        const config = manager.getConfig();
        res.json({
          askFallback: config.timeoutAction === "allow" ? "allow" : "fail-closed",
          timeoutSeconds: Math.round(config.approvalTimeout / 1000),
        });
        return;
      }
      res.status(503).json({ error: "Human approval manager not available" });
    });

    // GET /api/approvals/config — get approval configuration
    this.app.get("/api/approvals/config", (_req: Request, res: Response) => {
      const agentExecutor = this.registry.resolveService<{
        getHumanApprovalManager(): {
          getConfig(): {
            riskLevels: Record<string, string>;
            requireApproval: Record<string, boolean>;
            approvalTimeout: number;
            maxPendingPerSession: number;
          };
          getTrustRules(): Array<{
            toolName: string;
            trustedBy: string;
            createdAt: number;
            expiresAt: number;
          }>;
        } | null;
      }>("agentModelExecutor");

      if (!agentExecutor) {
        res.status(503).json({ error: "Agent executor not available" });
        return;
      }

      const manager = agentExecutor.getHumanApprovalManager();
      if (!manager) {
        res.json({ enabled: false, message: "Human approval system is not enabled" });
        return;
      }

      const config = manager.getConfig();
      const trustRules = manager.getTrustRules();
      res.json({ enabled: true, config, trustRules });
    });

    // PUT /api/approvals/config — update approval configuration
    this.app.put("/api/approvals/config", (req: Request, res: Response) => {
      try {
        const agentExecutor = this.registry.resolveService<{
          getHumanApprovalManager(): {
            updateConfig(config: Record<string, unknown>): void;
            addTrustRule(rule: { toolName: string; trustedBy: string; createdAt: number; expiresAt: number }): void;
            removeTrustRule(toolName: string): void;
          } | null;
        }>("agentModelExecutor");

        if (!agentExecutor) {
          res.status(503).json({ error: "Agent executor not available" });
          return;
        }

        const manager = agentExecutor.getHumanApprovalManager();
        if (!manager) {
          res.status(400).json({ error: "Human approval system is not enabled" });
          return;
        }

        const body = req.body || {};
        const config = (body.config && typeof body.config === "object" && !Array.isArray(body.config)) ? body.config as Record<string, unknown> : undefined;
        const addTrust = (body.addTrust && typeof body.addTrust === "object" && typeof body.addTrust.toolName === "string") ? body.addTrust as { toolName: string; expiresAt?: number } : undefined;
        const removeTrust = typeof body.removeTrust === "string" ? body.removeTrust : undefined;

        if (config) {
          // 过滤原型污染危险键
          const safeConfig: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(config)) {
            if (k !== "__proto__" && k !== "constructor" && k !== "prototype") safeConfig[k] = v;
          }
          manager.updateConfig(safeConfig);
        }
        if (addTrust) {
          manager.addTrustRule({
            toolName: addTrust.toolName,
            trustedBy: "api-user",
            createdAt: Date.now(),
            expiresAt: addTrust.expiresAt ?? 0,
          });
        }
        if (removeTrust) {
          manager.removeTrustRule(removeTrust);
        }

        res.json({ success: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/approval-timeout/config — 真实审批（HITL）的超时/默认动作配置。
    // 数据源是 HumanApprovalManager：只有它的 approvalTimeout / timeoutAction
    // 真正影响审批等待行为。此前接的 ApprovalTimeoutManager 无 request 调用方，
    // 设置项永远不生效。
    this.app.get("/api/approval-timeout/config", (_req: Request, res: Response) => {
      const agentExecutor = this.registry.resolveService<{
        getHumanApprovalManager(): {
          getConfig(): { approvalTimeout: number; timeoutAction?: "deny" | "allow"; maxPendingPerSession: number };
        } | null;
      }>("agentModelExecutor");
      const manager = agentExecutor?.getHumanApprovalManager();
      if (!manager) {
        res.status(503).json({ error: "Human approval manager not available" });
        return;
      }
      const config = manager.getConfig();
      res.json({
        timeoutSeconds: Math.round(config.approvalTimeout / 1000),
        defaultAction: config.timeoutAction ?? "deny",
        maxPendingPerSession: config.maxPendingPerSession,
      });
    });

    // PUT /api/approval-timeout/config — update timeout configuration
    this.app.put("/api/approval-timeout/config", (req: Request, res: Response) => {
      try {
        const agentExecutor = this.registry.resolveService<{
          getHumanApprovalManager(): {
            updateConfig(config: Record<string, unknown>): void;
            getConfig(): { approvalTimeout: number; timeoutAction?: "deny" | "allow"; maxPendingPerSession: number };
          } | null;
        }>("agentModelExecutor");
        const manager = agentExecutor?.getHumanApprovalManager();
        if (!manager) {
          res.status(503).json({ error: "Human approval manager not available" });
          return;
        }
        const body = (req.body || {}) as {
          timeoutSeconds?: number;
          defaultAction?: "deny" | "allow";
          maxPendingPerSession?: number;
          // 旧前端字段：已无运行时语义，忽略而不是静默写入死配置
          behaviorMode?: unknown;
          debounceWindowMs?: unknown;
          scheduleCron?: unknown;
          escalationEnabled?: unknown;
          escalationTimeout?: unknown;
        };
        const patch: Record<string, unknown> = {};
        if (typeof body.timeoutSeconds === "number" && body.timeoutSeconds > 0) {
          patch.approvalTimeout = Math.round(body.timeoutSeconds * 1000);
        }
        if (body.defaultAction === "deny" || body.defaultAction === "allow") {
          patch.timeoutAction = body.defaultAction;
        }
        if (typeof body.maxPendingPerSession === "number" && body.maxPendingPerSession > 0) {
          patch.maxPendingPerSession = Math.floor(body.maxPendingPerSession);
        }
        manager.updateConfig(patch);
        const config = manager.getConfig();
        res.json({
          success: true,
          config: {
            timeoutSeconds: Math.round(config.approvalTimeout / 1000),
            defaultAction: config.timeoutAction ?? "deny",
            maxPendingPerSession: config.maxPendingPerSession,
          },
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/reaction-approvals — return reaction approval log
    // 前端 ApprovalCenterPage 期望 ReactionEntry[]（含 messageId/emoji/user/channel）。
    // 此前错误地返回 approvalTimeoutManager 的 ApprovalDecision[]（字段完全不匹配），
    // 导致前端的 reactions 标签页永远显示空白或 undefined 字段。
    // ReactionApprovalHandler 目前不维护历史记录，返回空数组直到历史功能上线；
    // stats 取真实审批管理器的决策计数，不再依赖无人调用的 ApprovalTimeoutManager。
    this.app.get("/api/reaction-approvals", (_req: Request, res: Response) => {
      const agentExecutor = this.registry.resolveService<{
        getHumanApprovalManager(): {
          getDecisionHistory(limit?: number): Array<{ decision: "approved" | "rejected" | "expired" }>;
          getPendingApprovals(): Array<{ id: string }>;
        } | null;
      }>("agentModelExecutor");
      const manager = agentExecutor?.getHumanApprovalManager();
      const decisions = manager?.getDecisionHistory(500) ?? [];
      const stats = {
        total: decisions.length,
        approved: decisions.filter((d) => d.decision === "approved").length,
        denied: decisions.filter((d) => d.decision === "rejected").length,
        expired: decisions.filter((d) => d.decision === "expired").length,
        pendingCount: manager?.getPendingApprovals().length ?? 0,
      };
      res.json({ history: [], pending: [], stats });
    });
  }

  private setupA2ARoutes(): void {
    // GET /a2a/card — return this agent's A2A agent card
    this.app.get("/a2a/card", (_req: Request, res: Response) => {
      const a2aServer = this.registry.resolveService<{
        getAgentCard(): { name: string; description: string; url: string; version: string; capabilities: Array<{ id: string; name: string; description: string; inputSchema: Record<string, unknown> }>; authentication?: { type: string } };
        isEnabled(): boolean;
      }>("a2aServer");

      if (!a2aServer || !a2aServer.isEnabled()) {
        res.status(503).json({ error: "A2A server not enabled" });
        return;
      }

      res.json(a2aServer.getAgentCard());
    });

    // POST /a2a/task — handle an incoming A2A task
    this.app.post("/a2a/task", async (req: Request, res: Response) => {
      const a2aServer = this.registry.resolveService<{
        isEnabled(): boolean;
        validateAuth(apiKey?: string): boolean;
        handleTask(task: { id: string; capabilityId: string; input: unknown; metadata?: Record<string, unknown> }): Promise<{ taskId: string; status: string; output?: unknown; error?: string; durationMs?: number }>;
      }>("a2aServer");

      if (!a2aServer || !a2aServer.isEnabled()) {
        res.status(503).json({ error: "A2A server not enabled" });
        return;
      }

      // Validate authentication
      const authHeader = req.headers["authorization"] as string | undefined;
      const apiKey = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
      if (!a2aServer.validateAuth(apiKey)) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }

      const body = req.body || {};
      // 兼容前端 A2ATaskRequest {taskId?, agentId?, prompt, context?}
      // 与原 A2A 协议 {id, capabilityId, input}
      // agentId 可选（前端标注"留空则由本机 Agent 处理"），未提供时生成默认 ID
      const rawId = body.id ?? body.taskId ?? body.agentId;
      const task = {
        id: rawId ? String(rawId) : `local-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
        capabilityId: String(body.capabilityId ?? "default"),
        input: body.input ?? body.prompt ?? body.context ?? "",
        metadata: body.metadata ?? (body.context ? { context: body.context } : undefined),
      };

      try {
        const result = await a2aServer.handleTask(task as { id: string; capabilityId: string; input: unknown; metadata?: Record<string, unknown> });
        res.json(result);
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /a2a/agents — list known remote agents (from the A2A client)
    this.app.get("/a2a/agents", (_req: Request, res: Response) => {
      const a2aClient = this.registry.resolveService<{
        listAgents(): Array<{ name: string; description: string; url: string; version: string }>;
      }>("a2aClient");

      if (!a2aClient) {
        res.status(503).json({ error: "a2aClient not available" });
        return;
      }

      res.json({ agents: a2aClient.listAgents() });
    });
  }

  private setupWebUI(): void {
    const webUiPath = path.resolve(__dirname, "..", "..", "..", "packages", "web-ui", "dist");
    const userAssetsPath = path.resolve(__dirname, "..", "..", "..", "assets", "images");

    this.app.use(this.authProvider.webUiAuthMiddleware.bind(this.authProvider));
    this.app.use(express.static(webUiPath));
    this.app.use("/assets/images", express.static(userAssetsPath));
    this.app.get(/^(?!\/api\/|\/health|\/live|\/ready).*/, (_req: Request, res: Response) => {
      // Set web_ui_token cookie so the SPA can make authenticated API calls.
      // The cookie is httpOnly so XSS can't steal it, and sameSite strict prevents CSRF.
      const webUiToken = process.env.WEB_UI_TOKEN || "";
      if (webUiToken && webUiToken.length > 0) {
        res.cookie("web_ui_token", webUiToken, {
          httpOnly: true,
          sameSite: "strict",
          secure: process.env.NODE_ENV === "production",
          maxAge: 24 * 60 * 60 * 1000,
        });
      }
      res.sendFile(path.join(webUiPath, "index.html"));
    });
  }

  // ── Tracing endpoints (in-memory OTel span collector) ─────────────
  /**
   * 把后端 RecordedSpan 归一化为 WebUI TracingSpan 形状，避免前端渲染崩溃：
   * - status: {code,message?} → "unset"|"ok"|"error" 字符串（React 不接受对象作为 child）
   * - kind: OTel SpanKind 数字 → 名称字符串
   * - 补充 duration（前端读 span.duration）
   */
  private normalizeWebSpans(raw: unknown[]): unknown[] {
    const SPAN_KINDS = ["internal", "server", "client", "producer", "consumer"];
    return raw.map((s) => {
      const rec = s as {
        name?: unknown; traceId?: unknown; spanId?: unknown; parentSpanId?: unknown;
        kind?: unknown; startTime?: unknown; endTime?: unknown; durationMs?: unknown;
        status?: unknown; attributes?: unknown; events?: unknown;
      };
      const code = (rec.status as { code?: unknown } | undefined)?.code;
      // 前端 TracingSpan.status 是字符串（React 不接受对象 child），code: 0/1/2 → unset/ok/error
      const status = code === 1 ? "ok" : code === 2 ? "error" : "unset";
      const kindNum = Number(rec.kind);
      const kind = Number.isFinite(kindNum) ? (SPAN_KINDS[kindNum - 1] || "internal") : "internal";
      return {
        spanId: rec.spanId,
        traceId: rec.traceId,
        name: rec.name,
        kind,
        startTime: rec.startTime,
        endTime: rec.endTime,
        duration: rec.durationMs,
        status,
        attributes: rec.attributes,
        parentSpanId: rec.parentSpanId,
      };
    });
  }

  private setupTracingRoutes(): void {
    // GET /api/tracing/spans?sessionId=xxx&limit=50&nameContains=llm&traceId=...
    this.app.get("/api/tracing/spans", (req: Request, res: Response) => {
      const collector = this.registry.resolveService<{
        recent(filter?: { sessionId?: string; limit?: number; nameContains?: string; traceId?: string; sinceMs?: number }): unknown[];
        byTrace(traceId: string): unknown[];
        size(): number;
      }>("spanCollector");

      if (!collector) {
        res.status(503).json({ error: "Span collector not initialized" });
        return;
      }

      const { sessionId, limit, nameContains, traceId, sinceMs } = req.query as Record<string, string>;
      const filter: { sessionId?: string; limit?: number; nameContains?: string; traceId?: string; sinceMs?: number } = {};
      if (sessionId) filter.sessionId = sessionId;
      if (limit) {
        const parsed = parseInt(limit, 10);
        filter.limit = Math.min(Number.isFinite(parsed) && parsed > 0 ? parsed : 50, 500);
      } else filter.limit = 50;
      if (nameContains) filter.nameContains = nameContains;
      if (traceId) filter.traceId = traceId;
      if (sinceMs) {
        const parsedSince = parseInt(sinceMs, 10);
        if (Number.isFinite(parsedSince)) filter.sinceMs = parsedSince;
      }

      const spans = this.normalizeWebSpans(collector.recent(filter));
      res.json({ spans, count: spans.length, total: collector.size() });
    });

    // GET /api/tracing/traces/:traceId — get all spans for a trace
    this.app.get("/api/tracing/traces/:traceId", (req: Request, res: Response) => {
      const collector = this.registry.resolveService<{ byTrace(id: string): unknown[] }>("spanCollector");
      if (!collector) {
        res.status(503).json({ error: "Span collector not initialized" });
        return;
      }
      const spans = this.normalizeWebSpans(collector.byTrace(String(req.params.traceId)));
      res.json({ traceId: String(req.params.traceId), spans, count: spans.length });
    });

    // GET /api/tracing/stats — diagnostic info
    this.app.get("/api/tracing/stats", (_req: Request, res: Response) => {
      const collector = this.registry.resolveService<{ size(): number; recent(filter?: { limit?: number }): unknown[] }>("spanCollector");
      if (!collector) {
        res.status(503).json({ error: "Span collector not initialized" });
        return;
      }
      res.json({ totalSpans: collector.size(), recentSpans: this.normalizeWebSpans(collector.recent({ limit: 10 })) });
    });

    // DELETE /api/tracing/spans — clear the buffer
    this.app.delete("/api/tracing/spans", (_req: Request, res: Response) => {
      const collector = this.registry.resolveService<{ clear(): void; size(): number }>("spanCollector");
      if (!collector) {
        res.status(503).json({ error: "Span collector not initialized" });
        return;
      }
      const before = collector.size();
      collector.clear();
      res.json({ cleared: before });
    });
  }

  // ── Evals endpoints (LLM evaluation framework) ────────────────────
  private setupEvalsRoutes(): void {
    // GET /api/evals/cases — list available eval cases
    this.app.get("/api/evals/cases", (_req: Request, res: Response) => {
      const runner = this.registry.resolveService<{ getAllCases(): unknown[] }>("evalRunner");
      if (!runner) {
        res.status(503).json({ error: "evalRunner not available" });
        return;
      }
      const cases = runner.getAllCases();
      res.json({ cases, count: cases.length });
    });

    // POST /api/evals/run — run the full eval suite (non-blocking: returns runId)
    this.app.post("/api/evals/run", (req: Request, res: Response) => {
      const runner = this.registry.resolveService<{ runAll(options?: unknown): Promise<{ runId: string; total: number; passed: number; failed: number; averageScore: number; durationMs: number }> }>("evalRunner");
      if (!runner) {
        res.status(503).json({ error: "EvalRunner not registered" });
        return;
      }
      runner.runAll(req.body ?? {}).then(
        (summary) => res.json(summary),
        (err) => res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
      );
    });

    // GET /api/evals/runs — list past runs
    this.app.get("/api/evals/runs", (_req: Request, res: Response) => {
      const runner = this.registry.resolveService<{ getRunHistory(): unknown[] }>("evalRunner");
      if (!runner) {
        res.status(503).json({ error: "evalRunner not available" });
        return;
      }
      const runs = runner.getRunHistory();
      res.json({ runs, count: runs.length });
    });

    // GET /api/evals/runs/:id — get details of a single run
    this.app.get("/api/evals/runs/:id", (req: Request, res: Response) => {
      const runner = this.registry.resolveService<{ getRunById(id: string): unknown }>("evalRunner");
      if (!runner) {
        res.status(503).json({ error: "EvalRunner not registered" });
        return;
      }
      const run = runner.getRunById(String(req.params.id));
      if (!run) {
        res.status(404).json({ error: "Run not found" });
        return;
      }
      res.json(run);
    });
  }

  // ── Memory (semantic + full-text search) endpoints ──────────────────
  private setupMemoryRoutes(): void {
    // GET /api/memory/search?query=...&limit=10 — semantic search using the
    // local Transformers embeddings (all-MiniLM-L6-v2, 384-dim). Falls back
    // to FTS5 lexical search when the embedding provider is unavailable.
    this.app.get("/api/memory/search", async (req: Request, res: Response) => {
      const memoryHub = this.registry.resolveService<{
        semanticSearch(query: string, limit?: number): Promise<Array<{ id: string; score: number; text: string; metadata: Record<string, unknown> }>>;
        getEmbeddingProviderStatus(): "transformers" | "unavailable" | "disabled";
      }>("memoryHub");

      if (!memoryHub) {
        res.status(503).json({ error: "MemoryHub not initialized" });
        return;
      }

      // 同时接受 query 和 q 作为查询参数（q 为常见简写别名），提升 API 兼容性
      const query = String(req.query.query ?? req.query.q ?? "").trim();
      if (!query) {
        res.status(400).json({ error: "query parameter is required (use 'query' or 'q')" });
        return;
      }

      const limit = Math.min(parseInt(String(req.query.limit ?? "10"), 10) || 10, 50);

      try {
        const results = await memoryHub.semanticSearch(query, limit);
        const status = memoryHub.getEmbeddingProviderStatus();
        res.json({
          query,
          limit,
          count: results.length,
          embeddingBackend: status,
          results: results.map((r) => ({
            id: r.id,
            score: Number(r.score.toFixed(4)),
            text: r.text,
            metadata: r.metadata,
          })),
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/memory/status — describe which embedding backend is active
    this.app.get("/api/memory/status", (_req: Request, res: Response) => {
      const memoryHub = this.registry.resolveService<{
        getEmbeddingProviderStatus(): "transformers" | "local-tfidf" | "unavailable" | "disabled";
        getEmbeddingProvider(): { dimensions?: number } | null;
        getVectorStore(): { size(): number } | null;
        getEmbeddingLoadError(): string | null;
        isEmbeddingReady(): boolean;
        getVectorIndexSize(): number;
      }>("memoryHub");

      if (!memoryHub) {
        res.status(503).json({ error: "MemoryHub not initialized" });
        return;
      }

      const status = memoryHub.getEmbeddingProviderStatus();
      const provider = memoryHub.getEmbeddingProvider();
      const vectorStoreSize = memoryHub.getVectorIndexSize();
      const loadError = memoryHub.getEmbeddingLoadError();
      const ready = memoryHub.isEmbeddingReady();

      // Surface a human-readable model description based on the active backend
      const model = provider
        ? status === "transformers"
          ? { name: "all-MiniLM-L6-v2 (transformers.js)", dimension: provider.dimensions ?? 384 }
          : { name: "Local TF-IDF (offline fallback)", dimension: provider.dimensions ?? 256 }
        : null;

      res.json({
        embeddingBackend: status,
        ready,
        model,
        vectorIndexSize: vectorStoreSize,
        loadError: loadError ?? undefined,
      });
    });
  }

  // ── Execution Checkpoint endpoints ─────────────────────────────────
  private setupExecutionRoutes(): void {
    // GET /api/executions — list recent executions
    this.app.get("/api/executions", (_req: Request, res: Response) => {
      const store = this.registry.resolveService<{ getRecent(opts?: { limit?: number }): unknown[] }>("executionCheckpointStore");
      if (!store) {
        res.status(503).json({ error: "executionCheckpointStore not available" });
        return;
      }
      const limitParsed = parseInt((_req.query.limit as string) || "50", 10);
      const limit = Number.isFinite(limitParsed) && limitParsed > 0 ? limitParsed : 50;
      const executions = store.getRecent({ limit: Math.min(limit, 200) });
      res.json({ executions, count: executions.length });
    });

    // GET /api/executions/:id — get a single execution with all snapshots
    this.app.get("/api/executions/:id", (req: Request, res: Response) => {
      const store = this.registry.resolveService<{ getById(id: string): unknown }>("executionCheckpointStore");
      if (!store) {
        res.status(503).json({ error: "ExecutionCheckpointStore not registered" });
        return;
      }
      const execution = store.getById(String(req.params.id));
      if (!execution) {
        res.status(404).json({ error: "Execution not found" });
        return;
      }
      res.json(execution);
    });

    // POST /api/executions/:id/resume — resume an interrupted execution
    this.app.post("/api/executions/:id/resume", (req: Request, res: Response) => {
      const store = this.registry.resolveService<{ resume(id: string, fromSnapshotIndex?: number): unknown }>("executionCheckpointStore");
      if (!store) {
        res.status(503).json({ error: "ExecutionCheckpointStore not registered" });
        return;
      }
      const fromSnapshotIndex = typeof req.body?.fromSnapshotIndex === "number" ? req.body.fromSnapshotIndex : undefined;
      const result = store.resume(String(req.params.id), fromSnapshotIndex);
      res.json(result);
    });
  }

  // ── Token Usage endpoints ─────────────────────────────────────────
  private setupTokenUsageRoutes(): void {
    // GET /api/token-usage/overview — aggregated token usage stats
    this.app.get("/api/token-usage/overview", (_req: Request, res: Response) => {
      const tracker = this.registry.resolveService<TokenUsageTracker>("tokenUsageTracker");
      if (!tracker) {
        res.status(503).json({ error: "tokenUsageTracker not available" });
        return;
      }
      const summary = tracker.getSummary();
      const recent = tracker.getRecent(20);
      const recentUsage = recent.map(r => ({
        id: r.id,
        model: r.model,
        tokens: r.inputTokens + r.outputTokens,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        cost: r.totalCost,
        timestamp: new Date(r.calledAt).toISOString(),
        cacheHitTokens: r.cacheHitTokens ?? 0,
        cacheWriteTokens: r.cacheWriteTokens ?? 0,
      }));
      // Count unique sessions
      const uniqueSessions = new Set(recent.map(r => r.sessionId)).size;
      // 缓存命中率 = 命中 / (命中 + 输入)；OpenAI 形状 inputTokens 已含命中
      // （prompt_tokens 含 cached），命中率分母用 inputTokens 即全量输入。
      const totalCacheHit = summary.totalCacheHitTokens;
      const cacheHitRate = summary.totalInputTokens > 0 ? totalCacheHit / summary.totalInputTokens : 0;
      res.json({
        totalTokens: summary.totalInputTokens + summary.totalOutputTokens,
        totalCost: summary.totalCost,
        totalCalls: summary.totalCalls,
        avgTokensPerSession: uniqueSessions > 0 ? Math.round((summary.totalInputTokens + summary.totalOutputTokens) / uniqueSessions) : 0,
        totalInputTokens: summary.totalInputTokens,
        totalCacheHitTokens: totalCacheHit,
        totalCacheWriteTokens: summary.totalCacheWriteTokens,
        cacheHitRate,
        recentUsage,
      });
    });

    // GET /api/token-usage/by-model — usage grouped by model
    this.app.get("/api/token-usage/by-model", (_req: Request, res: Response) => {
      const tracker = this.registry.resolveService<TokenUsageTracker>("tokenUsageTracker");
      if (!tracker) {
        res.status(503).json({ error: "tokenUsageTracker not available" });
        return;
      }
      const recent = tracker.getRecent(1000);
      const byModel: Record<string, { provider: string; model: string; inputTokens: number; outputTokens: number; totalTokens: number; cost: number; calls: number; cacheHitTokens: number; cacheWriteTokens: number }> = {};
      for (const r of recent) {
        const key = `${r.provider}/${r.model}`;
        if (!byModel[key]) {
          byModel[key] = { provider: r.provider, model: r.model, inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0, calls: 0, cacheHitTokens: 0, cacheWriteTokens: 0 };
        }
        byModel[key].inputTokens += r.inputTokens;
        byModel[key].outputTokens += r.outputTokens;
        byModel[key].totalTokens += r.inputTokens + r.outputTokens;
        byModel[key].cost += r.totalCost;
        byModel[key].calls++;
        byModel[key].cacheHitTokens += r.cacheHitTokens ?? 0;
        byModel[key].cacheWriteTokens += r.cacheWriteTokens ?? 0;
      }
      res.json({ models: Object.values(byModel) });
    });

    // GET /api/token-usage/by-session — usage grouped by session
    this.app.get("/api/token-usage/by-session", (req: Request, res: Response) => {
      const tracker = this.registry.resolveService<TokenUsageTracker>("tokenUsageTracker");
      if (!tracker) {
        res.status(503).json({ error: "tokenUsageTracker not available" });
        return;
      }
      const sessionId = req.query.sessionId as string | undefined;
      const limit = Math.min(parseInt(String(req.query.limit ?? "50"), 10) || 50, 500);
      if (sessionId) {
        const sessionCost = tracker.getSessionCost(sessionId);
        res.json({
          sessions: [{
            sessionId,
            user: "",
            inputTokens: sessionCost.inputTokens,
            outputTokens: sessionCost.outputTokens,
            cost: sessionCost.totalCost,
            cacheHitTokens: sessionCost.cacheHitTokens,
            cacheWriteTokens: sessionCost.cacheWriteTokens,
            lastActive: new Date().toISOString(),
          }],
        });
        return;
      }
      const recent = tracker.getRecent(limit);
      const bySession: Record<string, { inputTokens: number; outputTokens: number; cost: number; calls: number; lastActive: number; cacheHitTokens: number; cacheWriteTokens: number }> = {};
      for (const r of recent) {
        if (!bySession[r.sessionId]) {
          bySession[r.sessionId] = { inputTokens: 0, outputTokens: 0, cost: 0, calls: 0, lastActive: 0, cacheHitTokens: 0, cacheWriteTokens: 0 };
        }
        bySession[r.sessionId].inputTokens += r.inputTokens;
        bySession[r.sessionId].outputTokens += r.outputTokens;
        bySession[r.sessionId].cost += r.totalCost;
        bySession[r.sessionId].calls++;
        bySession[r.sessionId].cacheHitTokens += r.cacheHitTokens ?? 0;
        bySession[r.sessionId].cacheWriteTokens += r.cacheWriteTokens ?? 0;
        if (r.calledAt > bySession[r.sessionId].lastActive) {
          bySession[r.sessionId].lastActive = r.calledAt;
        }
      }
      const sessions = Object.entries(bySession).map(([sessionId, data]) => ({
        sessionId,
        user: "",
        inputTokens: data.inputTokens,
        outputTokens: data.outputTokens,
        cost: data.cost,
        cacheHitTokens: data.cacheHitTokens,
        cacheWriteTokens: data.cacheWriteTokens,
        lastActive: new Date(data.lastActive).toISOString(),
      }));
      res.json({ sessions });
    });

    // GET /api/token-usage/cost — cost breakdown by provider
    this.app.get("/api/token-usage/cost", (_req: Request, res: Response) => {
      const tracker = this.registry.resolveService<TokenUsageTracker>("tokenUsageTracker");
      if (!tracker) {
        res.status(503).json({ error: "tokenUsageTracker not available" });
        return;
      }
      const summary = tracker.getSummary();
      const totalCost = summary.totalCost;
      const providers = Object.entries(summary.byProvider).map(([provider, data]) => ({
        provider,
        totalCost: data.cost,
        inputTokens: 0,
        outputTokens: 0,
        calls: data.calls,
        percentage: totalCost > 0 ? (data.cost / totalCost) * 100 : 0,
      }));
      res.json({ providers, totalCost });
    });
  }

  // ── Install Policy endpoints ──────────────────────────────────────
  // 实现面：skills 包 SkillManager 注册的 InstallPolicyManager（服务名
  // "installPolicyManager"），规则模型为 {id,pattern,action,reason,scope,priority}。
  // WebUI 管理页按此契约收发；action 与 UI 的 ruleType 双射：
  // allow→allow / deny→block / require_approval→review / audit_only→review。
  // gateway 不依赖 @evoclaw/skills，用结构面窄化（只取路由用到的方法）。
  private mapInstallRuleType(v: unknown): "allow" | "block" | "review" {
    if (v === "allow") return "allow";
    if (v === "deny" || v === "block") return "block";
    return "review";
  }
  private mapInstallActionToUi(action: string): "allow" | "deny" | "require_approval" {
    return action === "allow" ? "allow" : action === "block" ? "deny" : "require_approval";
  }

  private setupInstallPolicyRoutes(): void {
    // GET /api/install-policy/rules — 返回当前全部策略与扁平规则（含默认内置策略）
    this.app.get("/api/install-policy/rules", (_req: Request, res: Response) => {
      const manager = this.registry.resolveService<SkillsInstallPolicyManager>("installPolicyManager");
      if (!manager) {
        res.status(503).json({ error: "installPolicyManager not available" });
        return;
      }
      res.json({ enabled: true, policies: manager.listPolicies(), rules: manager.listRules(), stats: manager.getStats() });
    });

    // POST /api/install-policy/rules — 向当前策略添加一条规则
    this.app.post("/api/install-policy/rules", (req: Request, res: Response) => {
      try {
        const manager = this.registry.resolveService<SkillsInstallPolicyManager>("installPolicyManager");
        if (!manager) {
          res.status(503).json({ error: "InstallPolicyManager not available" });
          return;
        }
        const body = req.body || {};
        const type = typeof body.type === "string" ? body.type : "source";
        const rule = (body.rule && typeof body.rule === "object" && !Array.isArray(body.rule)) ? body.rule as Record<string, unknown> : undefined;
        if (!rule) {
          res.status(400).json({ error: "rule is required" });
          return;
        }
        // 过滤原型污染危险键，防止恶意 rule 对象污染安全策略
        const safeRule: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rule)) {
          if (k !== "__proto__" && k !== "constructor" && k !== "prototype") safeRule[k] = v;
        }
        const action = this.mapInstallRuleType(safeRule.ruleType ?? safeRule.action ?? safeRule.type);
        const created = manager.addRule({
          id: typeof safeRule.id === "string" && safeRule.id ? safeRule.id : undefined,
          pattern: typeof safeRule.pattern === "string" && safeRule.pattern ? safeRule.pattern : "*",
          action,
          reason: typeof safeRule.reason === "string" ? safeRule.reason : `operator ${type} rule`,
          // UI「添加来源规则」发 type=source（来源匹配）；权限类规则走 capability 匹配
          scope: type === "permission" ? "capability" : "source",
          priority: 80, // 操作员规则优先于内置默认规则（70/60/50/40/30）
        });
        res.json({ success: true, rule: created });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // DELETE /api/install-policy/rules/:id — 删除一条规则
    this.app.delete("/api/install-policy/rules/:id", (req: Request, res: Response) => {
      const manager = this.registry.resolveService<SkillsInstallPolicyManager>("installPolicyManager");
      if (!manager) {
        res.status(503).json({ error: "installPolicyManager not available" });
        return;
      }
      const { id } = req.params as { id: string };
      const removed = manager.removeRule(id);
      if (!removed) {
        res.status(404).json({ error: `Rule not found: ${id}` });
        return;
      }
      res.json({ success: true, rules: manager.listRules() });
    });

    // PUT /api/install-policy/rules/:id — 更新一条规则
    this.app.put("/api/install-policy/rules/:id", (req: Request, res: Response) => {
      try {
        const manager = this.registry.resolveService<SkillsInstallPolicyManager>("installPolicyManager");
        if (!manager) {
          res.status(503).json({ error: "InstallPolicyManager not available" });
          return;
        }
        const { id } = req.params as { id: string };
        const body = req.body || {};
        const newRule = (body.rule && typeof body.rule === "object" && !Array.isArray(body.rule)) ? body.rule as Record<string, unknown> : body;
        if (typeof newRule !== "object" || newRule === null) {
          res.status(400).json({ error: "rule is required" });
          return;
        }
        // 过滤原型污染危险键
        const safeRule: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(newRule)) {
          if (k !== "__proto__" && k !== "constructor" && k !== "prototype") safeRule[k] = v;
        }
        const updated = manager.updateRule(id, {
          pattern: safeRule.pattern !== undefined ? String(safeRule.pattern) : undefined,
          action: safeRule.ruleType !== undefined || safeRule.action !== undefined
            ? this.mapInstallRuleType(safeRule.ruleType ?? safeRule.action) : undefined,
          reason: safeRule.reason !== undefined ? String(safeRule.reason) : undefined,
          priority: typeof safeRule.priority === "number" ? safeRule.priority : undefined,
        });
        if (!updated) {
          res.status(404).json({ error: `Rule not found: ${id}` });
          return;
        }
        res.json({ success: true, rules: manager.listRules() });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // POST /api/install-policy/evaluate — 试算安装请求（UI 策略测试框用）
    this.app.post("/api/install-policy/evaluate", async (req: Request, res: Response) => {
      const manager = this.registry.resolveService<SkillsInstallPolicyManager>("installPolicyManager");
      if (!manager) {
        res.status(503).json({ error: "InstallPolicyManager not available" });
        return;
      }
      const installRequest = (req.body || {}) as Record<string, unknown>;
      if (!installRequest.name || !installRequest.source) {
        res.status(400).json({ error: "name and source are required" });
        return;
      }
      try {
        const decision = manager.evaluate({
          skillName: String(installRequest.name),
          source: (["clawhub", "npm", "archive", "source", "cli"].includes(String(installRequest.source))
            ? String(installRequest.source)
            : "cli") as "clawhub" | "npm" | "archive" | "source" | "cli",
          capabilities: Array.isArray(installRequest.capabilities)
            ? (installRequest.capabilities as unknown[]).map(String)
            : undefined,
          hasFileAccess: Boolean(installRequest.hasFileAccess),
          hasNetworkAccess: Boolean(installRequest.hasNetworkAccess),
          hasShellAccess: Boolean(installRequest.hasShellAccess),
          author: installRequest.author ? String(installRequest.author) : undefined,
        });
        res.json({
          allowed: decision.action === "allow",
          decision: this.mapInstallActionToUi(decision.action),
          reason: decision.reason,
          matchedRules: decision.matchedRule ? [decision.matchedRule.id] : [],
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/install-policy/audit — 近期策略评估审计日志（UI 审计标签页契约）
    this.app.get("/api/install-policy/audit", (req: Request, res: Response) => {
      const manager = this.registry.resolveService<SkillsInstallPolicyManager>("installPolicyManager");
      if (!manager) {
        res.status(503).json({ error: "installPolicyManager not available" });
        return;
      }
      const limit = req.query.limit != null ? parseInt(String(req.query.limit), 10) : 50;
      const entries = manager.getAuditLog(Number.isFinite(limit) && limit > 0 ? limit : 50).map((d) => ({
        id: d.matchedRule?.id ? `rule-${d.matchedRule.id}` : "default",
        timestamp: new Date().toISOString(),
        skillOrPlugin: d.context.skillName,
        source: d.context.source,
        riskLevel: "low" as const,
        decision: this.mapInstallActionToUi(d.action),
        evaluator: "installPolicyManager",
      }));
      res.json({ entries, count: entries.length });
    });
  }

  // ── Transcript Redactor endpoints ─────────────────────────────────
  private setupTranscriptRedactorRoutes(): void {
    // GET /api/transcript-redactor/rules — return all redaction rules with enabled status
    this.app.get("/api/transcript-redactor/rules", (_req: Request, res: Response) => {
      const redactor = this.registry.resolveService<TranscriptRedactor>("transcriptRedactor");
      if (!redactor) {
        res.status(503).json({ error: "transcriptRedactor not available" });
        return;
      }
      const rules = redactor.getRules();
      res.json({ enabled: true, rules });
    });

    // POST /api/transcript-redactor/rules/:name/toggle — toggle a rule on/off
    this.app.post("/api/transcript-redactor/rules/:name/toggle", (req: Request, res: Response) => {
      const redactor = this.registry.resolveService<TranscriptRedactor>("transcriptRedactor");
      if (!redactor) {
        res.status(503).json({ error: "TranscriptRedactor not available" });
        return;
      }
      const { name } = req.params as { name: string };
      const { enabled } = (req.body || {}) as { enabled?: boolean };
      const success = redactor.toggleRule(name, enabled);
      if (!success) {
        res.status(404).json({ error: `Rule not found: ${name}` });
        return;
      }
      res.json({ success: true, name, enabled: redactor.getRules().find((r: any) => r.name === name)?.enabled });
    });

    // POST /api/transcript-redactor/scan — scan text for sensitive data
    this.app.post("/api/transcript-redactor/scan", (req: Request, res: Response) => {
      const redactor = this.registry.resolveService<TranscriptRedactor>("transcriptRedactor");
      if (!redactor) {
        res.status(503).json({ error: "TranscriptRedactor not available" });
        return;
      }
      const { text } = (req.body || {}) as { text?: string };
      if (!text) {
        res.status(400).json({ error: "text is required" });
        return;
      }
      const result = redactor.redact(text);
      // 添加前端期望的字段别名：redacted ← text, matches ← redactions
      res.json({
        ...result,
        redacted: result.text,
        matches: result.redactions,
      });
    });

    // GET /api/transcript-redactor/stats — return redaction statistics
    this.app.get("/api/transcript-redactor/stats", (_req: Request, res: Response) => {
      const redactor = this.registry.resolveService<TranscriptRedactor>("transcriptRedactor");
      if (!redactor) {
        res.status(503).json({ error: "transcriptRedactor not available" });
        return;
      }
      const stats = redactor.getStats();
      const textsProcessed = Number(stats.textsProcessed) || 0;
      const totalRedactions = Number(stats.totalRedactions) || 0;
      // 前端期望 severityBreakdown 与 bySeverity 同义，redactionRate = totalRedactions / textsProcessed
      res.json({
        ...stats,
        severityBreakdown: stats.bySeverity ?? { critical: 0, high: 0, medium: 0, low: 0 },
        redactionRate: textsProcessed > 0 ? totalRedactions / textsProcessed : 0,
      });
    });

    // GET /api/transcript-redactor/audit — return recent redaction audit log
    this.app.get("/api/transcript-redactor/audit", (_req: Request, res: Response) => {
      const redactor = this.registry.resolveService<TranscriptRedactor>("transcriptRedactor");
      if (!redactor) {
        res.status(503).json({ error: "transcriptRedactor not available" });
        return;
      }
      const auditLog = redactor.getAuditLog();
      res.json({ entries: auditLog, count: auditLog.length });
    });
  }

  // ── P2-2 签名出站 Webhook 管理端点 ─────────────────────────────────
  /**
   * Webhook 出站事件端点（roadmap P2-2）：
   * 出站 webhook 经 HMAC-SHA256 签名 + 注册时 SSRF 校验（WebhookManager 内置），
   * 这里只暴露管理面：list / add / remove / stats / test。
   */
  private setupWebhookRoutes(): void {
    const resolveWebhookManager = () => this.registry.resolveService<WebhookManager>("webhookManager");

    // GET /api/webhooks — 列出已注册的出站 webhook（脱敏：不回传 secret）
    this.app.get("/api/webhooks", (_req: Request, res: Response) => {
      const manager = resolveWebhookManager();
      if (!manager) {
        res.status(503).json({ error: "WebhookManager not available" });
        return;
      }
      res.json({
        webhooks: manager.listWebhooks().map((w) => ({
          id: w.id,
          url: w.url,
          events: w.events ?? [],
          enabled: w.enabled ?? false,
          createdAt: w.createdAt,
        })),
      });
    });

    // POST /api/webhooks — 注册新出站 webhook（SSRF 校验失败则拒绝）
    this.app.post("/api/webhooks", (req: Request, res: Response) => {
      const manager = resolveWebhookManager();
      if (!manager) {
        res.status(503).json({ error: "WebhookManager not available" });
        return;
      }
      const input = (req.body || {}) as Omit<WebhookConfig, "id"> & { id?: string };
      if (!input.url) {
        res.status(400).json({ error: "url is required" });
        return;
      }
      const id = input.id || `wh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const config: WebhookConfig = {
        ...input,
        id,
        url: input.url,
        events: input.events,
        secret: input.secret,
        enabled: input.enabled ?? true,
        headers: input.headers,
        maxRetries: input.maxRetries,
        timeoutMs: input.timeoutMs,
        rateLimitPerMinute: input.rateLimitPerMinute,
      };
      const ok = manager.register(config);
      if (!ok) {
        // register 返回 false：SSRF 校验失败或 id 冲突（register 已打印 stderr）
        res.status(400).json({ error: `Webhook registration rejected (invalid URL/SSRF or duplicate id "${id}")` });
        return;
      }
      // 持久化：register 成功后回写 data/webhooks.json（server 侧注入的 persistencePath）
      const persistPath = this.registry.resolveService<{ path?: string }>("webhookPersistencePath")?.path;
      if (persistPath) manager.saveConfig(persistPath);
      res.json({ success: true, id });
    });

    // DELETE /api/webhooks/:id — 移除出站 webhook
    this.app.delete("/api/webhooks/:id", (req: Request, res: Response) => {
      const manager = resolveWebhookManager();
      if (!manager) {
        res.status(503).json({ error: "WebhookManager not available" });
        return;
      }
      const { id } = req.params as { id: string };
      const removed = manager.unregister(id);
      res.json({ success: removed });
    });

    // GET /api/webhooks/stats — 分发统计（成功/失败计数、各 webhook 明细）
    this.app.get("/api/webhooks/stats", (_req: Request, res: Response) => {
      const manager = resolveWebhookManager();
      if (!manager) {
        res.status(503).json({ error: "WebhookManager not available" });
        return;
      }
      res.json(manager.getStats());
    });
  }

  // ── MCP Scanner endpoints ─────────────────────────────────────────
  /**
   * R40 更新端点。状态/回执只读；应用与回滚需要鉴权（默认中间件）且显式 confirm。
   * 所有逻辑委托 SourceUpdater（ServiceRegistry），Gateway 不重新实现 git 操作。
   */
  private setupUpdateRoutes(): void {
    const resolveUpdater = (): SourceUpdater | null =>
      (this.registry.resolveService("sourceUpdater") as SourceUpdater | null) ?? null;

    // GET /api/update/status — 只看已缓存的远端引用，不主动联网（避免每次 UI 刷新都打 GitHub）
    this.app.get("/api/update/status", (_req: Request, res: Response) => {
      const updater = resolveUpdater();
      if (!updater) { res.status(503).json({ error: "Update service unavailable" }); return; }
      void updater.getStatus(false).then((status) => res.json(status)).catch((err: unknown) => this.handleError(res, err));
    });

    // POST /api/update/check — 显式检查远端（联网 fetch）
    this.app.post("/api/update/check", (_req: Request, res: Response) => {
      const updater = resolveUpdater();
      if (!updater) { res.status(503).json({ error: "Update service unavailable" }); return; }
      void updater.check().then((status) => res.json(status)).catch((err: unknown) => this.handleError(res, err));
    });

    // GET /api/update/receipt — 最近一次回执
    this.app.get("/api/update/receipt", (_req: Request, res: Response) => {
      const updater = resolveUpdater();
      if (!updater) { res.status(503).json({ error: "Update service unavailable" }); return; }
      res.json({ receipt: updater.readLastReceipt() ?? null });
    });

    // POST /api/update/apply — 必须 confirm:true；返回回执，不在此进程内重启
    this.app.post("/api/update/apply", (req: Request, res: Response) => {
      if ((req.body as { confirm?: boolean } | undefined)?.confirm !== true) {
        res.status(400).json({ error: "confirm:true required to apply an update" });
        return;
      }
      const updater = resolveUpdater();
      if (!updater) { res.status(503).json({ error: "Update service unavailable" }); return; }
      void updater.apply({ initiatedBy: "api" }).then((receipt) => res.json(receipt)).catch((err: unknown) => this.handleError(res, err));
    });

    // POST /api/update/rollback — 必须 confirm:true
    this.app.post("/api/update/rollback", (req: Request, res: Response) => {
      if ((req.body as { confirm?: boolean } | undefined)?.confirm !== true) {
        res.status(400).json({ error: "confirm:true required to roll back" });
        return;
      }
      const updater = resolveUpdater();
      if (!updater) { res.status(503).json({ error: "Update service unavailable" }); return; }
      void updater.rollback().then((receipt) => res.json(receipt)).catch((err: unknown) => this.handleError(res, err));
    });
  }

  private setupMCPScannerRoutes(): void {
    // GET /api/mcp-scanner/tools — return all MCP tools with risk assessment
    this.app.get("/api/mcp-scanner/tools", (_req: Request, res: Response) => {
      const scanner = this.registry.resolveService<MCPToolPoisoningScanner>("mcpPoisoningScanner");
      if (!scanner) {
        res.status(503).json({ error: "MCPToolPoisoningScanner not available" });
        return;
      }
      // Get tools from the MCP gateway or agent executor
      const executor = this.registry.resolveService<any>("agentModelExecutor");
      const tools: Array<Record<string, unknown>> = [];
      if (executor?.registeredTools) {
        for (const [name, entry] of executor.registeredTools) {
          const desc = entry.definition?.description || name;
          const risk = scanner.scan({ name, description: desc });
          const riskLevel = risk.riskScore >= 75 ? "critical"
            : risk.riskScore >= 50 ? "high"
            : risk.riskScore >= 25 ? "medium"
            : risk.riskScore > 0 ? "low" : "none";
          const status = risk.recommendation === "block" ? "blacklisted"
            : risk.recommendation === "warn" ? "flagged" : "clean";
          tools.push({
            id: name,
            name,
            server: "local",
            description: desc,
            descriptionHash: crypto.createHash("sha256").update(desc).digest("hex").slice(0, 16),
            riskLevel,
            riskScore: risk.riskScore,
            lastScanned: new Date().toISOString(),
            status,
            detectedPatterns: (risk.threats || []).map((t: any) => t.type || t.description || "unknown"),
            threats: (risk.threats || []).map((t: any) => ({
              type: t.type || "unknown",
              severity: t.severity || "low",
              evidence: t.evidence || "",
            })),
          });
        }
      }
      res.json({ tools, count: tools.length });
    });

    // POST /api/mcp-scanner/scan — scan a tool description for injection
    this.app.post("/api/mcp-scanner/scan", (req: Request, res: Response) => {
      const scanner = this.registry.resolveService<MCPToolPoisoningScanner>("mcpPoisoningScanner");
      if (!scanner) {
        res.status(503).json({ error: "MCPToolPoisoningScanner not available" });
        return;
      }
      const { name, description, inputSchema } = (req.body || {}) as { name?: string; description?: string; inputSchema?: string };
      if (!name || !description) {
        res.status(400).json({ error: "name and description are required" });
        return;
      }
      const result = scanner.scan({ name, description, inputSchema });
      res.json(result);
    });

    // POST /api/mcp-scanner/scan-all — scan all registered MCP tools
    this.app.post("/api/mcp-scanner/scan-all", (_req: Request, res: Response) => {
      const scanner = this.registry.resolveService<MCPToolPoisoningScanner>("mcpPoisoningScanner");
      if (!scanner) {
        res.status(503).json({ error: "MCPToolPoisoningScanner not available" });
        return;
      }
      // 从 agent executor 获取所有已注册工具，逐一扫描
      const executor = this.registry.resolveService<any>("agentModelExecutor");
      const tools: Array<{ name: string; description: string; riskAssessment?: PoisoningScanResult }> = [];
      if (executor?.registeredTools) {
        for (const [name, entry] of executor.registeredTools) {
          const desc = entry.definition?.description || name;
          const risk = scanner.scan({ name, description: desc });
          tools.push({ name, description: desc, riskAssessment: risk });
        }
      }
      res.json({ success: true, scanned: tools.length, tools });
    });

    // GET /api/mcp-scanner/blacklist — return blacklisted patterns
    this.app.get("/api/mcp-scanner/blacklist", (_req: Request, res: Response) => {
      const scanner = this.registry.resolveService<MCPToolPoisoningScanner>("mcpPoisoningScanner");
      if (!scanner) {
        res.status(503).json({ error: "MCPToolPoisoningScanner not available" });
        return;
      }
      const blacklist = scanner.getBlacklist();
      // ★ 审计 2026-12-24：扫描器条目真实字段是 createdAt(number)（addBlacklistPattern
      // 返回），旧实现读 b.addedAt → 每次刷新回落到 new Date()，黑名单「添加时间」
      // 随刷新漂移。现按 createdAt 映射为 ISO，缺失时才用当前时间兜底。
      const entries = (blacklist || []).map((b: any, i: number) => ({
        id: b.id ?? `bl-${i}`,
        pattern: b.pattern ?? "",
        reason: b.reason ?? "",
        addedAt: typeof b.createdAt === "number"
          ? new Date(b.createdAt).toISOString()
          : (b.addedAt ?? new Date().toISOString()),
      }));
      res.json({ entries, count: entries.length });
    });

    // POST /api/mcp-scanner/blacklist — add a blacklist pattern
    this.app.post("/api/mcp-scanner/blacklist", (req: Request, res: Response) => {
      const scanner = this.registry.resolveService<MCPToolPoisoningScanner>("mcpPoisoningScanner");
      if (!scanner) {
        res.status(503).json({ error: "MCPToolPoisoningScanner not available" });
        return;
      }
      const { pattern, reason, severity } = (req.body || {}) as { pattern?: string; reason?: string; severity?: string };
      if (!pattern) {
        res.status(400).json({ error: "pattern is required" });
        return;
      }
      const entry = scanner.addBlacklistPattern({ pattern, reason: reason ?? "Manually added", severity: severity ?? "high" });
      res.json({ success: true, entry });
    });

    // DELETE /api/mcp-scanner/blacklist/:id — remove a blacklist pattern
    this.app.delete("/api/mcp-scanner/blacklist/:id", (req: Request, res: Response) => {
      const scanner = this.registry.resolveService<MCPToolPoisoningScanner>("mcpPoisoningScanner");
      if (!scanner) {
        res.status(503).json({ error: "MCPToolPoisoningScanner not available" });
        return;
      }
      const { id } = req.params as { id: string };
      const success = scanner.removeBlacklistPattern(id);
      if (!success) {
        res.status(404).json({ error: `Blacklist pattern not found: ${id}` });
        return;
      }
      res.json({ success: true });
    });

    // GET /api/mcp-scanner/audit — return scan audit log
    this.app.get("/api/mcp-scanner/audit", (_req: Request, res: Response) => {
      const scanner = this.registry.resolveService<MCPToolPoisoningScanner>("mcpPoisoningScanner");
      if (!scanner) {
        res.status(503).json({ error: "MCPToolPoisoningScanner not available" });
        return;
      }
      const rawLog = scanner.getAuditLog();
      const entries = rawLog.map((e: any, i: number) => {
        const riskLevel = (e.riskScore ?? 0) >= 75 ? "critical"
          : (e.riskScore ?? 0) >= 50 ? "high"
          : (e.riskScore ?? 0) >= 25 ? "medium"
          : (e.riskScore ?? 0) > 0 ? "low" : "none";
        return {
          id: `audit-${i}-${e.timestamp ?? Date.now()}`,
          timestamp: new Date(e.timestamp ?? Date.now()).toISOString(),
          toolName: e.toolName ?? "unknown",
          server: "local",
          riskLevel,
          detectedPatterns: [],
          action: e.recommendation ?? "allow",
        };
      });
      res.json({ entries, count: entries.length });
    });
  }

  private requestLogger(req: Request, res: Response, next: NextFunction): void {
    const start = Date.now();

    // Create a tracing span for the incoming HTTP request
    const observability = this.registry.resolveService<Observability>("observability");
    const tracing = observability?.getTracingService?.();

    if (tracing?.isEnabled()) {
      tracing.withSpan("http.request", async (span) => {
        span.setAttribute("http.method", req.method);
        span.setAttribute("http.url", req.path);
        span.setAttribute("http.user_agent", req.get("user-agent") || "unknown");

        return new Promise<void>((resolve) => {
          res.on("finish", () => {
            const latencyMs = Date.now() - start;
            span.setAttribute("http.status_code", res.statusCode);
            span.setAttribute("http.response_time_ms", latencyMs);
            if (observability) {
              observability.recordRequestLatency(req.path, req.method, res.statusCode, latencyMs);
            }
            resolve();
          });
        });
      }).catch(() => { /* tracing errors are non-critical */ });
    } else {
      res.on("finish", () => {
        const latencyMs = Date.now() - start;
        if (observability) {
          observability.recordRequestLatency(req.path, req.method, res.statusCode, latencyMs);
        }
      });
    }

    process.stdout.write(`[Gateway] ${req.method} ${req.path}\n`);
    next();
  }

  /**
   * 统一错误处理：生产环境返回通用消息，开发环境附加详细信息。
   * 避免将内部错误堆栈/消息直接暴露给客户端。
   */
  private handleError(res: Response, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[Gateway] Error: ${message}\n`);
    const isProduction = process.env.NODE_ENV === "production";
    res.status(500).json({
      error: "Internal Server Error",
      ...(isProduction ? {} : { message }),
    });
  }

  private errorHandler(err: Error, _req: Request, res: Response, _next: NextFunction): void {
    this.handleError(res, err);
  }

  getApp(): Express {
    return this.app;
  }
}