/**
 * Anthropic Provider — native implementation of the ProviderPlugin interface
 * for Anthropic's Messages API (Claude 4 Sonnet, Claude Opus 4, etc.).
 *
 * Unlike OpenAI, Anthropic uses:
 *  - x-api-key header (not Bearer)
 *  - Anthropic-Version header
 *  - Different message format (system top-level, content blocks)
 *  - Different tool format (input_schema instead of parameters)
 *  - Different streaming format (SSE with different event types)
 */

import type {
  ProviderPlugin,
  ProviderConfig,
  PluginLogger,
  ServiceLocator,
  ModelInfo,
  ModelRequest,
  ModelResponse,
  StreamChunk,
  ChatMessage,
  ToolCall,
} from "@evoclaw/plugin-sdk";
import type { CredentialPool } from "../credential-pool.js";
import { parseMimeTypeFromDataUri, sniffAnthropicImageMediaType } from "../llm-caller.js";
import { mintToolCallId } from "../tool-call-id.js";
import * as crypto from "crypto";

// ── Known Models ──────────────────────────────────────────

const ANTHROPIC_MODELS: ModelInfo[] = [
  {
    id: "claude-sonnet-4-20250514",
    name: "Claude Sonnet 4",
    provider: "anthropic",
    supportsVision: true,
    supportsStreaming: true,
    supportsTools: true,
    maxContextTokens: 200000,
    maxOutputTokens: 64000,
    costInputPerMillion: 3.00,
    costOutputPerMillion: 15.00,
  },
  {
    id: "claude-opus-4-20250514",
    name: "Claude Opus 4",
    provider: "anthropic",
    supportsVision: true,
    supportsStreaming: true,
    supportsTools: true,
    maxContextTokens: 200000,
    maxOutputTokens: 32000,
    costInputPerMillion: 15.00,
    costOutputPerMillion: 75.00,
  },
  {
    id: "claude-3.5-sonnet",
    name: "Claude 3.5 Sonnet",
    provider: "anthropic",
    supportsVision: true,
    supportsStreaming: true,
    supportsTools: true,
    maxContextTokens: 200000,
    maxOutputTokens: 8192,
    costInputPerMillion: 3.00,
    costOutputPerMillion: 15.00,
  },
  {
    id: "claude-3.5-haiku",
    name: "Claude 3.5 Haiku",
    provider: "anthropic",
    supportsVision: false,
    supportsStreaming: true,
    supportsTools: true,
    maxContextTokens: 200000,
    maxOutputTokens: 8192,
    costInputPerMillion: 0.80,
    costOutputPerMillion: 4.00,
  },
];

// ── Provider Implementation ───────────────────────────────

export class AnthropicProvider implements ProviderPlugin {
  readonly provider = "anthropic";

  private config: ProviderConfig = {};
  private logger: PluginLogger = console as unknown as PluginLogger;
  private credentialPool: CredentialPool | undefined;
  private baseURL = "https://api.anthropic.com";
  private totalTokens = 0;
  private totalCost = 0;
  private requestCount = 0;

  async init(
    config: ProviderConfig,
    logger: PluginLogger,
    services: ServiceLocator
  ): Promise<void> {
    this.config = config;
    this.logger = logger;
    this.baseURL = config.baseURL || "https://api.anthropic.com";
    this.baseURL = this.baseURL.replace(/\/+$/, "");
    this.credentialPool = services.get<CredentialPool>("credentialPool");
  }

  async listModels(): Promise<ModelInfo[]> {
    return [...ANTHROPIC_MODELS];
  }

