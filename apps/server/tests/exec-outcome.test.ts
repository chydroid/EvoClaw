/**
 * exec-outcome：Node execFile 超时/信号语义的单点真相回归。
 *
 * ★ 2026-12-19 审计的根因族：把 execFile 的错误字段当成超时判据。
 *   本文件用**真实子进程**验证 Node 24 的真实字段取值（不 mock），
 *   避免判据写错时测试自己也被带偏。
 *
 * 覆盖：
 *  - 真超时 → isExecTimeout=true（killed=true 是唯一可靠标志）
 *  - 自杀 SIGTERM → isExecTimeout=false（旧判据 signal==="SIGTERM" 会误判为超时）
 *  - 外部 child.kill(SIGTERM) → Node 也把 killed 置 true（实测），与真超时
 *    在回调错误对象上**不可区分**；这是 Node 的字段语义限制，不是本模块能修的。
 *  - describeExecFailure：stderr 优先；stderr 空时回退 err.message + signal
 */
import { describe, it, expect } from "vitest";
import { execFile } from "child_process";
import { isExecTimeout, describeExecFailure, type ExecFailureLike } from "../src/tools/exec-outcome";

/** 跑一条真命令，返回 execFile 回调看到的错误字段（不 mock，测真实语义）。 */
function execCapture(command: string, timeoutMs: number): Promise<ExecFailureLike | null> {
  return new Promise((resolve) => {
    execFile("/bin/sh", ["-c", command], { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err) => {
      resolve((err as ExecFailureLike | null) ?? null);
    });
  });
}

describe("exec-outcome：Node 24 实测语义", () => {
  it("真超时：killed=true → 判为超时", async () => {
    const err = await execCapture("sleep 5", 300);
    expect(err).not.toBeNull();
    expect(err!.killed).toBe(true);
    expect(isExecTimeout(err)).toBe(true);
  });

  it("命令自杀 SIGTERM：killed=false → 不是超时（旧判据会误判）", async () => {
    const err = await execCapture("kill -TERM $$", 10_000);
    expect(err).not.toBeNull();
    expect(err!.signal).toBe("SIGTERM");
    expect(err!.killed).toBe(false);
    // 关键回归：signal 相同，但不得当成超时
    expect(isExecTimeout(err)).toBe(false);
  });

  it("外部 SIGTERM：Node 也把 killed 置 true（与超时不可区分，非本模块判据缺陷）", async () => {
    const err = await new Promise<ExecFailureLike | null>((resolve) => {
      const child = execFile("/bin/sh", ["-c", "sleep 5"], { timeout: 10_000 }, (e) => {
        resolve((e as ExecFailureLike | null) ?? null);
      });
      setTimeout(() => {
        try { child.kill("SIGTERM"); } catch { /* 已退出 */ }
      }, 200);
    });
    expect(err).not.toBeNull();
    expect(err!.signal).toBe("SIGTERM");
    // Node 24 实测：外部 kill 同样置 killed=true，回调错误对象上无法与超时区分。
    // 本模块只负责消除「signal === SIGTERM ⇒ 超时」这一族的误判（自杀场景已覆盖）。
    expect(err!.killed).toBe(true);
    expect(isExecTimeout(err)).toBe(true);
  });

  it("null / undefined 错误 → 不是超时", () => {
    expect(isExecTimeout(null)).toBe(false);
    expect(isExecTimeout(undefined)).toBe(false);
  });
});

describe("describeExecFailure：失败原因不得丢失", () => {
  it("有真实 stderr → 用 stderr", () => {
    const out = describeExecFailure("boom\n", { message: "Command failed" });
    expect(out).toContain("boom");
    expect(out).not.toContain("Command failed");
  });

  it("stderr 为空串 → 回退 err.message（不能退化成空串）", () => {
    const out = describeExecFailure("", { message: "Command failed: /bin/sh -c exit 3" });
    expect(out).toContain("Command failed");
    expect(out.trim().length).toBeGreaterThan(0);
  });

  it("stderr 为空串且有信号 → 附信号名", () => {
    const out = describeExecFailure("", { message: "Command failed", signal: "SIGTERM" });
    expect(out).toContain("SIGTERM");
  });

  it("stderr 为 null 且无 err → 兜底文案非空", () => {
    const out = describeExecFailure(null, null);
    expect(out.trim().length).toBeGreaterThan(0);
  });
});
