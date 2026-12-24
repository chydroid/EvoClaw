/**
 * 行式 REPL 主体：SSE 流式渲染 + Ctrl+C 三态 + 会话切换 + 输入历史 + 忙时排队。
 * 依赖注入 ChatGateway / input / output，便于纯内存测试（不触网）。
 */
import * as readline from "readline";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { c, ICONS, isColorEnabled, section } from "../utils/colors";
import { apiRequest } from "../utils/api";
import { cancelChat, interruptChat, streamChat, type ChatStreamCallbacks, type ChatStreamHandle } from "../utils/chat-stream";
import { createSession, deleteSession, listSessions, loadSession, type SessionSummary } from "../utils/sessions";
import { currentModel, listModels, switchModel, type ModelInfo } from "../utils/models";
import { historyFilePath, loadHistory, pushHistory, saveHistory, type HistoryEntry } from "./input-history";
import { BANG_USAGE, checkBangSafety, isBangCommand, parseBangCommand, resolveBangCwd, runBangCommand } from "./bang-shell";
import { atPathFragment, completeCommands, completeFiles, completeModels } from "./complete";
import { stashPop, stashPreview, stashPush, type StashEntry } from "./prompt-stash";
import { collapsePaste, sanitizePastedText, shouldCollapsePaste } from "./paste";
import { setProgramStatus } from "./notify";
import { TuiRenderer } from "./render";

export interface ChatGateway {
  streamChat(message: string, sessionId: string, cb: ChatStreamCallbacks): ChatStreamHandle;
  cancel(sessionId: string): Promise<{ aborted: boolean }>;
  /** 规范中断：先服务端 cancel，再兜底断流（避免 durable pause 转后台） */
  interrupt(handle: ChatStreamHandle, sessionId: string): Promise<void>;
  listSessions(): Promise<SessionSummary[]>;
  createSession(agentId: string): Promise<string>;
  loadSession(agentId: string, sid: string): Promise<{ turns: Array<{ role: string; content: string | null; timestamp: string }> }>;
  listModels?(): Promise<ModelInfo[]>;
  currentModel?(): Promise<ModelInfo | null>;
  switchModel?(modelId: string): Promise<{ previous?: string; current: string }>;
}

export interface TuiOptions {
  agentId: string;
  sessionId?: string;
  token?: string;
  chat: ChatGateway;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  historyFile?: string;
  historyLimit?: number;
  /** @ 路径补全的根目录（默认 data/workspace） */
  workspaceDir?: string;
}

interface SlashCommand {
  name: string;
  aliases?: string[];
  usage: string;
  summary: string;
}

const SLASH_COMMANDS: SlashCommand[] = [
  { name: "help", aliases: ["h", "?"], usage: "/help", summary: "显示帮助（含快捷键）" },
  { name: "quit", aliases: ["exit", "q"], usage: "/quit", summary: "退出" },
  { name: "clear", aliases: ["cls"], usage: "/clear", summary: "清屏" },
  { name: "bottom", aliases: ["latest"], usage: "/bottom", summary: "跳到最新输出位置（Ctrl+End）" },
  { name: "history", usage: "/history [N]", summary: "查看当前会话历史（最近 N 条）" },
  { name: "sessions", aliases: ["switch"], usage: "/sessions", summary: "列出并切换会话" },
  { name: "new", aliases: ["reset"], usage: "/new", summary: "新建会话" },
  { name: "switch", usage: "/switch <id|序号>", summary: "切换会话" },
  { name: "cancel", aliases: ["stop"], usage: "/cancel", summary: "中断当前推理" },
  { name: "status", aliases: ["ctx", "context"], usage: "/status", summary: "会话/模型/上下文状态" },
  { name: "model", usage: "/model [id|list]", summary: "查看/切换服务端模型（真实生效）" },
  { name: "stash", usage: "/stash [clear]", summary: "查看/清空暂存的草稿" },
  { name: "approvals", usage: "/approvals [list|approve ID|deny ID]", summary: "查看/处理待人工审批的请求" },
  { name: "queue", aliases: ["q"], usage: "/queue [list|clear|rm N|add <text>]", summary: "管理排队中的消息" },
  { name: "bell", usage: "/bell", summary: "切换轮次完成提示音" },
  { name: "edit", aliases: ["compose", "prompt"], usage: "/edit", summary: "用 $EDITOR 编辑多行消息" },
  // ── hermes 对齐新增 ──
  { name: "reasoning", usage: "/reasoning [preview|on|off]", summary: "思考显示：preview 有界预览（默认）/ on 全文 / off 隐藏；轮末均折叠" },
  { name: "process", aliases: ["trace", "expand"], usage: "/process", summary: "展开上一轮的执行过程（思考原文 + 工具/状态留痕）" },
  { name: "usage", usage: "/usage", summary: "上下文用量与最近工具统计" },
  { name: "tools", usage: "/tools [查询]", summary: "列出/搜索已注册工具" },
  { name: "agents", aliases: ["tasks"], usage: "/agents", summary: "列出后台持久任务" },
  { name: "compactions", usage: "/compactions", summary: "查看本会话压缩链" },
  { name: "retry", usage: "/retry", summary: "重发上一条用户消息" },
  { name: "delete", aliases: ["rm"], usage: "/delete <会话ID>", summary: "删除会话（在途任务拒绝）" },
  { name: "copy", usage: "/copy", summary: "复制上一条回复到剪贴板（OSC 52 / xclip）" },
  { name: "paste", usage: "/paste", summary: "从剪贴板粘贴为草稿（不自动发送）" },
  { name: "yolo", usage: "/yolo", summary: "显示自动执行策略说明（需 WebUI 配置）" },
  // ── 第二轮 hermes 精化 ──
  { name: "verbose", aliases: ["v"], usage: "/verbose", summary: "切换工具进度显示档位（off/new/all/verbose）" },
  { name: "timestamps", aliases: ["ts"], usage: "/timestamps [on|off]", summary: "消息时间戳开关" },
  { name: "title", usage: "/title <名称>", summary: "重命名当前会话（服务端持久化）" },
  { name: "focus", usage: "/focus [on|off]", summary: "专注模式：只显示用户消息与最终回复" },
  { name: "palette", aliases: ["p"], usage: "/palette [关键词]", summary: "模糊查找命令（Ctrl+P）" },
];


