/**
 * Turn Finalizer — 终末安全网模块
 *
 * 对标 hermes-agent 的 agent/turn_finalizer.py。
 *
 * Hermes 的核心设计哲学：turn 结束不是"模型说了什么就交付什么"，
 * 而是经过多层安全网的后处理——静默停止检测、文件变更 footer、
 * 异常退出说明、流恢复。每一层都是确定性的（不调 LLM），
 * 从工具执行记录中构建结构化说明。
 *
 * EvoClaw 此前缺少这一层。completion-truthfulness.ts 只做"对账"
 * （检测虚假完成声明），不做"合成"（在静默停止时构建可见结束说明）。
 * 这正是 sess_mw23sp1y_e557da27 的场景：模型做完 8 个只读调查后
 * 戛然而止，没有汇报完成状态——因为没有任何结构机制强制它这样做。
 *
 * 三个结构机制：
 *
 * 1. 静默停止检测器（Silent Stop Detector）
 *    当 turn 以工具结果结尾、无后续 assistant 文本时，
 *    从工具执行记录构建一段完成状态摘要。
 *    对标 Hermes turn_finalizer 的 pending-tool-result 检测。
 *
 * 2. 完成状态强制器（Completion Status Enforcer）
 *    当 turn 执行过工具但最终回复不含完成状态标记时，
 *    在回复末尾追加结构化工状态块。
 *    这不是提示词 nudge——它是确定性的后处理，
 *    从 createdFiles/modifiedFiles/successfulToolCalls 构建。
 *    ★ 2026-11-26：仅对**复杂任务**生效（有文件变更 / 工具调用 ≥5 /
 *      有失败写入）。简单问答（查天气、查股价）不再被追加完成总结。
 *
 * 3. 碎片终止守卫（Degenerate Final Guard）
 *    当 turn 做了工具工作后以碎片（≤24 字符、无句末标点）结束时，
 *    注入续跑 nudge 让模型重新产出完整回复。
 *    对标 Hermes turn_final_response 的 looks_like_degenerate_final。
 *
 * 设计原则：
 *   - 纯函数，不调 LLM（确定性后处理）
 *   - 幂等：运行两次结果相同
 *   - 只追加，不删除：绝不从 finalReply 中移除内容
 *   - 失败不阻断：任何异常只记日志，不抛给调用方
 */

import { hasUnfinishedWorkMarker } from "./unfinished-work";
import { ACCEPTANCE_FOOTER_MARKER } from "./acceptance-notice";

// ── 类型定义 ──────────────────────────────────────────────────────────────────

/** 工具执行统计 */
export interface ToolExecutionStats {
  /** 成功执行的工具调用数 */
  successful: number;
  /** 失败执行的工具调用数 */
  failed: number;
  /**
   * 其中**实质影响交付**的失败数（安全拦截/只读探索失败不计）。
   * 缺省时等同 failed，保持旧调用方语义。
   */
  materialFailed?: number;
  /** 本轮创建的文件路径 */
  createdFiles: string[];
  /** 本轮修改的文件路径 */
  modifiedFiles: string[];
  /** 本轮执行的 shell 命令 */
  executedCommands: string[];
  /** 失败的文件写入操作（path + error）——用于文件变更 footer */
  failedFileMutations?: Array<{ path: string; error: string }>;
  /**
   * 本轮通过 shell_exec 执行的**写入类**命令数（echo > / tee / cat > 等）。
   *
   * ★ 2026-11-26：createdFiles 只跟踪 file_write/text_to_speech，用 shell 建
   * 文件的任务会被误判成「零文件变更」的简单任务。复杂任务判据必须把 shell
   * 写入算进去，否则「用 shell 建 3 个文件」这类任务得不到完成汇报。
   */
  shellWriteOpCount?: number;
}

/** 对话消息的最小结构（用于静默停止检测） */
export interface ConversationMessageLite {
  role: string;
  content: string | null | undefined;
  tool_calls?: unknown;
  tool_call_id?: string;
  name?: string;
}

/** 静默停止检测结果 */
export interface SilentStopVerdict {
  /** 是否检测到静默停止 */
  isSilentStop: boolean;
  /** 合成的状态摘要（isSilentStop 为 true 时非空） */
  summary: string;
  /** 检测原因 */
  reason: string;
}

/** 完成状态强制结果 */
export interface CompletionStatusVerdict {
  /** 是否追加了状态块 */
  appended: boolean;
  /** 追加后的状态块（appended 为 true 时非空） */
  statusBlock: string;
  /** 检测原因 */
  reason: string;
}

/** 碎片终止检测结果 */
export interface DegenerateFinalVerdict {
  /** 是否检测到碎片终止 */
  isDegenerate: boolean;
  /** 续跑 nudge 内容（isDegenerate 为 true 时非空） */
  nudge: string;
  /** 检测原因 */
  reason: string;
}

