/**
 * MCPClientTransport — 消费外部 MCP server 的客户端传输层。
 *
 * 基于 @modelcontextprotocol/sdk 的 Client + StdioClientTransport / SSEClientTransport /
 * StreamableHTTPClientTransport，启动并连接外部 MCP server 进程，通过标准 MCP 协议
 * 调用其全部工具。保留原版 server 的完整功能，不做任何功能裁剪。
 *
 * 支持三种传输方式：
 * - stdio: spawn 子进程（如 npx -y firecrawl-mcp），通过 stdin/stdout JSON-RPC 通信
 * - sse: 连接 HTTP SSE 端点
 * - streamable-http: 连接 Streamable HTTP 端点（MCP 协议默认 HTTP 传输）
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CreateMessageRequestSchema, CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { buildMcpSafeEnv } from "@evoclaw/security";
import { getCurrentToolProgress } from "@evoclaw/agent";
import { OAuthTokenReadError } from "./mcp-oauth.js";
import {
  createSamplingHandler,
  type McpSamplingConfig,
  type SamplingLlm,
  type SamplingMetrics,
  type SamplingParamsLike,
} from "./mcp-sampling.js";

/** 外部 MCP server 配置（与 IDE 的 mcpServers 配置格式一致） */
export interface ExternalMCPServerConfig {
  /** 传输类型 */
  type: "stdio" | "sse" | "streamable-http";
  /** stdio 模式：要执行的命令（如 "npx"、"node"、"python"） */
  command?: string;
  /** stdio 模式：命令参数（如 ["-y", "firecrawl-mcp"]） */
  args?: string[];
  /** stdio 模式：环境变量（如 { FIRECRAWL_API_KEY: "fc-xxx" }） */
  env?: Record<string, string>;
  /** stdio 模式：工作目录 */
  cwd?: string;
  /** sse / streamable-http 模式：MCP server 的 URL */
  url?: string;
  /**
   * streamable-http 模式：自定义 HTTP 请求头（认证等）。
   * 对标 Hermes headers 配置，用于传递 API Key / Bearer token。
   */
  headers?: Record<string, string>;
  /** 是否启用（默认 true） */
  enabled?: boolean;
  /**
   * 工具级过滤（P1-4 MCP 指挥中心）：
   * - allowlist 模式：仅注册 tools 列表内的工具
   * - denylist 模式：排除 tools 列表内的工具
   * 不配置时默认放行全部工具（向后兼容）。
   */
  toolFilter?: { mode: "allowlist" | "denylist"; tools: string[] };
  /**
   * 按 agent 的细粒度工具范围（agentId → 该 agent 可见的工具 allow/deny）。
   * 与 toolFilter 取交集：最终注册集合 = toolFilter 过滤后 ∩ 各 perAgent 规则。
   * 用于多智能体场景下按 agent 裁剪外部工具集。
   */
  perAgent?: Record<string, { allow?: string[]; deny?: string[] }>;
  /**
   * OAuth（P5）：sse / streamable-http 连接前/401 时取 Bearer token。
   * stdio 不支持 OAuth（用 env 传 API Key）。默认关闭。
   */
  oauth?: {
    enabled: boolean;
    scopes?: string[];
    clientId?: string;
  };
  /**
   * Sampling（P6）：允许远端 server 请求本客户端调用 LLM。默认关闭。
   * 只有 `enabled === true` 时才声明 sampling 能力并注册 handler。
   */
  sampling?: McpSamplingConfig;
}

/**
 * OAuth token provider（由 McpOAuthManager 适配，P5）。
 * getToken 负责过期前刷新；refreshToken 用于收到 401 后强制刷新一次。
 */
export interface McpOAuthTokenProvider {
  getToken(): Promise<string | null>;
  refreshToken(): Promise<string | null>;
}

/** 与 SDK FetchLike 兼容（复用 SDK 导出的类型，避免依赖 DOM lib） */
type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type HeadersInitLike = ConstructorParameters<typeof Headers>[0];