export class TuiRepl {
  private rl: readline.Interface;
  private renderer: TuiRenderer;
  private sessionId: string | undefined;
  private agentId: string;
  private activeStream: ChatStreamHandle | undefined;
  private pendingQueue: string[] = [];
  private draftLines: string[] = [];
  private continueNext = false;
  private history: HistoryEntry[];
  private readonly historyFile: string;
  private readonly historyLimit: number;
  private model: string | undefined;
  private stash: StashEntry[] = [];
  private modelIds: string[] | undefined;
  private lastInterruptAt = 0;
  private lastEscapeAt = 0;
  private bellEnabled = false;
  private closing = false;
  private selection: SessionSummary[] = [];
  private selecting = false;
  private selectionCommands: SlashCommand[] = [];
  private selectingCommands = false;
  /** 最近一轮的用户消息与回复，供 /retry 与 /copy 使用（hermes turn 记录） */
  private lastUserMessage = "";
  private lastReply = "";
  /** 本轮上下文实时用量（usage SSE 事件刷新） */
  private contextTokens: number | undefined;
  private contextLimit: number | undefined;
  private liveTimer: NodeJS.Timeout | undefined;
  /** 会话标题（/title 设置，服务器持久化的 customName） */
  private sessionTitle: string | undefined;
  private focusMode = false;
  private pasteCounter = 0;
  private collapsedPastes = new Map<string, string>();
  /** 在飞流序号：忙时 /retry /edit 等直接提交命令必须排队而非覆盖 activeStream */
  private streamEpoch = 0;
  private interruptPending = false;
  /** 忙时斜杠命令直发（hermes should_bypass_active_session），普通消息仍排队 */
  private static readonly BYPASS_BUSY = new Set([
    "help", "h", "?", "quit", "exit", "q", "clear", "cls", "status", "ctx", "context",
    "bottom", "latest",
    "model", "stash", "approvals", "queue", "q", "bell", "reasoning", "process", "trace", "expand", "usage", "tools",
    "agents", "tasks", "compactions", "yolo", "copy", "paste", "history",
    "verbose", "v", "timestamps", "ts", "title", "focus", "palette", "p",
    // /retry 忙时必须立即执行：它自己会把上一条消息排队，而不是把 "/retry" 当消息排队。
    "retry",
  ]);

  constructor(private readonly opts: TuiOptions) {
    this.agentId = opts.agentId;
    this.sessionId = opts.sessionId;
    this.historyFile = opts.historyFile ?? historyFilePath();
    this.historyLimit = opts.historyLimit ?? 200;
    this.history = loadHistory(this.historyFile, this.historyLimit);
    const output = opts.output ?? process.stdout;
    this.renderer = new TuiRenderer({ output, color: isColorEnabled() });
    this.rl = readline.createInterface({
      input: opts.input ?? process.stdin,
      output,
      terminal: !!(opts.input ? (opts.input as { isTTY?: boolean }).isTTY : process.stdin.isTTY),
      prompt: c("cyan", "you> "),
      history: this.history.map((h) => h.text),
      historySize: this.historyLimit,
      // 屏蔽 readline 内建的 Ctrl+P/N 历史翻页：它们由命令面板接管（hermes 对齐）。
      // 不解绑时内建 handler 先于我们的 keypress 监听器执行，面板关键词会被历史记录污染。
      // ↑/↓ 历史仍可用（走事件分派的 name=up/down，不经过这两个方法引用）。
      completer: (line: string, callback: (err?: null | Error, result?: readline.CompleterResult) => void) => {
        this.completeLine(line).then((matches) => callback(null, [matches, line]), () => callback(null, [[], line]));
      },
    });
    // readline 内建 Ctrl+P / Ctrl+N 走原型上的 _historyPrev / _historyNext，
    // 早于我们的 keypress 监听器改写 line。置空后 Ctrl+P 只由命令面板处理。
    // ↑/↓ 历史仍可用（走 name=up/down 的分支，不经过这两个方法）。
    const rlProto = this.rl as unknown as { _historyPrev?: () => void; _historyNext?: () => void };
    rlProto._historyPrev = () => {};
    rlProto._historyNext = () => {};
  }

  /** 补全：斜杠命令 / `/model <id>` / `@路径`。 */
  private async completeLine(line: string): Promise<string[]> {
    const commandNames = SLASH_COMMANDS.flatMap((cmd) => [cmd.name, ...(cmd.aliases ?? [])]);
    if (line.startsWith("/")) {
      const [cmd, ...rest] = line.slice(1).split(/\s+/);
      const arg = rest.join(" ");
      if (cmd.toLowerCase() === "model" && rest.length > 0) {
        const ids = await this.cachedModelIds();
        return completeModels(arg, ids);
      }
      if (rest.length === 0) return completeCommands(line, commandNames);
      return [];
    }
    const at = atPathFragment(line);
    if (at) {
      const dir = this.opts.workspaceDir ?? resolveBangCwd();
      const files = completeFiles(at.fragment, dir);
      return files.map((f) => "@" + f);
    }
    return [];
  }

  private async cachedModelIds(): Promise<string[]> {
    if (this.modelIds) return this.modelIds;
    try {
      const list = this.opts.chat.listModels ? await this.opts.chat.listModels() : await listModels(this.opts.token);
      this.modelIds = list.map((m) => m.id);
    } catch { this.modelIds = []; }
    return this.modelIds;
  }

  get currentSessionId(): string | undefined { return this.sessionId; }

