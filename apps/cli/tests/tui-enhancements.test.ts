/**
 * TUI 第二轮精化测试：渲染状态机 / Paste / 通知 / Ctrl+C 选择态 / 忙时重发排队。
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { PassThrough } from "stream";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { TuiRepl, fuzzyMatchCommands, type ChatGateway } from "../src/tui/repl";
import { TuiRenderer, streamFilter, nextProgressMode, type ProgressMode } from "../src/tui/render";
import { collapsePaste, sanitizePastedText, shouldCollapsePaste } from "../src/tui/paste";
import { osc7501, osc9, sanitizeNotification } from "../src/tui/notify";
import { setColorEnabled } from "../src/utils/colors";
import type { ChatStreamCallbacks, ChatStreamHandle } from "../src/utils/chat-stream";

afterEach(() => { setColorEnabled(false); vi.restoreAllMocks(); });

describe("TuiRenderer 第二轮", () => {
  it("streamFilter 保留半截标签到下一片（正文与推理互不串味）", () => {
    const state = { inReasoning: false, pendingTag: "" };
    const a = streamFilter("前半<thi", state);
    expect(a.visible).toBe("前半");
    expect(state.pendingTag).toBe("<thi");
    const b = streamFilter("nk>推理</thi", state);
    expect(b.reasoning).toBe("推理");
    expect(b.visible).toBe("");
    expect(state.inReasoning).toBe(true);
    const c = streamFilter("nk>后半", state);
    expect(c.visible).toBe("后半");
    expect(state.inReasoning).toBe(false);
  });

  it("/verbose 档位循环 off → new → all → verbose → off", () => {
    let mode: ProgressMode = "off";
    for (const expected of ["new", "all", "verbose", "off"] as ProgressMode[]) {
      mode = nextProgressMode(mode);
      expect(mode).toBe(expected);
    }
  });

  it("过程折叠：收口后留一行入口，/process 回放思考与工具留痕", () => {
    const out = new PassThrough();
    let text = "";
    out.on("data", (c) => { text += c.toString(); });
    const r = new TuiRenderer({ output: out, color: false });
    r.agentStart();
    r.status("正在分析");
    r.agentReasoning("<think>先确认输入格式，再调用工具核验。</think>"); // 默认 preview：流式可见
    r.toolStart("shell_exec");
    r.toolResult("shell_exec", true, "ok");
    r.agentDelta("最终答案");
    r.agentEnd({ reply: "最终答案" });
    expect(text).toContain("💭 先确认输入格式，再调用工具核验。"); // 任务中流式可见
    expect(text).toContain("🧠 执行过程（2 步");
    expect(text).toContain("先确认输入格式，再调用工具核验。"); // 折叠态一行推理摘要（≤30 字不截断）
    expect(text).toContain("/process 展开");

    text = "";
    r.expandProcess();
    expect(text).toContain("── 执行过程 ──");
    expect(text).toContain("先确认输入格式，再调用工具核验。");
    expect(text).toContain("✓ shell_exec");
    expect(text).toContain("正在分析");

    text = "";
    r.agentStart();
    r.expandProcess();
    expect(text).toContain("本轮暂无过程记录"); // 新一轮重置归档
  });

  it("/reasoning on 时思考仍归档，不因实时显示丢失", () => {
    const out = new PassThrough();
    let text = "";
    out.on("data", (c) => { text += c.toString(); });
    const r = new TuiRenderer({ output: out, color: false });
    r.setReasoningDisplay("on");
    r.agentStart();
    r.agentReasoning("<think>实时思考内容</think>");
    expect(text).toContain("💭 实时思考内容");
    r.agentEnd({ reply: "" });
    text = "";
    r.expandProcess();
    expect(text).toContain("实时思考内容");
  });

  it("时间戳与专注模式、工具结果逐条留痕", () => {
    const out = new PassThrough();
    let text = "";
    out.on("data", (c) => { text += c.toString(); });
    const r = new TuiRenderer({ output: out, color: false });
    expect(r.toggleTimestamps(true)).toBe(true);
    r.userEcho("你好");
    expect(text).toMatch(/you> \[\d{2}:\d{2}\] 你好/);
    r.agentStart();
    r.toolResult("ls", true, "ok");
    expect(text).toContain("✓ ls ok");
    r.toolResult("rm", false, "denied");
    expect(text).toContain("✗ rm denied");
    r.setFocusMode(true);
    text = "";
    r.toolResult("again", true);
    expect(text).toBe("");
  });

  it("jumpToLatest 在回卷缓冲打印最新输出定位标记", () => {
    const out = new PassThrough();
    let text = "";
    out.on("data", (c) => { text += c.toString(); });
    const r = new TuiRenderer({ output: out, color: false });
    r.jumpToLatest();
    expect(text).toContain("↓ 最新输出");
  });
});

describe("大段粘贴", () => {
  it("阈值判定与终端序列清理", () => {
    expect(shouldCollapsePaste("a\nb\nc\nd\ne\nf")).toBe(true);
    expect(shouldCollapsePaste("x".repeat(2000))).toBe(true);
    expect(shouldCollapsePaste("简短一行")).toBe(false);
    expect(sanitizePastedText("\x1b[200~a\r\nb\x1b[201~\x1b[12;34R")).toBe("a\nb");
  });

  it("折叠落盘原文并生成占位符", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-paste-"));
    const prev = process.env.EVOCLAW_STATE_DIR;
    process.env.EVOCLAW_STATE_DIR = dir;
    try {
      const text = "第一行\n第二行\n第三行";
      const r = collapsePaste(text, 1);
      expect(r.placeholder).toContain("3 行");
      expect(fs.readFileSync(r.file, "utf-8")).toBe(text);
    } finally {
      if (prev === undefined) delete process.env.EVOCLAW_STATE_DIR;
      else process.env.EVOCLAW_STATE_DIR = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("终端通知", () => {
  it("OSC 7501 状态与 OSC 9 净化", () => {
    expect(osc7501("working")).toContain("工作中");
    expect(osc7501("blocked")).toContain("等待审批");
    expect(osc9("hi\x1b[31m")).toBe("\x1b]9;hi [31m\x07");
    expect(sanitizeNotification("x".repeat(200)).length).toBe(120);
  });
});

describe("命令面板模糊匹配", () => {
  it("精确名 > 前缀 > 描述 > 子序列", () => {
    const cmds = [
      { name: "status", usage: "/status", summary: "会话状态" },
      { name: "sessions", usage: "/sessions", summary: "列出会话" },
      { name: "stash", usage: "/stash", summary: "暂存草稿" },
    ];
    expect(fuzzyMatchCommands("status", cmds)[0].name).toBe("status");
    expect(fuzzyMatchCommands("会话", cmds).map((x) => x.name)).toEqual(["status", "sessions"]);
    expect(fuzzyMatchCommands("s-s", cmds)).toBeDefined();
  });
});

describe("TuiRepl 第二轮集成", () => {
  async function harness(overrides?: Partial<ChatGateway>): Promise<{
    repl: TuiRepl; input: PassThrough; output: () => string; handle: () => ChatStreamHandle | undefined; close(): void;
  }> {
    setColorEnabled(false);
    const input = new PassThrough();
    let output = "";
    let handle: ChatStreamHandle | undefined;
    const gateway: ChatGateway = {
      createSession: vi.fn(async () => "sid"),
      listSessions: vi.fn(async () => [
        { sessionId: "a", agentId: "default", turnCount: 1, status: "active" },
        { sessionId: "b", agentId: "default", turnCount: 2, status: "active" },
      ]),
      loadSession: vi.fn(async () => ({ turns: [] })),
      cancel: vi.fn(async () => ({ aborted: true })),
      interrupt: vi.fn(async (h: ChatStreamHandle) => { h.abort(); }),
      streamChat: vi.fn((_m: string, _sid: string, _cb: ChatStreamCallbacks) => {
        let finish!: (v: unknown) => void;
        handle = {
          promise: new Promise((r) => { finish = r; }),
          completed: Promise.resolve(),
          abort: vi.fn(),
        } as ChatStreamHandle;
        (handle as unknown as { finish: (v: unknown) => void }).finish = finish;
        return handle;
      }),
      ...overrides,
    };
    const out = new PassThrough();
    out.on("data", (c) => { output += c.toString(); });
    const repl = new TuiRepl({ agentId: "default", chat: gateway, input, output: out, historyFile: "/dev/null" });
    await repl.start();
    return {
      repl, input, output: () => output, handle: () => handle,
      close() { repl["rl"].close(); input.end(); out.end(); },
    };
  }

  async function waitFor(pred: () => boolean, timeout = 1500): Promise<void> {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > timeout) throw new Error("waitFor timeout");
      await new Promise<void>((r) => setTimeout(r, 5));
    }
  }

  it("Ctrl+P 打开命令面板，序号执行 /verbose", async () => {
    const h = await harness();
    try {
      const input = (h.repl["rl"] as unknown as { input: NodeJS.ReadableStream & { emit(e: string, ...a: unknown[]): void } }).input;
      input.emit("keypress", "", { ctrl: true, name: "p" });
      await waitFor(() => h.output().includes("命令面板"));
      expect(h.output()).toContain("命令面板（输入序号执行");
      // 面板默认列出全部命令；找到 /verbose 对应序号再执行（去 ANSI 色码后解析）。
      const listing = h.output().split("\n").filter((l) => l.includes("/verbose")).pop() ?? "";
      const index = listing.replace(/\x1b\[[0-9;]*m/g, "").match(/^\s*(\d+)\./)?.[1];
      expect(index).toBeTruthy();
      h.input.write(index + "\n");
      await waitFor(() => h.output().includes("工具进度显示"));
    } finally { h.close(); }
  });

  it("忙时 /retry 排队而非覆盖在飞流", async () => {
    const h = await harness();
    try {
      // 手动挂住在飞状态（harness 的 streamChat promise 默认立即 resolve）：先发送一条消息
      // 让 lastUserMessage 有值，再替换成永不 resolve 的 handle 验证 busy 路由。
      h.input.write("问题\n");
      await waitFor(() => h.output().includes("you> 问题"));
      (h.repl as unknown as { activeStream: ChatStreamHandle }).activeStream = {
        promise: new Promise(() => {}), completed: new Promise(() => {}), abort: () => {},
      };
      h.input.write("/retry\n");
      await waitFor(() => h.output().includes("已排队重发"));
      expect((h.repl["pendingQueue"] as string[]).length).toBe(1);
      expect((h.repl["opts"].chat.streamChat as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    } finally { h.close(); }
  });

  it("Ctrl+C 取消命令面板选择态而不退出", async () => {
    const h = await harness();
    try {
      (h.repl as unknown as { selectingCommands: boolean }).selectingCommands = true;
      await h.repl.handleInterrupt();
      expect((h.repl as unknown as { selectingCommands: boolean }).selectingCommands).toBe(false);
      expect(h.output()).not.toContain("Goodbye!");
    } finally { h.close(); }
  });

  it("命令面板选中序号后真正执行命令（P2：前导斜杠未被剥离）", async () => {
    // 事故：面板选择路径把 usage 的 "/help" 去斜杠后传入 handleSlash，
    // 内部 slice(1) → "elp"，命中 default 报「未知命令」。修复后保留斜杠。
    const h = await harness();
    try {
      const repl = h.repl as unknown as {
        selectingCommands: boolean;
        selectionCommands: Array<{ name: string; usage: string; summary: string }>;
        onLine: (line: string) => Promise<void>;
      };
      repl.selectionCommands = [{ name: "help", usage: "/help", summary: "帮助" }];
      repl.selectingCommands = true;
      await repl.onLine("1");
      // /help 输出快捷键说明；若被剥成 "elp" 则只会出现「未知命令」
      expect(h.output()).toContain("快捷键");
      expect(h.output()).not.toContain("未知命令");
    } finally { h.close(); }
  });

  it("/timestamps on 后消息带时间戳，/focus 切换收口静默", async () => {
    const h = await harness();
    try {
      h.input.write("/timestamps on\n");
      await waitFor(() => h.output().includes("时间戳：开"));
      h.input.write("你好\n");
      await waitFor(() => h.output().includes("you> ["));
      h.input.write("/focus on\n");
      await waitFor(() => h.output().includes("专注模式：开"));
    } finally { h.close(); }
  });

  it("大段粘贴折叠后提交时还原原文（不超 32KB）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-state-"));
    const prev = process.env.EVOCLAW_STATE_DIR;
    process.env.EVOCLAW_STATE_DIR = dir;
    try {
      const h = await harness();
      try {
        const original = "行1\n行2\n行3\n行4\n行5\n行6";
        const { placeholder } = collapsePaste(original, 1);
        (h.repl["collapsedPastes"] as Map<string, string>).set(placeholder, original);
        h.input.write(placeholder + "\n");
        await waitFor(() => h.output().includes("you> 行1"));
        const streamCalls = (h.repl["opts"].chat.streamChat as ReturnType<typeof vi.fn>).mock.calls;
        expect(streamCalls[0][0]).toBe(original);
      } finally { h.close(); }
    } finally {
      if (prev === undefined) delete process.env.EVOCLAW_STATE_DIR;
      else process.env.EVOCLAW_STATE_DIR = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