/**
 * 构造 auth-aware fetch（P5）：
 * - 每个请求合并静态 headers + Bearer token（token 优先）；
 * - 收到 401 时强制刷新一次并重试（body 可重放的请求才重试）；
 * - 刷新失败返回原始 401 响应（fail-closed，不静默重试）。
 */
export function createMcpAuthFetch(
  provider: McpOAuthTokenProvider,
  staticHeaders?: Record<string, string>,
  baseFetch: FetchLike = fetch,
): FetchLike {
  const buildInit = async (init: RequestInit | undefined, token: string | null): Promise<RequestInit> => {
    const headers = new Headers(staticHeaders ?? {});
    if (init?.headers) {
      new Headers(init.headers as HeadersInitLike).forEach((value, key) => headers.set(key, value));
    }
    if (token) headers.set("Authorization", `Bearer ${token}`);
    return { ...init, headers };
  };

  return async (input, init) => {
    // ★ R47（hermes 6722f6a1a14）：MCP SDK 传输只允许同源重定向，任何跨域
    // 30x 的目标都是 server 选择的地址（回环 / 云元数据）。native fetch 默认
    // 跟随重定向，会把配置的静态 headers 与 Bearer token 发到该目标 → SSRF + 泄密。
    // redirect: "manual" 让 SDK 自己处理（同源）/拒绝（跨源），凭据绝不跨源。
    const safeInit: RequestInit = { ...init, redirect: "manual" };
    // R23D（hermes 494e0076f15 同族）：token 文件存在但不可读（EACCES/EIO/EMFILE）
    // 不得读作「无 token」——否则 OAuth 走 fresh-client 路径、静默丢弃已存 grant。
    // OAuthTokenReadError 向上抛（连接失败、错误点名文件），其它 getToken 故障保持
    // 既有 catch→null（无 token 合法语义：从未认证）。
    const token = await provider.getToken().catch((err: unknown) => {
      if (err instanceof OAuthTokenReadError) throw err;
      return null;
    });
    const response = await baseFetch(input, await buildInit(safeInit, token));
    if (response.status !== 401) return response;

    // 只能重放确定可重放 body 的请求；流式 body 重放会抛错并产生难懂的异常
    const body = init?.body;
    const replayable = body === undefined || body === null ||
      typeof body === "string" ||
      body instanceof Uint8Array ||
      body instanceof ArrayBuffer ||
      body instanceof URLSearchParams ||
      body instanceof Blob ||
      body instanceof FormData;
    if (!replayable) return response;

    const refreshed = await provider.refreshToken().catch(() => null);
    if (!refreshed) return response;

    // 丢弃 401 响应体，避免连接泄漏
    try { await response.body?.cancel(); } catch { /* ignore */ }
    return baseFetch(input, await buildInit(safeInit, refreshed));
  };
}

/**
 * 校验 OAuth 配置形状（P5）。返回错误列表，空数组表示通过。
 * 不涉及网络，供 connectServer 在建立连接前 fail-fast。
 */
export function validateMcpOAuthConfig(config: ExternalMCPServerConfig): string[] {
  const oauth = config.oauth;
  if (!oauth) return [];
  const errors: string[] = [];
  if (typeof oauth.enabled !== "boolean") {
    errors.push("oauth.enabled must be a boolean");
  }
  if (oauth.enabled && config.type === "stdio") {
    errors.push("oauth is only supported for sse / streamable-http transports");
  }
  if (oauth.enabled && !config.url) {
    errors.push("oauth requires config.url");
  }
  if (oauth.enabled && config.url) {
    try {
      new URL(config.url);
    } catch {
      errors.push("oauth requires a valid absolute config.url");
    }
  }
  if (oauth.scopes !== undefined) {
    if (!Array.isArray(oauth.scopes) || oauth.scopes.some((s) => typeof s !== "string" || s.length === 0)) {
      errors.push("oauth.scopes must be an array of non-empty strings");
    }
  }
  if (oauth.clientId !== undefined && (typeof oauth.clientId !== "string" || oauth.clientId.length === 0)) {
    errors.push("oauth.clientId must be a non-empty string");
  }
  return errors;
}