  async start(): Promise<void> {
    this.renderer.write(section("EvoClaw TUI Chat"));
    if (this.sessionId) {
      try {
        await this.opts.chat.loadSession(this.agentId, this.sessionId);
        this.renderer.notice(`已恢复会话 ${this.sessionId}`, "info");
      } catch {
        this.renderer.notice("会话不存在，将新建会话", "warn");
        this.sessionId = undefined;
      }
    }
    if (!this.sessionId) {
      try {
        this.sessionId = await this.opts.chat.createSession(this.agentId);
        this.renderer.notice(`新会话 ${this.sessionId}`, "info");
      } catch (err) {
        this.renderer.notice(`创建会话失败：${err instanceof Error ? err.message : String(err)}（无会话跟踪）`, "warn");
      }
    }
    this.renderer.sessionHeader({ sessionId: this.sessionId ?? "(none)", agentId: this.agentId, model: this.model, title: this.sessionTitle });
    this.renderer.write(c("gray", "  输入消息发送；!cmd 本地执行；Tab 补全；Ctrl+S 暂存/取回；Ctrl+G 编辑；Ctrl+L 清屏；Ctrl+D 空行退出；Ctrl+K 发送下一条排队消息。\n"));
    this.renderer.write(c("gray", "  Shift+Enter/Ctrl+J 或 \\ 续行；双击 ESC 丢弃草稿；Ctrl+C：清草稿/中断/双击强退；忙时斜杠命令立即执行，普通消息排队。\n"));
    this.renderer.write(c("gray", "  Ctrl+P 命令面板；/title 命名会话；/verbose 工具进度档位；/process 展开上一轮过程。Ctrl+End 或 /bottom 跳到最新输出。/help 查看全部命令。\n\n"));

    this.rl.on("line", (line) => { void this.onLine(line); });
    this.rl.on("SIGINT", () => { void this.handleInterrupt(); });
    // Node 运行时 readline.Interface 暴露 input/history/clearLine，但 @types/node 22 未声明。
    const rlInternals = this.rl as unknown as {
      input: NodeJS.ReadableStream;
      history: string[];
      clearLine(): void;
    };
    // Ctrl+J 插入换行（hermes / Claude Code 一致）；\ 与 Ctrl+O 亦提供续行。
    rlInternals.input.on("keypress", (_str: string, key?: { ctrl?: boolean; name?: string }) => {
      if (key?.ctrl && key.name === "j") { this.continueNext = true; this.renderer.write("\n  > "); }
    });
    // 括号粘贴：readline 的 paste 事件一次给出整段文本，折叠大段粘贴防误发。
    (this.rl as unknown as { on(event: "paste", cb: (text: string) => void): void }).on("paste", (text: string) => {
      const clean = sanitizePastedText(text);
      if (clean && shouldCollapsePaste(clean) && !this.rl.line.trim().startsWith("/")) {
        this.pasteCounter++;
        const { placeholder } = collapsePaste(clean, this.pasteCounter);
        this.rl.write(placeholder);
        this.collapsedPastes.set(placeholder, clean);
        this.renderer.notice(`大段粘贴已折叠（原文 ${clean.split("\n").length} 行），发送时读取文件`, "info");
      } else this.rl.write(clean);
    });
    rlInternals.input.on("keypress", (_str: string, key?: { ctrl?: boolean; name?: string; shift?: boolean }) => { void (async () => {
      if (key?.ctrl && key.name === "o") {
        this.continueNext = true;
        this.renderer.write("\n  > ");
      }
      // 双击 ESC（300ms 内）：丢弃草稿但保留在历史，可 ↑ 找回（hermes 对齐）
      if (key?.name === "escape") {
        const now = Date.now();
        if (now - this.lastEscapeAt < 300) {
          const draft = this.rl.line.trim();
          if (draft) {
            this.history = pushHistory(this.history, draft, this.historyLimit);
            this.rl.write("");
            (this.rl as unknown as { clearLine(): void }).clearLine();
            this.draftLines = [];
            this.renderer.write(c("gray", "  已丢弃草稿（保留在历史）\n"));
          }
          this.lastEscapeAt = 0;
        } else this.lastEscapeAt = now;
      }
      // Ctrl+G：调用 $EDITOR 编辑多行消息（hermes 对齐）
      if (key?.ctrl && key.name === "g") {
        const text = this.editInExternalEditor();
        if (text && this.activeStream) {
          this.pendingQueue.push(text);
          this.renderer.notice("已排队（本轮结束后发送）", "info");
          this.rl.prompt();
        } else if (text) void this.submit(text);
        else this.rl.prompt();
      }
      // Ctrl+End：跳到最新输出位置（行式 TUI 用分隔线在回卷缓冲里标记实时区）
      if (key?.ctrl && (key.name === "end" || key.name === "down")) {
        this.renderer.jumpToLatest();
        this.rl.prompt();
        return;
      }
      // Ctrl+L：清屏（hermes /clear / Ctrl+L）
      if (key?.ctrl && key.name === "l") {
        this.renderer.write("\x1b[2J\x1b[H");
        this.rl.prompt();
        return;
      }
      // Ctrl+P：命令面板（hermes /palette）；有草稿时先作为关键词预填。
      if (key?.ctrl && key.name === "p") {
        const kw = this.rl.line.trim();
        // 必须直接清空 line：rl.write("") 在部分 Node 版本只清屏幕不重置内部缓冲，
        // 残留草稿会拼到后续面板输入上（如「测试时间戳ver」导致无匹配）。
        const rlLine = this.rl as unknown as { line: string };
        rlLine.line = "";
        this.rl.write("");
        (this.rl as unknown as { clearLine(): void }).clearLine();
        const matches = fuzzyMatchCommands(kw, SLASH_COMMANDS);
        this.showCommandPalette(matches);
        return;
      }
      // Ctrl+Q：中断但不强制退出（hermes _tui_handle_ctrl_q），双击 Ctrl+C 的温和替代。
      if (key?.ctrl && key.name === "q") {
        if (this.activeStream) {
          const sid = this.sessionId;
          if (sid) await this.opts.chat.interrupt(this.activeStream, sid);
          else this.activeStream.abort();
          this.clearLive();
          this.renderer.write(c("yellow", `  ${ICONS.warn()} 已中断（Ctrl+Q）\n`));
          this.activeStream = undefined;
        }
        this.rl.prompt();
        return;
      }
      // Ctrl+X：会话切换器（hermes Ink Ctrl+X / F7）。
      if (key?.ctrl && key.name === "x") {
        void this.handleSlash("/sessions");
        return;
      }
      // Ctrl+R：反向搜索输入历史（hermes readline Ctrl+R）。
      if (key?.ctrl && key.name === "r") {
        const recent = this.history.slice(0, 8);
        if (!recent.length) this.renderer.notice("历史为空", "info");
        else recent.forEach((h, i) => this.renderer.write(c("gray", `  ${i + 1}. ${h.text.slice(0, 120)}\n`)));
        this.renderer.write(c("gray", "  ↑ 方向键翻历史；Ctrl+R 显示最近 8 条\n"));
        this.rl.prompt();
        return;
      }
      // Ctrl+D：仅空草稿时退出（hermes cli_tui_mixin 语义）
      if (key?.ctrl && key.name === "d" && !this.rl.line.trim() && !this.draftLines.length) {
        this.renderer.write(c("gray", "Goodbye!\n"));
        this.closing = true;
        this.flushHistory();
        this.rl.close();
        return;
      }
      // Ctrl+K：立即发送队列下一条（hermes useInputHandlers 867-874）
      if (key?.ctrl && key.name === "k") {
        const next = this.pendingQueue.shift();
        if (next) { this.renderer.notice("已发送队列下一条", "info"); void this.submit(next); }
        else this.renderer.notice("队列为空", "info");
        this.rl.prompt();
        return;
      }
      // Shift+Tab：展示自动执行策略说明（本项目无安全开关端点，不伪造状态）
      if (key?.name === "tab" && key.shift) {
        this.renderer.notice("自动执行策略请在 WebUI → Security 配置（TUI 不提供本地开关）", "info");
        this.rl.prompt();
        return;
      }
      // Ctrl+S：无草稿时取回栈顶；有草稿时停放草稿（hermes prompt_stash 语义）
      if (key?.ctrl && key.name === "s") {
        const draft = (this.rl.line + (this.draftLines.length ? "\n" + this.draftLines.join("\n") : "")).trim();
        if (draft) {
          this.stash = stashPush(this.stash, draft);
          this.renderer.write(c("gray", `  📌 已暂存草稿（${this.stash.length}）：${stashPreview(draft)}\n`));
          this.rl.write("");
          (this.rl as unknown as { clearLine(): void }).clearLine();
          this.draftLines = [];
        } else {
          const popped = stashPop(this.stash);
          this.stash = popped.entries;
          if (popped.text) {
            this.draftLines = popped.text.split("\n");
            const last = this.draftLines.pop() ?? "";
            this.rl.write(last);
            this.renderer.write(c("gray", "  📌 已取回草稿（Ctrl+O 续行）\n"));
          } else this.renderer.write(c("gray", "  暂无暂存草稿\n"));
        }
        this.rl.prompt();
      }
    })(); });
    this.rl.on("close", () => { this.flushHistory(); });
    this.rl.prompt();
  }

