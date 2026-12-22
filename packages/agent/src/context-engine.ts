import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
// ★ P1 性能优化（2026-11 性能分析建议 3，分析稿已归档不入库）：估算结果 LRU 缓存。
// 同一段 system prompt / 历史消息在多轮、多估算点间反复计算，命中率可观。
import { estimateTokensCached } from "./token-estimate-cache";

export type PromptLayer = "frozen" | "ephemeral";

export interface PromptSection {
  content: string;
  layer: PromptLayer;
  name: string;
  tokenBudget?: number;
}

export interface FrozenPromptState {
  content: string;
  hash: string;
  sections: string[];
  builtAt: number;
}

export interface ContextConfig {
  workspacePath: string;
  maxContextTokens: number;
  reserveTokens: number;
  bootstrapFiles: string[];
  maxBootstrapFileChars: number;
  maxTotalBootstrapChars: number;
  promptMode: "full" | "minimal" | "none";
  timezone?: string;
  timeFormat?: "12" | "24";
  heartbeatEnabled?: boolean;
  heartbeatPrompt?: string;
  platformHint?: string;
}

export interface ContextAssemblyInput {
  conversationHistory: Array<{
    role: string;
    content: string | null;
    tool_calls?: unknown[];
    tool_call_id?: string;
    name?: string;
  }>;
  systemPrompt: string;
  skillsContext?: string;
  memoryContext?: string;
  compactionSummary?: string;
  pluginAppendContext?: string;
  pluginPrependContext?: string;
  currentTask?: string;
  /**
   * P0-3 缓存稳定化（2026-10-16）：用户时区（如 "Asia/Shanghai"）。设置后在
   * **ephemeral 尾部**追加「Today is: …」（天级，同日内字节恒定）。系统提示主体
   * 里不再有分钟级时钟——逐分钟翻转的 `Current time` 会击穿 provider 前缀缓存，
   * 易变内容全部放尾部。
   */
  userTimezone?: string;
  /**
   * 本次调用生效的上下文窗口（tokens）。
   *
   * 不传则回退到 `config.maxContextTokens`（历史默认 128000）。
   * 传入值应来自 `resolveContextWindow()`——即按**实际使用的模型**解析出的
   * 真实窗口（或用户的显式设置）。
   *
   * 为什么必须支持按调用传入：config.maxContextTokens 是 ContextEngine 初始化
   * 时的固定值，若不随模型变化，则 1M 窗口的模型仍会在 128k 处被静默截断
   * （丢弃即永久丢失），既浪费模型能力又对用户不可见。
   */
  maxContextTokens?: number;
}

export interface ContextAssemblyResult {
  messages: Array<{ role: string; content: string | null }>;
  tokenEstimate: number;
  truncated: boolean;
  loadedBootstrapFiles: string[];
  warnings: string[];
}

export interface LayeredContextResult extends ContextAssemblyResult {
  frozenContent: string;
  ephemeralContent: string;
  frozenHash: string;
  /**
   * ★ 2026-12-22 审计修复：CE 装配时 conversationHistory 的长度快照。
   * CE 路径下剪枝写回用 `fullHistory.length - sliceLen` 做位置映射，隐含
   * 假设「fullHistory 自装配后未变」；但装配后 closeInterruptedToolSequence
   * 可能 push 合成消息、compactConversationHistory 可能替换数组，长度变化
   * 会导致写回错位到错误条目。写回前以此快照校验，不一致则跳过本轮写回
   * （下轮重装配读取最新 history 后自然收敛）。
   */
  assemblyHistoryLength: number;
  cacheControlAnnotations: Array<{
    role: string;
    index: number;
    cache_control: { type: string };
  }>;
}

const DEFAULT_CONFIG: ContextConfig = {
  workspacePath: "data/workspace",
  maxContextTokens: 128000,
  reserveTokens: 4000,
  bootstrapFiles: ["AGENTS.md", "SOUL.md", "TOOLS.md", "IDENTITY.md", "USER.md"],
  maxBootstrapFileChars: 12000,
  maxTotalBootstrapChars: 60000,
  promptMode: "full",
};

