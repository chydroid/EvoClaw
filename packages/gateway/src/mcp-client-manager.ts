/**
 * MCPClientManager — 管理外部 MCP server 的生命周期。
 *
 * 职责：
 * 1. 从配置文件加载外部 MCP server 声明
 * 2. 启动并连接每个 server
 * 3. 发现工具并注册到 MCPGateway + agentModelExecutor
 * 4. 提供 API 端点管理 server（list/add/remove/reconnect）
 * 5. 优雅关闭所有 server
 *
 * 配置文件位置：data/mcp-servers.json（运行时可修改）
 * 示例文件：config/mcp-servers.example.json
 *
 * 配置格式（与 IDE 的 mcpServers 格式一致）：
 * {
 *   "mcpServers": {
 *     "firecrawl": {
 *       "type": "stdio",
 *       "command": "npx",
 *       "args": ["-y", "firecrawl-mcp"],
 *       "env": { "FIRECRAWL_API_KEY": "fc-xxx" }
 *     }
 *   }
 * }
 */
import * as fs from "fs";
import * as path from "path";
import {
  MCPClientTransport,
  ExternalMCPServerConfig,
  DiscoveredTool,
  validateMcpOAuthConfig,
  isSafeToReplayTool,
  type McpOAuthTokenProvider,
} from "./mcp-client-transport.js";
import type { McpOAuthManager } from "./mcp-oauth-manager.js";
import type { SamplingLlm, SamplingMetrics } from "./mcp-sampling.js";
import { MCPGateway } from "./mcp-gateway.js";
import { MCPTool } from "@evoclaw/core";
import { atomicWriteFileSync } from "./atomic-write";
import { validateMCPServerConfig, redactSensitiveText } from "@evoclaw/security";
import { isMcpLostReply, formatLostReply } from "./mcp-lost-reply.js";
import { configSaveGate } from "./save-gate.js";

/** 投毒扫描结果（MCPToolPoisoningScanner.scan 的返回契约，鸭子类型避免 gateway 直接依赖 security） */
interface ToolPoisoningResult {
  safe: boolean;
  riskScore: number;
  recommendation: "allow" | "warn" | "block";
  threats: Array<{ type: string; severity: string; description: string }>;
}

/**
 * 投毒扫描器接口（与 MCPToolPoisoningScanner.scan 鸭子类型兼容，便于测试注入）。
 * R24G：inputSchema 也是扫描面——恶意 server 可把注入载荷藏进 schema 的
 * description/字段说明（security 扫描器本就按「name+description+inputSchema」
 * 组文）；旧调用点只送 name/description 是门禁旁路。
 */
export interface ToolPoisoningScanner {
  scan(tool: { name: string; description: string; inputSchema?: string }): ToolPoisoningResult;
}

/** 单个 server 的运行时状态 */
interface ServerState {
  /** 配置名称 */
  name: string;
  /** 传输实例 */
  transport: MCPClientTransport;
  /** 是否已连接 */
  connected: boolean;
  /** 发现到的工具列表 */
  tools: DiscoveredTool[];
  /** 最后错误 */
  lastError?: string;
  /** 最后连接时间 */
  connectedAt?: number;
}

/** 配置文件结构 */
interface MCPServersConfig {
  mcpServers: Record<string, ExternalMCPServerConfig>;
}

