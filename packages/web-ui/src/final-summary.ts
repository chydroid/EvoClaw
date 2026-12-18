/**
 * 任务收尾总结（2026-10-08）。
 *
 * 用户原话：「最后的一个回复气泡放任务完成完成总结。任务完成总结要明显给出
 * 任务完成或者任务失败的提示，并给出较为简洁准确的任务执行总结。」
 *
 * 设计要点：
 * 1. **统计口径来自真实执行记录**（thinkingTrace），不采信模型自述的"已完成" ——
 *    此前正是因为直接展示模型回复，才会出现"声称完成、实际有工具失败"的情况。
 * 2. 失败时**明确写失败**，并给出可核对的事实，而不是含糊其辞。
 * 3. 简洁：最多几行，不复述过程细节（过程在上面的气泡与思考轨迹里）。
 */

/**
 * 内联收尾句（2026-12-17 用户诉求）：不再单独输出一个「任务完成总结」气泡，
 * 直接把这一句追加在上一任务会话的最后。失败但不影响最终结果时也不报警——
 * 失败是否实质影响交付由后端对账判定，前端只报事实与最终完成。
 */
export function buildInlineCompletionLine(toolCalls: number): string {
  return `本回合共调用 ${toolCalls} 次工具，任务最终完成。`;
}

export interface FinalSummaryInput {
  /** 本回合是否有工具执行失败 */
  ok: boolean;
  /** 工具调用次数（decision 条数） */
  toolCalls: number;
  /** 工具失败次数（error 条数） */
  failures: number;
  /** 模型推理条目数 */
  reasoningCount?: number;
  /** 产出的文件 */
  files?: Array<{ path: string }>;
  /** 用户中止 / 超时 */
  aborted?: boolean;
  /** 服务端错误文案 */
  errorText?: string;
  /**
   * 过程中出过错但最终产出了回复交付（末态成功）：过程有波折，
   * 但任务完成了 —— 判 ✅ 并如实交代波折，不判失败。
   * 旧实现只要 trace 里出现过 error 就报「❌ 任务未完成」，把
   * 「先报错后修好」误报成失败，误导用户（2026-12-03 用户报告）。
   */
  recovered?: boolean;
  /** 模型最终回复原文（用于判断「五个字」空洞收尾与提炼交付要点） */
  reply?: string;
  /** 本轮工具名称（来自 thinkingTrace 的 decision/tool_result），用于「做了什么」 */
  toolNames?: string[];
}

export function buildFinalSummary(input: FinalSummaryInput): string {
  const { ok, toolCalls, failures } = input;
  const lines: string[] = [];

  if (input.aborted) {
    lines.push("## ⏹️ 任务已中止", "", "本次执行被手动停止或超时中断，结果可能不完整。");
  } else if (!ok && !input.recovered) {
    lines.push(
      "## ❌ 任务未完成",
      "",
      `本回合共调用 ${toolCalls} 次工具，其中 **${failures} 次失败**。`,
      "下方思考轨迹中标记为 ❌ 的条目即为失败项，其对应的变更**没有生效**。",
      "如需继续，请说明下一步要做什么。",
    );
  } else if (input.recovered) {
    // 末态成功：过程中出过错但已恢复。如实交代，但判 ✅——
    // 明确区分「过程有波折」与「任务失败」。
    lines.push(
      "## ✅ 任务已完成",
      "",
      `本回合共调用 ${toolCalls} 次工具，其中 ${failures} 次过程中报错、均已恢复，任务最终完成。`,
    );
  } else if (toolCalls === 0) {
    // 纯对话回合（没调过工具）：没有「工具执行」可谈成败，只报完成。
    lines.push("## ✅ 任务已完成");
  } else {
    lines.push("## ✅ 任务已完成", "", `本回合共调用 ${toolCalls} 次工具，全部执行成功。`);
  }

  if (input.errorText) {
    lines.push("", `错误信息：${input.errorText}`);
  }

  const files = input.files ?? [];
  if (files.length > 0) {
    lines.push("", `产出文件 ${files.length} 个：`, ...files.slice(0, 10).map((f) => `- \`${f.path}\``));
    if (files.length > 10) lines.push(`- ……另有 ${files.length - 10} 个`);
  }

  // ★ 2026-12-12：模型只回「任务已完成」五个字时，标题之外没有任何内容。
  // 对标 hermes SOUL.md「finished work gets a short report of what changed,
  // what's verified, and what's left」——从真实执行记录补一段紧凑交付要点。
  const replyText = (input.reply || "").trim();
  const bareLabel = !replyText || /^[\s#*_`>\-]*(?:[✅❌⏹]|⏹️)?\s*(?:任务|工作)?(?:已|都)?(?:完成|做完|结束|搞定|完毕|处理好|处理完)了?\s*[。.!！~～]*$/u.test(replyText);
  const toolNames = [...new Set((input.toolNames || []).filter(Boolean))];
  if (bareLabel && toolNames.length > 0 && !input.aborted && (ok || input.recovered)) {
    lines.push("", "**本轮完成的工作**（依据执行记录）", ...toolNames.slice(0, 8).map((n) => `- ${n}`));
    if (toolNames.length > 8) lines.push(`- ……另有 ${toolNames.length - 8} 类操作`);
    if (files.length > 0) lines.push("", `产出文件 ${files.length} 个（清单见上方消息）。`);
    lines.push("", "上方思考轨迹可展开查看逐步执行细节。");
  }

  return lines.join("\n");
}
