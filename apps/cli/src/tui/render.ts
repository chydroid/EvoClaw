/**
 * 行式 TUI 渲染：流式增量上屏 + 实时状态行 + 工具活动 + 轮次摘要。
 * 对标 hermes status_rule / tool_trail / turn_summary，但只保留行式终端能承载的部分。
 * 纯输出无状态耦合；写入节流由 repl 控制，渲染层只负责格式化。
 */
import type { ChatSummary } from "../utils/chat-stream";
import { c, ICONS, type CliColor } from "../utils/colors";

export interface RenderDeps {
  output: NodeJS.WritableStream;
  color: boolean;
}

/** 与 hermes cli_status_bar_mixin 同款上下文阈值。 */
const CTX_WARN = 50;
const CTX_BAD = 80;
const CTX_CRITICAL = 95;

/** 工具进度显示档位（hermes /verbose：off -> new -> all -> verbose）。 */
export type ProgressMode = "off" | "new" | "all" | "verbose";

const PROGRESS_MODES: ProgressMode[] = ["off", "new", "all", "verbose"];

export function nextProgressMode(mode: ProgressMode): ProgressMode {
  return PROGRESS_MODES[(PROGRESS_MODES.indexOf(mode) + 1) % PROGRESS_MODES.length]!;
}

function stamp(): string {
  const d = new Date();
  return c("gray", `[${d.getHours().toString().padStart(2, "0")}:${d.getMinutes().toString().padStart(2, "0")}] `);
}

