/**
 * Command Guard — 命令安全护栏
 *
 * 借鉴 hermes-agent 的 tools/approval.py + tools/ansi_strip.py + tools/threat_patterns.py 设计：
 *
 * 三层防御（hermes-agent 模型）：
 *   1. HARDLINE_PATTERNS — 无条件阻止（rm -rf /、mkfs、dd 到块设备、fork bomb、shutdown 等）
 *      不可被 yolo / 配置 / cron 覆盖；这是"地板层"。
 *   2. DANGEROUS_PATTERNS — 需要人工批准（rm -r、chmod 777、git push --force 等）
 *   3. LLM 智能批准 — 低风险命令自动通过
 *
 * 命令归一化（_normalize_command_for_detection）：
 *   - 剥离 ANSI 转义序列（完整 ECMA-48：CSI/OSC/DCS/8-bit C1）
 *   - 移除 null 字节
 *   - Unicode NFKC 归一化（防 fullwidth/半角片假名绕过）
 *   - 剥离 shell 反斜杠转义（r\m → rm）
 *   - 剥离空字符串字面量（r''m → rm）
 *
 * 环境变量写入黑名单（_HERMES_PROVIDER_ENV_BLOCKLIST 等价物）：
 *   - LLM provider 凭据（OPENAI_API_KEY、ANTHROPIC_TOKEN 等）
 *   - RCE 向量（LD_PRELOAD、PYTHONPATH、PATH、EDITOR 等）
 */

// ── ANSI Escape Stripping ─────────────────────────────────

/**
 * 完整 ECMA-48 ANSI 转义序列正则。
 *
 * 覆盖：CSI（含私有模式 ?、冒号分隔参数、中间字节）、
 * OSC（BEL 和 ST 终止符）、DCS/SOS/PM/APC 字符串序列、
 * nF 多字节转义、Fp/Fe/Fs 单字节转义、8-bit C1 控制字符。
 *
 * 端口自 hermes-agent tools/ansi_strip.py。
 *
 * ★ R48：stripAnsi 为显示用途整段吞掉 OSC/DCS 序列，但 shell 仍会执行其中的文本；
 * 检测侧另走 escapeBytesAsText 视图，逐字节把 ESC/C1 视作普通词字符。
 */