/** Turn Finalizer 总结果 */
export interface FinalizerVerdict {
  /** 最终回复（可能经过静默停止合成或状态块追加） */
  finalReply: string;
  /** 是否触发了静默停止合成 */
  silentStopSynthesized: boolean;
  /** 是否追加了完成状态块 */
  completionStatusAppended: boolean;
  /** 是否检测到碎片终止 */
  degenerateFinalDetected: boolean;
  /** 是否追加了文件变更 footer（对标 Hermes _append_file_mutation_footer） */
  fileMutationFooterAppended: boolean;
  /** 是否追加了异常退出说明（对标 Hermes _explain_abnormal_exit） */
  abnormalExitExplained: boolean;
  /** 是否需要续跑（碎片终止时为 true） */
  shouldContinue: boolean;
  /** 诊断信息 */
  diagnostics: string[];
}

// ── 常量 ──────────────────────────────────────────────────────────────────────

/** 碎片终止的最大字符数（对标 Hermes STOP_PATH_MIN_CHARS 的补集） */
const DEGENERATE_FINAL_MAX_CHARS = 24;

/**
 * 完成状态强制器（Completion Status Enforcer）
 *
 * ★ 2026-11-26 分级（用户诉求：简单任务不要任务完成的总结）：
 *   旧实现只要「本轮执行过工具 + 回复无完成标记」就无条件追加状态块。
 *   实测一条查股价的问答（2 次工具调用）在模型已给出完整回答后，仍被追加
 *   「📋 任务状态…✅ 已完成（2 次工具调用）」——纯噪音。
 *
 *   现在只在**复杂任务**上强制：把「完成汇报」当成复杂任务的交付要求，
 *   而不是所有工具调用的默认收尾。判据见 isComplexWork()。
 */

/** 完成状态标记正则——检测回复是否已包含完成状态汇报 */
const COMPLETION_STATUS_PATTERNS = [
  /✅.*完成/,
  /🔄.*进行中/,
  /❌.*未完成/,
  /任务完成/,
  /完成状态/,
  /交付物/,
  /剩余工作/,
  /完成情况/,
  /progress/i,
  /status.*report/i,
];

/**
 * 空洞完成标签（2026-12-12 用户报告「任务完成」五个字的根因）。
 *
 * `hasCompletionStatusReport` 只判断「有没有完成标记」，于是模型只回
 * 「任务已完成」也被判为已有汇报，最终用户只看到这五个字——既不知道
 * 改了什么，也不知道验证过什么。Hermes 的做法是 finished work gets a
 * short report of what changed / verified / left：标记本身不算报告。
 * 这里识别「整条回复剥掉 Markdown/表情/标点后，剩下只有一个完成标签」
 * 的情况，让确定性状态块照常追加。
 */
const BARE_STATUS_LABELS: readonly RegExp[] = [
  /^(?:✅|❌|⏹️)?\s*(?:任务|工作)?(?:已|都)?(?:完成|做完|结束|搞定|完毕|处理好|处理完)了?\s*[。.!！~～]?$/,
  /^done\s*[.!]?$/i,
  /^(?:完成|搞定|已处理|处理完)了?\s*[。.!！~～]?$/,
];

