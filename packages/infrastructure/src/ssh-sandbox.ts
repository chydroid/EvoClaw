import { spawn } from "child_process";
import * as crypto from "crypto";
import { StringDecoder } from "node:string_decoder";

export interface SSHSandboxConfig {
  host: string;
  port?: number;
  user: string;
  privateKey?: string;
  password?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  workdir?: string;
  env?: Record<string, string>;
}

export interface SSHSandboxResult {
  success: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  error?: string;
}

// ── R24A：远端进程组击杀（hermes d64bf481423 不变量）──────────────────────
// 超时的前台命令若只杀本地 `ssh` 客户端：sshd 对无 pty 的会话不发信号，
// 远端 shell 及其子树被 reparent 成孤儿永烧 CPU（hermes 在 MSYS2 宿主
// 实测 python/sort 树数日存活）。治本：远端 shell 自记 PID 到 pidfile，
// 超时/截断路径经**独立连接** fire-and-forget 跑进程组击杀脚本。

/**
 * 把 command 包一层「记录本 shell PID + .stop marker 竞态位」的执行组包装
 * （hermes `record_exec_group` 单行同形）。
 *
 * 竞态（kill 先于 PID 落地）：shell 先写 PID 再查 marker；kill 先写 marker
 * 再读 PID——后行者必见先行者的写。要么 kill 拿到 PID 杀掉，要么 shell 在
 * 跑命令前退出 130（命令从未启动，无孤儿）。子 shell 包裹使 `exec`/EXIT
 * trap 不影响 pidfile 清理。
 */
export function recordExecGroup(command: string, pidfile: string): string {
  return (
    `echo $$ > ${pidfile} 2>/dev/null; ` +
    `[ -e ${pidfile}.stop ] && { rm -f ${pidfile} ${pidfile}.stop; exit 130; }; ` +
    `(\n${command}\n); __evoclaw_rc=$?; rm -f ${pidfile}; exit $__evoclaw_rc`
  );
}

/**
 * 远端进程组击杀脚本（hermes `exec_group_kill_script` 同形，POSIX sh 兼容）：
 * TERM 进程组 → 1s 宽限（10 × 0.1s）→ KILL。TERM 优先而非直接 KILL：
 * kill 在远端自己的会话里跑（本地退出不截宽限），且 MSYS2 宿主上只有
 * TERM 能带走原生孙进程（cmd.exe → ping.exe 的 Windows 父链不跟 MSYS 树，
 * SIGKILL 只除 Cygwin stub，taskkill /T 从 shell 也够不着）。
 * 找不到 PID（命令从未启动 / marker 竞态由 shell 侧兜住）安静退出。
 *
 * 与 hermes 一处差异（举一反三）：hermes 用 `kill -TERM -- "$t"` 双横线防
 * 选项歧义，但 dash/busybox 的 kill 内建不认 `--`（`Illegal number: -`），
 * 会把击杀脚本在 Alpine/最小 /bin/sh 远端上打崩。pid/pgid 本就是数字，无
 * 选项歧义，故去掉 `--`，以裸负数目标 `kill -TERM -N` 表达「杀进程组 N」
 * ——bash 与 dash 双兼容（本机 dash 实测：组 TERM 带走孙进程，`--` 则拒绝）。
 */
export function execGroupKillScript(pidfile: string): string {
  return (
    `: > ${pidfile}.stop; ` +
    `p=$(cat ${pidfile} 2>/dev/null); [ -n "$p" ] || exit 0; ` +
    `rm -f ${pidfile} ${pidfile}.stop; ` +
    `g=$(ps -o pgid= -p "$p" 2>/dev/null | tr -d ' '); ` +
    `if [ -n "$g" ]; then t="-$g"; else t="-$p"; fi; ` +
    `kill -TERM "$t" 2>/dev/null || { t=$p; kill -TERM "$t" 2>/dev/null; } || exit 0; ` +
    `for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$t" 2>/dev/null || exit 0; sleep 0.1; done; ` +
    `kill -KILL "$t" 2>/dev/null; exit 0`
  );
}

