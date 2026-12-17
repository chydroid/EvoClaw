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

/** 思考显示档位：preview=流式有界预览（默认，轮末折叠）/ on=全文实时 / off=不显示。 */
export type ReasoningDisplay = "preview" | "on" | "off";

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
  private reasoningPreview = true; // 默认有界预览：任务中可见，结束后折叠
  private reasoningPreviewCount = 0;
  /** 正文与推理走两条独立过滤状态：同一 SSE 流的两个回调不得共享半截标签缓冲。 */
  private textFilter = { inReasoning: false, pendingTag: "" };
  private reasoningFilter = { inReasoning: false, pendingTag: "" };
  private timestamps = false;
  private focusMode = false;
  private progressMode: ProgressMode = "all";
  private lastToolResult = "";
  private toolCount = 0;
  /** 本轮过程留痕：状态/工具/思考归档，轮末折叠为一条摘要，/process 可回看。 */
  private processLog: string[] = [];
  private processArchived = false;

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

  /** 思考显示档位（默认 preview：流式 5 行预览，轮末折叠；on：全文实时；off：完全不显示）。 */
  setReasoningDisplay(mode: ReasoningDisplay): void {
    this.reasoningVisible = mode === "on";
    this.reasoningPreview = mode === "preview";
  }
  get currentReasoningDisplay(): ReasoningDisplay {
    return this.reasoningVisible ? "on" : this.reasoningPreview ? "preview" : "off";
  }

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
    this.processLog = [];
    this.processArchived = false;
    this.reasoningPreviewCount = 0;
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
    // 思考原文一律归档（无论是否实时显示），轮末折叠为摘要、按需展开。
    // 正文一旦开始就不再往正文里插思考流，避免「答案...思考中...答案」串联。
    this.reasoningBuffer += reasoning;
    if (this.answerStarted) return; // 正文开始后不再往正文插思考，避免串列
    if (this.reasoningVisible) this.write(c("gray", `  💭 ${reasoning}`));
    else if (this.reasoningPreview && this.reasoningPreviewCount < 5) {
      // hermes 经典 CLI 同款 5 行有界预览：任务中能看到在想什么，不刷屏。
      this.reasoningPreviewCount++;
      this.write(c("gray", `  💭 ${reasoning.replace(/\s+/g, " ").trim().slice(0, 100)}`));
    }
  }

  /** 工具开始：记时；重复工具不刷屏，状态行原地更新。 */
  toolStart(toolName: string): void {
    this.currentTool = { name: toolName, startedAt: Date.now() };
    this.toolCount++;
  }

  /** 工具结果：与 hermes tool_trail 同款 ✓/✗ 逐条留痕（受 /verbose 档位控制）。 */
  toolResult(toolName: string, ok: boolean, detail?: string): void {
    const line = `  ${ok ? "✓" : "✗"} ${toolName}${detail ? ` ${detail.slice(0, 90)}` : ""}`;
    this.processLog.push(line);
    if (this.focusMode || this.progressMode === "off" || this.answerStarted) return;
    if (line === this.lastToolResult) return;
    this.lastToolResult = line;
    this.clearLiveStatus();
    this.write(`  ${ok ? c("green", "✓") : c("red", "✗")} ${toolName}${detail ? ` ${detail.slice(0, 90)}` : ""}\n`);
  }

  /** 状态行：与 hermes 一样固定前缀 + 去重，避免工具结果刷满屏。 */
  status(text: string): void {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean || clean === this.lastStatus) return;
    this.lastStatus = clean;
    this.processLog.push(`  · ${clean}`);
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

  /**
   * 「跳到最新」标记（行式 TUI 没有 DOM 滚动条，终端回卷由模拟器管理）。
   * 用户上滚阅读历史后，敲 Ctrl+End 或 /bottom 打印这条分隔线，
   * 即可在回卷缓冲区里一眼定位到当前实时输出位置。
   */
  jumpToLatest(): void {
    this.clearLiveStatus();
    this.write(c("cyan", "  ── ↓ 最新输出（以下为实时区）──") + "\n");
  }

  notice(text: string, level: "info" | "warn" | "error" = "info"): void {
    const color: CliColor = level === "error" ? "red" : level === "warn" ? "yellow" : "blue";
    this.write(c(color, `  ${text}`) + "\n");
  }

  /** 本轮过程摘要：折叠态一行预览（取推理原文，与 WebUI pickThinkingSummary 同口径）。 */
  private processSummary(): string {
    // 优先推理原文（与 WebUI pickThinkingSummary 同口径：折叠后能看到"怎么想"）。
    const r = this.reasoningBuffer.replace(/\s+/g, " ").trim();
    const base = r || this.processLog[0]?.replace(/^  [·✓✗] /, "").replace(/\s+/g, " ").trim() || "";
    return base.length > 30 ? `${base.slice(0, 30)}…` : base;
  }

  /** 是否已归档可展开的过程记录。 */
  hasProcess(): boolean { return this.processLog.length > 0 || this.reasoningBuffer.length > 0; }

  /**
   * 轮次收口后打印折叠入口：过程记录留档，正文始终不折叠。
   * /process 调用同一个方法重放，所以「展开」在行式终端里就是重读归档。
   */
  printProcessDisclosure(): void {
    if (!this.processArchived || !this.hasProcess()) return;
    const steps = this.processLog.length;
    const reasoning = this.reasoningBuffer.length > 0 ? ` · 思考 ${this.reasoningBuffer.length} 字` : "";
    const preview = this.processSummary();
    this.write(c("gray", `  🧠 执行过程（${steps} 步${reasoning}）${preview ? ` ${preview}` : ""} · /process 展开`) + "\n");
  }

  /** 完整回放本轮过程（思考原文 + 逐条状态/工具留痕）。 */
  expandProcess(): void {
    if (!this.processArchived || !this.hasProcess()) {
      this.write(c("gray", "  本轮暂无过程记录\n"));
      return;
    }
    this.write(c("bold", "  ── 执行过程 ──\n"));
    if (this.reasoningBuffer) {
      this.write(c("gray", "  💭 思考原文：\n"));
      for (const line of this.reasoningBuffer.replace(/\s+/g, " ").trim().split(/(?<=[。！？!?;；])\s*/)) {
        if (line) this.write(c("gray", `     ${line}\n`));
      }
    }
    for (const line of this.processLog) this.write(c("gray", `  ${line.replace(/^  /, "     ")}`) + "\n");
    this.write(c("bold", "  ─────────────\n"));
  }

  agentEnd(summary: ChatSummary): void {
    this.flushAgentText();
    this.processArchived = true;
    // 思考原文不再随轮次消失：归档进过程记录，默认折叠、/process 可回放。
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
    // 最后打印过程折叠入口：过程可回看，最终回答/收口信息保持展开。
    this.printProcessDisclosure();
  }
}
