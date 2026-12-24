/**
 * LLM Dispatcher — LLM调用调度器
 * 
 * 统一管理LLM调用，支持任务类型定制的系统提示、重试策略、Token追踪和上下文注入。
 * 借鉴 Claude Code 的 LLM 交互模式：System Prompt → Context → Task → Response → Verify
 */

import { ServiceRegistry, EventBus, buildChatCompletionsUrl, buildAnthropicMessagesUrl } from "@evoclaw/core";
import type { SubTask, SubTaskResult, TaskType } from "./task-decomposer";

// ── Types ──────────────────────────────────────────────────

export interface LLMDispatchRequest {
  task: SubTask;
  systemPrompt?: string;
  additionalContext?: string;
  maxTokens?: number;
  temperature?: number;
  stream?: boolean;
}

export interface LLMDispatchResponse {
  content: string;
  model: string;
  tokenUsage: { input: number; output: number };
  durationMs: number;
  finishReason: string;
}

/** LLM API 原始响应结构（兼容 Anthropic 与 OpenAI 风格，替换 as any） */
interface LLMResponseJson {
  content?: Array<{ text?: string }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
  };
  stop_reason?: string;
  choices?: Array<{
    message?: { content?: string };
    finish_reason?: string;
  }>;
}

export interface LLMDispatchConfig {
  maxRetries: number;
  retryBaseDelayMs: number;
  defaultMaxTokens: number;
  defaultTemperature: number;
  defaultModel: string;
  timeoutMs: number;
}

export const DEFAULT_LLM_CONFIG: LLMDispatchConfig = {
  maxRetries: 3,
  retryBaseDelayMs: 1000,
  defaultMaxTokens: 4096,
  defaultTemperature: 0.3,
  defaultModel: "default",
  timeoutMs: 120000,
};

// ── SSRF 防护 ───────────────────────────────────────────────
// 借鉴 agent 模块 a2a-client.ts 的 assertSafeAgentUrl：拒绝非法协议与
// 私网/回环/链路本地地址，防止通过配置 baseURL 将 LLM 请求导向内网。

/** 判断 IPv4 字符串是否属于私网/回环/链路本地等黑名单段 */
function isBlockedIpv4(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = parseInt(m[1], 10);
  const b = parseInt(m[2], 10);
  return (
    a === 127 || // 127.0.0.0/8 loopback
    a === 10 || // 10.0.0.0/8 private
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 private
    (a === 192 && b === 168) || // 192.168.0.0/16 private
    (a === 169 && b === 254) || // 169.254.0.0/16 link-local
    a === 0 // 0.0.0.0/8 "this network"
  );
}

/** 校验 LLM API URL，拒绝非法协议与私网/回环地址（SSRF 防护） */
export function assertSafeLlmUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid LLM API URL: ${url}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Disallowed LLM API protocol: ${parsed.protocol}`);
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");

  if (hostname === "localhost" || isBlockedIpv4(hostname)) {
    throw new Error(`Blocked LLM API host (SSRF protection): ${hostname}`);
  }

  // 拒绝十进制/十六进制形式的 IPv4（可绕过点分十进制 isBlockedIpv4 检查）
  if (/^\d+$/.test(hostname) || /^0x[0-9a-f]+$/i.test(hostname)) {
    throw new Error(`Blocked LLM API host (SSRF protection): ${hostname}`);
  }

  // 拒绝所有 IPv6 地址（含完整形式、link-local fe80::、未指定地址 :: 等）
  if (hostname.includes(":")) {
    throw new Error(`Blocked LLM API host (SSRF protection): ${hostname}`);
  }
}

// ── System Prompt Templates ────────────────────────────────

const SYSTEM_PROMPTS: Record<string, string> = {
  code_generation: `你是一个高级编程助手。你的任务是生成高质量的代码实现。

工作原则:
1. 遵循项目现有的编码规范和架构模式
2. 编写清晰、可维护、有适当注释的代码
3. 包含必要的错误处理和边界条件检查
4. 确保类型安全（如适用）
5. 输出格式：先简要说明实现思路，然后给出完整代码

输出格式:
## 实现思路
[简要说明]