  /** Ctrl+C 三态：清草稿 → 中断推理 → 退出。 */
  async handleInterrupt(): Promise<void> {
    if (this.selecting) { this.selecting = false; this.selection = []; this.rl.prompt(); return; }
    if (this.selectingCommands) { this.selectingCommands = false; this.selectionCommands = []; this.rl.prompt(); return; }
    if (this.rl.line.trim() || this.draftLines.length > 0) {
      this.rl.write("");
      (this.rl as unknown as { clearLine(): void }).clearLine();
      this.draftLines = [];
      this.renderer.write(c("gray", "  （草稿已清空）\n"));
      this.rl.prompt();
      return;
    }
    if (this.activeStream) {
      const now = Date.now();
      // 运行期间第二次 Ctrl+C（2s 内）强制退出（hermes 对齐）
      if (now - this.lastInterruptAt < 2000) {
        this.renderer.write(c("red", "  强制退出\n"));
        this.closing = true;
        this.flushHistory();
        this.rl.close();
        return;
      }
      this.lastInterruptAt = now;
      // 先占住中断标记，避免并发 SIGINT 重复发 cancel/abort 或误判为强退。
      if (this.interruptPending) return;
      this.interruptPending = true;
      const stream = this.activeStream;
      this.activeStream = undefined;
      this.streamEpoch++;
      const sid = this.sessionId;
      try {
        if (sid) await this.opts.chat.interrupt(stream, sid);
        else stream.abort();
      } finally {
        this.interruptPending = false;
      }
      this.clearLive();
      this.renderer.write(c("yellow", `  ${ICONS.warn()} 已中断\n`));
      this.rl.prompt();
      return;
    }
    this.renderer.write(c("gray", "Goodbye!\n"));
    this.closing = true;
    this.clearLive();
    this.flushHistory();
    this.rl.close();
  }

  /** 统一清理实时状态定时器与屏幕残留（hermes status_bar 收口）。 */
  private clearLive(): void {
    if (this.liveTimer) { clearInterval(this.liveTimer); this.liveTimer = undefined; }
    this.renderer.clearLiveStatus();
  }

  private flushHistory(): void {
    try { saveHistory(this.historyFile, this.history); } catch { /* 只读文件系统等：静默 */ }
  }

  /**
   * 渲染命令面板（hermes /palette）。
   *
   * hermes 的面板支持「输入关键词继续过滤」，这里对齐：面板打开后如果输入的不是
   * 序号而是文本，就当作新关键词重新过滤（`fuzzyMatchCommands` 对全部命令做匹配，
   * 不截断），保证任何一条命令都能被搜到——早期实现硬截断前 20 条，`/verbose` 这类
   * 靠后的命令根本够不着。
   */
  private showCommandPalette(matches: SlashCommand[]): void {
    if (!matches.length) {
      this.selectionCommands = [];
      this.selectingCommands = false;
      this.renderer.notice("无匹配命令", "info");
      this.rl.prompt();
      return;
    }
    this.selectionCommands = matches.slice(0, 50);
    this.selectingCommands = true;
    this.renderer.write(c("cyan", "  命令面板（输入序号执行，输入关键词继续过滤，回车取消）：") + "\n");
    this.selectionCommands.forEach((cmd, i) => {
      this.renderer.write(`   ${String(i + 1).padStart(2)}. ${cmd.usage.padEnd(28)} ${cmd.summary}\n`);
    });
    if (matches.length > this.selectionCommands.length) {
      this.renderer.write(c("gray", `  共 ${matches.length} 条，输入关键词缩小范围\n`));
    }
    this.rl.prompt();
  }

  private async onLine(raw: string): Promise<void> {
    if (this.closing) return;

    // 命令面板选择模式
    if (this.selectingCommands) {
      const raw2 = raw.trim();
      const idx = parseInt(raw2, 10);
      if (/^\d+$/.test(raw2) && idx >= 1 && idx <= this.selectionCommands.length) {
        const cmd = this.selectionCommands[idx - 1]!;
        this.selectionCommands = [];
        this.selectingCommands = false;
        // ★ 2026-12-24 审计修复（P2）：handleSlash 期望带前导 "/"（内部 slice(1)），
        //   此前 replace(/^\//,"") 去掉斜杠后传入 "help"，slice(1)→"elp" 匹配不到
        //   任何命令，面板选中的命令静默失效。保留 usage 的前导斜杠。
        await this.handleSlash(cmd.usage.split(" ")[0]!);
        return; // handleSlash 已 prompt
      }
      if (raw2) {
        // 不是序号 → 当作新关键词重新过滤（hermes 面板可搜索）
        const next = fuzzyMatchCommands(raw2, SLASH_COMMANDS);
        this.showCommandPalette(next);
        return;
      }
      this.selectionCommands = [];
      this.selectingCommands = false;
      this.renderer.write(c("gray", "  已取消\n"));
      this.rl.prompt();
      return;
    }

    // 会话选择模式
    if (this.selecting) {
      this.selecting = false;
      const idx = parseInt(raw.trim(), 10);
      if (Number.isFinite(idx) && idx >= 1 && idx <= this.selection.length) {
        await this.switchTo(this.selection[idx - 1]);
      } else {
        this.renderer.write(c("gray", "  已取消\n"));
      }
      this.selection = [];
      this.rl.prompt();
      return;
    }

    const line = raw.trimEnd();
    // 行尾 \ 续行
    if (line.endsWith("\\") || this.continueNext) {
      this.continueNext = false;
      this.draftLines.push(line.endsWith("\\") ? line.slice(0, -1) : line);
      this.renderer.write(c("gray", "  > "));
      return;
    }
    if (this.draftLines.length > 0) {
      this.draftLines.push(line);
      const text = this.draftLines.join("\n");
      this.draftLines = [];
      await this.submit(text);
      return;
    }
    if (!line.trim()) { this.rl.prompt(); return; }

    // !<cmd>：本地 shell，零模型轮次（hermes bang_shell 对齐）
    if (isBangCommand(line.trim())) {
      await this.runBang(line.trim());
      return;
    }

    if (line.trim().startsWith("/")) {
      const cmd = line.trim().slice(1).split(/\s+/)[0]?.toLowerCase() ?? "";
      // hermes should_bypass_active_session：查询/控制类斜杠命令在忙时立即执行，
      // 不被当成普通消息排队；产生新一轮推理的命令仍排队。
      if (this.activeStream && !TuiRepl.BYPASS_BUSY.has(cmd)) {
        this.pendingQueue.push(line.trim());
        this.renderer.notice("已排队（本轮结束后执行）", "info");
        this.rl.prompt();
        return;
      }
      await this.handleSlash(line.trim());
      return;
    }

    if (this.activeStream) {
      this.pendingQueue.push(line.trim());
      this.renderer.notice("已排队（本轮结束后发送）", "info");
      this.rl.prompt();
      return;
    }
    await this.submit(line.trim());
  }

  /** 大段粘贴占位符还原：发送时读回原文（文件可能已被外部修改，以磁盘为准）。 */
  private resolvePastes(text: string): string {
    return text.replace(/\[粘贴 #\d+: [^\]]+→ ([^\]]+\.txt)\]/g, (_m, file: string) => {
      try { return fs.readFileSync(file, "utf-8"); }
      catch { return this.collapsedPastes.get(_m) ?? _m; }
    });
  }

