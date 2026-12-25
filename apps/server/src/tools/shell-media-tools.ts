import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";
import { StringDecoder } from "string_decoder";
import { spawn, spawnSync } from "child_process";
import { getCurrentToolCallContext, type AgentModelExecutor } from "@evoclaw/agent";
import { atomicWriteFileSync, getWorkspaceDir, resolvePosixShell } from "@evoclaw/core";
import type { ServiceRegistry } from "@evoclaw/core";
import { LocalSandboxBackend, generateVideoDownloadScript, generateMusicDownloadScript, killChildProcessTree, processRegistry } from "@evoclaw/infrastructure";
import type { KernelCellResult, KernelExecuteOptions } from "@evoclaw/infrastructure";
import { assessShellCommand, getActiveSecurityPolicy, decideShellCommand, shellBlockGuidance } from "@evoclaw/security";
import type { SandboxPolicy } from "@evoclaw/core";
import {
  annotatePipelineFailure,
  detectPkillSelfMatch,
  interpretSignalName,
  shellResultAnnotations,
} from "./shell-result-hints";

/**
 * 命令输出准确保留上限（字符）。
 *
 * 旧实现各返回点统一 `slice(0, 50000)`：50K 之后再无尾部，且下游
 * sanitizeExecResult 只能对**已被截断的副本**做 spill——真正的最后几行
 * （测试失败摘要 / 编译错误）在工具层就永久丢失了。
 * 提高到 200K 后，下游 >48K 的头尾截断 + spill 能拿到真实全文；
 * 进程内 stdout 累积上限（5MB）仍兜底防内存失控。
 */
const MAX_CAPTURE_CHARS = 200_000;

/**
 * 从代码形状推断语言（仅在模型**省略** language 时使用）。
 *
 * ★ 2026-11-26 取证：`language` 描述写的是 "default: 'node'"，于是
 *   `{code: "from pathlib import Path..."}` 被当 Node 跑，报
 *   `SyntaxError: Unexpected identifier 'pathlib'`；9 次缺 language 的调用里
 *   4 次是 Python（v26-t9 / v29-t3 / v31-t1 等），全部整轮报废。
 *   hermes 的 execute_code 根本没有 language 参数（永远 Python），没有这层
 *   歧义；EvoClaw 双语言必须靠代码本身判定。
 *
 * 判据取「Python 独占语法」：`import x` / `from x import` / `def f(...):` /
 * `print(...)` / `if __name__ ==` / 行首 `#` 注释 + `:` 结尾的块头。
 * 判不出来就保持 node（旧行为），绝不因为「看起来都不像」去改默认值。
 */