/** 发现到的工具信息 */
export interface DiscoveredTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** R23F：工具注解（readOnlyHint 等——会话过期重连后只重放只读调用） */
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; [k: string]: unknown };
}

// ── R23F：MCP 会话过期检测（hermes f0d79f0963f / 16a78304ac5 同族）──────────
// 重启后的 Streamable-HTTP server 对旧 session id 答 400（TS SDK README 会话示例
// "No valid session ID provided"；TS SDK 自身 guard "Server not initialized"）——
// 这两条措辞即「会话丢失」判据。普通 400（invalid-params 等）不在此列。
//
// R24G 举一反三（hermes handlers.py stdio-exit 同族）：stdio 子进程崩溃 / 手动
// disconnect 是「连接丢失」的第二种形态（旧版把 stdio 崩溃单独留给人工 reconnect，
// 注释还谎称「走不同的 onclose 恢复」——那套机制并不存在）。现把「传输已断」
// 归并进可重连判据，经同一 reconnect 钩子 + 30s 冷却复活（stdio 重新 spawn 子进程）。

const MCP_SESSION_EXPIRED_MARKERS = [
  "No valid session ID provided",
  "Server not initialized",
];

/** 判定一个 MCP 调用失败是否为「server 重启后会话丢失」（可重连恢复）。 */
export function isMcpSessionExpiredError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return MCP_SESSION_EXPIRED_MARKERS.some((m) => msg.includes(m));
}

// ── R24G：MCP 连接丢失（stdio 子进程崩溃 / 手动断连 / HTTP 连接断开）──────
// 与上面「会话过期」同族但不同措辞面：transport 层的 connected=false 在下次
// callTool 抛 "is not connected"（本类 top guard）；SDK 在 onclose 后把 in-flight
// 请求 reject 成 "Connection closed"。两者都是「连接没了、可重连恢复」，
// 归并进重连门（非普通 400 / 非 handler 逻辑错）。
const MCP_CONNECTION_LOST_MARKERS = [
  "is not connected",
  "Connection closed",
];

/** 判定一个 MCP 调用失败是否为「连接丢失」(stdio 崩溃/断连，可重连恢复)。 */
export function isMcpConnectionLostError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return MCP_CONNECTION_LOST_MARKERS.some((m) => msg.includes(m));
}

// ── R23G：MCP outputSchema 降级判定（hermes b4ddedee64a / 302725e0b78 同族）──
// TS SDK 的 callTool 在 RPC **已完成**后仍按工具声明的 outputSchema 校验
// structuredContent，失败即抛 McpError——把 server 实际返回的可用文本内容整个丢掉。
// 降级语义：捕获这三条措辞后，绕过校验的原始 request 重取结果（数据本身不变，
// 只跳过客户端侧再校验），文本内容照常返回。
const OUTPUT_SCHEMA_DEGRADE_MARKERS = [
  /has an output schema but did not return structured content/i,
  /does not match the tool['’]?s output schema/i,
  /failed to validate structured content/i,
];

/** 判定一个 MCP 调用失败是否为 outputSchema 校验/缺失（可降级为原样服务内容）。 */
export function isMcpOutputSchemaValidationError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return OUTPUT_SCHEMA_DEGRADE_MARKERS.some((re) => re.test(msg));
}

/**
 * 判定一个已发现的工具是否可安全重放（会话过期重连 / outputSchema 降级重取）。
 *
 * ★ 审计 2026-12-24（F-17）：旧判据 `readOnlyHint !== false` 把「未声明注解」与
 * 「工具名未找到」都当成只读——MCP 规范里 readOnlyHint 默认是 **false**，绝大多数
 * server 不声明注解，于是写工具（发消息/下单/删记录）在会话过期后被重放一次，
 * 且 outputSchema 校验失败时无条件再发一次 tools/call，副作用翻倍。
 * 现改为白名单：必须显式 `readOnlyHint === true`，且未声明 destructiveHint / 未把
 * idempotentHint 声明为 false。
 */