  private async submit(rawText: string, fromQueue = false): Promise<void> {
    const text = this.resolvePastes(rawText);
    if (Buffer.byteLength(text, "utf-8") > 32 * 1024) {
      this.renderer.notice("消息超过服务端 32KB 上限，请精简后重试（折叠粘贴仍按原文发送）", "error");
      this.rl.prompt();
      return;
    }
    // 排队投递必须确认轮次已经收口；忙时的直接提交（/retry、/edit、Ctrl+G）改走排队。
    if (!fromQueue && this.activeStream) {
      this.pendingQueue.push(text);
      this.renderer.notice("已排队（本轮结束后发送）", "info");
      this.rl.prompt();
      return;
    }
    if (!this.sessionId) {
      try { this.sessionId = await this.opts.chat.createSession(this.agentId); }
      catch (err) { this.renderer.notice(`无法创建会话：${err instanceof Error ? err.message : String(err)}`, "error"); this.rl.prompt(); return; }
    }
    this.lastUserMessage = text;
    this.history = pushHistory(this.history, text, this.historyLimit);
    (this.rl as unknown as { history: string[] }).history = this.history.map((h) => h.text);
    this.flushHistory();
    this.renderer.userEcho(text);
    this.renderer.agentStart();
    setProgramStatus("working");

    // 实时状态行：工具计时 + 上下文用量（hermes status_rule 的行式投影）
    this.liveTimer = setInterval(() => {
      this.renderer.liveStatus({
        tool: this.renderer.currentToolName(),
        contextTokens: this.contextTokens,
        contextLimit: this.contextLimit,
      });
    }, 1000);
    this.liveTimer.unref();

    const sid = this.sessionId;
    const epoch = this.streamEpoch;
    const handle = this.opts.chat.streamChat(text, sid, {
      onUnderstanding: (t) => this.renderer.status(`📋 ${t}`),
      onStatus: (t) => this.renderer.status(t),
      onProgressSummary: (info) => this.renderer.status(`${info.type}: ${info.count ?? ""} ${info.detail ?? ""}`),
      onDelta: (delta) => this.renderer.agentDelta(delta),
      onReasoningState: (active) => {
        if (active) this.renderer.status("💭 思考中…" );
      },
      onReasoning: (delta) => this.renderer.agentReasoning(delta),
      onToolStart: (name) => this.renderer.toolStart(name),
      onToolResult: (name, ok, detail) => this.renderer.toolResult(name, ok, detail),
      onUsage: (n) => { this.contextTokens = n; },
      onError: (msg) => this.renderer.notice(msg, "error"),
      onDone: () => { /* 摘要在 promise 收口时统一打印，避免双 done 打印两遍 */ },
    });
    this.activeStream = handle;
    let result;
    try {
      result = await handle.promise;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.renderer.notice(`本轮异常：${msg}`, "error");
      setProgramStatus("error", msg);
      return;
    } finally {
      // 中断/切换会话可能已经开启新一轮，不能误停新轮的定时器。
      if (epoch === this.streamEpoch) this.clearLive();
    }
    // 已被中断/取代的流不再打印收口摘要，也不再投递队列。
    if (epoch !== this.streamEpoch) return;
    this.activeStream = undefined;
    this.lastReply = result.summary.reply || this.lastReply;
    if (result.summary.contextLimit !== undefined) this.contextLimit = result.summary.contextLimit;
    if (result.summary.contextTokens !== undefined) this.contextTokens = result.summary.contextTokens;
    this.renderer.agentEnd(result.summary);
    setProgramStatus("done", result.summary.reply.slice(0, 120));
    if (this.bellEnabled) this.renderer.write("\x07");
    this.rl.prompt();

    // 单个 drain 定时器串行消费队列，防止 Ctrl+K / 普通消息与自动投递互相抢占。
    this.scheduleQueueDrain();
  }

  /** 队列串行投递：任何时刻只有一个 drain 活跃。 */
  private queueDrainScheduled = false;
  private scheduleQueueDrain(): void {
    if (this.queueDrainScheduled || this.activeStream) return;
    const next = this.pendingQueue.shift();
    if (!next) return;
    this.queueDrainScheduled = true;
    // 排队项可能是斜杠命令：忙时被排队的 /xxx 必须重放为命令，不能把字面量 "/xxx" 当消息发给模型。
    const deliver = next.trim().startsWith("/")
      ? this.handleSlash(next.trim()).then(() => undefined)
      : this.submit(next, true).then(() => undefined);
    void deliver.finally(() => {
      this.queueDrainScheduled = false;
      if (!this.activeStream && this.pendingQueue.length) this.scheduleQueueDrain();
    });
  }

  /** !<cmd> 本地执行：不进入 history、不创建会话、不发送任何模型请求。 */
  private async runBang(line: string): Promise<void> {
    const command = parseBangCommand(line);
    if (!command) { this.renderer.notice(BANG_USAGE, "info"); this.rl.prompt(); return; }
    const safety = checkBangSafety(command);
    if (!safety.allowed) {
      this.renderer.notice(`🚫 ${safety.reason}`, "warn");
      this.rl.prompt();
      return;
    }
    if (safety.reason) this.renderer.notice(`⚠ ${safety.reason}`, "warn");
    const result = await runBangCommand(command);
    if (result.output) this.renderer.write(result.output.endsWith("\n") ? result.output : result.output + "\n");
    if (result.error) this.renderer.notice(result.error, "error");
    if (result.timedOut) this.renderer.notice("命令超时（120s），已终止进程树", "warn");
    if (result.truncated) this.renderer.notice("输出超过 64KB 已截断", "warn");
    if (result.exitCode) this.renderer.notice(`退出码 ${result.exitCode}`, "info");
    this.rl.prompt();
  }