/** 回复是否只是「任务已完成」这类空洞状态标签，没有任何交付内容 */
export function isBareCompletionReply(reply: string): boolean {
  const text = (reply || "").trim().replace(/^#+\s*/, "").trim();
  if (!text || text.length > 40) return false;
  return BARE_STATUS_LABELS.some((p) => p.test(text));
}

/** 文件路径提取正则——从回复文本中提取声称的文件路径 */
const CLAIMED_PATH_PATTERN = /`(?:\/[\w./-]+|[A-Za-z]:[\\/][\w\\/.-]+|[\w/-]+\.[a-zA-Z]{1,5})`/g;

/** 工具调用 ID 前缀——用于识别 assistant 消息中的 tool_calls */
const TOOL_CALL_ID_PREFIX = "call_";

// ── 静默停止检测器 ─────────────────────────────────────────────────────────────

/**
 * 检测静默停止。
 *
 * 触发条件（全部满足）：
 * 1. finalReply 为空或仅为碎片（≤24 字符、无句末标点）
 * 2. conversationMessages 的最后一条是 tool result（role=tool）
 * 3. 最后一条 tool result 之后没有 assistant 文本消息
 * 4. 本轮执行过至少一次工具
 *
 * 这是 sess_mw23sp1y_e557da27 的精确场景：
 * 模型做完 8 个只读调查后，对话以 tool result 结尾，
 * 没有 assistant 文本汇报完成状态。
 *
 * @param conversationMessages 本轮对话消息（含 system/user/assistant/tool）
 * @param finalReply 模型最终回复（可能为空）
 * @param toolStats 工具执行统计
 * @returns 静默停止检测结果
 */
export function detectSilentStop(
  conversationMessages: Array<ConversationMessageLite>,
  finalReply: string,
  toolStats: ToolExecutionStats,
): SilentStopVerdict {
  // 条件 1：finalReply 为空或碎片
  const replyText = (finalReply || "").trim();
  const isReplyEmpty = replyText.length === 0;
  const isReplyFragment =
    replyText.length > 0 &&
    replyText.length <= DEGENERATE_FINAL_MAX_CHARS &&
    !/[。！？.!?]/.test(replyText);

  if (!isReplyEmpty && !isReplyFragment) {
    return {
      isSilentStop: false,
      summary: "",
      reason: `Reply is substantive (${replyText.length} chars)`,
    };
  }

  // 条件 4：本轮执行过工具
  if (toolStats.successful === 0 && toolStats.failed === 0) {
    return {
      isSilentStop: false,
      summary: "",
      reason: "No tools executed this turn",
    };
  }

  // 条件 2+3：最后一条是 tool result，且其后没有 assistant 文本
  let lastMessage: ConversationMessageLite | undefined;
  for (let i = conversationMessages.length - 1; i >= 0; i--) {
    const msg = conversationMessages[i];
    if (msg.role === "assistant" && msg.content && msg.content.trim().length > 0) {
      // 有后续 assistant 文本 → 不是静默停止
      return {
        isSilentStop: false,
        summary: "",
        reason: "Assistant text follows last tool result",
      };
    }
    if (msg.role === "tool") {
      lastMessage = msg;
      break;
    }
    if (msg.role === "assistant" && msg.content && msg.content.trim().length > 0) {
      break;
    }
    // 跳过 system/user 消息继续往前找
  }

  if (!lastMessage || lastMessage.role !== "tool") {
    return {
      isSilentStop: false,
      summary: "",
      reason: "Turn does not end with a tool result",
    };
  }

  // 合成状态摘要
  const summary = synthesizeSilentStopSummary(conversationMessages, toolStats);

  return {
    isSilentStop: true,
    summary,
    reason: "Turn ended with tool result(s) and no assistant text summary",
  };
}

/**
 * 从工具执行记录构建静默停止的合成摘要。
 *
 * 对标 Hermes turn_finalizer 的 pending-tool-result 合成。
 * 不是提示词——是从工具执行状态确定性构建的可见结束说明。
 */
function synthesizeSilentStopSummary(
  _conversationMessages: Array<ConversationMessageLite>,
  toolStats: ToolExecutionStats,
): string {
  // ★ 2026-11-26 分级：简单任务（无文件变更、工具调用少）不该得到一整块
  // 结构化状态表——用户要的是"做完了没有"，一句即可。
  if (!isComplexWork(toolStats)) {
    return "✅ 已处理完成（详细执行记录见上方工具调用）。";
  }

  const parts: string[] = [];

  parts.push("📋 **任务状态汇报**（系统自动合成——模型在工具执行后未给出文字总结）");

  parts.push(
    `- 工具调用：${toolStats.successful} 次成功` +
      (toolStats.failed > 0 ? `，${toolStats.failed} 次失败` : ""),
  );

  if (toolStats.createdFiles.length > 0) {
    parts.push(`- 已创建文件：${toolStats.createdFiles.slice(0, 5).join("、")}${toolStats.createdFiles.length > 5 ? " 等" : ""}`);
  }
  if (toolStats.modifiedFiles.length > 0) {
    parts.push(`- 已修改文件：${toolStats.modifiedFiles.slice(0, 5).join("、")}${toolStats.modifiedFiles.length > 5 ? " 等" : ""}`);
  }
  if (toolStats.executedCommands.length > 0) {
    parts.push(`- 已执行命令：${toolStats.executedCommands.slice(0, 3).join("、")}${toolStats.executedCommands.length > 3 ? " 等" : ""}`);
  }

  parts.push("- 状态：🔄 进行中（模型未给出最终结论）");
  parts.push("");
  parts.push("如需了解具体进展，请查看上方工具执行记录。如需继续，请发送「继续」。");

  return parts.join("\n");
}

// ── 完成状态强制器 ─────────────────────────────────────────────────────────────

/**
 * 判断本轮工作是否「复杂到值得一份完成状态汇报」。
 *
 * 判据取**真实工作量**，不取用户消息长度（"帮我把这 3 个文件里的 API 改一下"
 * 很短但很重；"查一下今天股价"很长但很轻）：
 *
 *   1. 有文件变更（createdFiles / modifiedFiles 非空）—— 有交付物
 *   2. 或工具调用 ≥ COMPLEX_MIN_TOOL_CALLS（多步骤）
 *   3. 或有失败的文件写入（必须让用户知道）
 *
 * 简单问答（查天气/股价/日期，1–3 次只读工具、零文件变更）不满足任一条件，
 * 不追加状态块——模型已经用自然语言答完了。
 */
const COMPLEX_MIN_TOOL_CALLS = 5;

export function isComplexWork(toolStats: ToolExecutionStats): boolean {
  if (toolStats.createdFiles.length > 0 || toolStats.modifiedFiles.length > 0) return true;
  if ((toolStats.failedFileMutations?.length ?? 0) > 0) return true;
  // shell 写入也算交付物（createdFiles 只跟踪 file_write）
  if ((toolStats.shellWriteOpCount ?? 0) > 0) return true;
  return toolStats.successful + toolStats.failed >= COMPLEX_MIN_TOOL_CALLS;
}

/**
 * 检测回复是否已包含完成状态汇报。
 *
 * 对标 Hermes SOUL.md："finished work gets a short report of what changed,
 * what's verified, and what's left"。
 *
 * 检测：回复文本是否包含完成状态标记（✅完成/🔄进行中/❌未完成/交付物/剩余工作等）。
 */
export function hasCompletionStatusReport(reply: string): boolean {
  const text = reply || "";
  return COMPLETION_STATUS_PATTERNS.some((p) => p.test(text));
}

/**
 * 强制追加完成状态块。
 *
 * 触发条件（全部满足）：
 * 1. 本轮是**复杂任务**（isComplexWork：有文件变更 / 工具调用 ≥5 / 有失败写入）
 * 2. 回复不含完成状态标记
 * 3. 回复非空（空回复由静默停止检测器处理）
 *
 * ★ 2026-11-26：条件 1 由「执行过工具」收紧为「复杂任务」。简单问答不再被
 *   追加状态块（用户诉求：简单任务不要完成总结）。
 *
 * 动作：在回复末尾追加结构化工状态块。
 * 这不是提示词 nudge——它是确定性的后处理，
 * 从工具执行记录构建，模型无法忽略。
 *
 * @param finalReply 模型最终回复
 * @param toolStats 工具执行统计
 * @returns 完成状态强制结果
 */
export function enforceCompletionStatus(
  finalReply: string,
  toolStats: ToolExecutionStats,
): CompletionStatusVerdict {
  const replyText = (finalReply || "").trim();

  // 条件 3：回复为空 → 由静默停止检测器处理
  if (replyText.length === 0) {
    return {
      appended: false,
      statusBlock: "",
      reason: "Reply is empty (handled by silent stop detector)",
    };
  }

  // 条件 1：简单任务不追加完成汇报（2026-11-26 分级）
  if (!isComplexWork(toolStats)) {
    return {
      appended: false,
      statusBlock: "",
      reason: "Simple task (no file changes, few tool calls) — completion report not required",
    };
  }

  // 条件 2：回复已包含完成状态标记
  // ★ 2026-12-12：空洞标签（「任务已完成」五个字）不算报告——它只命中
  //   完成标记，却没有任何「改了什么 / 验证过什么 / 还剩什么」的交付内容。
  //   这类回复必须继续追加确定性状态块，否则用户只能看到五个字。
  if (hasCompletionStatusReport(replyText) && !isBareCompletionReply(replyText)) {
    return {
      appended: false,
      statusBlock: "",
      reason: "Reply already contains completion status report",
    };
  }

  // 构建结构状态块
  const statusBlock = buildCompletionStatusBlock(toolStats, replyText);

  return {
    appended: true,
    statusBlock,
    reason: `Tools executed (${toolStats.successful} success) but reply lacks completion status report`,
  };
}

/**
 * 从工具执行记录构建结构化工状态块。
 *
 * 对标 Hermes _append_file_mutation_footer 的设计哲学：
 * "structurally prevents over-claiming past the model"。
 * 这里不是防 over-claiming（那是 completion-truthfulness 的职责），
 * 而是防 under-reporting（模型做了工作但不汇报）。
 *
 * ★ 2026-11-05 修复（sess_mw2axgpv 08:14 事故）：此前无条件写
 *   "状态：✅ 已完成"——但事故里模型回复止于"我将要做 SEARCH/REPLACE"
 *   （意图句，任务实际未做完），块却宣称已完成，误导用户。
 *   现在检测回复结尾是否为「后续意图」：是 → 降级为 🔄 进行中，
 *   并明示"模型尚未给出最终结论"。只在没有完成标记时才走到这里
 *   （enforceCompletionStatus 的短路），所以不影响真实完成汇报。
 */
/** 后续意图标记（出现在回复尾部 240 字符内即视为"还没做完"） */
const PENDING_INTENT_PATTERNS = [
  /接下来(将|会)/,
  /现在(将|会)/,
  /我(将|会)/,
  /尚未(完成|实施|修改|编写|验证)/,
  /还未(完成|实施|修改)/,
  /计划(将|:)|待(实施|完成|修改)/,
  /will (then )?(now|next)|i'?m going to|next,? (i|let)|i will/i,
];

function replyEndsInPendingIntent(replyText: string): boolean {
  const tail = replyText.slice(-240);
  return hasUnfinishedWorkMarker(tail) || PENDING_INTENT_PATTERNS.some((p) => p.test(tail));
}

function buildCompletionStatusBlock(toolStats: ToolExecutionStats, replyText: string): string {
  const parts: string[] = [];
  parts.push("");
  parts.push("---");
  parts.push("📋 **任务状态汇报**（系统自动汇总，事实取自本轮工具执行记录）");

  // 对标 hermes SOUL.md：what changed / what's verified / what's left。
  // 用工具事实填满三段，模型自述再空洞也不会让交付信息归零。
  // 注意 successful 包含 file_read/ls 等只读调用，「已变更」段只统计真实文件变更，
  // 只读调用次数放在底部状态行的工具计数里，避免把「查了 3 次」读成「改了 3 次」。
  const changes: string[] = [];
  if (toolStats.createdFiles.length > 0) {
    changes.push(`创建 ${toolStats.createdFiles.slice(0, 5).map((p) => `\`${p}\``).join("、")}${toolStats.createdFiles.length > 5 ? ` 等 ${toolStats.createdFiles.length} 个` : ""}`);
  }
  if (toolStats.modifiedFiles.length > 0) {
    changes.push(`修改 ${toolStats.modifiedFiles.slice(0, 5).map((p) => `\`${p}\``).join("、")}${toolStats.modifiedFiles.length > 5 ? ` 等 ${toolStats.modifiedFiles.length} 个` : ""}`);
  }
  parts.push(`- **已变更**：${changes.length > 0 ? changes.join("；") : "未记录文件写入"}（本轮成功工具调用共 ${toolStats.successful} 次）`);

  // 验证段：只报真实执行过的命令与失败项，不替模型宣称「测试全绿」。
  if (toolStats.executedCommands.length > 0) {
    parts.push(`- **已验证**：执行 ${toolStats.executedCommands.slice(0, 3).map((c) => `\`${c}\``).join("、")}${toolStats.executedCommands.length > 3 ? ` 等 ${toolStats.executedCommands.length} 条` : ""}`);
  } else {
    parts.push("- **验证**：本轮未记录可核验的验证命令，结果请以实际输出为准");
  }

  // ★ 2026-12-17：只有当失败**实质影响交付**时才提示。安全拦截/只读探索
  //   失败很常见且多数已被模型用替代路径恢复，一律提示会制造无谓恐慌。
  const materialFailed = toolStats.materialFailed ?? toolStats.failed;
  if (materialFailed > 0) {
    parts.push(`- **需留意**：${materialFailed} 次工具调用失败，相关变更可能未生效`);
  }

  // 模型如实说明无法完成，或上方已拼接未达标验收 footer 时，不能再宣称「✅ 已完成」
  // （v45 S4：模型如实说明输入文件不存在未写 hash.txt，块却写「剩余工作未说明 + ✅ 已完成」）。
  // ★ 2026-12-24（v45 P3 实证）：模型按用户显式指令「源文件不存在就直接说明并停止」
  //   如实回「`…/missing_data.csv` 不存在…直接停止」时，措辞里没有「无法完成」——
  //   旧判据漏掉这一形态，块照样盖「✅ 已完成」，与正文自相矛盾。
  //   补「源文件/输入不存在 + 停止/不创建」的如实说明分支。
  const hasAcceptanceFailure = replyText.includes(ACCEPTANCE_FOOTER_MARKER);
  const noFileChanges = toolStats.createdFiles.length === 0 && toolStats.modifiedFiles.length === 0;
  const declaresBlocked =
    noFileChanges &&
    (/无法完成|未能完成|不能完成|无法生成|未能生成|无法计算|无法执行|cannot complete|unable to complete/i.test(replyText) ||
      (/(?:不存在|找不到|未找到|没有那个文件|no such file)/i.test(replyText) &&
        /(?:停止|不(?:再)?继续|未创建|没有创建|不编造|拒绝编造|无法继续|blocked|stopped)/i.test(replyText)));

  if (hasAcceptanceFailure) {
    parts.push("- **剩余工作**：上述未达标项尚未满足，请先确认前置条件或补齐缺失交付物");
    parts.push("- 状态：❌ 未全部完成");
  } else if (replyEndsInPendingIntent(replyText)) {
    parts.push("- **剩余工作**：回复止于后续计划，最终交付尚未确认；发送「继续」让模型接着执行");
    parts.push("- 状态：🔄 进行中");
  } else if (declaresBlocked) {
    parts.push("- **剩余工作**：回复已说明受阻原因（详见上方正文），需先解决前置条件后继续");
    parts.push("- 状态：❌ 未完成（已说明原因）");
  } else {
    parts.push("- **剩余工作**：未在回复中说明");
    parts.push(`- 状态：✅ 已完成（${toolStats.successful} 次成功工具调用）`);
  }
  parts.push("");

  return parts.join("\n");
}

// ── 碎片终止守卫 ───────────────────────────────────────────────────────────────

/**
 * 检测碎片终止。
 *
 * 对标 Hermes turn_final_response 的 looks_like_degenerate_final。
 *
 * 触发条件（全部满足）：
 * 1. 本轮执行过工具（toolStats.successful + failed > 0）
 * 2. 最终回复是碎片（≤24 字符、无句末标点）
 * 3. 碎片不是完成状态汇报（如"任务完成"是完成状态，不算碎片）
 *
 * 动作：注入续跑 nudge 让模型重新产出完整回复。
 * 最多 2 次（同 Hermes codex_ack_continuations < 2）。
 *
 * @param finalReply 模型最终回复
 * @param toolStats 工具执行统计
 * @param nudgeAttempts 已尝试的 nudge 次数
 * @param maxAttempts 最大 nudge 次数（默认 2）
 * @returns 碎片终止检测结果
 */
export function detectDegenerateFinal(
  finalReply: string,
  toolStats: ToolExecutionStats,
  nudgeAttempts: number,
  maxAttempts: number = 2,
): DegenerateFinalVerdict {
  const replyText = (finalReply || "").trim();

  // 条件 1：本轮执行过工具
  if (toolStats.successful === 0 && toolStats.failed === 0) {
    return {
      isDegenerate: false,
      nudge: "",
      reason: "No tools executed this turn",
    };
  }

  // 条件 2：碎片判定
  const isFragment =
    replyText.length > 0 &&
    replyText.length <= DEGENERATE_FINAL_MAX_CHARS &&
    !/[。！？.!?]/.test(replyText);

  if (!isFragment) {
    return {
      isDegenerate: false,
      nudge: "",
      reason: `Reply is substantive (${replyText.length} chars)`,
    };
  }

  // 条件 3：碎片是完成状态汇报 → 不算碎片
  if (hasCompletionStatusReport(replyText)) {
    return {
      isDegenerate: false,
      nudge: "",
      reason: `Fragment is a completion status report`,
    };
  }

  // nudge 次数检查
  if (nudgeAttempts >= maxAttempts) {
    return {
      isDegenerate: false,
      nudge: "",
      reason: `Nudge attempts exhausted (${nudgeAttempts}/${maxAttempts})`,
    };
  }

  const nudge =
    "[系统提示] 你已完成了工具执行，但最终回复过于简短（" +
    `"${replyText}"，${replyText.length} 字符），未汇报完成状态。` +
    "请基于已执行的工具结果，用自然语言总结回答用户的问题，" +
    "包括：已完成的工作、交付物（文件路径/变更摘要）、以及剩余工作（如有）。" +
    "直接输出总结，不要调用工具。";

  return {
    isDegenerate: true,
    nudge,
    reason: `Degenerate final: ${replyText.length}-char fragment "${replyText}" ended turn after tool execution`,
  };
}

// ── 文件变更 Footer（对标 Hermes _append_file_mutation_footer）──────────────────

/**
 * 构建文件变更失败的 footer。
 *
 * 对标 Hermes turn_finalizer._append_file_mutation_footer：
 * 当 write_file/patch 调用失败且未被后续成功写入覆盖时，
 * 在最终回复末尾追加一个验证者 footer，使 over-claiming 结构性不可能。
 *
 * 关键设计（对标 Hermes）：
 *   - 只在有真实文本回复且用户未中断时追加
 *   - 空回复/中断回复由其他机制处理，不追加 footer
 *   - footer 是确定性的——从失败记录构建，不调 LLM
 *
 * @param failedMutations 失败的文件写入操作列表
 * @param finalReply 最终回复文本
 * @returns 追加 footer 后的回复，或 null 表示不需要追加
 */
export function buildFileMutationFooter(
  failedMutations: Array<{ path: string; error: string }>,
  finalReply: string,
): string | null {
  const replyText = (finalReply || "").trim();

  // 只在有真实文本回复时追加
  if (!replyText) return null;

  if (failedMutations.length === 0) return null;

  // 过滤掉已被成功写入覆盖的路径
  const stillFailed = failedMutations; // 简化：不追踪覆盖，由调用方传入已过滤的列表

  const pathList = stillFailed.slice(0, 8).map((m) => `- \`${m.path}\`：${m.error.slice(0, 80)}`).join("\n");
  const more = stillFailed.length > 8 ? `\n- ... 另有 ${stillFailed.length - 8} 个失败` : "";

  const footer =
    "\n\n---\n\n⚠️ **文件写入验证**：以下文件写入操作失败，未成功保存：\n\n" +
    pathList + more +
    "\n\n以上文件可能未被成功写入，请以实际执行结果为准。";

  return replyText.replace(/\s+$/, "") + footer;
}