export function isSafeToReplayTool(
  tool: { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean } } | undefined,
): boolean {
  const ann = tool?.annotations;
  if (!ann || ann.readOnlyHint !== true) return false;
  if (ann.destructiveHint === true) return false;
  if (ann.idempotentHint === false) return false;
  return true;
}

/**
 * MCPClientTransport — 连接单个外部 MCP server。
 *
 * 生命周期：
 * 1. connect() — 创建 SDK Client + Transport，发起 MCP initialize 握手
 * 2. listTools() — 调用 tools/list 发现可用工具
 * 3. callTool(name, args) — 调用 tools/call 执行工具
 * 4. disconnect() — 关闭连接，终止子进程
 */
export class MCPClientTransport {
  /** 传输类型（满足 MCPGateway 的鸭子类型检查） */
  readonly type: "stdio" | "sse" | "streamable-http";

  private client: Client | null = null;
  private transport: Transport | null = null;
  private connected = false;
  private tools: DiscoveredTool[] = [];
  private readonly name: string;
  private readonly config: ExternalMCPServerConfig;
  /** OAuth token provider（P5；stdio / 未启用时为 undefined） */
  private readonly oauth: McpOAuthTokenProvider | undefined;
  /** Sampling setup（P6；未启用时为 undefined） */
  private readonly sampling: { config: McpSamplingConfig; llm: SamplingLlm } | undefined;
  private samplingHandler: ReturnType<typeof createSamplingHandler> | null = null;

  constructor(
    name: string,
    config: ExternalMCPServerConfig,
    oauth?: McpOAuthTokenProvider,
    sampling?: { config: McpSamplingConfig; llm: SamplingLlm },
  ) {
    this.name = name;
    this.config = config;
    this.type = config.type;
    this.oauth = oauth;
    this.sampling = sampling;
  }

  /** Sampling 指标（P6；未启用返回 null） */
  getSamplingMetrics(): SamplingMetrics | null {
    return this.samplingHandler?.getMetrics() ?? null;
  }

