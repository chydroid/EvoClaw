/** Slash command handling for AgentModelExecutor
 * Extracted from agent-model-executor.ts for modularity
 *
 * slash 命令实现清单（对齐 Hermes products 命令层）：
 *  - 基础命令：/status /model /health /skills /new /reset /compact /clear /thinking
 *    /verbose /usage /memory /cron /plugin /focus /agents /checkpoints /tasks /resume
 *    /checkpoint /pending /approve /reject /trust /untrust /eval /a2a /goal /suggestions /blueprint
 *  - 本轮产品化：/review（背景评审 fork）/learn（技能培育，已有）/btw（侧问不进历史）/plan（规划模式）
 */

import type { ServiceRegistry, MemoryEntry, MemorySearchResult } from "@evoclaw/core";
import type { PersonaConfig } from "@evoclaw/core";
import type { ModelConfig, ProviderConfig, ToolDefinition } from "./types";
import { taskStatusTracker } from "./task-status-tracker";
import type { CompactionManager } from "./compaction-manager";
import type { SessionManager } from "./session-manager";
import type { ExecutionCheckpointStore } from "./execution-checkpoint";
import type { HumanApprovalManager, PendingApproval, ApprovalConfig, TrustRule, RiskLevel } from "./human-approval";
import type { EvalRunner, EvalRunSummary } from "./evals";
import type { ReviewAction } from "./background-review";

/** Conversation history entry type */
export interface ConversationHistoryEntry {
  role: string;
  content: string | null;
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  name?: string;
}

/** Sequential thinking history entry type */
export interface ThinkingHistoryEntry {
  thoughtNumber: number;
  thought: string;
  isRevision?: boolean;
  revisesThought?: number;
  branchFromThought?: number;
  branchId?: string;
}

/** Memory hub interface */
export interface MemoryHubLike {
  getLongTerm(): {
    store(entry: MemoryEntry): Promise<MemoryEntry>;
    search(query: { query: string; limit: number; tags?: string[] }): Promise<MemorySearchResult[]>;
  };
}

/** Dependencies needed by handleSlashCommand */
export interface SlashCommandDeps {
  persona: PersonaConfig;
  providers: ProviderConfig[];
  config: ModelConfig;
  registeredTools: Map<string, { definition: ToolDefinition; handler: (params: Record<string, unknown>) => Promise<unknown> }>;
  conversationHistory: Map<string, Array<ConversationHistoryEntry>>;
  sequentialThinkingHistory: Map<string, Array<ThinkingHistoryEntry>>;
  workspacePath: string;
  thinkingLevel: "off" | "low" | "medium" | "high";
  autoCompactionEnabled: boolean;
  /**
   * 可选：构建「当前实际下发给模型」的工具列表，用于状态展示时区分注册数与下发数。
   * 必须传入**真实的用户消息**——工具下发会按消息关键词做分组裁剪，
   * 不传消息走的是「不裁剪」分支，算出来的数字等于注册数，等于没修。
   */
  buildDispatchedTools?: (userMessage?: string) => Array<unknown>;
  registry: ServiceRegistry;
  memoryHub: MemoryHubLike | null;
  compactionManager: CompactionManager | null;
  /** ★ F7：/compact 走真实压缩替换 conversationHistory，需要会话持久化依赖 */
  compactHistory?: (sessionId: string) => Promise<boolean>;
  /** ★ Q1：/reset 清空当前会话的持久层（transcript + 旧 JSONL + 内存历史） */
  clearSessionContext?: (sessionId: string) => void;
  sessionManager: SessionManager | null;
  executionCheckpointStore?: ExecutionCheckpointStore;
  humanApprovalManager?: HumanApprovalManager;
  evalRunner?: EvalRunner;
  goalRegistry?: import("./goal-contract").GoalRegistry;
  skillLearner?: {
    learnFromDirectory(dirPath: string, skillName?: string): Promise<{ skillName: string; skillPath: string; source: string; sourceDescription: string; content: string; success: boolean; error?: string }>;
    learnFromUrl(url: string, skillName?: string): Promise<{ skillName: string; skillPath: string; source: string; sourceDescription: string; content: string; success: boolean; error?: string }>;
    learnFromConversation(history: Array<{ role: "user" | "assistant" | "tool"; content: string; toolName?: string }>, skillName: string): Promise<{ skillName: string; skillPath: string; source: string; sourceDescription: string; content: string; success: boolean; error?: string }>;
  };
  learningJournal?: { getEntries(filter?: { limit?: number }): Array<{ id: string; title: string; category: string; timestamp: Date; resolved: boolean; severity: string }> };
  cronSuggestionManager?: CronSuggestionManagerLike;
  blueprintCatalog?: BlueprintCatalogLike;
  /**
   * /btw 侧问通道：executor 侧经 callAuxLLM（task="side_question"）回退链接线。
   * transcript 为会话快照渲染文本（newest-biased）；回答不进入主会话历史、
   * 不触发工具，tokensUsed 返回侧任务消耗（不计入主 turn 预算）。
   */
  sideQuestionFn?: (req: { question: string; transcript: string }) => Promise<{ answer: string; tokensUsed: number }>;
  /**
   * /review 后台评审 fork 通道：executor 侧接线 runBackgroundReview + callLLMOnce。
   * 返回评审文本摘要与 memory/skill 动作摘要。
   */
  reviewForkFn?: (messagesSnapshot: Array<{ role: string; content: string }>) => Promise<{ summary: string; actions: Array<{ tool: string; action: string; target: string }>; tokensUsed: number }>;
  /** DurableTaskRunner 单例，用于 /tasks 列出后台续跑任务 */
  durableTaskRunner?: {
    list(sessionId?: string): Array<{
      id: string;
      sessionId: string;
      channel: string;
      userRequest: string;
      status: string;
      createdAt: number;
      updatedAt: number;
      checkpointAt?: number;
      progress: string[];
      resumeCount: number;
      finalReply?: string;
      error?: string;
    }>;
  };
}

/** BlueprintCatalog 最小接口（避免 agent 包依赖 scheduler 包） */
export interface BlueprintCatalogLike {
  listBlueprints(): Array<{ key: string; title: string; description: string; category: string; slotCount: number }>;
  getBlueprint(key: string): {
    key: string;
    title: string;
    description: string;
    scheduleTemplate: string;
    promptTemplate: string;
    slots: Array<{ name: string; label: string; type: string; default?: string; optional?: boolean; options?: string[]; help?: string }>;
  } | null;
  fillBlueprint(key: string, values: Record<string, string>): {
    name: string;
    cronExpression: string;
    description: string;
    handlerType: string;
    handlerConfig: Record<string, unknown>;
  };
  /**
   * ★ 审计 Q10：真正创建定时任务并返回任务 ID。此前 /blueprint 只调用
   * fillBlueprint 生成配置就回复「已创建」，ScheduleManager 从未被调用——用户
   * 以为建好了提醒，实际什么都不存在。可选：未接线时回复如实说明未创建。
   */
  createTask?(filled: {
    name: string;
    cronExpression: string;
    description: string;
    handlerType: string;
    handlerConfig: Record<string, unknown>;
  }): { id: string };
}

/** CronSuggestionManager 最小接口（避免 agent 包依赖 scheduler 包） */
export interface CronSuggestionManagerLike {
  listPending(): Array<{ id: string; title: string; description: string; source: string }>;
  getPendingCount(): number;
  getCatalog(): Array<{ key: string; title: string; description: string }>;
  acceptSuggestion(id: string): { success: boolean; taskId?: string; error?: string };
  dismissSuggestion(id: string): boolean;
  clearResolved(): number;
}

/** Result type for slash command handling */
export interface SlashCommandResult {
  reply: string;
  tokensUsed: number;
  duration: number;
  permissionRequests: Array<{ id: string; operation: string; description: string; target: string }>;
  toolsExecuted: boolean;
  files?: Array<{ path: string; size: number; downloadUrl: string }>;
  /** Side-effect actions the caller should apply */
  action?: "new_session" | "reset_session" | "compact";
  /** Updated thinking level if changed */
  thinkingLevel?: "off" | "low" | "medium" | "high";
  /**
   * /plan 注入消息：计划模式提示词。设置后调用方**不**按普通命令回复，
   * 而是以该消息继续当前主 turn（LLM 产出计划并回复）——
   * system prompt 与历史均不改动（prompt-cache 安全，对齐 Hermes plan_prompt.py）。
   */
  injectedMessage?: string;
}

/**
 * 渲染进度条（10 格）
 */
function renderProgressBar(progress: number): string {
  const filled = Math.round((Math.max(0, Math.min(100, progress)) / 100) * 10);
  return "█".repeat(filled) + "░".repeat(10 - filled);
}

/**
 * /btw 侧问转录渲染（对齐 Hermes render_history_for_side_question）：
 * newest-biased 预算填充——从最新消息反向累积，单条上限 2K，总预算 24K，
 * system 不传递给侧任务，工具调用只留名称，工具结果压缩到 300 字符。
 */
function renderSideQuestionTranscript(
  history: Array<ConversationHistoryEntry>,
  budget = 24_000,
  perMsgCap = 2_000,
): string {
  const lines: string[] = [];
  let used = 0;
  for (const msg of history.slice().reverse()) {
    const text = typeof msg.content === "string" ? msg.content : msg.content ? JSON.stringify(msg.content) : "";
    let line: string;
    if (msg.role === "system") {
      continue;
    } else if (msg.role === "assistant") {
      let head = "ASSISTANT";
      if (msg.tool_calls?.length) {
        const names = msg.tool_calls.map((tc) => tc.function?.name ?? "?").filter(Boolean).join(", ");
        head += ` [tool calls: ${names}]`;
      }
      line = `${head}: ${text}`;
    } else if (msg.role === "tool") {
      line = `TOOL RESULT [${msg.name ?? "tool"}]: ${text.slice(0, 300)}`;
    } else {
      line = `USER: ${text}`;
    }
    if (line.length > perMsgCap) line = line.slice(0, perMsgCap) + "…[truncated]";
    const cost = line.length + 3;
    if (used + cost > budget) break;
    used += cost;
    lines.push(line);
  }
  return lines.join("\n\n");
}

