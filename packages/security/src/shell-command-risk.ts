/**
 * Shell 命令风险分级（Shell Command Risk Classification）
 *
 * 背景：系统提示词明确鼓励模型生成并执行 Python 脚本，因此 `shell_exec`
 * 不能整体改为"需审批"——那会打断几乎所有自动化任务。
 * 但也不能对所有命令都免审批：`rm -rf /`、`mkfs`、`dd` 写盘等命令一旦被
 * 提示注入或模型误判，后果不可逆。
 *
 * 策略：把命令分成三档，并区分「可审批」与「必须硬拦」：
 *   - `safe`     常规命令，直接执行（保持现有自动化能力）
 *   - `caution`  有副作用但可恢复（如 rm -rf 相对路径、pip install），放行但标记
 *   - `critical` 不可逆 / 系统级破坏 → **必须人工审批**，审批通过后才执行
 *   - `blocked`  空命令（无法判定）
 *
 * 「硬拦」与「需审批」必须分开：硬线模式是攻击信号，不该给用户一个
 * "点同意就放行" 的机会；而 `rm -rf /` 是用户可能真的需要的高危操作，
 * 应该让用户知情后决策。
 *
 * 另有「硬线地板」（hermes alignment round4）：归一化后命中
 * command-guard 的无条件阻止模式时，任何安全等级都硬拦，不接受审批。
 *
 * ★ hermes 对齐（2026-11-26）：不再把「换行」「`$(...)`」「反引号」这些**裸语法特征**
 *   当成注入硬拦（对齐 hermes tools/approval_detection.py）：
 *   - 换行是 shell 语法（多行脚本），危险与否取决于它分隔出来的命令本身；
 *   - `$(...)` / 反引号的正文**会被执行**，所以把正文当作独立命令再扫一遍规则表——
 *     `$(stat -c%s f)` 放行，`$(rm -rf /)` 照样命中硬线；
 *   - `${VAR}` 只是参数展开、不执行命令，不再参与判定。
 *   旧实现按裸特征整条硬拦，实测把 `python3 -c "多行脚本"`、heredoc + 收尾命令、
 *   `for` 循环里的 `$(wc -c < "$f")` 全部误杀（v32/v33 压测 5 次，每次白烧一轮）。
 */

import {
  checkDangerousHardline,
  checkHardlineCore,
  escapeBytesAsText,
  expandAnsiCQuotes,
  isForceRm,
  isRecursiveRm,
  normalizeCommand,
  parseRmInvocations,
  expandBraceWords,
} from "./command-guard";

export type ShellRiskLevel = "safe" | "caution" | "critical" | "blocked";

export interface ShellRiskAssessment {
  level: ShellRiskLevel;
  /** 人类可读的原因，用于审批界面与工具返回 */
  reason?: string;
  /** 命中的规则标识，便于诊断与测试 */
  rule?: string;
  /**
   * 硬线地板命中原因（hermes approval_floors 语义）。
   * 命中时 `decideShellCommand` 在任何安全等级下都返回 block。
   * 与 `rule` 分开，避免污染既有分级规则 ID 的断言与日志。
   */
  hardlineReason?: string;
}

/**
 * 命令注入特征 —— 命中即硬拦，不接受人工审批。
 *
 * ★ hermes 对齐（2026-11-26）：这张表已清空。裸语法特征（换行、反引号、`$(...)`、
 *   `${...}`）不再作为硬拦理由——见文件头注释。安全不靠「语法长得可疑」，
 *   而靠规则表与硬线地板对**实际会执行的内容**判定：
 *     - 换行分隔出的命令照常进规则表，`ls\nrm -rf /` 仍被硬线地板拦住；
 *     - `$(...)` / 反引号的正文本来就在命令文本里，`$(rm -rf /)` 仍命中 rm_rf_root；
 *       `$(stat -c%s f)`、`$(wc -c < "$f")` 这类正常展开不再被误杀。
 *   保留这个空表是为了让 `blocked` 语义（"不可审批的硬拦"）与 guidance 分支不散架。
 */
const INJECTION_RULES: Array<{ id: string; re: RegExp; reason: string }> = [];