  /** 连接到外部 MCP server */
  async connect(): Promise<void> {
    if (this.connected) {
      throw new Error(`MCP server "${this.name}" is already connected`);
    }

    // OAuth（P5）：HTTP 传输把 auth-aware fetch 交给 SDK，连接与每次请求都会
    // 自动带 Bearer token，401 时刷新一次并重试。
    const authFetch = this.oauth
      ? createMcpAuthFetch(this.oauth, this.config.headers)
      : undefined;

    // 创建传输层
    if (this.config.type === "stdio") {
      if (!this.config.command) {
        throw new Error(`stdio MCP server "${this.name}" requires "command"`);
      }
      // ★ R18A：安全 env（hermes _build_safe_env 对位，36149fc5dc7 契约）——
      // stdio 子进程是第三方代码，默认拿不到宿主密钥（provider API key /
      // 令牌 / JWT_SECRET）；只传安全基线键 + XDG_* 前缀，用户显式声明的
      // config.env 最后合并覆盖。
      this.transport = new StdioClientTransport({
        command: this.config.command,
        args: this.config.args ?? [],
        env: buildMcpSafeEnv(this.config.env) as Record<string, string>,
        cwd: this.config.cwd,
        stderr: "pipe",
      });
      // ★ R18F：stderr 可见性（hermes stdio 诊断口径）——"pipe" 模式下
      // stderr 若从不被读，子进程写满 64KB 管道缓冲会阻塞挂死；同时
      // server 的启动报错（缺依赖/端口占用）此前完全不可见。
      // 逐行镜像到宿主 stderr，并保留最近 200 行环形缓冲供诊断取回。
      // SDK 的 StdioClientTransport 在 stderr="pipe"/"overlapped" 时公开
      // `.stderr` getter（PassThrough 流），此处按 SDK 类型断言。
      const stderrStream = (this.transport as unknown as { stderr?: NodeJS.ReadableStream | null }).stderr;
      if (stderrStream && typeof stderrStream.on === "function") {
        const ring: string[] = [];
        stderrStream.on("data", (chunk: Buffer) => {
          const text = chunk.toString("utf-8");
          process.stderr.write(`[MCPClient:${this.name} stderr] ${text}`);
          for (const line of text.split(/\r?\n/)) {
            if (line.trim()) {
              ring.push(line);
              if (ring.length > 200) ring.shift();
            }
          }
        });
        this._stderrTail = () => ring.slice(-50).join("\n");
      }
    } else if (this.config.type === "sse") {
      if (!this.config.url) {
        throw new Error(`sse MCP server "${this.name}" requires "url"`);
      }
      this.transport = new SSEClientTransport(new URL(this.config.url), {
        requestInit: { headers: this.config.headers ?? {} },
        ...(authFetch ? { fetch: authFetch } : {}),
      });
    } else if (this.config.type === "streamable-http") {
      if (!this.config.url) {
        throw new Error(`streamable-http MCP server "${this.name}" requires "url"`);
      }
      this.transport = new StreamableHTTPClientTransport(new URL(this.config.url), {
        requestInit: {
          headers: this.config.headers ?? {},
        },
        ...(authFetch ? { fetch: authFetch } : {}),
      });
    } else {
      throw new Error(`Unknown MCP transport type: ${(this.config as { type: string }).type}`);
    }

    // P6：sampling 默认关闭；只有显式启用才声明能力并注册 handler。
    const samplingEnabled = this.sampling?.config.enabled === true;
    if (samplingEnabled) {
      this.samplingHandler = createSamplingHandler(this.name, this.sampling!.config, this.sampling!.llm);
    }
    const capabilities = samplingEnabled
      ? { sampling: this.sampling!.config.exposeClientTools ? { tools: {} } : {} }
      : {};

    // 创建 Client 并发起 initialize 握手
    this.client = new Client(
      { name: "evoclaw-mcp-client", version: "1.0.0" },
      { capabilities },
    );

    if (this.samplingHandler) {
      const handler = this.samplingHandler;
      this.client.setRequestHandler(CreateMessageRequestSchema, async (request) => {
        const result = await handler.handler(request.params as unknown as SamplingParamsLike);
        return result as never;
      });
    }

    this.client.onerror = (err: Error) => {
      process.stderr.write(`[MCPClient:${this.name}] Error: ${err.message}\n`);
    };

    this.client.onclose = () => {
      this.connected = false;
      process.stdout.write(`[MCPClient:${this.name}] Connection closed\n`);
    };

    await this.client.connect(this.transport);
    this.connected = true;

    const serverInfo = this.client.getServerVersion?.();
    const serverCaps = this.client.getServerCapabilities?.();
    process.stdout.write(
      `[MCPClient:${this.name}] Connected to ${serverInfo?.name ?? "unknown"} v${serverInfo?.version ?? "?"}` +
      ` (tools: ${serverCaps?.tools ? "yes" : "no"}, resources: ${serverCaps?.resources ? "yes" : "no"}, prompts: ${serverCaps?.prompts ? "yes" : "no"})\n`,
    );
  }

  /** 发现可用工具 */
  async listTools(): Promise<DiscoveredTool[]> {
    if (!this.client || !this.connected) {
      throw new Error(`MCP server "${this.name}" is not connected`);
    }
    const result = await this.client.listTools();
    this.tools = (result.tools ?? []).map((t) => ({
      name: t.name,
      description: t.description ?? "",
      inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
      // R23F：annotations 决定会话过期重连后哪些调用可安全重放（readOnlyHint）
      ...(t.annotations ? { annotations: t.annotations as DiscoveredTool["annotations"] } : {}),
    }));
    return this.tools;
  }

  /**
   * R23F：注入会话过期重连钩子（由 MCPClientManager 在 connect 后装配）。
   * callTool 撞到「server 重启、旧 session 失效」时经此钩子重连并取回**新**
   * transport；未注入时行为不变（抛出原错误，人工 /api/mcp reconnect 兜底）。
   * 返回 null = 重连失败/冷却中，调用方保持原样抛出。
   */
  private reconnectHook: (() => Promise<MCPClientTransport | null>) | null = null;