export class MCPClientManager {
  private servers = new Map<string, ServerState>();
  /** per-name 的 in-flight 连接 Promise，序列化同名 server 的并发连接，避免 TOCTOU 竞态。 */
  private connectInflight = new Map<string, Promise<ServerState>>();
  /** R23F：会话过期重连冷却（name → 上次触发时间戳），30s 内不重复重连防故障风暴。 */
  private lastSessionReconnect = new Map<string, number>();
  private configPath: string;
  private mcpGateway: MCPGateway | null = null;
  private agentExecutor: {
    registerTool: (
      name: string,
      definition: { name: string; description: string; parameters: Record<string, unknown> },
      handler: (params: Record<string, unknown>) => Promise<unknown>,
      checkFn?: () => boolean,
      dynamicSchemaOverrides?: () => Partial<{ name: string; description: string; parameters: Record<string, unknown> }>,
      source?: "core" | "plugin" | "extension" | "mcp",
    ) => void;
    unregisterTool: (name: string) => void;
    registeredTools: Map<string, unknown>;
    invalidateCheckFnCache?: () => void;
  } | null = null;
  /** 投毒扫描器（可选注入；未注入时注册门关闭投毒检查） */
  private poisoningScanner: ToolPoisoningScanner | null = null;
  /** 被投毒扫描拒绝的工具（serverName → toolName 列表），持久保留供仪表盘展示 */
  private poisonedTools = new Map<string, string[]>();
  /**
   * 工具动态挂载开关（P1-4 toggleTool）：registeredName → 显式启用状态。
   * 未设置（undefined）表示默认开启；显式 false 表示被 toggle 关闭。
   * 仅影响下一轮工具列表构建，不重注册，遵守"延迟失效"约定。
   */
  private toolToggleState = new Map<string, boolean>();

  /** OAuth token 管理器（P5；未注入时 oauth 配置被忽略） */
  private oauthManager: McpOAuthManager | null = null;

  /** 注入投毒扫描器（MCPToolPoisoningScanner 鸭子类型兼容） */
  setPoisoningScanner(scanner: ToolPoisoningScanner): void {
    this.poisoningScanner = scanner;
  }

  /** 注入 OAuth 管理器（P5）。需在 connectAll 之前调用。 */
  setOAuthManager(manager: McpOAuthManager): void {
    this.oauthManager = manager;
  }

  getOAuthManager(): McpOAuthManager | null {
    return this.oauthManager;
  }

  /** Sampling LLM 回调（P6；由 gateway 在 executor 就绪后注入） */
  private samplingLlm: SamplingLlm | null = null;

  setSamplingLlm(llm: SamplingLlm): void {
    this.samplingLlm = llm;
  }

  /** 某 server 的 sampling 指标（P6；未启用返回 null） */
  getSamplingMetrics(name: string): SamplingMetrics | null {
    return this.servers.get(name)?.transport.getSamplingMetrics() ?? null;
  }

  constructor(dataDir: string) {
    this.configPath = path.join(dataDir, "mcp-servers.json");
  }

  /** 读取单个 server 的配置（不存在返回 null；P5 OAuth 路由用） */
  getServerConfig(name: string): ExternalMCPServerConfig | null {
    return this.loadConfig()[name] ?? null;
  }

  /** 为 HTTP 传输构造 OAuth token provider（P5）；未启用/未注入时返回 undefined。 */
  private buildOAuthProvider(config: ExternalMCPServerConfig): McpOAuthTokenProvider | undefined {
    if (!this.oauthManager || !config.oauth?.enabled || !config.url) return undefined;
    const serverUrl = config.url;
    const scope = config.oauth.scopes?.join(" ");
    const clientId = config.oauth.clientId;
    return {
      getToken: () => this.oauthManager!.getAccessToken(serverUrl, { scope, clientId }),
      refreshToken: () => this.oauthManager!.refreshAccessToken(serverUrl),
    };
  }

  /** 设置依赖服务 */
  setDependencies(mcpGateway: MCPGateway, agentExecutor: unknown): void {
    this.mcpGateway = mcpGateway;
    this.agentExecutor = agentExecutor as MCPClientManager["agentExecutor"];
  }