// ── 验证红灯 Footer（v28 Task 5 实证）──────────────────────────────────────────

/** 完成声明模式——回复明确宣称任务/交付物已完成 */
const COMPLETION_CLAIM_PATTERNS: readonly RegExp[] = [
  /✅[^\n]{0,24}(?:已完成|完成并验证|全部通过)/,
  /(?:任务|工作|交付物|全部)[^\n]{0,10}(?:已完成|完成并验证)/,
  /全部(?:通过|完成|交付)/,
  /(?:测试|检查|验证)[^\n]{0,8}全(?:绿|部通过)/,
];

/** 验证红灯 footer 的幂等标记 */
const VERIFICATION_FAILURE_MARKER = "⚠️ **验证未通过**";

/**
 * 构建「验证未通过」footer。
 *
 * v28 Task 5 事故：模型最后一次可归因的验证运行（`python3 test_der.py`）
 * 退出码为 1，账本里留着这条失败事实；但收尾回复是「✅ 已完成」，
 * 且此时轮次已耗尽，循环内的测试红门不再有 nudge 机会。用户在 UI 上看到的
 * 是一份「已完成 + 测试全绿」的汇报，与工具退出码直接矛盾。
 *
 * 这里在 turn 收尾处做确定性追加（不调 LLM）：只要回复**宣称完成**而账本
 * 最后一次可归因验证是失败，就把失败命令与退出码附在正文末尾，让模型的自述
 * 无法覆盖工具事实。回复已经如实写明失败时不追加（避免噪音）。
 *
 * @param finalReply 最终回复
 * @param failure 最后一次可归因失败（command + exitCode）
 * @returns 要追加的 footer；无需追加时返回 null
 */