export function inferCodeLanguage(code: string): "python" | "node" {
  const src = code.trim();
  if (!src) return "node";
  const pythonSignals = [
    /^\s*(?:import\s+[A-Za-z_][\w.]*\s*$|import\s+[A-Za-z_][\w.]*\s+as\s+\w+)/m,
    /^\s*from\s+[A-Za-z_][\w.]*\s+import\s+/m,
    /^\s*def\s+[A-Za-z_]\w*\s*\([^)]*\)\s*(?:->\s*[^:]+)?:\s*$/m,
    /^\s*class\s+[A-Za-z_]\w*\s*(?:\([^)]*\))?\s*:\s*$/m,
    /^\s*if\s+__name__\s*==\s*['"]__main__['"]\s*:/m,
    /^\s*(?:elif|except|finally)\b[^\n]*:\s*$/m,
    /^\s*print\s*\(/m,
    /^\s*for\s+\w+(?:\s*,\s*\w+)*\s+in\s+[^\n:]+:\s*$/m,
    /^\s*with\s+[^\n:]+:\s*$/m,
  ];
  const nodeSignals = [
    /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=/,
    /\bfunction\s+[A-Za-z_$][\w$]*\s*\(/,
    /=>/,
    /\bconsole\.\w+\s*\(/,
    /\brequire\s*\(\s*['"]/,
    /^\s*(?:import|export)\s+.*\bfrom\s+['"]/m,
    /\bmodule\.exports\b/,
  ];
  const pyScore = pythonSignals.reduce((n, re) => n + (re.test(src) ? 1 : 0), 0);
  const nodeScore = nodeSignals.reduce((n, re) => n + (re.test(src) ? 1 : 0), 0);
  // Python 独占信号（import/def/class/print）比通用运算符更有判别力：
  // 只要没有任何 Node 信号、且命中至少 1 个 Python 信号，就按 Python 跑。
  if (pyScore > 0 && nodeScore === 0) return "python";
  if (pyScore > nodeScore) return "python";
  return "node";
}

/**
 * 解析 shell_exec 的 cwd（安全校验 + 存在性策略）。
 *
 * hermes 对齐（commit 8f95f721bfa）：**显式指定**的 workdir 不存在时必须
 * 拒绝执行（"did not run"），不能静默回退到 workspace——命令在错误目录
 * 里执行会产出误导性结果，模型据此做出的下一步判断全错。只有未显式指定
 * （默认 workspace / 从脚本路径推断）时才允许回退。
 *
 * 相对 cwd 优先按 **workspace 根**解析（工具描述里声明的基准），workspace
 * 内不存在时再退回进程 cwd（兼容 `data/workspace/...` 这类仓库相对写法）。
 * 旧实现一律按进程 cwd 解析：模型传 `cwd: "v24-t5"` 想进 workspace 子目录，
 * 却解析到仓库根同名目录 → "cwd must be within workspace" 直接失败。
 */
export function resolveShellCwd(
  explicitCwd: string | null,
  command: string,
  workspaceDir: string,
): { cwd: string } | { error: string; exitCode?: number } {
  const wsRoot = path.resolve(workspaceDir);
  let cwd = explicitCwd ?? wsRoot;
  if (!explicitCwd) {
    const inferredCwd = inferCwdFromScript(command, wsRoot);
    if (inferredCwd) {
      cwd = inferredCwd;
      console.log(`[shell_exec] Inferred cwd from script dir: ${path.relative(wsRoot, inferredCwd)}`);
    }
  }
  const resolvedCwd = path.isAbsolute(cwd)
    ? path.resolve(cwd)
    : fs.existsSync(path.resolve(wsRoot, cwd))
      ? path.resolve(wsRoot, cwd)
      : path.resolve(cwd);
  // 安全校验：cwd 必须在工作区内，防止路径逃逸
  if (!resolvedCwd.startsWith(wsRoot + path.sep) && resolvedCwd !== wsRoot) {
    return { error: "cwd must be within workspace" };
  }
  if (!fs.existsSync(resolvedCwd)) {
    if (explicitCwd) {
      return {
        exitCode: 126,
        error:
          `Command did not run: cwd "${explicitCwd}" does not exist (resolved to ${resolvedCwd}). ` +
          `Create it first (mkdir -p) or omit cwd to use the workspace root (${wsRoot}).`,
      };
    }
    // 未显式指定（默认/推断）：安全回退到 workspace，禁止回退到项目父目录
    if (fs.existsSync(wsRoot)) {
      console.log(`[shell_exec] cwd does not exist, falling back to workspace`);
      return { cwd: wsRoot };
    }
    return { error: "cwd does not exist and workspace fallback unavailable" };
  }
  return { cwd: resolvedCwd };
}

/**
 * 剥掉命令里与当前工作目录重复的「项目相对路径」前缀。
 *
 * 事故：cwd 已是 `.../data/workspace`，模型却在命令里写
 * `python data/workspace/fetch_ci_logs.py`，spawn 时解析成
 * `.../data/workspace/data/workspace/fetch_ci_logs.py`（文件不存在）。
 * 结果是同一处错误连续卡住两轮，用户被迫反复回「继续」。
 *
 * 策略（保守）：只有当「剥掉前缀后文件确实存在」、且「原路径确实不存在」时
 * 才改写，避免误伤合法的同名嵌套目录。
 */
/**
 * 从命令行推断「执行脚本所在目录」作为默认 cwd。
 * 场景（2026-10-20 eval15 t05 事故）：模型未传 cwd，shell_exec 默认 cwd=workspace；
 * 若命令形如 `bash eval15/t05/build.sh` 而脚本内部用相对路径（如 `out/`），
 * 输出会落到 workspace 根而非脚本目录 → 验证找不到文件。
 * 规则：仅当未显式 cwd 时生效；若命令里的脚本路径落在 workspace 内且真实存在，
 * 返回该脚本所在目录（否则返回 null，维持原行为）。安全边界：结果必在 workspace 内。
 */
export function inferCwdFromScript(command: string, workspaceDir: string): string | null {
  if (!command) return null;
  const m = command.match(/\b(?:python|python3|node|sh|bash|zsh)\s+([^\s]+\.(?:py|js|mjs|ts|sh))\b/);
  if (!m) return null;
  const token = m[1].replace(/["']/g, "");
  if (path.isAbsolute(token)) return null;
  const resolved = path.resolve(workspaceDir, token);
  if (!resolved.startsWith(workspaceDir + path.sep)) return null;
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return null;
  return path.dirname(resolved);
}

function stripDuplicatedCwdPrefix(command: string, cwd: string): string {
  if (!command || !cwd) return command;
  const projectRoot = path.resolve(__dirname, "..", "..", "..", "..");
  const rel = path.relative(projectRoot, path.resolve(cwd)).replace(/\\/g, "/");
  if (!rel || rel.startsWith("..")) return command;

  // 匹配以该相对目录开头的路径片段（正斜杠或反斜杠均可）
  const escaped = rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<![:\\w/\\\\.])(${escaped})[\\\\/]`, "g");
  return command.replace(re, (match, _prefix, offset) => {
    // 取该片段后的整个路径 token
    const rest = command.slice(offset + match.length).split(/\s+/)[0];
    if (!rest) return match;
    const candidate = path.resolve(cwd, rest.replace(/["']/g, ""));
    const original = path.resolve(projectRoot, rel, rest.replace(/["']/g, ""));
    // 仅在「原来拼不出来、剥掉后拼得出来」时改写
    if (!fs.existsSync(original) && fs.existsSync(candidate)) {
      console.log(`[shell_exec] Stripped duplicated cwd prefix: ${rel}/ -> ./`);
      return "";
    }
    return match;
  });
}

/**
 * 同步 spawn 在本机不可用 —— 追加可操作提示。
 *
 * 真实事故（2026-10-07 15:3x）：模型写的 Node 脚本里用
 * `execSync/spawnSync` 调 `mineru-open-api`，14 个文件全部
 * `spawnSync C://WINDOWS//system32//cmd.exe EBUSY`，
 * 而脚本本身 `success:true` —— 模型看不出是环境问题，只以为 CLI 坏了。
 *
 * 根因：WorkBuddy 注入的 shim 目录让**同步** spawn 失败；
 * 异步 spawn（shell_exec 自己用的就是）正常。
 */
const EBUSY_HINT =
  "\n\n[SYSTEM HINT] 本机**同步 spawn 不可用**：Node 的 `execSync` / `spawnSync` 调用外部命令会返回 " +
  "`spawnSync ... EBUSY`（WorkBuddy 的 shim 目录导致），异步 `exec` / `spawn` 则正常。\n" +
  "若你的脚本里用了 execSync/spawnSync，请改成 Promise 形式的 exec/spawn（await 包裹）。";

/**
 * 安全序列化任意值（R41）：深度/长度有界、环检测，绝不抛异常。
 * 用于子脚本协议行里的 `__evoclaw_log` 元素——它们是完全不可信的数据，
 * 深嵌套会让 JSON.stringify 抛 RangeError。
 */
function safeStringify(value: unknown, maxLen = 2000): string {
  try {
    const seen = new WeakSet<object>();
    const json = JSON.stringify(value, (_k, v: unknown) => {
      if (v && typeof v === "object") {
        if (seen.has(v as object)) return "[circular]";
        seen.add(v as object);
      }
      return v;
    });
    if (json === undefined) return String(value);
    return json.length > maxLen ? json.slice(0, maxLen) + "...[truncated]" : json;
  } catch {
    return "[unserializable value]";
  }
}

function withEbusyHint(text: string): string {
  return /EBUSY/i.test(text) ? text + EBUSY_HINT : text;
}

/**
 * `data/workspace/` 前缀折叠（WS-DUP）。
 *
 * ★ 2026-11-26（footer-probe 实证）：cwd 恰为 workspace 根时，`data/workspace/`
 *   就是「workspace 根」的同义别名（与 file_write 路径契约一致，hermes 的
 *   write_file 也从不做这种猜测式前缀改写）。旧实现用「剥掉后路径或其父目录
 *   存在」做门禁，但该判断在 spawn 前求值、看不到同一命令里刚 `mkdir` 出来的
 *   目录：`mkdir -p data/workspace/probe` 被剥成 `probe`（父=wsDir 存在），
 *   紧随其后的 `> data/workspace/probe/hello.txt` 却因父目录此刻尚不存在而**不被剥**，
 *   于是一条命令被劈成两个基准——文件写进 data/workspace/data/workspace/…，
 *   `ls data/workspace/probe` 又按剥掉后的路径列出空目录。结果 exit=0 但产物错位。
 *   修法：cwd 为 workspace 根时无条件按别名折叠（确定性、与命令内先后无关）；
 *   cwd 为其它子目录时仍保留存在性门禁（绝对路径因前置 `/` 永不匹配）。
 *
 * ★ 2026-12-21 审计 T1：折叠必须**引号感知**——引号内是数据（printf 字面量、
 *   grep 模式、python -c 源码），剥掉会静默改语义；引号外的路径参数才是别名。
 *   与 scheduler-tools 的 stripWorkspacePrefixOutsideQuotes 同口径
 *   （8c449f3 只修了 scheduler 路径，shell_exec 路径此前未同步）。
 */
export function collapseWorkspaceRootAlias(command: string, cwd: string, wsDir: string): string {
  const cwdIsWorkspaceRoot = path.resolve(cwd) === path.resolve(wsDir);
  let quote: "'" | '"' | "`" | null = null;
  let out = "";
  let i = 0;
  const prefix = /data[\\/]workspace[\\/]/iy;
  while (i < command.length) {
    const ch = command[i];
    if (quote) {
      // 引号内：原样保留（数据，不是路径参数）
      out += ch;
      if (ch === quote && command[i - 1] !== "\\") quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    prefix.lastIndex = i;
    const m = prefix.exec(command);
    if (m && (i === 0 || !/[:\w/.]/.test(command[i - 1]))) {
      const nextCh = command[i + m[0].length];
      if (nextCh !== undefined && !/\s/.test(nextCh)) {
        if (cwdIsWorkspaceRoot) {
          console.log(`[shell_exec] Collapsed workspace-root alias (data/workspace/ -> ./)`);
          i += m[0].length;
          continue;
        }
        // 非 workspace 根 cwd：仅当「剥掉后」的路径在 cwd 下存在（或父目录已存在）
        // 时才改写，避免误伤真的叫 data/workspace 的相对目录
        const rest = command.slice(i + m[0].length).split(/\s+/)[0]?.replace(/["']/g, "") ?? "";
        const normalized = rest ? (m[0] + rest).replace(/\\/g, "/") : m[0];
        const candidateRel = normalized.replace(/^data\/workspace\//, "");
        if (candidateRel && (fs.existsSync(path.resolve(wsDir, candidateRel)) || fs.existsSync(path.dirname(path.resolve(wsDir, candidateRel))))) {
          console.log(`[shell_exec] Stripped workspace-relative prefix: data/workspace/${rest}`);
          i += m[0].length;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * 从命令中提取**真实写目标**（重定向 / tee / touch 的参数）。
 *
 * ★ 2026-11-26（v34 实证）：旧实现把命令里**所有**文件样 token 都当成写目标补父
 *   目录，于是程序**参数**也中招——`python3 investigate.py … tests/test_calc.py`
 *   在 workspace 下凭空造出 `tests/`，模型随后困惑于「这目录哪来的」。
 *   对标 hermes：只有写目标才 `mkdir -p "$d"`（file_operations 在自己知道目标
 *   路径时补），从不预扫任意命令。这里同样只认三种写目标。
 *
 * 纯函数（不碰磁盘），便于单测。
 */
export function extractWriteTargets(command: string): string[] {
  // 裸 token 与「单/双引号包裹」两种形态（`> "out/a b.txt"` 很常见）。
  // 裸 token 故意放宽到「任意非空白、非 shell 元字符」——这样 `logs/$NAME.txt`
  // 整串被捕获（而不是截成 `logs/`），再由 add() 统一按变量特征拒绝。
  const BARE = `[^\\s<>|&;"'\`]+`;
  const QUOTED = `(?:"([^"]+)"|'([^']+)'|(${BARE}))`;
  const out: string[] = [];
  const add = (t: string | undefined) => {
    if (!t) return;
    // 设备文件（/dev/null 等）与 fd 复制（`>&2` → 已由正则排除）不是写目标
    if (t.startsWith("-") || /^\/dev\//.test(t)) return;
    // ★ 变量/命令替换（`> "$OUT"`、`> ${LOG}`、`> $(mktemp)`）不是**静态**路径：
    //   运行时才求值，按字面量补目录会凭空造出 `$OUT/`、`$(mktemp)/` 这类目录，
    //   正是本次要消灭的「凭程序文本建目录」同一类。交给 shell 自己处理。
    if (/[$`]/.test(t)) return;
    out.push(t);
  };
  // 重定向目标（跳过 /dev/null 等设备与 fd 复制 `>&2`）
  for (const m of command.matchAll(
    new RegExp(`(?:^|[^<&\\d])(?:\\d?>>?|&>)\\s*${QUOTED}`, "g"),
  )) {
    add(m[1] ?? m[2] ?? m[3]);
  }
  // tee [-a] <file>... / touch <file>...
  // 引号内的空白不切分：先按引号感知切词，再过滤开关
  for (const m of command.matchAll(
    new RegExp(`\\b(?:tee|touch)\\b((?:\\s+(?:-[a-zA-Z]+|${QUOTED}))+)`, "g"),
  )) {
    const words = (m[1].match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ""));
    for (const w of words) add(w);
  }
  return out;
}

/** 为命令中的真实写目标补齐父目录（无写目标时为 no-op）。 */
export function ensureWriteTargetParents(command: string, cwd: string): void {
  for (const relPath of extractWriteTargets(command)) {
    if (path.isAbsolute(relPath)) continue;
    const target = path.resolve(cwd, relPath.replace(/^\.?\//, ""));
    const parent = path.dirname(target);
    if (!fs.existsSync(parent)) {
      fs.mkdirSync(parent, { recursive: true });
      console.log(`[shell_exec] Auto-created missing parent dir: ${parent}`);
    }
  }
}

/** Recursively search for a file by name under a directory tree (max depth 4) */
function findFileRecursive(root: string, filename: string, maxDepth = 4): string | null {
  if (maxDepth <= 0) return null;
  try {
    const entries = fs.readdirSync(root, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(root, entry.name);
      if (entry.isFile() && entry.name === filename) return fullPath;
      if (entry.isDirectory()) {
        const found = findFileRecursive(fullPath, filename, maxDepth - 1);
        if (found) return found;
      }
    }
  } catch { /* ignore permission errors */ }
  return null;
}

/** Auto-discover Python installation paths for PATH extension
 *  （导出：web-tools 的 scrapling_fetch 与 video-tools 的 video_download 合并后复用） */
export function findPythonPaths(): string[] {
  const paths: string[] = [];

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || "";
    const userProfile = process.env.USERPROFILE || "";
    const searchRoots = [localAppData, userProfile].filter(Boolean);

    for (const root of searchRoots) {
      const pythonDir = path.join(root, "Programs", "Python");
      try {
        const entries = fs.readdirSync(pythonDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && /^Python\d+/.test(entry.name)) {
            const installDir = path.join(pythonDir, entry.name);
            const scriptsDir = path.join(installDir, "Scripts");
            if (fs.existsSync(path.join(installDir, "python.exe"))) {
              paths.push(installDir);
              if (fs.existsSync(scriptsDir)) paths.push(scriptsDir);
            }
          }
        }
      } catch { /* ignore */ }
    }

    // Common system locations
    for (const p of ["C:\\Python313", "C:\\Python312", "C:\\Python311", "C:\\Python310"]) {
      if (fs.existsSync(path.join(p, "python.exe"))) {
        paths.push(p);
        const scriptsDir = path.join(p, "Scripts");
        if (fs.existsSync(scriptsDir)) paths.push(scriptsDir);
      }
    }
  } else {
    for (const p of ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/opt/local/bin"]) {
      if (fs.existsSync(path.join(p, "python3"))) {
        paths.push(p);
      }
    }
  }

  return paths;
}

/** 解析可用的 Python 解释器（缓存）。Linux 常只装 python3 无 python，
 *  直接 spawn("python") 会 ENOENT。优先级：EVOCLAW_PYTHON_BIN →
 *  （Windows 保留 python）→ PATH 探测 python → python3 → 兜底 python。 */
let cachedPythonBin: string | null = null;
function resolvePythonBin(): string {
  if (cachedPythonBin) return cachedPythonBin;
  if (process.env.EVOCLAW_PYTHON_BIN) {
    cachedPythonBin = process.env.EVOCLAW_PYTHON_BIN;
    return cachedPythonBin;
  }
  if (process.platform === "win32") {
    cachedPythonBin = "python";
    return cachedPythonBin;
  }
  // Unix：优先 python（若存在），否则 python3
  for (const cand of ["python", "python3"]) {
    try {
      const r = spawnSync(cand, ["--version"], { stdio: "ignore", timeout: 5000 });
      if (r.status === 0) {
        cachedPythonBin = cand;
        return cand;
      }
    } catch {
      /* 候选不存在 → 试下一个 */
    }
  }
  cachedPythonBin = "python3";
  return cachedPythonBin;
}

/** 超时/异常时终止子进程及其全部后代（复用 infrastructure 的进程树击杀 +
 *  幸存者复查）。背景（v16 压测 Task 6 实证）：只 kill 顶层 bash 会把递归
 *  测试、后台任务留成孤儿——递归 fork 直接演变成 fork 炸弹耗尽整机内存。
 *  POSIX 下配合 spawn 的 detached:true（子进程成为进程组组长）更可靠；
 *  Windows 由 taskkill /T 覆盖。fire-and-forget：结果仅记日志。 */
function killDescendants(child: import("child_process").ChildProcess, label: string): void {
  void killChildProcessTree(child, { force: true }).then((r) => {
    if (!r.success || (r.survivors?.length ?? 0) > 0) {
      console.warn(`[shell-tools] ${label} tree kill incomplete: killed=${r.killedPids.length} survivors=${r.survivors?.length ?? 0}`);
    }
  }).catch(() => { /* 进程已退出，忽略 */ });
}

/** 异步执行 Python 脚本，返回 stdout（替代 execSync 避免阻塞事件循环）。
 *  错误对象携带 stderr/stdout/code 属性，兼容原 execSync 错误处理代码。
 *  （导出：web-tools / video-tools 的下载类 action 复用本实现） */
export function runPythonScriptAsync(
  scriptName: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(resolvePythonBin(), [scriptName], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
      detached: process.platform !== "win32",
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        // SIGTERM → 5s 后 SIGKILL + 幸存者复查，全在 killChildProcessTree 内部
        killDescendants(child, "runPythonScriptAsync");
        const err = new Error(`Python script timed out after ${timeoutMs}ms`) as Error & { stderr: string };
        err.stderr = stderr;
        reject(err);
      }
    }, timeoutMs);

    // ★ F17：与 execute_code / 主 shell 路径同口径，每流一个 StringDecoder，
    // 避免 CJK/emoji 跨 chunk 截断被 data.toString() 替换成 U+FFFD。
    const stdoutDecoder = new StringDecoder("utf-8");
    const stderrDecoder = new StringDecoder("utf-8");

    child.stdout?.on("data", (data: Buffer) => {
      stdout += stdoutDecoder.write(data);
      if (stdout.length > 20 * 1024 * 1024) {
        try { child.stdout?.destroy(); } catch { /* ignore */ }
      }
    });

    child.stderr?.on("data", (data: Buffer) => {
      stderr += stderrDecoder.write(data);
      if (stderr.length > 20 * 1024 * 1024) {
        try { child.stderr?.destroy(); } catch { /* ignore */ }
      }
    });

    child.stdout?.on("error", (err: Error) => {
      process.stderr.write(`[shell-media-tools] stdout error: ${err.message}\n`);
    });

    child.stderr?.on("error", (err: Error) => {
      process.stderr.write(`[shell-media-tools] stderr error: ${err.message}\n`);
    });

    child.on("close", (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        stdout += stdoutDecoder.end();
        stderr += stderrDecoder.end();
        if (code === 0) {
          resolve(stdout);
        } else {
          // 被信号杀死时 code 为 null——只说 "exited with code null" 等于把
          // 唯一的真事实（哪个信号）丢掉。与 shell_exec 主路径同口径补信号名。
          const signalNote = interpretSignalName(signal);
          const err = new Error(
            signalNote ?? `Python script exited with code ${code}`,
          ) as Error & { stderr: string; stdout: string; code: number; signal?: string | null };
          err.stderr = stderr;
          err.stdout = stdout;
          err.code = code as number;
          err.signal = signal;
          reject(err);
        }
      }
    });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        (err as Error & { stderr: string }).stderr = stderr;
        reject(err);
      }
    });
  });
}

export function registerShellMediaTools(
  executor: AgentModelExecutor,
  registry?: ServiceRegistry,
): void {
  // ── SSRF 防护：解析服务注册表中的 ssrfProtection，对工具传入的 URL 做内网/元数据端点过滤 ──
  const ssrfProtection = registry?.resolveService<{ checkURL(url: string): Promise<{ allowed: boolean; reason?: string }> }>("ssrfProtection");
  const checkSsrf = async (url: string): Promise<string | null> => {
    if (!ssrfProtection) return "SSRF protection service unavailable";
    try {
      const result = await ssrfProtection.checkURL(url);
      if (!result.allowed) return result.reason ?? "blocked by SSRF policy";
      return null;
    } catch {
      return "SSRF check failed";
    }
  };

  // ── shell_exec: 在安全前提下在沙箱外执行 shell 命令（支持 Python/Node.js） ──
  // 支持：1200s 超时、30s 进度反馈、超时续接
  // ★ 2026-11-07 e2e 压测：描述里直接写明真实默认 cwd —— 模型曾在 t11-7/8
  //   连续猜错工作区根（/workspace 之类）导致 EACCES×6。注册时求值一次即可
  //   （工作区切换后 tool def 不变化也无妨：cwd 参数随时可用，且每次执行
  //   都用 getWorkspaceDir() 现算默认值，描述提供"从哪出发"的提示）。
  const describeDefaultCwd =
    `（默认工作目录 = ${getWorkspaceDir()}，即 file 工具使用的同一个持久工作区）。`;
  executor.registerTool(
    "shell_exec",
    {
      name: "shell_exec",
      description: "Execute a shell command securely. Supports Python (python/python3), Node.js (node), and standard shell commands. " + describeDefaultCwd + "Each call starts in the default cwd: a standalone `cd` does not persist — pass cwd or chain `cd dir && command`. Long-running tasks (crawlers) get up to 1200s timeout with periodic progress feedback every 30s. If timeout occurs, the tool returns partial output with a resume hint. Set sandbox=true to route through LocalSandboxBackend with a restrictive policy (timeout/path enforcement; network/subprocess are soft-limited — use docker backend for hard isolation). Set backend to select a cloud sandbox (singularity/modal/daytona/vercel_sandbox) for remote isolated execution. Large output is automatically truncated (head 40% + tail 60%) with the full text saved to a spill file — the result includes full_output_path and a truncation_note; re-read it with file_read/code_search instead of re-running the command.",
      parameters: {
        command: { type: "string", description: "The shell command to execute. Examples: 'python script.py', 'node script.mjs', 'pip install requests'", required: true },
        cwd: { type: "string", description: "Optional working directory for the command (default: workspace)", required: false },
        timeout: { type: "string", description: "Optional timeout in seconds (default: 120, max: 1200). Use higher values for crawler tasks.", required: false },
        sandbox: { type: "boolean", description: "Optional. When true, execute via LocalSandboxBackend with a restrictive SandboxPolicy (enforces timeout, memory, path allowlist). Default: false (direct spawn).", required: false },
        backend: { type: "string", description: "Optional sandbox backend: process (default), docker, ssh, singularity, modal, daytona, vercel_sandbox. Cloud backends route through SandboxManager for remote isolated execution.", required: false },
        background: { type: "boolean", description: "Optional. When true, start the command as a tracked background process and return immediately with session_id; use process_manage (poll/wait/log/write/submit/close/kill) to observe or control it. Not supported with sandbox=true.", required: false },
        notify: {
          anyOf: [{ type: "boolean" }, { type: "array", items: { type: "string" } }],
          description: "Background-only. true → notify once on exit; [\"pattern\", ...] → notify when an output line contains a pattern (rate-limited 15s/process, auto-degrades to exit notification). Omit for long-lived servers. Default false.",
          required: false,
        },
        watch_patterns: {
          type: "array",
          items: { type: "string" },
          description: "Legacy alias for notify=[...]. Declared so the argument validator does not warn; explicit notify wins.",
          required: false,
        },
      },
    },
    async (params: Record<string, unknown>) => {
      const command = String(params.command || "");
      if (!command) return { success: false, error: "Command is required" };
      // 通知意图只对后台进程有意义：前台调用直接告知正确写法，避免模型空等回投。
      if (params.background !== true && (params.notify === true || Array.isArray(params.notify) || Array.isArray(params.watch_patterns))) {
        return {
          success: false,
          error: "notify/watch_patterns require background=true; retry with shell_exec(command=..., background=true, notify=...).",
          command,
        };
      }
      // background 与 sandbox 是两套执行语义（前者不进 SandboxManager 会话），
      // 必须在进入沙箱分支前拒绝，避免被沙箱路径先执行后报无关错误。
      if (params.background === true && params.sandbox === true) {
        return {
          success: false,
          error: "background=true is not supported with sandbox=true; run the sandboxed command in the foreground or use scheduler for durable work.",
          command,
        };
      }

      // ★ pkill -f 自杀守卫：pattern 字面出现在命令行自身时 pkill -f 会杀掉
      // 执行该命令的 shell，得到 exitCode:null/SIGTERM 这种无从判断的结果。
      // 会话实证连续 5 次（中医养生时钟任务）。提前返回明确错误 + 安全替代写法，
      // 而不是执行后给一条模糊的 SIGTERM 注解。
      const selfKillHint = detectPkillSelfMatch(command);
      if (selfKillHint) {
        return { success: false, error: selfKillHint, hint: selfKillHint, command, cwd: getWorkspaceDir(), output: "" };
      }

      const workspaceDir = getWorkspaceDir();
      // Ensure cwd exists - spawn fails with ENOENT if cwd directory doesn't exist。
      // ★ R12：显式 cwd 不存在 → 拒绝执行（exitCode 126），不静默回退。
      const cwdResolution = resolveShellCwd(params.cwd ? String(params.cwd) : null, command, workspaceDir);
      if ("error" in cwdResolution) {
        return {
          success: false,
          ...(cwdResolution.exitCode !== undefined ? { exitCode: cwdResolution.exitCode } : {}),
          error: cwdResolution.error,
          command,
          output: "",
        };
      }
      const cwd = cwdResolution.cwd;
      // 每次调用都是新 shell：裸 `cd` 不会影响下一次调用。给模型一个明确提示，
      // 避免「cd 子目录 → 下一条命令在 workspace 根跑」的静默错位。
      const bareCdCommand = /^\s*cd(?:\s+[^\s;&|]+)?\s*;?\s*$/.test(command);
      const bareCdHint = bareCdCommand
        ? "注：cwd 不跨 shell_exec 调用持久化。请传 cwd 参数，或在同一条命令里用 `cd <dir> && <command>`。"
        : undefined;
      const timeoutSec = Math.min(Math.max(parseInt(String(params.timeout ?? "120"), 10) || 120, 1), 1200);

      // On Windows, replace python3 with python (python3 doesn't exist on Windows)
      let effectiveCommand = command;
      if (process.platform === "win32") {
        effectiveCommand = effectiveCommand.replace(/\bpython3\b/g, "python");
      }

      // ── Windows 上 `-c` / `-e` 内联代码保护（python -c 与 node -e 同理）──
      // 事故 1：`python -c "import os,json,...; print(str(d)[:800])"` 经 cmd.exe /c
      //   传递后引号被吃掉，稳定报 `SyntaxError: unterminated string literal`。
      // 事故 2（2026-10-07）：`node -e "const fs=require('fs');const files=..."`
      //   同样被 cmd.exe 吃掉引号，报 `[eval]:1 "const ^^^^ Unterminated string constant`。
      //   模型为此反复重试了 3 轮，最后放弃任务。
      // 这类失败是**确定性**的：同样的命令再跑一次还是会炸，属于纯粹浪费轮次。
      // 复杂内联代码一律拦下并给出替代方案；简单单行（如 `python -c "print(1)"`）仍放行。
      if (process.platform === "win32") {
        const INLINE_LANGS: Array<{ re: RegExp; name: string; ext: string }> = [
          { re: /\bpython3?\s+-c\s+(.+)$/is, name: "python -c", ext: "py" },
          { re: /\bnode(?:\.exe)?\s+(?:-e|--eval)\s+(.+)$/is, name: "node -e", ext: "mjs" },
        ];
        for (const lang of INLINE_LANGS) {
          const inlineMatch = effectiveCommand.match(lang.re);
          if (!inlineMatch) continue;
          // ★ 只取 `-c/-e` 后面**第一段引号包裹的内容**作为内联代码。
          // 事故 3（2026-10-07 15:2x）：`python --version && python -c "import docx; print('OK')"`
          // 被上一版规则误判为「复杂内联代码」而整条拦截 —— 那条命令其实无害，
          // 只是把 `&&` 之后的分号也算了进去。拦截过宽会让模型无路可走。
          const rawArgs = inlineMatch[1].trim();
          const quoted = rawArgs.match(/^"([^"]*)"/);
          const code = (quoted ? quoted[1] : rawArgs).trim();
          const quoteCount = quoted ? 2 : (code.match(/"/g) || []).length;
          const isComplex = code.includes(";") || quoteCount > 2 || /\n/.test(code);
          if (isComplex) {
            return {
              success: false,
              error:
                `Windows 下 \`${lang.name}\` 内联多行/含分号的代码会因 cmd.exe 引号处理而报语法错误` +
                `（Unterminated string / Invalid or unexpected token）。` +
                ` 请把代码写入 .${lang.ext} 文件再执行（先 file_write 创建脚本，再 \`${lang.name.split(" ")[0]} script.${lang.ext}\`）。`,
              command,
              cwd,
              hint: `改用脚本文件（工作目录见 cwd 字段）。注意：相对路径会落在 workspace 下。`,
            };
          }
        }
      }

      // Fix relative paths: LLM often generates "data/skills/..." but cwd
      // may already be inside data/workspace, causing path duplication.
      // Only replace if it's a relative path (not preceded by : or / or \)
      const projectRoot = path.resolve(__dirname, "..", "..", "..", "..");
      const skillsDir = path.join(projectRoot, "data", "skills");
      const skillsDirForward = skillsDir.replace(/\\/g, "/");
      // Match "data/skills/" only when NOT preceded by a path separator or drive letter
      effectiveCommand = effectiveCommand.replace(
        /(?<![:\\/])data[\\/]skills[\\/]/g,
        skillsDirForward + "/"
      );

      // ── 工作目录前缀重复修复 ──
      // 事故：cwd 已经是 data/workspace，模型却写成
      // "python data/workspace/fetch_ci_logs.py"，拼成
      // data\workspace\data\workspace\fetch_ci_logs.py，脚本找不到，
      // 连续两轮卡在同一处，用户被迫反复说「继续」。
      // 这里在 spawn 之前就把重复的 cwd 前缀剥掉。
      effectiveCommand = stripDuplicatedCwdPrefix(effectiveCommand, cwd);

      // ── WS-DUP 修复（2026-10-17 eval10 t02/t06/t08）：workspace 相对前缀剥除 + 父目录补齐 ──
      // 模型按 shell_exec 输出风格写 "data/workspace/eval10/x"（相对项目根），但
      // shell_exec 的 cwd 是 data/workspace 本身 → 在 cwd 下命中不了重复前缀分支，
      // `mkdir -p` 造出 data/workspace/data/workspace/… 嵌套目录树。原
      // stripDuplicatedCwdPrefix 只剥 cwd 自身前缀，覆盖不了这种情况。
      // 修法：cwd 为 workspace 时剥掉 "data/workspace/" 路径前缀；再对命令中
      // 裸相对路径引用的文件自动补齐父目录（仅对常规文件后缀），消除
      // 「目录不存在 → No such file → 模型加 mkdir 死循环」模式（t06 实例：
      // scheduler_execute 把 tick.txt 写到嵌套路径，shell_exec 直写正常路径
      // 失败 3 轮后才自行 mkdir）。
      const wsDir = getWorkspaceDir();
      effectiveCommand = collapseWorkspaceRootAlias(effectiveCommand, cwd, wsDir);
      // 只为**真实写目标**（重定向 / tee / touch）补父目录——绝不因程序参数建目录。
      ensureWriteTargetParents(effectiveCommand, cwd);

      // Strip outer double-quotes around Windows drive-letter paths. LLM often
      // wraps absolute paths in quotes ("D:\...") which, when passed through
      // cmd.exe /c, can confuse downstream tools (e.g. python sees a file
      // arg that still contains the opening quote).
      if (process.platform === "win32") {
        effectiveCommand = effectiveCommand.replace(
          /("[A-Za-z]:\\[^\s"]+")/g,
          (m) => m.slice(1, -1)
        );
      }

      // Resolve short script paths: LLM often generates "scripts/xxx.py" or
      // "scripts/xxx.py" without the full skill directory prefix. When the
      // referenced file doesn't exist relative to cwd, search under the
      // skills directory tree for a matching file.
      const scriptMatch = effectiveCommand.match(
        /\b(python|python3|node)\s+([^\s]+\.(?:py|js|mjs|ts))\b/
      );
      if (scriptMatch) {
        const scriptPath = scriptMatch[2].replace(/["']/g, "");
        const fullPath = path.resolve(cwd, scriptPath);
        if (!fs.existsSync(fullPath)) {
          // Search for the file under the skills directory tree
          const scriptBasename = path.basename(scriptPath);
          const found = findFileRecursive(skillsDir, scriptBasename);
          if (found) {
            const foundForward = found.replace(/\\/g, "/");
            effectiveCommand = effectiveCommand.replace(scriptPath, () => foundForward);
            console.log(`[shell_exec] Resolved short script path: ${scriptPath} -> ${foundForward}`);
          }
        }
      }

      // ── 安全校验：三档风险分级 ──
      // 用户明确要求：不能对所有命令都免审批，但极其危险的命令必须人工审批。
      //   blocked  → 命令注入特征（换行/反引号/命令替换）：硬拦，不给审批机会
      //   critical → 不可逆破坏（rm -rf /、mkfs、dd 写盘、关机…）：转人工审批
      //   caution  → 有副作用但可恢复：放行，仅标记
      //   safe     → 常规命令：直接执行，保持自动化能力
      const risk = assessShellCommand(effectiveCommand || command);
      // 由「总体安全等级」裁决：不同档位对同一条命令的处置不同
      // （严格档 critical 硬拦、一般档 critical 走审批、风险档仅拦不可逆操作）。
      const verdict = decideShellCommand(getActiveSecurityPolicy(), risk);
      if (verdict === "block") {
        // 恢复指引见 security 包 shellBlockGuidance：注入类硬拦在任何等级都放不开，
        // 必须给出「写脚本文件再执行 / execute_code」的替代路径，避免模型把
        // 「被安全策略拦」误判成「沙箱环境不可用」而原地打转或直接放弃
        // （v12 压测 Task 2 实证：$(...) 被 command_substitution 拦后 0 交付）。
        const hint = shellBlockGuidance(risk);
        return {
          success: false,
          error:
            `Command blocked by「${getActiveSecurityPolicy().label}」安全等级: ` +
            `${risk.reason ?? "命中高危规则"} (rule=${risk.rule ?? "unknown"})。` +
            hint,
          command,
          // 始终回传 cwd：模型需要知道命令在哪个目录执行，
          // 否则只能靠猜来写相对路径（历史上因此拼出重复前缀）。
          cwd,
        };
      }
      if (verdict === "approve") {
        // 走既有审批通道：llm-caller 会把它转成 pendingPermissions，
        // 用户批准后由 approveAndExecute 重新执行本 handler。
        const permMgr = registry?.resolveService<{
          requestPermission(operation: string, target: string, details: Record<string, unknown>, requestedBy?: string): { id: string; status: string; error?: string };
        }>("permissionManager");
        if (permMgr) {
          const perm = permMgr.requestPermission(
            "shell_exec",
            command,
            { risk: "critical", rule: risk.rule, reason: risk.reason, command },
            "tool",
          );
          if (perm.status === "denied") {
            return { success: false, error: `高危命令已被拒绝执行：${risk.reason ?? ""}`, command };
          }
          if (perm.status === "pending") {
            return {
              success: false,
              requiresPermission: true,
              requestId: perm.id,
              operation: "shell_exec",
              description: `执行高危 shell 命令（${risk.reason ?? "不可逆操作"}）`,
              target: command.slice(0, 200),
              error: `Awaiting approval: ${risk.reason ?? "该命令可能造成不可逆破坏"}`,
            };
          }
        } else {
          // 拿不到权限服务时采取保守策略：宁可不执行，也不放过高危命令
          return {
            success: false,
            error: `高危命令需人工审批，但权限服务不可用，已阻止执行：${risk.reason ?? ""} (rule=${risk.rule ?? "unknown"})`,
            command,
          };
        }
      }

      // ── 旧危险模式黑名单已移除（2026-10-07）──
      // 它是 shell-command-risk.ts 的遗留重复实现，带来两个真实问题：
      //  ① 误杀：`/rmdir\s+\/[sS]\s+\/[qQ]/i` 没有目标检查，
      //     连 `rmdir /s /q doc2md_out`（清理自己刚建的临时目录）都拦。
      //     实测模型因此卡住，改用 mkdir -p 又因 Unix 语法在 Windows 失败。
      //  ② 消息无用：只说「matched dangerous pattern」，不给规则名与命中的具体原因，
      //     模型无法据此调整，只能反复换命令重试。
      // 现在统一由 assessShellCommand() + decideShellCommand() 裁决：
      // 规则更全（整盘/根目录/注入/关机/磁盘写入…），消息带规则名、原因与当前安全等级。
      // hermes round4：assessShellCommand 还会在归一化命令上叠加 checkHardline
      // 硬线地板（任何安全等级都硬拦，见 security-level.ts decideShellCommand）。

      // ── 沙箱模式：经 SandboxManager 的 process 会话执行（P3-5 去旁路 2026-10-15）──
      // 旧实现旁路 manager 直连 new LocalSandboxBackend()：会话不复用、策略不一致、
      // 且与 execute_code 的沙箱语义分叉。现在统一走 manager（会话创建/销毁 +
      // 策略贯通）；manager 不可用时才回退旧旁路，保证行为不回退。
      if (params.sandbox === true) {
        // ── 解析 backend 参数（默认 process；支持 cloud 后端）──
        // 对标 hermes-agent 的 7 后端沙箱路由：process/docker/ssh/
        // singularity/modal/daytona/vercel_sandbox。此前 backend 硬编码
        // "process"，cloud 后端实现但无工具面路由（VERIFY-FAIL 修复）。
        const requestedBackend = String(params.backend || "process") as
          | "process" | "docker" | "ssh" | "singularity" | "modal" | "daytona" | "vercel_sandbox";
        const VALID_BACKENDS: string[] = ["process", "docker", "ssh", "singularity", "modal", "daytona", "vercel_sandbox"];
        if (!VALID_BACKENDS.includes(requestedBackend)) {
          return { success: false, error: `Invalid backend "${requestedBackend}". Must be one of: ${VALID_BACKENDS.join(", ")}` };
        }
        const SANDBOX_POLICY: SandboxPolicy = {
          allowNetwork: false,
          allowFileSystem: true, // 脚本需读写工作区
          allowSubprocess: true, // shell 本身即子进程，无法在本地后端强制阻断
          maxExecutionTime: timeoutSec * 1000,
          maxMemoryMB: 512,
          allowedHosts: [],
          allowedPaths: [cwd],
        };
        const shellWrap = process.platform === "win32"
          ? [process.env.ComSpec || "cmd.exe", "/c", effectiveCommand]
          : [resolvePosixShell().shell, "-c", effectiveCommand];
        let managerRouted = false;
        if (sandboxManager) {
          try {
            const session = await sandboxManager.createSession({
              backend: requestedBackend,
              timeoutMs: timeoutSec * 1000,
              policy: SANDBOX_POLICY,
            });
            const result = await sandboxManager.execute(session.id, shellWrap, {
              timeoutMs: timeoutSec * 1000,
              workdir: cwd,
              maxOutputBytes: 5 * 1024 * 1024,
            });
            await sandboxManager.destroySession(session.id);
            managerRouted = true;
            return {
              success: result.success,
              output: result.stdout.slice(0, MAX_CAPTURE_CHARS),
              stderr: result.stderr.slice(0, MAX_CAPTURE_CHARS) || undefined, // R41：与 output 同上限，交给下游 spill
              exitCode: result.exitCode,
              timedOut: result.timedOut,
              error: result.error,
              sandboxed: true,
              backend: "process-manager",
              command,
              // 沙箱路径同样要带退出码语义（grep=1 不是错误、137=OOM 等）
              ...shellResultAnnotations(
                command,
                result.exitCode,
                [result.stdout, result.stderr].filter(Boolean).join("\n"),
              ),
            };
          } catch (err) {
            // manager 会话失败 → 回退旧旁路（LocalSandboxBackend 直连）
            process.stderr.write(`[shell_exec] manager-routed sandbox failed, falling back to LocalSandboxBackend: ${err instanceof Error ? err.message : String(err)}\n`);
          }
        }
        const backend = new LocalSandboxBackend();
        try {
          const result = await backend.execute(shellWrap, {
            timeoutMs: timeoutSec * 1000,
            workdir: cwd,
            policy: SANDBOX_POLICY,
            maxOutputBytes: 5 * 1024 * 1024,
          });
          await backend.dispose();
          return {
            success: result.success,
            output: result.stdout.slice(0, MAX_CAPTURE_CHARS),
            stderr: result.stderr.slice(0, MAX_CAPTURE_CHARS) || undefined, // R41：与 output 同上限，交给下游 spill
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            error: result.error,
            sandboxed: true,
            backend: managerRouted ? "process-manager" : "process-legacy",
            command,
            ...shellResultAnnotations(
              command,
              result.exitCode,
              [result.stdout, result.stderr].filter(Boolean).join("\n"),
            ),
          };
        } catch (err) {
          await backend.dispose();
          return {
            success: false,
            error: `Sandbox execution failed: ${err instanceof Error ? err.message : String(err)}`,
            sandboxed: true,
            command,
          };
        }
      }

      // Build PATH with Python and Node.js locations (auto-discovered)
      const pythonPaths = findPythonPaths();
      const existingPath = process.env.PATH || process.env.Path || "";
      const extendedPath = [...pythonPaths, existingPath].join(path.delimiter);

      // ★ R30 多平台： Alpine / 最小镜像只有 /bin/sh，没有 bash。
      // resolvePosixShell() 探测一次并缓存；无 bash 时 pipestatus=false，
      // 下方的 PIPESTATUS eval 包装自动降级为顶层 $? 路径（不产生 dash 语法错误）。
      const posixShell = process.platform === "win32" ? null : resolvePosixShell();
      const shell = process.platform === "win32"
        ? (process.env.ComSpec || "cmd.exe")
        : posixShell!.shell;
      // ★ Windows 下先切 UTF-8 代码页。cmd.exe 默认 GBK(936)，
      // 中文报错信息会以乱码返回（实测「系统找不到指定的路径」变成
      // 「ϵͳ�Ҳ���ָ�����·��」），模型完全无法解读错误含义，
      // 只能反复换命令重试。chcp 只影响本次子进程，开销可忽略。
      const cmdForRun = process.platform === "win32"
        ? `chcp 65001 >nul & ${effectiveCommand}`
        : effectiveCommand;
      // ── PIPESTATUS 捕获（2026-11-19，hermes base_session_env.py 移植）──
      // 痛点（v18/v19 压测反复实证）：`pnpm test | tail -20` 全红时 tail 报 0，
      // 证据账本把退出码判为「被管道掩盖」，验证门反复 nudge「不要接管道」，
      // 模型收不了尾。
      // hermes 方案：把捕获指令拼进 **eval 字符串内部**——eval 会重置外部
      // 的 $? 与 PIPESTATUS（实测：eval 后下一行 PIPESTATUS 已清空），捕获
      // 必须发生在 eval 参数内。单命令双赋值 `rc=$? ps=("${PIPESTATUS[@]}")`
      // 同样必须（`;` 分隔的第二个赋值命令会重置数组）。
      // 捕获后 printf 标记行到 stdout 尾部，Node 侧解析并剥除；顶层退出码
      // 仍是命令自身的 rc（exit $__evo_rc），对上层完全透明。
      // 仅 bash（POSIX）生效；Windows cmd 与无 bash 的 /bin/sh 路径走原样命令，
      // 退出码由顶层 $? 给出（不产生 dash/ash 不认识的 PIPESTATUS 语法）。
      let pipelineStatusCapture: number[] | null = null;
      const shellArgs = process.platform === "win32"
        ? ["/c", cmdForRun]
        : ["-c", (!posixShell!.pipestatus ? effectiveCommand : (() => {
            const escaped = cmdForRun.replace(/'/g, `'\\''`);
            return (
              `eval '${escaped}\n` +
              `__evo_rc=$? __evo_ps=("\${PIPESTATUS[@]}")'\n` +
              `printf '__EVO_PS__<%s>\\n' "\${__evo_ps[*]}"\n` +
              `exit $__evo_rc`
            );
          })())];

      // ── 后台模式（对标 Hermes terminal(background=true)）──
      // spawn 后立即返回 session_id；输出进 ProcessRegistry 滚动缓冲，
      // 退出时 markCompleted（notify=true 时排一条完成通知）。
      // 不套 PIPESTATUS eval：后台进程的退出码就是命令自身退出码。
      if (params.background === true) {
        const bgArgs = process.platform === "win32" ? ["/c", cmdForRun] : ["-c", effectiveCommand];
        let child: import("child_process").ChildProcess;
        try {
          child = spawn(shell, bgArgs, {
            cwd,
            env: { ...process.env, PYTHONIOENCODING: "utf-8", Path: extendedPath, PATH: extendedPath },
            // stdin 接管道：process_manage 的 write/submit/close 需要它
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            detached: process.platform !== "win32",
          });
        } catch (err) {
          return {
            success: false,
            error: `Failed to spawn background command: ${err instanceof Error ? err.message : String(err)}`,
            command,
            cwd,
          };
        }

        // ── 后台通知语义（对齐 hermes terminal.notify）──
        // bool=true → 退出时通知一次；字符串数组 → 输出行命中模式时通知（限速/熔断在
        // ProcessRegistry 内）；两者互斥，显式 notify 优先，legacy watch_patterns 兜底。
        const notifyRaw = params.notify;
        const legacyPatterns = Array.isArray(params.watch_patterns) ? params.watch_patterns : null;
        let notifyOnComplete = false;
        let watchPatterns: string[] = [];
        if (notifyRaw === true) {
          notifyOnComplete = true;
        } else if (Array.isArray(notifyRaw)) {
          watchPatterns = notifyRaw.filter((p): p is string => typeof p === "string" && p.length > 0);
        } else if (legacyPatterns) {
          watchPatterns = legacyPatterns.filter((p): p is string => typeof p === "string" && p.length > 0);
        }

        const callContext = getCurrentToolCallContext();
        const bgSession = processRegistry.register({
          command: effectiveCommand,
          sessionKey: callContext?.sessionId ?? "",
          pid: child.pid ?? null,
          process: child,
          cwd,
          notifyOnComplete,
          watchPatterns,
        });
        child.stdout?.on("data", (data: Buffer) => processRegistry.appendOutput(bgSession.id, data.toString()));
        child.stderr?.on("data", (data: Buffer) => processRegistry.appendOutput(bgSession.id, data.toString()));
        child.on("close", (code) => processRegistry.markCompleted(bgSession.id, code));
        child.on("error", (err) => {
          processRegistry.appendOutput(bgSession.id, `\n[spawn error] ${err.message}\n`);
          processRegistry.markCompleted(bgSession.id, null, "failed_start");
        });

        return {
          success: true,
          status: "running",
          background: true,
          sessionId: bgSession.id,
          pid: child.pid ?? null,
          command,
          cwd,
          notifyOnComplete,
          watchPatterns,
          note:
            `Background process started (session_id=${bgSession.id}). ` +
            `Use process_manage action=poll/wait/log/write/submit/close/kill with this session_id. ` +
            `Do NOT re-run the command.`,
        };
      }

      // ── 使用 spawn 实现异步执行 + 进度反馈 ──
      return new Promise((resolve) => {
        console.log(`[shell_exec] Running: ${effectiveCommand} (cwd: ${cwd}, timeout: ${timeoutSec}s)`);

        const child = spawn(shell, shellArgs, {
          cwd,
          env: { ...process.env, PYTHONIOENCODING: "utf-8", Path: extendedPath, PATH: extendedPath },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          // POSIX：子进程成为进程组组长，超时时 killDescendants 才能整组击杀
          // 后代进程（只 kill bash 会留下孤儿——v16 压测 fork 炸弹实证）。
          detached: process.platform !== "win32",
        });

        // R32（同族 B）：R31 只在 execute_code 路径用了 StringDecoder，主路径
        // 仍逐 chunk data.toString() —— 多字节 CJK/emoji 跨 chunk 边界会被拆成
        // 非法 UTF-8 → 替换字符，腐蚀模型看到的输出。每流一个 decoder，
        // close 时 end() flush 残尾。
        const stdoutDecoder = new StringDecoder("utf-8");
        const stderrDecoder = new StringDecoder("utf-8");
        let stdout = "";
        let stderr = "";
        let stdoutCapReached = false;
        let stderrCapReached = false;
        let lastProgressTime = Date.now();
        const startTime = Date.now();
        const PROGRESS_INTERVAL = 30000; // 30s

        child.stdout?.on("data", (data: Buffer) => {
          const chunk = stdoutDecoder.write(data);
          stdout += chunk;
          if (stdout.length > 5 * 1024 * 1024) { // 5MB limit
            try { child.stdout?.destroy(); } catch {}
            // ★ R41（hermes efcbd46029）：采集上限必须如实告知——否则下游会把
            //   这份残本当全文落盘并写 "Full text saved"。用字段而非内联标记，
            //   避免误触 isTruncatedOrSpilled 跳过 spill。
            stdoutCapReached = true;
          }

          // 每30秒输出进度反馈
          const now = Date.now();
          if (now - lastProgressTime >= PROGRESS_INTERVAL) {
            const lines = stdout.split("\n").filter(Boolean);
            const lastLines = lines.slice(-3).join(" | ");
            const progressMsg = `⏳ [shell_exec ${Math.floor((now - startTime) / 1000)}s] 最新输出: ${lastLines.slice(0, 200)}`;
            console.log(progressMsg);
            lastProgressTime = now;
          }
        });

        child.stderr?.on("data", (data: Buffer) => {
          stderr += stderrDecoder.write(data);
          if (stderr.length > 5 * 1024 * 1024) {
            try { child.stderr?.destroy(); } catch {}
            stderrCapReached = true;
          }
        });

        child.stdout?.on("error", (err: Error) => {
          process.stderr.write(`[shell-media-tools] stdout error: ${err.message}\n`);
        });

        child.stderr?.on("error", (err: Error) => {
          process.stderr.write(`[shell-media-tools] stderr error: ${err.message}\n`);
        });

        // 超时计时器
        let resolved = false;
        let drainTimer: ReturnType<typeof setTimeout> | undefined;

        // ★ 后台进程持有 stdout/stderr 导致 close 永不触发（会话实证）：
        //   `nohup foo & echo STARTED; sleep 3; pgrep...` 的前台 shell 在几秒内
        //   exit(0)，但若后台进程未重定向输出，它继承的管道一直打开，Node 的
        //   `close` 要等所有管道关闭才触发 → 工具白等满 timeout（120s），
        //   partialOutput 显示命令其实早已完成。exit 事件在 shell 退出时立即
        //   触发，这里用它兜底：给 250ms 排空残尾，若 close 还没来就按 exit 的
        //   退出码收尾，并把后台进程仍持有管道的事实告知模型（避免重复启动）。
        const finalizeFromExit = (code: number | null, signal: NodeJS.Signals | null) => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timer);
            if (drainTimer) clearTimeout(drainTimer);
            resolveResult(code, signal, true);
          }
        };

        const resolveResult = (code: number | null, signal: NodeJS.Signals | null, backgroundPipeHeld = false) => {
          // R32：flush 跨 chunk 残留的不完整 UTF-8 序列。
          const outTail = stdoutDecoder.end();
          if (outTail) stdout += outTail;
          const errTail = stderrDecoder.end();
          if (errTail) stderr += errTail;
          // ── 解析 PIPESTATUS 标记行（POSIX 包装路径才有）并从输出中剥除 ──
          // 模型不该看到 __EVO_PS__ 行——它是账本侧的元数据，不是命令输出。
          let displayStdout = stdout;
          if (process.platform !== "win32") {
            const m = /__EVO_PS__<([0-9,\s]*)>/.exec(stdout);
            if (m) {
              pipelineStatusCapture = m[1]
                .split(/[\s,]+/)
                .filter((s) => s.length > 0)
                .map((s) => parseInt(s, 10))
                .filter((n) => Number.isFinite(n));
              displayStdout = stdout.replace(/__EVO_PS__<[0-9,\s]*>\n?/, "");
            }
          }
          const output = displayStdout.trim();
          const errorOutput = stderr.trim();
          console.log(`[shell_exec] Exit code ${code}, output: ${output.length} chars${pipelineStatusCapture ? `, pipestatus: [${pipelineStatusCapture.join(",")}]` : ""}`);
          // ★ 2026-11-26（对标 hermes terminal_tool_result.py / terminal_hints.py）：
          //   grep/diff/test 的 1、git 的「常常正常」、137=OOM、command not found、
          //   掩盖成功这类信号此前一律只给裸数字，模型要自己猜，常常白烧一轮。
          //   这里追加 exit_code_meaning / hint 两个**可选**字段（绝不改退出码），
          //   并把 bareCdHint 合并进去（原先 `hint` 键会与之互斥，二者都要给时
          //   后者覆盖前者）。注意 exit_code_meaning 只是「给模型看的语义」，
          //   不等于「不是错误」——只有 grep/diff/test 这类才打 non_error_exit。
          //   close 回调的 code 可能为 null（被信号终止且无退出码）——按 -1 归因，
          //   与下方 exitCode 字段的既有语义一致；但信号名本身必须透传，
          //   否则「被 SIGKILL 杀死」这条唯一事实会丢（v34 T4 实证：模型
          //   `pkill -f` 误杀自己的 shell，只收到 exitCode:null 无从判断）。
          const annotations = shellResultAnnotations(
            command,
            code ?? -1,
            [output, errorOutput].filter(Boolean).join("\n"),
            signal,
          );
          const pipeNote = backgroundPipeHeld
            ? "前台命令已结束，但有后台进程继承了 stdout/stderr 管道未关闭（通常是 `cmd &` 未重定向输出）。" +
              "后台进程仍在运行——不要仅凭本结果重启它；用 process_manage 或 pgrep 确认状态。"
            : undefined;
          // 合并顺序：注解 hint → bareCdHint → 管道上游失败 → pipeNote，后者覆盖前者（后者更关键）。
          const hints: Record<string, unknown> = { ...annotations };
          if (bareCdHint) hints.hint = bareCdHint;
          // ★ 会话实证：`apt-get install ... | tail` 顶层 exitCode 0（tail 成功），
          //   pipelineStatus=[100,0] 才是 apt 的真实失败。不显式告警，模型会把
          //   success:true 读成「安装成功」并反复换 sudo/pip 变体重试。
          const pipelineHint = annotatePipelineFailure(pipelineStatusCapture, code ?? -1);
          if (pipelineHint) hints.hint = pipelineHint;
          if (pipeNote) hints.hint = pipeNote;
          if (code === 0) {
            resolve({
              success: true,
              // 显式带 exitCode，避免调用方用 `?? 0` 猜测成功——证据账本要读真值。
              exitCode: 0,
              // ★ 2026-11-19（hermes PIPESTATUS 移植）：管道各段退出码，
              // 供证据账本做管道首段归因（`pnpm test | tail` 全红不再被
              // tail 的 0 掩盖）。仅 POSIX 包装路径非空。
              pipelineStatus: pipelineStatusCapture ?? undefined,
              output: withEbusyHint(output.slice(0, MAX_CAPTURE_CHARS)),
              // ★ R41（hermes efcbd46029 同源）：旧实现把 stderr 砍到 5000 字符，
              //   而下游 sanitizeExecResult 的 spill 阈值是 48K——stderr 永远进不了
              //   spill，5000 之后被静默丢弃。现在 stderr 用与 output 相同的捕获
              //   上限，截断/落盘/头尾保留交给下游统一处理。
              stderr: withEbusyHint(errorOutput.slice(0, MAX_CAPTURE_CHARS)) || undefined,
              command,
              cwd,
              backgroundPipeHeld: backgroundPipeHeld || undefined,
              captureLimitReached: stdoutCapReached || stderrCapReached || undefined,
              ...hints,
            });
          } else {
            resolve({
              success: false,
              exitCode: code,
              pipelineStatus: pipelineStatusCapture ?? undefined,
              error: withEbusyHint((errorOutput.slice(0, 10000) || output.slice(0, 10000))),
              output: withEbusyHint(output.slice(0, MAX_CAPTURE_CHARS)),
              // ★ R41：失败分支旧实现**没有 stderr 字段**（下游 spill 看不到错误流），
              //   且 error 被硬切到 10K。现在带完整 stderr，由 sanitizeExecResult
              //   统一头尾截断 + spill（error 仍作摘要）。
              stderr: withEbusyHint(errorOutput.slice(0, MAX_CAPTURE_CHARS)) || undefined,
              command,
              cwd,
              backgroundPipeHeld: backgroundPipeHeld || undefined,
              captureLimitReached: stdoutCapReached || stderrCapReached || undefined,
              ...hints,
            });
          }
        };

        // exit 早于 close：shell 退出即触发，即使后台进程仍持有管道。
        child.on("exit", (code, signal) => {
          // 给 stdout/stderr 250ms 排空残尾；正常情况下 close 会先到并接手。
          drainTimer = setTimeout(() => finalizeFromExit(code, signal), 250);
          drainTimer.unref?.();
        });

        const timer = setTimeout(() => {
          if (!resolved) {
            resolved = true;
            if (drainTimer) clearTimeout(drainTimer);
            // SIGTERM → 5s 后 SIGKILL + 幸存者复查，全在 killChildProcessTree 内部
            killDescendants(child, "shell_exec");
            const partial = stdout.slice(-2000);
            const progressSeconds = Math.floor((Date.now() - startTime) / 1000);
            console.log(`[shell_exec] TIMEOUT after ${timeoutSec}s, partial output: ${stdout.length} chars`);
            resolve({
              success: false,
              timedOut: true,
              timeout: timeoutSec,
              output: stdout.slice(0, MAX_CAPTURE_CHARS),
              partialOutput: partial,
              error: `命令执行超时 (${timeoutSec}秒)，已运行约 ${progressSeconds} 秒。部分输出已保留。`,
              // ★ 2026-12-18：旧文案断言「进度已保存、会自动从检查点恢复」——
              //   shell_exec 超时只杀进程树，既不落盘检查点也不恢复脚本状态。
              //   会话实证：模型信以为真，反复用相同 find / 命令重试，白烧 14×120s。
              resumeHint:
                "命令已被终止（整棵进程树）。shell_exec 不会保存脚本检查点，原样重跑不会自动续接。" +
                "先按上面 partialOutput 判断已完成到哪一步；全盘 find 之类的扫描改用缩小范围 + maxdepth，" +
                "或用 background=true 启动长任务后通过 process_manage poll/log 查看进度。",
              command,
            });
          }
        }, timeoutSec * 1000);

        child.on("close", (code, signal) => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timer);
            if (drainTimer) clearTimeout(drainTimer);
            resolveResult(code, signal, false);
          }
        });

        child.on("error", (err) => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timer);
            console.log(`[shell_exec] Process error: ${err.message}`);
            resolve({ success: false, error: err.message, command });
          }
        });
      });
    }
  );

  // ── music：复合音乐工具（action 判别）──
  // 合并自原 music_search（搜索歌手热门歌曲，播放意图）与 music_download
  // （下载音乐）：一个工具 + action 字段，保持 schema 紧凑、降低每轮 token 成本。

  /** 原 music_search */
  const handleMusicSearch = async (params: Record<string, unknown>) => {
    const artist = String(params.artist || "");
    const limitRaw = Number(params.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 10;
    if (!artist) return { success: false, error: "Artist name is required" };
    // Return structured data that the LLM will format into a nice list
    return JSON.stringify({
      artist,
      hint: `Search for ${artist}'s hit songs using web_search, then format the results as a numbered list with clickable links to NetEase Cloud Music (https://music.163.com/#/search/m/?s=${encodeURIComponent(artist)}+歌名&type=1). Do NOT download any files.`,
      neteaseSearchUrl: `https://music.163.com/#/search/m/?s=${encodeURIComponent(artist)}&type=1`,
      limit,
    });
  };

  /** 原 music_download */
  const handleMusicDownload = async (params: Record<string, unknown>) => {
    const query = String(params.query || "");
    if (!query) return { success: false, error: "Query (song name or URL) is required" };
    const audioFormat = String(params.audioFormat || "mp3");
    const quality = String(params.quality || "320");

    const workspaceDir = getWorkspaceDir();
    const outputDir = path.join(workspaceDir, "downloads");
    const pythonPaths = findPythonPaths();
    const existingPath = process.env.PATH || process.env.Path || "";
    const extendedPath = [...pythonPaths, existingPath].join(path.delimiter);

    // Check if query is a URL — if so, use video_download with extractAudio
    const isUrl = /^https?:\/\//i.test(query);

    // SSRF 防护：当 query 是 URL 时阻止访问内网/元数据端点
    if (isUrl) {
      const ssrfReason = await checkSsrf(query);
      if (ssrfReason) {
        return { success: false, error: `URL blocked by security policy: ${ssrfReason}`, url: query };
      }
    }

    if (isUrl) {
      // Use video download script with extractAudio=true
      const script = generateVideoDownloadScript({
        url: query,
        outputDir,
        extractAudio: true,
        audioFormat,
      });
      const scriptPath = path.join(workspaceDir, `_music_dl_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.py`);
      fs.writeFileSync(scriptPath, script, "utf-8");

      try {
        const result = await runPythonScriptAsync(
          path.basename(scriptPath),
          workspaceDir,
          { ...process.env, PYTHONIOENCODING: "utf-8", Path: extendedPath, PATH: extendedPath },
          300000,
        );
        const match = result.match(/\[RESULT\](.*?)\[\/RESULT\]/s);
        if (match) {
          try {
            const parsed = JSON.parse(match[1]);
            return { success: true, ...parsed };
          } catch (jsonErr) {
            return {
              success: false,
              error: `下载脚本输出的 [RESULT] 标记不是合法 JSON：${jsonErr instanceof Error ? jsonErr.message : String(jsonErr)}`,
              output: result.slice(-2000),
            };
          }
        }
        // 无结果标记 = 未真正完成，如实报失败（勿再返回 success:true）
        return {
          success: false,
          error: "下载脚本未产出 [RESULT] 结果标记，可能执行失败或超时；以下为原始输出尾部：",
          output: result.slice(-2000),
        };
      } catch (err: any) {
        const stderr = err.stderr?.toString() || err.message || String(err);
        return { success: false, error: stderr.slice(0, 5000) };
      } finally {
        try { fs.unlinkSync(scriptPath); } catch { /* non-critical */ }
      }
    } else {
      // Search and download music
      const script = generateMusicDownloadScript({
        query,
        outputDir,
        audioFormat,
        quality,
      });
      const scriptPath = path.join(workspaceDir, `_music_dl_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.py`);
      fs.writeFileSync(scriptPath, script, "utf-8");

      try {
        const result = await runPythonScriptAsync(
          path.basename(scriptPath),
          workspaceDir,
          { ...process.env, PYTHONIOENCODING: "utf-8", Path: extendedPath, PATH: extendedPath },
          300000,
        );
        const match = result.match(/\[RESULT\](.*?)\[\/RESULT\]/s);
        if (match) {
          try {
            const parsed = JSON.parse(match[1]);
            return { success: true, ...parsed };
          } catch (jsonErr) {
            return {
              success: false,
              error: `下载脚本输出的 [RESULT] 标记不是合法 JSON：${jsonErr instanceof Error ? jsonErr.message : String(jsonErr)}`,
              output: result.slice(-2000),
            };
          }
        }
        // 无结果标记 = 未真正完成，如实报失败（勿再返回 success:true）
        return {
          success: false,
          error: "下载脚本未产出 [RESULT] 结果标记，可能执行失败或超时；以下为原始输出尾部：",
          output: result.slice(-2000),
        };
      } catch (err: any) {
        const stderr = err.stderr?.toString() || err.message || String(err);
        return { success: false, error: stderr.slice(0, 5000) };
      } finally {
        try { fs.unlinkSync(scriptPath); } catch { /* non-critical */ }
      }
    }
  };

  executor.registerTool(
    "music",
    {
      name: "music",
      description:
        "复合音乐工具（composite music tool），通过 action 参数选择具体操作。" +
        "actions: " +
        "search（默认，搜索歌手热门歌曲并返回可播放链接列表；用于用户想听歌而非下载的场景） / " +
        "download（搜索并下载音乐，用 yt-dlp + ffmpeg 从视频平台提取音频，支持歌名/歌手或直链 URL，返回 MP3 文件路径）。",
      parameters: {
        action: {
          type: "string",
          description: "音乐操作类型：search（默认，搜索歌曲）/ download（下载音乐）",
          required: false, default: "search",
          enum: ["search", "download"],
        },
        artist: { type: "string", description: "歌手名（search 使用）", required: false },
        limit: { type: "number", description: "返回歌曲数量（默认 10）（search 使用）", required: false },
        query: { type: "string", description: "歌曲名、歌手，或音乐 URL（download 使用）", required: false },
        audioFormat: { type: "string", description: "音频格式：'mp3'、'flac'、'aac'（默认 mp3）（download 使用）", required: false },
        quality: { type: "string", description: "音频质量：'128'、'192'、'320' kbps（默认 320）（download 使用）", required: false },
      },
    },
    async (params: Record<string, unknown>) => {
      const action = String(params.action || "search");
      if (action === "search") return await handleMusicSearch(params);
      if (action === "download") return await handleMusicDownload(params);
      return { success: false, error: `未知 music action: ${action}（仅支持 search / download）` };
    },
    // checkFn: 原 music_search / music_download 均无 checkFn（始终可用）
    () => true
  );

  // ── execute_code: 在沙箱中执行代码（一等公民工具） ──
  // 借鉴 OpenHands/SWE-agent 的 code execution as first-class 工具理念。
  // 路由到 SandboxManager（Docker 后端，安全加固：read-only rootfs / cap-drop=ALL /
  // network=none / memory+cpu 限制 / nobody 用户 / tmpfs noexec），Docker 不可用时
  // 返回明确错误而非静默降级到宿主机执行。
  // 自动管理会话生命周期：首次调用创建会话，后续复用；空闲 10 分钟后自动销毁。
  const sandboxManager = registry?.resolveService<{
    createSession(config: {
      backend: "docker" | "ssh" | "process" | "singularity" | "modal" | "daytona" | "vercel_sandbox";
      timeoutMs?: number;
      /** P3-5：process 软沙箱会话携带 SandboxPolicy（尽力执行） */
      policy?: SandboxPolicy;
    }): Promise<{ id: string }>;
    executeScript(
      sessionId: string,
      script: string,
      options?: { interpreter?: string; timeoutMs?: number }
    ): Promise<{ success: boolean; exitCode: number; stdout: string; stderr: string; durationMs: number; timedOut: boolean; error?: string }>;
    /** P3-5 去旁路：shell_exec.sandbox 经 manager 会话执行 */
    execute(
      sessionId: string,
      command: string[],
      options?: { timeoutMs?: number; workdir?: string; maxOutputBytes?: number }
    ): Promise<{ success: boolean; exitCode: number; stdout: string; stderr: string; durationMs: number; timedOut: boolean; error?: string }>;
    destroySession(sessionId: string): Promise<void>;
    listBackends(): Promise<Array<{ type: string; available: boolean }>>;
  }>("sandboxManager");

  // 会话持久代码 kernel（code-kernel.ts，Hermes code_kernel 对齐）：
  // execute_code persistent:true 走常驻解释器，变量跨调用存活。
  const codeKernel = registry?.resolveService<{
    executeCell(options: KernelExecuteOptions): Promise<KernelCellResult>;
  }>("codeKernel");

  // 沙箱会话缓存：executor 进程内复用同一个沙箱会话（P3-5：后端可配置，docker 缺失时降级 process）
  let sandboxSessionId: string | null = null;
  let sandboxSessionBackend: "docker" | "ssh" | "process" | "singularity" | "modal" | "daytona" | "vercel_sandbox" | null = null;
  let sandboxSessionCreatedAt = 0;
  const SANDBOX_SESSION_TTL_MS = 10 * 60 * 1000; // 10 分钟空闲后销毁
  // 会话创建互斥锁：串行化会话创建，防止并发调用各自创建会话产生孤儿
  let sessionCreatePromise: Promise<void> | null = null;

  /**
   * Programmatic Tool Calling：把多步工具流水线折叠为单次推理调用。
   *
   * 设计（对标 Hermes 的 run_in_sandbox 产品化方向）：
   * - 模型写一段脚本（默认 Node.js ESM），脚本内可调用 allowlist 内的工具
   *   （读文件、写文件、搜索、补丁、记忆等），一次推理完成原先需要 N 轮
   *   LLM 往返的多步流水线
   * - 代码在 LocalSandboxBackend（软沙箱）中执行：继承宿主 Node 环境可跑 ESM，
   *   但受 workspace 路径校验与 120s 超时约束；Docker 后端可用时可切硬隔离
   * - 审计：执行记录（脚本 hash + 调用统计 + 耗时 + session/run 归属）写
   *   data/logs/programmatic-calls.jsonl，走 atomicWriteFile 约定
   * - 安全（P1，对标 Hermes code_execution_rpc.py）：硬 allowlist ∩ 启用工具、
   *   per-run RPC token（常量时间校验）、总调用预算、子进程 env 清洗；
   *   原黑名单保留作纵深防御。注意 programmatic 仍是**软沙箱**：脚本可自行
   *   import node:child_process / fetch，env 清洗只防密钥被动泄漏。
   * - service-gated：依赖 registry 中的 sandboxManager 与 executor 服务，缺任一
   *   返回明确错误而非静默失败
   */

  /**
   * 程序化脚本侧的禁用规则。
   *
   * 合并前黑名单按「工具名」精确匹配（只禁 email_send / git_push / git_commit /
   * dlq_retry_batch 等个别工具）。工具合并为复合工具后，一个名字覆盖多个 action，
   * 若仍按名字禁会**过度封禁**——例如禁掉整个 email 会让脚本无法列账户/读收件箱，
   * 禁掉整个 git 会让脚本无法查 status/diff/log，属于功能回归。
   * 故改为 (工具名, action) 二元规则，精确还原合并前的封禁语义。
   */
  type ProgrammaticForbiddenRule = { tool: string; action?: string };

  const PROGRAMMATIC_FORBIDDEN_RULES: ReadonlyArray<ProgrammaticForbiddenRule> = [
    { tool: "shell_exec" },
    // process_manage 可控制/终止后台进程，等同 shell 能力，程序化脚本不得调用。
    { tool: "process_manage" },
    { tool: "execute_code" },
    // git：合并前是 git_push / git_commit 两个工具，合并后是 git 复合工具的两个 action。
    // 两条规则并存，避免合并落地前后出现封禁空窗。
    { tool: "git_push" },
    { tool: "git_commit" },
    { tool: "git", action: "push" },
    { tool: "git", action: "commit" },
    // email：合并前是 email_send 单工具，合并后是 email 复合工具的 send action。
    { tool: "email_send" },
    { tool: "email", action: "send" },
    // dlq_retry_batch：合并前是独立工具，合并后是 scheduler 复合工具的 retry_dlq action。
    { tool: "dlq_retry_batch" },
    { tool: "scheduler", action: "retry_dlq" },
    { tool: "webhook_send" },
    { tool: "mcp_toggle_tool" },
    { tool: "approve" },
    { tool: "reject" },
    { tool: "device_pairing_approve" },
    { tool: "kill_task" },
  ];

  /** 整体禁用的工具名（供生成脚本的 FORBIDDEN 集合与文档使用） */
  const PROGRAMMATIC_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set(
    PROGRAMMATIC_FORBIDDEN_RULES.filter((r) => r.action === undefined).map((r) => r.tool)
  );

  /**
   * 程序化脚本的硬 allowlist（Hermes `SANDBOX_ALLOWED_TOOLS` 语义，P1）。
   *
   * 主门是「白名单」，黑名单仅作纵深防御：
   * - 只收录搜索/读取/写入/列表/补丁类低危工具；
   * - shell / 浏览器 / 邮件 / 调度 / 审批 / 委派 / 生成类一律不放；
   * - 运行时再与 executor.isToolEnabled() 取交集（checkFn=false 的工具不暴露）；
   * - 不实现 Hermes「交集为空则回退全量」的 fail-open —— 这里失败即关闭。
   */
  const PROGRAMMATIC_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
    // 搜索 / 读取 / 列表
    "code_search",
    "file_list",
    "file_read",
    "session_search",
    "skill_list",
    "skill_view",
    "todo_list",
    "web_fetch",
    "web_search",
    // 写入 / 补丁（workspace 路径约束仍在 file 工具内部生效）
    "apply_patch",
    "file_write",
    // 记忆（P4 起 patch/remove 已走唯一匹配闸门）
    "memory",
  ]);

  /**
   * 子进程环境变量白名单（P1 env 清洗）。
   *
   * 只传解释器运行必需项 + RPC token；.env 里的 provider key / 令牌不继承。
   * 注意这是「软沙箱」：脚本本身仍可 import node:child_process / fetch，
   * 清洗的目标是避免密钥**被动泄漏**，不是对脚本做系统级隔离。
   */
  const PROGRAMMATIC_ENV_ALLOW: readonly string[] = [
    "PATH", "HOME", "LANG", "TMPDIR", "TEMP", "TMP", "SHELL", "PWD",
    "SystemRoot", "SYSTEMROOT", "WINDIR", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
    "PATHEXT", "COMSPEC", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
  ];

  /** 构建程序化脚本子进程环境：白名单字段 + LC_* + per-run RPC token */
  const buildProgrammaticEnv = (rpcToken: string): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (PROGRAMMATIC_ENV_ALLOW.includes(key) || key.startsWith("LC_")) env[key] = value;
    }
    env.EVOCLAW_RPC_TOKEN = rpcToken;
    return env;
  };

  /** 总调用预算：默认 50（Hermes DEFAULT_MAX_TOOL_CALLS），env 可调 */
  const resolveMaxToolCalls = (): number => {
    const raw = parseInt(String(process.env.EVOCLAW_PROGRAMMATIC_MAX_TOOL_CALLS ?? ""), 10);
    return Number.isFinite(raw) && raw >= 0 ? raw : 50;
  };

  /** 判断一次程序化工具调用是否被禁用（action 缺省表示该工具整体禁用） */
  const isProgrammaticForbidden = (toolName: string, action?: unknown): boolean => {
    const act = typeof action === "string" ? action : undefined;
    return PROGRAMMATIC_FORBIDDEN_RULES.some(
      (r) => r.tool === toolName && (r.action === undefined || r.action === act)
    );
  };

  /** allowlist ∩ 已注册且 checkFn 通过 ∩ !整体禁用 */
  const isProgrammaticToolAllowed = (toolName: string): boolean => {
    if (!PROGRAMMATIC_ALLOWED_TOOLS.has(toolName)) return false;
    if (PROGRAMMATIC_FORBIDDEN_TOOLS.has(toolName)) return false;
    const maybeCheck = (executor as { isToolEnabled?: (name: string) => boolean }).isToolEnabled;
    if (typeof maybeCheck !== "function") return true;
    try {
      return maybeCheck.call(executor, toolName);
    } catch {
      // checkFn 异常按不可用处理（fail-closed）
      return false;
    }
  };

  /** 某工具下被禁用的 action 列表（供文档标注） */
  const forbiddenActionsOf = (toolName: string): string[] =>
    PROGRAMMATIC_FORBIDDEN_RULES.filter((r) => r.tool === toolName && r.action).map((r) => r.action!);

  /** 程序化调用审计日志目录（data/logs/，与现有日志目录对齐） */
  const programmaticLogDir = path.resolve(__dirname, "..", "..", "..", "..", "data", "logs");
  const programmaticLogPath = path.join(programmaticLogDir, "programmatic-calls.jsonl");

  /** 写一条程序化调用审计记录（原子写约定：JSONL 全文重写 + temp/fsync/rename） */
  const writeProgrammaticAudit = (entry: Record<string, unknown>): void => {
    try {
      // 静态 import：CJS require 在纯 ESM 宿主（vitest / tsx）下直接抛
      // ERR_REQUIRE_ESM，被下面 catch 吞成「best-effort 失败」——审计记录
      // 静默全丢。CI 上该文件的审计断言失败就是这么来的。
      fs.mkdirSync(programmaticLogDir, { recursive: true });
      const line = JSON.stringify({ ...entry, ts: new Date().toISOString() }) + "\n";
      const existing = fs.existsSync(programmaticLogPath) ? fs.readFileSync(programmaticLogPath, "utf-8") : "";
      atomicWriteFileSync(programmaticLogPath, existing + line);
    } catch (err) {
      // 审计失败不阻断执行（best-effort），stderr 提示
      process.stderr.write(`[execute_code] audit log write failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  };

  /**
   * 从 executor 当前注册的 ToolDefinition[] 构建注入脚本的 API 文档。
   * 文档与脚本侧 ALLOWED / 宿主侧派发共用 `isProgrammaticToolAllowed`，
   * 保证「广告 = 可调用」同源（Hermes `_sandbox_tools_for` 语义）。
   */
  const buildProgrammaticApiDoc = (): string => {
    try {
      const defs = executor.getRegisteredTools();
      return defs
        .filter((d) => isProgrammaticToolAllowed(d.name))
        .map((d) => {
          const blocked = forbiddenActionsOf(d.name);
          const desc = d.description ? `: ${d.description.slice(0, 120)}` : "";
          const note = blocked.length > 0 ? ` ⚠️ 禁用 action: ${blocked.join(", ")}` : "";
          return `- ${d.name}${desc}${note}`;
        })
        .join("\n");
    } catch {
      return "(tool list unavailable — see docs for the registered tool set)";
    }
  };

  /**
   * 把用户脚本包装成「可调用工具」的 Node ESM 入口。
   *
   * 机制：宿主 spawn `node file.mjs`（workspace 内临时文件，宿主 ESM 环境，
   * 可直接 import 宿主依赖）。脚本内通过 stdout 发
   * `{"__evoclaw_call":{id,name,params}}` 协议消息发起工具调用，本 handler 侧
   * 拦截并路由到 executor.executeToolByName（宿主侧执行，审批门禁由调用方保证）；
   * 结果经 child.stdin 回传（`__EVOCRAW_RESULT:` 协议行），包装层封成 async
   * `tools.call(name, params)`。
   * stdout 仅允许协议消息与 console.log 重定向消息。
   */
  const buildProgrammaticScript = (userCode: string, opts: { toolListDoc: string }): string => {
    const toolNames = opts.toolListDoc
      .split("\n")
      .map((l) => {
        const m = l.match(/^- ([^:]+)/);
        return m ? m[1].trim() : l.replace(/^- /, "");
      })
      .filter((n): n is string => Boolean(n));
    const forbidden = Array.from(PROGRAMMATIC_FORBIDDEN_TOOLS);
    // action 级禁用：合并后一个工具名覆盖多个 action，需按 (工具, action) 精确封禁，
    // 否则会把「禁 email 发信」误扩成「禁整个 email 工具」，脚本侧功能回归。
    const forbiddenActions: Record<string, string[]> = {};
    try {
      for (const d of executor.getRegisteredTools()) {
        const acts = forbiddenActionsOf(d.name);
        if (acts.length > 0) forbiddenActions[d.name] = acts;
      }
    } catch { /* 取不到注册表时退化为仅名字级封禁 */ }
    // 脚本内白名单：运行时对未知/禁用工具名返回错误，宿主侧再校验一次
    return [
      "// ── EvoClaw programmatic tool calling wrapper（生成代码，勿手改）──",
      `// 可用工具（${toolNames.length}）：${toolNames.join(", ")}`,
      `// 禁用工具（调用即失败）：${forbidden.join(", ")}`,
      `// 禁用 action（该工具下这些 action 调用即失败）：${JSON.stringify(forbiddenActions)}`,
      "const ALLOWED = new Set(" + JSON.stringify(toolNames) + ");",
      "const FORBIDDEN = new Set(" + JSON.stringify(forbidden) + ");",
      "const FORBIDDEN_ACTIONS = " + JSON.stringify(forbiddenActions) + ";",
      // per-run RPC token：宿主校验后才派发。捕获后立即从 env 删除，
      // 避免用户脚本 / 其子进程直接读取，也避免泄漏进捕获的 stdout。
      "const RPC_TOKEN = process.env.EVOCLAW_RPC_TOKEN || '';",
      "try { delete process.env.EVOCLAW_RPC_TOKEN; } catch {}",
      "const pending = new Map();",
      "let callSeq = 0;",
      // stdin 保持可读（宿主经此回传结果）；脚本结束后需主动关闭所有 handle，
      // 否则挂起的 stdin 'data' 监听会让 Node 事件循环不空、进程永不退出。
      "let stdinDrained = false;",
      "const closeStdin = () => { if (stdinDrained) return; stdinDrained = true; try { process.stdin.destroy(); } catch {} };",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      "  for (const line of String(chunk).split('\\n')) {",
      "    if (!line.startsWith('__EVOCRAW_RESULT:')) continue;",
      "    try {",
      "      const { id, ok, value } = JSON.parse(line.slice('__EVOCRAW_RESULT:'.length));",
      "      const p = pending.get(id);",
      "      if (!p) continue;",
      "      pending.delete(id);",
      "      if (ok) p.resolve(value); else p.reject(new Error((value && value.error) ? String(value.error) : 'tool call failed'));",
      "    } catch { /* 忽略非协议行 */ }",
      "  }",
      "});",
      "const tools = {",
      "  call: async (name, params) => {",
      "    if (FORBIDDEN.has(String(name))) throw new Error('tool is forbidden in programmatic scripts: ' + name);",
      "    const blockedActions = FORBIDDEN_ACTIONS[String(name)];",
      "    if (blockedActions && blockedActions.indexOf((params && params.action) || '') >= 0) throw new Error('action is forbidden in programmatic scripts: ' + name + '.' + ((params && params.action) || ''));",
      "    if (!ALLOWED.has(String(name))) throw new Error('Tool \"' + name + '\" is not available in execute_code. Available: ' + Array.from(ALLOWED).sort().join(', '));",
      "    const id = ++callSeq;",
      "    const p = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));",
      "    process.stdout.write(JSON.stringify({ __evoclaw_call: { id, name, params: params || {}, token: RPC_TOKEN } }) + '\\n');",
      "    return await p;",
      "  },",
      "  list: () => Array.from(ALLOWED),",
      "};",
      "console.log = (...args) => { try { process.stdout.write(JSON.stringify({ __evoclaw_log: args.map(String) }) + '\\n'); } catch {} };",
      "console.error = (...args) => { process.stderr.write(args.join(' ') + '\\n'); };",
      "// ── 用户脚本（ESM，可 import 宿主依赖；顶层 await 由 main() 包裹）──",
      "// 脚本 IIFE 结束时关闭 stdin，确保 Node 事件循环排空、进程退出",
      "(async () => {\n" + userCode + "\n})().finally(closeStdin);",
    ].join("\n");
  };

  executor.registerTool(
    "execute_code",
    {
      name: "execute_code",
      description:
        "Execute code. Execution modes: (1) sandboxed execution (default) — isolated Docker container " +
        "(read-only rootfs, no network, memory+CPU limits, nobody user), safer than shell_exec for " +
        "untrusted/user-provided code, supports Python and Node.js; returns a clear error if Docker is " +
        "unavailable. (2) programmatic=true — runs a Node.js ESM script in a local soft sandbox with an " +
        "injected `tools` API: call multiple registered tools from within one script and combine results " +
        "(folds a multi-step tool pipeline into a single LLM turn). Only a low-risk allowlist is callable " +
        "(file read/write/list, code/session/web search, web_fetch, apply_patch, memory, todo/skill view); " +
        "shell_exec, browser, email send, git push/commit, DLQ retry, webhooks and approvals are rejected. " +
        "Each run gets a per-run RPC token, a total tool-call budget (default 50) and a cleansed child env " +
        "(provider keys are not inherited). Audit log written to " +
        "data/logs/programmatic-calls.jsonl. Output longer than ~48K chars is head/tail truncated with the full text spilled to a file (full_output_path in the result) — read it via file_read instead of re-running the code. " +
        "(3) persistent=true — Python-only: session-persistent interpreter kernel (pooled per owner+cwd, one resident process; Hermes " +
        "code_kernel concept): variables and imports survive across calls, so hot-fix loops and re-imports of heavy modules cost only once " +
        "(state lost on timeout/restart). Requires the 'process' soft-sandbox backend; docker/remote backends reject persistent=true.",
      parameters: {
        code: {
          type: "string",
          description:
            "The code to execute. For Python: 'print(\"hello\")'. For Node.js: plain script — " +
            "CommonJS (require) 与 ESM (import) 均可，模块形态自动识别（本地软沙箱下自动选 .cjs/.mjs 临时文件）。 " +
            "Use tools.call(name, params) when programmatic=true to invoke other tools from within the script.",
          required: true,
        },
        language: {
          type: "string",
          description:
            "Interpreter: 'python' or 'node'。省略时会按代码形状自动判定（Python 的 import/def/print 等语法 → python，" +
            "否则 node），建议显式指定以免歧义。Programmatic tool calling requires 'node'.",
          required: false,
        },
        timeout: {
          type: "string",
          description: "Optional timeout in seconds (default: 30, max: 120).",
          required: false,
        },
        persistent: {
          type: "boolean",
          description:
            "When true, run Python code in a session-persistent interpreter (pooled per owner+cwd, Hermes code_kernel concept): " +
            "variables and imports survive across execute_code calls. Only works with language='python' on the 'process' soft-sandbox " +
            "backend; docker/remote backends exec per call and reject persistent=true with an error. A timed-out call kills the kernel " +
            "and resets its state (the next call starts a fresh kernel); restart on server restart. Optional 'reset' resets the session kernel.",
          required: false,
        },
        reset: {
          type: "boolean",
          description:
            "When persistent=true, force a fresh kernel process for this call: previous variables/imports are discarded " +
            "(env is frozen at kernel spawn; a reset must be a new process). Ignored unless persistent=true.",
          required: false,
        },
        programmatic: {
          type: "boolean",
          description:
            "When true, runs a Node.js ESM script with an injected `tools` API so one call can drive a multi-step " +
            "tool pipeline (call several tools in sequence/parallel and combine results). Only 'node' language is " +
            "supported. Only a low-risk allowlist is callable; forbidden operations (shell_exec, email send, " +
            "git push/commit, DLQ retry, webhooks, approvals) are rejected, and the run has a total tool-call " +
            "budget (default 50). Use tools.list() to see the available tools. " +
            "Prefer this over many separate tool calls for read-heavy pipelines.",
          required: false,
        },
        backend: {
          type: "string",
          description: "Optional sandbox backend: docker (default), ssh, process, singularity, modal, daytona, vercel_sandbox. Cloud backends route through SandboxManager for remote isolated execution.",
          required: false,
        },
      },
    },
    async (params: Record<string, unknown>) => {
      const programmatic = params.programmatic === true;
      const codeText = String(params.code || "");
      const explicitLanguage = String(params.language || "").trim().toLowerCase();
      // language 省略时的推断（见 inferCodeLanguage 注释）：programmatic 固定 node，
      // 其余按代码形状判定，判不出来保持 node 旧默认。
      const requestedLanguage = explicitLanguage
        ? explicitLanguage
        : programmatic
          ? "node"
          : inferCodeLanguage(codeText);
      const languageInferred = !explicitLanguage && !programmatic;

      // ── Programmatic Tool Calling 路径（node + 注入 tools API，LocalSandboxBackend 软沙箱） ──
      if (programmatic) {
        if (requestedLanguage !== "node") {
          return {
            success: false,
            error: "Programmatic tool calling requires language='node' (ESM + injected tools API). Python is not supported.",
          };
        }
        const code = String(params.code || "");
        if (!code) return { success: false, error: "Parameter 'code' is required" };

        // 与 schema「default: 30」及普通沙箱路径（下方 parseInt(?? "30")）保持一致；
        // 旧值 ?? "120" 让 programmatic 管道实际挂 4 倍于模型预算的时长。
        const timeoutSec = Math.min(Math.max(parseInt(String(params.timeout ?? "30"), 10) || 30, 1), 120);
        const workspaceDir = getWorkspaceDir();
        const startedAt = Date.now();
        // P1：per-run RPC token（防其他本地进程注入协议行）+ 总调用预算 + run 身份
        const rpcToken = crypto.randomBytes(32).toString("base64url");
        const maxToolCalls = resolveMaxToolCalls();
        const callContext = getCurrentToolCallContext();
        const programmaticAllowedNames = (() => {
          try {
            return executor.getRegisteredTools()
              .map((d) => d.name)
              .filter((name) => isProgrammaticToolAllowed(name))
              .sort();
          } catch {
            return [];
          }
        })();

        // 组装脚本：注入 tools API（白名单）+ 脚本体
        const scriptSource = buildProgrammaticScript(code, {
          toolListDoc: buildProgrammaticApiDoc(),
        });

        // 软沙箱执行：直接 spawn node 并接管 stdout/stderr 流，
        // 实现「脚本 stdout 协议消息 → 宿主工具调用 → stderr 结果回传」的跨进程循环。
        // 脚本落在 workspace 内（与 shell_exec 的工作区约定一致），宿主 ESM 环境可直接 import 依赖。
        const workspaceForExec = fs.existsSync(workspaceDir) ? workspaceDir : process.cwd();
        // 清扫历史残留：进程被杀/重启时正在跑的 .programmatic-*.mjs 会永久留在 workspace。
        // 只清理 2 小时以前的（当前仍在运行的脚本年龄必然小于其超时上限）。
        try {
          const staleBefore = Date.now() - 2 * 3600_000;
          for (const name of fs.readdirSync(workspaceForExec)) {
            if (!/^\.programmatic-[0-9a-f]+\.mjs$/.test(name)) continue;
            const full = path.join(workspaceForExec, name);
            try {
              if (fs.statSync(full).mtimeMs < staleBefore) fs.unlinkSync(full);
            } catch { /* best-effort */ }
          }
        } catch { /* best-effort */ }
        const scriptFile = path.join(workspaceForExec, `.programmatic-${crypto.randomUUID().slice(0, 8)}.mjs`);
        fs.writeFileSync(scriptFile, scriptSource, "utf-8");

        let child: import("child_process").ChildProcess;
        try {
          child = spawn(process.execPath, [scriptFile], {
            cwd: workspaceForExec,
            // stdin 双工：宿主经 child.stdin 向脚本回传工具结果（__EVOCRAW_RESULT 协议行）
            stdio: ["pipe", "pipe", "pipe"],
            // P1：env 清洗 —— 只传运行必需项 + RPC token，不继承 .env 密钥
            env: buildProgrammaticEnv(rpcToken),
            windowsHide: true,
            // 进程组组长：看门狗超时时才能整树击杀后代
            detached: process.platform !== "win32",
          });
        } catch (err: unknown) {
          try { fs.unlinkSync(scriptFile); } catch { /* best-effort */ }
          writeProgrammaticAudit({ kind: "execute_code", mode: "programmatic", status: "error", durationMs: Date.now() - startedAt, error: err instanceof Error ? err.message : String(err) });
          return { success: false, error: `Failed to spawn programmatic script: ${err instanceof Error ? err.message : String(err)}` };
        }

        // 调用并发上限：防止脚本发起无界工具调用
        const MAX_CONCURRENT_CALLS = 4;
        let inFlight = 0;
        const queue: Array<{ id: number; name: string; params: Record<string, unknown> }> = [];
        const MAX_PENDING = 64;
        let rejectedCalls = 0;
        // 只对「通过 token + allowlist + 预算检查并真正派发」的调用计数（Hermes 语义）
        let dispatchedCalls = 0;
        let budgetExhausted = false;
        const calledTools: string[] = [];

        // 结果回传：经 child.stdin 发协议行（脚本侧 wrapper 监听 stdin 解析）。
        //
        // 注意：这里**不能**按「已回传数 == 已收到调用数」提前 end() stdin。
        // 顺序 await 的脚本每收到一个结果才会发下一个调用，首次回传时等式即成立，
        // 提前 end() 会让后续结果全部 write-after-end 丢弃 → 脚本 Promise 悬挂或
        // 进程静默退出、调用预算永远打不满（P1 测试实证）。
        // 进程退出由脚本侧负责：wrapper 在用户代码 settle 后 closeStdin()（destroy
        // stdin），宿主侧超时看门狗兜底；child 退出后宿主写入 EPIPE 由 try/catch 吞掉。
        const reply = (id: number, ok: boolean, value: unknown): void => {
          try {
            child.stdin?.write(`__EVOCRAW_RESULT:${JSON.stringify({ id, ok, value })}\n`);
          } catch { /* child 已退出则忽略 */ }
        };

        // token 常量时间校验：长度不同直接拒绝（timingSafeEqual 要求等长）。
        // 空 token fail-closed；token 只防本地其他进程伪造协议行，不是脚本隔离。
        const expectedTokenBuf = Buffer.from(rpcToken, "utf8");
        const isValidProgrammaticToken = (candidate: unknown): boolean => {
          if (typeof candidate !== "string" || candidate.length === 0) return false;
          const actual = Buffer.from(candidate, "utf8");
          return actual.length === expectedTokenBuf.length && crypto.timingSafeEqual(actual, expectedTokenBuf);
        };

        const runNext = (): void => {
          while (inFlight < MAX_CONCURRENT_CALLS && queue.length > 0) {
            const call = queue.shift()!;
            inFlight++;
            void (async () => {
              let value: unknown;
              try {
                const requested =
                  call.params && typeof call.params.action === "string" ? call.params.action : undefined;
                if (!isProgrammaticToolAllowed(call.name)) {
                  // 主门：硬 allowlist（未注册 / checkFn=false / 未列入白名单）
                  value = {
                    success: false,
                    error: `Tool "${call.name}" is not available in execute_code. Available: ${programmaticAllowedNames.join(", ") || "(none)"}`,
                  };
                  rejectedCalls++;
                } else if (isProgrammaticForbidden(call.name, requested)) {
                  // action 级禁用：合并后的工具一个名字覆盖多个 action，只禁其中的越权
                  // action（如 email.send / git.push），其余照常放行，否则「禁发信」会被
                  // 误扩成「禁整个 email」，脚本侧读收件箱等功能回归。
                  value = { success: false, error: `action is forbidden in programmatic scripts: ${call.name}.${requested}` };
                  rejectedCalls++;
                } else if (dispatchedCalls >= maxToolCalls) {
                  // 总预算：拒绝的调用不消耗预算；超限后脚本仍能拿到错误并自行收尾
                  budgetExhausted = true;
                  value = {
                    success: false,
                    error: `Tool call limit reached (${maxToolCalls}). No more tool calls allowed in this execution.`,
                  };
                  rejectedCalls++;
                } else {
                  // 宿主侧执行：executeToolByName 跳过人工审批门禁（契约见 agent-model-executor），
                  // 安全边界由 allowlist + workspace 路径约束承担
                  dispatchedCalls++;
                  value = await executor.executeToolByName(call.name, call.params);
                }
              } catch (err: unknown) {
                value = { success: false, error: err instanceof Error ? err.message : String(err) };
              }
              inFlight--;
              reply(call.id, value !== null && typeof value === "object" && "success" in (value as object) ? Boolean((value as { success: unknown }).success) : true, value);
              runNext();
            })();
          }
        };

        // 超时看门狗：整树击杀（SIGKILL + 幸存者复查）
        const timeoutTimer = setTimeout(() => {
          if (child) killDescendants(child, "programmatic-host");
        }, timeoutSec * 1000);
        timeoutTimer.unref?.();

        // stdout 逐行解析：协议消息（__evoclaw_call）+ console.log 重定向消息（__evoclaw_log）
        let stdoutBuf = "";
        let capturedStdout = "";
        let stderr = "";
        let malformedProtocolLines = 0;
        const MAX_CAPTURE = 5 * 1024 * 1024;
        // ★ R41（hermes 5c94cac49e）：单行缓冲上限。无换行的洪泛输出旧实现
        //   无界累积（实测 80MB 单行 → heap 157MB）。超限丢弃该行剩余并计数。
        const MAX_LINE_CHARS = 8 * 1024 * 1024;
        let droppedLineBytes = 0;
        let droppingLine = false;
        const processStdoutLine = (line: string): void => {
          // ★ R41（hermes 0a189369a5 / 4497c687fe 同源）：子脚本能写出任意
          //   JSON（`__evoclaw_log: "boom"` → .join 抛 TypeError；深嵌套 name
          //   → String() 抛 RangeError）。这些异常发生在 `data` 事件回调里，
          //   直接逃逸到 uncaughtException → 服务退出。解析整体 try/catch，
          //   坏行降级为可见输出而不是崩溃。
          try {
            processStdoutLineInner(line);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (capturedStdout.length < MAX_CAPTURE) capturedStdout += `[programmatic parser dropped a malformed protocol line: ${msg}]\n`;
            malformedProtocolLines++;
          }
        };
        const processStdoutLineInner = (line: string): void => {
          const trimmed = line.trim();
          if (!trimmed.startsWith("{")) {
            // 非协议行（异常裸输出）：保留为可见输出
            if (capturedStdout.length < MAX_CAPTURE) capturedStdout += line + "\n";
            return;
          }
          let parsed: unknown;
          try { parsed = JSON.parse(trimmed); } catch {
            if (capturedStdout.length < MAX_CAPTURE) capturedStdout += line + "\n";
            return;
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            if (capturedStdout.length < MAX_CAPTURE) capturedStdout += line + "\n";
            return;
          }
          const msg = parsed as { __evoclaw_call?: unknown; __evoclaw_log?: unknown };
          if (msg.__evoclaw_call !== undefined && msg.__evoclaw_call !== null) {
            // 逐字段窄化：协议字段类型不对就按未认证拒绝，绝不 String() 任意值
            const call = msg.__evoclaw_call as { id?: unknown; name?: unknown; params?: unknown; token?: unknown };
            const callId = typeof call.id === "number" && Number.isFinite(call.id) ? call.id : 0;
            // 第一道门：来源认证。未带/带错 token 的协议行一律不派发。
            if (!isValidProgrammaticToken(call.token)) {
              reply(callId, false, { success: false, error: "Unauthorized programmatic RPC request" });
              rejectedCalls++;
              return;
            }
            if (typeof call.name !== "string" || call.name.length === 0 || call.name.length > 256) {
              reply(callId, false, { success: false, error: "Invalid programmatic RPC call name" });
              rejectedCalls++;
              return;
            }
            const callParams = call.params && typeof call.params === "object" && !Array.isArray(call.params)
              ? call.params as Record<string, unknown>
              : {};
            // 上限约束的是「积压队列深度」而非累计调用数：pendingCount 是生命周期
            // 累计值（只 ++ 从不 --），用它做上限会把「并发 ≤4 的 70 次顺序调用」
            // 误判为超限；队列长度才是真正的背压量（FORBIDDEN 调用不入队、不计数）。
            if (queue.length > MAX_PENDING) {
              reply(callId, false, { success: false, error: "too many pending programmatic calls" });
              rejectedCalls++;
              return;
            }
            queue.push({ id: callId, name: call.name, params: callParams });
            calledTools.push(call.name);
            runNext();
          } else if (msg.__evoclaw_log !== undefined) {
            // 只接受数组；非数组降级为 String 前的安全序列化（深嵌套也不递归展开）
            const parts = Array.isArray(msg.__evoclaw_log)
              ? msg.__evoclaw_log.map((v) => (typeof v === "string" ? v : safeStringify(v)))
              : [safeStringify(msg.__evoclaw_log)];
            if (capturedStdout.length < MAX_CAPTURE) capturedStdout += parts.join(" ") + "\n";
          }
        };
        // R31（hermes UTF-8 跨 chunk 解码族）：按 chunk 各自 toString("utf-8")
        // 会把被 TCP/管道切成两半的 CJK 字符变成两个替换字符，line 判定与
        // 工具结果都被腐蚀。每流一个 StringDecoder，在 close 时 flush 残尾。
        const stdoutDecoder = new StringDecoder("utf-8");
        const stderrDecoder = new StringDecoder("utf-8");
        const handleStdout = (chunk: Buffer): void => {
          stdoutBuf += stdoutDecoder.write(chunk);
          let nl: number;
          while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
            const line = stdoutBuf.slice(0, nl);
            stdoutBuf = stdoutBuf.slice(nl + 1);
            if (droppingLine) {
              // 该行前段已因超限被丢弃——整行作废，只保留丢弃计数
              droppingLine = false;
              droppedLineBytes += line.length;
              continue;
            }
            processStdoutLine(line);
          }
          if (!droppingLine && stdoutBuf.length > MAX_LINE_CHARS) {
            droppedLineBytes += stdoutBuf.length;
            stdoutBuf = "";
            droppingLine = true;
          }
        };
        const handleStderr = (chunk: Buffer): void => {
          for (const rawLine of stderrDecoder.write(chunk).split("\n")) {
            if (rawLine.startsWith("__EVOCRAW_RESULT:")) continue; // 宿主侧消费，不进捕获
            if (stderr.length < MAX_CAPTURE) stderr += rawLine + "\n";
          }
        };
        child.stdout?.on("data", handleStdout);
        child.stderr?.on("data", handleStderr);

        const closeInfo = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
          child.on("close", (code, signal) => {
            // R31：flush 解码器残尾（末 chunk 可能是半个多字节字符）
            const tailOut = stdoutDecoder.end();
            if (tailOut) {
              stdoutBuf += tailOut;
              while (stdoutBuf.includes("\n")) {
                const line = stdoutBuf.slice(0, stdoutBuf.indexOf("\n"));
                stdoutBuf = stdoutBuf.slice(stdoutBuf.indexOf("\n") + 1);
                processStdoutLine(line);
              }
            }
            const tailErr = stderrDecoder.end();
            if (tailErr && stderr.length < MAX_CAPTURE) stderr += tailErr;
            resolve({ code, signal });
          });
          child.on("error", (err) => {
            stderr += `spawn error: ${err.message}\n`;
            resolve({ code: -1, signal: null });
          });
        });

        const timedOut = closeInfo.signal === "SIGKILL" || Date.now() - startedAt > (timeoutSec + 5) * 1000;
        // 超时后 drain 未完成的工具调用：以错误回传，避免脚本侧 Promise 悬挂
        if (queue.length > 0 || inFlight > 0) {
          for (const c of queue.splice(0)) {
            reply(c.id, false, { success: false, error: "programmatic call aborted by timeout" });
            rejectedCalls++;
          }
        }

        const success = closeInfo.code === 0 && !timedOut;
        writeProgrammaticAudit({
          kind: "execute_code",
          mode: "programmatic",
          status: success ? "ok" : "failed",
          exitCode: closeInfo.code ?? -1,
          durationMs: Date.now() - startedAt,
          timedOut,
          codeHash: crypto.createHash("sha256").update(code).digest("hex").slice(0, 16),
          codeBytes: code.length,
          // run 身份：与 per-run token 绑定（记录 token 哈希而非 token 本身）
          sessionId: callContext?.sessionId ?? "unknown",
          runId: callContext?.runId ?? "unknown",
          rpcRunTag: crypto.createHash("sha256").update(rpcToken).digest("hex").slice(0, 12),
          maxToolCalls,
          dispatchedCalls,
          toolCalls: calledTools.length,
          rejectedCalls,
          calledTools: calledTools.slice(0, 20),
        });

        try { fs.unlinkSync(scriptFile); } catch { /* best-effort */ }

        const MAX_OUTPUT = MAX_CAPTURE_CHARS;
        // ★ R41（hermes efcbd46029）：用下游可识别的截断标记（truncationNotice 同格式），
        //   否则 sanitizeExecResult 会把这份残本当全文落盘并写 "Full text saved"。
        // R41：头 40%/尾 60%（失败摘要/断言差异都在尾部），与 truncateHeadTail 同比例。
        const truncate = (s: string) => {
          if (s.length <= MAX_OUTPUT) return s;
          const headLen = Math.floor(MAX_OUTPUT * 0.4);
          const tailLen = MAX_OUTPUT - headLen;
          return s.slice(0, headLen) +
            `\n\n... [OUTPUT TRUNCATED - ${s.length - MAX_OUTPUT} chars omitted out of ${s.length} total (tool capture limit)] ...\n\n` +
            s.slice(s.length - tailLen);
        };
        return {
          success,
          exitCode: closeInfo.code ?? -1,
          stdout: truncate(capturedStdout).trim(),
          stderr: truncate(stderr).trim(),
          durationMs: Date.now() - startedAt,
          timedOut,
          language: "node",
          sandbox: "local-programmatic",
          programmatic: true,
          toolCalls: calledTools.length,
          dispatchedCalls,
          rejectedCalls,
          maxToolCalls,
          budgetExhausted,
          // ★ R41：解析器丢弃/降级的协议行如实上报（不静默）
          ...(malformedProtocolLines > 0 ? { malformedProtocolLines } : {}),
          ...(droppedLineBytes > 0 ? { droppedOutputChars: droppedLineBytes } : {}),
        };
      }

      // ── 常规沙箱路径（Docker 硬隔离） ──
      if (!sandboxManager) {
        return {
          success: false,
          error: "SandboxManager service is not registered. Cannot execute code in sandbox.",
          hint: "Use shell_exec instead, or ensure the server registers SandboxManager.",
        };
      }

      const code = String(params.code || "");
      if (!code) return { success: false, error: "Parameter 'code' is required" };

      const language = requestedLanguage;
      if (language !== "python" && language !== "node") {
        return { success: false, error: `Unsupported language: ${language}. Use 'python' or 'node'.` };
      }

      const timeoutSec = Math.min(Math.max(parseInt(String(params.timeout ?? "30"), 10) || 30, 1), 120);

      try {
        // 后端选择（P3-5 落地 2026-10-15）：显式 SANDBOX_BACKEND 配置 → docker（可用时）
        // → process 软沙箱降级。缺 docker 不再硬报错，改走本地软沙箱并在结果里
        // 标注 backend（弱隔离提示，走既有 SandboxPolicy）。工具结果属
        // prompt-cache 不敏感面（元数据，非工具集本身），无需延迟失效。
        const backends = await sandboxManager.listBackends();
        const ALL_BACKENDS = ["docker", "ssh", "process", "singularity", "modal", "daytona", "vercel_sandbox"] as const;
        type BackendType = typeof ALL_BACKENDS[number];
        const pick = (type: BackendType) =>
          backends.some((b) => b.type === type && b.available);

        // backend 参数优先（工具面显式指定）→ SANDBOX_BACKEND 环境变量 → 默认 docker → process 降级
        const paramBackend = String(params.backend || "").trim().toLowerCase() as BackendType;
        const explicit = (process.env.SANDBOX_BACKEND || "").trim().toLowerCase();
        let chosen: BackendType;
        if (paramBackend && ALL_BACKENDS.includes(paramBackend) && pick(paramBackend)) {
          chosen = paramBackend;
        } else if (paramBackend) {
          // 工具面指定了 backend 但不可用 → 明确报错而非静默降级
          return {
            success: false,
            error: `Sandbox backend "${paramBackend}" is not available on the host.`,
            hint: `Available backends: ${backends.filter(b => b.available).map(b => b.type).join(", ") || "none"}. Use shell_exec for non-sandboxed execution.`,
            backends,
          };
        } else if (explicit && ALL_BACKENDS.includes(explicit as BackendType) && pick(explicit as BackendType)) {
          chosen = explicit as BackendType;
        } else if (pick("docker")) {
          chosen = "docker";
        } else {
          // docker 缺（且未显式指定其他）→ 降级本地软沙箱
          chosen = "process";
        }
        if (!pick(chosen)) {
          return {
            success: false,
            error: `Sandbox backend "${chosen}" is not available on the host. Cannot execute code in sandbox.`,
            hint: explicit
              ? "Remove/adjust the SANDBOX_BACKEND setting, or use shell_exec for non-sandboxed execution."
              : "Set SANDBOX_BACKEND=process for the local soft sandbox, install Docker, or use shell_exec.",
            backends,
          };
        }
        // ── 会话持久 kernel 路径（persistent:true，Hermes code_kernel 对齐） ──
        // 仅 python + process 软沙箱：常驻解释器，变量/import 跨调用存活；
        // docker/remote 后端一次一 exec，无法承载常驻解释器 → 明确报错非静默降级。
        if (params.persistent === true) {
          if (language !== "python") {
            return { success: false, error: "persistent=true requires language='python' (session kernel is Python-only)." };
          }
          if (chosen !== "process") {
            return {
              success: false,
              error: `persistent=true is only supported on the 'process' soft-sandbox backend (selected '${chosen}': this backend execs a fresh process per call).`,
              hint: "Omit persistent, or run with backend=process when the local soft sandbox is acceptable.",
            };
          }
          if (!codeKernel) {
            return {
              success: false,
              error: "CodeKernel registry service is not registered. Cannot run persistent kernel cells.",
              hint: "Use execute_code without persistent=true, or ensure the server registers the codeKernel service.",
            };
          }
          // kernel 与沙箱会话并行：persistent 调用不走沙箱会话缓存。
          const startedAt = Date.now();
          const cell = await codeKernel.executeCell({
            owner: "default",
            interpreter: language,
            // 与同文件其他执行路径（544/642/1140/1685）一致用工作区；
            // process.cwd() 是 server 进程 cwd，未必等于 file_* 工具的工作区，
            // 相对路径读写会落错目录。
            cwd: fs.existsSync(getWorkspaceDir()) ? getWorkspaceDir() : process.cwd(),
            code,
            timeoutMs: timeoutSec * 1000,
            reset: params.reset === true,
          });
          const MAX_OUTPUT_K = MAX_CAPTURE_CHARS;
          // R41：可识别截断标记（同上），防止下游把残本当全文落盘。
          // R41：头 40%/尾 60%（kernel 的 traceback 在尾部）。
          const truncateK = (s: string): string => {
            if (s.length <= MAX_OUTPUT_K) return s;
            const headLen = Math.floor(MAX_OUTPUT_K * 0.4);
            const tailLen = MAX_OUTPUT_K - headLen;
            return s.slice(0, headLen) +
              `\n\n... [OUTPUT TRUNCATED - ${s.length - MAX_OUTPUT_K} chars omitted out of ${s.length} total (tool capture limit)] ...\n\n` +
              s.slice(s.length - tailLen);
          };
          if (cell.status === "success") {
            return {
              success: true,
              exitCode: cell.exitCode,
              stdout: truncateK(cell.stdout),
              stderr: truncateK(cell.stderr),
              durationMs: Date.now() - startedAt,
              timedOut: false,
              language,
              sandbox: "process",
              note: "backend=process（本地软沙箱）：docker 不可用时的降级路径，隔离弱于 docker 硬隔离",
              persistent: true,
              kernel: { mode: "session", reused: cell.reused, execution_count: cell.executionCount, state_reset: cell.stateReset },
            };
          }
          if (cell.status === "timeout") {
            return {
              success: false,
              exitCode: cell.exitCode,
              stdout: truncateK(cell.stdout),
              stderr: truncateK(cell.stderr),
              durationMs: Date.now() - startedAt,
              timedOut: true,
              language,
              sandbox: "process",
              note: "backend=process（本地软沙箱）：docker 不可用时的降级路径，隔离弱于 docker 硬隔离",
              persistent: true,
              error: cell.error ?? "cell timed out; session kernel removed (state lost).",
            };
          }
          if (cell.status === "exit") {
            // cell 调用了 sys.exit() → kernel 终点（Hermes 语义：ended 内核销毁，下次调用重启）
            return {
              success: false,
              exitCode: cell.exitCode,
              stdout: truncateK(cell.stdout),
              stderr: truncateK(cell.stderr),
              durationMs: Date.now() - startedAt,
              timedOut: false,
              language,
              sandbox: "process",
              note: "backend=process（本地软沙箱）：docker 不可用时的降级路径，隔离弱于 docker 硬隔离",
              persistent: true,
              kernel_ended: true,
              error: cell.error ?? "SystemExit: the session kernel ended; next call starts a fresh kernel.",
            };
          }
          return {
            success: false,
            exitCode: cell.exitCode,
            stdout: truncateK(cell.stdout),
            stderr: truncateK(cell.stderr),
            durationMs: Date.now() - startedAt,
            timedOut: false,
            language,
            sandbox: "process",
            note: "backend=process（本地软沙箱）：docker 不可用时的降级路径，隔离弱于 docker 硬隔离",
            persistent: true,
            error: cell.traceback
              ? `${cell.error ?? "cell raised an exception"}\n${cell.traceback}`
              : (cell.error ?? "cell raised an exception"),
          };
        }

        // 会话复用时必须沿用同一后端：换后端即失效旧会话
        const now = Date.now();
        if (sandboxSessionId && now - sandboxSessionCreatedAt > SANDBOX_SESSION_TTL_MS) {
          try { await sandboxManager.destroySession(sandboxSessionId); } catch { /* best-effort */ }
          sandboxSessionId = null;
        }
        if (sandboxSessionId && sandboxSessionBackend && sandboxSessionBackend !== chosen) {
          try { await sandboxManager.destroySession(sandboxSessionId); } catch { /* best-effort */ }
          sandboxSessionId = null;
        }
        if (!sandboxSessionId) {
          // 并发竞态防护：串行化会话创建，防止并发调用各自创建会话产生孤儿。
          if (sessionCreatePromise) {
            try { await sessionCreatePromise; } catch { /* 创建失败则忽略，下方会重试 */ }
          }
          if (!sandboxSessionId) {
            sessionCreatePromise = (async () => {
              const sessionCfg: Parameters<typeof sandboxManager.createSession>[0] = {
                backend: chosen,
                timeoutMs: timeoutSec * 1000,
              };
              if (chosen === "process") {
                // 本地软沙箱策略：禁网禁子进程 + 超时/内存限额（尽力执行）。
                // 不限制 allowedPaths——LocalSandboxBackend.executeScript 会把脚本
                // 临时写到 cwd 下再 spawn 解释器，限制路径会把临时脚本本身拒掉。
                // 软沙箱的弱隔离已在结果 note 里向模型与用户标注。
                sessionCfg.policy = {
                  allowNetwork: false,
                  allowFileSystem: true,
                  allowSubprocess: false,
                  maxExecutionTime: timeoutSec * 1000,
                  maxMemoryMB: 512,
                  allowedHosts: [],
                  allowedPaths: [],
                };
              }
              const session = await sandboxManager.createSession(sessionCfg);
              sandboxSessionId = session.id;
              sandboxSessionBackend = chosen;
              sandboxSessionCreatedAt = Date.now();
            })();
            try {
              await sessionCreatePromise;
            } finally {
              sessionCreatePromise = null;
            }
          }
        }

        if (!sandboxSessionId) {
          return {
            success: false,
            error: `Failed to create sandbox session (${chosen} backend). Backend may be unavailable.`,
            backends,
          };
        }

        const result = await sandboxManager.executeScript(sandboxSessionId, code, {
          interpreter: language,
          timeoutMs: timeoutSec * 1000,
        });

        // 刷新会话活跃时间
        sandboxSessionCreatedAt = Date.now();

        // 截断超长输出
        const MAX_OUTPUT = MAX_CAPTURE_CHARS;
        // ★ R41（hermes efcbd46029）：用下游可识别的截断标记（truncationNotice 同格式），
        //   否则 sanitizeExecResult 会把这份残本当全文落盘并写 "Full text saved"。
        // R41：头 40%/尾 60%（失败摘要/断言差异都在尾部），与 truncateHeadTail 同比例。
        const truncate = (s: string) => {
          if (s.length <= MAX_OUTPUT) return s;
          const headLen = Math.floor(MAX_OUTPUT * 0.4);
          const tailLen = MAX_OUTPUT - headLen;
          return s.slice(0, headLen) +
            `\n\n... [OUTPUT TRUNCATED - ${s.length - MAX_OUTPUT} chars omitted out of ${s.length} total (tool capture limit)] ...\n\n` +
            s.slice(s.length - tailLen);
        };

        return {
          success: result.success,
          exitCode: result.exitCode,
          stdout: truncate(result.stdout),
          stderr: truncate(result.stderr),
          durationMs: result.durationMs,
          timedOut: result.timedOut,
          // ★ v26 T9 实证：spawn 失败（如解释器不存在）只有 error 有信息，
          //   stdout/stderr 全空。旧实现丢掉 result.error，模型收到无解释的
          //   「success:false, exitCode:-1」后只能靠猜（曾误判为源码被改写）。
          ...(result.error ? { error: result.error } : {}),
          language,
          ...(languageInferred ? { language_inferred: language } : {}),
          sandbox: chosen,
          ...(chosen === "process"
            ? { note: "backend=process（本地软沙箱）：docker 不可用时的降级路径，隔离弱于 docker 硬隔离" }
            : {}),
        };
      } catch (err: any) {
        return {
          success: false,
          error: err?.message || String(err),
          hint: "If Docker daemon is not running, start it with 'dockerd' or 'service docker start'.",
        };
      }
    }
  );
}