export class SSHSandbox {
  private host: string;
  private port: number;
  private user: string;
  private privateKey?: string;
  private password?: string;
  private available: boolean | null = null;
  /** R24A：在途远端 kill 仍需要的 keyfile（kill 连接自身要认证，删早了 kill 静默失败） */
  private pendingKeyFileDeletes = new Set<string>();

  constructor(config: SSHSandboxConfig) {
    this.host = config.host;
    this.port = config.port ?? 22;
    this.user = config.user;
    this.privateKey = config.privateKey;
    this.password = config.password;
  }

  async isAvailable(): Promise<boolean> {
    if (this.available !== null) return this.available;

    try {
      const result = await this.execute("echo ok", { timeoutMs: 5000 });
      this.available = result.success && result.stdout.trim() === "ok";
    } catch {
      this.available = false;
      process.stderr.write(
        `[SSHSandbox] SSH connection to ${this.user}@${this.host}:${this.port} is not available\n`
      );
    }

    return this.available;
  }

  async execute(
    command: string,
    options?: { timeoutMs?: number; maxOutputBytes?: number; env?: Record<string, string>; workdir?: string }
  ): Promise<SSHSandboxResult> {
    const timeoutMs = options?.timeoutMs ?? 30000;
    const maxOutputBytes = options?.maxOutputBytes ?? 1024 * 1024;
    const startTime = Date.now();

    const args: string[] = [
      "-o", "StrictHostKeyChecking=accept-new",
      "-o", `UserKnownHostsFile=${this.getKnownHostsFile()}`,
      "-o", "ConnectTimeout=10",
      "-o", `ServerAliveInterval=${Math.floor(timeoutMs / 3000) || 10}`,
      "-o", "ServerAliveCountMax=3",
      "-p", String(this.port),
    ];

    let keyFile: string | undefined;
    if (this.privateKey) {
      keyFile = this.writeKeyFile(this.privateKey);
      args.push("-i", keyFile);
    }

    args.push(`${this.user}@${this.host}`);

    // R24A：远端 shell 自记 PID 到 pidfile（hermes record_exec_group 同形）——
    // 超时/截断杀本地 ssh 客户端不会波及无 pty 的远端会话（sshd 不发信号，
    // 远端树 reparent 成孤儿），击杀需经独立连接跑 execGroupKillScript。
    const pidfile = `/tmp/.evoclaw-exec-${crypto.randomBytes(8).toString("hex")}.pid`;

    if (options?.workdir) {
      // 白名单校验 workdir：只允许字母、数字、._/-，拒绝空路径和 ..
      const workdir = options.workdir;
      if (!workdir || !/^[A-Za-z0-9._/\-]+$/.test(workdir) || workdir.includes("..")) {
        throw new Error(`Invalid workdir: ${workdir}`);
      }
      command = `cd '${workdir}' 2>/dev/null; ${command}`;
    }

    if (options?.env && Object.keys(options.env).length > 0) {
      const envExports = Object.entries(options.env)
        .map(([k, v]) => {
          // 校验 env key 必须是合法的 POSIX 环境变量名，防止命令注入
          // （如 key 含 ; 可注入额外命令）
          if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)) {
            throw new Error(`Invalid env key: ${k}`);
          }
          return `export ${k}='${v.replace(/'/g, "'\\''")}'`;
        })
        .join(" && ");
      command = `${envExports} && ${command}`;
    }

    args.push(recordExecGroup(command, pidfile));

    const killArgs = this.buildKillArgs(keyFile, pidfile);

    try {
      const { stdout, stderr, exitCode, timedOut } = await this.runSSH(
        args,
        timeoutMs,
        maxOutputBytes,
        () => this.launchRemoteKill(killArgs, keyFile)
      );

      return {
        success: exitCode === 0 && !timedOut,
        exitCode,
        stdout,
        stderr,
        durationMs: Date.now() - startTime,
        timedOut,
      };
    } catch (err) {
      return {
        success: false,
        exitCode: -1,
        stdout: "",
        stderr: "",
        durationMs: Date.now() - startTime,
        timedOut: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      // R24A：在途远端 kill 连接自身要 `-i` 这个 keyfile 认证，删早了 kill 静默失败
      // （远端孤儿树复活）。延迟删除：仅当该 keyfile 被在途 kill 需要时挂 5s 定时器
      //（对齐 hermes REMOTE_KILL_TIMEOUT_S 上限），其余立即删。
      if (keyFile) {
        if (this.pendingKeyFileDeletes.has(keyFile)) {
          this.pendingKeyFileDeletes.delete(keyFile);
          const timer = setTimeout(() => {
            try { require("fs").unlinkSync(keyFile); } catch { /* best effort */ }
          }, 5000);
          timer.unref?.();
        } else {
          try { require("fs").unlinkSync(keyFile); } catch { /* best effort */ }
        }
      }
    }
  }

  /** R24A：击杀连接参数（独立 ssh 会话，fire-and-forget；pidfile 白名单已在构造时保证） */
  private buildKillArgs(keyFile: string | undefined, pidfile: string): string[] {
    const args: string[] = [
      "-n",
      "-o", "BatchMode=yes",
      "-o", "StrictHostKeyChecking=accept-new",
      "-o", `UserKnownHostsFile=${this.getKnownHostsFile()}`,
      "-o", "ConnectTimeout=5",
      "-o", "ServerAliveInterval=5",
      "-o", "ServerAliveCountMax=2",
      "-p", String(this.port),
    ];
    if (keyFile) args.push("-i", keyFile);
    args.push(`${this.user}@${this.host}`);
    args.push(execGroupKillScript(pidfile));
    return args;
  }

  /**
   * R24A：经**独立连接**发进程组击杀（hermes `launch_remote_kill` 同形）：
   * 本地 ssh 客户端被 kill 后主会话已断，远端 shell 树需第二条连接进去杀。
   * fire-and-forget：本地 detach（setsid 语义）+ 5s 有界 reaper——reaper 超支
   * 直接本地 SIGKILL 击杀进程本身，绝不阻塞超时路径。密码认证形态 ssh
   * BatchMode=yes 会拒连，此时击杀 best-effort 失败（孤儿留待会话回收），
   * 不影响 execute 返回。
   */
  private launchRemoteKill(killArgs: string[], keyFile: string | undefined): void {
    let killChild: ReturnType<typeof spawn>;
    try {
      killChild = spawn("ssh", killArgs, {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      });
    } catch {
      return;
    }
    killChild.on("error", () => { /* 连接失败：best effort 击杀，主路径不受影响 */ });
    killChild.unref();
    if (keyFile) {
      this.pendingKeyFileDeletes.add(keyFile);
    }
    const reaper = setTimeout(() => {
      try { killChild.kill("SIGKILL"); } catch { /* 已退出 */ }
    }, 5000);
    reaper.unref?.();
    killChild.on("close", () => clearTimeout(reaper));
  }

  async runScript(
    script: string,
    options?: { timeoutMs?: number; interpreter?: string }
  ): Promise<SSHSandboxResult> {
    const interpreter = options?.interpreter ?? "node";
    if (!/^[a-zA-Z0-9_\-\/]+$/.test(interpreter)) {
      throw new Error(`Invalid interpreter: ${interpreter}`);
    }
    // ★ 审计 2026-12-24（P1-2）：python 无 -e 选项（`python -e` 直接 "Unknown option"，
    //   脚本从不执行）；node 的 -c 只做语法检查不执行。解释器按基名选正确的「执行脚本」标志。
    const exe = interpreter.slice(interpreter.lastIndexOf("/") + 1);
    const isPython = exe === "python" || exe === "python3";
    const scriptFlag = isPython ? "-c" : "-e";
    const command = `${interpreter} ${scriptFlag} '${script.replace(/'/g, "'\\''")}'`;
    return this.execute(command, { timeoutMs: options?.timeoutMs });
  }

  dispose(): void {
    this.available = null;
  }

  /**
   * 返回受控的 known_hosts 文件路径（~/.evoclaw/known_hosts），
   * 确保父目录存在。替代 /dev/null，使 accept-new 策略能持久化已信任的主机密钥。
   */
  private getKnownHostsFile(): string {
    const os = require("os") as typeof import("os");
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const dir = path.join(os.homedir(), ".evoclaw");
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      // best effort; ssh 会在目录缺失时报清晰错误
    }
    return path.join(dir, "known_hosts");
  }

  private writeKeyFile(privateKey: string): string {
    const os = require("os") as typeof import("os");
    const fs = require("fs") as typeof import("fs");
    const tmpDir = os.tmpdir();
    const keyFile = require("path").join(tmpDir, `evoclaw-ssh-key-${crypto.randomBytes(4).toString("hex")}`);
    fs.writeFileSync(keyFile, privateKey, { mode: 0o600 });
    return keyFile;
  }

  private runSSH(
    args: string[],
    timeoutMs: number,
    maxOutputBytes: number,
    onKill?: () => void
  ): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
    return new Promise((resolve, reject) => {
      const child = spawn("ssh", args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      let stdout = "";
      let stderr = "";
      let resolved = false;
      let timedOut = false;
      let killLaunched = false;
      // ★ 审计 2026-12-24（P2-7）：逐 chunk toString("utf-8") 会在多字节字符跨 chunk
      //   边界时解出 U+FFFD（解码不可逆，输出永久损坏）。StringDecoder 保留半个字符。
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");

      const launchKill = () => {
        // R24A：杀本地 ssh 客户端只断连不杀远端树（无 pty 时 sshd 不发信号）——
        // 超时/截断两条路径都经独立连接补发远端进程组击杀（幂等：只发一次）。
        if (!killLaunched && onKill) {
          killLaunched = true;
          onKill();
        }
      };

      const timeout = setTimeout(() => {
        if (!resolved) {
          timedOut = true;
          launchKill();
          child.kill("SIGKILL");
        }
      }, timeoutMs);
      timeout.unref?.();

      child.stdout?.on("data", (data: Buffer) => {
        stdout += stdoutDecoder.write(data);
        if (stdout.length > maxOutputBytes) {
          stdout = stdout.slice(0, maxOutputBytes) + "\n[output truncated]";
          launchKill();
          child.kill("SIGTERM");
        }
      });

      child.stderr?.on("data", (data: Buffer) => {
        stderr += stderrDecoder.write(data);
        if (stderr.length > maxOutputBytes) {
          stderr = stderr.slice(0, maxOutputBytes) + "\n[output truncated]";
          launchKill();
          child.kill("SIGTERM");
        }
      });

      child.stdout?.on("error", (err: Error) => {
        process.stderr.write(`[SshSandbox] stdout error: ${err.message}\n`);
      });

      child.stderr?.on("error", (err: Error) => {
        process.stderr.write(`[SshSandbox] stderr error: ${err.message}\n`);
      });

      child.on("close", (code) => {
        clearTimeout(timeout);
        stdout += stdoutDecoder.end();
        stderr += stderrDecoder.end();
        if (!resolved) {
          resolved = true;
          resolve({
            stdout: stdout.trim(),
            stderr: stderr.trim(),
            exitCode: code ?? 1,
            timedOut,
          });
        }
      });

      child.on("error", (err) => {
        clearTimeout(timeout);
        if (!resolved) {
          resolved = true;
          reject(err);
        }
      });
    });
  }
}