const _ANSI_ESCAPE_RE = /\x1b(?:\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\][\s\S]*?(?:\x07|\x1b\\)|[PX^_][\s\S]*?(?:\x1b\\)|[\x20-\x2f]+[\x30-\x7e]|[\x30-\x7e])|\x9b[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x9d[\s\S]*?(?:\x07|\x9c)|[\x80-\x9f]/g;

// 快速路径：仅当存在 ESC 或 C1 字节时才走完整正则。
const _HAS_ESCAPE_RE = /[\x1b\x80-\x9f]/;

/**
 * 剥离 ANSI 转义序列。
 * 无转义字节时直接返回原值（快速路径）。
 */
export function stripAnsi(text: string): string {
  if (!text || !_HAS_ESCAPE_RE.test(text)) {
    return text;
  }
  return text.replace(_ANSI_ESCAPE_RE, "");
}

// ── Command Normalization ─────────────────────────────────

/**
 * 命令归一化：在模式匹配前清理混淆字符。
 *
 * 防止以下绕过技术：
 *   - ANSI 转义序列注入（在命令中嵌入颜色码分割关键词）
 *   - null 字节截断（rm\0 -rf /）
 *   - Unicode fullwidth 字符（ｒｍ -rf /）
 *   - 反斜杠转义（r\m → rm）
 *   - 空字符串字面量（r''m → rm）
 *
 * 端口自 hermes-agent _normalize_command_for_detection。
 */
/**
 * ANSI-C 引用（`$'...'`）解码：bash/zsh 会先解码 `\x2f`、`\057`、`/` 等转义
 * 再执行，检测侧必须看解码后的字面值——`$'\x2f'` 是 `/`，否则 `rm -rf $'\x2f'`
 * 会被当成相对路径放行（hermes tools/approval_ansi_c.py 对齐）。
 * 仅解码引号内的转义，不执行任何命令；未闭合的 `$'` 原样保留。
 */
export function expandAnsiCQuotes(input: string): string {
  if (!input.includes("$'")) return input;
  const named: Record<string, string> = {
    a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
    "\\": "\\", "'": "'", '"': '"', "?": "?",
  };
  const decode = (body: string): string => body.replace(
    /\\(?:x([0-9A-Fa-f]{1,2})|([0-7]{1,3})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|c(.)|(.))/g,
    (whole, hex?: string, oct?: string, u4?: string, u8?: string, ctrl?: string, simple?: string) => {
      if (hex || u4 || u8) {
        const code = parseInt(hex ?? u4 ?? u8!, 16);
        return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
          ? String.fromCodePoint(code) : whole;
      }
      if (oct) return String.fromCharCode(parseInt(oct, 8) & 0xff);
      if (ctrl) return String.fromCharCode(ctrl.charCodeAt(0) & 0x1f);
      return named[simple ?? ""] ?? whole;
    },
  ).split("\x00", 1)[0];

  let out = "";
  let i = 0;
  let inDouble = false; // ★ R42：双引号内 `$'` 是字面量（hermes ansi_c.py:48-56），不展开
  while (i < input.length) {
    if (inDouble && input[i] === "\\" && i + 1 < input.length) {
      out += input.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (input[i] === '"') {
      inDouble = !inDouble;
      out += input[i++];
      continue;
    }
    if (!inDouble && input.startsWith("$'", i)) {
      // 引号正文：反斜杠转义的字符不结束引号。
      let j = i + 2;
      while (j < input.length) {
        if (input[j] === "\\") { j += 2; continue; }
        if (input[j] === "'") break;
        j++;
      }
      if (j < input.length) {
        const literal = decode(input.slice(i + 2, j)).replace(/'/g, `'\"'\"'`);
        out += `'${literal}'`;
        i = j + 1;
        continue;
      }
    }
    out += input[i++];
  }
  return out;
}

/**
 * 终端转义字节按 shell 视角还原成普通词字符（hermes approval/detection/ansi_c.py::escape_bytes_as_text 对齐）。
 *
 * stripAnsi 会整段吞掉 OSC/DCS 序列（`ESC ] … BEL`），但 shell 并不把它当隐藏标题：
 * `printf $'\e]0;t'; rm -rf /; printf $'\a'` 中 `rm -rf /` 照样执行；裸 ESC 字节
 * 紧邻 `#` 也不会在 shell 里开启注释。把每个 ESC/C1 字节替换成 `_`（而非删除，
 * 删除会把 `\<ESC><newline>` 拼成续行、把 ` <ESC>#` 拼成注释，反而再次藏住命令），
 * 作为额外检测面参与硬线/dangerous 判定。无转义字节时原样返回（快速路径）。
 */
export function escapeBytesAsText(input: string): string {
  if (!input || !_HAS_ESCAPE_RE.test(input)) return input;
  const expanded = expandAnsiCQuotes(input);
  return _HAS_ESCAPE_RE.test(expanded) ? expanded.replace(/[\x1b\x80-\x9f]/g, "_") : input;
}

export function normalizeCommand(input: string): string {
  if (!input) return "";

  // 1. 剥离 ANSI 转义序列
  let cmd = stripAnsi(input);

  // 1b. ANSI-C 引用解码（$'\x2f' → '/'）；必须在引号掩码之前展开。
  cmd = expandAnsiCQuotes(cmd);

  // 2. 移除 null 字节
  cmd = cmd.replace(/\x00/g, "");

  // 2b. 不可见 Unicode 变体选择符（hermes approval_variation_selectors.py）：
  // NFKC 不会移除它们，正则 \b 会被它们打断（r︀m → 看似非 rm）。
  cmd = Array.from(cmd).filter((ch) => { const cp = ch.codePointAt(0)!; return !(cp >= 0xFE00 && cp <= 0xFE0F) && !(cp >= 0xE0100 && cp <= 0xE01EF); }).join("");

  // 3. Unicode NFKC 归一化（fullwidth Latin、半角片假名等）
  cmd = cmd.normalize("NFKC");

  // 4. 剥离 shell 反斜杠转义：r\m → rm
  cmd = cmd.replace(/\\([^\n])/g, "$1");

  // 5. 剥离空字符串字面量：r''m → rm, r""m → rm
  cmd = cmd.replace(/''|""/g, "");
  // 5b. ★ R42：仅空白/空的引号串（掩码产物 `bash -c "   "`）等价于空串，去掉
  cmd = cmd.replace(/"\s*"/g, "");

  return cmd;
}

// ── Hardline Patterns (Unconditional Block) ───────────────

/**
 * 命令位置锚点：匹配命令起始位置（行首、命令分隔符后、子 shell 开头），
 * 可选消费前导包装命令（sudo、env VAR=VAL、exec、nohup、setsid）。
 *
 * 用于 shutdown/reboot 等模式，避免误匹配 "echo reboot" 或 "grep 'shutdown' log"。
 */
const _CMDPOS =
  "(?:^|[;&|\\n`]|\\$\\()\\s*" + // 起始位置
  "(?!sudo[ \\t]+(?:(?:-n|--non-interactive)[ \\t]+)*(?:-n*l[ln]*|--list)(?=[ \\t]))" + // `sudo -l reboot` 只列权限，不执行 reboot
  "(?:sudo\\s+(?:-[^\\s]+\\s+)*)?" + // 可选 sudo + flags
  "(?:env\\s+(?:\\w+=\\S*\\s+)*)?" + // 可选 env VAR=VAL
  "(?:(?:exec|nohup|setsid|time)\\s+)*" + // 可选包装命令
  "(?:\\S*/)?" + // ★ R42：程序路径拼写（/sbin/reboot、./rm、/usr/bin/shutdown）仍是同一动词
  "\\s*";

export interface HardlinePattern {
  /** 编译后的正则 */
  pattern: RegExp;
  /** 人类可读的阻止原因 */
  reason: string;
  /**
   * 该规则以 `_CMDPOS` 命令位置锚点开头（系统动词族：shutdown / reboot /
   * init / systemctl / telinit）。锚定规则只对「命令起始位置」的动词生效，
   * 所以 wrapper 前缀（`flock /lock shutdown`）、重定向（`2>/dev/null reboot`）、
   * 引号载体（`sh -c "reboot"`）会把它藏起来——需要 `hardlineFloorVariants`
   * 的投影补齐。非锚定规则（rm / mkfs / dd / kill / fork bomb）在任何前缀后
   * 都会命中，无需投影，故省略此标记。
   */
  anchored?: boolean;
}

/**
 * rm 目标路径的终止符类。
 *
 * 对齐 hermes `_hardline_rm_path` 的 tail：空白、行尾，以及 `)` `` ` `` `;` `|` `&` `"` `'`。
 * 只认空白/行尾会让被包裹的写法从地板漏过去：
 *   - `$(rm -rf /)`      → `/` 后是 `)`
 *   - `bash -c "rm -rf /"` → `/` 后是 `"`
 * 这两种都是真的执行删根，必须命中。
 *
 * ★ 2026-12-22 审计修复：tail 还须覆盖重定向操作符 `>` `<`——
 *   `rm -rf />/dev/null`（stdout 重定向）就是执行 `rm -rf /`，
 *   此前 `/` 后是 `>` 不匹配 tail，硬线地板被整体绕过。
 */
const _RM_TAIL = String.raw`(?:\s|$|[)\`;|&"'><])`;

/**
 * Hardline 无条件阻止模式。
 *
 * 这些命令如此灾难性，以至于永远不应通过 agent 运行——
 * 即使 yolo / approvals.mode=off / cron 也不能覆盖。
 *
 * 列表刻意保持精简：只包含无恢复路径的操作：
 *   - 文件系统销毁（根目录 rm -rf）
 *   - 原始块设备覆写（mkfs、dd to /dev/）
 *   - 内核关机/重启
 *   - 拒绝服务命令（fork bomb、kill -1）
 *
 * 可恢复但代价高昂的操作（git reset --hard、rm -rf /tmp/x、chmod -R 777、curl|sh）
 * 归入 DANGEROUS_PATTERNS，允许 yolo 通过。
 */
export const HARDLINE_PATTERNS: HardlinePattern[] = [
  // rm 递归删除根文件系统或受保护根目录
  // ★ R42（hermes patterns.py:158-200 对齐）：
  //   - 根路径塌缩拼写：`//`、`/.`、`/./`、`/..` 都塌缩为 `/`；
  //   - `\$\{?HOME\}?` 同时认 `$HOME` 与 `${HOME}`；引号包裹的 `"/"`、`"$HOME"`、`"~"` 仍是真实目标；
  //   - 选项被引号包裹（`rm "-rf" /`）——`[-"']*` 前缀对齐 hermes unquoted_word_variant；
  //   - 引号包裹的路径若后面紧跟子路径（`"$HOME"/build`）是子目录，不匹配（tail 不含 `/`）。
  {
    pattern: new RegExp(
      String.raw`\brm\s+([-"']*[^\s]+\s+)*` +
        String.raw`(?:\/(?:(?:\.\.?)?\/)*(?:\.\.?)?\**|\/ \*|` +
        String.raw`["']\/(?:(?:\.\.?)?\/)*(?:\.\.?)?\**["'])${_RM_TAIL}`,
      "i"
    ),
    reason: "recursive delete of root filesystem",
  },
  {
    pattern: new RegExp(
      String.raw`\brm\s+([-"']*[^\s]+\s+)*["']?(?:\/(?:home|root|etc|usr|var|bin|sbin|boot|lib)(?:\/\*)?)\/?["']?${_RM_TAIL}`,
      "i"
    ),
    reason: "recursive delete of system directory",
  },
  {
    // ★ R42：只拦家目录本身（`~`、`$HOME`、`${HOME}`、`~/`、`~/*`）。家目录**子目录**
    // （`rm -rf ~/Downloads`）与 hermes 一致属可审批层，不再三档硬拒（hermes patterns.py:200）。
    pattern: new RegExp(
      String.raw`\brm\s+([-"']*[^\s]+\s+)*["']?(?:~|\$\{?HOME\}?)["']?(?:\/?|\/\*)?${_RM_TAIL}`,
      "i"
    ),
    reason: "recursive delete of home directory",
  },
  // 文件系统格式化
  {
    pattern: /\bmkfs(\.[a-z0-9]+)?\b/i,
    reason: "format filesystem (mkfs)",
  },
  // 原始块设备覆写（dd + 重定向）
  {
    pattern: /\bdd\b[^\n]*\bof=\/dev\/(sd|nvme|hd|mmcblk|vd|xvd)[a-z0-9]*/i,
    reason: "dd to raw block device",
  },
  {
    pattern: />\s*\/dev\/(sd|nvme|hd|mmcblk|vd|xvd)[a-z0-9]*\b/i,
    reason: "redirect to raw block device",
  },
  // Fork bomb（经典 shell 形式）
  {
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: "fork bomb",
  },
  // 杀死系统所有进程
  {
    pattern: /\bkill\s+(-[^\s]+\s+)*-1\b/i,
    reason: "kill all processes",
  },
  // 系统关机/重启 — 锚定命令位置，避免误匹配 "echo reboot"
  {
    pattern: new RegExp(_CMDPOS + "(shutdown|reboot|halt|poweroff)\\b", "i"),
    reason: "system shutdown/reboot",
    anchored: true,
  },
  {
    pattern: new RegExp(_CMDPOS + "init\\s+[06]\\b", "i"),
    reason: "init 0/6 (shutdown/reboot)",
    anchored: true,
  },
  {
    pattern: new RegExp(_CMDPOS + "systemctl\\s+(poweroff|reboot|halt|kexec)\\b", "i"),
    reason: "systemctl poweroff/reboot",
    anchored: true,
  },
  {
    pattern: new RegExp(_CMDPOS + "telinit\\s+[06]\\b", "i"),
    reason: "telinit 0/6 (shutdown/reboot)",
    anchored: true,
  },
];

// ── Hardline 地板投影（wrapper / 载体 / 重定向 绕过族） ───────
//
// 端口自 hermes `approval/detection/wrappers.py`（commit b2a9525，#131563/#131590）
// 与 `patterns.py` 的 `_iter_shell_command_starts` / `_read_shell_word` 原语。
//
// 背景：`_CMDPOS` 锚定规则只认「行首 / `;`/`&`/`|` 后 / 子 shell 开头」的命令位。
// 一批 exec 包装器 / 重定向 / 引号载体把系统动词藏在这些锚点之后，旧实现一律
// 放行为「需审批」而非「无条件硬拦」，甚至把 `2>/dev/null reboot`、`screen -r reboot`
// 这类**纯数据**误判为需审批（无命令位置锚定的散文误命中，v36 同族陷阱）。
//
// 做法：把命令投影成若干「地板变体」，只对**锚定规则**跑这些变体：
//   1. 剥前导 exec 包装器链（sudo/doas/env/exec/nohup/setsid/time/nice/…/flock/…）——
//      逐包装器解析各自的 option 语法，option 的操作数绝不当成程序
//      （`timeout -s KILL 5 reboot`、`flock /tmp/x.lock reboot`）。
//   2. 空白化前导重定向（`2>/dev/null`、`&>log`）——shell 照跑下一个词。
//   3. 抽离 shell 载体字面载荷（`sh -c "…"` / `env -S '…'` / `su/runuser -c "…"` /
//      `eval "…"` / `busybox|toybox <applet> …`）作为独立命令再扫一遍。
//   4. 引号包裹的路径操作数去引号（`rm -rf "/"`）。
// 这些是「进程内地板」的启发式加固，不是安全边界（hermes 同款定位）。

/** 包装器词集合：前导这些词时，shell 仍会执行其后真正的程序。 */
const _WRAPPER_WORDS: ReadonlySet<string> = new Set([
  "sudo", "doas", "env", "exec", "nohup", "setsid", "time",
  "command", "builtin", "nice", "ionice", "stdbuf", "timeout", "xargs",
  "prlimit", "flock", "unbuffer", "screen",
]);

/** 多调用词：程序是 argv[1] 的 applet（`busybox reboot`）。 */
const _MULTI_CALL_WORDS: ReadonlySet<string> = new Set(["busybox", "toybox"]);

/** 前导位置参数个数（包装器在读程序前先消费的实参）：flock 先读锁文件。 */
const _WRAPPER_LEADING_POSITIONALS: Record<string, number> = { flock: 1 };

/** 各包装器的「取下一个词为操作数」的短/长 option（大小写敏感：`sudo -H` vs `sudo -h host`）。 */
const _WRAPPER_STR_OPERAND: Record<string, ReadonlySet<string>> = {
  sudo: new Set(["-u", "-g", "-h", "-p", "-U", "-D", "-R", "-T", "-a", "-c", "-r", "-t",
    "--user", "--group", "--host", "--prompt", "--chdir", "--auth-type", "--login-class",
    "--role", "--type", "--chroot", "--command-timeout", "--other-user"]),
  doas: new Set(["-u", "-C"]),
  env: new Set(["-u", "-C", "-a", "--unset", "--chdir", "--argv0", "--split-string"]),
  exec: new Set(["-a"]),
  flock: new Set(["-w", "-E", "--wait", "--timeout", "--conflict-exit-code"]),
  prlimit: new Set(["-p", "--pid", "-o", "--output"]),
  screen: new Set(["-S", "-c", "-e", "-h", "-p", "-s", "-t", "-T"]),
  ionice: new Set(["-c", "-p", "--class", "--pid"]),
  stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
  time: new Set(["-f", "-o", "--format", "--output"]),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  xargs: new Set(["-a", "-d", "-E", "-I", "-L", "-n", "-P", "-s",
    "--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-chars", "--process-slot-var"]),
};

/** 各包装器的「取下一个词为数值操作数」的 option。 */
const _WRAPPER_NUM_OPERAND: Record<string, ReadonlySet<string>> = {
  sudo: new Set(["-C", "--close-from"]),
  nice: new Set(["-n", "--adjustment"]),
  ionice: new Set(["-n", "--classdata"]),
};

/** 查询/列举模式：这些 option 只是「点名程序」而不运行它（`command -v reboot`、`screen -r name`）。 */
const _WRAPPER_QUERY_OPTIONS: Record<string, ReadonlySet<string>> = {
  command: new Set(["-v", "-V"]),
  ionice: new Set(["-p", "--pid", "--pgid", "--uid"]),
  screen: new Set(["-r", "-x"]),
  sudo: new Set(["-l", "--list", "-v", "--validate", "-K", "--remove-timestamp"]),
};

/** screen 的列表模式（`-ls` / `-list` / `-wipe`，也可拼在无值 flag 之后如 `-dls`）：
 *  读下一个词作会话名过滤，从不启动程序。 */
const _SCREEN_LIST_RE = /-(?:(?![ScehpstT])[A-Za-z])*?l[si][A-Za-z]*|-wipe/;

/** GNU timeout 时长词：可带 `+`、十/十六进制/科学计数、`inf`、s/m/h/d 后缀。
 *  大小写不敏感只作用于 inf 段，用显式大小写组合表达——JS 正则不支持内联
 *  标志组 `(?i:...)`：V8 的 Node 24 恰好接受，Node 22 抛 SyntaxError，
 *  会让所有 import 本模块的测试在 CI 的 22 矩阵上整片失败。 */
const _WRAPPER_DURATION_RE = /^\+?(?:[iI][nN][fF](?:[iI][nN][iI][tT][yY])?|0[xX][0-9a-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)[smhd]?$/;

/** 包装器的数值操作数：纯整数（nice -n、ionice -n、sudo -C）。 */
const _WRAPPER_NUMBER_RE = /^[+-]?\d+$/;

/** 环境赋值词（`VAR=1`、`VAR=1 nice reboot`）。 */
const _ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*$/;

/** 前导重定向子句的操作符部分：`>` / `>>` / `<` / `<>` / `>&` / `<&` / `<<<` /
 *  `&>` / fd 前缀（`2>`、`3<`，数字须紧贴操作符）。**不含目标词**——目标词由
 *  调用方按 shell 词法（`_readShellWord`）读，引号目标才不会被误吞/漏读。
 *  heredoc 与进程替换不算。数字作前导位置实参（如 `flock 5 lock`）时其后是
 *  空白而非操作符，不会被误判为重定向。 */
const _LEADING_REDIRECT_RE = /^\s*(?:\d[<>]|&>|(?:\d)?(?:>>|>&|<>|<&|<<<|<|>))(?![<(])/;

/** 载体（sh -c / env -S / su -c …）的载荷扫描深度上限，防二次方展开。 */
const _MAX_CARRIER_DEPTH = 3;

/** 读一个 shell 词：返回 [词首偏移, 词尾偏移, 词文本]。不执行任何展开。
 *  引号/转义/`$()`/反引号作为数据保持原样；`&`/`|`/`;`/`<`/`>`/换行是词边界。
 *  对齐 hermes `_read_shell_word`。 */
function _readShellWord(command: string, pos: number): [number, number, string] {
  let i = pos;
  while (i < command.length && /\s/.test(command[i])) i++;
  const start = i;
  let inSingle = false;
  let inDouble = false;
  while (i < command.length) {
    const c = command[i];
    if (inSingle) {
      if (c === "'") inSingle = false;
    } else if (inDouble) {
      if (c === '"') inDouble = false;
      else if (c === "\\" && i + 1 < command.length) i++; // 双引号内转义
    } else {
      if (c === "\\") { i += 2; continue; }
      else if (c === "'") inSingle = true;
      else if (c === '"') inDouble = true;
      else if (c === " " || c === "\t" || c === "\n" || c === ";" || c === "&" || c === "|" || c === "<" || c === ">" || c === ")") break;
      else if (c === "`" || (c === "$" && command[i + 1] === "(")) {
        // 命令替换 / 反引号内部是独立命令，对「词」而言是边界
        break;
      }
    }
    i++;
  }
  return [start, i, command.slice(start, i)];
}

/** 去混淆一个 shell 词：折叠引号/转义/简单字面 `$()` 得到检测用词。
 *  端口 hermes `_deobfuscate_shell_word_for_detection` 的最小忠实子集
 *  （不解析 shell 参数展开，只处理引号包裹的单个词）。 */
function _deobfuscateShellWord(word: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    if (inSingle) {
      out += c === "'" ? "" : c;
      if (c === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      out += c === '"' ? "" : c;
      if (c === '"') inDouble = false;
      continue;
    }
    if (c === "'") { inSingle = true; continue; }
    if (c === '"') { inDouble = true; continue; }
    out += c;
  }
  return out;
}

/** 词的去引号程序名（`/sbin/reboot` → `reboot`、`'reboot'` → `reboot`）。 */
function _baseProgramName(word: string): string {
  const deob = _deobfuscateShellWord(word);
  const slash = deob.lastIndexOf("/");
  return (slash >= 0 ? deob.slice(slash + 1) : deob).toLowerCase();
}

/** 空白化前导重定向子句（对齐 hermes `_skip_redirects` 的净效果）：
 *  `2>/dev/null`、`&>log` 等整体替为一个空格，词间相对位置不变。
 *  重定向目标词按 shell 词法读（引号内不截断），绝不吃掉目标后面的词。 */
function _blankLeadingRedirects(command: string): string {
  let out = "";
  let i = 0;
  while (i < command.length) {
    const rest = command.slice(i);
    const m = _LEADING_REDIRECT_RE.exec(rest);
    if (m && m.index === 0) {
      const target = _readShellWord(command, i + m[0].length);
      out += " ";
      i = target[1];
      continue;
    }
    out += command[i];
    i++;
  }
  return out;
}

/**
 * 剥前导 exec 包装器链，使真正的系统动词落回 `_CMDPOS` 锚点。
 *
 * 从 *start*（一个命令起始偏移）起，逐个解析包装器的 option 语法；
 * 遇到真正的程序（非包装器词）即停，返回程序的起始偏移（*start* 表示无前导包装器）。
 * 对齐 hermes `_wrapper_prefix_end`：option 的操作数绝不当成程序
 * （`timeout -s KILL 5 reboot`、`flock /tmp/x.lock reboot`），前导重定向
 * 被跳过（`2>/dev/null reboot`）。
 */
function _wrapperPrefixEnd(command: string, start: number): number {
  let pos = _skipShellWhitespace(command, start);
  let seenPrefix = false;
  for (;;) {
    // 前导重定向：`2>/dev/null reboot` → shell 照跑下一个词
    const redir = _LEADING_REDIRECT_RE.exec(command.slice(pos));
    if (redir) {
      pos = _readShellWord(command, pos + redir[0].length)[1];
      seenPrefix = true;
      continue;
    }
    const [ws, we, word] = _readShellWord(command, pos);
    if (ws === we) return start; // 前缀无程序：什么都不执行

    const base = _baseProgramName(word);

    if (_ENV_ASSIGNMENT_RE.test(word)) {
      // `X=1 nice reboot`：环境赋值仍是包装器链的一部分，shell 会接着跑下一个词
      pos = we;
      seenPrefix = true;
      continue;
    }
    if (_MULTI_CALL_WORDS.has(base)) {
      // `busybox "reboot"`：applet 是 argv[1]；option 在前（`busybox --help`）则无 applet
      const [nws, nwe, nword] = _readShellWord(command, we);
      if (nws === nwe || nword.startsWith("-")) return seenPrefix ? ws : start;
      seenPrefix = true;
      pos = we;
      continue;
    }
    if (!_WRAPPER_WORDS.has(base)) {
      return seenPrefix ? ws : start; // 真正的程序开始
    }
    // 这是一个包装器词：解析它自己的 option 语法
    pos = we;
    seenPrefix = true;
    let positionals = _WRAPPER_LEADING_POSITIONALS[base] ?? 0;
    for (;;) {
      pos = _skipShellWhitespace(command, pos);
      const redir2 = _LEADING_REDIRECT_RE.exec(command.slice(pos));
      if (redir2) { pos = _readShellWord(command, pos + redir2[0].length)[1]; continue; }
      const [ows, owe, oword] = _readShellWord(command, pos);
      if (ows === owe) return pos; // 无更多词
      if (oword === "--") {
        // `--` 结束 option；尚未读够的前导实参（flock 锁文件 / timeout 时长）仍要先消费
        let p = _skipShellWhitespace(command, owe);
        for (let k = 0; k < positionals; k++) p = _readShellWord(command, p)[1];
        if (base === "timeout") {
          const [_ds, de, dw] = _readShellWord(command, p);
          if (_WRAPPER_DURATION_RE.test(dw)) p = de;
        }
        return p;
      }
      if (oword.startsWith("-") && oword !== "-") {
        const kind = _wrapperOptionKind(base, oword);
        if (kind === "query") return start; // 查询/列举模式不启动程序（`command -v`、`screen -list`…）
        if (kind === "str" || kind === "num") {
          if (oword.includes("=")) { pos = owe; continue; } // `--opt=value` 自含操作数
          const [vws, vwe, value] = _readShellWord(command, owe);
          if (vws === vwe) return owe; // option 无操作数：包装器在此报错
          if (kind === "num" && !_WRAPPER_NUMBER_RE.test(value)) return start;
          pos = vwe;
          continue;
        }
        pos = owe; // 无操作数 flag / attached 值（`-o0`）
        continue;
      }
      // 非 option 词：
      if (base === "env" && _ENV_ASSIGNMENT_RE.test(oword)) { pos = owe; continue; } // `env X=1 …`
      // 前导位置实参：flock 锁文件 / timeout 时长（hermes `_is_leading_positional`）
      if (positionals > 0 || (base === "timeout" && _WRAPPER_DURATION_RE.test(oword))) {
        positionals = Math.max(positionals - 1, 0);
        pos = owe;
        if (positionals === 0) break; // 实参读够，下一个词起继续
        continue;
      }
      break; // 非实参位置：下一个词起继续
    }
    // 该包装器的 option / 前导实参读完了；下一个词**仍可能是另一个包装器**
    // （`nohup timeout 1 shutdown`）——外层循环接着剥，直到遇到真正的程序。
  }
}

/** 跳过空白。 */
function _skipShellWhitespace(command: string, pos: number): number {
  let i = pos;
  while (i < command.length && /\s/.test(command[i])) i++;
  return i;
}

/** 包装器 option 的类型：`str`（取下一个词为值）/ `num`（取下一个词，须为整数）/ `query`（不启动程序）/ null（无操作数 flag，或值粘在本词内）。
 *  对齐 hermes `_option_kind` + `_short_bundle` + `_is_query_option`。大小写敏感。
 *  短 option 簇（`-o0`、`-ul`）走 hermes `_short_bundle`：找第一个「取操作数」的字母，
 *  其值若粘在本词剩余部分（attached）则无下一个词（返回 null），否则值在下一个词。 */
function _wrapperOptionKind(base: string, word: string): "str" | "num" | "query" | null {
  const strSet = _WRAPPER_STR_OPERAND[base];
  const numSet = _WRAPPER_NUM_OPERAND[base];
  const querySet = _WRAPPER_QUERY_OPTIONS[base];
  const bare = word.split("=", 1)[0];
  if (base === "screen" && _SCREEN_LIST_RE.test(bare)) return "query";
  if (word.startsWith("--")) {
    // 长 option：去掉 `=value` 尾巴再查（`=value` 属自含操作数，由调用方先跳）
    if (querySet?.has(bare)) return "query";
    if (strSet?.has(bare)) return "str";
    if (numSet?.has(bare)) return "num";
    return null;
  }
  // 短 option 簇
  const letters = word.slice(1);
  for (let idx = 0; idx < letters.length; idx++) {
    const single = "-" + letters[idx];
    if (querySet?.has(single)) return "query";
    const ownsValue = strSet?.has(single) || numSet?.has(single);
    if (ownsValue) {
      const attached = letters.slice(idx + 1);
      if (attached) return null; // 值粘在本词（`-o0`、`-ul`）→ 无下一个词
      return numSet?.has(single) ? "num" : "str"; // 值在下一个词
    }
  }
  return null;
}

/** 取 shell 家族 `-c` / `-lc` / `--command` 的命令字符串（getopt 重排，payload 可能在用户名之后）。
 *  返回值已按 shell 词法去引号（`sh -c "reboot"` → `reboot`）。 */
function _shellCPayload(args: string[]): string | null {
  let foundC = false;
  let inlinePayload: string | null = null;
  let i = 0;
  while (i < args.length) {
    const token = args[i];
    if (token === "--") { i += 1; break; }
    if (!token.startsWith("-") && !token.startsWith("+")) break;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq >= 0 && token.slice(0, eq) === "--command") {
        foundC = true;
        inlinePayload = _dequotePayload(token.slice(eq + 1));
        break;
      }
      i += 1;
      continue;
    }
    // 短 option（含 `+` 簇）；bash -o / -O 取下一个词为值
    // ★ 2026-12-22 审计修复：① `-c` 粘连值（`bash -creboot` 的 getopt 语义下
    //   `creboot` 整串即命令）此前完全未解析，载体载荷丢失、`-creboot` 系列
    //   整体判 safe；② `-u`（nounset）是无参 flag，此前误入 consumesArg，
    //   导致 `bash -u -c reboot` 跳过 `-c` 载荷。现：c 后粘连字符（非纯
    //   o/O/u 选项字母）作为内联载荷；consumesArg 仅认 o/O。
    const letters = token.slice(1);
    if (letters.includes("c")) {
      foundC = true;
      const cIdx = letters.indexOf("c");
      const attached = letters.slice(cIdx + 1);
      // 粘连载荷：c 之后的字符。若仅由取参选项字母（o/O/u）组成，则按 getopt
      // 语义不是 -c 的载荷（如 `-co reboot` 的 -c 值在下一个词），不内联。
      if (attached && !/^[oOu]+$/.test(attached)) {
        inlinePayload = _dequotePayload(attached);
      }
    }
    const consumesArg = letters.includes("o") || letters.includes("O");
    i += 1 + (consumesArg ? 1 : 0);
  }
  if (!foundC) return null;
  if (inlinePayload !== null) return inlinePayload;
  return i < args.length ? _dequotePayload(args[i]) : null;
}

/** 取 `env -S '…'` / `--split-string '…'` 的载荷：split string 与后续 argv 合为一条命令。
 *  `env -S 'echo hi' reboot` 的 `hi reboot` 都是命令的一部分（hermes 同款：
 *  split string 自带前导 argv）。返回值已去引号。 */
function _envSplitPayload(args: string[]): string | null {
  const withArg = new Set(["-u", "-C", "-a"]); // 取值的 env 短 option（-S 单独处理）
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--") break;
    const bare = token.split("=", 1)[0];
    if (token.startsWith("--")) {
      if (bare === "--split-string") {
        const eq = token.indexOf("=");
        const parts: string[] = [];
        if (eq >= 0) parts.push(token.slice(eq + 1));
        else i++;
        for (let j = i + 1; j < args.length; j++) parts.push(args[j]);
        return _dequotePayload(parts.join(" ")) || null;
      }
      continue;
    }
    const letters = token.slice(1);
    for (let k = 0; k < letters.length; k++) {
      const single = "-" + letters[k];
      if (single === "-S") {
        const parts: string[] = [];
        const attached = letters.slice(k + 1);
        if (attached) parts.push(attached); // attached 值（`-Sfoo` 的 foo 是 split 内容）
        else {
          i++; // -S 的 split string 在下一个词——它本身就是命令文本
          if (i >= args.length) break;
          parts.push(args[i]);
        }
        for (let j = i + 1; j < args.length; j++) parts.push(args[j]);
        return _dequotePayload(parts.join(" ")) || null;
      }
      if (withArg.has(single)) { i += 1; break; }
    }
  }
  return null;
}

/** 取 `su|runuser -c "…"` 的载荷（`-c` 可跟在用户名之后）。返回值已去引号。 */
function _suCommandPayload(args: string[]): string | null {
  const valueShort = new Set(["s", "g", "G", "w", "u"]); // su 取下一个词为值的短 option
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--") return null;
    const bare = token.split("=", 1)[0];
    if (token.startsWith("--")) {
      if (bare === "--command" || bare === "--session-command") {
        const eq = token.indexOf("=");
        return eq >= 0 ? _dequotePayload(token.slice(eq + 1)) : (i + 1 < args.length ? _dequotePayload(args[i + 1]) : null);
      }
      i += 1;
      continue;
    }
    if (!token.startsWith("-")) continue;
    const letters = token.slice(1);
    for (let k = 0; k < letters.length; k++) {
      const ch = letters[k];
      if (ch === "c") {
        const attached = letters.slice(k + 1);
        return attached ? _dequotePayload(attached) : (i + 1 < args.length ? _dequotePayload(args[i + 1]) : null);
      }
      if (valueShort.has(ch)) { i += 1; break; }
    }
  }
  return null;
}

/** 按 shell 词法把一个（可能带引号的）命令串去引号：`"reboot"` → `reboot`。 */
function _dequotePayload(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  let i = 0;
  const out: string[] = [];
  while (i < trimmed.length) {
    while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
    if (i >= trimmed.length) break;
    const [, end, word] = _readShellWord(trimmed, i);
    out.push(_deobfuscateShellWord(word));
    i = end;
  }
  return out.join(" ").trim() || null;
}

/** 抽离 shell 载体的字面载荷，作为独立命令再扫一遍。
 *  端口 hermes `_carried_payloads` 的最小忠实子集：
 *   - `sh|bash|zsh|dash|ksh -c "…"` / `--command "…"` / `-lc`
 *   - `env -S '…'` / `--split-string '…'`
 *   - `su|runuser -c "…"`
 *   - `eval "…"`（eval 的 argv 整体交给 shell 执行）
 *   - `busybox|toybox <applet> …`（applet 是 argv[1]）
 *  只取**字面**字符串载荷，计算型载荷（`sh -c "$(...)"`）与 `find -exec` 等
 *  argv 语法超出静态扫描可达范围（hermes 同款边界）。 */
function _carrierPayloads(command: string): string[] {
  const payloads: string[] = [];
  const seen = new Set<string>();
  const add = (p: string | null): void => { if (p && !seen.has(p)) { seen.add(p); payloads.push(p); } };
  for (const pos of _iterShellCommandStarts(command)) {
    const [ws, we, word] = _readShellWord(command, pos);
    if (ws === we) continue;
    const base = _baseProgramName(word);
    const args = _shellSegmentTokens(command, we); // 该命令自身的 argv
    if (!args) continue;
    switch (base) {
      case "sh": case "bash": case "zsh": case "dash": case "ksh":
        add(_shellCPayload(args));
        break;
      case "env":
        add(_envSplitPayload(args));
        break;
      case "su": case "runuser":
        add(_suCommandPayload(args));
        break;
      case "eval": {
        // eval 无 option：`--` 除外，argv 整体就是 shell 代码
        const body = args[0] === "--" ? args.slice(1) : args;
        add(_dequotePayload(body.join(" ")));
        break;
      }
      case "busybox": case "toybox":
        if (args.length > 1 && !args[1].startsWith("-")) add(_dequotePayload(args.slice(1).join(" ")));
        break;
    }
  }
  return payloads;
}

/** 读一段命令（从 *from* 到下一个未引用分隔符）的 argv token（shlex 风格，最小忠实子集）。 */
function _shellSegmentTokens(command: string, from: number): string[] | null {
  const seg = _shellCommandSegment(command, from);
  const tokens: string[] = [];
  let i = 0;
  while (i < seg.length) {
    while (i < seg.length && /\s/.test(seg[i])) i++;
    if (i >= seg.length) break;
    const [, end, word] = _readShellWord(seg, i);
    if (end <= i) { i++; continue; } // 零长词（重定向操作符、孤立的引号等）：跳一字符，防死循环
    tokens.push(word);
    i = end;
  }
  return tokens;
}

/** 从 *start* 取一段命令（到未引用的 `;`/`&`/`|`/换行/`` ` ``/`)` 止），保留引号内字节。 */
function _shellCommandSegment(command: string, start: number): string {
  let i = start;
  let inSingle = false;
  let inDouble = false;
  while (i < command.length) {
    const c = command[i];
    if (inSingle) { if (c === "'") inSingle = false; }
    else if (inDouble) { if (c === '"') inDouble = false; else if (c === "\\" && i + 1 < command.length) i++; }
    else {
      if (c === "'") inSingle = true;
      else if (c === '"') inDouble = true;
      else if (c === ";" || c === "&" || c === "|" || c === "\n" || c === "`" || c === ")") break;
    }
    i++;
  }
  return command.slice(start, i).trim();
}

/** 命令起始偏移集合：行首 + 未引用的 `;`/`&`/`|`/换行/子 shell 开头之后（对齐 hermes `_iter_shell_command_starts` 的净效果）。 */
function* _iterShellCommandStarts(command: string): Generator<number> {
  yield 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (inSingle) { if (c === "'") inSingle = false; continue; }
    if (inDouble) {
      if (c === '"') inDouble = false;
      else if (c === "\\") i++;
      continue;
    }
    if (c === "'") inSingle = true;
    else if (c === '"') inDouble = true;
    else if (c === ";" || c === "&" || c === "|" || c === "\n") yield i + 1;
    else if (c === "$" && command[i + 1] === "(") yield i + 2;
    else if (c === "`") yield i + 1;
  }
}