export class ContextEngine {
  private config: ContextConfig;
  private frozenState: FrozenPromptState | null = null;
  private lastLoadedBootstrapFiles: string[] = [];

  constructor(config?: Partial<ContextConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  loadBootstrapFiles(extraFiles?: string[]): Array<{ path: string; content: string }> {
    const files: Array<{ path: string; content: string }> = [];
    const fileNames = extraFiles
      ? [...new Set([...this.config.bootstrapFiles, ...extraFiles])]
      : this.config.bootstrapFiles;
    let totalChars = 0;

    for (const fileName of fileNames) {
      const filePath = path.join(this.config.workspacePath, fileName);
      if (!fs.existsSync(filePath)) continue;

      try {
        let content = fs.readFileSync(filePath, "utf-8").trim();
        if (!content) continue;

        if (content.length > this.config.maxBootstrapFileChars) {
          content = content.slice(0, this.config.maxBootstrapFileChars) +
            `\n\n[Content truncated — read ${filePath} for full content]`;
        }

        if (totalChars + content.length > this.config.maxTotalBootstrapChars) {
          const remaining = this.config.maxTotalBootstrapChars - totalChars;
          if (remaining > 100) {
            content = content.slice(0, remaining) +
              `\n\n[Content truncated due to total bootstrap limit]`;
          } else {
            break;
          }
        }

        files.push({ path: fileName, content });
        totalChars += content.length;
      } catch (err) {
        process.stderr.write(`[ContextEngine] Failed to read bootstrap file ${filePath}:` + " " + err + "\n");
      }
    }

    // ★ 2026-12-21 审计修复：写回本轮实际加载的 bootstrap 文件列表，
    // 兑现 assembleContext 结果元信息 loadedBootstrapFiles 的语义
    // （此前字段声明后从未赋值，该元信息恒为空数组）。
    this.lastLoadedBootstrapFiles = files.map((f) => f.path);

    return files;
  }

  buildBootstrapContext(bootstrapFiles: Array<{ path: string; content: string }>): string {
    if (bootstrapFiles.length === 0) {
      return "[No bootstrap files loaded. Run setup to create initial configuration.]";
    }

    const sections: string[] = [];
    sections.push("## Project Context (from workspace bootstrap files)");
    sections.push("");

    for (const file of bootstrapFiles) {
      sections.push(`### ${file.path}`);
      sections.push("");
      sections.push(file.content);
      sections.push("");
    }

    return sections.join("\n");
  }

  buildFrozenPrefix(input: ContextAssemblyInput): FrozenPromptState {
    const sectionNames: string[] = [];
    let content = input.systemPrompt;
    sectionNames.push("systemPrompt");

    // P0-4（2026-10-26）：不再在此追加 bootstrap 文件——systemPrompt 由
    // buildSystemPrompt 构建时已通过 bootstrapManager.buildSystemPromptInjection
    // 注入了全部 bootstrap 内容（IDENTITY/SOUL/USER/AGENTS/TOOLS/HEARTBEAT）。
    // 旧代码在此重复加载并追加一遍，导致 bootstrap 内容在 CE frozen 段出现两次
    // → 既浪费 token 又使 CE/非-CE 两条路径的 frozen 字符串不一致（缓存全量失效）。
    // loadBootstrapFiles 仍保留供 assembleContext 的 messages 组装使用（非 system 段）。

    if (input.compactionSummary) {
      content += "\n\n## Previous Conversation Summary (Compacted)\n\n" + input.compactionSummary;
      sectionNames.push("compaction");
    }

    // P0-4：skillsContext 现在传入的是完整的 stableCapabilities 字符串
    // （含 "## Available Capabilities" 标题 + 工具说明 + web 工具策略 + skills prompt），
    // 与 llm-caller 非 CE fallback 路径的 stableSystemPrompt 后缀逐字节一致。
    // 不再添加 "## Available Skills" 标题——stableCapabilities 自带标题，
    // 避免 CE/非-CE 两条路径的 frozen 字符串不一致。
    if (input.skillsContext) {
      content += "\n\n" + input.skillsContext;
      sectionNames.push("skills");
    }

    if (input.memoryContext) {
      content += "\n\n## Relevant Memories\n\n" + input.memoryContext;
      sectionNames.push("memory");
    }

    if (input.pluginPrependContext) {
      content = input.pluginPrependContext + "\n\n" + content;
      sectionNames.unshift("pluginPrepend");
    }

    if (input.pluginAppendContext) {
      content += "\n\n" + input.pluginAppendContext;
      sectionNames.push("pluginAppend");
    }

    const hash = crypto.createHash("sha256").update(content).digest("hex");

    if (this.frozenState && this.frozenState.hash === hash) {
      return this.frozenState;
    }

    const state: FrozenPromptState = {
      content,
      hash,
      sections: sectionNames,
      builtAt: Date.now(),
    };

    this.frozenState = state;
    return state;
  }

  buildEphemeralSuffix(input: ContextAssemblyInput): string {
    const parts: string[] = [];

    if (this.config.timezone) {
      parts.push(`Current timezone: ${this.config.timezone} (${this.config.timeFormat ?? "24"}h format)`);
    }

    // P0-3：天级「今天是」已移至动态尾（dynamicSystemTail），此处不再重复。
    // 时区行是稳定信息，保留在易变尾部（同日内字节恒定）。
    if (input.userTimezone) {
      // 日期上下文由 dynamicSystemTail 携带——跨日变化不影响 frozen 缓存。
    }

    if (this.config.platformHint) {
      parts.push(`Platform: ${this.config.platformHint}`);
    }

    if (this.config.heartbeatEnabled && this.config.heartbeatPrompt) {
      parts.push(this.config.heartbeatPrompt);
    }

    // P0-3：Current task 已作为 user 消息单独推送（assembleContext 尾部），
    // 此处不再重复——避免同一文本在 system 尾和 user 消息中出现两次。
    // 去重后 ephemeral 尾更短，且不影响语义。

    return parts.length > 0 ? "\n\n" + parts.join("\n\n") : "";
  }

  invalidateFrozen(): void {
    this.frozenState = null;
  }

  getFrozenHash(): string | null {
    return this.frozenState ? this.frozenState.hash : null;
  }

  assembleContext(input: ContextAssemblyInput): LayeredContextResult {
    const messages: Array<{ role: string; content: string | null }> = [];
    const warnings: string[] = [];
    let truncated = false;

    // P0-4：loadBootstrapFiles 不再在 buildFrozenPrefix 中调用（systemPrompt 已含
    // bootstrap 内容），但仍在此调用以填充 lastLoadedBootstrapFiles（结果元信息）。
    this.loadBootstrapFiles();

    const frozen = this.buildFrozenPrefix(input);
    const ephemeralContent = this.buildEphemeralSuffix(input);
    const systemContent = frozen.content + ephemeralContent;

    messages.push({ role: "system", content: systemContent });

    let historyTokens = 0;
    // 下限保护：当系统提示词很大时 availableTokens 可能为负，
    // 负值会导致循环条件判断错误并强制 push 第一条消息，使上下文超出 maxContextTokens 限制。
    // Bug 7.1 修复：currentTask 在 line 281 会作为独立 user 消息加入 messages，
    // 但原 availableTokens 计算只扣除 systemContent（含 "Current task:" 前缀版本），
    // 未扣除作为 user 消息的 currentTask，导致实际 token 数超出预算。
    const currentTaskTokens = input.currentTask
      ? estimateTokensCached(input.currentTask)
      : 0;
    // 生效窗口：优先用本次调用解析出的真实模型窗口，回退到配置值。
    const effectiveMaxTokens =
      typeof input.maxContextTokens === "number" &&
      Number.isFinite(input.maxContextTokens) &&
      input.maxContextTokens > 0
        ? input.maxContextTokens
        : this.config.maxContextTokens;
    const availableTokens = Math.max(
      0,
      effectiveMaxTokens - estimateTokensCached(systemContent) - this.config.reserveTokens - currentTaskTokens,
    );

    const reversedHistory: typeof input.conversationHistory = [];

    for (let i = input.conversationHistory.length - 1; i >= 0; i--) {
      const msg = input.conversationHistory[i];
      // tool_calls 序列化结果也走缓存（同一历史对象在多轮间不变）
      const toolCallsStr = JSON.stringify(msg.tool_calls ?? {});
      const msgTokens = estimateTokensCached(msg.content ?? "") +
        (toolCallsStr ? estimateTokensCached(toolCallsStr) : 0);

      if (historyTokens + msgTokens > availableTokens) {
        // availableTokens 为 0 时不强制 push 第一条消息（上下文已满）
        if (reversedHistory.length === 0 && availableTokens > 0) {
          reversedHistory.push(msg);
          warnings.push("Context limit reached — some history was truncated");
          truncated = true;
        } else if (reversedHistory.length === 0 && availableTokens === 0) {
          warnings.push("Context limit reached — system prompt exceeds maxContextTokens, all history truncated");
          truncated = true;
        }
        break;
      }

      reversedHistory.push(msg);
      historyTokens += msgTokens;
    }

    for (let i = reversedHistory.length - 1; i >= 0; i--) {
      messages.push(reversedHistory[i]);
    }

    if (input.currentTask) {
      messages.push({ role: "user", content: input.currentTask });
    }

    const tokenEstimate = estimateTokensCached(
      messages.map((m) => m.content ?? "").join(""),
    );

    // ★ 2026-12-22 审计修复：警告须用与截断预算相同的生效窗口（effectiveMaxTokens），
    //   否则 1M 窗口模型在占用 ~10% 时即被 config 默认 128k 误报「999% of limit」。
    const maxTokens = effectiveMaxTokens;
    if (maxTokens > 0 && tokenEstimate > maxTokens * 0.8) {
      const pct = Math.min(999, Math.round((tokenEstimate / maxTokens) * 100));
      warnings.push(
        `Context at ${pct}% of limit — consider compacting`,
      );
    }

    // Anthropic prompt caching: system_and_3 策略
    // 借鉴 hermes-agent agent/prompt_caching.py apply_anthropic_cache_control：
    //   Anthropic 最多支持 4 个 cache_control 断点。最佳策略是：
    //   1 个 system prompt 断点 + 3 个最后的非 system 消息断点。
    //   这样可以缓存 ~75% 的输入 token，大幅降低成本。
    //   之前只用了 1/4 断点（仅 system），命中率远低于最优。
    //
    // P0-3 缓存稳定化（2026-10-16）：system 消息 = frozen + ephemeral 两段拼接。
    // 若存在稳定的 frozen 前缀，断点放在 boundary（frozen 末尾）而非整条 system 末尾：
    //   - 稳定主体逐轮字节不变 → 该断点命中（命中部分按 10% 计费）；
    //   - 尾部易变字节（时区尾注、记忆段等）只占 boundary..end 的一小段重价。
    const frozenBoundary =
      systemContent.length > 0 &&
      systemContent.startsWith(frozen.content) &&
      frozen.content.length > 0
        ? frozen.content.length
        : 0;
    const cacheControlAnnotations: Array<{
      role: string;
      index: number;
      cache_control: { type: string };
      /** 仅 system 断点：断点放在该字符偏移处（0 = 整条消息末尾，保持旧行为） */
      charOffset?: number;
    }> = [];

    // 断点 1: system 稳定前缀（如果存在）
    if (messages.length > 0 && messages[0].role === "system") {
      cacheControlAnnotations.push({
        role: "system",
        index: 0,
        cache_control: { type: "ephemeral" },
        charOffset: frozenBoundary,
      });
    }

    // 断点 2-4: 最后 3 条非 system 消息
    const remainingBreakpoints = 4 - cacheControlAnnotations.length;
    const nonSysIndices: number[] = [];
    for (let i = 0; i < messages.length; i++) {
      if (messages[i].role !== "system") {
        nonSysIndices.push(i);
      }
    }
    for (const idx of nonSysIndices.slice(-remainingBreakpoints)) {
      cacheControlAnnotations.push({
        role: messages[idx].role,
        index: idx,
        cache_control: { type: "ephemeral" },
      });
    }

    return {
      messages,
      tokenEstimate,
      truncated,
      loadedBootstrapFiles: this.lastLoadedBootstrapFiles,
      warnings,
      frozenContent: frozen.content,
      ephemeralContent,
      frozenHash: frozen.hash,
      // ★ 审计：装配时的历史长度快照，供剪枝写回校验 fullHistory 是否被改动
      assemblyHistoryLength: input.conversationHistory.length,
      cacheControlAnnotations,
    };
  }

  /**
   * CJK 感知的 Token 估算。
   *
   * 英文约 4 字符/token，中文约 1.5 字符/token，日韩文约 2 字符/token。
   * 通过统计 CJK 字符数量动态调整比例，比固定 chars/4 更准确。
   * 参考：GPT-4 tokenizer 中 "你好" = 2 tokens（2 chars → 2 tokens，而非 0.5）
   */
  estimateTokens(text: string): number {
    if (!text) return 0;
    let cjkCount = 0;
    let otherCount = 0;
    for (const ch of text) {
      const code = ch.codePointAt(0)!;
      // CJK 统一表意文字 + 扩展A + 日文假名 + 韩文音节
      if (
        (code >= 0x4e00 && code <= 0x9fff) ||   // CJK 统一表意
        (code >= 0x3400 && code <= 0x4dbf) ||   // CJK 扩展A
        (code >= 0x3040 && code <= 0x30ff) ||   // 日文假名
        (code >= 0xac00 && code <= 0xd7af)      // 韩文音节
      ) {
        cjkCount++;
      } else {
        otherCount++;
      }
    }
    // CJK: ~1.5 chars/token; 其他: ~4 chars/token
    return Math.ceil(cjkCount / 1.5 + otherCount / 4);
  }

  /**
   * 是否需要压缩历史。
   * @param maxContextTokens 本次生效的窗口；不传则回退到 config.maxContextTokens。
   *        必须与 assembleContext 使用同一个窗口，否则会出现
   *        "1M 模型在 128k 就判定该压缩" 的错配。
   */
  needsCompaction(
    conversationHistory: Array<{ role: string; content: string | null }>,
    systemPrompt: string,
    maxContextTokens?: number,
  ): boolean {
    const historyTokens = conversationHistory.reduce(
      (sum, m) => sum + estimateTokensCached(m.content ?? ""),
      0,
    );
    const systemTokens = estimateTokensCached(systemPrompt);
    const totalEstimate = systemTokens + historyTokens;
    const effectiveMax =
      typeof maxContextTokens === "number" &&
      Number.isFinite(maxContextTokens) &&
      maxContextTokens > 0
        ? maxContextTokens
        : this.config.maxContextTokens;

    return totalEstimate > effectiveMax * 0.75;
  }

  getAvailableTokens(currentContext: string, maxContextTokens?: number): number {
    const used = estimateTokensCached(currentContext);
    const effectiveMax =
      typeof maxContextTokens === "number" &&
      Number.isFinite(maxContextTokens) &&
      maxContextTokens > 0
        ? maxContextTokens
        : this.config.maxContextTokens;
    return Math.max(0, effectiveMax - used - this.config.reserveTokens);
  }

  estimateMessagesTokens(
    messages: Array<{ role: string; content: string | null }>,
  ): number {
    return messages.reduce((sum, m) => {
      let tokens = estimateTokensCached(m.content ?? "");
      tokens += 4;
      return sum + tokens;
    }, 0);
  }

  updateConfig(updates: Partial<ContextConfig>): void {
    this.config = { ...this.config, ...updates };
  }

  getConfig(): Readonly<ContextConfig> {
    return this.config;
  }

  setWorkspacePath(workspacePath: string): void {
    this.config.workspacePath = workspacePath;
    if (!fs.existsSync(workspacePath)) {
      fs.mkdirSync(workspacePath, { recursive: true });
    }
  }
}
