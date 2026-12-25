/**
 * 沙箱后端统一抽象 —— ISandboxBackend 接口 + LocalSandboxBackend 实现。
 *
 * 背景：
 *   原有 3 个沙箱实现（DockerSandbox / SSHSandbox / SkillSandbox）各自为政，
 *   SandboxManager 只覆盖 docker + ssh，process 后端一直未实现（execute 直接返回
 *   "Process backend not yet supported"）。本模块补齐 process 后端，并定义统一
 *   接口，让所有后端都识别 SandboxPolicy（原来仅 SkillSandbox 消费）。
 *
 * 设计原则：
 *   1. 统一接口 —— ISandboxBackend 抽象 isAvailable / execute / executeScript / dispose
 *   2. 策略贯通 —— 所有 execute 调用接收可选 SandboxPolicy，后端尽力执行
 *   3. 诚实标注 —— LocalSandboxBackend 是"软沙箱"：能强制 timeout/memory/path 校验，
 *      但无法在无 OS 隔离的前提下真正阻断网络/子进程。硬隔离请用 docker/ssh 后端。
 *   4. 不破坏现有 API —— SandboxManager 增量支持 process 后端，不改 docker/ssh 行为
 */

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import * as fs from "node:fs";
import type { SandboxResult } from "./docker-sandbox";
import type { SandboxBackendType } from "./sandbox-manager";
import type { SandboxPolicy } from "@evoclaw/core";
import { buildChildEnv } from "@evoclaw/security";

// ── 接口定义 ──────────────────────────────────────────────

/** 沙箱执行选项 —— 所有后端通用 */
export interface SandboxExecuteOptions {
  /** 执行超时（ms） */
  timeoutMs?: number;
  /** 环境变量 */
  env?: Record<string, string>;
  /** 工作目录 */
  workdir?: string;
  /** 最大输出字节数 */
  maxOutputBytes?: number;
  /** 安全策略：网络/文件系统/子进程开关 + 资源限额 */
  policy?: SandboxPolicy;
}

/** 脚本执行选项 */
export interface SandboxScriptOptions extends SandboxExecuteOptions {
  /** 脚本解释器 */
  interpreter?: "node" | "python" | "python3";
}

/**
 * 沙箱后端统一接口。
 *
 * 所有后端（local / docker / ssh）实现此接口，SandboxManager 通过此接口
 * 多态调用，不再为每个后端写 if-else 分支。
 */
export interface ISandboxBackend {
  /** 后端类型标识 */
  readonly type: SandboxBackendType;
  /** 检查后端是否可用（如 docker 是否安装、ssh 是否连通） */
  isAvailable(): Promise<boolean>;
  /** 执行命令（字符串数组形式，避免 shell 注入） */
  execute(command: string[], options?: SandboxExecuteOptions): Promise<SandboxResult>;
  /** 执行脚本（带解释器） */
  executeScript(script: string, options?: SandboxScriptOptions): Promise<SandboxResult>;
  /** 释放后端资源 */
  dispose(): Promise<void>;
}

/**
 * 脚本是否使用 CommonJS（模块作用域的顶层 require( 调用）。
 * 剥离注释与字符串字面量后，按标识符边界匹配 require(；前面紧跟 `.`、`$`
 * 或标识符字符（如 foo.require( / myrequire(）的不算。
 * 模板字面量内的 ${...} 插值是真实代码，原样保留参与匹配。
 */
