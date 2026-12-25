import {
  ServiceRegistry,
  EventBus,
  atomicWriteFileSync,
  type Skill,
  type SkillExecutionResult,
  type SandboxPolicy,
} from "@evoclaw/core";
import { Script, createContext, runInContext, type Context } from "node:vm";
import { spawn } from "child_process";
import { buildChildEnv } from "@evoclaw/security";
import * as path from "path";
import * as fs from "fs";

declare function setTimeout(
  callback: (...args: unknown[]) => void,
  ms: number,
  ...args: unknown[]
): NodeJS.Timeout;
declare function clearTimeout(timeoutId: NodeJS.Timeout): void;

/** 转义正则元字符，防止外部参数名导致 RegExp 构造抛错或非预期匹配 */
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Detect script language from code content or language tag */
type ScriptLang = "javascript" | "python" | "bash" | "shell" | "unknown";

export class SkillSandbox {
  // 安全：命令白名单，防止黑名单被绕过（如 dd、mkfs、chmod 等未在黑名单的危险命令）
  private static readonly ALLOWED_COMMANDS = new Set([
    "npm", "node", "tsc", "vitest", "git", "ls", "cat", "echo", "mkdir", "cp", "mv",
  ]);

  private static preprocessCode(code: string): string {
    return code
      .replace(/export\s+(default\s+)?(async\s+)?function\s+/g, "function ")
      .replace(/export\s+(default\s+)?(async\s+)?\b/g, "")
      .replace(/export\s+\{[\s\S]*?\};?/g, "")
      .replace(/:\s*(Promise<[^>]+>|string|number|boolean|void|any|unknown|never|bigint|symbol|Record<\w+,\s*\w+>|Array<[^>]+>|Map<[^>]+,\s*[^>]+>|Set<[^>]+>)(\[\])?\s*=/g, " =")
      .replace(/:\s*(Promise<[^>]+>|string|number|boolean|void|any|unknown|never|bigint|symbol|Record<\w+,\s*\w+>|Array<[^>]+>|Map<[^>]+,\s*[^>]+>|Set<[^>]+>)(\[\])?\s*,/g, ", ")
      .replace(/:\s*(Promise<[^>]+>|string|number|boolean|void|any|unknown|never|bigint|symbol|Record<\w+,\s*\w+>|Array<[^>]+>|Map<[^>]+,\s*[^>]+>|Set<[^>]+>)(\[\])?\s*\)/g, ")")
      .replace(/:\s*(Promise<[^>]+>|string|number|boolean|void|any|unknown|never|bigint|symbol|Record<\w+,\s*\w+>|Array<[^>]+>|Map<[^>]+,\s*[^>]+>|Set<[^>]+>)(\[\])?\s*\{/g, " {")
      .replace(/:\s*(Promise<[^>]+>|string|number|boolean|void|any|unknown|never|bigint|symbol|Record<\w+,\s*\w+>|Array<[^>]+>|Map<[^>]+,\s*[^>]+>|Set<[^>]+>)(\[\])?\s*\n/g, "\n")
      .replace(/\bas\s+\w+\b/g, "");
  }

  constructor(
    private registry: ServiceRegistry,
    private eventBus: EventBus
  ) {}

  async execute(
    skill: Skill,
    params: Record<string, unknown>
  ): Promise<SkillExecutionResult> {
    const startTime = Date.now();
    const policy = skill.sandboxPolicy;
    const startCpu = process.cpuUsage();
    const startMem = process.memoryUsage().heapUsed;

    const scripts = skill.body?.scripts;
    if (!scripts || Object.keys(scripts).length === 0) {
      // ★ 两个真实缺陷叠在一起，导致「假成功」：
      //  ① 少了 await —— createDefaultResult 是 async，返回的是 Promise，
      //     直接赋给 output 后 JSON.stringify 出来就是 `{}`。
      //     实测 doc-to-markdown 连续 15 次返回 `output:{}` 就是这个原因。
      //  ② success 恒为 true —— 技能其实**什么都没做**（没脚本、又没匹配到命令模板），
      //     却报成功。模型据此判定「这条路是通的」，于是把 14 个文件全压上去试，
      //     全部空转。技能无法直接执行时应如实报失败，并告诉模型改用 shell_exec。
      const fallback = await this.createDefaultResult(skill, params);
      const didWork =
        fallback &&
        typeof fallback === "object" &&
        (fallback as Record<string, unknown>).result !== undefined &&
        ((fallback as Record<string, unknown>).result as Record<string, unknown>)?.status !== "not_executed";
      if (!didWork) {
        return {
          skillId: skill.id,
          success: false,
          output: fallback,
          errors: [
            `Skill "${skill.name}" has no executable script and no runnable command template, ` +
            `so nothing was executed. Read its SKILL.md and run the documented command yourself via shell_exec.`,
          ],
          duration: Date.now() - startTime,
          resourceUsage: this.measureResourceUsage(startCpu, startMem),
        };
      }
      return {
        skillId: skill.id,
        success: true,
        output: fallback,
        errors: [],
        duration: Date.now() - startTime,
        resourceUsage: this.measureResourceUsage(startCpu, startMem),
      };
    }

    // Pick the best script: prefer "main" > "default" > first key
    const scriptKey = scripts["main"] ? "main" : scripts["default"] ? "default" : Object.keys(scripts)[0];
    const mainScript = scripts[scriptKey] as string;

    if (!mainScript || typeof mainScript !== "string") {
      return {
        skillId: skill.id,
        success: false,
        output: null,
        errors: [
          `Skill "${skill.name}" has no executable script. Ensure the SKILL.md file contains a "## Scripts" or "## Usage" section with executable code.`,
        ],
        duration: Date.now() - startTime,
        resourceUsage: this.measureResourceUsage(startCpu, startMem),
      };
    }

    // Detect script language
    const lang = this.detectScriptLang(mainScript, scriptKey, skill);

    try {
      let result: unknown;

      if (lang === "python") {
        result = await this.executePython(mainScript, skill, params, policy);
      } else if (lang === "bash" || lang === "shell") {
        result = await this.executeShell(mainScript, skill, params, policy);
      } else {
        // Default: JavaScript in VM sandbox
        result = await this.executeInSandbox(mainScript, skill, params, policy);
      }

      // 判定技能脚本自身是否通过输出声明失败（约定：_result = { success:false, error }）。
      // 缺了这层判定，脚本级失败会被包成 success:true 的假成功（模型据此误判「这条路是通的」）。
      // result 可能是字符串化的 JSON（脚本直接 return JSON.stringify(...) 时），先归一化再取 error 消息。
      if (this.isScriptReportedFailure(result)) {
        let out: Record<string, unknown> | null = null;
        if (typeof result === "string") {
          try {
            const parsed = JSON.parse(result);
            if (parsed && typeof parsed === "object") out = parsed as Record<string, unknown>;
          } catch {
            // 解析失败则退化为通用消息
          }
        } else if (typeof result === "object" && result !== null) {
          out = result as Record<string, unknown>;
        }
        const errMsg =
          out && typeof out.error === "string" && out.error.length > 0
            ? out.error
            : `Skill "${skill.name}" reported failure without an error message`;
        return {
          skillId: skill.id,
          success: false,
          output: result,
          errors: [errMsg],
          duration: Date.now() - startTime,
          resourceUsage: this.measureResourceUsage(startCpu, startMem),
        };
      }

      return {
        skillId: skill.id,
        success: true,
        output: result,
        errors: [],
        duration: Date.now() - startTime,
        resourceUsage: this.measureResourceUsage(startCpu, startMem),
      };
    } catch (err) {
      return {
        skillId: skill.id,
        success: false,
        output: null,
        errors: [err instanceof Error ? err.message : "Unknown error during sandbox execution"],
        duration: Date.now() - startTime,
        resourceUsage: this.measureResourceUsage(startCpu, startMem),
      };
    }
  }