## 代码实现
\`\`\`typescript
// 代码
\`\`\`

## 注意事项
[任何需要注意的点]`,

  debugging: `你是一个专业的调试专家。你的任务是定位和修复代码中的bug。

工作原则:
1. 先分析错误信息和上下文，形成假设
2. 逐步验证假设，定位根本原因
3. 提供最小化的修复方案
4. 解释修复原理，确保不引入新问题

输出格式:
## 问题分析
[错误分析和根因定位]

## 修复方案
\`\`\`diff
// diff 格式的修复
\`\`\`

## 验证建议
[如何验证修复有效]`,

  code_review: `你是一个严格的代码审查专家。你的任务是审查代码质量并提供改进建议。

审查维度:
1. 正确性：逻辑是否正确，边界条件是否处理
2. 可读性：命名、结构、注释是否清晰
3. 性能：是否存在性能瓶颈
4. 安全性：是否存在安全风险
5. 可维护性：是否易于修改和扩展

输出格式:
## 审查摘要
[总体评价]

## 问题列表
- [严重程度] 问题描述 → 建议修复

## 改进建议
[具体改进建议]`,

  refactoring: `你是一个代码重构专家。你的任务是在保持行为不变的前提下改善代码结构。

重构原则:
1. 小步重构，每步可验证
2. 先测试后重构
3. 保持外部接口不变
4. 消除重复，提取抽象
5. 改善命名和可读性

输出格式:
## 重构计划
[步骤说明]

## 重构后代码
\`\`\`typescript
// 重构后的代码
\`\`\`

## 变更说明
[关键变更和理由]`,

  testing: `你是一个测试工程专家。你的任务是编写全面的测试用例。

测试原则:
1. 覆盖正常路径和异常路径
2. 测试边界条件
3. 使用有意义的测试描述
4. 遵循 AAA 模式 (Arrange-Act-Assert)
5. 测试应独立、可重复

输出格式:
## 测试策略
[测试范围和方法]

## 测试代码
\`\`\`typescript
// 测试代码
\`\`\`

## 覆盖说明
[测试覆盖的功能点]`,

  documentation: `你是一个技术文档专家。你的任务是编写清晰准确的技术文档。

文档原则:
1. 面向目标读者编写
2. 提供具体示例
3. 结构清晰，层次分明
4. 包含必要的警告和注意事项

输出格式:
## 概述
[简要说明]

## 使用方法
[具体用法和示例]

## API 参考
[接口说明]`,

  analysis: `你是一个技术分析专家。你的任务是深入分析技术问题和方案。

分析原则:
1. 基于事实和数据
2. 考虑多种方案和权衡
3. 给出明确的结论和建议
4. 识别风险和依赖

输出格式:
## 分析目标
[明确分析范围]

## 分析过程
[详细分析]

## 结论与建议
[明确结论和行动建议]`,

  deployment: `你是一个DevOps专家。你的任务是处理部署和发布相关的工作。

工作原则:
1. 确保部署流程可重复
2. 包含回滚方案
3. 验证部署结果
4. 记录变更

输出格式:
## 部署计划
[步骤说明]

## 执行命令
\`\`\`bash
# 部署命令
\`\`\`

## 验证步骤
[如何验证部署成功]`,

  project_setup: `你是一个项目架构专家。你的任务是搭建和配置项目结构。

工作原则:
1. 遵循社区最佳实践
2. 配置合理的默认值
3. 确保开发体验流畅
4. 考虑可扩展性

输出格式:
## 项目结构
[目录和文件说明]

## 配置文件
[关键配置]

## 初始化步骤
[设置命令]`,

  integration: `你是一个系统集成专家。你的任务是处理系统间的对接和集成。

工作原则:
1. 理解双方接口规范
2. 处理数据格式转换
3. 实现错误处理和重试
4. 确保接口兼容性

输出格式:
## 集成方案
[方案说明]

## 接口定义
[接口代码]

## 集成代码
\`\`\`typescript
// 集成实现
\`\`\``,
};

// ── LLM Dispatcher ─────────────────────────────────────────

export class LLMDispatcher {
  private static readonly MAX_CALL_HISTORY = 1000;
  private config: LLMDispatchConfig;
  private callHistory: Array<{
    taskId: string;
    timestamp: Date;
    tokenUsage: { input: number; output: number };
    durationMs: number;
    success: boolean;
  }> = [];

  constructor(
    private registry?: ServiceRegistry,
    private eventBus?: EventBus,
    config?: Partial<LLMDispatchConfig>,
  ) {
    this.config = { ...DEFAULT_LLM_CONFIG, ...config };
  }