/** ★ R42：命令位置锚点（行首/分隔符后/子 shell）+ 可选程序路径 + 可选包装命令。 */
const CMD_POS = String.raw`(?:^|[;&|\n\x60]|\$\()\s*(?:(?:sudo|env|exec|nohup|setsid|time|nice|command|stdbuf)\s+(?:-\S+\s+)*(?:\w+=\S*\s+)*)*\S*/?`;
const POWER_STATE_RE = new RegExp(CMD_POS + String.raw`(?:shutdown|reboot|halt|poweroff|Stop-Computer)(?![\w.-])`, "i");
/** netcat 执行族：`nc -e`/`ncat --exec`/`netcat -c`（跳过 `-u`/`-v` 等前置短选项）。 */
const NC_EXEC_RE = new RegExp(String.raw`(?:^|[;&|\n\x60])\s*(?:\S*/)?(?:nc|ncat|netcat)(?:\.\w+)?\s+(?:-(?!e|c)[a-zA-Z]+\s+)*(?:-e|--exec|-c)\s`, "i");
/** find -delete / -exec rm。 */
const FIND_DELETE_RE = /\bfind\b[^\n]*\s-(?:delete|exec\s+(?:\S*\/)?rm)\b/i;
/** git push 强制语法：`--force`/`--force-with-lease`、`-f` 短簇（`-qf`）、`+refspec`。 */
const GIT_FORCE_PUSH_RE = new RegExp(
  String.raw`\bgit\s+(?:-C\s+\S+\s+|-c\s+\S+\s+)*push\b[^\n]*(?:--force(?:-with-lease)?\b|(?:^|\s)-[a-zA-Z]*f[a-zA-Z]*\b|\s\+[^\s]+)`,
  "i"
);
/** 选项/带值选项感知的 sudo `-S`/`--stdin`/`sudoedit -S` 检测（hermes sudo_stdin.py 最小集）。 */
function hasSudoStdin(command: string): boolean {
  for (const m of command.matchAll(/(?:^|[;&|\n\x60])\s*(sudo(?:edit)?)\b([^\n;&|]*)/gi)) {
    const prog = m[1].toLowerCase();
    const args = m[2].trim();
    if (!args) continue;
    const tokens = args.split(/\s+/);
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === "--") break;
      if (t.startsWith("--")) {
        if (t === "--stdin") return true;
        if (t.startsWith("--") && /^--(?:user|group|host|prompt|close-from|chdir|role|type)=/.test(t)) continue;
        if (/^--(?:user|group|host|prompt|close-from|chdir|role|type)$/.test(t)) { i++; continue; }
        continue;
      }
      if (!t.startsWith("-")) break; // 到达命令词
      // 短选项簇：`-ES`、`-uS`；带值选项 `-u/-g/-h/-p/-C/-R/-T/-r/-t/-U`
      const body = t.slice(1);
      for (let j = 0; j < body.length; j++) {
        const c = body[j];
        if ("S".includes(c)) return true;
        if ("ughpCRTrtU".includes(c)) {
          if (j === body.length - 1) i++; // 值在下一 token
          break;
        }
      }
    }
    void prog;
  }
  return false;
}

/**
 * rm 删除目标判定（★ 2026-12-21 审计修复 G2：选项解析复用 command-guard 的
 * parseRmInvocations 单点真相，短/长选项等价；旧正则只认短选项簇，
 * `rm --recursive --force /` 等长选项组合漏判）。
 *
 * 语义与原正则一致：选项簇含 r 或 f（递归或强制）即参与判定。
 *
 * @param kind "/" 根目录（目标恰为 /）；"home" 主目录（~ / $HOME 开头）
 */
/** 受保护的根目录子目录（与硬线规则 rm_rf_system_dir 同口径）。 */
const PROTECTED_SYSTEM_DIRS = /^\/(?:home|root|etc|usr|var|bin|sbin|boot|lib)(?:\/|\/\*)?$/;

function hasRmDeleteTarget(command: string, kind: "/" | "home" | "system"): boolean {
  for (const inv of parseRmInvocations(command)) {
    if (!inv.flags.recursive && !inv.flags.force) continue;
    // ★ 审计 2026-12-24（P1）：扫描**全部**操作数（此前只看首个），
    //   `rm -rf ./node_modules /etc` 的后继破坏性目标被忽略；
    //   并归一化 ${HOME}（此前只认字面 $HOME/~，`rm -rf ${HOME}` 漏判为 caution）。
    for (const raw of inv.targets) {
      const bare = normalizeRmTarget(raw);
      if (kind === "/") {
        // ★ R42：根路径塌缩拼写（`//`、`/.`、`/./`、`/..`）也是根；家目录本体归 rm_rf_home。
        if (bare === "/" || isCollapsedRoot(bare)) return true;
      } else if (kind === "system") {
        if (PROTECTED_SYSTEM_DIRS.test(bare)) return true;
      } else if (bare === "~" || bare === "$HOME" || bare === "~/" || bare === "$HOME/" || bare === "~/*" || bare === "$HOME/*") {
        // ★ R42：只认家目录**本体**及其 `/*` 形态（hermes patterns.py:200 `(?:~|\$\{?HOME\}?)(?:/?|/\*)?`）；
        //   `rm -rf ~/Downloads` 是子目录，属可审批层。
        return true;
      }
    }
  }
  return false;
}