  private async handleSlash(line: string): Promise<void> {
    const [cmd, ...args] = line.slice(1).split(/\s+/);
    switch (cmd.toLowerCase()) {
      case "help":
      case "h":
      case "?":
        for (const c of SLASH_COMMANDS) this.renderer.write(`  ${c.usage.padEnd(34)} ${c.summary}\n`);
        this.renderer.write(c("gray", "\n  快捷键：Tab 补全 · Ctrl+S 暂存/取回 · Ctrl+G 编辑器 · Ctrl+L 清屏 · Ctrl+D 退出 · Ctrl+K 发队列 · Ctrl+End 跳到最新 · Esc×2 丢草稿 · Ctrl+C 清草稿/中断/强退\n"));
        this.renderer.write(c("gray", "  本地命令：!cmd 执行 · \\ 或 Ctrl+O 续行 · 忙时斜杠命令立即执行\n"));
        break;
      case "quit":
      case "exit":
      case "q":
        this.renderer.write(c("gray", "Goodbye!\n"));
        this.closing = true;
        this.flushHistory();
        this.rl.close();
        return;
      case "clear":
        this.renderer.write("\x1b[2J\x1b[H");
        break;
      case "bottom":
      case "latest":
        this.renderer.jumpToLatest();
        this.rl.prompt();
        break;
      case "history": {
        if (!this.sessionId) { this.renderer.notice("无活动会话", "warn"); break; }
        try {
          const detail = await this.opts.chat.loadSession(this.agentId, this.sessionId);
          if (!detail.turns.length) this.renderer.notice("会话暂无消息", "info");
          const limit = Math.max(1, parseInt(args[0] ?? "", 10) || 20);
          const turns = detail.turns.slice(-limit);
          for (const t of turns) {
            const text = (t.content ?? "").replace(/\s+/g, " ").slice(0, 200);
            this.renderer.write(`  ${c("cyan", `[${t.role}]`)} ${text}\n`);
          }
          if (detail.turns.length > turns.length) {
            this.renderer.write(c("gray", `  仅显示最近 ${turns.length}/${detail.turns.length} 条\n`));
          }
        } catch (err) { this.renderer.notice(err instanceof Error ? err.message : String(err), "error"); }
        break;
      }
      case "sessions": {
        try {
          this.selection = await this.opts.chat.listSessions();
          if (!this.selection.length) { this.renderer.notice("暂无会话", "info"); break; }
          this.selection.slice(0, 20).forEach((s, i) => {
            const mark = s.sessionId === this.sessionId ? "*" : " ";
            this.renderer.write(` ${mark}${i + 1}. ${s.sessionId}  agent:${s.agentId}  turns:${s.turnCount}\n`);
          });
          this.renderer.write(c("gray", "  输入序号切换，回车取消：\n"));
          this.selecting = true;
          return; // 不立即 prompt，等选择输入
        } catch (err) { this.renderer.notice(err instanceof Error ? err.message : String(err), "error"); }
        break;
      }
      case "new": {
        try {
          this.sessionId = await this.opts.chat.createSession(this.agentId);
          this.pendingQueue = [];
          this.resetTurnState();
          this.renderer.notice(`新会话 ${this.sessionId}`, "info");
        } catch (err) { this.renderer.notice(err instanceof Error ? err.message : String(err), "error"); }
        break;
      }
      case "switch": {
        const target = args[0];
        if (!target) { this.renderer.notice("用法：/switch <id|序号>", "warn"); break; }
        const sessions = await this.opts.chat.listSessions().catch(() => []);
        const selected = /^\d+$/.test(target) ? sessions[parseInt(target, 10) - 1]
          : sessions.find((s) => s.sessionId === target);
        if (selected) await this.switchTo(selected);
        else {
          // 允许直接切换到一个已知 ID（即使列表未列出）
          await this.switchTo({ sessionId: target, agentId: this.agentId, turnCount: 0, status: "active" });
        }
        break;
      }
      case "cancel": {
        if (this.activeStream && this.sessionId) {
          this.streamEpoch++;
          await this.opts.chat.interrupt(this.activeStream, this.sessionId);
          this.activeStream = undefined;
          this.clearLive();
          this.renderer.notice("已中断", "info");
        } else this.renderer.notice("当前无在飞任务", "info");
        break;
      }
      case "status":
      case "ctx":
      case "context": {
        this.renderer.write(`  session: ${this.sessionId ?? "(none)"}  agent: ${this.agentId}  模型: ${this.model ?? "default"}\n`);
        if (this.contextTokens && this.contextLimit) {
          this.renderer.write(`  上下文：${this.contextTokens}/${this.contextLimit} (${Math.round(this.contextTokens / this.contextLimit * 100)}%)\n`);
        } else this.renderer.write(c("gray", "  上下文：本轮尚无 usage 上报\n"));
        break;
      }
      case "model": {
        const target = args.join(" ");
        if (target === "list" || (!target && !args.length)) {
          try {
            const list = this.opts.chat.listModels ? await this.opts.chat.listModels() : await listModels(this.opts.token);
            const current = this.opts.chat.currentModel ? await this.opts.chat.currentModel() : await currentModel(this.opts.token);
            this.model = current?.id;
            this.renderer.write(`  当前模型：${this.model ?? "(未配置)"}\n`);
            if (target === "list" || !list.length) {
              for (const m of list.slice(0, 30)) {
                this.renderer.write(`    ${m.id === this.model ? "*" : " "} ${m.id}  ${m.provider ?? ""} ${m.name ?? ""}\n`);
              }
            }
          } catch (err) { this.renderer.notice(err instanceof Error ? err.message : String(err), "error"); }
          break;
        }
        try {
          const switched = this.opts.chat.switchModel
            ? await this.opts.chat.switchModel(target)
            : await switchModel(target, this.opts.token);
          this.model = switched.current;
          this.renderer.notice(`模型已切换为 ${switched.current}${switched.previous ? `（原 ${switched.previous}）` : ""}`, "info");
        } catch (err) { this.renderer.notice(err instanceof Error ? err.message : String(err), "error"); }
        break;
      }
      case "stash": {
        if (args[0]?.toLowerCase() === "clear") {
          this.stash = [];
          this.renderer.notice("草稿栈已清空", "info");
          break;
        }
        if (!this.stash.length) { this.renderer.notice("暂无暂存草稿（Ctrl+S 暂存/取回）", "info"); break; }
        this.stash.forEach((s, i) => this.renderer.write(`  ${i + 1}. ${stashPreview(s.text)}\n`));
        this.renderer.write(c("gray", "  Ctrl+S 取回最近一条 · /stash clear 清空\n"));
        break;
      }
      case "approvals": {
        const verb = args[0]?.toLowerCase();
        try {
          if (verb === "approve" || verb === "deny") {
            const id = args[1];
            if (!id) { this.renderer.notice(`用法：/approvals ${verb} <id>`, "warn"); break; }
            const path = verb === "approve" ? "/api/permission/approve" : "/api/permission/deny";
            await apiRequest("POST", path, { requestId: id }, { token: this.opts.token });
            this.renderer.notice(`已${verb === "approve" ? "批准" : "拒绝"} ${id}`, "info");
            break;
          }
          const r = await apiRequest<{ requests: Array<{ id: string; operation?: string; target?: string; description?: string }> }>(
            "GET", "/api/permission/requests", undefined, { token: this.opts.token },
          );
          const requests = r.data?.requests ?? [];
          if (!requests.length) { setProgramStatus("idle"); this.renderer.notice("暂无待审批请求", "info"); break; }
          setProgramStatus("blocked", `${requests.length} 项待审批`);
          for (const q of requests.slice(0, 20)) {
            // 服务端字段是 operation/target/description（见 protocol-adapter.ts）。
            this.renderer.write(`  ${c("cyan", q.id)}  ${q.operation ?? ""} ${q.target ?? ""}  ${q.description ?? ""}\n`);
          }
          this.renderer.write(c("gray", "  /approvals approve <id> · /approvals deny <id>\n"));
        } catch (err) { this.renderer.notice(err instanceof Error ? err.message : String(err), "error"); }
        break;
      }
      case "queue": {
        const verb = (args[0] ?? "list").toLowerCase();
        if (verb === "clear") { this.pendingQueue = []; this.renderer.notice("队列已清空", "info"); }
        else if (verb === "rm") {
          const idx = parseInt(args[1] ?? "", 10);
          if (idx >= 1 && idx <= this.pendingQueue.length) {
            const [removed] = this.pendingQueue.splice(idx - 1, 1);
            this.renderer.notice(`已移除 #${idx}: ${removed.slice(0, 60)}`, "info");
          } else this.renderer.notice("序号无效", "warn");
        } else if (verb === "add") {
          const text = args.slice(1).join(" ").trim();
          if (text) { this.pendingQueue.push(text); this.renderer.notice(`已排队：${text.slice(0, 60)}`, "info"); }
          else this.renderer.notice("用法：/queue add <text>", "warn");
        } else {
          if (!this.pendingQueue.length) this.renderer.notice("队列为空", "info");
          else this.pendingQueue.forEach((q, i) => this.renderer.write(`  ${i + 1}. ${q.slice(0, 120)}\n`));
        }
        break;
      }
      case "bell":
        this.bellEnabled = !this.bellEnabled;
        this.renderer.notice(this.bellEnabled ? "轮次完成提示音：开" : "轮次完成提示音：关", "info");
        break;
      case "edit":
      case "compose":
      case "prompt": {
        const text = this.editInExternalEditor();
        if (text) await this.submit(text); // 忙时 submit 内部自动排队
        else this.rl.prompt();
        return;
      }

      // ── hermes 对齐新增命令 ──
      case "reasoning": {
        const mode = (args[0]?.toLowerCase() ?? "") as "preview" | "on" | "off" | "";
        const next = mode === "on" || mode === "off" || mode === "preview"
          ? mode
          : ({ on: "off", off: "preview", preview: "on" } as const)[this.renderer.currentReasoningDisplay];
        this.renderer.setReasoningDisplay(next);
        this.renderer.notice(`思考显示：${next === "on" ? "全文实时" : next === "preview" ? "有界预览（默认）" : "隐藏（轮末仍可 /process 展开）"}`, "info");
        break;
      }
      case "process":
      case "trace":
      case "expand": {
        this.renderer.expandProcess();
        break;
      }
      case "usage": {
        this.renderer.write(`  本轮 tokens: ${this.contextTokens ?? "—"}  上限: ${this.contextLimit ?? "—"}\n`);
        break;
      }
      case "tools": {
        const query = args.join(" ");
        try {
          const r = await apiRequest<{ tools?: Array<{ name: string; description?: string; category?: string }> }>(
            "GET", "/api/tool-search/tools", undefined, { token: this.opts.token },
          );
          let tools = r.data?.tools ?? [];
          if (query) tools = tools.filter((t) => `${t.name} ${t.description ?? ""}`.toLowerCase().includes(query.toLowerCase()));
          if (!tools.length) { this.renderer.notice("无匹配工具", "info"); break; }
          for (const t of tools.slice(0, 60)) {
            this.renderer.write(`  ${c("cyan", t.name)}${t.category ? ` [${t.category}]` : ""}  ${(t.description ?? "").slice(0, 90)}\n`);
          }
          if (tools.length > 60) this.renderer.write(c("gray", `  ……另有 ${tools.length - 60} 个工具\n`));
        } catch (err) { this.renderer.notice(err instanceof Error ? err.message : String(err), "error"); }
        break;
      }
      case "agents":
      case "tasks": {
        try {
          // 默认只看当前会话；--all 参数列出全部会话（hermes /agents 口径）。
          const all = args[0] === "--all";
          const query = !all && this.sessionId ? `?sessionId=${encodeURIComponent(this.sessionId)}` : "";
          const r = await apiRequest<{ tasks?: Array<{ id: string; sessionId?: string; status?: string; progress?: string[]; resumeCount?: number }> }>(
            "GET", `/api/durable-tasks${query}`, undefined, { token: this.opts.token },
          );
          const tasks = r.data?.tasks ?? [];
          if (!tasks.length) { this.renderer.notice("暂无后台任务", "info"); break; }
          for (const t of tasks.slice(0, 20)) {
            const progress = t.progress?.slice(-1)[0] ?? "";
            this.renderer.write(`  ${t.id}  ${t.status ?? ""}  session:${t.sessionId ?? "—"}  恢复:${t.resumeCount ?? 0}  ${progress}\n`);
          }
        } catch (err) { this.renderer.notice(err instanceof Error ? err.message : String(err), "error"); }
        break;
      }
      case "compactions": {
        if (!this.sessionId) { this.renderer.notice("无活动会话", "warn"); break; }
        try {
          const r = await apiRequest<{ compactions?: Array<Record<string, unknown>> }>(
            "GET", `/api/compactions/${encodeURIComponent(this.sessionId)}`, undefined, { token: this.opts.token },
          );
          const chain = r.data?.compactions ?? [];
          if (!chain.length) { this.renderer.notice("本会话尚无压缩记录", "info"); break; }
          for (const entry of chain.slice(-10)) {
            this.renderer.write(`  ${c("gray", JSON.stringify(entry).slice(0, 200))}\n`);
          }
        } catch (err) { this.renderer.notice(err instanceof Error ? err.message : String(err), "error"); }
        break;
      }
      case "retry": {
        if (!this.lastUserMessage) { this.renderer.notice("本会话尚无上一条消息", "info"); break; }
        if (this.activeStream) {
          this.renderer.notice("本轮仍在运行，已排队重发", "info");
          this.submit(this.lastUserMessage);
          break;
        }
        this.renderer.notice("重发上一条消息", "info");
        await this.submit(this.lastUserMessage);
        return;
      }
      case "delete":
      case "rm": {
        const target = args[0];
        if (!target) { this.renderer.notice("用法：/delete <会话ID>", "warn"); break; }
        if (target === this.sessionId) { this.renderer.notice("不能删除当前会话，请先 /new 或 /switch", "warn"); break; }
        try {
          const sessions = await this.opts.chat.listSessions().catch(() => []);
          const s = sessions.find((x) => x.sessionId === target) ?? { sessionId: target, agentId: this.agentId } as SessionSummary;
          const result = await deleteSession(s.agentId, s.sessionId, this.opts.token);
          if (result.busy) this.renderer.notice("会话有在途任务，请先 /cancel 再删除", "warn");
          else this.renderer.notice(`已删除会话 ${s.sessionId}`, "info");
        } catch (err) { this.renderer.notice(err instanceof Error ? err.message : String(err), "error"); }
        break;
      }
      case "copy": {
        if (!this.lastReply) { this.renderer.notice("暂无可复制的回复", "info"); break; }
        const backend = this.copyToClipboard(this.lastReply);
        // 不谎报成功：无可用本地后端时只写入 OSC 52（多数终端生效，但不保证）。
        this.renderer.notice(backend
          ? `已复制上一条回复（${backend}）`
          : "已发送 OSC 52 剪贴板序列（未检测到本地剪贴板后端，部分终端可能未生效）", backend ? "info" : "warn");
        break;
      }
      case "paste": {
        const text = this.readClipboard();
        if (!text) { this.renderer.notice("剪贴板为空或读取失败", "warn"); break; }
        const lines = text.split("\n");
        this.draftLines = lines.slice(0, -1);
        this.rl.write(lines.at(-1) ?? "");
        this.renderer.notice(`已粘贴 ${text.length} 字符为草稿（不自动发送）`, "info");
        this.rl.prompt();
        return;
      }
      case "yolo": {
        this.renderer.notice("自动执行策略请使用 WebUI → Security 配置；TUI 不提供本地免审批开关。", "info");
        break;
      }

      // ── 第二轮 hermes 精化命令 ──
      case "verbose":
      case "v": {
        const mode = this.renderer.cycleProgress();
        this.renderer.notice(`工具进度显示：${mode}`, "info");
        break;
      }
      case "timestamps":
      case "ts": {
        const mode = args[0]?.toLowerCase();
        const on = mode === "on" ? true : mode === "off" ? false : this.renderer.toggleTimestamps();
        this.renderer.toggleTimestamps(on);
        this.renderer.notice(`时间戳：${on ? "开" : "关"}`, "info");
        break;
      }
      case "title": {
        const title = args.join(" ").trim();
        if (!title) { this.renderer.notice("用法：/title <名称>", "warn"); break; }
        if (!this.sessionId) { this.renderer.notice("无活动会话", "warn"); break; }
        try {
          await apiRequest("PATCH", `/api/sessions/${encodeURIComponent(this.agentId)}/${encodeURIComponent(this.sessionId)}`,
            { customName: title }, { token: this.opts.token });
          this.sessionTitle = title;
          this.renderer.notice(`会话已命名为 ${title}`, "info");
        } catch (err) { this.renderer.notice(err instanceof Error ? err.message : String(err), "error"); }
        break;
      }
      case "focus": {
        const mode = args[0]?.toLowerCase();
        const on = mode === "on" ? true : mode === "off" ? false : !this.focusMode;
        this.focusMode = on;
        this.renderer.setFocusMode(on);
        this.renderer.notice(`专注模式：${on ? "开" : "关"}`, "info");
        break;
      }
      case "palette":
      case "p": {
        const matches = fuzzyMatchCommands(args.join(" "), SLASH_COMMANDS);
        this.showCommandPalette(matches);
        return; // 等选择输入
      }
      default:
        this.renderer.notice(`未知命令：/${cmd}（输入 /help 查看帮助）`, "warn");
    }
    this.rl.prompt();
  }