  async hasModel(modelId: string): Promise<boolean> {
    return ANTHROPIC_MODELS.some((m) => m.id === modelId);
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    const startTime = Date.now();
    const body = this.buildRequestBody(request, false);

    this.logger.info(`[Anthropic] → ${request.model} (${request.messages.length} msgs)`);

    const maxKeyRetries = this.credentialPool ? 3 : 0;
    let lastKey = this.resolveApiKey(request.model);

    for (let keyAttempt = 0; keyAttempt <= maxKeyRetries; keyAttempt++) {
      const response = await this.fetchWithRetry(`${this.baseURL}/v1/messages`, {
        method: "POST",
        headers: this.buildHeaders(lastKey),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.timeout ?? 60_000),
      });

      if (response.status === 429 && this.credentialPool && keyAttempt < maxKeyRetries) {
        // 模型级冷却（对齐 Hermes credential_pool_model_cooldowns.py）：
        // Anthropic 对每个模型独立限流——429 只冷却该模型对当前 key 的复用，
        // 凭证级状态不变，同 key 的兄弟模型不受影响。
        this.credentialPool.reportModelRateLimitForKey(lastKey, request.model);
        this.logger.warn(`[Anthropic] 429 rate limit on key, rotating (attempt ${keyAttempt + 1})`);
        const nextKey = this.credentialPool.getNextKey(this.provider, request.model);
        if (nextKey && nextKey !== lastKey) {
          lastKey = nextKey;
          continue;
        }
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const data = await response.json() as AnthropicResponse;
      return this.parseResponse(data, request.model, startTime);
    }

    throw new Error("All key rotation attempts exhausted");
  }

  async streamComplete(
    request: ModelRequest,
    onChunk: (chunk: StreamChunk) => void
  ): Promise<ModelResponse> {
    const startTime = Date.now();
    const url = `${this.baseURL}/v1/messages`;

    const body = this.buildRequestBody(request, true);

    this.logger.info(`[Anthropic] → ${request.model} (stream, ${request.messages.length} msgs)`);

    const maxKeyRetries = this.credentialPool ? 3 : 0;
    let lastKey = this.resolveApiKey(request.model);

    for (let keyAttempt = 0; keyAttempt <= maxKeyRetries; keyAttempt++) {
      const response = await this.fetchWithRetry(url, {
        method: "POST",
        headers: this.buildHeaders(lastKey),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.timeout ?? 120_000),
      });

      if (response.status === 429 && this.credentialPool && keyAttempt < maxKeyRetries) {
        // 模型级冷却（对齐 Hermes credential_pool_model_cooldowns.py）：
        // 429 只冷却该模型对 key 的复用，同 key 的兄弟模型不受影响。
        this.credentialPool.reportModelRateLimitForKey(lastKey, request.model);
        this.logger.warn(`[Anthropic] 429 rate limit on key (stream), rotating (attempt ${keyAttempt + 1})`);
        const nextKey = this.credentialPool.getNextKey(this.provider, request.model);
        if (nextKey && nextKey !== lastKey) {
          lastKey = nextKey;
          continue;
        }
      }

      if (!response.ok || !response.body) {
        throw new Error(`Anthropic stream failed: HTTP ${response.status}`);
      }

      return this.processStreamResponse(response, request.model, startTime, onChunk);
    }