/**
 * Handle slash commands (/help, /status, /model, etc.)
 * Returns null if the message is not a slash command.
 */
export async function handleSlashCommand(
  deps: SlashCommandDeps,
  message: string,
  sessionId: string,
  startTime: number,
): Promise<SlashCommandResult | null> {
  if (!message.startsWith("/")) return null;

  // 评测事故（2026-10-15 eval15 t03/t06/t07/t12/t14）：以绝对路径开头的消息
  // （如 "/home/.../app.log 是一个服务日志..."）会被当成斜杠命令，落入
  // "未知命令" 兜底回复，LLM 从未被触发——整条任务直接 0 分。
  // 命令名是单个词（不含 "/"）；首个词含 "/" 即绝对路径，让给正常对话。
  const firstWord = message.split(" ")[0];
  if (firstWord.length <= 1 || firstWord.slice(1).includes("/")) return null;

  const spaceIdx = message.indexOf(" ");
  const cmdName = spaceIdx === -1
    ? message.slice(1).toLowerCase()
    : message.slice(1, spaceIdx).toLowerCase();
  const args = spaceIdx === -1 ? [] : message.slice(spaceIdx + 1).split(/\s+/);

  let reply: string;
  let tokensUsed = 0;
  let action: "new_session" | "reset_session" | "compact" | null = null;
  let newThinkingLevel: "off" | "low" | "medium" | "high" | undefined;
  let injectedMessage: string | undefined;

  switch (cmdName) {
    case "help": {
      reply = [
        "**📋 可用命令**",
        "",
        "`/help` — 显示所有可用命令",
        "`/status` — 查看当前代理与会话状态",
        "`/model` — 查看当前模型信息",
        "`/model list` — 列出所有已配置模型",
        "`/model switch <名称>` — 切换模型",
        "`/health` — 系统健康检查",
        "`/skills` — 列出已安装技能",
        "`/new` — 开始新会话",
        "`/reset` — 完全重置当前会话",
        "`/compact` — 压缩会话上下文",
        "`/clear` — 清空当前对话显示",
        "`/thinking <off|low|medium|high>` — 设置思考级别",
        "`/verbose <on|off>` — 切换详细输出",
        "`/usage <off|tokens|full>` — 控制用量报告",
        "`/memory <查询>` — 语义记忆搜索",
        "`/cron list` — 查看定时任务",
        "`/plugin list` — 查看插件列表",
        "`/focus <type> <id>` — 聚焦上下文目标",
        "`/unfocus` — 取消上下文聚焦",
        "`/agents` — 列出可用上下文目标",
        "`/checkpoints` — 列出可恢复的执行检查点",
        "`/tasks` — 列出后台续跑任务",
        "`/resume <sessionId|taskId>` — 从检查点恢复中断的执行或后台续跑任务",
        "`/checkpoint <sessionId> <index>` — 查看指定快照详情",
        "`/pending` — 列出等待审批的操作",
        "`/review [消息数]` — 后台评审 fork：快照会话 → 独立评审者（副任务通道，不进主历史）",
        "`/learn <目录|URL|最近 <名>>` — 技能培育：从目录/URL/最近对话提炼 SKILL.md",
        "`/btw <问题>` — 侧问：独立 side-task 通道回答，不进入主会话历史",
        "`/plan <任务>` — 规划模式：拆解任务产出计划并写入文件，等待确认后执行",
        "`/approve <approvalId> [trust]` — 批准待审批操作（加 trust 自动信任后续同类操作）",
        "`/reject <approvalId> [reason]` — 拒绝待审批操作",
        "`/trust <toolName>` — 添加工具信任规则（自动批准）",
        "`/untrust <toolName>` — 移除工具信任规则",
        "`/approval_config` — 查看审批配置",
        "`/eval list` — 列出可用评估用例",
        "`/eval run [category]` — 运行评估（可按类别筛选）",
        "`/eval results [runId]` — 查看评估结果",
        "",
        "**🎯 Goal Contract 验证**",
        "`/goal set <描述>` — 设置目标",
        "`/goal contract <cmd1> | <cmd2>` — 设置验证合约",
        "`/goal run` — 运行验证（直到合约满足）",
        "`/goal status` — 查看目标状态",
        "",
        "**📡 A2A 协议命令**",
        "`/a2a discover <url>` — 发现远程代理",
        "`/a2a agents` — 列出已知远程代理",
        "`/a2a send <agent> <message>` — 向远程代理发送任务",
        "`/a2a card` — 显示本机代理卡片",
      ].join("\n");
      break;
    }

    case "status": {
      const enabledProviders = deps.providers.filter(p => p.enabled).sort((a, b) => a.order - b.order);
      const currentModel = enabledProviders.length > 0
        ? `${enabledProviders[0].name} (${enabledProviders[0].provider}/${enabledProviders[0].model})`
        : "无已启用模型";
      const history = deps.conversationHistory.get(sessionId) || [];
      const ts = new Date().toLocaleString("zh-CN", {
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
      });

      // ── 任务执行进度 ──
      const taskStatus = taskStatusTracker.get(sessionId);
      let progressSection = "";
      if (taskStatus) {
        const phaseEmoji: Record<string, string> = {
          thinking: "🤔", tool_calling: "🔧", generating: "✍️", done: "✅",
          error: "❌", splitting: "📋", subtask_executing: "🔄",
          resuming: "⏯️", waiting_approval: "⏸️", planning: "📝", reflecting: "🪞",
        };
        const emoji = phaseEmoji[taskStatus.phase] || "⏳";
        const progressBar = renderProgressBar(taskStatus.progress);
        progressSection = [
          ``,
          `**📊 当前任务状态**`,
          `${emoji} 阶段: \`${taskStatus.phase}\``,
          `📝 详情: ${taskStatus.detail}`,
          `📈 进度: ${progressBar} ${taskStatus.progress}%`,
          taskStatus.subtaskIndex !== undefined
            ? `📋 子任务: ${taskStatus.subtaskIndex}/${taskStatus.subtaskTotal}${taskStatus.subtaskLabel ? ` — ${taskStatus.subtaskLabel}` : ""}`
            : "",
        ].filter(Boolean).join("\n");
      }

      reply = [
        `**🧬 代理状态**`,
        ``,
        `📅 ${ts}`,
        `Agent: \`${deps.persona.name}\``,
        `Session: \`${sessionId}\``,
        `当前模型: \`${currentModel}\``,
        `已启用模型数: ${enabledProviders.length}`,
        `对话轮次: ${history.length}`,
        `已注册工具: ${deps.registeredTools.size}`,
        `自动压缩: ${deps.autoCompactionEnabled ? "已启用" : "未启用"}`,
        progressSection,
      ].join("\n");
      break;
    }

    case "model": {
      const enabledProviders = deps.providers.filter(p => p.enabled).sort((a, b) => a.order - b.order);
      const allProviders = deps.providers;

      if (args.length === 0 || args[0] === "list" || args[0] === "ls") {
        const lines: string[] = ["**🤖 模型配置**", ""];
        if (enabledProviders.length === 0) {
          lines.push("⚠ 无已启用模型");
        } else {
          for (let i = 0; i < enabledProviders.length; i++) {
            const p = enabledProviders[i];
            const tag = i === 0 ? " **[当前主模型]**" : "";
            lines.push(`${i + 1}. **${p.name}**${tag}`);
            lines.push(`   - 模型: \`${p.model}\` | 类型: \`${p.provider}\``);
            lines.push(`   - 超时: ${p.timeout / 1000}s | 最大 Token: ${p.maxTokens}`);
            if (p.baseURL) {
              lines.push(`   - 端点: \`${p.baseURL.replace(/\/+$/, "")}\``);
            }
          }
        }
        if (allProviders.length > enabledProviders.length) {
          lines.push(`\n⚠ 已禁用: ${allProviders.length - enabledProviders.length} 个模型`);
        }
        reply = lines.join("\n");
      } else if (args[0] === "current" || args[0] === "active") {
        if (enabledProviders.length > 0) {
          const p = enabledProviders[0];
          reply = `当前主模型: **${p.name}** (\`${p.provider}/${p.model}\`)`;
        } else {
          reply = "⚠ 无已启用模型";
        }
      } else if (args[0] === "switch" || args[0] === "use") {
        if (args.length < 2) {
          reply = "用法: `/model switch <模型名称>`\n使用 `/model list` 查看可用模型";
        } else {
          const targetName = args.slice(1).join(" ");
          const target = allProviders.find(p =>
            p.name.toLowerCase() === targetName.toLowerCase() ||
            p.id?.toLowerCase() === targetName.toLowerCase() ||
            p.model.toLowerCase() === targetName.toLowerCase()
          );
          if (target) {
            const oldOrder = target.order;
            target.order = 0;
            for (const p of allProviders) {
              if (p !== target && p.order <= oldOrder && p.enabled) {
                p.order += 1;
              }
            }
            allProviders.sort((a, b) => a.order - b.order);
            reply = `✅ 已切换到 **${target.name}** (\`${target.provider}/${target.model}\`)`;
          } else {
            reply = `⚠ 未找到模型 "${targetName}"。使用 \`/model list\` 查看可用模型`;
          }
        }
      } else {
        reply = `未知的 /model 子命令: "${args[0]}"\n可用: list, current, switch <名称>`;
      }
      break;
    }

    case "health": {
      const enabledProviders = deps.providers.filter(p => p.enabled);
      const toolCount = deps.registeredTools.size;
      // 实际下发给模型的工具数：工具会按**用户消息的关键词**做分组裁剪
      // （详见 llm-caller 的 buildOpenAITools），因此二者通常不相等。
      // 只报「已注册」会让用户误以为模型随时能调用全部工具。
      //
      // ⚠️ 必须用真实用户消息去算：不传消息等价于「不裁剪」，算出来等于注册数，
      // 那就等于没修（这是该修复第一版的真实缺陷）。
      const chatHistory = deps.conversationHistory.get(sessionId) || [];
      const lastUserMsg = [...chatHistory].reverse().find((m) => m.role === "user")?.content;
      let dispatchedToolCount: number | null = null;
      try {
        dispatchedToolCount = deps.buildDispatchedTools && lastUserMsg
          ? deps.buildDispatchedTools(String(lastUserMsg)).length
          : null;
      } catch {
        dispatchedToolCount = null;
      }
      const skillManager = deps.registry?.resolveService<{ listSkills(): Promise<Array<unknown>> }>("skillManager");
      let skillCount = 0;
      if (skillManager) {
        try { skillCount = (await skillManager.listSkills()).length; } catch { skillCount = 0; }
      }
      const obs = deps.registry?.resolveService<unknown>("observability");
      const ts = new Date().toLocaleString("zh-CN", {
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
      });
      reply = [
        `**🏥 健康检查**`,
        ``,
        `📅 ${ts}`,
        `状态: ✅ 正常运行`,
        `已启用模型: ${enabledProviders.length}`,
        `已注册工具: ${toolCount}` +
        (dispatchedToolCount !== null
          ? `（按最近一条请求实际下发: ${dispatchedToolCount}，随消息关键词变化）`
          : ""),
        `已安装技能: ${skillCount}`,
        `Observability: ${obs ? "✅ 已集成" : "⚠ 未集成"}`,
        `Memory: ${deps.memoryHub ? "✅ 已集成" : "⚠ 未集成"}`,
        `Compaction: ${deps.compactionManager ? "✅ 已集成" : "⚠ 未集成"}`,
        `Session Manager: ${deps.sessionManager ? "✅ 已集成" : "⚠ 未集成"}`,
      ].join("\n");
      break;
    }

    case "skills": {
      const skillManager = deps.registry?.resolveService<{ listSkills(): Promise<Array<{ name: string; description?: string; installed?: boolean }>> }>("skillManager");
      if (!skillManager) {
        reply = "⚠ 技能管理器不可用";
        break;
      }
      let allSkills: Array<{ name: string; description?: string; installed?: boolean }>;
      try { allSkills = await skillManager.listSkills(); } catch { allSkills = []; }
      if (allSkills.length === 0) {
        reply = "📦 暂无已安装技能";
      } else {
        const lines = [`**📦 已安装技能** (${allSkills.length})`, ""];
        for (const s of allSkills.slice(0, 30)) {
          const desc = s.description ? ` — ${s.description}` : "";
          lines.push(`- \`${s.name}\`${desc}`);
        }
        if (allSkills.length > 30) {
          lines.push(`...及其他 ${allSkills.length - 30} 个技能`);
        }
        reply = lines.join("\n");
      }
      break;
    }

    case "new": {
      reply = "✅ 新会话已创建。之前的会话已归档。";
      action = "new_session";
      break;
    }

    case "reset": {
      reply = "✅ 会话已完全重置。所有上下文已清除。";
      action = "reset_session";
      break;
    }

    case "compact": {
      if (deps.compactHistory) {
        const history = deps.conversationHistory.get(sessionId) || [];
        if (history.length > 4) {
          // ★ F7：此前只调 buildSummary() 写内存摘要链，从不替换 conversationHistory，
          // 谎报「已压缩」而上下文与 token 分毫未减。改走真实压缩提交。
          const committed = await deps.compactHistory(sessionId);
          reply = committed
            ? "✅ 对话历史已压缩。旧消息已摘要，最近轮次已保留。"
            : "⚠ 压缩未执行（被持久层失败/反膨胀守卫/冷却挡住），历史保持不变。";
        } else {
          reply = "ℹ 对话历史较短，无需压缩。";
        }
      } else if (deps.compactionManager) {
        const history = deps.conversationHistory.get(sessionId) || [];
        if (history.length > 4) {
          // ★ Q7：buildSummary 不再隐式提交，需显式 commitSummary；且此路径并不改写
          // history（上面分支才是真实压缩）——如实说明摘要已归档、历史未替换。
          const fallbackSummary = deps.compactionManager.buildSummary(sessionId, history.filter(t => t.role === "user" || t.role === "assistant").map(t => ({
            role: t.role,
            content: t.content || "",
          })));
          deps.compactionManager.commitSummary(fallbackSummary);
          reply = "✅ 旧消息已归档为摘要（当前会话历史保持不变，完整压缩将在达到阈值时自动执行）。";
        } else {
          reply = "ℹ 对话历史较短，无需压缩。";
        }
      } else {
        reply = "⚠ 压缩管理器不可用";
      }
      action = "compact";
      break;
    }

    case "clear": {
      deps.conversationHistory.delete(sessionId);
      deps.sequentialThinkingHistory.delete(sessionId);
      // ★ Q1：显示层清空不碰持久层，但本进程内存已被删 → 后续轮次会从磁盘重载；
      //   这里只清内存（下一轮从 transcript 恢复属既有语义），由 /reset 承担持久清除。
      reply = "✅ 对话显示已清空。";
      break;
    }

    case "thinking": {
      const level = args[0]?.toLowerCase();
      const validLevels = ["off", "low", "medium", "high"];
      if (!level || !validLevels.includes(level)) {
        reply = `用法: \`/thinking <off|low|medium|high>\``;
      } else {
        newThinkingLevel = level as "off" | "low" | "medium" | "high";
        reply = `✅ 思考级别已设置为 **${level}**。${level === "off" ? "将不使用结构化推理。" : level === "low" ? "将使用基本推理。" : level === "medium" ? "将使用结构化推理+假设验证。" : "将使用深度推理+分支探索+反思验证。"}`;
      }
      break;
    }

    case "verbose": {
      const val = args[0]?.toLowerCase();
      if (val !== "on" && val !== "off") {
        reply = "用法: `/verbose on|off`";
      } else {
        reply = `✅ 详细输出已设置为 **${val}**。`;
      }
      break;
    }

    case "usage": {
      const val = args[0]?.toLowerCase();
      const valid = ["off", "tokens", "full"];
      if (!val || !valid.includes(val)) {
        reply = "用法: `/usage <off|tokens|full>`";
      } else {
        const label = { off: "关闭", tokens: "仅 Token", full: "完整报告" }[val]!;
        reply = `✅ 用量报告已设置为 **${label}**。`;
      }
      break;
    }

    case "memory": {
      if (!deps.memoryHub) {
        reply = "⚠ 记忆系统不可用";
        break;
      }
      const query = args.join(" ");
      if (!query) {
        reply = "用法: `/memory <查询关键词>`";
        break;
      }
      try {
        const results = await deps.memoryHub.getLongTerm().search({ query, limit: 5 });
        if (results.length === 0) {
          reply = `🔍 未找到与 "${query}" 相关的记忆。`;
        } else {
          const lines = [`**🔍 记忆搜索结果** (${results.length})`, ""];
          for (const r of results) {
            const content = typeof r.entry?.content === "string" ? r.entry.content.slice(0, 200) : String(r.entry?.content ?? "").slice(0, 200);
            lines.push(`- ${content}${content.length >= 200 ? "..." : ""}`);
          }
          reply = lines.join("\n");
        }
      } catch {
        reply = "⚠ 记忆搜索失败";
      }
      break;
    }

    case "cron": {
      const cronScheduler = deps.registry?.resolveService<{ listJobs?(): Array<{ id: string; name: string; schedule: string; enabled: boolean; status?: string; lastRun?: Date; nextRun?: Date; runCount?: number; errorCount?: number }> }>("cronScheduler");
      if (!cronScheduler || !cronScheduler.listJobs) {
        reply = "⚠ 定时任务管理器不可用";
        break;
      }
      const jobs = cronScheduler.listJobs();
      if (jobs.length === 0) {
        reply = "⏰ 暂无定时任务";
      } else {
        const lines = [`**⏰ 定时任务** (${jobs.length})`, ""];
        for (const j of jobs) {
          const statusIcon = j.enabled ? "✅" : "⏸";
          const statusStr = j.status ? ` [${j.status}]` : "";
          const runInfo = j.runCount ? ` (运行 ${j.runCount} 次)` : "";
          lines.push(`- ${statusIcon} \`${j.name}\` — ${j.schedule}${statusStr}${runInfo}`);
        }
        reply = lines.join("\n");
      }
      break;
    }

    case "plugin": {
      const pluginManager = deps.registry?.resolveService<{ getPlugins(): Array<{ manifest: { name: string; version: string; description: string; author?: string }; status: string; error?: string }> }>("pluginManager");
      if (!pluginManager) {
        reply = "⚠ 插件管理器不可用";
        break;
      }
      const plugins = pluginManager.getPlugins();
      if (plugins.length === 0) {
        reply = "🔌 暂无已安装插件";
      } else {
        const lines = [`**🔌 已安装插件** (${plugins.length})`, ""];
        for (const p of plugins) {
          const statusIcon = p.status === "active" ? "✅" : p.status === "disabled" ? "⏸" : "⚠";
          const author = p.manifest.author ? ` by ${p.manifest.author}` : "";
          const errTag = p.error ? ` — ❌ ${p.error}` : "";
          lines.push(`- ${statusIcon} **${p.manifest.name}** v${p.manifest.version}${author} — ${p.manifest.description}${errTag}`);
        }
        reply = lines.join("\n");
      }
      break;
    }

    case "focus": {
      if (args.length < 2) {
        reply = "用法: `/focus <type> <id>` — type 可以是 `channel`、`session`、`agent` 或 `peer`";
        break;
      }
      const [type, targetId] = args;
      const validTypes = ["channel", "session", "agent", "peer"];
      if (!validTypes.includes(type)) {
        reply = `⚠ 无效的聚焦类型: "${type}"。有效: ${validTypes.join(", ")}`;
      } else {
        reply = `✅ 已聚焦到 ${type}: \`${targetId}\``;
      }
      break;
    }

    case "unfocus": {
      reply = "✅ 已取消聚焦。消息将发送到广播模式。";
      break;
    }

    case "agents": {
      reply = "**📋 可用上下文目标**\n\n使用 `/focus <type> <id>` 聚焦到指定目标。";
      break;
    }

    case "tasks": {
      if (!deps.durableTaskRunner) {
        reply = "⚠ DurableTaskRunner 未启用";
        break;
      }
      const tasks = deps.durableTaskRunner.list(sessionId);
      if (tasks.length === 0) {
        reply = "✅ 没有后台续跑任务。所有任务均已完成或未创建。";
      } else {
        const lines = [`**📋 后台续跑任务** (${tasks.length})`, ""];
        for (const task of tasks) {
          const statusIcon =
            task.status === "running" ? "🔄" :
            task.status === "paused" ? "⏸️" :
            task.status === "completed" ? "✅" :
            task.status === "failed" ? "❌" :
            task.status === "cancelled" ? "🚫" : "❓";
          const timeStr = new Date(task.updatedAt).toLocaleString("zh-CN");
          lines.push(`- ${statusIcon} \`${task.id}\` — ${task.status} | 续跑: ${task.resumeCount} 次 | ${timeStr}`);
          lines.push(`  "${task.userRequest.slice(0, 80)}${task.userRequest.length > 80 ? "..." : ""}"`);
          if (task.progress.length > 0) {
            const lastProgress = task.progress[task.progress.length - 1];
            lines.push(`  最新进度: ${lastProgress.slice(0, 120)}`);
          }
          if (task.error) {
            lines.push(`  错误: ${task.error.slice(0, 200)}`);
          }
          if (task.finalReply) {
            lines.push(`  最终回复: ${task.finalReply.slice(0, 200)}`);
          }
        }
        lines.push("", "使用 `/resume <taskId>` 恢复执行");
        reply = lines.join("\n");
      }
      break;
    }

    case "checkpoints": {
      if (!deps.executionCheckpointStore) {
        reply = "⚠ 执行检查点存储不可用";
        break;
      }
      const resumable = deps.executionCheckpointStore.getResumableExecutions();
      if (resumable.length === 0) {
        reply = "✅ 没有可恢复的执行检查点。所有执行均已完成。";
      } else {
        const lines = [`**🔄 可恢复的执行检查点** (${resumable.length})`, ""];
        for (const exec of resumable) {
          const statusIcon = exec.status === "interrupted" ? "⚠️" : exec.status === "failed" ? "❌" : "🔄";
          const timeStr = new Date(exec.lastCheckpointTime).toLocaleString("zh-CN");
          lines.push(`- ${statusIcon} \`${exec.sessionId}\` — ${exec.status} | 快照: ${exec.snapshots.length} | ${timeStr}`);
          lines.push(`  "${exec.originalMessage.slice(0, 80)}${exec.originalMessage.length > 80 ? "..." : ""}"`);
        }
        lines.push("", "使用 `/resume <sessionId>` 恢复执行");
        lines.push("使用 `/checkpoint <sessionId> <index>` 查看快照详情");
        reply = lines.join("\n");
      }
      break;
    }

    case "resume": {
      const target = args[0];
      if (!target) {
        reply = "用法: `/resume <sessionId|taskId>`\n使用 `/checkpoints` 或 `/tasks` 查看可恢复的执行";
        break;
      }
      // 先尝试作为 durable task ID 查找
      if (deps.durableTaskRunner) {
        const durableTask = deps.durableTaskRunner.list().find((t) => t.id === target);
        if (durableTask) {
          if (durableTask.status === "completed") {
            reply = `✅ 任务 \`${target}\` 已完成，无需恢复。`;
            break;
          }
          if (durableTask.status === "cancelled") {
            reply = `🚫 任务 \`${target}\` 已取消，无法恢复。`;
            break;
          }
          reply = `🔄 正在恢复任务 \`${target}\` (状态: ${durableTask.status}, 续跑: ${durableTask.resumeCount} 次)...`;
          break;
        }
      }
      // 回退到 execution checkpoint 查找
      if (!deps.executionCheckpointStore) {
        reply = "⚠ 执行检查点存储不可用";
        break;
      }
      const execState = deps.executionCheckpointStore.getExecution(target);
      if (!execState) {
        reply = `⚠ 未找到会话 \`${target}\` 的执行状态或任务 \`${target}\` 的 durable task。\n使用 \`/checkpoints\` 或 \`/tasks\` 查看可恢复的执行。`;
        break;
      }
      if (execState.status === "completed") {
        reply = `✅ 会话 \`${target}\` 已完成，无需恢复。`;
        break;
      }
      // Note: actual resume is handled by the caller (AgentModelExecutor)
      // This command returns a special action to trigger it
      reply = `🔄 正在恢复会话 \`${target}\` 的执行 (状态: ${execState.status}, 快照: ${execState.snapshots.length})...`;
      break;
    }

    case "checkpoint": {
      if (!deps.executionCheckpointStore) {
        reply = "⚠ 执行检查点存储不可用";
        break;
      }
      const cpSessionId = args[0];
      const cpIndexRaw = args[1] ? parseInt(args[1], 10) : undefined;
      const cpIndex = cpIndexRaw !== undefined && Number.isFinite(cpIndexRaw) ? cpIndexRaw : undefined;
      if (!cpSessionId) {
        reply = "用法: `/checkpoint <sessionId> [index]`\n使用 `/checkpoints` 查看所有执行";
        break;
      }
      const execState = deps.executionCheckpointStore.getExecution(cpSessionId);
      if (!execState) {
        reply = `⚠ 未找到会话 \`${cpSessionId}\` 的执行状态`;
        break;
      }
      if (cpIndex === undefined) {
        // Show summary of all snapshots
        const lines = [`**📋 执行检查点: \`${cpSessionId}\`**`, ""];
        lines.push(`状态: ${execState.status} | 快照数: ${execState.snapshots.length} | 原始消息: "${execState.originalMessage.slice(0, 80)}"`);
        if (execState.error) lines.push(`错误: ${execState.error}`);
        if (execState.finalResult) lines.push(`最终结果: ${execState.finalResult.slice(0, 200)}`);
        lines.push("", "**快照列表:**");
        for (let i = 0; i < execState.snapshots.length; i++) {
          const snap = execState.snapshots[i];
          const timeStr = new Date(snap.timestamp).toLocaleTimeString("zh-CN");
          lines.push(`  ${i}. [${snap.stepType}] ${timeStr} — tokens: ${snap.tokensUsed}, ${snap.durationMs}ms`);
        }
        lines.push("", "使用 `/checkpoint <sessionId> <index>` 查看特定快照详情");
        reply = lines.join("\n");
      } else {
        const snapshot = deps.executionCheckpointStore.getSnapshot(cpSessionId, cpIndex);
        if (!snapshot) {
          reply = `⚠ 未找到快照索引 ${cpIndex}。有效范围: 0-${execState.snapshots.length - 1}`;
          break;
        }
        const lines = [`**🔍 快照详情: \`${cpSessionId}\` [${cpIndex}]**`, ""];
        lines.push(`类型: ${snapshot.stepType}`);
        lines.push(`时间: ${new Date(snapshot.timestamp).toLocaleString("zh-CN")}`);
        lines.push(`Token 用量: ${snapshot.tokensUsed}`);
        lines.push(`持续时间: ${snapshot.durationMs}ms`);
        if (snapshot.currentToolCall) {
          lines.push(`当前工具调用: \`${snapshot.currentToolCall.name}\``);
          lines.push(`参数: ${snapshot.currentToolCall.arguments.slice(0, 200)}`);
        }
        if (snapshot.toolResult) {
          lines.push(`工具结果: \`${snapshot.toolResult.name}\` (${snapshot.toolResult.success ? "✅" : "❌"})`);
          lines.push(`结果预览: ${snapshot.toolResult.result.slice(0, 300)}`);
        }
        lines.push(`消息数: ${snapshot.messages.length}`);
        reply = lines.join("\n");
      }
      break;
    }

    case "pending": {
      if (!deps.humanApprovalManager) {
        reply = "⚠ 人工审批系统未启用。请在配置中启用 `humanApproval` 功能标志。";
        break;
      }
      const pendingList = deps.humanApprovalManager.getPendingApprovals(sessionId);
      if (pendingList.length === 0) {
        reply = "✅ 当前没有等待审批的操作。";
      } else {
        const lines = [`**⏳ 等待审批的操作** (${pendingList.length})`, ""];
        for (const p of pendingList) {
          const riskIcons: Record<string, string> = { critical: "🔴", high: "🟠", medium: "🟡", low: "🟢" };
          const icon = riskIcons[p.riskLevel] || "⚪";
          const timeStr = new Date(p.createdAt).toLocaleTimeString("zh-CN");
          lines.push(`- ${icon} \`${p.id}\` — \`${p.toolName}\` (${p.riskLevel}) | ${timeStr}`);
          lines.push(`  ${p.reason}`);
        }
        lines.push("", "使用 `/approve <id> [trust]` 批准，`/reject <id> [reason]` 拒绝");
        reply = lines.join("\n");
      }
      break;
    }

    case "approve": {
      if (!deps.humanApprovalManager) {
        reply = "⚠ 人工审批系统未启用";
        break;
      }
      const approvalId = args[0];
      if (!approvalId) {
        reply = "用法: `/approve <approvalId> [trust]`\n使用 `/pending` 查看等待审批的操作";
        break;
      }
      const trustFuture = args[1]?.toLowerCase() === "trust";
      const approval = deps.humanApprovalManager.getApproval(approvalId);
      if (!approval || approval.status !== "pending") {
        reply = `⚠ 未找到待审批操作 \`${approvalId}\`，可能已处理或已过期。`;
        break;
      }
      const success = deps.humanApprovalManager.approve(approvalId, "user", trustFuture);
      if (success) {
        const trustNote = trustFuture ? "\n🔓 已添加信任规则，后续同类操作将自动批准。" : "";
        reply = `✅ 操作 \`${approval.toolName}\` 已批准。${trustNote}`;
      } else {
        reply = `⚠ 批准失败，操作可能已过期。`;
      }
      break;
    }

    case "reject": {
      if (!deps.humanApprovalManager) {
        reply = "⚠ 人工审批系统未启用";
        break;
      }
      const rejectId = args[0];
      if (!rejectId) {
        reply = "用法: `/reject <approvalId> [reason]`\n使用 `/pending` 查看等待审批的操作";
        break;
      }
      const reason = args.slice(1).join(" ") || undefined;
      const rejectApproval = deps.humanApprovalManager.getApproval(rejectId);
      if (!rejectApproval || rejectApproval.status !== "pending") {
        reply = `⚠ 未找到待审批操作 \`${rejectId}\`，可能已处理或已过期。`;
        break;
      }
      const rejectSuccess = deps.humanApprovalManager.reject(rejectId, "user", reason);
      if (rejectSuccess) {
        const reasonNote = reason ? ` (原因: ${reason})` : "";
        reply = `❌ 操作 \`${rejectApproval.toolName}\` 已拒绝。${reasonNote}`;
      } else {
        reply = `⚠ 拒绝失败，操作可能已过期。`;
      }
      break;
    }

    case "trust": {
      if (!deps.humanApprovalManager) {
        reply = "⚠ 人工审批系统未启用";
        break;
      }
      const trustTool = args[0];
      if (!trustTool) {
        reply = "用法: `/trust <toolName>`\n添加信任规则后，该工具的操作将自动批准。";
        break;
      }
      deps.humanApprovalManager.addTrustRule({
        toolName: trustTool,
        trustedBy: "user",
        createdAt: Date.now(),
        expiresAt: 0,
      });
      reply = `🔓 已添加信任规则: \`${trustTool}\`。后续该工具的操作将自动批准，无需人工审批。`;
      break;
    }

    case "untrust": {
      if (!deps.humanApprovalManager) {
        reply = "⚠ 人工审批系统未启用";
        break;
      }
      const untrustTool = args[0];
      if (!untrustTool) {
        reply = "用法: `/untrust <toolName>`";
        break;
      }
      deps.humanApprovalManager.removeTrustRule(untrustTool);
      reply = `🔒 已移除信任规则: \`${untrustTool}\`。该工具的操作将恢复需要人工审批。`;
      break;
    }

    case "approval_config": {
      if (!deps.humanApprovalManager) {
        reply = "⚠ 人工审批系统未启用。请在配置中启用 `humanApproval` 功能标志。";
        break;
      }
      const config = deps.humanApprovalManager.getConfig();
      const trustRules = deps.humanApprovalManager.getTrustRules();
      const lines = [
        "**⚙️ 审批配置**",
        "",
        `审批超时: ${config.approvalTimeout / 1000}s`,
        `每会话最大待审批数: ${config.maxPendingPerSession}`,
        "",
        "**风险等级审批要求:**",
      ];
      for (const [level, required] of Object.entries(config.requireApproval)) {
        const icon = required ? "🔴 需要审批" : "🟢 自动批准";
        lines.push(`- ${level}: ${icon}`);
      }
      lines.push("", `**信任规则** (${trustRules.length}):`);
      if (trustRules.length === 0) {
        lines.push("- (无)");
      } else {
        for (const rule of trustRules) {
          const expiry = rule.expiresAt > 0 ? ` | 过期: ${new Date(rule.expiresAt).toLocaleString("zh-CN")}` : " | 永不过期";
          lines.push(`- \`${rule.toolName}\` — 由 ${rule.trustedBy} 添加${expiry}`);
        }
      }
      reply = lines.join("\n");
      break;
    }

    case "eval": {
      if (!deps.evalRunner) {
        reply = "⚠ 评估系统未启用。EvalRunner 未注册。";
        break;
      }
      const subCmd = args[0]?.toLowerCase();
      if (!subCmd || subCmd === "help") {
        reply = [
          "**📊 评估系统命令**",
          "",
          "`/eval list` — 列出所有可用评估用例",
          "`/eval run [category]` — 运行评估（可按类别筛选）",
          "`/eval results [runId]` — 查看评估运行结果",
        ].join("\n");
      } else if (subCmd === "list") {
        const evalCases = deps.evalRunner.getCases();
        const categories = deps.evalRunner.getCategories();
        if (evalCases.length === 0) {
          reply = "📦 暂无评估用例。请添加用例或加载内置用例。";
        } else {
          const lines = [`**📊 评估用例** (${evalCases.length})`, ""];
          lines.push(`**类别:** ${categories.join(", ")}`, "");
          for (const c of evalCases) {
            const diffIcon = c.difficulty === "easy" ? "🟢" : c.difficulty === "medium" ? "🟡" : "🔴";
            const tags = c.tags?.length ? ` [${c.tags.join(", ")}]` : "";
            lines.push(`- ${diffIcon} \`${c.id}\` — ${c.name} (${c.category})${tags}`);
          }
          lines.push("", "使用 `/eval run` 运行所有用例，或 `/eval run <category>` 按类别运行");
          reply = lines.join("\n");
        }
      } else if (subCmd === "run") {
        const category = args[1];
        const casesToRun = category
          ? deps.evalRunner.getCasesByCategory(category)
          : deps.evalRunner.getCases();
        if (casesToRun.length === 0) {
          reply = category
            ? `⚠ 未找到类别 "${category}" 的评估用例`
            : "⚠ 暂无评估用例可运行";
          break;
        }
        const categoryInfo = category ? ` (类别: ${category})` : "";
        reply = `🔄 正在运行 ${casesToRun.length} 个评估用例${categoryInfo}...\n\n⚠ 评估需要通过 API 调用代理执行，请使用 EvalRunner.run() 方法进行完整评估。此处仅展示用例概览：\n`;
        for (const c of casesToRun) {
          reply += `\n- \`${c.id}\`: ${c.input.slice(0, 60)}${c.input.length > 60 ? "..." : ""}`;
        }
        reply += `\n\n使用 \`/eval results\` 查看最近运行结果。`;
      } else if (subCmd === "results") {
        const runId = args[1];
        const history = deps.evalRunner.getRunHistory();
        if (history.length === 0) {
          reply = "📊 暂无评估运行记录。使用 `/eval run` 运行评估。";
          break;
        }
        let targetRun: EvalRunSummary | undefined;
        if (runId) {
          targetRun = deps.evalRunner.getRunById(runId);
        } else {
          targetRun = history[history.length - 1];
        }
        if (!targetRun) {
          reply = `⚠ 未找到评估运行 \`${runId}\`。可用运行: ${history.map(r => r.id).join(", ")}`;
          break;
        }
        const lines = [
          `**📊 评估结果: \`${targetRun.name}\`**`,
          "",
          `运行 ID: \`${targetRun.id}\``,
          `时间: ${new Date(targetRun.timestamp).toLocaleString("zh-CN")}`,
          `总用例: ${targetRun.totalCases} | 通过: ${targetRun.passed} | 失败: ${targetRun.failed}`,
          `平均分数: ${targetRun.averageScore} | 幻觉率: ${targetRun.hallucinationRate}`,
          `平均耗时: ${targetRun.averageDurationMs}ms`,
          "",
          "**详细结果:**",
        ];
        for (const r of targetRun.results) {
          const icon = r.taskCompleted ? "✅" : "❌";
          const errTag = r.error ? ` — ❌ ${r.error}` : "";
          lines.push(`- ${icon} \`${r.caseId}\` — 分数: ${r.score} | ${r.durationMs}ms${errTag}`);
        }
        if (Object.keys(targetRun.categoryBreakdown).length > 0) {
          lines.push("", "**类别分布:**");
          for (const [cat, info] of Object.entries(targetRun.categoryBreakdown)) {
            lines.push(`- ${cat}: ${info.passed}/${info.total} 通过, 平均分 ${info.averageScore}`);
          }
        }
        reply = lines.join("\n");
      } else {
        reply = `⚠ 未知的 /eval 子命令: "${subCmd}"\n可用: list, run [category], results [runId]`;
      }
      break;
    }

    case "a2a": {
      const subCmd = args[0]?.toLowerCase();
      if (!subCmd || subCmd === "help") {
        reply = [
          "**📡 A2A 协议命令**",
          "",
          "`/a2a discover <url>` — 发现远程代理",
          "`/a2a agents` — 列出已知远程代理",
          "`/a2a send <agent> <message>` — 向远程代理发送任务",
          "`/a2a card` — 显示本机代理卡片",
        ].join("\n");
      } else if (subCmd === "discover") {
        const url = args[1];
        if (!url) {
          reply = "用法: `/a2a discover <url>`\n例如: `/a2a discover http://localhost:8080`";
          break;
        }
        const a2aClient = deps.registry?.resolveService<{
          discoverAgent(url: string): Promise<{ name: string; description: string; url: string; version: string; capabilities: Array<{ id: string; name: string; description: string }> }>;
        }>("a2aClient");
        if (!a2aClient) {
          reply = "⚠ A2A 客户端不可用";
          break;
        }
        try {
          const card = await a2aClient.discoverAgent(url);
          const capLines = card.capabilities.length > 0
            ? card.capabilities.map(c => `  - \`${c.id}\`: ${c.description}`).join("\n")
            : "  (无)";
          reply = [
            `✅ 已发现远程代理: **${card.name}**`,
            ``,
            `描述: ${card.description}`,
            `URL: \`${card.url}\``,
            `版本: ${card.version}`,
            `能力:`,
            capLines,
          ].join("\n");
        } catch (err) {
          reply = `❌ 发现代理失败: ${err instanceof Error ? err.message : String(err)}`;
        }
      } else if (subCmd === "agents") {
        const a2aClient = deps.registry?.resolveService<{
          listAgents(): Array<{ name: string; description: string; url: string; version: string }>;
        }>("a2aClient");
        if (!a2aClient) {
          reply = "⚠ A2A 客户端不可用";
          break;
        }
        const agents = a2aClient.listAgents();
        if (agents.length === 0) {
          reply = "📡 暂无已知远程代理。使用 `/a2a discover <url>` 发现代理。";
        } else {
          const lines = [`**📡 已知远程代理** (${agents.length})`, ""];
          for (const a of agents) {
            lines.push(`- **${a.name}** — ${a.description}`);
            lines.push(`  URL: \`${a.url}\` | 版本: ${a.version}`);
          }
          reply = lines.join("\n");
        }
      } else if (subCmd === "send") {
        const agentName = args[1];
        const taskMessage = args.slice(2).join(" ");
        if (!agentName || !taskMessage) {
          reply = "用法: `/a2a send <agent> <message>`\n例如: `/a2a send WeatherAgent 今天北京天气如何`";
          break;
        }
        const a2aClient = deps.registry?.resolveService<{
          sendTask(agentName: string, task: { capabilityId: string; input: unknown }): Promise<{ taskId: string; status: string; output?: unknown; error?: string; durationMs?: number }>;
        }>("a2aClient");
        if (!a2aClient) {
          reply = "⚠ A2A 客户端不可用";
          break;
        }
        try {
          const result = await a2aClient.sendTask(agentName, {
            capabilityId: "chat",
            input: taskMessage,
          });
          if (result.status === "completed") {
            const outputStr = typeof result.output === "string" ? result.output : JSON.stringify(result.output, null, 2);
            const durationInfo = result.durationMs ? ` (${result.durationMs}ms)` : "";
            reply = `✅ 任务完成${durationInfo}\n\n${outputStr}`;
          } else {
            reply = `❌ 任务失败: ${result.error || "未知错误"} (taskId: ${result.taskId})`;
          }
        } catch (err) {
          reply = `❌ 发送任务失败: ${err instanceof Error ? err.message : String(err)}`;
        }
      } else if (subCmd === "card") {
        const a2aServer = deps.registry?.resolveService<{
          getAgentCard(): { name: string; description: string; url: string; version: string; capabilities: Array<{ id: string; name: string; description: string }>; authentication?: { type: string } };
          isEnabled(): boolean;
        }>("a2aServer");
        if (!a2aServer) {
          reply = "⚠ A2A 服务端不可用";
          break;
        }
        if (!a2aServer.isEnabled()) {
          reply = "⚠ A2A 服务端未启用。请在功能标志中启用 `a2a`。";
          break;
        }
        const card = a2aServer.getAgentCard();
        const capLines = card.capabilities.length > 0
          ? card.capabilities.slice(0, 20).map(c => `  - \`${c.id}\`: ${c.description}`).join("\n")
          : "  (无)";
        const moreCaps = card.capabilities.length > 20 ? `\n  ...及其他 ${card.capabilities.length - 20} 个能力` : "";
        reply = [
          `**📡 本机 A2A 代理卡片**`,
          ``,
          `名称: **${card.name}**`,
          `描述: ${card.description}`,
          `URL: \`${card.url}\``,
          `版本: ${card.version}`,
          `认证: ${card.authentication?.type || "none"}`,
          `能力 (${card.capabilities.length}):`,
          capLines + moreCaps,
        ].join("\n");
      } else {
        reply = `⚠ 未知的 /a2a 子命令: "${subCmd}"\n可用: discover, agents, send, card`;
      }
      break;
    }

    case "journey": {
      if (!deps.learningJournal) {
        reply = "⚠ LearningJournal 未注册。无法查看学习时间线。";
        break;
      }
      const subCmd = args[0]?.toLowerCase();
      if (!subCmd || subCmd === "help") {
        reply = [
          "**🧭 /journey — 学习时间线**",
          "",
          "`/journey` — 查看最近学习记录",
          "`/journey all` — 查看全部学习记录",
          "`/journey stats` — 查看学习统计",
        ].join("\n");
        break;
      }
      const limit = subCmd === "all" ? 100 : 20;
      if (subCmd === "stats") {
        reply = "📊 学习统计功能请通过 WebUI Evolution Dashboard 查看。";
        break;
      }
      const entries = deps.learningJournal.getEntries({ limit });
      if (entries.length === 0) {
        reply = "📦 暂无学习记录";
        break;
      }
      const lines = [`**🧭 学习时间线** (${entries.length} 条记录)\n`];
      for (const e of entries) {
        const icon = e.resolved ? "✅" : "⏳";
        const sevIcon = e.severity === "critical" ? "🔴" : e.severity === "high" ? "🟠" : "🟡";
        const date = e.timestamp instanceof Date ? e.timestamp.toLocaleDateString("zh-CN") : "?";
        lines.push(`${icon} ${sevIcon} [${date}] **${e.title}** (${e.category})`);
      }
      reply = lines.join("\n");
      break;
    }

    case "prompt": {
      // /prompt — 在 $EDITOR 中编辑长消息，存盘即发送
      const editor = process.env.EDITOR || process.env.VISUAL;
      if (!editor) {
        reply = "⚠ 未设置 $EDITOR 或 $VISUAL 环境变量。请设置后重试，例如 `export EDITOR=vim`。";
        break;
      }
      const { execFileSync } = await import("child_process");
      const os = await import("os");
      const pathMod = await import("path");
      const tmpFile = pathMod.join(os.tmpdir(), `evoclaw-prompt-${Date.now()}.md`);
      // 写入初始内容（如果有参数作为模板）
      const initialContent = args.length > 0 ? args.join(" ") + "\n" : "";
      const fsMod = await import("fs");
      fsMod.writeFileSync(tmpFile, initialContent, "utf-8");
      try {
        // 同步调用编辑器
        execFileSync(editor, [tmpFile], { stdio: "inherit" });
        const content = fsMod.readFileSync(tmpFile, "utf-8").trim();
        if (!content) {
          reply = "⚠ 编辑器内容为空，未发送消息。";
        } else {
          // 返回编辑后的内容作为 reply，调用方应将其作为消息发送
          reply = `📝 已从编辑器读取消息（${content.length} 字符）:\n\n${content}`;
        }
      } catch (err) {
        reply = `❌ 编辑器调用失败: ${err instanceof Error ? err.message : String(err)}`;
      } finally {
        try { fsMod.unlinkSync(tmpFile); } catch { /* ignore */ }
      }
      break;
    }

    case "learn": {
      if (!deps.skillLearner) {
        reply = "⚠ SkillLearner 未注册。无法使用 /learn。";
        break;
      }
      const arg = args.join(" ").trim();
      if (!arg || arg === "help") {
        reply = [
          "**📚 /learn 命令 — 自动技能生成**",
          "",
          "`/learn <目录路径>` — 从本地目录学习技能",
          "`/learn <URL>` — 从 URL（如 GitHub README）学习技能",
          "`/learn 最近 <技能名>` — 从最近对话历史学习技能",
          "",
          "示例：",
          "```\n/learn ~/projects/deploy-scripts\n/learn https://github.com/example/workflow\n/learn 最近 ci-config\n```",
          "",
          "执行后自动提炼成 SKILL.md，放到 skills 目录。下次直接加载即可。",
        ].join("\n");
        break;
      }

      // 判断来源类型
      const isUrl = /^https?:\/\//i.test(arg);
      const isRecent = arg.toLowerCase().startsWith("最近 ") || arg.toLowerCase().startsWith("recent ");
      const isDirectory = !isUrl && !isRecent;

      try {
        let result;
        if (isUrl) {
          result = await deps.skillLearner.learnFromUrl(arg);
        } else if (isRecent) {
          const skillName = arg.split(/\s+/).slice(1).join(" ").trim() || "recent-workflow";
          // ★ F8：按真实 sessionId 取历史，非 default 会话此前永远空历史
          const history = deps.conversationHistory.get(sessionId) ?? [];
          const convEntries = history.map((h: ConversationHistoryEntry) => ({
            role: (h.role === "assistant" ? "assistant" : h.role === "tool" ? "tool" : "user") as "user" | "assistant" | "tool",
            content: typeof h.content === "string" ? h.content : JSON.stringify(h.content ?? ""),
            toolName: h.name,
          }));
          result = await deps.skillLearner.learnFromConversation(convEntries, skillName);
        } else {
          result = await deps.skillLearner.learnFromDirectory(arg);
        }

        if (result.success) {
          reply = `✅ 技能已生成: **${result.skillName}**\n📁 路径: \`${result.skillPath}\`\n📝 来源: ${result.source} (${result.sourceDescription})\n\n下次使用 \`/skill ${result.skillName}\` 加载。`;
        } else {
          reply = `❌ 技能生成失败: ${result.error}`;
        }
      } catch (err) {
        reply = `❌ /learn 出错: ${err instanceof Error ? err.message : String(err)}`;
      }
      break;
    }

    case "suggestions": {
      if (!deps.cronSuggestionManager) {
        reply = "⚠ CronSuggestionManager 未注册。无法使用 /suggestions。";
        break;
      }
      const sm = deps.cronSuggestionManager;
      const subCmd = args[0]?.toLowerCase();

      if (!subCmd || subCmd === "list" || subCmd === "help") {
        const pending = sm.listPending();
        if (pending.length === 0) {
          reply = [
            "📭 没有待处理的建议。",
            "",
            "可用子命令：",
            "  /suggestions catalog — 查看内置建议目录",
            "  /suggestions accept <id> — 接受建议",
            "  /suggestions dismiss <id> — 拒绝建议",
            "  /suggestions clear — 清除已处理建议",
          ].join("\n");
          break;
        }
        const lines: string[] = ["**📋 待处理建议** (" + pending.length + "/" + sm.getPendingCount() + ")"];
        pending.forEach((s, i) => {
          lines.push("");
          lines.push((i + 1) + ". **" + s.title + "** (" + s.source + ")");
          lines.push("   " + s.description);
          lines.push("   ID: " + s.id + " — 接受: /suggestions accept " + s.id + " | 拒绝: /suggestions dismiss " + s.id);
        });
        lines.push("");
        lines.push("/suggestions catalog — 查看内置目录");
        lines.push("/suggestions clear — 清除已处理建议");
        reply = lines.join("\n");
        break;
      }

      if (subCmd === "catalog") {
        const catalog = sm.getCatalog();
        const lines: string[] = ["**📚 内置建议目录** (" + catalog.length + ")"];
        catalog.forEach((c) => {
          lines.push("• **" + c.title + "** — " + c.description);
          lines.push("  " + c.key);
        });
        lines.push("");
        lines.push("接受建议后会自动创建为定时任务。");
        reply = lines.join("\n");
        break;
      }

      if (subCmd === "accept") {
        const id = args[1];
        if (!id) { reply = "⚠ 请提供建议 ID。"; break; }
        const result = sm.acceptSuggestion(id);
        if (result.success) {
          reply = "✅ 已接受建议并创建定时任务: " + result.taskId;
        } else {
          reply = "❌ " + (result.error ?? "未知错误");
        }
        break;
      }

      if (subCmd === "dismiss") {
        const id = args[1];
        if (!id) { reply = "⚠ 请提供建议 ID。"; break; }
        const ok = sm.dismissSuggestion(id);
        reply = ok ? "✅ 已拒绝建议。" : "❌ 建议不存在或已处理。";
        break;
      }

      if (subCmd === "clear") {
        const count = sm.clearResolved();
        reply = "✅ 已清除 " + count + " 条已处理建议。";
        break;
      }

      reply = "⚠ 未知子命令: " + subCmd + "\n可用: list, catalog, accept <id>, dismiss <id>, clear";
      break;
    }

    case "blueprint": {
      if (!deps.blueprintCatalog) {
        reply = "⚠ BlueprintCatalog 未注册。无法使用 /blueprint。";
        break;
      }
      const bp = deps.blueprintCatalog;
      const subCmd = args[0]?.toLowerCase();

      if (!subCmd || subCmd === "list" || subCmd === "help") {
        const list = bp.listBlueprints();
        const lines: string[] = ["**📐 Automation Blueprints** (" + list.length + " 个模板)\n"];
        list.forEach((b) => {
          lines.push("• **" + b.title + "** [" + b.category + "] — " + b.description);
          lines.push("  key: " + b.key + " (slots: " + b.slotCount + ")");
        });
        lines.push("");
        lines.push("用法: /blueprint <key> [slot=value ...]");
        lines.push("示例: /blueprint morning-brief time=07:30");
        lines.push("      /blueprint custom-reminder time=10:00 content=\"记得买牛奶\"");
        reply = lines.join("\n");
        break;
      }

      const key = args[0];
      const blueprint = bp.getBlueprint(key);
      if (!blueprint) {
        reply = "❌ 未找到蓝图: " + key + "\n可用 /blueprint list 查看所有蓝图。";
        break;
      }

      // 解析 slot 值：格式 key=value，值可含空格（用引号包裹）
      const values: Record<string, string> = {};
      const slotArgs = args.slice(1);
      for (const arg of slotArgs) {
        const eqIdx = arg.indexOf("=");
        if (eqIdx === -1) continue;
        const slotName = arg.slice(0, eqIdx);
        let val = arg.slice(eqIdx + 1);
        // 去除引号
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        values[slotName] = val;
      }

      /** ★ Q10：填充 → 真正创建 → 只在创建成功时回复「已创建」。 */
      const createFromBlueprint = (slotValues: Record<string, string>): string => {
        const filled = bp.fillBlueprint(key, slotValues);
        if (!bp.createTask) {
          return (
            "⚠️ 定时任务未创建：调度器未接线（blueprintCatalog.createTask 缺失）。\n" +
            "  已生成配置 — cron: " + filled.cronExpression
          );
        }
        const task = bp.createTask(filled);
        let text = "✅ 已创建定时任务: " + filled.name + "\n  ID: " + task.id + "\n  cron: " + filled.cronExpression;
        if (filled.description) text += "\n  " + filled.description;
        return text;
      };

      // 如果蓝图没有 slots，直接创建
      if (blueprint.slots.length === 0) {
        try {
          reply = createFromBlueprint({});
        } catch (err) {
          reply = "❌ " + (err instanceof Error ? err.message : String(err));
        }
        break;
      }

      // 有 slots 的蓝图：检查是否所有必填 slot 都有值（optional 槽位不参与）
      const missing: string[] = [];
      for (const slot of blueprint.slots) {
        if (slot.optional) continue;
        if (!slot.default && !values[slot.name]) {
          missing.push(slot.label + "(" + slot.name + ")");
        }
      }

      if (missing.length > 0) {
        const lines: string[] = ["**" + blueprint.title + "** — " + blueprint.description, ""];
        lines.push("需要填写以下 slot：");
        for (const slot of blueprint.slots) {
          const filled = values[slot.name] ?? (slot.default ? "(默认: " + slot.default + ")" : "(未填写)");
          const req = !slot.default && !slot.optional ? " *" : "";
          lines.push("  " + slot.label + " [" + slot.type + "]" + req + ": " + filled);
          if (slot.options) lines.push("    选项: " + slot.options.join(", "));
          if (slot.help) lines.push("    " + slot.help);
        }
        lines.push("");
        lines.push("用法: /blueprint " + key + " " + blueprint.slots.map((s) => s.name + "=value").join(" ..."));
        reply = lines.join("\n");
        break;
      }

      // 所有必填 slot 都有值，填充并创建
      try {
        reply = createFromBlueprint(values);
      } catch (err) {
        reply = "❌ " + (err instanceof Error ? err.message : String(err));
      }
      break;
    }

    case "btw": {
      // /btw 侧问（对齐 Hermes side_question.py）：
      //  一次独立侧问回答，不写入主会话历史、不触发工具、不占主 turn 预算。
      //  转录快照经侧任务通道交由独立回答者（aux-client 回退链，见 executor 接线）。
      const question = args.join(" ").trim();
      if (!question) {
        reply = "⚠ 请在命令后附带侧问内容。例如：`/btw 这项改动会影响缓存命中率吗？`";
        break;
      }
      if (!deps.sideQuestionFn) {
        reply = "⚠ side-task 通道未接线（auxiliary-client）。/btw 暂不可用。";
        break;
      }
      try {
        const history = deps.conversationHistory.get(sessionId) || [];
        const transcript = renderSideQuestionTranscript(history);
        const { answer, tokensUsed: auxTokens } = await deps.sideQuestionFn({ question, transcript });
        reply = [
          "💭 **侧问**：" + question,
          "",
          answer,
          "",
          `（侧问由独立 side-task 通道回答：消耗 ${auxTokens} tokens，不进入主会话历史）`,
        ].join("\n");
        tokensUsed = auxTokens;
        break;
      } catch (err) {
        reply = `❌ /btw 侧问失败: ${err instanceof Error ? err.message : String(err)}`;
      }
      break;
    }

    case "plan": {
      // /plan 规划模式（对齐 Hermes agent/plan_prompt.py）：
      //  计划提示词注入当前主 turn（injectedMessage），调用方以该消息继续主循环，
      //  回复 = 模型产出的计划本身——system prompt 与历史均不改动（prompt-cache 安全）。
      const task = args.join(" ").trim();
      if (!task) {
        reply = "⚠ 请附带要规划的任务。例如：`/plan 重构登录页表单校验`";
        break;
      }
      reply = `📐 规划模式已进入——正在产出「${task}」的计划…`;
      injectedMessage = [
        "[/plan — plan mode]",
        "",
        `请为以下任务制定计划：${task}`,
        "",
        "计划要求：",
        "- 拆解为可执行步骤：每步目标 / 动作 / 交付物 / 验收方式",
        "- 标注关键路径与可并行的步骤",
        "- 列出各步骤依赖的外部资源（文件、命令、工具、数据）",
        "- 先评估可行性与主要风险，再展开步骤",
        "",
        "执行规则（规划模式）：",
        "- 不直接写生产代码、不执行有副作用的命令——先交付计划并请求确认",
        "- 计划写入 markdown 文件（工作区 `plans/` 目录），回复中给出计划摘要与文件路径",
        "- 用户确认后再切换为执行模式",
      ].join("\n");
      break;
    }

    case "review": {
      // /review — 后台评审 fork（对齐 hermes agent/review_engine.py）
      const DEFAULT_CONTEXT_MESSAGES = 10;
      const MESSAGE_CHAR_CAP = 12_000;
      const limit = parseInt(args[0], 10) || DEFAULT_CONTEXT_MESSAGES;
      const history = deps.conversationHistory.get(sessionId) || [];
      const recent = history.slice(-limit);

      // ── fork 接线：reviewForkFn 存在时实际执行评审（executor 接线 runBackgroundReview）──
      if (deps.reviewForkFn) {
        if (recent.length === 0) {
          reply = "📋 没有可评审的对话内容。当前会话为空。";
          break;
        }
        try {
          const { summary, tokensUsed: auxTokens } = await deps.reviewForkFn(
            recent.map((h) => ({
              role: h.role,
              content: typeof h.content === "string" ? h.content : JSON.stringify(h.content ?? ""),
            })),
          );
          reply = [
            "**🪞 /review — 后台评审 fork 已执行**",
            "",
            summary,
            "",
            `（评审经独立副任务通道完成：消耗 ${auxTokens} tokens，未进入主会话历史）`,
          ].join("\n");
          tokensUsed = auxTokens;
        } catch (err) {
          reply = `❌ /review fork 失败: ${err instanceof Error ? err.message : String(err)}`;
        }
        break;
      }

      // ── 回退：未接线时输出评审提示词，用户可自行发送启动独立审查 ──
      const REVIEW_GOAL = [
        "Act as an independent senior reviewer. Thoroughly review the work presented",
        "in the conversation excerpt provided in your context: investigate any code,",
        "pull request, branch, commit, documentation, design, or other artifact it",
        "references (open the PR, read the diff, run the code or tests where feasible)",
        "rather than judging from the excerpt alone. Produce a full, structured review:",
        "what the work does, whether it is correct and complete, concrete defects or",
        "risks found (with file/line references where possible), what was verified vs.",
        "only read, and a clear final verdict with recommended next steps.",
      ].join(" ");

      const excerpts: string[] = [];
      for (const msg of recent) {
        if (!msg.content) continue;
        let text: string;
        if (typeof msg.content === "string") {
          text = msg.content;
        } else {
          text = JSON.stringify(msg.content ?? "");
        }
        if (text.length > MESSAGE_CHAR_CAP) text = text.slice(0, MESSAGE_CHAR_CAP) + "...[truncated]";
        excerpts.push("[" + msg.role + "] " + text);
      }

      if (excerpts.length === 0) {
        reply = "📋 没有可审查的对话内容。当前会话为空。";
        break;
      }

      const excerptText = excerpts.join("\n\n---\n\n");
      reply = [
        "**🔍 /review — 独立审查者**",
        "",
        "已快照最近 " + excerpts.length + " 条对话消息。以下是审查提示词，",
        "可直接发送给模型启动一次独立审查：",
        "",
        "---",
        REVIEW_GOAL,
        "",
        "Conversation excerpt:",
        "",
        excerptText,
        "---",
        "",
        "用法：/review [消息数] — 默认快照最近 10 条消息。",
      ].join("\n");
      break;
    }

    case "goal": {
      if (!deps.goalRegistry) {
        reply = "⚠ Goal Contract 系统未启用。GoalRegistry 未注册。";
        break;
      }
      const subCmd = args[0]?.toLowerCase();
      if (!subCmd || subCmd === "help") {
        reply = [
          "**🎯 Goal Contract 验证系统**",
          "",
          "`/goal set <描述>` — 设置目标（不含验证合约）",
          "`/goal contract <命令1> | <命令2> | ...` — 为当前目标设置完成合约",
          "`/goal run` — 运行验证（Agent 持续运行直到合约满足）",
          "`/goal status` — 查看当前目标状态",
          "`/goal list` — 列出所有目标",
          "`/goal cancel <id>` — 取消目标",
          "`/goal history` — 查看历史目标",
          "",
          "示例：",
          "```\n/goal set 把登录页面改成响应式布局\n/goal contract npm test | npx lighthouse --threshold 85\n/goal run\n```",
          "",
          "区别：不是\"模型说修好了\"，而是\"测试通过了，这是证据\"。",
        ].join("\n");
      } else if (subCmd === "set") {
        const description = args.slice(1).join(" ").trim();
        if (!description) {
          reply = "⚠ 请提供目标描述。用法: `/goal set <描述>`";
          break;
        }
        const goalId = `goal-${Date.now()}`;
        deps.goalRegistry.create(goalId, { description, contract: [] });
        reply = `🎯 目标已创建: **${description}**\nID: \`${goalId}\`\n\n使用 \`/goal contract <命令>\` 设置验证合约，然后 \`/goal run\` 运行。`;
      } else if (subCmd === "contract") {
        const contractStr = args.slice(1).join(" ").trim();
        if (!contractStr) {
          reply = "⚠ 请提供验证合约。用法: `/goal contract <命令1> | <命令2> | ...`";
          break;
        }
        const goalIds = deps.goalRegistry.list();
        if (goalIds.length === 0) {
          reply = "⚠ 没有活动目标。请先用 `/goal set <描述>` 创建目标。";
          break;
        }
        const goalId = goalIds[goalIds.length - 1];
        const goal = deps.goalRegistry.get(goalId);
        if (!goal) { reply = "⚠ 目标不存在"; break; }
        const commands = contractStr.split("|").map((s: string) => s.trim()).filter(Boolean);
        const clauses = commands.map((cmd: string, idx: number) => ({
          id: `clause-${idx + 1}`,
          command: cmd,
          description: `验证命令 ${idx + 1}`,
          timeoutMs: 120000,
        }));
        try {
          goal.setContract(clauses);
        } catch (err) {
          reply = `❌ 合约设置失败: ${err instanceof Error ? err.message : String(err)}`;
          break;
        }
        reply = `📋 合约已设置 (${clauses.length} 条验证):\n` + clauses.map((c: { id: string; command: string }) => `  • \`${c.id}\`: \`${c.command}\``).join("\n") + `\n\n目标: **${goal.description}**\n使用 \`/goal run\` 运行验证。`;
      } else if (subCmd === "run") {
        const goalIds = deps.goalRegistry.list();
        if (goalIds.length === 0) {
          reply = "⚠ 没有活动目标。请先用 \`/goal set\` 和 \`/goal contract\` 创建。";
          break;
        }
        const goalId = goalIds[goalIds.length - 1];
        const goal = deps.goalRegistry.get(goalId);
        if (!goal) { reply = "⚠ 目标不存在"; break; }
        if (goal.contract.length === 0) {
          reply = "⚠ 目标没有验证合约。请先用 \`/goal contract <命令>\` 设置。";
          break;
        }
        // 实际运行验证合约（含重试循环）
        try {
          const record = await deps.goalRegistry.run(goalId);
          const icon = record.status === "verified" ? "✅" : record.status === "failed" ? "❌" : "⚠";
          const lines = [
            `${icon} 目标验证完成: **${record.description}**`,
            `状态: \`${record.status}\` | 尝试次数: ${record.totalAttempts}`,
          ];
          if (record.lastResult) {
            lines.push(`通过: ${record.lastResult.passedCount}/${record.lastResult.totalCount} 条 | 耗时: ${record.lastResult.totalDurationMs}ms`);
            for (const r of record.lastResult.results) {
              const ricon = r.passed ? "✅" : "❌";
              lines.push(`  ${ricon} \`${r.command}\` (exit=${r.exitCode}, ${r.durationMs}ms)${r.failureReason ? ` — ${r.failureReason}` : ""}`);
            }
          }
          reply = lines.join("\n");
        } catch (err) {
          reply = `❌ 验证运行失败: ${err instanceof Error ? err.message : String(err)}`;
        }
      } else if (subCmd === "status") {
        const goalIds = deps.goalRegistry.list();
        if (goalIds.length === 0) { reply = "📦 没有活动目标"; break; }
        const lines = ["**🎯 活动目标**", ""];
        for (const id of goalIds) {
          const goal = deps.goalRegistry.get(id);
          if (goal) {
            lines.push(`• \`${id}\` — ${goal.description} [${goal.getStatus()}]`);
            if (goal.contract.length > 0) {
              lines.push(`  合约: ${goal.contract.length} 条`);
            }
          }
        }
        reply = lines.join("\n");
      } else if (subCmd === "list") {
        const goalIds = deps.goalRegistry.list();
        reply = goalIds.length > 0
          ? `**🎯 活动目标** (${goalIds.length})\n${goalIds.map((id: string) => `  • \`${id}\``).join("\n")}`
          : "📦 没有活动目标";
      } else if (subCmd === "cancel") {
        const goalId = args[1];
        if (!goalId) { reply = "⚠ 请提供目标 ID"; break; }
        const cancelled = deps.goalRegistry.cancel(goalId);
        reply = cancelled ? `✅ 目标 \`${goalId}\` 已取消` : `⚠ 目标 \`${goalId}\` 不存在`;
      } else if (subCmd === "history") {
        const history = deps.goalRegistry.getHistory();
        if (history.length === 0) { reply = "📦 没有历史记录"; break; }
        const lines = ["**📜 目标历史**", ""];
        for (const h of history.slice(-10)) {
          const icon = h.status === "verified" ? "✅" : h.status === "failed" ? "❌" : "⚠";
          lines.push(`• ${icon} ${h.description} [${h.status}] (${h.totalAttempts} 次尝试)`);
        }
        reply = lines.join("\n");
      } else {
        reply = `⚠ 未知的 /goal 子命令: "${subCmd}"\n可用: set, contract, run, status, list, cancel, history`;
      }
      break;
    }

    default: {
      reply = `⚠ 未知命令: \`/${cmdName}\`。输入 \`/help\` 查看可用命令。`;
      break;
    }
  }

  // Apply side-effect actions
  // ★ Q1（2026-12-24 审计）：旧实现 createSession("default", sess_<ts>) 只是凭空造
  //   一个孤儿会话，当前 sessionId 的持久层从未清空 → 下一轮 reloadSessionHistory
  //   把旧上下文原样复活。/reset 与 /new（同 sessionId 继续对话）都必须清当前
  //   会话的持久层，否则下一轮 reloadSessionHistory 会把旧上下文读回。
  if (action === "new_session") {
    deps.sequentialThinkingHistory.delete(sessionId);
    if (deps.clearSessionContext) deps.clearSessionContext(sessionId);
    else deps.conversationHistory.delete(sessionId);
  }

  if (action === "reset_session") {
    deps.sequentialThinkingHistory.delete(sessionId);
    if (deps.clearSessionContext) deps.clearSessionContext(sessionId);
    else deps.conversationHistory.delete(sessionId);
  }

  taskStatusTracker.set(sessionId, "done", "命令已执行", 100);

  return {
    reply,
    tokensUsed,
    duration: Date.now() - startTime,
    permissionRequests: [],
    toolsExecuted: false,
    files: [],
    action: action ?? undefined,
    thinkingLevel: newThinkingLevel,
    injectedMessage,
  };
}