export function looksLikeCommonJs(script: string): boolean {
  let cleaned = "";
  let i = 0;
  while (i < script.length) {
    const c = script[i];
    if (c === "/" && script[i + 1] === "/") {
      while (i < script.length && script[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && script[i + 1] === "*") {
      const end = script.indexOf("*/", i + 2);
      i = end < 0 ? script.length : end + 2;
      cleaned += " ";
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      const quote = c;
      i++;
      while (i < script.length) {
        if (script[i] === "\\") { i += 2; continue; }
        if (script[i] === quote) { i++; break; }
        if (quote === "`" && script[i] === "$" && script[i + 1] === "{") {
          // 模板插值：跳过 ${，把插值体按代码扫描到配对的 }
          i += 2;
          let depth = 1;
          while (i < script.length && depth > 0) {
            if (script[i] === "{") depth++;
            else if (script[i] === "}") { depth--; if (depth === 0) break; }
            cleaned += script[i];
            i++;
          }
          i++; // 跳过配对的 }
          continue;
        }
        i++;
      }
      cleaned += " ";
      continue;
    }
    cleaned += c;
    i++;
  }
  return /(^|[^.\w$])require\s*\(/.test(cleaned);
}

// ── LocalSandboxBackend ───────────────────────────────────

/**
 * 本地子进程沙箱后端 —— "软沙箱"。
 *
 * 能强制执行的策略：
 *  - maxExecutionTime → spawn timeout + kill
 *  - maxMemoryMB → Node.js 通过 --max-old-space-size（Python 暂无进程级内存限额的跨平台方式）
 *  - allowedPaths → 命令参数路径校验，越界即拒绝
 *  - maxOutputBytes → stdout/stderr 截断
 *
 * 无法在无 OS 隔离前提下强制的策略（诚实标注）：
 *  - allowNetwork → 无法在进程级阻断（需 OS 网络命名空间/防火墙）
 *  - allowSubprocess → 无法阻止子进程再 spawn
 *  - allowFileSystem → 仅能校验显式路径参数，无法阻止通过 API 访问
 *  - allowedHosts → 同 allowNetwork
 *
 * 如需硬隔离，请使用 docker 或 ssh 后端。
 */
export class LocalSandboxBackend implements ISandboxBackend {
  readonly type: SandboxBackendType = "process";

  async isAvailable(): Promise<boolean> {
    // 本地后端始终可用（只要进程能 spawn）
    return true;
  }

  async execute(
    command: string[],
    options?: SandboxExecuteOptions,
  ): Promise<SandboxResult> {
    if (!command || command.length === 0) {
      return this.errorResult("Command is empty");
    }

    // 策略校验：路径越界检查
    const policyError = this.validatePolicy(command, options?.policy, options?.workdir);
    if (policyError) {
      return this.errorResult(policyError);
    }

    const timeoutMs = options?.timeoutMs ?? options?.policy?.maxExecutionTime ?? 30000;
    const maxOutputBytes = options?.maxOutputBytes ?? 1024 * 1024;
    const cwd = options?.workdir ?? process.cwd();

    if (!fs.existsSync(cwd)) {
      return this.errorResult(`Working directory does not exist: ${cwd}`);
    }

    // 内存限额：仅对 node 可执行文件通过 NODE_OPTIONS 注入 --max-old-space-size
    const env = { ...options?.env };
    if (options?.policy?.maxMemoryMB && command[0] === "node") {
      const existing = env.NODE_OPTIONS ?? "";
      env.NODE_OPTIONS = `${existing} --max-old-space-size=${options.policy.maxMemoryMB}`.trim();
    }

    return this.runSpawn(command, { cwd, timeoutMs, env, maxOutputBytes });
  }

  async executeScript(
    script: string,
    options?: SandboxScriptOptions,
  ): Promise<SandboxResult> {
    // ★ F23：先校验策略再落盘临时脚本；否则限制性策略下既越界写盘又必然拒掉脚本自身路径。
    const cwd = options?.workdir ?? process.cwd();
    const interpreter = this.resolveInterpreter(options?.interpreter ?? "node");
    const probeCmd = [interpreter, "placeholder"];
    const policyError = this.validatePolicy(probeCmd, options?.policy, options?.workdir);
    if (policyError) return this.errorResult(policyError);

    // node 解释器下按脚本模块形态选扩展名：
    // 出现 `require(`（CommonJS 用法）→ .cjs（ESM 作用域里 require 不存在，
    // 评测事故 2026-10-15：模型写 require('fs') 被当 ESM 跑 → ReferenceError 死循环）。
    // 其余默认 .mjs（import 语法 / 纯计算脚本均可用，顶层 await 可用）。
    // ★ 审计 2026-12-24（P1-5）：旧判定任何 "require(" 子串都算 CJS——注释、字符串、
    //   .method.require( 、属性 require( 都会把 ESM 脚本（import/顶层 await）写成 .cjs，
    //   以 CommonJS 解析直接 SyntaxError。改为只认模块作用域的顶层 require( 调用：
    //   剥掉注释与字符串字面量，且标识符前不得有 . / $ 或其它标识符字符。
    const cjsStyle = looksLikeCommonJs(script);
    const ext = interpreter === "node" ? (cjsStyle ? "cjs" : "mjs") : "py";
    // 将脚本写入临时文件，通过解释器执行
    const tmpFile = path.join(cwd, `.sandbox-script-${randomUUID()}.${ext}`);
    try {
      fs.writeFileSync(tmpFile, script, { encoding: "utf-8" });
      const cmd = interpreter === "node" ? ["node", tmpFile] : [interpreter, tmpFile];
      return await this.execute(cmd, options);
    } finally {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // 忽略清理失败
      }
    }
  }

  async dispose(): Promise<void> {
    // 本地后端无持久资源
  }

  private static pythonBin: string | null = null;

  /**
   * python / python3 解释器解析：发行版常只装 `python3`，`python` 不存在。
   * v26 Task 9 实证：execute_code language=python → spawn("python") ENOENT，
   * 又被非持久路径吞掉 error，模型收到「{} 空失败」白白浪费一轮。
   * 探测顺序：请求值 → python3 → python（结果进程内缓存）。
   */
  private resolveInterpreter(requested: string): string {
    if (requested !== "python" && requested !== "python3") return requested;
    if (LocalSandboxBackend.pythonBin) return LocalSandboxBackend.pythonBin;
    for (const cmd of Array.from(new Set([requested, "python3", "python"]))) {
      try {
        if (spawnSync(cmd, ["-V"], { stdio: "ignore", timeout: 5000 }).status === 0) {
          LocalSandboxBackend.pythonBin = cmd;
          return cmd;
        }
      } catch {
        // 该候选不存在或不可执行 → 试下一个
      }
    }
    return requested;
  }

  // ── 内部方法 ────────────────────────────────────────────

  /**
   * 校验 SandboxPolicy：检查命令中的显式路径参数是否在 allowedPaths 内。
   * 返回错误消息字符串（校验失败）或 undefined（校验通过）。
   */
  private validatePolicy(
    command: string[],
    policy: SandboxPolicy | undefined,
    workdir: string | undefined,
  ): string | undefined {
    if (!policy) return undefined;

    // allowFileSystem=false 时，禁止任何显式路径参数（基础启发式）
    if (!policy.allowFileSystem) {
      const pathLike = command.filter((arg) => /^[./\\]|[A-Za-z]:[\\/]/.test(arg));
      if (pathLike.length > 0) {
        return `SandboxPolicy denies file system access, but command references paths: ${pathLike.join(", ")}`;
      }
    }

    // allowedPaths 非空时，显式路径参数必须在允许列表内
    if (policy.allowedPaths && policy.allowedPaths.length > 0) {
      const allowed = policy.allowedPaths.map((p) => path.resolve(p));
      for (const arg of command) {
        if (!/^[./\\]|[A-Za-z]:[\\/]/.test(arg)) continue; // 非路径参数跳过
        const resolved = path.resolve(workdir ?? process.cwd(), arg);
        const withinAllowed = allowed.some((ap) => {
          const rel = path.relative(ap, resolved);
          return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
        });
        if (!withinAllowed) {
          return `SandboxPolicy denies access to path outside allowedPaths: ${resolved}`;
        }
      }
    }

    return undefined;
  }

  private runSpawn(
    command: string[],
    opts: {
      cwd: string;
      timeoutMs: number;
      env?: Record<string, string>;
      maxOutputBytes: number;
    },
  ): Promise<SandboxResult> {
    return new Promise((resolve) => {
      const start = Date.now();
      const [executable, ...spawnArgs] = command;

      let child: ReturnType<typeof spawn>;
      try {
        // R41：子进程不再继承宿主全部 env（OPENAI_API_KEY 等密钥默认不可见，hermes _scrub_child_env 对位）。
        // opts.env 是调用方显式声明的覆盖层（如内存限额 NODE_OPTIONS / PYTHONIOENCODING）。
        const childEnv = buildChildEnv(opts.env);
        child = spawn(executable, spawnArgs, {
          cwd: opts.cwd,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          // R24A 举一反三（dev-tools.ts / browser-completion-tools.ts 同族）：
          // 子进程自成进程组，超时/截断才能整树击杀——只杀顶层会把
          // bash -c / node -e 的后代（python、sort 等）reparent 成孤儿。
          detached: process.platform !== "win32",
        });
      } catch (err) {
        resolve(this.errorResult(`Failed to spawn process: ${err instanceof Error ? err.message : String(err)}`));
        return;
      }

      let stdout = "";
      let stderr = "";
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let timedOut = false;
      let truncated = false;
      let killLaunched = false;

      // 对齐 maxOutputBytes 的字节语义：先按字节计数与截断，再按 UTF-8 字符边界解码，
      // 防止中文输出（每字符 3 字节）突破上限 3 倍，以及 Buffer.subarray 截在码点中间产生 U+FFFD。
      const appendOutput = (
        current: string,
        usedBytes: number,
        chunk: Buffer
      ): { text: string; usedBytes: number; exceeded: boolean } => {
        const remaining = Math.max(0, opts.maxOutputBytes - usedBytes);
        if (remaining <= 0) return { text: current, usedBytes, exceeded: true };
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        // 截断可能落在多字节 UTF-8 字符中间：回退到完整字符边界，
        // 否则 Buffer.toString("utf8") 会将残留首字节编码为 U+FFFD（3 字节），
        // 反而使最终字节数超过 maxOutputBytes。
        let cut = slice.length;
        if (chunk.length > remaining) {
          // ★ 审计 2026-12-24（P1-4）：旧实现无条件 `cut--` 丢弃「最后一个字符的首字节」，
          //   即便边界恰落在完整字符之后（ASCII / 恰好完整的汉字）也少保留 1 字节。
          //   正确做法：定位最后一个字符的首字节，按 UTF-8 前导字节推算其应有长度；
          //   仅在字节不足（被截断成半个字符）时才丢弃该字符，完整字符一律保留。
          let start = slice.length;
          while (start > 0 && (slice[start - 1] & 0xc0) === 0x80) start--; // 越过 continuation 字节
          const lead = start > 0 ? slice[start - 1] : -1;
          const need = lead < 0 ? 0 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
          const have = slice.length - (start - 1); // 含首字节在内的已到位字节数
          if (need > 0 && have < need) cut = start - 1; // 半字符 → 连同首字节一起丢弃
        }
        return {
          text: current + slice.subarray(0, cut).toString("utf-8"),
          usedBytes: usedBytes + cut,
          exceeded: chunk.length > remaining,
        };
      };

      // R24A 举一反三：击杀整棵进程组（detached spawn 后 child.pid 即组 id）——
      // 直接 child.kill 只杀顶层，孙进程（bash -c 派生的 python/sort）变孤儿。
      const killGroup = (): void => {
        if (killLaunched || !child.pid) return;
        killLaunched = true;
        try {
          if (process.platform !== "win32") {
            process.kill(-child.pid, "SIGKILL");
          } else {
            // win32 无进程组：退回直接杀（顶层退出的孙进程由系统回收）
            child.kill("SIGKILL");
          }
        } catch {
          try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        const next = appendOutput(stdout, stdoutBytes, chunk);
        stdout = next.text;
        stdoutBytes = next.usedBytes;
        if (next.exceeded) {
          truncated = true;
          killGroup();
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        const next = appendOutput(stderr, stderrBytes, chunk);
        stderr = next.text;
        stderrBytes = next.usedBytes;
        if (next.exceeded) {
          truncated = true;
          killGroup();
        }
      });

      child.stdout?.on("error", (err: Error) => {
        process.stderr.write(`[SandboxBackend] stdout error: ${err.message}\n`);
      });

      child.stderr?.on("error", (err: Error) => {
        process.stderr.write(`[SandboxBackend] stderr error: ${err.message}\n`);
      });

      // ★ 审计 2026-12-24（P1-3）：超时击杀后，若孙进程继承了 stdout/stderr 管道
      //   仍存活，流永不 EOF → close 永不触发 → 本 Promise 永久挂起（execute_code 的
      //   调用方无限等待）。超时路径在击杀后给 close 一个有界宽限，到点强制结算。
      let settleTimer: NodeJS.Timeout | null = null;
      const forceSettleAfterKill = (): void => {
        if (settleTimer) return;
        settleTimer = setTimeout(() => {
          resolve({
            success: false,
            exitCode: -1,
            stdout,
            stderr,
            durationMs: Date.now() - start,
            timedOut,
            error: `Command timed out after ${opts.timeoutMs}ms`,
          });
        }, 2000);
        settleTimer.unref?.();
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killGroup();
        forceSettleAfterKill();
      }, opts.timeoutMs);
      timer.unref?.();

      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({
          success: false,
          exitCode: -1,
          stdout,
          stderr,
          durationMs: Date.now() - start,
          timedOut,
          error: `Spawn error: ${err.message}`,
        });
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        if (settleTimer) clearTimeout(settleTimer);
        const errMsg = truncated ? "Output truncated at maxOutputBytes limit" : undefined;
        resolve({
          success: !timedOut && code === 0,
          exitCode: code ?? -1,
          stdout,
          stderr,
          durationMs: Date.now() - start,
          timedOut,
          error: errMsg,
        });
      });
    });
  }

  private errorResult(error: string): SandboxResult {
    return {
      success: false,
      exitCode: -1,
      stdout: "",
      stderr: "",
      durationMs: 0,
      timedOut: false,
      error,
    };
  }
}