export function buildVerificationFailureFooter(
  finalReply: string,
  failure: { command: string; exitCode: number } | null,
): string | null {
  const replyText = (finalReply || "").trim();
  if (!replyText || !failure) return null;
  if (replyText.includes(VERIFICATION_FAILURE_MARKER)) return null;
  if (!COMPLETION_CLAIM_PATTERNS.some((re) => re.test(replyText))) return null;

  return (
    "\n\n---\n\n" +
    `${VERIFICATION_FAILURE_MARKER}（系统核验）：本轮最后一次可归因的验证命令以退出码 ${failure.exitCode} 结束：\n` +
    `- \`${failure.command.slice(0, 200)}\`\n\n` +
    "上述「已完成」与验证结果矛盾——请以该命令的实际输出为准；修复后重新运行验证，退出码为 0 之前不应视为完成。"
  );
}

// ── Turn 完成说明器（对标 Hermes _explain_abnormal_exit）───────────────────────

/** Turn 退出原因说明映射 */
const EXIT_REASON_EXPLANATIONS: Record<string, string> = {
  "budget_exhausted":
    "⚠️ 迭代预算耗尽——模型在达到最大工具调用轮数前未能完成总结。请发送「继续」让模型基于已有结果给出总结。",
  "max_iterations_reached":
    "⚠️ 达到最大迭代轮数——任务可能未完全完成。请发送「继续」让模型完成剩余工作。",
  "session_persistence_failed":
    "⚠️ 会话持久化失败——对话记录可能未完全保存。请检查服务状态后重试。",
  "guardrail_halt":
    "⚠️ 工具护栏拦截——某个工具调用被安全策略阻止。请调整请求后重试。",
  "provider_rejected":
    "⚠️ 模型服务拒绝了本次请求（非凭证问题，未指明原因），已切换到下一个模型入口。若所有入口都这样拒绝，请检查请求内容或网络出口。",
  "content_filter":
    "⚠️ 内容过滤触发——响应可能被安全策略截断。请调整请求后重试。",
  "deterministic_empty":
    "⚠️ 模型确定性空响应——当前 provider 对本上下文持续返回空内容。建议切换 provider 或模型。",
  "partial_stream_recovery":
    "⚠️ 流式响应部分恢复——响应在传输中被截断。请发送「继续」获取完整回复。",
};