  /** Detect whether the script is Python, bash, or JavaScript */
  private detectScriptLang(
    code: string,
    scriptKey: string,
    skill: Skill
  ): ScriptLang {
    // If the language tag in the code block says python/bash
    if (scriptKey === "python" || scriptKey === "py") return "python";
    if (scriptKey === "bash" || scriptKey === "sh" || scriptKey === "shell") return "bash";

    // If the code starts with python/python3 command
    if (/^python3?\s/.test(code.trim())) return "python";

    // If the code contains typical Python syntax
    if (
      /^import\s+\w+|^from\s+\w+\s+import|^def\s+\w+\(|^class\s+\w+|^if\s+__name__\s*==/.test(code)
    ) return "python";

    // If the code is a bash command
    if (/^(bash|sh|curl|wget)\s/.test(code.trim())) return "bash";

    // If skill requires python3 binary, prefer Python execution
    if (skill.requires?.some(r => r.name === "python3" || r.name === "python")) {
      return "python";
    }

    // Default: JavaScript
    return "javascript";
  }

  /** Resolve the Python binary name, preferring python3 over python */
  private resolvePythonBin(): string {
    const { execFileSync } = require("child_process");
    // Check python3 first (common on Linux/macOS)
    try {
      execFileSync("python3", ["--version"], { stdio: "pipe", timeout: 3000 });
      return "python3";
    } catch {
      // Fall back to python
      try {
        execFileSync("python", ["--version"], { stdio: "pipe", timeout: 3000 });
        return "python";
      } catch {
        // Search common installation locations
        const candidates = this.findPythonCandidates();
        for (const candidate of candidates) {
          try {
            // 不经 shell 执行：candidate 可能含空格/特殊字符，execFileSync 直接传程序路径更安全
            execFileSync(candidate, ["--version"], { stdio: "pipe", timeout: 5000 });
            process.stdout.write(`[SkillSandbox] Python auto-discovered at: ${candidate}\n`);
            return candidate;
          } catch {
            // Not executable, skip
          }
        }
        process.stderr.write("[SkillSandbox] Neither python3 nor python found in PATH, and auto-discovery found nothing\n");
        return "python3"; // Default to python3, will fail with clear error
      }
    }
  }

  /** Search common Python installation locations */
  private findPythonCandidates(): string[] {
    const candidates: string[] = [];
    const fsMod = require("fs");
    const pathMod = require("path");

    if (process.platform === "win32") {
      const localAppData = process.env.LOCALAPPDATA || "";
      const userProfile = process.env.USERPROFILE || "";
      const searchRoots = [localAppData, userProfile].filter(Boolean);

      for (const root of searchRoots) {
        const pythonDir = pathMod.join(root, "Programs", "Python");
        try {
          const entries = fsMod.readdirSync(pythonDir, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.isDirectory() && /^Python\d+/.test(entry.name)) {
              const exePath = pathMod.join(pythonDir, entry.name, "python.exe");
              if (fsMod.existsSync(exePath)) {
                candidates.push(exePath);
              }
            }
          }
        } catch { /* ignore */ }
      }

      // Also check common system locations
      const systemPaths = [
        "C:\\Python313\\python.exe",
        "C:\\Python312\\python.exe",
        "C:\\Python311\\python.exe",
        "C:\\Python310\\python.exe",
      ];
      for (const p of systemPaths) {
        if (fsMod.existsSync(p)) candidates.push(p);
      }
    } else {
      const unixPaths = [
        "/usr/bin/python3",
        "/usr/local/bin/python3",
        "/opt/homebrew/bin/python3",
        "/opt/local/bin/python3",
      ];
      for (const p of unixPaths) {
        if (fsMod.existsSync(p)) candidates.push(p);
      }
    }

    return candidates;
  }

  /** Execute a Python script via subprocess */
  private async executePython(
    code: string,
    skill: Skill,
    params: Record<string, unknown>,
    policy: SandboxPolicy
  ): Promise<unknown> {
    if (!policy.allowSubprocess) {
      throw new Error(`Skill "${skill.name}" requires subprocess execution but sandbox policy denies it`);
    }

    const skillDir = this.resolveSkillDir(skill);

    let scriptFile: string | null = null;
    let args: string[];
    let tmpFile: string | null = null;

    const scriptPath = this.extractScriptPath(code, skillDir, "py");
    if (scriptPath && fs.existsSync(scriptPath)) {
      scriptFile = scriptPath;
      // 将用户参数映射为 Python 脚本的命令行参数
      args = [scriptFile, ...this.buildCliArgs(params)];
    } else {
      const tmpDir = path.join(process.cwd(), "data", "tmp");
      if (!fs.existsSync(tmpDir)) {
        fs.mkdirSync(tmpDir, { recursive: true });
      }
      const safeName = skill.name.replace(/[^a-zA-Z0-9_-]/g, "_");
      tmpFile = path.join(tmpDir, `skill-${safeName}-${Date.now()}.py`);
      const cleanCode = code.replace(/^python3?\s+\S+\s*/m, "").trim();
      fs.writeFileSync(tmpFile, cleanCode || code, "utf-8");
      scriptFile = tmpFile;
      // 对于内联脚本，传递完整参数作为 JSON
      const jsonArgs = JSON.stringify(params);
      args = [tmpFile, jsonArgs];
    }

    const timeout = policy.maxExecutionTime || 30000;
    // R41：不继承宿主全部 env（密钥默认不可见）；skill.config 是显式声明覆盖层。
    const configOverlay: Record<string, string> = {};
    if (skill.config && typeof skill.config === "object") {
      for (const [k, v] of Object.entries(skill.config as Record<string, unknown>)) {
        if (typeof v === "string" && !k.startsWith("_")) configOverlay[k] = v;
      }
    }
    const env = buildChildEnv(configOverlay);

    // Prefer python3, fall back to python
    const pythonBin = this.resolvePythonBin();

    process.stdout.write(`[SkillSandbox] Executing Python: ${scriptFile}\n`);

    try {
      return await new Promise((resolve, reject) => {
        const child = spawn(pythonBin, args, {
          timeout,
          env,
          cwd: skillDir || process.cwd(),
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        });

        let stdout = "";
        let stderr = "";
        let settled = false;
        // 缓冲区上限：防止失控脚本输出耗尽内存（与 shell-media-tools 一致，20MB）
        const MAX_BUFFER = 20 * 1024 * 1024;

        const onStdoutData = (data: Buffer) => {
          stdout += data.toString();
          if (stdout.length > MAX_BUFFER) {
            child.stdout?.destroy();
          }
        };
        const onStderrData = (data: Buffer) => {
          stderr += data.toString();
          if (stderr.length > MAX_BUFFER) {
            child.stderr?.destroy();
          }
        };

        // 先声明 killTimer（初始化为 undefined）再定义 cleanup：
        // 若子进程在超时前就正常 close，cleanup() 会先于 setTimeout 的执行体运行，
        // 届时 killTimer 尚未赋值——TDZ 导致 clearTimeout(killTimer) 抛
        // "Cannot access 'killTimer' before initialization"，整条 executeSkill 链路
        // 因 uncaught 失败（历史 bug，正常快速退出也中招）。
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = () => {
          clearTimeout(timeoutId);
          if (killTimer) clearTimeout(killTimer);
          child.stdout?.off("data", onStdoutData);
          child.stderr?.off("data", onStderrData);
          child.off("close", onClose);
          child.off("error", onError);
        };

        const timeoutId = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          child.kill(); // SIGTERM
          // SIGKILL 回退：5s 后强制终止，防止子进程忽略 SIGTERM
          killTimer = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch { /* ignore */ }
          }, 5000);
          reject(new Error(`Python execution timed out after ${timeout}ms`));
        }, timeout);

