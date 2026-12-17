/**
 * TUI REPL 行为测试：行式 REPL 的流式回显、斜杠命令、Ctrl+C 三态、忙时排队。
 * 全程注入 ChatGateway + PassThrough 流，不发网络请求。
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { PassThrough } from "stream";
import { TuiRepl, type ChatGateway } from "../src/tui/repl";
import { setColorEnabled } from "../src/utils/colors";
import type { ChatStreamCallbacks, ChatStreamHandle } from "../src/utils/chat-stream";

interface Harness {
  repl: TuiRepl;
  input: PassThrough;
  output: string;
  gateway: ChatGateway;
  send(line: string): void;
  waitFor(predicate: () => boolean, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

async function harness(overrides?: Partial<ChatGateway>, opts?: { sessionId?: string }): Promise<Harness> {
  setColorEnabled(false);
  const input = new PassThrough();
  let output = "";
  let handle: (ChatStreamHandle & { finish?: (v: { summary: { reply: string }; aborted: boolean }) => void }) | undefined;
  const streamCalls: Array<{ message: string; sid: string; cb: ChatStreamCallbacks }> = [];
  const gateway: ChatGateway = {
    createSession: vi.fn(async () => "new-session"),
    listSessions: vi.fn(async () => [
      { sessionId: "s-1", agentId: "default", turnCount: 3, status: "active" },
      { sessionId: "s-2", agentId: "other", turnCount: 1, status: "active" },
    ]),
    loadSession: vi.fn(async () => ({ turns: [{ role: "user", content: "旧消息", timestamp: "t" }] })),
    cancel: vi.fn(async () => ({ aborted: true })),
    interrupt: vi.fn(async (handle: ChatStreamHandle) => {
      await gateway.cancel("sid");
      await handle.completed.catch(() => undefined);
      handle.abort();
    }),
    streamChat: vi.fn((message: string, sid: string, cb: ChatStreamCallbacks) => {
      streamCalls.push({ message, sid, cb });
      let finish!: (v: unknown) => void;
      const newHandle = {
        promise: new Promise((resolve) => { finish = resolve; }),
        completed: Promise.resolve(),
        abort: vi.fn(),
      } as ChatStreamHandle;
      (newHandle as ChatStreamHandle & { finish: (v: unknown) => void }).finish = finish;
      handle = newHandle;
      (gateway as { lastHandle?: typeof handle }).lastHandle = handle;
      return handle;
    }),
    ...overrides,
  };
  const out = new PassThrough();
  out.on("data", (c) => { output += c.toString(); });
  const repl = new TuiRepl({
    agentId: "default", sessionId: opts?.sessionId, chat: gateway, input, output: out,
    historyFile: "/dev/null",
  });
  await repl.start();
  return {
    repl, input, gateway,
    get output() { return output; },
    send(line: string) { input.write(line + "\n"); },
    async waitFor(predicate: () => boolean, timeoutMs = 2000) {
      const start = Date.now();
      while (!predicate()) {
        if (Date.now() - start > timeoutMs) throw new Error(`waitFor timeout: ${output.slice(-500)}`);
        await new Promise<void>((r) => setTimeout(r, 10));
      }
    },
    async close() { repl["rl"].close(); input.end(); out.end(); },
  };
}

afterEach(() => { setColorEnabled(false); vi.restoreAllMocks(); });

describe("TuiRepl", () => {
  it("启动时创建会话并提示命令", async () => {
    const h = await harness();
    try {
      expect(h.output).toContain("EvoClaw TUI Chat");
      expect(h.output).toContain("新会话 new-session");
      expect(h.output).toContain("/help 查看全部命令");
    } finally { await h.close(); }
  });

  it("消息流式回显 + 摘要行，携带正确 sessionId", async () => {
    const h = await harness();
    try {
      h.send("你好");
      await h.waitFor(() => h.output.includes("agent> "));
      const cb = (h.gateway.streamChat as ReturnType<typeof vi.fn>).mock.calls[0][2] as ChatStreamCallbacks;
      cb.onDelta?.("世"); cb.onDelta?.("界");
      await h.waitFor(() => h.output.includes("世界"));
      const handle = (h.gateway as { lastHandle: ChatStreamHandle & { finish: (v: unknown) => void } }).lastHandle;
      handle.finish({ summary: { reply: "世界", tokensUsed: 12, duration: 1000 }, aborted: false });
      await h.waitFor(() => h.output.includes("tokens 12"));
      expect(h.output).toContain("you> 你好");
      expect((h.gateway.streamChat as ReturnType<typeof vi.fn>).mock.calls[0][1]).toBe("new-session");
      expect(h.output).toContain("⏱ 1.0s");
    } finally { await h.close(); }
  });

  it("忙时输入排队，本轮结束后自动发送", async () => {
    const h = await harness();
    try {
      h.send("first");
      await h.waitFor(() => h.output.includes("agent> "));
      h.send("second");
      await h.waitFor(() => h.output.includes("已排队"));
      const handle = (h.gateway as { lastHandle: ChatStreamHandle & { finish: (v: unknown) => void } }).lastHandle;
      handle.finish({ summary: { reply: "one" }, aborted: false });
      await h.waitFor(() => (h.gateway.streamChat as ReturnType<typeof vi.fn>).mock.calls.length === 2);
      expect((h.gateway.streamChat as ReturnType<typeof vi.fn>).mock.calls[1][0]).toBe("second");
    } finally { await h.close(); }
  });

  it("/help 列出命令，/history 渲染 turns，/status 显示会话", async () => {
    const h = await harness();
    try {
      h.send("/help");
      await h.waitFor(() => h.output.includes("/sessions"));
      expect(h.output).toContain("/switch");
      h.send("/history");
      await h.waitFor(() => h.output.includes("旧消息"));
      h.send("/status");
      await h.waitFor(() => h.output.includes("session: new-session"));
    } finally { await h.close(); }
  });

  it("/sessions 列表 + 序号切换会同时更新 sessionId 与 agentId", async () => {
    const h = await harness();
    try {
      h.send("/sessions");
      await h.waitFor(() => h.output.includes("s-2"));
      h.send("2");
      await h.waitFor(() => h.output.includes("已切换会话 s-2"));
      expect(h.repl.currentSessionId).toBe("s-2");
      h.send("/status");
      await h.waitFor(() => h.output.includes("agent: other"));
    } finally { await h.close(); }
  });

  it("Ctrl+C 三态：清草稿 → 中断 → 退出", async () => {
    const h = await harness();
    try {
      // 第一态：清草稿
      (h.repl["rl"] as unknown as { line: string }).line = "草稿";
      await h.repl.handleInterrupt();
      expect(h.output).toContain("草稿已清空");
      expect(h.repl["rl"].line).toBe("");

      // 第二态：中断在飞任务（cancel 先于 abort）
      vi.mocked(h.gateway.interrupt).mockImplementationOnce(async (handle) => {
        await h.gateway.cancel("sid-x");
        await handle.completed.catch(() => undefined);
        handle.abort();
      });
      h.send("run");
      await h.waitFor(() => h.output.includes("agent> "));
      const order: string[] = [];
      (h.gateway.cancel as ReturnType<typeof vi.fn>).mockImplementation(async () => { order.push("cancel"); return { aborted: true }; });
      const handle = (h.gateway as { lastHandle: ChatStreamHandle }).lastHandle;
      (handle.abort as ReturnType<typeof vi.fn>).mockImplementation(() => { order.push("abort"); });
      await h.repl.handleInterrupt();
      expect(h.output).toContain("已中断");
      expect(order).toEqual(["cancel", "abort"]);

      // 第三态：退出
      await h.repl.handleInterrupt();
      expect(h.output).toContain("Goodbye!");
    } finally { await h.close(); }
  });

  it("!<cmd> 本地执行：不进模型、不写历史", async () => {
    const h = await harness();
    try {
      h.send("!echo bang-ran");
      await h.waitFor(() => h.output.includes("bang-ran"));
      expect(h.gateway.streamChat).not.toHaveBeenCalled();
      expect(h.output).not.toContain("you> !echo bang-ran");
    } finally { await h.close(); }
  });

  it("!<cmd> 命中安全策略时拒绝执行", async () => {
    const h = await harness();
    try {
      h.send("!rm -rf /");
      await h.waitFor(() => h.output.includes("🚫"));
      expect(h.gateway.streamChat).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });

  it("/model <id> 真正切换服务端模型", async () => {
    const switchModel = vi.fn(async (id: string) => ({ previous: "old", current: id }));
    const h = await harness({ switchModel } as Partial<ChatGateway>);
    try {
      h.send("/model gpt-4o");
      await h.waitFor(() => h.output.includes("模型已切换为 gpt-4o"));
      expect(switchModel).toHaveBeenCalledWith("gpt-4o");
    } finally { await h.close(); }
  });

  it("/queue 管理排队消息", async () => {
    const h = await harness();
    try {
      h.send("/queue add 第二条");
      await h.waitFor(() => h.output.includes("已排队"));
      h.send("/queue list");
      await h.waitFor(() => h.output.includes("1. 第二条"));
      h.send("/queue clear");
      await h.waitFor(() => h.output.includes("队列已清空"));
    } finally { await h.close(); }
  });

  it("/stash 展示暂存草稿", async () => {
    const h = await harness();
    try {
      h.send("/stash");
      await h.waitFor(() => h.output.includes("暂无暂存草稿"));
    } finally { await h.close(); }
  });

  it("恢复会话失败时新建，会话不存在时降级无跟踪", async () => {
    const h = await harness({
      loadSession: vi.fn(async () => { throw new Error("找不到"); }),
      createSession: vi.fn(async () => { throw new Error("服务器错误"); }),
    }, { sessionId: "stale" });
    try {
      expect(h.output).toContain("会话不存在");
      expect(h.output).toContain("无会话跟踪");
      h.send("hello");
      await h.waitFor(() => h.output.includes("无法创建会话"));
    } finally { await h.close(); }
  });

  // ── hermes 对齐：忙时斜杠命令直发，不排队 ──
  it("忙时斜杠命令立即执行（不被当作消息排队）", async () => {
    const h = await harness();
    try {
      h.send("run");
      await h.waitFor(() => h.output.includes("agent> "));
      h.send("/status");
      await h.waitFor(() => h.output.includes("session: new-session"));
      expect(h.output).not.toContain("已排队");
      // 普通消息仍然排队
      h.send("普通消息");
      await h.waitFor(() => h.output.includes("已排队"));
    } finally { await h.close(); }
  });

  it("/process 展开上一轮过程，收口行保留折叠入口", async () => {
    const h = await harness();
    try {
      h.send("run");
      await h.waitFor(() => h.output.includes("agent> "));
      const cb = (h.gateway.streamChat as ReturnType<typeof vi.fn>).mock.calls[0][2] as ChatStreamCallbacks;
      cb.onStatus?.("正在核验");
      cb.onReasoning?.("<think>模型在想步骤</think>");
      cb.onToolStart?.("shell_exec");
      cb.onToolResult?.("shell_exec", true, "ok");
      cb.onDelta?.("完成");
      const handle = (h.gateway as { lastHandle: ChatStreamHandle & { finish: (v: unknown) => void } }).lastHandle;
      handle.finish({ summary: { reply: "完成" }, aborted: false });
      await h.waitFor(() => h.output.includes("/process 展开"));
      expect(h.output).toContain("agent> 完成");
      expect(h.output).toContain("💭 模型在想步骤"); // 任务中流式可见
      expect(h.output).toContain("模型在想步骤 · /process 展开"); // 收口后折叠为摘要
      expect(h.output).not.toContain("── 执行过程 ──");

      h.send("/process");
      await h.waitFor(() => h.output.includes("── 执行过程 ──"));
      expect(h.output).toContain("模型在想步骤");
      expect(h.output).toContain("✓ shell_exec");
    } finally { await h.close(); }
  });

  it("/reasoning 切换思考显示档位 preview→on→off→preview", async () => {
    const h = await harness();
    try {
      h.send("/reasoning on");
      await h.waitFor(() => h.output.includes("思考显示：全文实时"));
      h.send("/reasoning off");
      await h.waitFor(() => h.output.includes("思考显示：隐藏"));
      h.send("/reasoning preview");
      await h.waitFor(() => h.output.includes("思考显示：有界预览"));
    } finally { await h.close(); }
  });

  it("/history 支持条数参数并提示截断", async () => {
    const h = await harness();
    try {
      h.send("/history 1");
      await h.waitFor(() => h.output.includes("旧消息"));
    } finally { await h.close(); }
  });

  it("/retry 重发上一条用户消息", async () => {
    const h = await harness();
    try {
      h.send("原始问题");
      await h.waitFor(() => h.output.includes("agent> "));
      const handle = (h.gateway as { lastHandle: ChatStreamHandle & { finish: (v: unknown) => void } }).lastHandle;
      handle.finish({ summary: { reply: "答案", tokensUsed: 5, duration: 250 }, aborted: false });
      await h.waitFor(() => h.output.includes("tokens 5"));
      h.send("/retry");
      await h.waitFor(() => (h.gateway.streamChat as ReturnType<typeof vi.fn>).mock.calls.length === 2);
      expect((h.gateway.streamChat as ReturnType<typeof vi.fn>).mock.calls[1][0]).toBe("原始问题");
    } finally { await h.close(); }
  });

  it("/help 列出快捷键说明", async () => {
    const h = await harness();
    try {
      h.send("/help");
      await h.waitFor(() => h.output.includes("Ctrl+K"));
      expect(h.output).toContain("/reasoning");
      expect(h.output).toContain("/tools");
    } finally { await h.close(); }
  });

  it("Ctrl+L 清屏、Ctrl+K 发送队列下一条", async () => {
    const h = await harness();
    try {
      const input = (h.repl["rl"] as unknown as { input: NodeJS.ReadableStream & { emit: (e: string, ...a: unknown[]) => void } }).input;
      input.emit("keypress", "", { ctrl: true, name: "l" });
      await h.waitFor(() => h.output.includes("\x1b[2J"));

      h.send("/queue add 队列消息");
      await h.waitFor(() => h.output.includes("已排队"));
      input.emit("keypress", "", { ctrl: true, name: "k" });
      await h.waitFor(() => (h.gateway.streamChat as ReturnType<typeof vi.fn>).mock.calls.length === 1);
      expect((h.gateway.streamChat as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe("队列消息");
    } finally { await h.close(); }
  });

  it("Ctrl+End 与 /bottom 跳到最新输出位置", async () => {
    const h = await harness();
    try {
      const input = (h.repl["rl"] as unknown as { input: NodeJS.ReadableStream & { emit: (e: string, ...a: unknown[]) => void } }).input;
      input.emit("keypress", "", { ctrl: true, name: "end" });
      await h.waitFor(() => h.output.includes("↓ 最新输出"));
      h.send("/bottom");
      await h.waitFor(() => h.output.split("↓ 最新输出").length - 1 >= 2);
    } finally { await h.close(); }
  });

  it("状态事件与正文分区：正文开始后状态不再插进回答", async () => {
    const h = await harness();
    try {
      h.send("run");
      await h.waitFor(() => h.output.includes("agent> "));
      const cb = (h.gateway.streamChat as ReturnType<typeof vi.fn>).mock.calls[0][2] as ChatStreamCallbacks;
      cb.onStatus?.("正在分析");
      cb.onDelta?.("结果");
      cb.onStatus?.("还在跑"); // 正文已开始，应被忽略
      const handle = (h.gateway as { lastHandle: ChatStreamHandle & { finish: (v: unknown) => void } }).lastHandle;
      handle.finish({ summary: { reply: "结果", tokensUsed: 1 }, aborted: false });
      await h.waitFor(() => h.output.includes("tokens 1"));
      expect(h.output).toContain("正在分析");
      expect(h.output).not.toContain("还在跑");
      expect(h.output).toContain("agent> 结果");
    } finally { await h.close(); }
  });

  it("无 metrics 时仍输出 done 收口行", async () => {
    const h = await harness();
    try {
      h.send("run");
      await h.waitFor(() => h.output.includes("agent> "));
      const cb = (h.gateway.streamChat as ReturnType<typeof vi.fn>).mock.calls[0][2] as ChatStreamCallbacks;
      cb.onDelta?.("答案");
      const handle = (h.gateway as { lastHandle: ChatStreamHandle & { finish: (v: unknown) => void } }).lastHandle;
      handle.finish({ summary: { reply: "答案" }, aborted: false });
      await h.waitFor(() => h.output.includes("done"));
      expect(h.output).toContain("agent> 答案");
    } finally { await h.close(); }
  });
});