/**
 * 在异常退出时追加说明。
 *
 * 对标 Hermes turn_finalizer._explain_abnormal_exit：
 * 当 turn 以异常方式结束时（空回复、碎片、异常退出原因），
 * 从退出原因构建一段确定性的说明追加到回复末尾。
 *
 * 只在无可用回复时追加（空、"(empty)"、或短碎片无句末标点）。
 * text_response(...) 退出保持沉默——正常文本回复不需要解释。
 *
 * @param finalReply 最终回复文本
 * @param turnExitReason turn 退出原因
 * @returns 追加说明后的回复
 */
export function explainAbnormalExit(
  finalReply: string,
  turnExitReason: string,
): string {
  const replyText = (finalReply || "").trim();

  // 只在无可用回复时追加
  const isEmptyTerminal = replyText === "" || replyText === "(empty)";
  const isPartialFragment =
    !isEmptyTerminal &&
    !replyText.startsWith("text_response") &&
    replyText.length <= 24 &&
    !/[。！？.!?]/.test(replyText);

  if (!isEmptyTerminal && !isPartialFragment) return finalReply;

  const explanation = EXIT_REASON_EXPLANATIONS[turnExitReason];
  if (!explanation) return finalReply;

  if (isEmptyTerminal) {
    return explanation;
  }
  return replyText + "\n\n" + explanation;
}

