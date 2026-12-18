/**
 * shell_exec 后台进程持有 stdout/stderr 管道导致的假超时回归。
 *
 * 事故（2026-12-17 中医养生时钟会话，连续 2 次）：
 *   `nohup <exe> ... &\necho PID=$!; sleep 3; pgrep ... && echo RUNNING`
 *   前台 shell 几秒内就 exit(0)（输出里已有 __EVO_PS__<0>），但后台进程
 *   没重定向 stdout/stderr，继承了工具的管道且一直不关 → Node 的 `close`
 *   事件永不触发 → 工具白等满 timeout（120s / 15s）才返回 timedOut:true，
 *   模型误以为命令失败，反复重启进程。
 *
 * 修复：用 `exit` 事件兜底——shell 退出后给 250ms 排空残尾，若 `close`
 * 还没来就按 exit 的退出码收尾，并标 backgroundPipeHeld + hint 告知模型。
 */
import { describe, it, expect } from "vitest";
import { registerShellMediaTools } from "../src/tools/shell-media-tools";

interface ToolDef { name: string; description?: string; parameters: Record<string, unknown> }

function mountShellExec(): (params: Record<string, unknown>) => Promise<unknown> {
  let handler: ((params: Record<string, unknown>) => Promise<unknown>) | null = null;
  const executor = {
    registerTool(name: string, _def: ToolDef, h: (params: Record<string, unknown>) => Promise<unknown>) {
      if (name === "shell_exec") handler = h;
    },
  } as never;
  registerShellMediaTools(executor);
  if (!handler) throw new Error("shell_exec handler not registered");
  return handler;
}

describe("shell_exec 后台进程持有管道 → exit 事件兜底，不再假超时", () => {
  it("后台进程未重定向输出时，前台 shell 结束即返回（不等满 timeout）", async () => {
    const run = mountShellExec();
    const t0 = Date.now();
    const r = (await run({
      // 用 sleep 作为后台进程，不重定向 stdout → 持有工具管道。
      // timeout 给 30s：旧实现会等满 30s 才超时，新实现应在 ~1s 内返回。
      command: "nohup sleep 30 &\necho STARTED\nsleep 1\necho FOREGROUND_DONE",
      timeout: "30",
    })) as Record<string, unknown>;
    const elapsed = Date.now() - t0;

    expect(r.success).toBe(true);
    expect(r.timedOut).toBeUndefined();
    expect(String(r.output)).toContain("FOREGROUND_DONE");
    expect(r.backgroundPipeHeld).toBe(true);
    expect(String(r.hint)).toContain("后台进程");
    // 关键断言：远小于 timeout，证明没有白等。
    expect(elapsed).toBeLessThan(5000);
  });

  it("正常命令走 close 路径，不标 backgroundPipeHeld", async () => {
    const run = mountShellExec();
    const r = (await run({ command: "echo HELLO", timeout: "10" })) as Record<string, unknown>;
    expect(r.success).toBe(true);
    expect(r.backgroundPipeHeld).toBeUndefined();
    expect(String(r.output)).toContain("HELLO");
  });

  it("管道上游失败但尾段成功 → success:true 仍给出上游失败 hint", async () => {
    // 会话实证：`apt-get install ... | tail -20` 顶层 exitCode 0 但
    // pipelineStatus=[100,0]，模型误以为安装成功，反复换 sudo/pip 重试。
    const run = mountShellExec();
    const r = (await run({
      command: "bash -c 'exit 7' | cat",
      timeout: "10",
    })) as Record<string, unknown>;
    expect(r.success).toBe(true);
    expect(r.exitCode).toBe(0);
    expect(r.pipelineStatus).toEqual([7, 0]);
    expect(String(r.hint)).toContain("上游有失败");
    expect(String(r.hint)).toContain("pipelineStatus");
  });
});
