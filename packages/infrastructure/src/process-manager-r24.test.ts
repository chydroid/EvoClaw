/**
 * R24I/I4 回归测试：ProcessManager 子进程输出按**行**缓冲回显。
 *
 * 治本缺陷（举一反三）：旧版每个 data chunk 直接 `trim()` + 补 \n——chunk
 * 在行中间切边就把一行拆成多行、行内空白被吞（缩进丢失），调试日志不可读。
 * 现：累积到换行边界才整行输出；进程结束时剩余残行（无尾换行）经 close 冲刷。
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ProcessManager } from "./process-manager";

function collectStdout(): { captured: () => string; restore: () => void } {
  let captured = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((
    chunk: string | Uint8Array,
  ) => {
    captured += String(chunk);
    return true;
  });
  return {
    captured: () => captured,
    restore: () => {
      spy.mockRestore();
    },
  };
}

describe("ProcessManager 行缓冲回显（R24I/I4）", () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });

  it("跨 chunk 的同一行不被拆开、行内缩进保留", async () => {
    const { captured, restore } = collectStdout();
    cleanup = () => {
      restore();
      cleanup = null;
    };

    const pm = new ProcessManager(new ServiceRegistry(), new EventBus());
    const id = await pm.spawn("linebuf", process.execPath, [
      "-e",
      // 两段写跨 chunk 落在同一行（行中间切边）；残行无尾换行、延迟后自然退出，
      // 逼迫 close 冲刷路径。
      "process.stdout.write('  indented ');process.stdout.write('line\\n');" +
        "setTimeout(function(){process.stdout.write('last-no-newline');process.exit(0);},150);",
    ]);
    // 等自然退出（exit → close 冲刷），不 kill——kill 会杀掉还没来得及写输出的子进程
    await vi.waitFor(() => expect(pm.getStatus(id)?.status).toBe("stopped"), { timeout: 5_000 });
    await vi.waitFor(() => expect(captured()).toContain("last-no-newline"), { timeout: 2_000 });

    const lines = captured().split("\n").filter((l) => l.includes("[linebuf]"));
    // 「  indented line」必须是一行且缩进保留（旧版 chunk trim 会把它拆开/吞空格）
    expect(lines.some((l) => l.includes("  indented line"))).toBe(true);
  });

  it("已退出进程条目不被 trim 误清、kill 幂等", async () => {
    const pm = new ProcessManager(new ServiceRegistry(), new EventBus());
    const id = await pm.spawn("quick", process.execPath, ["-e", "process.exit(0)"]);
    await new Promise((r) => setTimeout(r, 200));
    expect(pm.getStatus(id)?.status).toBe("stopped");
    // 对已停止进程 kill：立即返回，不写 5s SIGKILL 等待
    const t0 = Date.now();
    await pm.kill(id);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(pm.getStatus(id)?.status).toBe("stopped");
  });
});