// ── 综合终末安全网 ──────────────────────────────────────────────────────────────

/**
 * Turn Finalizer 总入口。
 *
 * 执行顺序（对标 Hermes turn_finalizer.finalize_turn 的后处理管线）：
 * 1. 静默停止检测 → 若触发，合成状态摘要作为 finalReply
 * 2. 碎片终止检测 → 若触发，标记 shouldContinue
 * 3. 完成状态强制 → 若触发，追加结构状态块（★仅复杂任务）
 * 4. 文件变更 Footer → 若触发，追加失败文件说明（对标 Hermes _append_file_mutation_footer）
 * 5. 异常退出说明 → 若触发，追加退出原因解释（对标 Hermes _explain_abnormal_exit）
 *
 * 分级原则（2026-11-26）：简单任务只要一句自然语言答复，不需要结构化总结。
 * 「完成汇报」是复杂任务的交付要求，不是所有工具调用的默认收尾。
 *
 * 设计原则：
 *   - 纯函数，不调 LLM
 *   - 幂等：运行两次结果相同
 *   - 只追加，不删除
 *   - 失败不阻断：任何异常只记日志
 *
 * @param finalReply 模型最终回复
 * @param conversationMessages 本轮对话消息
 * @param toolStats 工具执行统计
 * @param degenerateNudgeAttempts 碎片终止 nudge 已尝试次数
 * @param turnExitReason turn 退出原因（用于异常退出说明）
 * @returns 终末安全网总结果
 */