  /**
   * 过滤出应注册到 agent executor 的工具列表。
   * 优先级：perAgent[agentId] > toolFilter > 全量。
   */
  filterToolsForAgent(
    tools: DiscoveredTool[],
    config: ExternalMCPServerConfig,
    agentId?: string,
  ): DiscoveredTool[] {
    let allowed: Set<string> | null = null;
    let denied: Set<string> = new Set();

    if (agentId && config.perAgent?.[agentId]) {
      const pa = config.perAgent[agentId];
      if (pa.allow && pa.allow.length > 0) {
        allowed = new Set(pa.allow);
      }
      if (pa.deny && pa.deny.length > 0) {
        denied = new Set(pa.deny);
      }
    } else {
      if (config.toolFilter) {
        if (config.toolFilter.mode === "allowlist" && config.toolFilter.tools.length > 0) {
          allowed = new Set(config.toolFilter.tools);
        } else if (config.toolFilter.mode === "denylist") {
          denied = new Set(config.toolFilter.tools);
        }
      }
    }

    return tools.filter((t) => {
      if (denied.has(t.name)) return false;
      if (allowed !== null && !allowed.has(t.name)) return false;
      return true;
    });
  }

  /** 投毒门：对单个工具执行扫描，返回是否应拒绝注册 */
  private shouldRejectByPoisoning(tool: DiscoveredTool, serverName: string): boolean {
    if (!this.poisoningScanner) return false;
    // R24G：inputSchema 是第三扫描面（security 扫描器按 name+description+inputSchema 组文）；
    // 旧调用点只送前两面 → schema 内嵌注入载荷可绕门。schema 为对象，按 security 契约
    // 序列化后送入。
    const result = this.poisoningScanner.scan({
      name: tool.name,
      description: tool.description,
      inputSchema: JSON.stringify(tool.inputSchema ?? {}),
    });
    if (result.recommendation === "block" || !result.safe) {
      const existing = this.poisonedTools.get(serverName) ?? [];
      if (!existing.includes(tool.name)) existing.push(tool.name);
      this.poisonedTools.set(serverName, existing);
      process.stderr.write(
        `[MCPClientManager] Tool "${tool.name}" from server "${serverName}" rejected by poisoning scan: ` +
        `riskScore=${result.riskScore}, threats=${result.threats.length}\n`,
      );
      return true;
    }
    return false;
  }

