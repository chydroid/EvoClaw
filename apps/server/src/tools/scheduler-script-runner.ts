/**
 * 调度侧脚本执行器（shell handler 与 monitorScript 共用）。
 *
 * ★ R42（hermes cron/scheduler_script.py:516-530 对齐）：旧实现用 `execFile` 跑
 *   `sh -c <script>`，超时只杀顶层 shell —— 孙进程（vitest worker、node 子进程、
 *   后台 `&`）全部遗留成孤儿，每次超时累加一批，下一次 tick 因锁竞争再失败。
 *   这里改为 detached spawn（POSIX 下自成进程组）+ killChildProcessTree
 *   （SIGTERM → SIGKILL + 幸存者复查），与 shell_exec 的 v16 修复同口径。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { killChildProcessTree } from "@evoclaw/infrastructure";
import { describeExecFailure, type ExecFailureLike } from "./exec-outcome";

export interface ScriptRunOutcome {
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** 干净退出（退出码 0）。 */
  exitedZero: boolean;
  /** 非零退出/信号时的错误描述（stdout/stderr 优先）。 */
  error?: string;
}

export function runScriptWithTreeKill(
  script: string,
  opts: { cwd: string; timeoutMs: number; maxBuffer?: number },
): Promise<ScriptRunOutcome> {
  const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
  const args = [process.platform === "win32" ? "/c" : "-c", script];
  const maxBuffer = opts.maxBuffer ?? 10 * 1024 * 1024;

  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(shell, args, {
        cwd: opts.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (err) {
      resolve({ stdout: "", stderr: String((err as Error)?.message ?? err), timedOut: false, exitedZero: false, error: String((err as Error)?.message ?? err) });
      return;
    }

    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let collected = 0;
    let overflowed = false;
    let settled = false;
    let timedOut = false;

    const collect = (buf: Buffer, target: Buffer[]): void => {
      if (collected >= maxBuffer) { overflowed = true; return; }
      collected += buf.length;
      target.push(buf);
    };

    child.stdout?.on("data", (d: Buffer) => collect(d, chunks));
    child.stderr?.on("data", (d: Buffer) => collect(d, errChunks));

    const timer = setTimeout(() => {
      timedOut = true;
      // 进程树击杀：SIGTERM → SIGKILL + 幸存者复查（fire-and-forget）
      void killChildProcessTree(child, { force: true }).catch(() => { /* 进程已退出 */ });
    }, opts.timeoutMs);

    const finish = (code: number | null, signal: NodeJS.Signals | null, spawnErr?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(chunks).toString("utf-8");
      const rawStderr = Buffer.concat(errChunks).toString("utf-8");
      if (timedOut) {
        resolve({ stdout, stderr: rawStderr, timedOut: true, exitedZero: false });
        return;
      }
      if (spawnErr || code !== 0 || signal) {
        const execErr = { message: spawnErr?.message ?? `exited with code ${code ?? "null"}${signal ? ` (${signal})` : ""}` } as ExecFailureLike;
        const stderr = describeExecFailure(rawStderr, execErr);
        const note = overflowed ? " (output truncated at buffer limit)" : "";
        resolve({ stdout, stderr: stderr + note, timedOut: false, exitedZero: false, error: execErr.message });
        return;
      }
      resolve({ stdout, stderr: rawStderr, timedOut: false, exitedZero: true });
    };

    child.on("error", (err) => finish(null, null, err));
    child.on("close", (code, signal) => {
      if (timedOut) {
        // 超时后 close 事件才到：等树杀完成后返回
        void killChildProcessTree(child, { force: true }).catch(() => { /* 已退出 */ }).finally(() => finish(code, signal));
        return;
      }
      finish(code, signal);
    });
  });
}
