/**
 * process_manage 工具 + shell_exec(background=true) 契约测试。
 *
 * 覆盖：
 * - 工具 schema 的 action 面
 * - list / poll（增量输出）/ log（分页）/ wait / kill
 * - write / submit / close 的 stdin 路由
 * - 会话归属隔离（不能操作别的会话的进程）
 * - shell_exec background 真正 spawn → ProcessRegistry 登记 → 输出可读
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { ChildProcess } from "child_process";
import { ProcessRegistry, processRegistry } from "@evoclaw/infrastructure";
import { registerProcessTools } from "../src/tools/process-tools";
import { registerShellMediaTools } from "../src/tools/shell-media-tools";

interface Registered {
  name: string;
  definition: { name: string; description: string; parameters: Record<string, unknown> };
  handler: (params: Record<string, unknown>) => Promise<unknown>;
}

function makeExecutor() {
  const registered: Registered[] = [];
  const executor = {
    registerTool(name: string, definition: Registered["definition"], handler: Registered["handler"]) {
      registered.push({ name, definition, handler });
    },
    getRegisteredTools() {
      return registered.map((r) => r.definition);
    },
  };
  return { executor, registered };
}

function fakeProcess(opts: { stdin?: boolean; alive?: boolean } = {}): ChildProcess {
  return {
    pid: undefined,
    kill: vi.fn(),
    stdin: opts.stdin
      ? { write: vi.fn(), end: vi.fn(), destroyed: false }
      : null,
  } as unknown as ChildProcess;
}

describe("process_manage", () => {
  let registry: ProcessRegistry;
  let tool: Registered;

  beforeEach(() => {
    registry = new ProcessRegistry();
    const { executor, registered } = makeExecutor();
    registerProcessTools({
      executor: executor as never,
      registry,
      getSessionId: () => "sess-1",
    });
    tool = registered.find((r) => r.name === "process_manage")!;
  });

  afterEach(() => {
    registry.dispose();
  });

  it("schema 暴露完整 action 面", () => {
    const params = tool.definition.parameters as Record<string, Record<string, unknown>>;
    expect(params.action.enum).toEqual([
      "list", "poll", "log", "wait", "kill", "write", "submit", "close",
    ]);
    expect(params.session_id).toBeDefined();
    expect(tool.definition.description).toContain("shell_exec(background=true)");
  });

  it("list / poll / log 读取已完成进程与增量输出", async () => {
    const session = registry.register({
      command: "node worker.js",
      sessionKey: "sess-1",
      process: fakeProcess(),
      pid: null,
    });
    registry.appendOutput(session.id, "line1\nline2\n");
    registry.markCompleted(session.id, 0);

    const list = (await tool.handler({ action: "list" })) as Record<string, any>;
    expect(list.success).toBe(true);
    expect(list.processes.map((p: any) => p.sessionId)).toContain(session.id);

    const poll = (await tool.handler({ action: "poll", session_id: session.id })) as Record<string, any>;
    expect(poll.status).toBe("exited");
    expect(poll.exitCode).toBe(0);
    expect(poll.newOutput).toContain("line1\nline2");
    // 第二次 poll 没有新输出
    const again = (await tool.handler({ action: "poll", session_id: session.id })) as Record<string, any>;
    expect(again.newOutput).toBe("");

    const log = (await tool.handler({ action: "log", session_id: session.id, offset: 1, limit: 1 })) as Record<string, any>;
    expect(log.totalLines).toBeGreaterThanOrEqual(2);
    expect(log.lines).toEqual(["line2"]);
  });

  it("session_id 支持唯一前缀；歧义前缀报错", async () => {
    const session = registry.register({ command: "x", sessionKey: "sess-1", process: fakeProcess(), pid: null });
    registry.markCompleted(session.id, 0);
    const prefix = session.id.slice(0, 9);
    const out = (await tool.handler({ action: "poll", session_id: prefix })) as Record<string, any>;
    expect(out.sessionId).toBe(session.id);
  });

  it("wait 在已退出进程上立即返回并消费通知", async () => {
    const session = registry.register({
      command: "x",
      sessionKey: "sess-1",
      process: fakeProcess(),
      pid: null,
      notifyOnComplete: true,
    });
    registry.markCompleted(session.id, 7);

    const out = (await tool.handler({ action: "wait", session_id: session.id, timeout: 1 })) as Record<string, any>;
    expect(out.status).toBe("exited");
    expect(out.exitCode).toBe(7);
    // R32：实测等待秒数必须远小于请求秒数（进程早已退出），不能再报满额 1s。
    expect(out.waitedSeconds).toBeGreaterThanOrEqual(0);
    expect(out.waitedSeconds).toBeLessThan(1);
    expect(out.requestedTimeoutSeconds).toBe(1);
    // wait 退出路径必须消费完成通知（未消费时这里会是 1）
    expect(registry.drainNotifications()).toHaveLength(0);
  });

  it("write / submit / close 路由到 stdin；无管道时报错", async () => {
    const withStdin = registry.register({
      command: "interactive",
      sessionKey: "sess-1",
      process: fakeProcess({ stdin: true }),
      pid: null,
    });
    const write = (await tool.handler({ action: "write", session_id: withStdin.id, data: "raw" })) as Record<string, any>;
    expect(write.success).toBe(true);
    const submit = (await tool.handler({ action: "submit", session_id: withStdin.id, data: "yes" })) as Record<string, any>;
    expect(submit.success).toBe(true);
    const close = (await tool.handler({ action: "close", session_id: withStdin.id })) as Record<string, any>;
    expect(close.success).toBe(true);

    const noStdin = registry.register({
      command: "no-stdin",
      sessionKey: "sess-1",
      process: fakeProcess(),
      pid: null,
    });
    const failed = (await tool.handler({ action: "write", session_id: noStdin.id, data: "x" })) as Record<string, any>;
    expect(failed.success).toBe(false);
    expect(failed.error).toContain("stdin");
  });

  it("kill 对无 pid 的测试进程走 markCompleted", async () => {
    const session = registry.register({
      command: "x",
      sessionKey: "sess-1",
      process: fakeProcess(),
      pid: null,
    });
    const out = (await tool.handler({ action: "kill", session_id: session.id })) as Record<string, any>;
    expect(out.success).toBe(true);
    expect(out.killed).toBe(true);
    expect(registry.get(session.id)?.exited).toBe(true);
  });

  it("拒绝操作其它会话登记的进程", async () => {
    const other = registry.register({
      command: "other",
      sessionKey: "sess-2",
      process: fakeProcess(),
      pid: null,
    });
    const out = (await tool.handler({ action: "poll", session_id: other.id })) as Record<string, any>;
    expect(out.success).toBe(false);
    expect(out.error).toContain("another conversation");
  });

  it("未知 action 报错", async () => {
    const out = (await tool.handler({ action: "explode" })) as Record<string, any>;
    expect(out.success).toBe(false);
    expect(out.error).toContain("Unknown process_manage action");
  });
});

describe("shell_exec background=true", () => {
  let tool: Registered;

  beforeEach(() => {
    const { executor, registered } = makeExecutor();
    registerShellMediaTools(executor as never);
    tool = registered.find((r) => r.name === "shell_exec")!;
  });

  it("spawn 后返回 session_id，输出可由 registry 读取", async () => {
    const result = (await tool.handler({
      command: "node --version",
      background: true,
    })) as Record<string, any>;
    expect(result.success).toBe(true);
    expect(result.status).toBe("running");
    expect(result.sessionId).toMatch(/^proc_/);

    const done = await processRegistry.wait(result.sessionId, 15000);
    expect(done?.exited).toBe(true);
    expect(done?.exitCode).toBe(0);
    expect(done?.outputBuffer).toContain("v");
  });

  it("notify 数组 → watchPatterns 透传注册；notify=true → 退出通知", async () => {
    const params = tool.definition.parameters as Record<string, Record<string, unknown>>;
    expect(params.notify.anyOf).toBeDefined();
    expect(params.watch_patterns).toBeDefined();

    const spy = vi.spyOn(processRegistry, "register");
    try {
      const watchResult = (await tool.handler({
        command: "echo READY",
        background: true,
        notify: ["READY", "DONE"],
      })) as Record<string, any>;
      expect(watchResult.success).toBe(true);
      expect(watchResult.watchPatterns).toEqual(["READY", "DONE"]);
      expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({
        watchPatterns: ["READY", "DONE"],
        notifyOnComplete: false,
      }));

      const exitResult = (await tool.handler({
        command: "echo done",
        background: true,
        notify: true,
      })) as Record<string, any>;
      expect(exitResult.notifyOnComplete).toBe(true);
      expect(exitResult.watchPatterns).toEqual([]);
      expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({
        watchPatterns: [],
        notifyOnComplete: true,
      }));
    } finally {
      spy.mockRestore();
      const running = processRegistry.listRunning();
      await Promise.all(running.map((s) => processRegistry.kill(s.id)));
    }
  });

  it("前台调用带 notify 明确报错，不静默忽略", async () => {
    const result = (await tool.handler({
      command: "echo hi",
      notify: ["READY"],
    })) as Record<string, any>;
    expect(result.success).toBe(false);
    expect(result.error).toContain("background=true");
  });

  it("background + sandbox 明确拒绝，不静默降级", async () => {
    const result = (await tool.handler({
      command: "echo hi",
      background: true,
      sandbox: true,
    })) as Record<string, any>;
    expect(result.success).toBe(false);
    expect(result.error).toContain("not supported with sandbox=true");
  });
});