/** 去外层引号并把 `${HOME}`/`${HOME}/x` 归一为 `$HOME`/`$HOME/x`（供目标判定）。 */
function normalizeRmTarget(raw: string): string {
  const bare = raw.replace(/^["']|["']$/g, "");
  return bare.replace(/^\$\{HOME\}/, "$HOME");
}

/** 塌缩后恰为 `/` 的拼写（`//`、`/.`、`/./`、`/..`、`/tmp/..`、`/*`、`/**`）。 */
function isCollapsedRoot(bare: string): boolean {
  // 只对绝对路径判定；相对路径（`build`、`dist`）不是根。
  if (!bare.startsWith("/")) return false;
  const m = /^\/+(?:\*+)?$/.test(bare);
  if (m) return true;
  const trimmed = bare.replace(/\*+$/, "");
  const segs = trimmed.split("/").slice(1);
  if (segs.length === 0) return true;
  const parts: string[] = [];
  for (const seg of segs) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { if (parts.length > 0) parts.pop(); else return true; continue; }
    parts.push(seg);
  }
  return parts.length === 0;
}

/**
 * 规则匹配：兼容正则与判定函数（rm 短/长选项等价集走函数）。
 */
function matchRule(re: RegExp | ((command: string) => boolean), command: string): boolean {
  if (typeof re === "function") return re(command);
  re.lastIndex = 0;
  return re.test(command);
}

/**
 * 不可逆 / 系统级破坏 —— 需人工审批。
 * 覆盖：磁盘级格式化、引导分区写入、系统关机重启、家目录/根目录递归删除、
 * 权限体系篡改、远程脚本直接执行、进程/服务强杀。
 */
const CRITICAL_RULES: Array<{ id: string; re: RegExp | ((command: string) => boolean); reason: string }> = [
  // ── 磁盘与文件系统（不可逆）──
  { id: "fs_format", re: /\bmkfs(\.\w+)?\b|\bfdisk\b|\bformat\s+[a-z]:/i, reason: "格式化磁盘（数据不可恢复）" },
  { id: "raw_disk_write", re: /\bdd\s+[^\n]*of=\/dev\/|\bdd\s+[^\n]*of=[a-z]:/i, reason: "直接向磁盘设备写入（数据不可恢复）" },
  { id: "overwrite_disk_device", re: />\s*\/dev\/(sd|nvme|hd|vd)[a-z0-9]*/i, reason: "覆写磁盘设备文件" },
  // ── 根目录 / 主目录 / 整盘递归删除 ──
  { id: "rm_rf_root", re: (cmd) => hasRmDeleteTarget(cmd, "/"), reason: "递归强制删除根目录" },
  { id: "rm_rf_home", re: (cmd) => hasRmDeleteTarget(cmd, "home"), reason: "递归强制删除用户主目录" },
  { id: "rm_rf_system", re: (cmd) => hasRmDeleteTarget(cmd, "system"), reason: "递归强制删除系统目录" },
  { id: "rm_rf_windows_root", re: /\brmdir\s+\/[sS]\s+\/[qQ]\s+[a-z]:\\?|\bdel\s+\/[sS]\s+\/[qQ]\s+[a-z]:\\?/i, reason: "递归强制删除整盘" },
  { id: "rm_rf_no_preserve", re: /--no-preserve-root/, reason: "使用 --no-preserve-root 删除受保护目录" },
  { id: "powershell_recursive_delete", re: /\b(Remove-Item|rd)\b[^\n]*-[rR][^\n]*-[fF]/, reason: "PowerShell 递归强制删除" },
  // ── 关机 / 重启 / 进程与服务强杀 ──
  // ★ R42：命令位置锚定 + 程序路径拼写（/sbin/reboot）+ 排除文件名后缀（reboot.txt），
  //   对齐 hermes `_POWER_CMDPOS` + `(?!-|\.(?!exe\b))`；`sudo -l reboot` 只列权限不执行。
  { id: "power_state", re: POWER_STATE_RE, reason: "关机或重启系统" },
  { id: "kill_service", re: /\b(Stop-Process|Stop-Service|taskkill|killall|pkill)\b/i, reason: "强杀进程或服务" },
  // ── 权限体系与注册表 ──
  { id: "chmod_root", re: /\bchmod\s+(777|-R\s+777)\s+\//i, reason: "修改根目录权限位" },
  { id: "chown_root", re: /\bchown\s+(-R\s+)?(\S+\s+)+\/(\s|$)/i, reason: "递归修改根目录属主" },
  { id: "registry_delete", re: /\breg\s+delete\b|\bregedit\b/i, reason: "删除注册表项" },
  { id: "execution_policy", re: /\bSet-ExecutionPolicy\b|\bInvoke-Expression\b|\biex\b/i, reason: "修改执行策略或动态执行代码" },
  // ── 远程脚本直接执行 ──
  // ★ R42：只认管道（`curl … | sh`）。`curl url -o page.html; bash local.sh` 是下载+执行无关脚本，
  //   此前 `;`/`&` 也算「下载即执行」造成假审批。
  { id: "remote_pipe_exec", re: /\b(curl|wget|iwr|Invoke-WebRequest)\b[^\n]*\|\s*(sudo\s+)?(sh|bash|zsh|python3?|powershell|cmd|iex)\b/i, reason: "下载并直接执行远程脚本" },
  // ── ★ R42：hermes DANGEROUS 提示层的高危族（此前完全 safe/allow，normal 档零提示）──
  { id: "reverse_shell", re: /\/dev\/(?:tcp|udp)\/[\w.\-]+\/\d+/i, reason: "反向 shell（/dev/tcp 或 /dev/udp）" },
  { id: "netcat_exec", re: NC_EXEC_RE, reason: "netcat 执行命令（nc -e / -c，反弹 shell）" },
  { id: "decode_pipe_shell", re: /\b(?:base64|base32|xxd|openssl\s+(?:base64|enc))\b[^\n]*?(?:-d|--decode|dec)\b[^\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|python3?)\b/i, reason: "解码后管道进 shell" },
  { id: "imds_access", re: /\b169\.254\.169\.254\b|\b100\.100\.100\.200\b|\bmetadata\.google\.internal\b/i, reason: "访问云元数据端点（实例凭据外泄）" },
  { id: "find_delete", re: FIND_DELETE_RE, reason: "find -delete 批量删除" },
  // ── ★ R42：强制推送改写远端历史，normal 档需审批（此前被 git_destructive 顺序遮蔽，零提示）──
  { id: "git_force_push", re: GIT_FORCE_PUSH_RE, reason: "强制推送（改写远端历史）" },
  // ── 资源耗尽 ──
  { id: "fork_bomb", re: /:\(\)\s*\{.*\|.*&.*\}\s*;\s*:|fork\s*bomb/i, reason: "fork 炸弹（耗尽系统资源）" },
];

/**
 * 有副作用但可恢复 —— 放行并标记，不阻断自动化。
 * 仅用于让调用方/日志知道这条命令不是纯只读。
 */
const CAUTION_RULES: Array<{ id: string; re: RegExp | ((command: string) => boolean); reason: string }> = [
  // ★ 2026-12-21 审计修复 G2：短/长选项等价集（旧正则只认短选项簇）
  { id: "recursive_delete_relative", re: (cmd) => isRecursiveRm(cmd) || isForceRm(cmd), reason: "递归删除（相对路径）" },
  { id: "package_install", re: /\b(npm|pnpm|yarn|pip|pip3|gem|composer)\s+(install|add|i)\b/i, reason: "安装依赖包" },
  { id: "git_destructive", re: /\bgit\s+(push|reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s)/i, reason: "Git 破坏性或远程操作" },
  { id: "permission_change", re: /\bchmod\b|\bchown\b|\bicacls\b/i, reason: "修改权限" },
  { id: "process_signal", re: /\bkill\s+-\d|\bkillall\b|\btaskkill\b/i, reason: "发送信号终止进程" },
];

/**
 * 检测命令中的换行是否"安全"（位于 heredoc 或引号内）。
 * 安全换行是数据传递，不是命令注入——模型大量使用 `python3 <<'EOF' ... EOF`
 * 或 `python3 -c "多行\n脚本"` 传数据，这些应放行。
 * 只有引号/heredoc **之外**的换行才可能是命令注入（`echo foo\nrm -rf /`）。
 *
 * 仅剥离带引号的 heredoc 定界符（<<'EOF' / <<"EOF"），未引号定界符
 * （<<EOF）仍会被 shell 展开，其中的命令替换应保留检查。
 */
/** 剥离带引号 heredoc 的正文，只留下 shell 可见的命令文本（正文是数据）。 */
function stripQuotedHeredocBodies(command: string): string {
  return command.replace(/<<['"](\w+)['"][\r\n]([\s\S]*?)[\r\n]\1/g, " <<HEREDOC>");
}

/**
 * 引号感知掩码：把「引号内的数据」替换为空格，只留下 shell 真正会执行的内容。
 *
 * 对齐 hermes tools/approval_quoted_newlines.py `_mask_quoted_newlines` 的判定模型：
 * 引号内的换行、`rm -rf /` 之类的**文本**是数据，不该触发命令规则；但引号内的
 * `$(...)` / 反引号正文会被 shell **执行**，所以它的正文按代码区重新扫描（引号
 * 状态重置），`$(rm -rf /)` 照样命中，`$(stat -c%s f)` 放行。
 *
 * 单引号内没有转义也没有展开 → 全部是数据。
 * 双引号内除 `$(...)` / 反引号外都是数据（含换行，掩成空格）。
 */
function maskQuotedData(command: string): string {
  type Frame = { kind: "single" | "double" | "paren" | "tick"; depth: number };
  const out: string[] = [];
  const stack: Frame[] = [];
  const top = () => stack[stack.length - 1];
  let i = 0;
  while (i < command.length) {
    const ch = command[i];
    const frame = top();
    const inData = frame?.kind === "single" || frame?.kind === "double";

    if (inData) {
      if (frame.kind === "double") {
        if (ch === "\\" && i + 1 < command.length) {
          out.push(" ", " ");
          i += 2;
          continue;
        }
        if (ch === "$" && command[i + 1] === "(") {
          stack.push({ kind: "paren", depth: 0 });
          out.push("$", "(");
          i += 2;
          continue;
        }
        if (ch === "`") {
          stack.push({ kind: "tick", depth: 0 });
          out.push("`");
          i++;
          continue;
        }
        if (ch === '"') {
          stack.pop();
          out.push('"');
          i++;
          continue;
        }
        out.push(" "); // 双引号内的一切（含换行）都是数据
        i++;
        continue;
      }
      if (ch === "'") {
        stack.pop();
        out.push("'");
        i++;
        continue;
      }
      out.push(" ");
      i++;
      continue;
    }

    // ── 代码区（顶层，或 `$(...)` / 反引号的正文）──
    if (ch === "\\" && i + 1 < command.length) {
      out.push(ch, command[i + 1]);
      i += 2;
      continue;
    }
    if (ch === "'") {
      stack.push({ kind: "single", depth: 0 });
      out.push("'");
      i++;
      continue;
    }
    if (ch === '"') {
      stack.push({ kind: "double", depth: 0 });
      out.push('"');
      i++;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      stack.push({ kind: "paren", depth: 0 });
      out.push("$", "(");
      i += 2;
      continue;
    }
    if (ch === "`") {
      if (frame?.kind === "tick" && frame.depth === 0) {
        stack.pop();
      } else {
        stack.push({ kind: "tick", depth: 0 });
      }
      out.push("`");
      i++;
      continue;
    }
    if (frame?.kind === "paren") {
      if (ch === "(") frame.depth++;
      else if (ch === ")" && frame.depth > 0) frame.depth--;
      else if (ch === ")" && frame.depth === 0) {
        stack.pop();
        out.push(")");
        i++;
        continue;
      }
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

/**
 * 引号内的载荷交给另一个 shell **执行**的命令（sh -c / eval / source …）。
 * 这种引号不是数据边界，掩码会把真正的命令藏起来，因此整条命令按原文检测。
 */
// ★ R42：只在命令词位置识别 shell 载体。旧裸正则匹配任意位置的 `eval`/`source` 词，
// `echo "source code; reboot"` 因散文里出现 `source` 就放弃整条引号掩码 → 误硬拦。
const SHELL_CARRIER_RE =
  /(?:^|[;&|\n\x60]|\$\()\s*(?:(?:eval|source)\b|\S*(?:sh|bash|zsh|ksh|dash)(?:\.exe)?\b[^\n]*?\s-[A-Za-z]*c\b)/i;

/**
 * 去掉「纯路径参数」外层的引号：`rm -rf "/home"` → `rm -rf /home`。
 *
 * 对齐 hermes `_hardline_rm_path` 的 `(?:["'](?:path)["']|...)` 分支——引号包裹的
 * **路径操作数**仍是真实目标，不是数据。只对「整段引号内不含空白、且以路径字符开头」
 * 的片段去引号，所以 `echo "rm -rf / is bad"` 这类散文仍是数据（含空格 → 不动）。
 */
function unquotePathWords(command: string): string {
  return command.replace(
    /(["'])((?:~|\$\{?[A-Za-z_]\w*\}?|\/|[A-Za-z]:)[^"'\s]*)\1/g,
    (_m, _q: string, body: string) => body
  );
}

/**
 * 去掉 git 的全局选项（hermes approval_git_options.py 对齐）：
 * `git -C /repo push --force` 与 `git push --force` 等价；`git -c k=v`、
 * `--git-dir=…`、`--work-tree=…` 同理。规则投影用的副本，不改动原命令。
 */
function stripGitGlobalOptions(text: string): string {
  return text.replace(/\bgit\s+(?:(?:-C|--work-tree|--git-dir)(?:\s+|=)\S+\s+|(?:-c|--config-env)\s+\S+\s+)+/g, "git ");
}

/**
 * 抽离被 **shell 解释器直接执行**的 heredoc / herestring 正文。
 *
 * ★ 审计 2026-12-24（P1）：`stripQuotedHeredocBodies` 把所有带引号 heredoc 正文
 * 当数据替换成 `<<HEREDOC>`，对 `python3 <<'EOF'`（正文是数据）正确；但 `bash <<'EOF'`
 * （无 `-c`，shell 从 stdin 读脚本执行）与 `bash <<< "rm -rf /"`（herestring）里，
 * 正文是 shell **要执行的代码**。SHELL_CARRIER_RE 只认 `-c`/`eval`，于是这些
 * 载体里的 `rm -rf /` / `mkfs` 被当数据剥离 → 判 safe/allow，绕过硬线。
 *
 * 只识别「纯 shell 解释器名 + 重定向」形态（数据型解释器如 python 不在列表内），
 * 抽取正文用于地板扫描（拼回原文尾部），不改动 shellVisibleText 的掩码语义。
 */
// 纯 shell 解释器名（数据型解释器如 python 不在其中）
const SHELL_INTERP = String.raw`\b(?:bash|sh|zsh|dash|ksh)\b`;
// herestring：`bash <<< "rm -rf /"`（正文即代码）
const HERESTRING_RE = new RegExp(SHELL_INTERP + String.raw`[^\n;&|]*?<<<\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))`, "g");
// heredoc（无 -c）：`bash <<'EOF'\n...\nEOF`
const HEREDOC_RE = new RegExp(SHELL_INTERP + String.raw`[^\n;&|]*?<<-?\s*['"]?(\w+)['"]?[\r\n]([\s\S]*?)[\r\n]\s*\1\b`, "g");

function shellExecutedHeredocBodies(command: string): string {
  const bodies: string[] = [];
  for (const m of command.matchAll(HERESTRING_RE)) {
    const body = m[1] ?? m[2] ?? m[3];
    if (body && body.trim()) bodies.push(body);
  }
  for (const m of command.matchAll(HEREDOC_RE)) {
    const body = m[2];
    if (body && body.trim()) bodies.push(body);
  }
  return bodies.join("\n");
}

/** 供规则匹配的「shell 实际执行内容」：ANSI-C 解码 + 去路径引号 + 引号数据掩码 + 引号 heredoc 正文剥离。 */
export function shellVisibleText(command: string): string {
  const decoded = expandAnsiCQuotes(command);
  const expanded = expandBraceWords(decoded);
  if (expanded.length > 0) {
    // ★ R42：命令词 brace 展开（`{rm,-rf,/}`）是真实执行的命令，拼进检测面供硬线与 rm 目标判定。
    const extra = expanded.map((v) => maskQuotedData(unquotePathWords(stripQuotedHeredocBodies(v)))).join("\n");
    return stripGitGlobalOptions(`${maskQuotedData(unquotePathWords(stripQuotedHeredocBodies(decoded)))}\n${extra}`);
  }
  const heredocStripped = stripQuotedHeredocBodies(decoded);
  if (SHELL_CARRIER_RE.test(heredocStripped)) return stripGitGlobalOptions(heredocStripped);
  return stripGitGlobalOptions(maskQuotedData(unquotePathWords(heredocStripped)));
}

/** 对单条命令做风险分级。永不抛出。 */
export function assessShellCommand(command: string): ShellRiskAssessment {
  if (typeof command !== "string" || command.trim() === "") {
    return { level: "blocked", reason: "命令为空", rule: "empty_command" };
  }
  const cmd = expandAnsiCQuotes(command);
  // ★ R48（hermes c1668d8a022 + 579a0b11545）：OSC/DCS/ESC 字节在终端里隐藏文本，
  // 但 shell 照常执行；stripAnsi 会把 `ESC ] … BEL` 整段吞掉，使其中危险命令在
  // 可见面上消失。另算一份「转义字节视作普通词字符」的投影，参与硬线 / 规则 /
  // dangerous 地板判定（替换成 `_` 而非删除，避免拼出续行或注释二次隐藏）。
  const escapedCmd = escapeBytesAsText(cmd);
  const altVisible = escapedCmd === cmd ? null : shellVisibleText(escapedCmd);
  const altNormalized = altVisible ? normalizeCommand(altVisible) : null;
  // ★ hermes 对齐（2026-11-26）：判定对象是「shell 实际会执行的内容」——
  //   引号内的数据掩码、引号 heredoc 正文剥离；换行/`$()`/反引号本身不再是
  //   拦截理由，危险与否取决于它们分隔/包裹出来的命令。见文件头注释。
  //   归一化（ANSI/null/fullwidth/反斜杠/空字面量）在掩码之后进行，
  //   防止混淆绕过（hermes alignment round4）。
  const visible = shellVisibleText(cmd);
  const normalized = normalizeCommand(visible);

  // 硬线地板（hermes approval_floors 语义）：任何安全等级都硬拦，不接受审批。
  // _CMDPOS 把行首、`;`、`&`、`|`、换行、`$(`、反引号都当作命令起始位置，
  // 所以 `ls\nrm -rf /`、`$(rm -rf /)` 依然命中，而引号里的同名文本是数据。
  // 锚定规则（系统动词族）额外跑地板投影变体（wrapper 剥离 / 重定向空白化 /
  // 载体抽离）——投影必须读**原始命令**（cmd）而非掩码后的 visible：
  // `sh -c "reboot"` 的引号载荷在掩码里是数据，只有原文里 shell 才真正执行它。
  // ★ 审计 2026-12-24（P1）：shell 解释器直接执行的 heredoc/herestring 正文是代码，
  //   拼进检测文本，否则 `bash <<'EOF' rm -rf / EOF` 会当数据放行（非锚定 rm 规则
  //   只读第一个参数=掩码后文本，锚定规则只读原文投影，两者都看不见被剥离的正文）。
  const execBodies = shellExecutedHeredocBodies(cmd);
  const normalizedForFloor = execBodies ? normalizeCommand(`${normalized}\n${execBodies}`) : normalized;
  const cmdForFloor = execBodies ? `${cmd}\n${execBodies}` : cmd;
  const hardline = checkHardlineCore(normalizedForFloor, cmdForFloor);
  const altExecBodies = altVisible ? shellExecutedHeredocBodies(escapedCmd) : "";
  const altForFloor = altNormalized
    ? (altExecBodies ? normalizeCommand(`${altNormalized}\n${altExecBodies}`) : altNormalized)
    : null;
  const altCmdForFloor = altVisible
    ? (altExecBodies ? `${escapedCmd}\n${altExecBodies}` : escapedCmd)
    : null;
  const altHardline = altForFloor && altCmdForFloor
    ? checkHardlineCore(altForFloor, altCmdForFloor)
    : null;
  // dangerous 地板额外扫原始命令：SQL DROP / `sudo -S` 常出现在 -c 的引号载荷里，
  // 对 shell 是数据、对被调用的解释器却是代码（hermes approval_floors 同样读原文）。
  // ★ R42：dangerous 地板在**引号掩码后**的可见文本上匹配（`echo "sudo -S"` 是数据）；
  //   `sudo -S` 改由选项感知解析器判定（`sudo -ES id`、`sudo --stdin id`、`sudoedit -S` 不漏）。
  const dangerousFloorRaw = checkDangerousHardline(normalizedForFloor);
  const altDangerousFloorRaw = altForFloor ? checkDangerousHardline(altForFloor) : null;
  // 主视图与转义字节视图任一命中即升为 critical（主视图优先，保留既有原因文案）。
  const effectiveDangerousFloor = dangerousFloorRaw.needsApproval ? dangerousFloorRaw : altDangerousFloorRaw;
  const sudoStdin = hasSudoStdin(normalizedForFloor) || (altForFloor ? hasSudoStdin(altForFloor) : false);
  // SQL 解释器 -c 载荷：对 shell 是引号数据，对 SQL 引擎是代码（仅命中真实解释器调用）。
  const sqlInlineRe = /(?:\b(?:psql|mysql|sqlcmd)\b[^\n]*\s-[ce]\s+|\bsqlite3\s+\S+\s+)["']?[^"'\n]*\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i;
  const sqlInline = sqlInlineRe.test(cmd) || (altVisible ? sqlInlineRe.test(escapedCmd) : false);
  const dangerousFloor = effectiveDangerousFloor?.needsApproval || sqlInline || sudoStdin
    ? { needsApproval: true, reason: sudoStdin ? "sudo -S/--stdin (stdin 密码注入)" : sqlInline ? "SQL DROP/TRUNCATE via interpreter -c" : effectiveDangerousFloor!.reason }
    : { needsApproval: false, reason: undefined };
  const hardlineReason = hardline.blocked ? hardline.reason : altHardline?.blocked ? altHardline.reason : undefined;
  const floor = hardlineReason ? { hardlineReason } : {};

  // 1. 空命令已在上方拦截；INJECTION_RULES 保留为空表（语义占位）。
  for (const rule of INJECTION_RULES) {
    if (rule.re.test(cmd) || rule.re.test(normalized)) {
      return { level: "blocked", reason: rule.reason, rule: rule.id, ...floor };
    }
  }

  // 2. 不可逆破坏 → 需人工审批（归一化后匹配；转义字节视图并列判定）
  for (const rule of CRITICAL_RULES) {
    if (matchRule(rule.re, normalized) || (altNormalized && matchRule(rule.re, altNormalized))) {
      return { level: "critical", reason: rule.reason, rule: rule.id, ...floor };
    }
  }

  // 2b. dangerous 地板只升 critical 走审批，绝不写进 hardlineReason——
  //     hardline 语义是「任何档位 block、不可审批」（security-level.ts）。
  if (dangerousFloor.needsApproval) {
    // ★ R42：必须保留硬线字段——此前丢弃 hardlineReason 把 `kill -1; sudo -S id` 之类
    //   从「不可审批硬拦」降级为可审批/放行（hermes gate 先检 hardline 且绝不被 dangerous 覆盖）。
    return { level: "critical", reason: `高危命令：${dangerousFloor.reason}`, rule: "dangerous_floor", ...floor };
  }

  // 3. 有副作用但可恢复 → 放行并标记（归一化后匹配；转义字节视图并列判定）
  for (const rule of CAUTION_RULES) {
    if (matchRule(rule.re, normalized) || (altNormalized && matchRule(rule.re, altNormalized))) {
      return { level: "caution", reason: rule.reason, rule: rule.id, ...floor };
    }
  }

  // 4. 分级器完全没命中、但硬线地板命中（rm -rf /etc、kill -1 等）：
  //    至少升为 critical，绝不作为 safe 放行。
  if (hardlineReason) {
    return {
      level: "critical",
      reason: `硬线阻止：${hardlineReason}`,
      hardlineReason,
    };
  }

  return { level: "safe" };
}

/** 是否需要人工审批（与 permission-manager 的 requireExplicitConsent 对接） */
export function requiresApprovalForShellCommand(assessment: ShellRiskAssessment): boolean {
  return assessment.level === "critical";
}

/**
 * 硬拦命令的可执行恢复指引（拼在 shell_exec 的 blocked 错误之后）。
 *
 * 关键不变式：硬线地板（删根 / 写盘 / fork bomb / 关机…）在**任何**安全等级下都硬拦，
 * 所以绝不能提示「调低安全等级可放开」——那会误导模型反复重试，或直接把
 * 「被拦截」误判成「沙箱环境不可用」而放弃（v12 压测 Task 2 实证：模型反复
 * 内联命令被拦，最终 0 交付）。改为给出真正可用的路径：写脚本文件再执行，
 * 或改用 execute_code。
 *
 * ★ hermes 对齐（2026-11-26）：换行 / `$()` / 反引号不再硬拦（见文件头注释），
 *   所以「改用脚本文件 / execute_code」的旧话术只对真正的硬线命令保留。
 */
export function shellBlockGuidance(assessment: ShellRiskAssessment): string {
  if (assessment.hardlineReason) {
    return " 该命令命中无条件高危模式（如删根 / 写盘 / fork bomb / 关机等），任何安全等级都不会执行，也无法通过审批放开。" +
      " 若确实需要，请把操作拆成只读的核查步骤，危险动作交由用户手工执行。";
  }
  if (assessment.level === "blocked") {
    return " 该命令被安全策略硬拦，不接受审批。请改用 file_write 写脚本文件后用 shell_exec 只执行该文件，或改用 execute_code。";
  }
  return "如需放开，请到「安全 → 总体安全」调整等级。";
}

/** 给审批界面/工具返回用的中文说明 */
export function describeShellRisk(assessment: ShellRiskAssessment): string {
  switch (assessment.level) {
    case "critical":
      return `⚠️ 高危命令，需要人工确认后才能执行：${assessment.reason ?? "该命令可能造成不可逆破坏"}`;
    case "blocked":
      return `🚫 命令已被安全策略拦截：${assessment.reason ?? "命令存在注入风险"}`;
    case "caution":
      return `注意：${assessment.reason ?? "该命令有副作用"}`;
    default:
      return "";
  }
}