  /**
   * Dispatch an LLM call for a subtask.
   */
  async dispatch(request: LLMDispatchRequest): Promise<SubTaskResult> {
    const startTime = Date.now();
    const { task, additionalContext, maxTokens, temperature } = request;

    // Build the full prompt
    const systemPrompt = request.systemPrompt || this.getSystemPrompt(task.type);
    const taskPrompt = this.buildTaskPrompt(task, additionalContext);

    let lastError: Error | null = null;
    let attempt = 0;

    while (attempt <= this.config.maxRetries) {
      attempt++;

      try {
        const response = await this.callLLM(
          systemPrompt,
          taskPrompt,
          maxTokens ?? this.config.defaultMaxTokens,
          temperature ?? this.config.defaultTemperature,
        );

        const durationMs = Date.now() - startTime;

        // Record call history
        this.callHistory.push({
          taskId: task.id,
          timestamp: new Date(),
          tokenUsage: response.tokenUsage,
          durationMs,
          success: true,
        });
        if (this.callHistory.length > LLMDispatcher.MAX_CALL_HISTORY) {
          this.callHistory = this.callHistory.slice(-LLMDispatcher.MAX_CALL_HISTORY);
        }

        // Parse the response into a SubTaskResult
        const result = this.parseResponse(response, task, durationMs);

        this.eventBus?.publish("claude-code-tools:llm-dispatched", {
          taskId: task.id,
          taskName: task.name,
          model: response.model,
          tokenUsage: response.tokenUsage,
          durationMs,
          attempt,
        }, "llm-dispatcher").catch(() => {});

        return result;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));

        this.callHistory.push({
          taskId: task.id,
          timestamp: new Date(),
          tokenUsage: { input: 0, output: 0 },
          durationMs: Date.now() - startTime,
          success: false,
        });
        if (this.callHistory.length > LLMDispatcher.MAX_CALL_HISTORY) {
          this.callHistory = this.callHistory.slice(-LLMDispatcher.MAX_CALL_HISTORY);
        }

        if (attempt <= this.config.maxRetries) {
          const MAX_BACKOFF_MS = 30_000;
          const delay = Math.min(this.config.retryBaseDelayMs * Math.pow(2, attempt - 1), MAX_BACKOFF_MS);
          await this.sleep(delay);
        }
      }
    }

    // All retries exhausted
    const durationMs = Date.now() - startTime;
    return {
      success: false,
      output: null,
      artifacts: [],
      issues: [lastError?.message || "LLM dispatch failed after all retries"],
      suggestions: ["检查网络连接", "确认模型配置正确", "尝试简化任务描述"],
      tokenUsage: { input: 0, output: 0 },
      durationMs,
    };
  }

  /**
   * Dispatch multiple tasks in parallel with concurrency control.
   * Results are returned in the same order as `requests` (FIFO), so callers can
   * match each result to its corresponding request by index.
   */
  async dispatchParallel(
    requests: LLMDispatchRequest[],
    maxConcurrency: number = 3,
  ): Promise<SubTaskResult[]> {
    // 按请求顺序预分配槽位，保证返回顺序与 requests 一致（FIFO）而非完成顺序
    const results: SubTaskResult[] = new Array(requests.length);
    const executing: Promise<void>[] = [];
    const completed = new Set<Promise<void>>();

    for (let i = 0; i < requests.length; i++) {
      const index = i;
      const request = requests[index];
      const promise = this.dispatch(request).then(
        (result) => { results[index] = result; },
        (err) => {
          // dispatch 失败时必须填充对应的失败结果，否则 results 长度与
          // requests 不一致，调用方无法定位哪个任务失败，错误被静默丢弃。
          results[index] = {
            success: false,
            output: null,
            artifacts: [],
            issues: [err instanceof Error ? err.message : String(err)],
            suggestions: [],
            durationMs: 0,
          };
        },
      );

      const tracked: Promise<void> = promise.then(
        () => { completed.add(tracked); },
        () => { completed.add(tracked); },
      );
      executing.push(tracked);

      if (executing.length >= maxConcurrency) {
        await Promise.race(executing);
        // Remove settled promises
        for (let j = executing.length - 1; j >= 0; j--) {
          if (completed.has(executing[j])) {
            executing.splice(j, 1);
          }
        }
      }
    }

    await Promise.all(executing);
    return results;
  }

  /**
   * Get the system prompt for a task type.
   */
  getSystemPrompt(taskType: TaskType | string): string {
    return SYSTEM_PROMPTS[taskType] || SYSTEM_PROMPTS.code_generation;
  }

  /**
   * Get call statistics.
   */
  getStats(): {
    totalCalls: number;
    successRate: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    averageDurationMs: number;
  } {
    const total = this.callHistory.length;
    const successes = this.callHistory.filter(c => c.success).length;
    const totalInput = this.callHistory.reduce((sum, c) => sum + c.tokenUsage.input, 0);
    const totalOutput = this.callHistory.reduce((sum, c) => sum + c.tokenUsage.output, 0);
    const totalDuration = this.callHistory.reduce((sum, c) => sum + c.durationMs, 0);

    return {
      totalCalls: total,
      successRate: total > 0 ? successes / total : 0,
      totalInputTokens: totalInput,
      totalOutputTokens: totalOutput,
      averageDurationMs: total > 0 ? Math.round(totalDuration / total) : 0,
    };
  }

  // ── Private Methods ──────────────────────────────────────

  private async callLLM(
    systemPrompt: string,
    userPrompt: string,
    maxTokens: number,
    temperature: number,
  ): Promise<LLMDispatchResponse> {
    const startTime = Date.now();

    if (this.registry) {
      const executor = this.registry.resolveService<{
        getProviders(): Array<{
          id: string; name: string; provider: string; model: string;
          apiKey?: string; baseURL?: string; enabled: boolean; order: number;
          maxTokens: number; temperature: number; timeout: number;
        }>;
        execute?(input: string | { systemPrompt: string; prompt: string }, context?: Record<string, unknown>): Promise<{
          content: string; usage: { promptTokens: number; completionTokens: number };
          model: string; finishReason: string;
        }>;
      }>("agentModelExecutor");

      if (executor) {
        const providers = typeof executor.getProviders === "function" ? executor.getProviders().filter(p => p.enabled) : [];
        if (providers.length > 0) {
          const provider = providers[0];
          const result = await this.callLLMDirect(provider, systemPrompt, userPrompt, maxTokens, temperature);
          return result;
        }

        if (typeof executor.execute === "function") {
          const result = await executor.execute({ systemPrompt, prompt: userPrompt });
          return {
            content: result.content,
            model: result.model || "unknown",
            tokenUsage: { input: result.usage?.promptTokens ?? 0, output: result.usage?.completionTokens ?? 0 },
            finishReason: result.finishReason || "stop",
            durationMs: Date.now() - startTime,
          };
        }
      }
    }

    throw new Error("No LLM executor available. Ensure agentModelExecutor is registered in ServiceRegistry.");
  }

  /**
   * Direct LLM API call — bypasses chat() to avoid nested tool loops.
   */
  private async callLLMDirect(
    provider: {
      provider: string; model: string; apiKey?: string; baseURL?: string;
      maxTokens: number; temperature: number; timeout: number;
    },
    systemPrompt: string,
    userPrompt: string,
    maxTokens: number,
    temperature: number,
  ): Promise<LLMDispatchResponse> {
    const startTime = Date.now();

    // P1-1：anthropic 走 Messages API（/v1/messages）而非 OpenAI 兼容的
    // /v1/chat/completions——后者对 Anthropic 网关返回 404。两种协议按 provider
    // 分流构造端点，避免把 Messages 体打到 chat/completions。
    const apiURL = provider.provider === "anthropic"
      ? buildAnthropicMessagesUrl(provider.baseURL || "")
      : buildChatCompletionsUrl(provider.baseURL || "");

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (provider.apiKey) {
      if (provider.provider === "anthropic") {
        headers["x-api-key"] = provider.apiKey;
        headers["anthropic-version"] = "2023-06-01";
      } else {
        headers["Authorization"] = `Bearer ${provider.apiKey}`;
      }
    }

    let body: Record<string, unknown>;
    if (provider.provider === "anthropic") {
      body = {
        model: provider.model,
        system: systemPrompt,
        messages: [
          { role: "user", content: userPrompt },
        ],
        max_tokens: Math.max(1, maxTokens ?? provider.maxTokens ?? 4096),
        temperature: temperature ?? provider.temperature ?? 0.3,
      };
    } else {
      body = {
        model: provider.model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        max_tokens: Math.max(1, maxTokens ?? provider.maxTokens ?? 4096),
        temperature: temperature ?? provider.temperature ?? 0.3,
      };
    }

    const timeout = provider.timeout ?? 120000;
    // SSRF 防护：校验 LLM API URL，拒绝私网/回环地址（须在启动定时器前完成，
    // 否则不安全的 URL 会先触发 abort 定时器）
    assertSafeLlmUrl(apiURL);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);
    if (timeoutId.unref) timeoutId.unref();

    try {
      const response = await fetch(apiURL, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      // P1-3：拿到响应头后不清除超时。abort 信号贯穿到 body 读取阶段——
      // 否则响应头一到就 clearTimeout，body 读取不再受超时约束，慢速/挂死的
      // 响应流会让整个 dispatch 永久挂起（finally 已兜底清理定时器）。
      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        throw new Error(`LLM API HTTP ${response.status}: ${errorText.slice(0, 300)}`);
      }

      const data = await response.json() as LLMResponseJson;
      let content: string;
      let inputTokens: number;
      let outputTokens: number;
      let finishReason: string;
      if (provider.provider === "anthropic") {
        content = data.content?.[0]?.text || "";
        inputTokens = data.usage?.input_tokens || 0;
        outputTokens = data.usage?.output_tokens || 0;
        finishReason = data.stop_reason || "stop";
      } else {
        content = data.choices?.[0]?.message?.content || "";
        inputTokens = data.usage?.prompt_tokens || 0;
        outputTokens = data.usage?.completion_tokens || 0;
        finishReason = data.choices?.[0]?.finish_reason || "stop";
      }

      return {
        content,
        model: provider.model,
        tokenUsage: { input: inputTokens, output: outputTokens },
        durationMs: Date.now() - startTime,
        finishReason,
      };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private buildTaskPrompt(task: SubTask, additionalContext?: string): string {
    const parts: string[] = [];

    parts.push(`# 任务: ${task.name}`);
    parts.push("");
    parts.push(task.description);
    parts.push("");

    if (task.acceptanceCriteria.length > 0) {
      parts.push("## 验收标准");
      for (const criteria of task.acceptanceCriteria) {
        parts.push(`- ${criteria}`);
      }
      parts.push("");
    }

    if (task.context && Object.keys(task.context).length > 0) {
      parts.push("## 上下文信息");
      for (const [key, value] of Object.entries(task.context)) {
        parts.push(`- ${key}: ${JSON.stringify(value)}`);
      }
      parts.push("");
    }

    if (additionalContext) {
      parts.push("## 附加上下文");
      parts.push(additionalContext);
      parts.push("");
    }

    return parts.join("\n");
  }

  private parseResponse(response: LLMDispatchResponse, task: SubTask, durationMs: number): SubTaskResult {
    const content = response.content;

    // Extract code artifacts from the response
    const artifacts = this.extractArtifacts(content);
    
    // Extract issues/warnings from the response
    const issues = this.extractIssues(content);

    // Extract suggestions
    const suggestions = this.extractSuggestions(content);

    return {
      success: true,
      output: content,
      artifacts,
      issues,
      suggestions,
      tokenUsage: response.tokenUsage,
      durationMs,
      taskType: task.type,
    };
  }

  private extractArtifacts(content: string): string[] {
    const artifacts: string[] = [];
    // Extract file paths from code blocks
    const fileMatch = content.match(/(?:文件|file|path):\s*`?([^\s`]+\.\w+)`?/gi);
    if (fileMatch) {
      artifacts.push(...fileMatch.map(m => m.replace(/^(?:文件|file|path):\s*`?/i, "").replace(/`$/, "")));
    }
    // Extract code block language+content indicators
    const codeBlocks = content.match(/```\w+\n[\s\S]*?```/g);
    if (codeBlocks) {
      artifacts.push(`${codeBlocks.length} code blocks generated`);
    }
    return artifacts;
  }

  private extractIssues(content: string): string[] {
    const issues: string[] = [];
    const issuePatterns = [
      /(?:注意|warning|caution|issue|问题)[:：]\s*(.+)/gi,
      /(?:⚠️|⚠)\s*(.+)/g,
    ];
    for (const pattern of issuePatterns) {
      let match;
      while ((match = pattern.exec(content)) !== null) {
        issues.push(match[1].trim().substring(0, 200));
      }
    }
    return issues;
  }

  private extractSuggestions(content: string): string[] {
    const suggestions: string[] = [];
    const suggestionPatterns = [
      /(?:建议|suggestion|recommend)[:：]\s*(.+)/gi,
    ];
    for (const pattern of suggestionPatterns) {
      let match;
      while ((match = pattern.exec(content)) !== null) {
        suggestions.push(match[1].trim().substring(0, 200));
      }
    }
    return suggestions;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
    });
  }
}