  private async switchTo(session: SessionSummary): Promise<void> {
    try {
      await this.opts.chat.loadSession(session.agentId, session.sessionId);
      this.sessionId = session.sessionId;
      this.agentId = session.agentId;
      this.pendingQueue = [];
      this.resetTurnState();
      this.renderer.notice(`已切换会话 ${session.sessionId}`, "info");
    } catch (err) { this.renderer.notice(err instanceof Error ? err.message : String(err), "error"); }
  }

  /** 会话隔离：切换/新建后清空上一会话的临时状态，避免 /retry /copy /status 串味。 */
  private resetTurnState(): void {
    this.contextTokens = undefined;
    this.contextLimit = undefined;
    this.lastUserMessage = "";
    this.lastReply = "";
    this.sessionTitle = undefined;
    this.streamEpoch++;
    this.clearLive();
  }

  /** 剪贴板写入：优先 OSC 52（SSH/tmux 可用），落不到就用 xclip/pbcopy/wl-copy；返回实际成功的后端名。 */
  private copyToClipboard(text: string): string | undefined {
    const b64 = Buffer.from(text, "utf-8").toString("base64");
    this.renderer.write(`\x1b]52;c;${b64}\x07`);
    const candidates: Array<[string, string[]]> = [
      ["xclip", ["-selection", "clipboard"]],
      ["pbcopy", []],
      ["wl-copy", []],
    ];
    for (const [bin, args] of candidates) {
      try {
        const r = spawnSync(bin, args, { input: text, stdio: ["pipe", "ignore", "ignore"], timeout: 2000 });
        if (r.status === 0) return bin;
      } catch { /* 后端不存在 */ }
    }
    return undefined;
  }