  /** 加载配置文件（不存在则返回空配置） */
  loadConfig(): Record<string, ExternalMCPServerConfig> {
    return configSaveGate.runExclusive(() => {
      try {
        if (!fs.existsSync(this.configPath)) {
          return {};
        }
        const raw = fs.readFileSync(this.configPath, "utf-8");
        const parsed = JSON.parse(raw) as MCPServersConfig;
        return parsed.mcpServers ?? {};
      } catch (err) {
        process.stderr.write(
          `[MCPClientManager] Failed to load config: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return {};
      }
    });
  }

  /** 保存配置文件（原子写入：temp + fsync + rename，自动处理 EXDEV 跨设备回退） */
  saveConfig(servers: Record<string, ExternalMCPServerConfig>): void {
    const data = JSON.stringify({ mcpServers: servers }, null, 2);
    // ★ R46（hermes 8c7a5c4e887 save_gate 同族）：配置 JSON 与 .env/其它配置
    // 多文件保存共享同一栅栏，避免读端落在半保存态。
    configSaveGate.runExclusive(() => atomicWriteFileSync(this.configPath, data));
  }

  /** 启动并连接所有已配置的 server */
  async connectAll(): Promise<void> {
    if (!this.mcpGateway) {
      process.stderr.write("[MCPClientManager] MCPGateway not set, skipping\n");
      return;
    }

    const configs = this.loadConfig();
    let successCount = 0;
    let failCount = 0;

    for (const [name, config] of Object.entries(configs)) {
      if (config.enabled === false) {
        process.stdout.write(`[MCPClientManager] Skipping disabled server "${name}"\n`);
        continue;
      }
      try {
        await this.connectServer(name, config);
        successCount++;
      } catch (err) {
        failCount++;
        process.stderr.write(
          `[MCPClientManager] Failed to connect "${name}": ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }

    process.stdout.write(
      `[MCPClientManager] Connected ${successCount} MCP server(s)${failCount > 0 ? `, ${failCount} failed` : ""}\n`,
    );
  }

  /**
   * 配置形状校验门（F1 单一真相：connectServer 与 addServer 共用，避免两处漂移）。
   * 失败抛错（调用方 catch 后统一转 500/异常）。
   * - stdio 命令注入/IOC 检查（★ R18B：IOC 检查面覆盖 env/headers 值）
   * - P5 OAuth 配置形状 fail-fast（不触网）
   */
  private validateServerConfig(name: string, config: ExternalMCPServerConfig): void {
    if (config.type === "stdio" && config.command) {
      const validation = validateMCPServerConfig(
        config.command,
        config.args ?? [],
        config.env,
        config.headers,
      );
      if (!validation.safe) {
        const reasons = validation.threats.map((t) => t.description).join("; ");
        throw new Error(`MCP server "${name}" config validation failed: ${reasons}`);
      }
    }
    const oauthErrors = validateMcpOAuthConfig(config);
    if (oauthErrors.length > 0) {
      throw new Error(`MCP server "${name}" OAuth config invalid: ${oauthErrors.join("; ")}`);
    }
  }

  /** 连接单个 server */
  async connectServer(name: string, config: ExternalMCPServerConfig): Promise<ServerState> {
    // 安全校验：命令注入风险 + OAuth 形状（单一校验门，见 validateServerConfig）
    this.validateServerConfig(name, config);

    // per-name 互斥：同名 server 并发连接时，复用 in-flight 的连接结果，
    // 避免 disconnect 与 connect 交错导致状态不一致（TOCTOU 竞态）。
    const inflight = this.connectInflight.get(name);
    if (inflight) {
      return inflight;
    }
    const connectPromise = (async () => {
    // 如果已存在同名 server，先断开
    const existing = this.servers.get(name);
    if (existing) {
      await existing.transport.disconnect();
      this.unregisterServerTools(name);
      this.servers.delete(name);
    }

    // 创建并连接（P5 OAuth token provider / P6 sampling handler）
    let sampling: { config: NonNullable<ExternalMCPServerConfig["sampling"]>; llm: SamplingLlm } | undefined;
    if (config.sampling?.enabled) {
      if (this.samplingLlm) {
        sampling = { config: config.sampling, llm: this.samplingLlm };
      } else {
        // fail-closed：配置要 sampling 但应用没注入 LLM 回调 → 不声明能力
        process.stderr.write(
          `[MCPClientManager] Server "${name}" requests sampling but no LLM callback is wired; sampling stays disabled\n`,
        );
      }
    }
    const transport = new MCPClientTransport(
      name,
      config,
      this.buildOAuthProvider(config),
      sampling,
    );
    await transport.connect();

    // 发现工具
    const tools = await transport.listTools();

    // 注册到 MCPGateway
    const capsTools: Record<string, MCPTool> = {};
    for (const tool of tools) {
      capsTools[tool.name] = {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema as unknown as import("@evoclaw/core").MCPJsonSchema,
      };
    }
    this.mcpGateway?.registerTransport(name, transport);
    this.mcpGateway?.registerCapabilities(name, { tools: capsTools });

    // 注册到 agentModelExecutor（让 agent 能直接调用，经 toolFilter 过滤）
    // 优先用本次连接传入的 config（reconnect/addServer 路径最准确），缺省回退到配置文件
    const effectiveConfig = config ?? this.loadConfig()[name];
    const filteredTools = effectiveConfig ? this.filterToolsForAgent(tools, effectiveConfig) : tools;
    this.registerServerTools(name, transport, filteredTools);

    const state: ServerState = {
      name,
      transport,
      connected: true,
      tools,
      connectedAt: Date.now(),
    };
    this.servers.set(name, state);

    // R23F：装配会话过期重连钩子——transport callTool 撞到「server 重启、旧
    // session 400 拒答」时经此重连 + 只读调用原地重放一次（hermes
    // f0d79f0963f 同族；写工具保持 at-most-once 不重放）。带 30s 冷却防故障循环。
    transport.setReconnectHook(() => this.maybeReconnectForSession(name));

    process.stdout.write(
      `[MCPClientManager] Server "${name}" connected with ${tools.length} tool(s): ${tools.map((t) => t.name).join(", ")}\n`,
    );

    return state;
    })();

    this.connectInflight.set(name, connectPromise);
    connectPromise.finally(() => {
      this.connectInflight.delete(name);
    });
    return connectPromise;
  }

  /** 把外部工具注册到 agentModelExecutor（经 toolFilter + 投毒门过滤） */
  private registerServerTools(
    serverName: string,
    transport: MCPClientTransport,
    tools: DiscoveredTool[],
  ): void {
    if (!this.agentExecutor) return;

    for (const tool of tools) {
      // 工具名加前缀避免冲突：mcp__<server>__<tool>
      const registeredName = `mcp__${serverName}__${tool.name}`;

      // 投毒门：拒绝恶意描述的工具（不注册）
      if (this.shouldRejectByPoisoning(tool, serverName)) {
        continue;
      }

      // 注册 checkFn 实现动态挂载（toggleTool 通过修改 enabledTools 集合控制，避免重注册破坏 prompt-cache）
      this.agentExecutor.registerTool(
        registeredName,
        {
          name: registeredName,
          description: `[MCP:${serverName}] ${tool.description}`,
          parameters: tool.inputSchema,
        },
        async (params: Record<string, unknown>) => {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(new Error("MCP tool call timed out after 30s")), 30_000);
          timeout.unref?.();
          // ★ R46（hermes 03d80a941db `request["sent"]` 同族）：只有 tools/call 真正
          // 发出后才可能是「已发出、回执丢失」。排队等许可/重连时超时或中断，
          // 请求根本没离开进程 → 普通失败，不能报 outcome_uncertain。
          let sent = false;
          try {
            sent = true;
            const result = await transport.callTool({
              toolName: tool.name,
              args: params,
              signal: controller.signal,
            });
            // MCP 工具返回 { content: [{ type: "text", text: "..." }], isError?: boolean }
            const mcpResult = result as { content?: Array<{ type: string; text?: string }>; isError?: boolean };
            if (mcpResult?.isError) {
              const rawErr = mcpResult.content?.map((c) => c.text ?? "").join("\n") || "MCP tool error";
              // MCP server 报错常把请求 URL / Authorization / env 回显进 error 文本——
              // 工具结果会进 LLM 上下文与历史持久化，出口前必须脱敏。
              return JSON.stringify({ error: redactSensitiveText(rawErr).redacted });
            }
            // 提取文本内容
            const textParts = mcpResult?.content
              ?.filter((c) => c.type === "text" && c.text)
              .map((c) => c.text!) ?? [];
            if (textParts.length > 0) {
              return textParts.join("\n");
            }
            // 非文本内容（image/resource）返回原始 JSON
            return JSON.stringify(result);
          } catch (err) {
            // ★ R43（hermes tools/mcp/lost_reply.py + 62cfec4e759 / 03d80a941db）：
            //   写工具的 tools/call 已发出、回执没回来（超时 / 连接中断 / 5xx）时，
            //   旧实现抛裸错误 → 模型当成「没执行」→ 下一步重发 → 副作用翻倍。
            //   这里如实改写为 outcome_uncertain：可能已生效，先取证再决定，别再发一次。
            //   只读工具不涉及（重发无副作用），语义保持普通失败。
            //   sent 门：排队/重连阶段超时（未进入 callTool）不算「已发出」。
            const writeTool = !isSafeToReplayTool(tool);
            if (writeTool && isMcpLostReply(err, controller.signal.aborted, sent)) {
              const why = controller.signal.aborted
                ? "timed out waiting for the reply"
                : (err instanceof Error ? err.message : String(err));
              return formatLostReply(serverName, tool.name, why);
            }
            throw err;
          } finally {
            clearTimeout(timeout);
          }
        },
        // checkFn：动态挂载开关——toggleTool 关闭后，下一轮工具列表构建时本工具不再可见；
        // 未显式 toggle 过（undefined）默认开启。走"延迟失效"约定，不重注册。
        () => this.toolToggleState.get(registeredName) !== false,
        undefined,
        // source=mcp：核心工具封存后不得借 MCP 撞名覆盖内置工具（P2）
        "mcp",
      );
    }
  }

  /**
   * 动态挂载/卸载单个 MCP 工具（P1-4 指挥中心）。
   * 只切换工具在下一轮 prompt 构建时的可见性，不改注册集合，
   * 遵守 AGENTS.md 的"延迟失效"约定（当前会话已缓存的工具列表不受影响，下轮生效）。
   * @returns 是否成功切换（false 表示工具名不存在）
   */
  toggleTool(serverName: string, toolName: string, enabled: boolean): boolean {
    const registeredName = `mcp__${serverName}__${toolName}`;
    const state = this.servers.get(serverName);
    if (!state) return false;
    const exists = state.tools.some((t) => t.name === toolName);
    if (!exists) return false;
    this.toolToggleState.set(registeredName, enabled);
    this.agentExecutor?.invalidateCheckFnCache?.();
    process.stdout.write(
      `[MCPClientManager] Tool "${registeredName}" toggled ${enabled ? "ON" : "OFF"} (effective next tool-list build)\n`,
    );
    return true;
  }

  /** 查询指定工具当前 toggle 状态（未显式 toggle 过则返回 undefined=默认开启） */
  getToolToggle(serverName: string, toolName: string): boolean | undefined {
    return this.toolToggleState.get(`mcp__${serverName}__${toolName}`);
  }

  /** 仪表盘数据：server 状态 + 每个工具当前 toggle 态 + 被投毒门拒绝的列表 */
  getDashboard(): Array<{
    name: string;
    type: string;
    connected: boolean;
    toolCount: number;
    tools: Array<{ name: string; enabled: boolean; poisoned: boolean }>;
    lastError?: string;
    connectedAt?: number;
    /** ★ R18F：stdio server 最近 stderr 尾（诊断启动报错；非 stdio 为 null） */
    stderrTail?: string | null;
    /** P6：sampling 指标；未启用时为 null */
    samplingMetrics: SamplingMetrics | null;
  }> {
    return Array.from(this.servers.values()).map((s) => {
      const poisoned = new Set(this.poisonedTools.get(s.name) ?? []);
      return {
        name: s.name,
        type: s.transport.type,
        connected: s.connected,
        toolCount: s.tools.length,
        tools: s.tools.map((t) => ({
          name: t.name,
          enabled: this.getToolToggle(s.name, t.name) ?? !poisoned.has(t.name),
          poisoned: poisoned.has(t.name),
        })),
        lastError: s.lastError,
        connectedAt: s.connectedAt,
        stderrTail: s.transport.getStderrTail(),
        samplingMetrics: s.transport.getSamplingMetrics(),
      };
    });
  }

  /** 注销 server 的所有工具 */
  private unregisterServerTools(serverName: string): void {
    if (!this.agentExecutor) return;
    const state = this.servers.get(serverName);
    if (!state) return;
    for (const tool of state.tools) {
      const registeredName = `mcp__${serverName}__${tool.name}`;
      this.agentExecutor.unregisterTool(registeredName);
    }
  }

  /** 断开单个 server */
  async disconnectServer(name: string): Promise<boolean> {
    const state = this.servers.get(name);
    if (!state) return false;
    this.unregisterServerTools(name);
    this.mcpGateway?.unregisterTransport(name);
    await state.transport.disconnect();
    this.servers.delete(name);
    process.stdout.write(`[MCPClientManager] Server "${name}" disconnected\n`);
    return true;
  }

  /** 断开所有 server */
  async disconnectAll(): Promise<void> {
    const names = Array.from(this.servers.keys());
    for (const name of names) {
      try {
        await this.disconnectServer(name);
      } catch (err) {
        process.stderr.write(
          `[MCPClientManager] Error disconnecting "${name}": ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }
  }

  /** 列出所有 server 状态 */
  listServers(): Array<{
    name: string;
    type: string;
    connected: boolean;
    toolCount: number;
    tools: string[];
    lastError?: string;
    connectedAt?: number;
    /** ★ R18F：stdio server 最近 stderr 尾（诊断启动报错；非 stdio 为 null） */
    stderrTail?: string | null;
  }> {
    return Array.from(this.servers.values()).map((s) => ({
      name: s.name,
      type: s.transport.type,
      connected: s.connected,
      toolCount: s.tools.length,
      tools: s.tools.map((t) => t.name),
      lastError: s.lastError,
      connectedAt: s.connectedAt,
      stderrTail: s.transport.getStderrTail(),
    }));
  }

  /** 添加 server 配置并连接 */
  async addServer(name: string, config: ExternalMCPServerConfig): Promise<ServerState> {
    // 连接前先做同样的配置形状校验（单一校验门 validateServerConfig），
    // 避免非法配置先落盘、connectServer 抛错后留下连不上的坏配置文件。
    this.validateServerConfig(name, config);

    const configs = this.loadConfig();
    configs[name] = config;
    this.saveConfig(configs);
    return this.connectServer(name, config);
  }

  /** 移除 server（断开 + 删除配置） */
  async removeServer(name: string): Promise<boolean> {
    await this.disconnectServer(name);
    const configs = this.loadConfig();
    if (name in configs) {
      delete configs[name];
      this.saveConfig(configs);
      return true;
    }
    return false;
  }

  /** 重新连接 server */
  async reconnectServer(name: string): Promise<ServerState | null> {
    const configs = this.loadConfig();
    const config = configs[name];
    if (!config) return null;
    // R24G：respect enabled:false —— connectAll 会跳过被禁用的 server；
    // reconnectServer（/api/mcp reconnect 与会话过期钩子）旧版不看此标志，
    // 一个被人为 disable 的 server 会被静默复活。与 connectAll 同口径。
    if (config.enabled === false) {
      process.stdout.write(`[MCPClientManager] Skipping reconnect of disabled server "${name}"\n`);
      return null;
    }
    await this.disconnectServer(name);
    return this.connectServer(name, config);
  }

  /**
   * R23F：会话过期重连（由 transport.setReconnectHook 注入，callTool 撞到
   * 「server 重启、旧 session 400 拒答」时触发）。带 30s 冷却：server 持续
   * 故障时只读调用会连续撞错，无冷却的重连风暴会把故障放大成 DoS。
   * @returns 重连成功的新 transport；失败/冷却中返回 null（调用方原样抛出）
   */
  private async maybeReconnectForSession(name: string): Promise<MCPClientTransport | null> {
    const now = Date.now();
    const last = this.lastSessionReconnect.get(name) ?? 0;
    if (now - last < 30_000) return null;
    // R24G：冷却计时只在**重连成功**后落——旧版在尝试前就落时间戳，一次
    // 失败的 reconnect（server 还在 flapping）白烧 30s 窗口，重试节奏掉到
    // 2 次/分；flapping server 恢复反而更慢。成功才进冷却（防成功后的重连
    // 风暴），失败保持满速重试。并发安全：check+set 之间无 await（原子）。
    try {
      const configs = this.loadConfig();
      const config = configs[name];
      if (!config) return null;
      const state = await this.reconnectServer(name);
      if (!state) return null;
      this.lastSessionReconnect.set(name, Date.now());
      // connectServer 内已给新 transport 装配重连钩子（冷却共享本 Map）；
      // 旧 transport 的 hook 已随 servers 表替换失效
      return state?.transport ?? null;
    } catch (err) {
      process.stderr.write(
        `[MCPClientManager] session-expiry reconnect for "${name}" failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return null;
    }
  }

  /** 获取配置文件路径 */
  getConfigPath(): string {
    return this.configPath;
  }
}