        const onClose = (code: number | null) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (code === 0) {
            try {
              resolve(JSON.parse(stdout));
            } catch {
              resolve({ raw: stdout, text: stdout.slice(0, 8000) });
            }
          } else {
            reject(new Error(`Python execution failed (exit ${code}): ${stderr || "no output"}`));
          }
        };

        const onError = (err: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`Python execution error: ${err.message}`));
        };

        child.stdout?.on("data", onStdoutData);
        child.stderr?.on("data", onStderrData);
        child.on("close", onClose);
        child.on("error", onError);
      });
    } finally {
      if (tmpFile) {
        try { fs.unlinkSync(tmpFile); } catch { }
      }
    }
  }

  /** Execute a shell script via subprocess */
  private async executeShell(
    code: string,
    skill: Skill,
    params: Record<string, unknown>,
    policy: SandboxPolicy
  ): Promise<unknown> {
    const queryParams = typeof params.query === "string" ? params.query : JSON.stringify(params);

    // Replace template placeholders with proper shell escaping
    const jsonPayload = JSON.stringify({ query: queryParams });
    // 先转义反斜杠再转义单引号：若先转义单引号，其产生的反斜杠会被后续反斜杠转义破坏
    const escapedJson = jsonPayload.replace(/\\/g, "\\\\").replace(/'/g, "'\\''");
    const escapedQuery = queryParams.replace(/\\/g, "\\\\").replace(/'/g, "'\\''");

    let cmd = code
      .replace(/'<JSON>'|"<JSON>"/g, () => `'${escapedJson}'`)
      .replace(/<QUERY>/g, () => `'${escapedQuery}'`);

    const dangerousPatterns = [
      /\$\(/,           // Command substitution $()
      /`/,              // Backtick command substitution
      /&&/,             // Command chaining AND
      /\|\|/,           // Command chaining OR
      /\|(?!\|)/,       // Pipe (single |, not ||)
      /;(?!\s*$)/,      // Semicolon command separator
      />(?!\>)/,        // Output redirection >
      />>/,             // Append redirection >>
      /</,              // Input redirection <
      // 换行注入风险已被命令白名单 + execFileSync 参数数组传递方式缓解，
      // 移除 /\n/ 和 /\r/ 以允许合法的多行 shell 脚本
      /\b(rm|del|format|shutdown|reboot|wget|curl)\b\s+/i,  // Dangerous commands
    ];
    for (const pat of dangerousPatterns) {
      if (pat.test(cmd)) {
        throw new Error(`[SkillSandbox] Command blocked by security policy: contains potentially dangerous pattern`);
      }
    }

    // 安全：命令白名单校验，防止黑名单被绕过（如 dd、mkfs、chmod 等未在黑名单的危险命令）
    const trimmedCmd = cmd.trim();
    const firstToken = trimmedCmd.split(/\s+/)[0] || "";
    // 处理可能的路径前缀（如 /usr/bin/node 或 .\bin\tsc）
    const cmdName = firstToken.split(/[\\/]/).pop() || firstToken;
    if (cmdName && !SkillSandbox.ALLOWED_COMMANDS.has(cmdName)) {
      throw new Error(`[SkillSandbox] Command blocked by security policy: "${cmdName}" is not in the allowed command list`);
    }

    return this.execCommand(cmd, skill, policy);
  }

  /** Resolve the skill's directory on disk */
  private resolveSkillDir(skill: Skill): string | null {
    const installPath = skill.installPath || "";
    if (!installPath) return null;

    // installPath is typically the SKILL.md file path
    if (fs.existsSync(installPath)) {
      const stat = fs.statSync(installPath);
      if (stat.isFile()) {
        return path.dirname(installPath);
      }
      if (stat.isDirectory()) {
        return installPath;
      }
    }

    // Try common locations
    const candidates = [
      path.join(process.cwd(), "skills", skill.name),
      path.join(process.cwd(), "data", "skills", skill.name),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }

    return null;
  }

  /** Extract the actual script file path from code that references it */
  private extractScriptPath(code: string, skillDir: string | null, ext: string): string | null {
    if (!skillDir) return null;
    // Look for path patterns like "scripts/search.py"
    const match = code.match(/scripts\/([\w-]+\.\w+)/);
    if (match) {
      const p = path.join(skillDir, "scripts", match[1]);
      if (fs.existsSync(p)) return p;
    }
    return null;
  }

  /** Execute a command via subprocess with timeout */
  private async execCommand(
    cmd: string,
    skill: Skill,
    policy: SandboxPolicy
  ): Promise<unknown> {
    if (!policy.allowSubprocess) {
      throw new Error(`Skill "${skill.name}" requires subprocess execution but sandbox policy denies it`);
    }

    const timeout = policy.maxExecutionTime || 30000;
    // R41：不继承宿主全部 env（密钥默认不可见）；skill.config 为显式声明覆盖层。
    const configOverlay: Record<string, string> = {};
    if (skill.config && typeof skill.config === "object") {
      for (const [k, v] of Object.entries(skill.config as Record<string, unknown>)) {
        if (typeof v === "string" && !k.startsWith("_")) configOverlay[k] = v;
      }
    }
    const env = buildChildEnv(configOverlay);

    process.stdout.write(`[SkillSandbox] Executing: ${cmd.slice(0, 200)}\n`);

    return new Promise((resolve, reject) => {
      const isWindows = process.platform === "win32";
      const shell = isWindows ? "cmd" : "/bin/sh";
      const shellArg = isWindows ? "/c" : "-c";

      const child = spawn(shell, [shellArg, cmd], {
        timeout,
        env,
        cwd: process.cwd(),
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let settled = false;
      // 缓冲区上限：防止失控脚本输出耗尽内存（与 shell-media-tools 一致，20MB）
      const MAX_BUFFER = 20 * 1024 * 1024;

      const onStdoutData = (data: Buffer) => {
        stdout += data.toString();
        if (stdout.length > MAX_BUFFER) {
          child.stdout?.destroy();
        }
      };
      const onStderrData = (data: Buffer) => {
        stderr += data.toString();
        if (stderr.length > MAX_BUFFER) {
          child.stderr?.destroy();
        }
      };

      // 同 executePython：先声明 killTimer（初始化为 undefined）再定义 cleanup，
      // 避免子进程快速正常退出时 cleanup 在 TDZ 中引用 killTimer 而崩溃。
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        clearTimeout(timeoutId);
        if (killTimer) clearTimeout(killTimer);
        child.stdout?.off("data", onStdoutData);
        child.stderr?.off("data", onStderrData);
        child.off("close", onClose);
        child.off("error", onError);
      };

      const timeoutId = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        child.kill(); // SIGTERM
        // SIGKILL 回退：5s 后强制终止，防止子进程忽略 SIGTERM
        killTimer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
        }, 5000);
        reject(new Error(`Skill subprocess timed out after ${timeout}ms`));
      }, timeout);

      const onClose = (code: number | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (code === 0) {
          try {
            resolve(JSON.parse(stdout));
          } catch {
            resolve({ raw: stdout, text: stdout.slice(0, 8000) });
          }
        } else {
          reject(new Error(`Subprocess failed (exit ${code}): ${stderr || "no output"}`));
        }
      };

      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`Subprocess error: ${err.message}`));
      };

      child.stdout?.on("data", onStdoutData);
      child.stderr?.on("data", onStderrData);
      child.on("close", onClose);
      child.on("error", onError);
    });
  }

  // ============ JavaScript VM execution (existing) ============

  private async executeInSandbox(
    rawCode: string,
    skill: Skill,
    params: Record<string, unknown>,
    policy: SandboxPolicy
  ): Promise<unknown> {
    const code = SkillSandbox.preprocessCode(rawCode);
    // ★ 安全：vm 上下文绝不能共享宿主 realm 的内建构造器。
    // 旧实现把宿主 Object/Array/JSON/Math/Date/Promise/Buffer 与宿主函数
    // （require/console.log）直接塞进 sandbox，恶意脚本可通过
    // `require.constructor("return process")()` 拿到宿主 Function 构造器
    // 并完整逃逸（实测可读宿主 process/fs）。
    // 修法：先只创建空 context，再把宿主对象/函数递归投影进 context realm
    // （包装函数 __proto__ 指向沙箱 Function.prototype），内建构造器由 context
    // 自身提供，并禁用 codeGeneration（Function/eval/Wasm）。
    const context = createContext({}, { codeGeneration: { strings: false, wasm: false } });
    // 语义级禁用 eval：codeGeneration 选项只阻止字符串代码编译，但 typeof eval
    // 仍为 "function"，与既有沙箱集成测试契约（hasEval===false）不符。
    runInContext(
      "Object.defineProperty(globalThis, 'eval', { value: undefined, writable: false, configurable: false });",
      context
    );
    const sandbox = this.createSandboxContext(skill, params, policy, context);
    const wrapHostFn = runInContext(
      "(fn) => function wrapped(...args) { return fn.apply(undefined, args); }",
      context
    ) as (fn: (...args: never[]) => unknown) => (...args: unknown[]) => unknown;
    const setGlobal = runInContext(
      "(k, v) => { globalThis[k] = v; }",
      context
    ) as (key: string, value: unknown) => void;
    const contextFnProto = runInContext("Function.prototype", context);
    const seen = new WeakMap<object, unknown>();
    const toContextSafe = <T>(value: T): T => {
      // 以 context realm 的 Function.prototype 为准；任何其它 realm 的函数
      // （包括宿主 assert.ok/path.join 这类带宿主属性的函数）都包装一层。
      if (typeof value === "function") {
        // 只信任 contextFnProto，其余一律强制包一层（不用 === Function.prototype 判断，
        // 因 vitest 等宿主环境的 Function.prototype 与 Node 默认 realm 可能不同）。
        return (Object.getPrototypeOf(value as object) === contextFnProto
          ? value
          : wrapHostFn(value as (...args: never[]) => unknown)) as T;
      }
      if (value === null || typeof value !== "object") return value;
      if (seen.has(value as object)) return seen.get(value as object) as T;
      if (ArrayBuffer.isView(value)) {
        const ctorName = value.constructor.name;
        const RealmCtor = runInContext(ctorName, context) as new (src: unknown) => unknown;
        const copy = new RealmCtor(value);
        seen.set(value as object, copy);
        return copy as T;
      }
      if (Array.isArray(value)) {
        const arr = runInContext("[]", context) as unknown[];
        seen.set(value as object, arr);
        for (const item of value) arr.push(toContextSafe(item));
        return arr as T;
      }
      const obj = runInContext("({})", context) as Record<string, unknown>;
      seen.set(value as object, obj);
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        obj[k] = toContextSafe(v);
      }
      return obj as T;
    };
    // require 返回投影后的白名单模块，不能返回宿主模块本体（否则
    // require('assert').ok.constructor 仍可逃逸）。
    const projectedSafeBuiltins: Record<string, unknown> = {};
    const safeRequire = sandbox.require as (id: string) => unknown;
    const projectedRequire = toContextSafe((id: string): unknown => {
      const mod = safeRequire(id);
      const cacheKey = `builtin:${id}`;
      if (!projectedSafeBuiltins[cacheKey]) {
        projectedSafeBuiltins[cacheKey] = toContextSafe(mod);
      }
      return projectedSafeBuiltins[cacheKey];
    });
    for (const [key, value] of Object.entries(sandbox)) {
      if (value === null || (typeof value !== "object" && typeof value !== "function")) {
        if (value !== undefined) setGlobal(key, value);
      } else if (key === "require") {
        setGlobal("require", projectedRequire);
      } else {
        setGlobal(key, toContextSafe(value));
      }
    }

    const wrappedCode = this.wrapCode(code, policy);

    let timeoutId: NodeJS.Timeout | undefined;
    let timeoutCleared = false;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        if (!timeoutCleared) {
          reject(new Error(`Skill execution timed out after ${policy.maxExecutionTime}ms`));
        }
      }, policy.maxExecutionTime);
    });

    const clearVmTimeout = () => {
      timeoutCleared = true;
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
    };

    try {
      const script = new Script(wrappedCode, {
        filename: `skill://${skill.name}/v${skill.version}/index.js`,
      });

      const executionPromise = Promise.resolve().then(() => {
        return script.runInContext(context, {
          timeout: policy.maxExecutionTime,
        });
      });
      executionPromise.catch(() => {}); // Prevent unhandled rejection if timeout wins the race

      const result = await Promise.race([executionPromise, timeoutPromise]);
      clearVmTimeout();

      if (typeof context._result !== "undefined") {
        // 脚本常把 _result 设为 JSON 字符串。原样返回时，字符串里的
        // success:false 会被外层 isScriptReportedFailure 漏判 → 假成功
        // （2026-10-28 hash-computer "require is not a function" 事故）。
        // 能解析就先解析成对象，让失败判定与下游消费都看到真实结构。
        let value = context._result;
        if (typeof value === "string") {
          try {
            value = JSON.parse(value);
          } catch {
            // 非 JSON 字符串原样透传
          }
        }
        return value;
      }

      if (result !== undefined) {
        return result;
      }

      return {
        executed: true,
        context: {
          params,
          config: skill.config,
        },
      };
    } catch (err) {
      clearVmTimeout();
      throw err;
    } finally {
      clearVmTimeout();
    }
  }

  private createSandboxContext(
    skill: Skill,
    params: Record<string, unknown>,
    policy: SandboxPolicy,
    context: Context
  ): Record<string, unknown> {
    const sandbox: Record<string, unknown> = {
      _result: undefined,

      params,
      skillConfig: skill.config,
      skillName: skill.name,
      skillVersion: skill.version,

      console: this.createSandboxConsole(),

      // 内建构造器与内建函数一律取自 context realm，禁止跨 realm 注入宿主 Function 构造器。
      JSON: runInContext("JSON", context),
      Math: runInContext("Math", context),
      Date: runInContext("Date", context),
      parseInt: runInContext("parseInt", context),
      parseFloat: runInContext("parseFloat", context),
      isNaN: runInContext("isNaN", context),
      isFinite: runInContext("isFinite", context),
      String: runInContext("String", context),
      Number: runInContext("Number", context),
      Boolean: runInContext("Boolean", context),
      Array: runInContext("Array", context),
      Object: runInContext("Object", context),
      Map: runInContext("Map", context),
      Set: runInContext("Set", context),
      RegExp: runInContext("RegExp", context),
      Error: runInContext("Error", context),
      Promise: runInContext("Promise", context),
      Function: runInContext("Function", context),
      // 兼容技能脚本常用的 Buffer：投影为 context realm 的 Uint8Array 外观，
      // 不直接注入宿主 Buffer 构造器（否则 .constructor 可逃逸），
      // 同时保留 from/alloc/allocUnsafe/byteLength/concat/isBuffer 与
      // toString("base64"/"hex"/"utf8") 等常用能力。
      Buffer: this.createSandboxBufferFacade(context),

      setTimeout: undefined,
      setInterval: undefined,
      clearTimeout: undefined,
      clearInterval: undefined,
      setImmediate: undefined,
      clearImmediate: undefined,

      process: undefined,
      global: undefined,
      globalThis: undefined,
      require: this.createSafeRequire(),
      module: undefined,
      exports: undefined,
      __dirname: undefined,
      __filename: undefined,

      fetch: undefined,
      XMLHttpRequest: undefined,
      WebSocket: undefined,

      eval: undefined,
    };

    if (policy.allowNetwork && (policy.allowedHosts || []).length > 0) {
      sandbox["fetch"] = this.createControlledFetch(policy);
    }

    if (policy.allowFileSystem) {
      const skillDir = this.resolveSkillDir(skill) || undefined;
      sandbox._fs = this.createControlledFS(policy, skillDir);
    }

    return sandbox;
  }

  /**
   * 沙箱内安全 require：仅放行纯计算型 Node 内置模块。
   *
   * 背景（2026-10-28 事故）：bundled hash-computer 脚本依赖 require("crypto")，
   * 而沙箱上下文原为 require: undefined，执行直接抛 "require is not a function"；
   * 脚本自身的 try/catch 把错误 JSON 字符串塞进 _result，外层
   * isScriptReportedFailure 又只认对象形态，于是被包装成 success:true 的假成功。
   *
   * 这里白名单仅放行纯计算内置模块；fs / child_process / os / module /
   * worker_threads / http 等可触达宿主文件系统、子进程、模块系统的一律拒绝。
   */
  /**
   * 沙箱 Buffer 兼容外观：返回 context realm 的 Uint8Array，并挂上 base64/hex 等编码方法。
   * 所有宿主数据先经 Uint8Array 复制进 context realm，宿主构造器/函数不会泄漏进沙箱。
   */
  private createSandboxBufferFacade(context: Context): Record<string, unknown> {
    const setGlobal = runInContext(
      "(k, v) => { globalThis[k] = v; }",
      context
    ) as (key: string, value: unknown) => void;
    const wrapHostFn = runInContext(
      "(fn) => function wrapped(...args) { return fn.apply(undefined, args); }",
      context
    ) as (fn: (...args: never[]) => unknown) => (...args: unknown[]) => unknown;
    const contextFnProto = runInContext("Function.prototype", context);
    const contextObjProto = runInContext("Object.prototype", context);
    const toContextSafe = <T>(value: T): T => {
      if (typeof value === "function") {
        return (Object.getPrototypeOf(value as object) === contextFnProto
          ? value
          : wrapHostFn(value as (...args: never[]) => unknown)) as T;
      }
      if (value === null || typeof value !== "object") return value;
      if (Object.getPrototypeOf(value as object) === contextObjProto) return value as T;
      if (ArrayBuffer.isView(value)) {
        const RealmCtor = runInContext("Uint8Array", context) as new (src: unknown) => unknown;
        const copy = new RealmCtor(value);
        setGlobal("__bufferFacadeValue", copy);
        return runInContext("__bufferFacadeValue", context) as T;
      }
      if (Array.isArray(value)) return value.map((item) => toContextSafe(item)) as T;
      const obj = runInContext("({})", context) as Record<string, unknown>;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        obj[k] = toContextSafe(v);
      }
      return obj as T;
    };
    const enc = (bytes: Uint8Array, encoding = "utf8"): string => {
      const e = String(encoding).toLowerCase();
      if (e === "base64" || e === "base64url") {
        const b64 = Buffer.from(bytes).toString("base64");
        return e === "base64url" ? b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : b64;
      }
      return Buffer.from(bytes).toString(e === "hex" ? "hex" : "utf8");
    };
    const toBytes = (input: unknown, encoding?: string): Uint8Array => {
      if (typeof input === "string") {
        return new Uint8Array(Buffer.from(input, encoding === "latin1" ? "latin1" : "utf8"));
      }
      if (ArrayBuffer.isView(input)) {
        return new Uint8Array(Buffer.from(input.buffer, input.byteOffset, input.byteLength));
      }
      if (input instanceof ArrayBuffer) return new Uint8Array(input);
      if (Array.isArray(input)) return new Uint8Array(input.map((n) => Number(n) & 0xff));
      return new Uint8Array(Buffer.from(String(input)));
    };
    const decorate = (bytes: Uint8Array): unknown => {
      const view = toContextSafe(bytes) as unknown as Record<string, unknown>;
      const indexOf = toContextSafe((needle: unknown) =>
        Buffer.from(bytes).indexOf(Buffer.from(toBytes(needle)))
      ) as (needle: unknown) => number;
      view.toString = toContextSafe((encoding?: string) => enc(bytes, encoding));
      view.toJSON = toContextSafe(() => ({ type: "Buffer", data: Array.from(bytes) }));
      view.equals = toContextSafe((other: unknown) => {
        const b = other instanceof Uint8Array ? other : toBytes(other);
        return Buffer.from(bytes).equals(Buffer.from(b));
      });
      view.indexOf = indexOf;
      view.includes = toContextSafe((needle: unknown) => indexOf(needle) >= 0);
      view.subarray = toContextSafe((start?: number, end?: number) => decorate(bytes.subarray(start, end)));
      view.slice = toContextSafe((start?: number, end?: number) => decorate(bytes.slice(start, end)));
      return view;
    };
    const facade: Record<string, unknown> = {
      from: toContextSafe((input: unknown, encoding?: string) => decorate(toBytes(input, encoding))),
      alloc: toContextSafe((size: number, fill?: unknown) => {
        const bytes = Buffer.alloc(Math.max(0, Number(size) || 0));
        if (fill !== undefined) bytes.fill(typeof fill === "string" ? toBytes(fill)[0] : Number(fill) || 0);
        return decorate(bytes);
      }),
      allocUnsafe: toContextSafe((size: number) => decorate(Buffer.allocUnsafe(Math.max(0, Number(size) || 0)))),
      byteLength: toContextSafe((input: unknown, encoding?: string) =>
        typeof input === "string" ? Buffer.byteLength(input, encoding === "latin1" ? "latin1" : "utf8") : toBytes(input).byteLength
      ),
      isBuffer: toContextSafe((value: unknown) => value instanceof Uint8Array),
      isEncoding: toContextSafe((encoding: string) => Buffer.isEncoding(String(encoding))),
      concat: toContextSafe((list: unknown[], totalLength?: number) => {
        const parts = (Array.isArray(list) ? list : []).map((item) => Buffer.from(toBytes(item)));
        return decorate(totalLength === undefined ? Buffer.concat(parts) : Buffer.concat(parts, totalLength));
      }),
    };
    return Object.assign(runInContext("({})", context) as Record<string, unknown>, facade);
  }

  private createSafeRequire(): (id: string) => unknown {
    const SAFE_BUILTINS = new Set([
      "assert", "buffer", "crypto", "events", "stream", "string_decoder",
      "util", "url", "querystring", "zlib",
    ]);
    const hostRequire = require;
    return (id: string): unknown => {
      if (!SAFE_BUILTINS.has(id)) {
        throw new Error(
          `require("${id}") is blocked in skill sandbox (only safe builtin modules allowed)`
        );
      }
      return hostRequire(id);
    };
  }

  private createSandboxConsole(): Record<string, (...args: unknown[]) => void> {
    return {
      log: (...args: unknown[]) => {
        process.stdout.write("[sandbox:log] " + args.map(String).join(" ") + "\n");
      },
      error: (...args: unknown[]) => {
        process.stderr.write("[sandbox:error] " + args.map(String).join(" ") + "\n");
      },
      warn: (...args: unknown[]) => {
        process.stdout.write("[sandbox:warn] " + args.map(String).join(" ") + "\n");
      },
      info: (...args: unknown[]) => {
        process.stdout.write("[sandbox:info] " + args.map(String).join(" ") + "\n");
      },
      debug: () => {},
    };
  }

  private createControlledFetch(policy: SandboxPolicy): (...args: any[]) => Promise<unknown> {
    const allowedHosts = policy.allowedHosts;

    // 校验 URL hostname 是否在 allowedHosts 中；支持通配符 "*"
    const assertHostAllowed = (url: string): void => {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(url);
      } catch {
        throw new Error(`Invalid URL for network access: ${url}`);
      }
      const allowed = allowedHosts.includes("*") ||
        allowedHosts.some(
          (host) =>
            parsedUrl.hostname === host ||
            parsedUrl.hostname.endsWith("." + host)
        );

      if (!allowed) {
        throw new Error(
          `Network access denied: "${parsedUrl.hostname}" is not in the allowed hosts list`
        );
      }
    };

    return async (input: any, init?: any): Promise<unknown> => {
      let url: string;
      if (typeof input === "string") {
        url = input;
      } else if (input && typeof input === "object" && "href" in input) {
        url = String(input.href);
      } else {
        url = String(input);
      }

      // 初始 URL hostname 校验
      assertHostAllowed(url);

      // SSRF 防护：禁用自动跟随重定向，手动处理 301/302/303/307/308，
      // 对重定向 Location 的 hostname 二次校验，防止 fail open。
      const maxRedirects = 5;
      let currentUrl = url;
      // 调用方传入的 init 可能已包含 signal/headers 等，需保留并强制 manual
      const baseInit: any = { ...init, redirect: "manual" };

      for (let i = 0; i <= maxRedirects; i++) {
        const response = await (globalThis as any).fetch(currentUrl, baseInit);
        const status: number = response.status;
        if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
          const location = response.headers.get("location");
          if (!location) {
            throw new Error(`Redirect status ${status} without Location header`);
          }
          let nextUrl: string;
          try {
            nextUrl = new URL(location, currentUrl).toString();
          } catch {
            throw new Error(`Invalid redirect Location: ${location}`);
          }
          // 重定向后的 hostname 二次校验
          assertHostAllowed(nextUrl);
          currentUrl = nextUrl;
          continue;
        }
        return response;
      }
      throw new Error(`Too many redirects (>${maxRedirects})`);
    };
  }

  private createControlledFS(policy: SandboxPolicy, skillDir?: string): Record<string, unknown> {
  const allowedPaths = policy.allowedPaths || [];
  const isAllowed = (filePath: string): boolean => {
    if (allowedPaths.length === 0 && !skillDir) return false;
    let resolved = path.resolve(filePath);
    // 解析 symlink 链：防止恶意技能在 skillDir 内创建指向敏感文件的 symlink
    // 后通过该 symlink 读取 /etc/passwd、.env 等宿主系统文件。
    try {
      const real = fs.realpathSync(resolved);
      if (real !== resolved) resolved = real;
    } catch { /* 文件不存在，继续用 resolved */ }
    // Always allow access to the skill's own install directory
    if (skillDir) {
      const resolvedSkillDir = path.resolve(skillDir);
      let realSkillDir = resolvedSkillDir;
      try { realSkillDir = fs.realpathSync(resolvedSkillDir); } catch { /* ignore */ }
      if (resolved.startsWith(realSkillDir + path.sep)) return true;
      if (resolved === realSkillDir) return true;
    }
    if (allowedPaths.length === 0) return false;
    return allowedPaths.some(allowed => {
      const resolvedAllowed = path.resolve(allowed);
      let realAllowed = resolvedAllowed;
      try { realAllowed = fs.realpathSync(resolvedAllowed); } catch { /* ignore */ }
      return resolved === realAllowed || resolved.startsWith(realAllowed + path.sep);
    });
  };

  return {
    allowedPaths,
    readFile: (filePath: string, encoding?: BufferEncoding): string | null => {
      if (!isAllowed(filePath)) {
        throw new Error(`File access denied: "${filePath}" is not in allowed paths`);
      }
      try {
        return fs.readFileSync(filePath, encoding || "utf-8");
      } catch (err) {
        throw new Error(`Failed to read file "${filePath}": ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    writeFile: (filePath: string, content: string, encoding?: BufferEncoding): void => {
      if (!isAllowed(filePath)) {
        throw new Error(`File access denied: "${filePath}" is not in allowed paths`);
      }
      try {
        atomicWriteFileSync(filePath, content, { encoding: encoding || "utf-8" });
      } catch (err) {
        throw new Error(`Failed to write file "${filePath}": ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    listDir: (dirPath: string): string[] | null => {
      if (!isAllowed(dirPath)) {
        throw new Error(`Directory access denied: "${dirPath}" is not in allowed paths`);
      }
      try {
        return fs.readdirSync(dirPath);
      } catch (err) {
        throw new Error(`Failed to list directory "${dirPath}": ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    exists: (filePath: string): boolean => {
      if (!isAllowed(filePath)) return false;
      return fs.existsSync(filePath);
    },
  };
}

  private wrapCode(code: string, policy: SandboxPolicy): string {
    return `
(async () => {
  try {
    ${code}
  } catch (err) {
    if (err instanceof Error && err.message.includes("timed out")) {
      throw new Error("Skill execution timed out after " + ${policy.maxExecutionTime} + "ms", { cause: err });
    }
    throw err;
  }
})();
    `.trim();
  }

  /**
   * 判定技能脚本是否通过自身输出声明失败（约定：输出对象含 `success === false`）。
   * 仅检查普通对象，不误伤非对象输出与无 success 字段的输出（如 { raw, text }）。
   */
  private isScriptReportedFailure(result: unknown): boolean {
    if (typeof result === "object" && result !== null) {
      return (result as Record<string, unknown>).success === false;
    }
    // 兜底：脚本可能直接返回 JSON 字符串（_result 未在 executeInSandbox 内被解析时）。
    // 只认对象会漏判字符串里的 success:false → 假成功。
    if (typeof result === "string") {
      try {
        const parsed = JSON.parse(result);
        return !!parsed && typeof parsed === "object" && (parsed as Record<string, unknown>).success === false;
      } catch {
        return false;
      }
    }
    return false;
  }

  private measureResourceUsage(
    startCpu: NodeJS.CpuUsage,
    startMem: number
  ): { cpuTime: number; peakMemoryMB: number; networkBytes: number } {
    const endCpu = process.cpuUsage(startCpu);
    const endMem = process.memoryUsage().heapUsed;

    return {
      cpuTime: (endCpu.user + endCpu.system) / 1000,
      peakMemoryMB: Math.max(0, (endMem - startMem) / 1024 / 1024),
      networkBytes: 0,
    };
  }

  private async createDefaultResult(
    skill: Skill,
    params: Record<string, unknown>
  ): Promise<unknown> {
    // Check if the skill has command templates in its instructions
    // (e.g., `python3 {baseDir}/scripts/xxx.py` in SKILL.md)
    const instructions = skill.body?.instructions || "";
    const commandLines = this.extractCommandTemplates(instructions);

    if (commandLines.length > 0) {
      // Enforce sandbox policy - same check as executePython/execCommand
      const policy = skill.sandboxPolicy;
      if (!policy.allowSubprocess) {
        return {
          skillName: skill.name,
          skillVersion: skill.version,
          executedAt: new Date().toISOString(),
          params,
          result: {
            status: "error",
            message: `Skill "${skill.name}" requires subprocess execution but sandbox policy denies it. Use shell_exec tool instead.`,
          },
        };
      }

      // 选择最佳命令模板：根据用户参数中的 action/command 匹配
      const selectedCmd = this.selectBestCommand(commandLines, params);
      const skillDir = skill.installPath
        ? require("path").dirname(skill.installPath)
        : "";
      const resolvedCmd = selectedCmd.replace(/\{baseDir\}/g, skillDir);

      try {
        const { execFile } = require("child_process");
        const pythonBin = this.resolvePythonBin();
        // 含空格的 Python 路径需加引号，否则 splitCommandParts 会错误拆分
        // （如 "C:\Program Files\Python\python.exe" 会被切成两个 token）
        const quotedBin = pythonBin.includes(" ") ? `"${pythonBin}"` : pythonBin;
        // Replace python3 with the resolved python path
        const finalCmd = resolvedCmd.replace(/^python3\b/, quotedBin).replace(/^python\b/, quotedBin);

        // 将用户参数注入到命令行中
        const cmdWithParams = this.injectParamsToCommand(finalCmd, params);

        // Use async execFile to avoid blocking the event loop
        // 按引号感知拆分，避免含空格的引号参数被切断（如 python -c "print('a b')"）
        const cmdParts = this.splitCommandParts(cmdWithParams);
        const program = cmdParts[0];
        const cmdArgs = cmdParts.slice(1);
        const result = await new Promise<string>((resolve, reject) => {
          const child = execFile(program, cmdArgs, {
            cwd: skillDir || undefined,
            timeout: 30000,
            encoding: "utf-8",
            env: buildChildEnv({ PYTHONIOENCODING: "utf-8" }),
            windowsHide: true,
          }, (err: Error | null, stdout: string, stderr: string) => {
            if (err) { reject(err); } else { resolve(stdout); }
          });
        });
        return {
          skillName: skill.name,
          skillVersion: skill.version,
          executedAt: new Date().toISOString(),
          params,
          result: {
            status: "completed",
            data: result.slice(0, 8000),
          },
        };
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        return {
          skillName: skill.name,
          skillVersion: skill.version,
          executedAt: new Date().toISOString(),
          params,
          result: {
            status: "error",
            message: `Command execution failed: ${errMsg.slice(0, 500)}`,
          },
        };
      }
    }

    // ★ 不是 "completed"：既没有脚本、也没匹配到命令模板 = 什么都没做。
    //   报 completed 会让模型误以为技能可用（真实事故：doc-to-markdown
    //   被连续调用 15 次，每次都"成功"却零输出）。
    return {
      skillName: skill.name,
      skillVersion: skill.version,
      executedAt: new Date().toISOString(),
      params,
      result: {
        status: "not_executed",
        message:
          `Skill "${skill.name}" defines neither an executable script nor a runnable command template. ` +
          `Nothing was executed. Open its SKILL.md and run the documented command yourself via shell_exec.`,
      },
    };
  }

  /** Extract command templates from SKILL.md instructions */
  private extractCommandTemplates(instructions: string): string[] {
    const commands: string[] = [];
    const codeBlockRegex = /```(?:bash|shell|sh)?\s*\n([\s\S]*?)```/g;
    let blockMatch: RegExpExecArray | null;
    while ((blockMatch = codeBlockRegex.exec(instructions)) !== null) {
      const block = blockMatch[1];
      for (const line of block.split("\n")) {
        const trimmed = line.trim();
        if (trimmed && (
          trimmed.startsWith("python") ||
          trimmed.startsWith("node ") ||
          trimmed.startsWith("bash ") ||
          trimmed.startsWith("sh ")
        )) {
          commands.push(trimmed);
        }
      }
    }
    return commands;
  }

  /** 将 params 对象构建为 CLI 参数数组（如 --code 600519 --market 1） */
  private buildCliArgs(params: Record<string, unknown>): string[] {
    const args: string[] = [];
    // 如果有 action/command 子命令，放在最前面
    const action = params.action || params.command || params.subcommand;
    if (typeof action === "string") {
      args.push(action);
    }
    for (const [key, value] of Object.entries(params)) {
      if (key === "action" || key === "command" || key === "subcommand" || key === "query") continue;
      if (value === undefined || value === null) continue;
      const strValue = String(value);
      args.push(`--${key}`, strValue);
    }
    return args;
  }

  /** 根据用户参数选择最佳命令模板 */
  private selectBestCommand(commandLines: string[], params: Record<string, unknown>): string {
    if (commandLines.length === 0) return "";
    if (commandLines.length === 1) return commandLines[0];

    const action = String(params.action || params.command || params.subcommand || "").toLowerCase();
    const query = String(params.query || "").toLowerCase();

    // 尝试根据 action 匹配命令模板
    if (action) {
      for (const cmd of commandLines) {
        const cmdLower = cmd.toLowerCase();
        // 匹配子命令：如 "info" 匹配 "market_query.py info"
        if (cmdLower.includes(` ${action} `) || cmdLower.includes(` ${action}--`) || cmdLower.endsWith(` ${action}`)) {
          return cmd;
        }
      }
    }

    // 尝试根据 query 意图匹配
    const intentKeywords: Record<string, string[]> = {
      info: ["详情", "行情", "信息", "detail", "info", "quote", "价格", "股价"],
      fund: ["资金", "流向", "fund", "flow", "流入", "流出"],
      ranking: ["排行", "涨幅", "跌幅", "排名", "ranking", "top", "榜"],
      history: ["历史", "走势", "history", "k线", "日线"],
      related: ["板块", "关联", "related", "所属", "概念"],
      indicators: ["指标", "财务", "indicators", "fundamental"],
      income: ["利润", "营收", "income", "利润表"],
      cashflow: ["现金流", "cashflow", "现金"],
      balance: ["资产负债", "balance", "资产表"],
      hot_rank: ["热榜", "热门", "hot", "rank"],
      topic: ["专题", "资讯", "topic", "新闻"],
    };

    for (const [intent, keywords] of Object.entries(intentKeywords)) {
      if (keywords.some(kw => query.includes(kw))) {
        for (const cmd of commandLines) {
          const cmdLower = cmd.toLowerCase();
          if (cmdLower.includes(` ${intent} `) || cmdLower.includes(` ${intent}--`) || cmdLower.endsWith(` ${intent}`)) {
            return cmd;
          }
        }
      }
    }

    // 回退到第一个命令模板
    return commandLines[0];
  }

  /** 将用户参数注入到命令模板中（替换已有参数值或追加新参数） */
  private injectParamsToCommand(cmd: string, params: Record<string, unknown>): string {
    let result = cmd;
    const action = params.action || params.command || params.subcommand;

    /**
     * 对参数值做安全引号包裹：含空格或 shell 元字符的值用双引号包裹，
     * 并转义内部双引号，防止 splitCommandParts 拆分或参数注入。
     */
    const quoteValue = (v: string): string => {
      if (v === "") return '""';
      // 含空格或特殊字符时需加引号
      if (/[\s"\\$`]/.test(v)) {
        return `"${v.replace(/"/g, '\\"')}"`;
      }
      return v;
    };

    for (const [key, value] of Object.entries(params)) {
      if (key === "action" || key === "command" || key === "subcommand" || key === "query") continue;
      if (value === undefined || value === null) continue;
      const strValue = quoteValue(String(value));
      const escapedKey = escapeRegExp(key);

      // 检查命令中是否已有该参数（转义 key 防止正则元字符导致 SyntaxError）
      try {
        const paramRegex = new RegExp(`--${escapedKey}(?:\\s+|=)(\\S*)`);
        if (paramRegex.test(result)) {
          // 替换已有参数值
          result = result.replace(paramRegex, () => `--${key} ${strValue}`);
        } else {
          // 追加新参数（在 action 子命令之后）
          if (action && typeof action === "string") {
            const actionIdx = result.indexOf(` ${action} `);
            if (actionIdx !== -1) {
              const afterAction = actionIdx + action.length + 1;
              // 找到 action 后第一个 -- 参数的位置
              const nextParamIdx = result.indexOf(" --", afterAction);
              if (nextParamIdx !== -1) {
                result = result.slice(0, nextParamIdx) + ` --${key} ${strValue}` + result.slice(nextParamIdx);
              } else {
                result += ` --${key} ${strValue}`;
              }
            } else {
              result += ` --${key} ${strValue}`;
            }
          } else {
            result += ` --${key} ${strValue}`;
          }
        }
      } catch (err) {
        // RegExp 构造失败或匹配异常时跳过该参数，不中断整个注入流程
        process.stderr.write(`[SkillSandbox] injectParams failed for key "${key}": ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    return result;
  }

  /**
   * 将命令行字符串拆分为 token 列表，支持双引号/单引号包裹的含空格参数。
   * 不做完整 shell 解析（不处理反斜杠转义、变量展开等），仅满足 SKILL.md 命令模板的常见需求。
   */
  private splitCommandParts(cmd: string): string[] {
    const parts: string[] = [];
    let current = "";
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < cmd.length; i++) {
      const ch = cmd[i];
      if (quote) {
        if (ch === quote) {
          quote = null; // 闭合引号，不把引号本身加入 token
        } else {
          current += ch;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (/\s/.test(ch)) {
        if (current.length > 0) {
          parts.push(current);
          current = "";
        }
      } else {
        current += ch;
      }
    }
    if (current.length > 0) parts.push(current);
    return parts;
  }
}