export function runTurnFinalizer(
  finalReply: string,
  conversationMessages: Array<ConversationMessageLite>,
  toolStats: ToolExecutionStats,
  degenerateNudgeAttempts: number = 0,
  turnExitReason: string = "",
): FinalizerVerdict {
  const diagnostics: string[] = [];
  let reply = finalReply || "";
  let silentStopSynthesized = false;
  let completionStatusAppended = false;
  let degenerateFinalDetected = false;
  let fileMutationFooterAppended = false;
  let abnormalExitExplained = false;
  let shouldContinue = false;

  // 1. 静默停止检测
  try {
    const silentStop = detectSilentStop(conversationMessages, reply, toolStats);
    if (silentStop.isSilentStop) {
      reply = silentStop.summary;
      silentStopSynthesized = true;
      diagnostics.push(`Silent stop detected: ${silentStop.reason}`);
    }
  } catch (err) {
    diagnostics.push(`Silent stop detection failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 2. 碎片终止检测
  try {
    const degenerate = detectDegenerateFinal(reply, toolStats, degenerateNudgeAttempts);
    if (degenerate.isDegenerate) {
      degenerateFinalDetected = true;
      shouldContinue = true;
      diagnostics.push(`Degenerate final detected: ${degenerate.reason}`);
    }
  } catch (err) {
    diagnostics.push(`Degenerate final detection failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 3. 完成状态强制（仅在不需要续跑时执行）
  if (!shouldContinue) {
    try {
      const completion = enforceCompletionStatus(reply, toolStats);
      if (completion.appended) {
        reply += completion.statusBlock;
        completionStatusAppended = true;
        diagnostics.push(`Completion status appended: ${completion.reason}`);
      }
    } catch (err) {
      diagnostics.push(`Completion status enforcement failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 4. 文件变更 Footer（对标 Hermes _append_file_mutation_footer）
  // 当 write_file/patch 调用失败时，追加验证者 footer
  // "structurally prevents over-claiming past the model"
  if (!shouldContinue && toolStats.failedFileMutations && toolStats.failedFileMutations.length > 0) {
    try {
      const footerResult = buildFileMutationFooter(toolStats.failedFileMutations, reply);
      if (footerResult !== null) {
        reply = footerResult;
        fileMutationFooterAppended = true;
        diagnostics.push(`File mutation footer appended: ${toolStats.failedFileMutations.length} failed mutation(s)`);
      }
    } catch (err) {
      diagnostics.push(`File mutation footer failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 5. 异常退出说明（对标 Hermes _explain_abnormal_exit）
  // 当 turn 以异常方式结束时（空回复、碎片），追加退出原因解释
  if (!shouldContinue && turnExitReason) {
    try {
      const explained = explainAbnormalExit(reply, turnExitReason);
      if (explained !== reply) {
        reply = explained;
        abnormalExitExplained = true;
        diagnostics.push(`Abnormal exit explained: reason=${turnExitReason}`);
      }
    } catch (err) {
      diagnostics.push(`Abnormal exit explanation failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    finalReply: reply,
    silentStopSynthesized,
    completionStatusAppended,
    degenerateFinalDetected,
    fileMutationFooterAppended,
    abnormalExitExplained,
    shouldContinue,
    diagnostics,
  };
}