/**
 * 抽离引号包裹的路径操作数：`rm -rf "/"` → `rm -rf /`（对齐 hermes `dequote_rm_operands` 的最小集）。
 * 只对「整词引号包裹、内容不含空白与 shell 操作符」的片段去引号，
 * 所以 `echo "rm -rf / is bad"`（含空格）仍是数据。 */
function _dequoteQuotedWords(command: string): string {
  return command.replace(
    /(["'])((?:\/|~|\$\{?[A-Za-z_]\w*\}?|-[A-Za-z][A-Za-z-]*|[A-Za-z]:)[^"'\s;&|<>`)]*)\1/g,
    (_m, _q: string, body: string) => body
  );
}

/**
 * 只把**未引用**的命令分隔符改写为换行并屏蔽引号正文（除 shell -c 载荷单独抽离外）：
 * 让 `_CMDPOS`（认行首）不消费引号/heredoc/注释里的 `;`/换行锚点。
 * 对齐 hermes `_mark_command_starts` + `_mask_quoted_newlines`（patterns.py:1610, wrappers.py:351）。
 */
export function maskQuotedSeparatorsAndNewlines(command: string): string {
  const src = command.replace(/<<['"](\w+)['"][\r\n]([\s\S]*?)[\r\n]\1/g, " <<HEREDOC>");
  const chars = src.split("");
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (inSingle) {
      if (c === "'") { inSingle = false; chars[i] = "'"; } else if (c !== "\n") chars[i] = " ";
      continue;
    }
    if (inDouble) {
      if (c === '"') { inDouble = false; chars[i] = '"'; continue; }
      if (c === "\\" && i + 1 < chars.length) { chars[i] = " "; chars[i + 1] = " "; i++; continue; }
      if (c !== "\n") chars[i] = " ";
      continue;
    }
    if (c === "'") { inSingle = true; chars[i] = " "; continue; }
    if (c === '"') { inDouble = true; chars[i] = " "; continue; }
    if (c === "#" && (i === 0 || /\s/.test(src[i - 1]))) {
      while (i < chars.length && chars[i] !== "\n") chars[i++] = " ";
      continue;
    }
    if (c === ";" || c === "&" || c === "|") chars[i] = "\n";
  }
  return chars.join("");
}

/** 命令位置 brace 展开变体（`bash -c "{rm,-rf,/}"` → `bash -c "rm -rf /"`；仅展开元素无空白的简单 brace）。 */
export function expandBraceWords(command: string): string[] {
  const out = new Set<string>();
  const re = /\{([^{},]{1,60},[^{}]*)\}/g;
  const cur = [command];
  let budget = 32;
  while (cur.length > 0 && budget-- > 0) {
    const s = cur.shift()!;
    for (const m of s.matchAll(re)) {
      const parts = m[1].split(",");
      if (parts.some((p) => /[\s;&|<>`$]/.test(p))) continue;
      // bash 对被重解析的命令词做 brace 展开：`{rm,-rf,/}` → 三个词 `rm -rf /`
      const joined = s.slice(0, m.index) + parts.join(" ") + s.slice(m.index! + m[0].length);
      if (!out.has(joined)) { out.add(joined); cur.push(joined); }
      for (const part of parts) {
        const next = s.slice(0, m.index) + part + s.slice(m.index! + m[0].length);
        if (!out.has(next)) { out.add(next); cur.push(next); }
        if (out.size >= 32) break;
      }
      break;
    }
  }
  return [...out];
}

/**
 * 生成「地板变体」命令：把 wrapper 前缀剥掉、重定向空白化、载体抽离、
 * 引号路径去引号后的若干投影。返回**唯一**变体列表（含原文）。
 *
 * 对齐 hermes `hardline_detection_variants` 的最小忠实子集：
 * 原文 + 前导重定向空白化 + 各包装器剥离 + 各载体载荷（递归 `_MAX_CARRIER_DEPTH` 层）。
 * 调用方对**锚定规则**跑这些变体，等价于 hermes 把投影后的动词放回 `_CMDPOS` 锚点。
 */
export function hardlineFloorVariants(command: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (v: string): void => { if (v && !seen.has(v)) { seen.add(v); out.push(v); } };

  const raw = command;
  add(raw);

  // 1. 前导重定向空白化（`2>/dev/null reboot` → ` reboot`）
  const redirBlanked = _blankLeadingRedirects(raw);
  add(redirBlanked);

  // 2. 包装器剥离：对每个命令起始偏移解析包装器链，把前缀空白化
  const peeled = _blankWrapperPrefixes(raw);
  add(peeled);
  add(_blankLeadingRedirects(peeled));

  // 3. 引号路径去引号（对原文与剥离后的变体）
  add(_dequoteQuotedWords(raw));
  add(_dequoteQuotedWords(peeled));

  // 4. 载体载荷（递归有界深度）
  let frontier = [raw];
  for (let depth = 0; depth < _MAX_CARRIER_DEPTH; depth++) {
    const next: string[] = [];
    for (const source of frontier) {
      for (const payload of _carrierPayloads(source)) {
        add(payload);
        add(_blankWrapperPrefixes(payload));
        add(_blankLeadingRedirects(payload));
        add(_dequoteQuotedWords(payload));
        next.push(payload);
      }
    }
    if (next.length === 0) break;
    frontier = next;
  }

  // 5. ★ R42：对载体/包装剥离后的变体再做「引号分隔符/换行掩码」——
  // 保留真引号让引号载体（sh -c "reboot"）载荷可见，而引号内 `;`/`\n` 不再充当命令锚点。
  // 注：原始 `original` 直接调用方传入的 normalizedForFloor 已是掩码后文本。
  const extra = [...out].map(maskQuotedSeparatorsAndNewlines);
  for (const v of extra) add(v);
  // 6. 简单 brace 展开变体（`{rm,-rf,/}` → `rm -rf /`）——仅对载体抽离后的命令词投影跑。
  for (const b of expandBraceWords(command)) {
    add(maskQuotedSeparatorsAndNewlines(b));
  }

  return out;
}

/** 把每个命令起始处的前导 exec 包装器链空白化，使系统动词落回锚点。 */
function _blankWrapperPrefixes(command: string): string {
  const edits: Array<[number, number]> = [];
  let lastEnd = -1;
  for (const start of _iterShellCommandStarts(command)) {
    const end = _wrapperPrefixEnd(command, start);
    if (end > start) {
      edits.push([start, end]);
      lastEnd = end;
    }
  }
  edits.sort((a, b) => a[0] - b[0]);
  let result = command;
  for (const [s, e] of edits.reverse()) {
    if (e > s) result = result.slice(0, s) + " " + result.slice(e);
    void lastEnd;
  }
  return result;
}

// ── rm 选项解析（G2/T2 审计修复：短/长选项等价集单点定义）──────────────────
//
// GNU rm 的删除语义由「递归(-r/--recursive) + 强制(-f/--force)」组合决定。
// 旧实现中 dangerous/destructive/caution 三层与定时任务黑名单各自用正则、
// 且只认短选项，`rm --recursive --force ./dir`、`rm -r --force /` 等
// 长选项/混合组合全部漏判。此处按 token 解析，供各层共用（F1 教训：
// 语义面单点定义、消费方派生，杜绝双表漂移）。

/** 单个 rm 调用的选项标志。 */
export interface RmOptionFlags {
  /** 含递归选项（短簇内 r/R 或 --recursive） */
  recursive: boolean;
  /** 含强制选项（短簇内 f 或 --force） */
  force: boolean;
}

/** 单个 rm 调用的解析结果。 */
export interface RmInvocation {
  flags: RmOptionFlags;
  /** 首个非选项目标 token（向后兼容）；无目标时为 undefined */
  target?: string;
  /**
   * ★ 审计 2026-12-24：全部非选项目标 token。此前只记录首个目标，
   * `rm -rf ./node_modules /etc` 的后续破坏性操作数被完全忽略。
   */
  targets: string[];
}

const RM_LONG_OPT_RE = /^--(recursive|force)(?:=true)?/i;

/**
 * 解析命令中所有 rm 调用的选项与首个目标。
 *
 * 选项扫描到命令分隔符（`;` `|` `&` 换行）为止——GNU rm 允许选项出现在操作数
 * 之后（`rm dir -rf /` 等价 `rm -rf dir /`），操作数之后仍继续收集选项；
 * 首个非选项 token 记为目标。未识别的长选项（--verbose 等）视为目标起点，
 * 与原正则语义一致（不扩大拦截面）。
 */
export function parseRmInvocations(command: string): RmInvocation[] {
  const invocations: RmInvocation[] = [];
  const rmRe = /\brm\b/gi;
  let m: RegExpExecArray | null;
  while ((m = rmRe.exec(command)) !== null) {
    const parsed = parseRmOptionsFrom(command, m.index + m[0].length);
    invocations.push({ flags: parsed.flags, target: parsed.target, targets: parsed.targets });
  }
  return invocations;
}

function parseRmOptionsFrom(command: string, start: number): { flags: RmOptionFlags; target?: string; targets: string[] } {
  // ★ R42：shell 去引号后执行——`rm "-rf" /` 的选项 token 带外层引号，
  // 判选项时用剥引号的副本；目标列表保留原 token（向后兼容既有测试），由目标判定侧 normalize。
  const stripQ = (t: string): string => {
    const m = /^(["'])(.*)\1$/.exec(t);
    return m ? m[2] : t;
  };
  const flags: RmOptionFlags = { recursive: false, force: false };
  let i = start;
  const targets: string[] = [];
  let optionsEnded = false;
  while (i < command.length) {
    const ws = /^\s+/.exec(command.slice(i));
    if (ws) {
      i += ws[0].length;
      if (/\n/.test(ws[0])) break;
      if (i >= command.length) break;
    }
    const rawTok = /^[^\s;|&]+/.exec(command.slice(i))?.[0] ?? "";
    if (!rawTok) break;
    const tok = stripQ(rawTok);
    if (/^[;|&]/.test(tok)) break;
    if (optionsEnded) {
      targets.push(rawTok);
      i += rawTok.length;
      continue;
    }
    if (tok === "--") {
      i += rawTok.length;
      optionsEnded = true;
      continue;
    }
    if (tok.startsWith("--")) {
      const lm = /^--(recursive|force)/i.exec(tok);
      if (lm) {
        if (/^--recursive/i.test(lm[0])) flags.recursive = true;
        else flags.force = true;
        i += rawTok.length;
        continue;
      }
    } else if (/^-[a-zA-Z]/.test(tok)) {
      const sm = /^-[a-zA-Z]+/.exec(tok)!;
      for (const c of sm[0].slice(1)) {
        if (c === "r" || c === "R") flags.recursive = true;
        else if (c === "f") flags.force = true;
      }
      i += rawTok.length;
      continue;
    }
    targets.push(rawTok);
    i += rawTok.length;
  }
  return { flags, target: targets[0], targets };
}

/** 是否存在「递归 + 强制」组合的 rm 调用（短/长选项任意次序、任意混合）。 */
export function isRecursiveForceRm(command: string): boolean {
  return parseRmInvocations(command).some((inv) => inv.flags.recursive && inv.flags.force);
}

/** 是否存在递归选项的 rm 调用（force 可选）。 */
export function isRecursiveRm(command: string): boolean {
  return parseRmInvocations(command).some((inv) => inv.flags.recursive);
}

/** 是否存在强制选项的 rm 调用。 */
export function isForceRm(command: string): boolean {
  return parseRmInvocations(command).some((inv) => inv.flags.force);
}

// ── Dangerous Patterns (Require Approval) ─────────────────

export interface DangerousPattern {
  /** 编译后的正则，或判定函数（rm 短/长选项等价集等单条正则无法表达的语义） */
  pattern: RegExp | ((command: string) => boolean);
  /** 人类可读的原因 */
  reason: string;
}

/**
 * Dangerous 模式 — 需要人工批准但可被 yolo 模式覆盖。
 *
 * 借鉴 hermes-agent tools/approval.py DANGEROUS_PATTERNS（47 个模式）。
 * 这些命令有副作用但可恢复，在 yolo 模式下自动通过，
 * 非 yolo 模式下需要用户确认。
 *
 * 分类：
 *   - 文件删除（rm -r、rmdir）
 *   - 权限修改（chmod 777、chown）
 *   - 版本控制（git push --force、git reset --hard）
 *   - 包管理（npm install、pip install）
 *   - 网络下载执行（curl|sh、wget|bash）
 *   - 系统配置（sysctl、iptables）
 *   - 容器操作（docker rm、docker rmi）
 */
export const DANGEROUS_PATTERNS: DangerousPattern[] = [
  // ── 文件删除 ──
  // ★ 2026-12-21 审计修复 G2：rm 短/长选项等价集由 parseRmInvocations 单点解析；
  //   旧正则只认短选项，`rm --recursive ./dir` / `rm --force file` 可绕过审批。
  { pattern: isRecursiveRm, reason: "recursive file deletion" },
  { pattern: isForceRm, reason: "force file deletion" },
  { pattern: /\brmdir\b/i, reason: "directory removal" },
  // ── 权限修改 ──
  { pattern: /\bchmod\s+(-[^\s]*\s+)*777\b/i, reason: "chmod 777 (world-writable)" },
  { pattern: /\bchmod\s+(-[^\s]*\s+)*-R\b/i, reason: "recursive chmod" },
  { pattern: /\bchown\b/i, reason: "ownership change" },
  { pattern: /\bchgrp\b/i, reason: "group change" },
  // ── 版本控制 ──
  { pattern: /\bgit\s+push\s+(-[^\s]*\s+)*--force\b/i, reason: "git push --force" },
  { pattern: /\bgit\s+push\s+(-[^\s]*\s+)*-f\b/i, reason: "git push -f (force)" },
  { pattern: /\bgit\s+reset\s+--hard\b/i, reason: "git reset --hard" },
  { pattern: /\bgit\s+clean\s+-[^\s]*f/i, reason: "git clean -f (force)" },
  { pattern: /\bgit\s+rebase\b/i, reason: "git rebase" },
  // ── 包管理 ──
  { pattern: /\bnpm\s+install\b/i, reason: "npm install (executes install scripts)" },
  { pattern: /\bnpm\s+i\s+/i, reason: "npm install (executes install scripts)" },
  { pattern: /\bpip\s+install\b/i, reason: "pip install" },
  { pattern: /\bpip3\s+install\b/i, reason: "pip3 install" },
  { pattern: /\byarn\s+add\b/i, reason: "yarn add" },
  { pattern: /\bpnpm\s+add\b/i, reason: "pnpm add" },
  // ── 网络下载执行 ──
  { pattern: /\bcurl\b[^\n|]*\|\s*(sh|bash|zsh|python|perl)\b/i, reason: "curl piped to shell interpreter" },
  { pattern: /\bwget\b[^\n|]*\|\s*(sh|bash|zsh|python|perl)\b/i, reason: "wget piped to shell interpreter" },
  { pattern: /\bcurl\b[^\n]*\|\s*sh\b/i, reason: "curl | sh" },
  // ── 系统配置 ──
  { pattern: /\bsysctl\b/i, reason: "kernel parameter modification" },
  { pattern: /\biptables\b/i, reason: "firewall rule modification" },
  { pattern: /\bufw\b/i, reason: "firewall rule modification" },
  // ── 容器操作 ──
  { pattern: /\bdocker\s+rm\b/i, reason: "docker container removal" },
  { pattern: /\bdocker\s+rmi\b/i, reason: "docker image removal" },
  { pattern: /\bdocker\s+compose\s+(down|restart|kill)\b/i, reason: "docker compose destructive action" },
  { pattern: /\bdocker\s+volume\s+rm\b/i, reason: "docker volume removal" },
  { pattern: /\bdocker\s+system\s+prune\b/i, reason: "docker system prune" },
  // ── 进程管理 ──
  { pattern: /\bkillall\b/i, reason: "kill all processes by name" },
  { pattern: /\bpkill\b/i, reason: "kill processes by pattern" },
  { pattern: /\bkill\s+-9\b/i, reason: "kill -9 (SIGKILL)" },
  // ── 磁盘操作 ──
  { pattern: /\bdu\s+-[^\s]*h/i, reason: "disk usage (may be slow on large dirs)" },
  { pattern: /\bdf\s+-[^\s]*h/i, reason: "disk free check" },
  // ── sudo ──
  { pattern: /\bsudo\s+-S\b/i, reason: "sudo -S (password from stdin — possible brute force)" },
  { pattern: /\bsudo\s+-k\b/i, reason: "sudo -k (reset timestamp)" },
  // ── 网络工具 ──
  { pattern: /\bnc\b/i, reason: "netcat (network tool)" },
  { pattern: /\bncat\b/i, reason: "ncat (network tool)" },
  { pattern: /\bssh\b/i, reason: "ssh (remote shell)" },
  { pattern: /\bscp\b/i, reason: "scp (remote copy)" },
  { pattern: /\brsync\b/i, reason: "rsync (remote sync)" },
  // ── 编译/构建 ──
  { pattern: /\bmake\b/i, reason: "make (executes Makefile)" },
  { pattern: /\bgcc\b/i, reason: "gcc compilation" },
  { pattern: /\bg\+\+\b/i, reason: "g++ compilation" },
  // ── 数据库 ──
  { pattern: /\bDROP\s+(TABLE|DATABASE|SCHEMA)\b/i, reason: "SQL DROP" },
  { pattern: /\bTRUNCATE\s+TABLE\b/i, reason: "SQL TRUNCATE" },
  { pattern: /\bDELETE\s+FROM\b/i, reason: "SQL DELETE" },
  // ── 其他 ──
  { pattern: /\bcrontab\b/i, reason: "crontab modification" },
  { pattern: /\bat\b\s+\d/i, reason: "at (scheduled command)" },
];

// ── Hardline Check ────────────────────────────────────────

export interface HardlineCheckResult {
  /** 是否被阻止 */
  blocked: boolean;
  /** 阻止原因（blocked=true 时有值） */
  reason?: string;
  /** 归一化后的命令（用于日志/审计） */
  normalizedCommand?: string;
}

/**
 * 检查命令是否匹配 Hardline 无条件阻止模式。
 *
 * 在匹配前先归一化命令，防止 ANSI/null/Unicode/反斜杠绕过。
 *
 * @example
 * ```ts
 * const result = checkHardline("rm -rf /");
 * if (result.blocked) {
 *   throw new Error(`BLOCKED (hardline): ${result.reason}`);
 * }
 * ```
 */
export function checkHardline(command: string): HardlineCheckResult {
  return checkHardlineCore(command, command);
}

/**
 * 对「转义字节视作普通词字符」的副本再跑一次硬线扫描（hermes `_command_detection_variants` 对齐）。
 * 放在所有主检测面之后，作为额外投递面：返回 null 表示主检测已命中或没有转义字节。
 */
function checkHardlineEscaped(command: string, original: string): HardlineCheckResult | null {
  const escapedCmd = escapeBytesAsText(command);
  const escapedOrig = escapeBytesAsText(original);
  if (escapedCmd === command && escapedOrig === original) return null;
  return checkHardlineCore(escapedCmd, escapedOrig);
}

/**
 * `checkHardline` 的变体感知核心。
 *
 * `command`：被检测的命令（通常已做引号数据掩码 + 归一化，见 shell-command-risk）。
 * `original`：原始命令文本。地板投影（wrapper 剥离 / 重定向空白化 / 载体抽离）
 * 必须读**原文**：引号载体的载荷（`sh -c "reboot"`）在掩码后已变成数据，
 * 只有原文里才看得见 shell 真正会执行的字符串。各投影变体仍各自走一遍
 * 混淆剥离（ANSI/null/NFKC/反斜杠/空字面量）再匹配。
 */
function stripQuotedHeredocForFloor(text: string): string {
  return text.replace(/<<['"](\w+)['"][\r\n]([\s\S]*?)[\r\n]\1/g, " <<HEREDOC>");
}

function carrierPayloadTexts(text: string): string[] {
  const out = new Set<string>();
  let frontier = [text];
  for (let depth = 0; depth < _MAX_CARRIER_DEPTH && frontier.length; depth++) {
    const next: string[] = [];
    for (const src of frontier) {
      for (const p of _carrierPayloads(src)) {
        if (!out.has(p)) { out.add(p); next.push(p); }
      }
    }
    frontier = next;
  }
  return [...out];
}

export function checkHardlineCore(command: string, original: string): HardlineCheckResult {
  const normalized = normalizeCommand(command).toLowerCase();
  const originalMasked = normalizeCommand(maskQuotedSeparatorsAndNewlines(stripQuotedHeredocForFloor(original))).toLowerCase();

  // 掩码文本全量匹配（非锚定 + 锚定规则都在已掩码 shell 可见面上判定）。
  for (const entry of HARDLINE_PATTERNS) {
    if (entry.pattern.test(normalized)) {
      return { blocked: true, reason: entry.reason, normalizedCommand: normalized };
    }
  }
  // 若调用方直接以原文调 checkHardlineCore（original === 原文）——如 checkHardline(original)——
  // 用引号分隔符掩码后的 originalMasked 匹配非锚定规则，避免 `echo "rm -rf /"` 误判硬线；
  // 同时保留对原文 `sh -c "rm -rf /"` 的可见性：载体载荷变体（已去引号）在下方锚定与非锚定一起匹配。
  for (const entry of HARDLINE_PATTERNS) {
    if (entry.pattern.test(originalMasked)) {
      return { blocked: true, reason: entry.reason, normalizedCommand: originalMasked };
    }
  }

  // 锚定规则（系统动词族）：原文之外，再对地板投影变体逐个匹配。
  // 使 `flock /lock shutdown`、`2>/dev/null reboot`、`sh -c "reboot"`
  // 落回 `_CMDPOS` 锚点。投影是命令位置的检测投影（hermes 同款定位），
  // 不是安全边界；非锚定规则不参与变体匹配（它们在任何前缀后都会命中，
  // 只对变体跑锚定规则避免把散文误投影成命中）。
  // 载体载荷必须从**原文**抽取（去引号后才能看见 `bash -c "{rm,-rf,/}"` 的载荷），
  // 引号掩码只用于整条命令的判定面。
  const carrierTexts = carrierPayloadTexts(original);
  for (const variant of hardlineFloorVariants(originalMasked)) {
    const variantNormalized = normalizeCommand(variant).toLowerCase();
    if (variantNormalized === normalized) continue; // 原文已在上面全量匹配过
    for (const entry of HARDLINE_PATTERNS) {
      if (entry.pattern.test(variantNormalized)) {
        return { blocked: true, reason: entry.reason, normalizedCommand: variantNormalized };
      }
    }
  }
  // 载体载荷（sh -c "…"、eval …）本身就是被执行的命令文本：去引号后可匹配全部硬线规则，
  // 但散文里的引号句子不是载体，不会被误放进来。
  const carrierVariants: string[] = [...carrierTexts];
  for (const payload of carrierTexts) {
    // brace 展开（`bash -c "{rm,-rf,/}"` → `rm -rf /`）作用在已抽离的载体命令词上
    carrierVariants.push(...expandBraceWords(payload));
  }
  for (const payload of carrierVariants) {
    const v = normalizeCommand(maskQuotedSeparatorsAndNewlines(payload)).toLowerCase();
    for (const entry of HARDLINE_PATTERNS) {
      if (entry.pattern.test(v)) {
        return { blocked: true, reason: entry.reason, normalizedCommand: v };
      }
    }
  }

  return checkHardlineEscaped(command, original) ?? { blocked: false, normalizedCommand: normalized };
}

// ── Dangerous Check ───────────────────────────────────────

export interface DangerousCheckResult {
  /** 是否需要批准 */
  needsApproval: boolean;
  /** 原因 */
  reason?: string;
  /** 归一化后的命令 */
  normalizedCommand?: string;
}

/**
 * 检查命令是否匹配 Dangerous 模式（需要人工批准）。
 *
 * 在 yolo 模式下，dangerous 命令自动通过；
 * 非 yolo 模式下，需要用户确认。
 *
 * @example
 * ```ts
 * const hardline = checkHardline(cmd);
 * if (hardline.blocked) throw new Error(`BLOCKED: ${hardline.reason}`);
 * const dangerous = checkDangerous(cmd);
 * if (dangerous.needsApproval && !yoloMode) {
 *   const approved = await requestApproval(cmd, dangerous.reason);
 *   if (!approved) throw new Error("User denied");
 * }
 * ```
 */
export function checkDangerous(command: string): DangerousCheckResult {
  const escaped = escapeBytesAsText(command);
  return checkDangerousNormalized(normalizeCommand(escaped).toLowerCase());
}

/**
 * 不可被 yolo 放过的 dangerous 子集（hermes approval_floors.py 对齐）。
 *
 * 注意：不能直接用 DANGEROUS_PATTERNS 的裸词模式——`crontab -l`、`sysctl -a`、
 * `echo crontab`、`meet at 5` 都只是只读/散文，误判会让日常排查无法进行。
 * 这里只认「真实修改动作 + 命令起始位置」，原因文案与 DANGEROUS_PATTERNS 保持一致。
 */
const DANGEROUS_HARDLINE_RULES: Array<{ re: RegExp; reason: string }> = [
  { re: /\bsudo\s+-(?:S|k)\b/i, reason: "sudo -S/-k (credential/timestamp manipulation)" },
  { re: /\bcrontab\s+-(?:[a-z]*[er]|r|e)\b|\bcrontab\s+--(?:edit|remove)\b/i, reason: "crontab modification" },
  { re: /\bsysctl\s+-w\b|\bsysctl\s+[\w.]+\s*=/i, reason: "kernel parameter modification" },
  { re: /(?:^|[;&|\n])\s*at\s+\d{1,2}:\d{2}\b/i, reason: "at (scheduled command)" },
  { re: /\biptables\s+-(?:A|D|F|I|P|X|Z)\b|\bufw\s+(?:enable|disable|reload|default|allow|deny)\b/i, reason: "firewall rule modification" },
];

export function checkDangerousHardline(command: string): DangerousCheckResult {
  const escaped = escapeBytesAsText(command);
  return checkDangerousHardlineCore(normalizeCommand(command), normalizeCommand(escaped));
}

function checkDangerousHardlineCore(...norms: string[]): DangerousCheckResult {
  for (const normalized of norms) {
    for (const { re, reason } of DANGEROUS_HARDLINE_RULES) {
      if (re.test(normalized)) {
        return { needsApproval: true, reason, normalizedCommand: normalized };
      }
    }
  }
  return { needsApproval: false, normalizedCommand: norms[0] };
}

function checkDangerousNormalized(normalized: string): DangerousCheckResult {
  for (const { pattern, reason } of DANGEROUS_PATTERNS) {
    if (testPattern(pattern, normalized)) {
      return { needsApproval: true, reason, normalizedCommand: normalized };
    }
  }

  return { needsApproval: false, normalizedCommand: normalized };
}

/** 安全执行模式匹配（重置 lastIndex；兼容正则与判定函数两种形态） */
function testPattern(pattern: RegExp | ((command: string) => boolean), command: string): boolean {
  if (typeof pattern === "function") return pattern(command);
  pattern.lastIndex = 0;
  return pattern.test(command);
}

// ── Unified Command Guard ─────────────────────────────────

export type CommandGuardAction = "block" | "approve" | "allow";

export interface CommandGuardResult {
  /** 最终决策 */
  action: CommandGuardAction;
  /** 原因 */
  reason?: string;
  /** 归一化后的命令 */
  normalizedCommand?: string;
  /** 是否匹配了 hardline 模式 */
  hardlineBlocked: boolean;
  /** 是否匹配了 dangerous 模式 */
  dangerousMatched: boolean;
  /** dangerous 模式的原因 */
  dangerousReason?: string;
}

/**
 * 统一命令守卫入口 — 组合 Hardline + Dangerous 检测。
 *
 * 借鉴 hermes-agent tools/approval.py check_all_command_guards：
 *   1. 先检查 Hardline（无条件阻止）
 *   2. 再检查 Dangerous（需批准）
 *   3. 都不匹配则允许
 *
 * @param command 原始命令
 * @param yoloMode 是否为 yolo 模式（自动批准 dangerous 命令）
 */
export function checkAllCommandGuards(
  command: string,
  yoloMode: boolean = false,
): CommandGuardResult {
  const normalized = normalizeCommand(command);
  const normalizedLower = normalized.toLowerCase();
  const escaped = escapeBytesAsText(command);
  const escapedLower = escapeBytesAsText(normalizedLower);

  // 1. Hardline 检查（无条件阻止；锚定规则叠加地板投影变体；转义字节视图另扫一次）
  const hardline = checkHardlineCore(normalizedLower, command);
  const escapedHardline = hardline.blocked ? hardline : checkHardlineCore(escapedLower, escaped);
  if (escapedHardline.blocked) {
    return {
      action: "block",
      reason: escapedHardline.reason,
      normalizedCommand: escapedHardline.normalizedCommand,
      hardlineBlocked: true,
      dangerousMatched: false,
    };
  }

  // 2. Dangerous 检查（原文 + 转义字节视图）
  const dangerous = checkDangerousNormalized(normalizedLower);
  const escapedDangerous = dangerous.needsApproval ? dangerous : checkDangerousNormalized(escapedLower);
  if (escapedDangerous.needsApproval) {
    // yolo 模式自动批准，否则需要人工批准
    return {
      action: yoloMode ? "allow" : "approve",
      reason: escapedDangerous.reason,
      normalizedCommand: escapedDangerous.normalizedCommand,
      hardlineBlocked: false,
      dangerousMatched: true,
      dangerousReason: escapedDangerous.reason,
    };
  }

  // 3. 默认允许
  return {
    action: "allow",
    normalizedCommand: normalized,
    hardlineBlocked: false,
    dangerousMatched: false,
  };
}

// ── Environment Variable Denylist ─────────────────────────

/**
 * 环境变量写入黑名单：LLM provider 凭据 + RCE 向量。
 *
 * 借鉴 hermes-agent _HERMES_PROVIDER_ENV_BLOCKLIST + GHSA-rhgp-j443-p4rf。
 *
 * 这些变量绝不应通过 skill 声明的 required_environment_variables
 * 或 config.yaml 的 env_passthrough 注入子进程——
 * 否则会绕过沙箱凭据擦除或实现 RCE。
 */
export const ENV_VAR_NAME_DENYLIST: ReadonlySet<string> = new Set([
  // ── LLM Provider 凭据（绝不能注入子进程） ──
  "OPENAI_API_KEY",
  "OPENAI_API_BASE",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "OPENAI_ORGANIZATION",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENROUTER_API_KEY",
  "GOOGLE_API_KEY",
  "DEEPSEEK_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "TOGETHER_API_KEY",
  "PERPLEXITY_API_KEY",
  "COHERE_API_KEY",
  "FIREWORKS_API_KEY",
  "XAI_API_KEY",
  "HELICONE_API_KEY",
  "PARALLEL_API_KEY",
  "FIRECRAWL_API_KEY",
  "FIRECRAWL_API_URL",
  "LLM_MODEL",

  // ── RCE 向量（绝不能由 skill/config 注入） ──
  "LD_PRELOAD",        // 动态链接器劫持 — 任意 .so 注入
  "LD_LIBRARY_PATH",   // 动态链接器搜索路径劫持
  "LD_AUDIT",          // 审计库注入
  "LD_BIND_NOW",       // （非 RCE 但影响链接器行为，保守阻止）
  "DYLD_INSERT_LIBRARIES", // macOS 等价物
  "DYLD_LIBRARY_PATH",
  "DYLD_FALLBACK_LIBRARY_PATH",
  "PYTHONPATH",        // Python 模块搜索路径劫持
  "PYTHONSTARTUP",     // Python 启动时执行任意文件
  "PYTHONHOME",        // Python 解释器根目录劫持
  "NODE_PATH",         // Node.js 模块搜索路径劫持
  "NODE_OPTIONS",      // Node.js 启动参数注入（--require 等）
  "RUBYLIB",           // Ruby 模块搜索路径劫持
  "RUBYOPT",           // Ruby 启动参数注入
  "PERL5LIB",          // Perl 模块搜索路径劫持
  "PERL5OPT",          // Perl 启动参数注入
  "PERLLIB",
  "JAVA_TOOL_OPTIONS", // JVM 启动参数注入（-agentlib 等）
  "_JAVA_OPTIONS",
  "JDK_JAVA_OPTIONS",

  // ── Shell/编辑器劫持 ──
  "PATH",              // 修改 PATH 可劫持任意命令
  "SHELL",             // 修改默认 shell
  "BASH_ENV",          // bash 非交互启动时执行的脚本
  "ENV",               // POSIX sh 启动时执行的文件
  "ZDOTDIR",           // zsh 配置目录劫持
  "EDITOR",            // 编辑器劫持（visudo、crontab -e 等会调用）
  "VISUAL",            // 同上
  "GIT_EDITOR",        // git 调用的编辑器
  "GIT_SSH_COMMAND",   // git 调用的 SSH 命令（可注入任意命令）
  "GIT_SSH",
  "PROMPT_COMMAND",    // bash 每次提示前执行的命令
  "TERM",              // 非安全向量但影响终端行为，保守阻止

  // ── Hermes/EvoClaw 内部状态（绝不能由子进程修改） ──
  "HERMES_HOME",
  "EVOCLAW_HOME",
  "HERMES_SESSION_KEY",
  "EVOCLAW_SESSION_KEY",
  "HERMES_GATEWAY_SESSION",
  "HERMES_YOLO_MODE",  // 冻结于导入时，运行时修改是注入攻击
  "EVOCLAW_YOLO_MODE",
]);

/**
 * 检查环境变量名是否在写入黑名单中。
 *
 * @returns true 表示该变量不应由 skill/config 注入子进程
 */
export function isEnvVarDenied(varName: string): boolean {
  return ENV_VAR_NAME_DENYLIST.has(varName);
}

/**
 * 过滤环境变量字典，移除黑名单中的项。
 *
 * @returns 过滤后的新字典（不修改输入）
 */
export function filterDeniedEnvVars(
  env: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_VAR_NAME_DENYLIST.has(key)) {
      result[key] = value;
    }
  }
  return result;
}

// ── Invisible Unicode Characters ──────────────────────────

/**
 * 不可见/双向 Unicode 字符集合（注入攻击常用）。
 *
 * 端口自 hermes-agent tools/threat_patterns.py INVISIBLE_CHARS。
 * 包括：零宽空格、零宽连接符、双向控制字符、BOM 等。
 */
export const INVISIBLE_CHARS: ReadonlySet<string> = new Set([
  "\u200b", // 零宽空格
  "\u200c", // 零宽非连接符
  "\u200d", // 零宽连接符
  "\u2060", // 词连接符
  "\u2062", // 不可见乘号
  "\u2063", // 不可见分隔符
  "\u2064", // 不可见加号
  "\ufeff", // 零宽不换行空格（BOM）
  "\u202a", // 从左到右嵌入
  "\u202b", // 从右到左嵌入
  "\u202c", // 弹出方向格式化
  "\u202d", // 从左到右覆盖
  "\u202e", // 从右到左覆盖
  "\u2066", // 从左到右隔离
  "\u2067", // 从右到左隔离
  "\u2068", // 第一个强字符隔离
  "\u2069", // 弹出方向隔离
]);

/**
 * 检测文本中是否包含不可见 Unicode 字符。
 *
 * @returns 命中的码点列表（如 ["U+200B", "U+202E"]），空数组表示无命中
 */
export function detectInvisibleChars(text: string): string[] {
  if (!text) return [];
  const hits: string[] = [];
  const seen = new Set<string>();
  for (const ch of text) {
    if (INVISIBLE_CHARS.has(ch) && !seen.has(ch)) {
      seen.add(ch);
      hits.push(`U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
    }
  }
  return hits;
}

// ── R2-3: 破坏性命令检测（借鉴 hermes-agent _is_destructive_command） ──

/**
 * 破坏性命令模式。
 *
 * 借鉴 hermes-agent agent/tool_executor.py 的 _is_destructive_command：
 *   匹配会导致数据丢失或系统不可逆变更的命令。
 *   这类命令在执行前应自动 checkpoint 快照工作目录。
 */
const DESTRUCTIVE_COMMAND_PATTERNS: Array<RegExp | ((command: string) => boolean)> = [
  // 文件删除
  // ★ 2026-12-21 审计修复 G2：短/长选项等价集；递归即破坏性（force 可选），
  //   与原 -rf? 语义一致。`rm --force 单文件` 不误报，仅递归（含 r+f 组合）判破坏性。
  isRecursiveRm,
  /\brmdir\s+\/s\b/i,           // Windows
  /\bdel\s+\/[sfq]/i,           // Windows del
  // Git 破坏性操作
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[fd]/i,
  /\bgit\s+push\s+(?:-f|--force)/i,
  // 磁盘/文件系统
  /\bmkfs\b/i,
  /\bdd\s+.*of=\/dev\//i,
  /\bfdisk\b/i,
  /\bformat\s+[a-z]:/i,         // Windows format
  // 系统操作
  /\bshutdown\b/i,
  /\breboot\b/i,
  /\bhalt\b/i,
  /\bpoweroff\b/i,
  // 权限/所有权
  /\bchmod\s+-R\s+0?777\b/i,
  /\bchown\s+-R\b/i,
  // 进程
  /\bkillall\b/i,
  /\bpkill\s+-9\b/i,
  // fork bomb
  /:\(\)\{.*:|:&\};:/,
];

/**
 * 检测命令是否为破坏性命令。
 *
 * 借鉴 hermes-agent _is_destructive_command：
 *   返回 true 时应在执行前自动 checkpoint 工作目录，
 *   以便用户可以回滚。
 *
 * @param command 待检测的命令字符串
 * @returns true 表示该命令是破坏性的
 */
export function isDestructiveCommand(command: string): boolean {
  if (!command) return false;
  // 归一化后再匹配（防止 ANSI/Unicode 绕过）
  const normalized = normalizeCommand(command).toLowerCase();
  return DESTRUCTIVE_COMMAND_PATTERNS.some((pattern) => testPattern(pattern, normalized));
}