  setReconnectHook(hook: (() => Promise<MCPClientTransport | null>) | null): void {
    this.reconnectHook = hook;
  }

  /**
   * 调用工具（满足 MCPGateway.callTool 的鸭子类型检查）。
   * @returns 工具输出（MCP CallToolResult 格式）
   *
   * R23F/G（hermes f0d79f0963f + b4ddedee64a 同族）：
   * - 会话过期（server 重启，旧 session 400 拒答）→ 经 reconnectHook 重连 +
   *   仅**只读**工具（显式 readOnlyHint === true，见 isSafeToReplayTool）原地重放**一次**；
   *   写工具保持 at-most-once（原样抛出，下轮调用自然到达新会话）。
   * - outputSchema 校验/缺失（RPC 已完成，可用文本内容被 SDK 校验抛错丢弃）
   *   → 绕过 SDK 校验的原始 request 重取结果（数据不变，只跳过客户端侧
   *   再校验），文本内容照常服务，不判调用失败。重取同样是「再执行一次」
   *   tools/call，因此仅对只读工具放行（F-17）；写工具抛原始错误。
   */
  async callTool(params: {
    toolName: string;
    args: Record<string, unknown>;
    signal: AbortSignal;
  }): Promise<unknown> {
    return this.callToolInternal(params, true);
  }

