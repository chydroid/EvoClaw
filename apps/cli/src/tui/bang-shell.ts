/**
 * TUI `!<command>` 本地 shell（hermes bang_shell 对齐）：
 * 用户输入直接在本机执行，不进入模型、不花 token、不污染会话 history。
 * 与 agent 的 shell_exec 共用安全分级（assessShellCommand），敏感环境变量过滤。
 */
import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { assessShellCommand } from "@evoclaw/security";
import { killProcessTree } from "@evoclaw/infrastructure";

export const BANG_USAGE = "用法：!<命令> 本地执行（不花模型轮次），例如 !git status";
const BANG_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const SECRET_KEY_RE = /(KEY|TOKEN|PASSWORD|SECRET|CREDENTIAL|COOKIE|AUTH)/i;

export function isBangCommand(text: string): boolean {
  return text.trim().startsWith("!");
}

export function parseBangCommand(text: string): string {
  return isBangCommand(text) ? text.trim().slice(1).trim() : "";
}

/** 过滤 CLI 进程持有的凭据，避免用户命令继承 provider API key。 */
export function sanitizedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !SECRET_KEY_RE.test(k)) env[k] = v;
  }
  return env;
}

/** 与 agent shell_exec 一致：优先 data/workspace（存在时），否则当前目录。 */
export function resolveBangCwd(baseDir = process.cwd()): string {
  const workspace = path.join(baseDir, "data", "workspace");
  return fs.existsSync(workspace) ? workspace : baseDir;
}

export interface BangResult {
  exitCode: number | null;
  output: string;
  truncated: boolean;
  timedOut: boolean;
  error?: string;
}

/** 执行 bang 命令；合并 stdout/stderr，超输出上限截断，超时杀整棵进程树。 */
export function runBangCommand(command: string, cwd = resolveBangCwd()): Promise<BangResult> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      shell: true,
      cwd,
      env: sanitizedEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let output = "";
    let truncated = false;
    let timedOut = false;
    let size = 0;
    const append = (chunk: Buffer): void => {
      if (size >= MAX_OUTPUT_BYTES) { truncated = true; return; }
      const remaining = MAX_OUTPUT_BYTES - size;
      const piece = chunk.subarray(0, remaining);
      size += piece.length;
      output += piece.toString("utf-8");
      if (chunk.length > remaining) truncated = true;
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const timer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(child.pid!, { force: true }).catch(() => { child.kill("SIGKILL"); });
    }, BANG_TIMEOUT_MS);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exitCode: null, output, truncated, timedOut, error: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, output, truncated, timedOut });
    });
  });
}

/** 安全门：blocked / critical 直接拒绝；caution 提示但仍允许（用户亲自输入）。 */
export function checkBangSafety(command: string): { allowed: boolean; reason?: string; level: string } {
  if (!command) return { allowed: false, reason: BANG_USAGE, level: "blocked" };
  const risk = assessShellCommand(command);
  if (risk.level === "blocked") {
    return { allowed: false, reason: risk.reason || "命令被安全策略拒绝", level: risk.level };
  }
  if (risk.level === "critical") {
    return { allowed: false, reason: `高危命令需通过 agent 审批流程：${risk.reason || "critical"}`, level: risk.level };
  }
  return { allowed: true, reason: risk.level === "caution" ? risk.reason : undefined, level: risk.level };
}