function formatCount(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/**
 * 流式行缓冲：hold 不完整的 `<think>`/`</think>` 标签，防止正文被啃掉。
 *
 * 顺序很关键：① 先把 pendingTag 与本片拼起来找**完整**标签（`<thi` + `nk>` 必须
 * 合成 `<think>` 才切流，否则半截标签会被当成正文吐出去）；② 找不到完整标签时，
 * 才判断尾部是否是**半截**标签前缀，是则整体留到下一片。
 */
export function streamFilter(delta: string, state: { inReasoning: boolean; pendingTag: string }): { visible: string; reasoning: string } {
  let text = state.pendingTag + delta;
  state.pendingTag = "";
  let visible = "";
  let reasoning = "";
  const tags = ["<think>", "</think>", "<reasoning>", "</reasoning>"];
  while (text.length > 0) {
    const found = tags
      .map((tag) => ({ tag, idx: text.indexOf(tag) }))
      .filter((x) => x.idx >= 0)
      .sort((a, b) => a.idx - b.idx)[0];
    if (found) {
      const before = text.slice(0, found.idx);
      if (state.inReasoning) reasoning += before; else visible += before;
      const closing = found.tag.startsWith("</");
      state.inReasoning = !closing;
      text = text.slice(found.idx + found.tag.length);
      continue;
    }
    // 没有完整标签：尾部若是半截标签前缀就整体扣住，绝不提前吐出。
    let partialAt = -1;
    for (const tag of tags) {
      for (let n = 1; n < tag.length; n++) {
        if (text.length >= n && text.endsWith(tag.slice(0, n))) { partialAt = Math.max(partialAt, n); break; }
      }
    }
    if (partialAt >= 1) {
      if (text.length > partialAt) {
        const before = text.slice(0, -partialAt);
        if (state.inReasoning) reasoning += before; else visible += before;
      }
      state.pendingTag = text.slice(-partialAt);
      break;
    }
    if (state.inReasoning) reasoning += text; else visible += text;
    break;
  }
  return { visible, reasoning };
}

export class TuiRenderer {
  private lastStatus = "";
  private currentTool: { name: string; startedAt: number } | undefined;
  private lineBuffer = "";
  private reasoningBuffer = "";
  private reasoningVisible = false;
  /** 正文与推理走两条独立过滤状态：同一 SSE 流的两个回调不得共享半截标签缓冲。 */
  private textFilter = { inReasoning: false, pendingTag: "" };
  private reasoningFilter = { inReasoning: false, pendingTag: "" };
  private timestamps = false;
  private focusMode = false;
  private progressMode: ProgressMode = "all";
  private lastToolResult = "";
  private toolCount = 0;

  constructor(private readonly deps: RenderDeps) {}

  toggleTimestamps(on?: boolean): boolean {
    this.timestamps = on ?? !this.timestamps;
    return this.timestamps;
  }

  cycleProgress(): ProgressMode {
    this.progressMode = nextProgressMode(this.progressMode);
    return this.progressMode;
  }

  get currentProgressMode(): ProgressMode { return this.progressMode; }

  /** 专注模式：只显示状态行与最终回复，不刷工具/状态流水。 */
  setFocusMode(on: boolean): void { this.focusMode = on; }

  write(text: string): void { this.deps.output.write(text); }

  setReasoningVisible(visible: boolean): void { this.reasoningVisible = visible; }

  currentToolName(): string | undefined {
    return this.currentTool?.name;
  }

  /** 会话头——hermes session panel 的单行投影。 */
  sessionHeader(info: { sessionId: string; model?: string; agentId: string; title?: string }): void {
    const bits = [`会话 ${c("cyan", info.sessionId)}`, `agent ${info.agentId}`];
    if (info.title) bits.unshift(c("bold", info.title));
    if (info.model) bits.push(`模型 ${c("cyan", info.model)}`);
    this.write(`  ${bits.join("  ·  ")}\n`);
  }

  private answerStarted = false;

  userEcho(text: string): void {
    const first = text.split("\n")[0] ?? "";
    const more = text.includes("\n") ? ` ${c("gray", `[+${text.split("\n").length - 1} 行]`)}` : "";
    this.write(`\n${c("cyan", "you> ")}${this.timestamps ? stamp() : ""}${first}${more}\n`);
  }

  agentStart(): void {
    this.textFilter = { inReasoning: false, pendingTag: "" };
    this.reasoningFilter = { inReasoning: false, pendingTag: "" };
    this.lineBuffer = "";
    this.reasoningBuffer = "";
    this.currentTool = undefined;
    this.lastStatus = "";
    this.answerStarted = false;
    this.lastToolResult = "";
    this.toolCount = 0;
    // 先走「进度区」：状态/工具事件写在这里，与最终正文分区，避免刷屏和串列。
    this.write(c("green", "agent> ") + c("gray", " 处理中…\n"));
  }

  private beginAnswer(): void {
    if (this.answerStarted) return;
    this.answerStarted = true;
    this.clearLiveStatus();
    this.write("\n" + c("green", "agent> ") + (this.timestamps ? stamp() : ""));
  }

  /** 增量正文：过滤 think 标签边界后直接上屏，保留流式逐字体感（行式 TUI 核心价值）。 */
  agentDelta(delta: string): void {
    const { visible } = streamFilter(delta, this.textFilter);
    if (!visible) return;
    this.beginAnswer();
    this.write(visible);
  }

  flushAgentText(): void {
    if (this.lineBuffer) { this.beginAnswer(); this.write(this.lineBuffer + "\n"); this.lineBuffer = ""; }
    if (this.answerStarted) this.write("\n");
  }

  agentReasoning(delta: string): void {
    const { reasoning } = streamFilter(delta, this.reasoningFilter);
    if (!reasoning) return;
    // 正文一旦开始就不再往正文里插思考流，避免「答案...思考中...答案」串联。
    if (this.answerStarted) { this.reasoningBuffer += reasoning; return; }
    if (this.reasoningVisible) this.write(c("gray", `  💭 ${reasoning}`));
    else this.reasoningBuffer += reasoning;
  }

  /** 工具开始：记时；重复工具不刷屏，状态行原地更新。 */
  toolStart(toolName: string): void {
    this.currentTool = { name: toolName, startedAt: Date.now() };
    this.toolCount++;
  }

  /** 工具结果：与 hermes tool_trail 同款 ✓/✗ 逐条留痕（受 /verbose 档位控制）。 */
  toolResult(toolName: string, ok: boolean, detail?: string): void {
    if (this.focusMode || this.progressMode === "off" || this.answerStarted) return;
    const line = `  ${ok ? c("green", "✓") : c("red", "✗")} ${toolName}${detail ? ` ${detail.slice(0, 90)}` : ""}`;
    if (line === this.lastToolResult) return;
    this.lastToolResult = line;
    this.clearLiveStatus();
    this.write(line + "\n");
  }

  /** 状态行：与 hermes 一样固定前缀 + 去重，避免工具结果刷满屏。 */
  status(text: string): void {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean || clean === this.lastStatus) return;
    this.lastStatus = clean;
    if (this.focusMode || this.progressMode === "off" || this.answerStarted) return;
    this.clearLiveStatus();
    this.write(c("gray", `  · ${this.timestamps ? stamp() : ""}${clean}`) + "\n");
  }

  /** 实时状态行（工具计时 / 上下文用量），用 \r 原地刷新，不污染历史。 */
  liveStatus(info: { tool?: string; contextTokens?: number; contextLimit?: number }): void {
    const parts: string[] = [];
    if (info.tool) {
      // 工具耗时从 toolStart 计起，不用整轮耗时冒充工具耗时（hermes tool_trail 口径）。
      const sec = Math.max(0, Math.round((Date.now() - (this.currentTool?.startedAt ?? Date.now())) / 1000));
      parts.push(`${ICONS.bullet()} ${info.tool}${sec > 0 ? ` ${sec}s` : ""}${this.toolCount > 1 ? ` ×${this.toolCount}` : ""}`);
    }
    if (info.contextTokens && info.contextLimit) {
      const pct = Math.min(100, Math.round((info.contextTokens / info.contextLimit) * 100));
      const color: CliColor = pct >= CTX_CRITICAL ? "red" : pct > CTX_BAD ? "yellow" : pct >= CTX_WARN ? "yellow" : "gray";
      parts.push(c(color, `ctx ${pct}% ${formatCount(info.contextTokens)}/${formatCount(info.contextLimit)}`));
    }
    if (!parts.length) return;
    this.write(`\r${c("gray", "  " + parts.join("  ·  ").padEnd(72).slice(0, 76))}\r`);
  }

  clearLiveStatus(): void { this.write("\r" + " ".repeat(78) + "\r"); }

  notice(text: string, level: "info" | "warn" | "error" = "info"): void {
    const color: CliColor = level === "error" ? "red" : level === "warn" ? "yellow" : "blue";
    this.write(c(color, `  ${text}`) + "\n");
  }

  agentEnd(summary: ChatSummary): void {
    this.flushAgentText();
    if (this.reasoningBuffer && this.reasoningVisible) {
      this.write(c("gray", `  💭 ${this.reasoningBuffer.slice(0, 500).trim()}`) + "\n");
    }
    this.reasoningBuffer = "";
    if (!this.answerStarted) {
      this.clearLiveStatus();
      this.write("\n" + c("green", "agent> ") + c("gray", "（本轮无文本回复）") + "\n");
    }
    this.write("\n");
    const parts: string[] = [];
    if (typeof summary.duration === "number") parts.push(`⏱ ${(summary.duration / 1000).toFixed(1)}s`);
    if (typeof summary.tokensUsed === "number") parts.push(`tokens ${formatCount(summary.tokensUsed)}`);
    if (typeof summary.contextTokens === "number" && typeof summary.contextLimit === "number") {
      const mark = summary.contextTokensEstimated ? "~" : "";
      parts.push(`ctx ${mark}${formatCount(summary.contextTokens)}/${formatCount(summary.contextLimit)}`);
    }
    // 即使上游没给 metrics，也留一行收口标记——用户能明确看到「这轮回答完了」。
    if (parts.length === 0) parts.push("done");
    this.write(c("gray", `       ${parts.join(" · ")}`) + "\n");

    // ★ 2026-12-12：轮次总结不止报耗时/tokens。模型只回「任务已完成」时，
    // 从真实工具记录补「做了什么」，否则用户在终端里也只看到五个字。
    if (summary.toolNames?.length) {
      const tally = summary.toolNames.slice(0, 6).join("、");
      const more = summary.toolNames.length > 6 ? ` 等 ${summary.toolNames.length} 类` : "";
      const stats = summary.toolStats;
      const result = stats ? `（${stats.success} 成功${stats.failed ? `、${stats.failed} 失败` : ""}）` : "";
      this.write(c("gray", `       本轮操作：${tally}${more}${result}`) + "\n");
    }
    if (summary.durableTaskId) {
      this.write(c("yellow", `  ${ICONS.warn()} 任务转入后台续跑：${summary.durableTaskId}`) + "\n");
    }
  }
}