    throw new Error("All key rotation attempts exhausted (stream)");
  }

  private async processStreamResponse(
    response: Response,
    model: string,
    startTime: number,
    onChunk: (chunk: StreamChunk) => void
  ): Promise<ModelResponse> {

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finalContent = "";
    let finishReason = "stop";
    let inputTokens = 0;
    let outputTokens = 0;
    const toolCalls: Partial<ToolCall>[] = [];
    let currentToolCallIndex = -1;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data: ")) continue;
          const data = trimmed.slice(6);
          if (!data || data === "[DONE]") continue;

          try {
            const event = JSON.parse(data) as AnthropicStreamEvent;

            switch (event.type) {
              case "content_block_start":
                if (event.content_block?.type === "tool_use") {
                  currentToolCallIndex = toolCalls.length;
                  toolCalls.push({
                    id: event.content_block.id,
                    type: "function",
                    function: {
                      name: event.content_block.name ?? "",
                      arguments: "",
                    },
                  });
                  onChunk({ toolCalls: [...toolCalls] });
                }
                break;

              case "content_block_delta":
                if (event.delta?.type === "text_delta" && event.delta.text) {
                  finalContent += event.delta.text;
                  onChunk({ text: event.delta.text });
                } else if (event.delta?.type === "input_json_delta" && event.delta.partial_json != null && currentToolCallIndex >= 0) {
                  toolCalls[currentToolCallIndex].function!.arguments += event.delta.partial_json;
                  onChunk({ toolCalls: [...toolCalls] });
                }
                break;

              case "content_block_stop":
                currentToolCallIndex = -1;
                break;

              case "message_delta":
                if (event.delta?.stop_reason) {
                  finishReason = this.mapStopReason(event.delta.stop_reason);
                  onChunk({ finishReason });
                }
                if (event.usage) {
                  outputTokens = event.usage.output_tokens ?? 0;
                }
                break;

              case "message_start":
                if (event.message?.usage?.input_tokens) {
                  inputTokens = event.message.usage.input_tokens;
                }
                break;
            }
          } catch {
            // Skip malformed events
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    const finalToolCalls: ToolCall[] = toolCalls
      .filter((tc): tc is ToolCall & { function: { name: string; arguments: string } } =>
        !!tc?.function?.name
      )
      .map((tc, i) => ({
        // R22B3：缺 id 兜底改单调计数器（旧 `call_${Date.now()}` 同一响应内多个
        // 缺 id 调用撞同毫秒 → 同轮重复 id → 严格网关 400）
        id: tc.id || mintToolCallId(i),
        type: "function" as const,
        function: {
          name: tc.function!.name,
          arguments: tc.function!.arguments,
        },
      }));

    const totalTokens = inputTokens + outputTokens;
    this.recordUsage(inputTokens, outputTokens, model);

    return {
      id: `msg_${Date.now()}`,
      model,
      content: finalContent,
      toolCalls: finalToolCalls.length > 0 ? finalToolCalls : undefined,
      usage: {
        promptTokens: inputTokens,
        completionTokens: outputTokens,
        totalTokens,
      },
      finishReason: finalToolCalls.length > 0 ? "tool_calls" : (finishReason as ModelResponse["finishReason"]),
    };
  }

  async healthCheck(): Promise<{ healthy: boolean; message?: string }> {
    const apiKey = this.resolveApiKey();
    if (!apiKey) {
      return { healthy: false, message: "No API key configured" };
    }
    try {
      // 使用 GET /v1/models 探测鉴权和服务可达性，而非 POST /v1/messages（会产生计费）
      const res = await fetch(`${this.baseURL}/v1/models?limit=1`, {
        method: "GET",
        headers: this.buildHeaders(apiKey),
        signal: AbortSignal.timeout(5000),
        // ★ R41（hermes e00535406f 同源）：Node fetch 跨源 3xx 只剥 Authorization/
        //   Cookie，**不剥 x-api-key**。API key 头绝不能跟随重定向到别的 origin。
        redirect: "manual",
      });
      // 200 = healthy; 401/403 = auth issue (服务可达但鉴权失败)
      return { healthy: res.ok || res.status === 401 || res.status === 403 };
    } catch (err) {
      return { healthy: false, message: (err as Error).message };
    }
  }

  async getUsage(): Promise<{ totalTokens: number; totalCost: number; requests: number }> {
    return {
      totalTokens: this.totalTokens,
      totalCost: this.totalCost,
      requests: this.requestCount,
    };
  }

  // ── Internal ────────────────────────────────────────────

  private buildHeaders(key?: string): Record<string, string> {
    const apiKey = key ?? this.resolveApiKey();
    return {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      ...(this.config.headers ?? {}),
    };
  }

  /** 解析初始 API key：provider 池取 key（带模型过滤），回退配置 API key */
  private resolveApiKey(model?: string): string {
    if (this.credentialPool) {
      const key = this.credentialPool.getNextKey(this.provider, model);
      if (key) return key;
    }
    return this.config.apiKey ?? "";
  }

  private buildRequestBody(
    request: ModelRequest,
    stream: boolean
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: request.model,
      max_tokens: Math.max(1, request.maxTokens ?? 40960),
      stream,
    };

    // Anthropic handles system separately from messages
    const systemMessages: string[] = [];
    const contentMessages: Record<string, unknown>[] = [];

    for (const msg of request.messages) {
      if (msg.role === "system") {
        const text =
          typeof msg.content === "string"
            ? msg.content
            : msg.content?.map((c: { type: string; text?: string }) => c.text ?? "").join("") ?? "";
        systemMessages.push(text);
      } else {
        contentMessages.push(this.convertMessage(msg));
      }
    }

    // Add request-level system prompt
    if (request.system) {
      systemMessages.push(request.system);
    }

    if (systemMessages.length > 0) {
      body.system = systemMessages.join("\n\n");
    }

    body.messages = contentMessages;

    // Convert tools to Anthropic format
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters,
      }));
    }

    if (request.stop) {
      body.stop_sequences = request.stop;
    }

    return body;
  }

  private convertMessage(msg: ChatMessage): Record<string, unknown> {
    const out: Record<string, unknown> = { role: msg.role };

    if (msg.role === "assistant" && msg.toolCalls) {
      // Anthropic tool_use blocks
      const content: Record<string, unknown>[] = [];
      if (typeof msg.content === "string" && msg.content.trim()) {
        content.push({ type: "text", text: msg.content });
      }
      for (const tc of msg.toolCalls) {
        content.push({
          type: "tool_use",
          id: tc.id,
          name: tc.function.name,
          input: (() => {
            try {
              return JSON.parse(tc.function.arguments);
            } catch {
              return {};
            }
          })(),
        });
      }
      out.content = content;
    } else if (msg.role === "tool" && msg.toolCallId) {
      out.content = [
        {
          type: "tool_result",
          tool_use_id: msg.toolCallId,
          content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
        },
      ];
    } else if (typeof msg.content === "string") {
      out.content = msg.content;
    } else if (Array.isArray(msg.content)) {
      const content: Record<string, unknown>[] = [];
      for (const part of msg.content) {
        if (part.type === "text" && part.text) {
          content.push({ type: "text", text: part.text });
        } else if (part.type === "image_url" && part.image_url?.url) {
          // Parse real MIME from data URI prefix; default to image/jpeg for URLs.
          const url = part.image_url.url;
          const isDataUri = url.startsWith("data:");
          const mimeType = isDataUri
            ? sniffAnthropicImageMediaType(
                url.indexOf("base64,") >= 0 ? url.slice(url.indexOf("base64,") + 7) : "",
                parseMimeTypeFromDataUri(url) || "image/jpeg",
              )
            : "image/jpeg";
          if (isDataUri) {
            // Anthropic expects base64 source for inline images.
            const base64 = url.indexOf("base64,") >= 0 ? url.slice(url.indexOf("base64,") + 7) : "";
            content.push({
              type: "image",
              source: { type: "base64", media_type: mimeType, data: base64 },
            });
          } else {
            content.push({
              type: "image",
              source: { type: "url", url },
            });
          }
        } else if (part.type === "file" && part.file?.data) {
          // Anthropic document content part — PDFs and other docs.
          content.push({
            type: "document",
            source: {
              type: "base64",
              media_type: part.file.mimeType,
              data: part.file.data,
            },
          });
        }
        // Note: Anthropic does not support input_audio content parts as of
        // 2025-08; audio inputs are skipped. OpenAI GPT-4o supports audio.
      }
      out.content = content;
    }

    return out;
  }

  private parseResponse(
    data: AnthropicResponse,
    model: string,
    startTime: number
  ): ModelResponse {
    let content = "";
    const toolCalls: ModelResponse["toolCalls"] = [];

    if (Array.isArray(data.content)) {
      for (const block of data.content) {
        if (block.type === "text" && block.text) {
          content += block.text;
        } else if (block.type === "tool_use") {
          toolCalls.push({
            // R22B3：缺 id 兜底改单调计数器（同毫秒多调用撞 id 族修复）
            id: block.id ?? mintToolCallId(toolCalls.length),
            type: "function" as const,
            function: {
              name: block.name ?? "",
              arguments: JSON.stringify(block.input ?? {}),
            },
          });
        }
      }
    }

    const inputTokens = data.usage?.input_tokens ?? 0;
    const outputTokens = data.usage?.output_tokens ?? 0;
    this.recordUsage(inputTokens, outputTokens, model);

    return {
      id: data.id ?? `msg_${Date.now()}`,
      model,
      content,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      usage: {
        promptTokens: data.usage?.input_tokens ?? 0,
        completionTokens: data.usage?.output_tokens ?? 0,
        totalTokens: inputTokens + outputTokens,
      },
      finishReason: toolCalls.length > 0
        ? "tool_calls"
        : this.mapStopReason(data.stop_reason ?? "end_turn"),
    };
  }

  private mapStopReason(reason: string): ModelResponse["finishReason"] {
    switch (reason) {
      case "end_turn": return "stop";
      case "max_tokens": return "length";
      case "stop_sequence": return "stop";
      case "tool_use": return "tool_calls";
      default: return "stop";
    }
  }

  private recordUsage(inputTokens: number, outputTokens: number, model: string): void {
    const tokens = inputTokens + outputTokens;
    this.totalTokens += tokens;
    this.requestCount++;
    const info = ANTHROPIC_MODELS.find((m) => m.id === model);
    if (info) {
      const inputCost = (info.costInputPerMillion ?? 0) / 1_000_000;
      const outputCost = (info.costOutputPerMillion ?? 0) / 1_000_000;
      this.totalCost += inputTokens * inputCost + outputTokens * outputCost;
    }
  }

  private async fetchWithRetry(
    url: string,
    init: RequestInit,
    retries = 2
  ): Promise<Response> {
    const maxRetries = this.config.maxRetries ?? retries;
    let lastError: Error | undefined;

    for (let i = 0; i <= maxRetries; i++) {
      try {
        // ★ R41（hermes e00535406f）：x-api-key 跨源重定向会被原样发送
        //   （undici 只剥 Authorization/Cookie），且 307 还会重发整个请求体。
        //   一律不跟随重定向；3xx 由调用方按状态码报错。
        const response = await fetch(url, { ...init, redirect: "manual" });
        if (response.ok || response.status < 500) return response;
        lastError = new Error(`HTTP ${response.status}`);
      } catch (err) {
        lastError = err as Error;
      }

      if (i < maxRetries) {
        const fraction = crypto.randomBytes(4).readUInt32LE(0) / 0x100000000;
        const delay = Math.min(1000 * 2 ** i + fraction * 500, 10000);
        await new Promise((r) => { const t = setTimeout(r, delay); t.unref?.(); });
      }
    }

    throw lastError ?? new Error("Max retries exceeded");
  }
}

// ── Internal Types ────────────────────────────────────────

interface AnthropicResponse {
  id?: string;
  type?: string;
  role?: string;
  content?: Array<{
    type: string;
    text?: string;
    id?: string;
    name?: string;
    input?: Record<string, unknown>;
  }>;
  stop_reason?: string;
  stop_sequence?: string | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
  };
}

interface AnthropicStreamEvent {
  type: string;
  index?: number;
  content_block?: {
    type: string;
    id?: string;
    name?: string;
    text?: string;
  };
  delta?: {
    type?: string;
    text?: string;
    stop_reason?: string;
    partial_json?: string;
  };
  message?: {
    usage?: { input_tokens?: number };
  };
  usage?: {
    output_tokens?: number;
  };
}