  private readClipboard(): string {
    const candidates: Array<[string, string[]]> = [
      ["xclip", ["-selection", "clipboard", "-o"]],
      ["pbpaste", []],
      ["wl-paste", []],
    ];
    for (const [bin, args] of candidates) {
      try {
        const r = spawnSync(bin, args, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 });
        if (r.status === 0 && r.stdout) return r.stdout;
      } catch { /* 后端不存在 */ }
    }
    return "";
  }

  private editInExternalEditor(): string {
    const editor = process.env.VISUAL || process.env.EDITOR || "vi";
    const file = path.join(os.tmpdir(), `evoclaw-tui-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
    try {
      fs.writeFileSync(file, "", "utf-8");
      const r = spawnSync(editor, [file], { stdio: "inherit" });
      if (r.status !== 0) return "";
      return fs.readFileSync(file, "utf-8").trim();
    } catch { return ""; }
    finally { try { fs.unlinkSync(file); } catch { /* ignore */ } }
  }
}

/** 命令面板模糊匹配：连续子串优先，其次子序列；名字命中优先于描述（hermes command_palette 口径）。 */
export function fuzzyMatchCommands(query: string, commands: SlashCommand[]): SlashCommand[] {
  const q = query.trim().toLowerCase();
  if (!q) return commands;
  const subsequence = (text: string): boolean => {
    let i = 0;
    for (const ch of text.toLowerCase()) if (ch === q[i]) i++;
    return i === q.length;
  };
  const rank = (cmd: SlashCommand): number => {
    const name = cmd.name.toLowerCase();
    const aliases = (cmd.aliases ?? []).join(" ").toLowerCase();
    const summary = cmd.summary.toLowerCase();
    if (name === q || aliases === q) return 0;
    if (name.startsWith(q)) return 1;
    if (name.includes(q) || aliases.includes(q)) return 2;
    if (summary.includes(q)) return 3;
    if (subsequence(name)) return 4;
    return -1;
  };
  return commands.map((cmd) => ({ cmd, score: rank(cmd) }))
    .filter((x) => x.score >= 0)
    .sort((a, b) => a.score - b.score)
    .map((x) => x.cmd);
}

/** 默认 ChatGateway：直接接真实 API。 */
export function createDefaultGateway(token?: string, agentId?: string): ChatGateway {
  return {
    streamChat: (message, sessionId, cb) => streamChat({ message, sessionId, ...(agentId ? { agentId } : {}), token }, cb),
    cancel: (sid) => cancelChat(sid, { token }),
    interrupt: (handle, sid) => interruptChat(handle, sid, { token }),
    listSessions: () => listSessions(token),
    createSession: (agentId) => createSession(agentId, token),
    loadSession: (agentId, sid) => loadSession(agentId, sid, token),
    listModels: () => listModels(token),
    currentModel: () => currentModel(token),
    switchModel: (id) => switchModel(id, token),
  };
}