  /** callTool 的内层实现（allowReplay 防重放递归：重连后的新 transport 再撞会话过期只再重连一次） */
  private async callToolInternal(params: {
    toolName: string;
    args: Record<string, unknown>;
    signal: AbortSignal;
  }, allowReplay: boolean): Promise<unknown> {
    if (!this.client || !this.connected) {
      // R24G：连接丢失（stdio 子进程崩溃 / 手动 disconnect / HTTP 断连）——
      // 旧版在此直接抛「is not connected」，stdio 崩溃后全工具永久死到人工
      // POST /api/mcp reconnect（注释还谎称「走不同的 onclose 恢复」，那套机制并不存在）。
      // 现与 R23F 会话过期同路：只读工具经重连钩子（30s 冷却）复活 + 原地重放一次；
      // 写工具 at-most-once 不重放（崩溃的 stdio 可能已施加副作用，见 hermes 同族判据）。
      if (allowReplay && this.reconnectHook) {
        const tool = this.tools.find((t) => t.name === params.toolName);
        const readOnly = isSafeToReplayTool(tool);
        if (readOnly) {
          process.stderr.write(
            `[MCPClient:${this.name}] connection lost for "${params.toolName}" (stdio crashed?) — reconnecting + replaying read-only call\n`,
          );
          try {
            const fresh = await this.reconnectHook();
            if (fresh) {
              if (fresh === this) return this.callToolInternal(params, false);
              return await fresh.callTool(params);
            }
          } catch (reconnErr) {
            process.stderr.write(
              `[MCPClient:${this.name}] reconnect after connection loss failed: ${reconnErr instanceof Error ? reconnErr.message : String(reconnErr)}\n`,
            );
          }
        }
      }
      throw new Error(`MCP server "${this.name}" is not connected`);
    }
    try {
      // Hermes 对齐（tool_progress_relay）：SDK 在提供 onprogress 时自动给
      // tools/call 注入 _meta.progressToken，并把 notifications/progress 分发到
      // 这里。progress reporter 由本次工具调用的 ALS 上下文提供（每次调用独立
      // 节流、自动归属会话/onProgress）；无 reporter（如直接经 MCPGateway 调用）
      // 时不传 onprogress，SDK 行为与旧版完全一致。
      const report = getCurrentToolProgress();
      return await this.client.callTool(
        { name: params.toolName, arguments: params.args },
        undefined,
        {
          signal: params.signal,
          ...(report
            ? {
                onprogress: (update: { progress: number; total?: number; message?: string }) => {
                  try {
                    report(update.progress, update.total ?? null, update.message ?? null);
                  } catch {
                    // 上报绝不影响工具调用本身
                  }
                },
              }
            : {}),
        },
      );
    } catch (err) {
      // ── R23F+R24G：会话过期 **或** 连接丢失（stdio 崩溃 in-flight reject）→ 重连 + 只读工具重放一次 ──
      if (
        allowReplay &&
        this.reconnectHook &&
        (isMcpSessionExpiredError(err) || isMcpConnectionLostError(err))
      ) {
        const tool = this.tools.find((t) => t.name === params.toolName);
        const readOnly = isSafeToReplayTool(tool);
        if (readOnly) {
          process.stderr.write(
            `[MCPClient:${this.name}] session expired / connection lost for "${params.toolName}" (server restarted?) — reconnecting + replaying read-only call\n`,
          );
          try {
            const fresh = await this.reconnectHook();
            if (fresh) {
              // 原地重连（hook 重连了本对象）：跳过会话过期重放门再走一次；
              // 换了 transport 实例（stdio 崩溃形态：reconnectServer 新 spawn）则委托新实例
              if (fresh === this) return this.callToolInternal(params, false);
              return await fresh.callTool(params);
            }
          } catch (reconnErr) {
            process.stderr.write(
              `[MCPClient:${this.name}] reconnect after session expiry failed: ${reconnErr instanceof Error ? reconnErr.message : String(reconnErr)}\n`,
            );
          }
        }
        // 非只读工具：保持 at-most-once，原样抛出（下轮调用走新会话）
      }

      // ── R23G：outputSchema 降级 —— 绕过 SDK 校验的原始 request 重取结果 ──
      // F-17：降级 = 再发一次 tools/call（server 会再执行一次）。原调用已执行完，
      // 只有显式只读的工具才允许重取；写工具抛原始错误，保持 at-most-once。
      if (isMcpOutputSchemaValidationError(err)) {
        const tool = this.tools.find((t) => t.name === params.toolName);
        if (!isSafeToReplayTool(tool)) {
          process.stderr.write(
            `[MCPClient:${this.name}] tool "${params.toolName}" outputSchema mismatch on a non-read-only tool — not re-sending tools/call (at-most-once)\n`,
          );
          throw err;
        }
        process.stderr.write(
          `[MCPClient:${this.name}] tool "${params.toolName}" outputSchema validation degraded — serving its content unvalidated\n`,
        );
        try {
          return await this.client.request(
            { method: "tools/call", params: { name: params.toolName, arguments: params.args } },
            CallToolResultSchema,
            { signal: params.signal },
          );
        } catch {
          throw err; // 绕过重取也失败：抛原始措辞（上层按原路径处理）
        }
      }
      throw err;
    }
  }

  /** 是否已连接 */
  isConnected(): boolean {
    return this.connected;
  }

  /** 获取已发现的工具列表 */
  getDiscoveredTools(): DiscoveredTool[] {
    return this.tools;
  }

  /** 断开连接，终止子进程 */
  async disconnect(): Promise<void> {
    this.connected = false;
    this.tools = [];
    if (this.client) {
      try {
        await this.client.close();
      } catch {
        // best-effort
      }
      this.client = null;
    }
    // 显式关闭 transport，防止 client 为 null 时 transport 泄漏（子进程残留）
    if (this.transport) {
      try {
        await this.transport.close();
      } catch {
        // best-effort
      }
      this.transport = null;
    }
    process.stdout.write(`[MCPClient:${this.name}] Disconnected\n`);
  }

  /** 获取 server 名称 */
  getName(): string {
    return this.name;
  }

  /** ★ R18F：最近 stderr 尾读取器（连接时由 stderr 流捕获填充；未捕获为 null） */
  private _stderrTail: (() => string) | null = null;

  /**
   * ★ R18F：最近 stderr 尾（最多 50 行；未捕获到 stderr 流返回 null）。
   * 供诊断面板/排障取回 stdio server 的启动报错（缺依赖/端口占用/崩溃栈）。
   */
  getStderrTail(): string | null {
    return this._stderrTail ? this._stderrTail() : null;
  }
}
