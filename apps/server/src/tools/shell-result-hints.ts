/**
 * shell_exec 结果注解：退出码语义 + 失败恢复提示 + 掩盖成功告警。
 *
 * 对标 hermes-agent `tools/terminal_tool_result.py`（`_interpret_exit_code` /
 * `_interpret_signal_exit` / `_EXIT_CODE_SEMANTICS`）与 `tools/terminal_hints.py`
 * （`annotate_failure` / `annotate_masked_success`）。
 *
 * 为什么需要：EvoClaw 的 shell_exec 此前只回 `exitCode` 数字。模型看到
 * `grep` 返回 1、`diff` 返回 1、`test` 返回 1 时会当成真失败，白白多跑一轮
 * 调查；看到 `137` 不知道是 OOM；看到 `command not found` 反复重试同一条
 * 命令。hermes 用一张「非零但正常」的语义表 + 一组按出现频率排序的输出模式
 * 提示把这一类浪费全部消掉。
 *
 * ★ 两层概念必须分开（EvoClaw 特有，hermes 没有 success 概念故不需要）：
 *   - `exit_code_meaning`：**给模型看的语义说明**，宽——`git` 的 1、`curl` 的
 *     7 都值得解释（「常常正常」「连不上主机」）。
 *   - `non_error_exit`：**给失败记账用的豁免**，窄——只有 grep/diff/test 这类
 *     「退出码就是答案」的才豁免。`curl` 连不上仍是失败，不能豁免，否则失败链
 *     与自动续跑都不触发。见 `NON_ERROR_EXITS`。
 *
 * 纪律：
 *   - **纯函数**，无 IO、无配置读取；
 *   - **绝不改写退出码**——只追加 `exit_code_meaning` / `hint` /
 *     `non_error_exit` 三个可选字段；
 *   - 失败提示只看前 4000 字符（错误头在开头），首个匹配即返回；
 *   - 退出码 0 时只可能给「掩盖成功」告警，且必须同时满足
 *     「掩盖形态」+「强失败特征」+「非只读命令头」三个条件（保守）。
 */

/** 扫描窗口：错误头在输出开头，深部上下文不算。 */
const SCAN_CHARS = 4000;

// ─────────────────────────── 信号终止 ───────────────────────────

/**
 * 信号 → 说明。同时覆盖两种编码：
 *   - 负数（subprocess 语义，确定是信号终止）
 *   - 128+signum（shell 约定，程序也可能自己 `exit 139`，故措辞留余地）
 * 130/SIGINT 故意缺席：executor 的中断标记路径自己处理它。
 */
const SIGNAL_EXIT_NOTES: Record<number, string> = {
  3: "SIGQUIT（键盘 quit）",
  4: "SIGILL（非法指令——二进制损坏或架构不匹配）",
  6: "SIGABRT（abort——断言失败、运行时致命错误或 glibc abort）",
  7: "SIGBUS（总线错误——越界/未映射内存访问）",
  8: "SIGFPE（致命算术错误，如整数除零）",
  // ★ 2026-12-18 会话实证：11 条 exitCode:null + SIGKILL 全是命令自身的
  //   `pgrep -f … | xargs kill -9` 误杀执行 shell，没有一条是 OOM。
  //   旧措辞把「内存耗尽」放在首位，模型据此去查 dmesg 而不是修自己的命令。
  9: "SIGKILL——被强制终止；常见原因是显式 kill -9（含命令误杀自身 shell），也可能是内核 OOM killer 内存耗尽",
  11: "SIGSEGV（段错误——程序崩溃）",
  13: "SIGPIPE（写入已关闭的管道——如输出管道对端已退出）",
  15: "SIGTERM（被终止——kill/超时或关闭请求）",
  24: "SIGXCPU（CPU 时间上限超限）",
  25: "SIGXFSZ（文件大小上限超限）",
};

/**
 * Node 信号名 → signum。只收 `SIGNAL_EXIT_NOTES` 覆盖的那些，
 * 未知信号仍给一句不带解释的「被信号 X 终止」。
 */
const SIGNAL_NAME_TO_SIGNUM: Record<string, number> = {
  SIGQUIT: 3,
  SIGILL: 4,
  SIGABRT: 6,
  SIGBUS: 7,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGSEGV: 11,
  SIGPIPE: 13,
  SIGTERM: 15,
  SIGXCPU: 24,
  SIGXFSZ: 25,
};

/**
 * 由 Node 的 `close(code, signal)` 里的 signal 名生成终止说明。
 *
 * ★ 2026-11-27（v34 复盘）：`child.on("close", (code) => …)` 只取 code 时，
 *   被信号杀死的子进程 code 是 **null**，整条信号事实被丢掉——模型只看到
 *   `{success:false, exitCode:null}` 加一段无关 stdout（T4 里模型 `pkill -f`
 *   误杀自己的 shell，收到 `exitCode: null` 后只能靠猜）。hermes 的
 *   `_interpret_signal_exit` 只在 subprocess 的负退出码上生效，同样拿不到
 *   Node 的 signal 名，所以这里必须自己把 signal 名接进结果。
 *
 * SIGINT 与 `interpretSignalExit` 一致返回 null：中断标记路径自己处理。
 */
export function interpretSignalName(signal: string | null | undefined): string | null {
  if (!signal) return null;
  if (signal === "SIGINT") return null;
  const signum = SIGNAL_NAME_TO_SIGNUM[signal];
  if (signum === undefined) return `命令被信号 ${signal} 终止`;
  const note = SIGNAL_EXIT_NOTES[signum];
  return note ? `命令被信号 ${signum} 终止：${note}` : `命令被信号 ${signum} 终止`;
}

/** 信号终止说明；非信号退出返回 null。 */
export function interpretSignalExit(exitCode: number): string | null {
  if (!Number.isFinite(exitCode)) return null;
  if (exitCode < 0) {
    // ★ -1 在本代码库是「退出码不可得」哨兵（`closeInfo.code ?? -1`），不是
    //   SIGHUP。若照 -signum 解读会凭空断言「被信号 1 终止」——给模型注入
    //   一条假事实。真被 SIGHUP 杀掉时也只能看到 -1，宁可不说也不要说错。
    if (exitCode === -1) return null;
    const signum = -exitCode;
    if (signum === 2) return null; // SIGINT 由中断标记路径负责
    const note = SIGNAL_EXIT_NOTES[signum];
    return note
      ? `命令被信号 ${signum} 终止：${note}`
      : `命令被信号 ${signum} 终止`;
  }
  if (exitCode > 128) {
    const note = SIGNAL_EXIT_NOTES[exitCode - 128];
    if (note) {
      return `退出码 ${exitCode} 通常表示命令被信号 ${exitCode - 128} 终止：${note}`;
    }
  }
  return null;
}

// ─────────────────────── 按命令的「非零但正常」 ───────────────────────

/** 非零退出码在某些命令上是信息性的，不是错误。 */
const EXIT_CODE_SEMANTICS: Record<string, Record<number, string>> = {
  grep: { 1: "没有匹配（不是错误）" },
  egrep: { 1: "没有匹配（不是错误）" },
  fgrep: { 1: "没有匹配（不是错误）" },
  rg: { 1: "没有匹配（不是错误）" },
  ag: { 1: "没有匹配（不是错误）" },
  ack: { 1: "没有匹配（不是错误）" },
  diff: { 1: "文件有差异（预期结果，不是错误）" },
  colordiff: { 1: "文件有差异（预期结果，不是错误）" },
  test: { 1: "条件为假（预期结果，不是错误）" },
  "[": { 1: "条件为假（预期结果，不是错误）" },
  find: { 1: "部分目录不可访问（结果可能仍有效）" },
  curl: {
    6: "无法解析主机名",
    7: "无法连接主机",
    22: "HTTP 响应码表示错误（如 404、500）",
    28: "操作超时",
  },
  git: { 1: "非零退出（常常正常——如 'git diff' 有差异时返回 1）" },
};

/**
 * 按 shell 的分隔符切分命令，但忽略引号内的分隔符。
 *
 * ★ 会话实证：`pip3 list 2>/dev/null | grep -i -E "tk|lunar"` 的退出码 1
 * 来自 grep（无匹配），但旧实现直接 `split(/[|;]/)` 把引号里的 `|` 也切开，
 * 最后一段变成 `lunar"`，base command 认不出 grep → 丢掉
 * `exit_code_meaning` / `non_error_exit` → 模型看到裸 success:false 后
 * 白白多跑几轮。这里用一个小型状态机按引号状态扫描，只在引号外切分。
 */
function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | "`" | null = null;
  let escaped = false;
  const s = String(command || "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    // 管道 / 逻辑与 / 逻辑或 / 分号（引号外才是控制符）
    if (ch === "|" || ch === ";" || ch === "&") {
      segments.push(current);
      current = "";
      // `||` / `&&` 两个字符只切一次
      if ((ch === "|" || ch === "&") && s[i + 1] === ch) i++;
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments;
}

/** 取最后一段命令的首个「非 VAR=val」词作为 base command。 */
function baseCommandOf(command: string): string {
  const segments = splitCommandSegments(command);
  const last = (segments[segments.length - 1] || "").trim();
  for (const word of last.split(/\s+/)) {
    if (!word) continue;
    // 跳过 VAR=val 赋值（但 `-x` 这类参数不是赋值）
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
    return word.replace(/\\/g, "/").split("/").pop() || "";
  }
  return "";
}

/**
 * 「该退出码**确定不是错误**」的命令表——注意与 `EXIT_CODE_SEMANTICS` **不同**：
 * 后者只是给模型看的语义说明，其中混着「常常正常」与「确实是失败」两类
 * （`git` 的 1 常常正常、`curl` 的 7 就是连不上、`find` 的 1 是权限问题）。
 * 只有前者可以豁免失败记账，后者绝不可以——否则 `curl` 连不上会被当成
 * 「非错误退出」，失败链与自动续跑都不会触发。
 *
 * hermes 的 terminal 结果只有 exit_code + exit_code_meaning，没有 success
 * 概念，所以不存在这个区分；EvoClaw 的 `non_error_exit` 是桥接既有失败记账
 * 的新概念，边界必须自己钉死。
 */
const NON_ERROR_EXITS: Record<string, readonly number[]> = {
  grep: [1],
  egrep: [1],
  fgrep: [1],
  rg: [1],
  ag: [1],
  ack: [1],
  diff: [1],
  colordiff: [1],
  test: [1],
  "[": [1],
};

/**
 * 该退出码是否**确定不是命令失败**（grep/diff/test 的 1 = 没匹配/有差异/条件为假）。
 * 信号终止（137/139）与 curl/git/find 的码**不在此列**。
 *
 * 调用方据此给结果加 `non_error_exit: true`，让失败分类器（extractToolFailure）
 * 不把它计进 failedTools——否则 `grep -c foo f`（无匹配=1）会被当成失败工具，
 * 触发无谓的自动续跑与「本轮失败工具」措辞。
 */
export function isInformationalExit(command: string, exitCode: number): boolean {
  if (exitCode === 0) return false;
  return (NON_ERROR_EXITS[baseCommandOf(command)] ?? []).includes(exitCode);
}

/**
 * 非零退出码的语义说明（信息性而非错误），或 null。
 * 顺序同 hermes：信号终止优先，再看按命令的语义表。
 */
export function interpretExitCode(command: string, exitCode: number): string | null {
  if (exitCode === 0) return null;
  const signalNote = interpretSignalExit(exitCode);
  if (signalNote) return signalNote;
  const table = EXIT_CODE_SEMANTICS[baseCommandOf(command)];
  return table ? (table[exitCode] ?? null) : null;
}

// ─────────────────────────── 失败恢复提示 ───────────────────────────

/** 退出码兜底提示（语义表不覆盖的通用码）。 */
const EXIT_CODE_HINTS: Record<number, string> = {
  124: "退出码 124：命令命中了超时。提高 timeout 参数（上限 1200s），或改用后台任务。",
  126: "退出码 126：文件存在但不可执行——`chmod +x` 它，或用解释器调用（如 `bash script.sh`）。",
  127: "退出码 127：命令未找到（PATH 上没有该程序）。先用 `which <cmd>` 确认，再安装或改用绝对路径。",
  137: "退出码 137：进程被 SIGKILL——可能是显式 kill -9 / 外部击杀，也可能是内存耗尽。先确认命令里有没有 kill -9（含 pkill/xargs kill），再看 `dmesg | tail`。",
};

/** `command not found` 的高频特例：发行版只装 python3/pip3。 */
const MISSING_COMMAND_HINTS: Record<string, string> = {
  python: "本机没有裸 `python`——用 `python3`，或项目 venv 的解释器（如 .venv/bin/python）。",
  pip: "本机没有裸 `pip`——用 `pip3`、`python3 -m pip`，或项目 venv 的 pip。",
};

function missingCommandHint(missing: string): string {
  return (
    MISSING_COMMAND_HINTS[missing] ??
    `\`${missing}\` 未安装或不在 PATH 上。先用 \`which ${missing}\` 确认，再安装或改用绝对路径——不要原样重试。`
  );
}

interface OutputHint {
  re: RegExp;
  hint: (m: RegExpExecArray) => string;
}

/** GBK 被按 UTF-8 解码的转码提示（输出层问题，exit 0 也要给）。 */
const GBK_TRANSCODE_HINT =
  "输出里连续出现 U+FFFD 替换字符：这是 Windows 程序输出的 GBK(936) 中文被按 UTF-8 解码所致，" +
  "不是命令本身的错误。把输出重定向到文件后用 " +
  "`iconv -f GB18030 -t UTF-8 out.txt` 转码再读，或在 Windows 侧先 `chcp 65001`。";

/** 按生产出现频率排序；首个匹配即返回。 */
const OUTPUT_HINTS: OutputHint[] = [
  {
    re: /Unknown JSON field: "?(\w+)/,
    hint: (m) =>
      `当前 gh 版本不支持 JSON 字段 '${m[1]}'。上面输出已列出合法字段——只用其中字段重试。`,
  },
  {
    re: /^CONFLICT |Automatic merge failed|needs merge/m,
    hint: () =>
      "Git 合并冲突。不要原样重试：解决上面列出的冲突文件（编辑后 `git add`），再继续" +
      "（`git rebase --continue` / 提交合并），或用 `--abort` 放弃。",
  },
  {
    re: /(?:bash: line \d+: |bash: |sh: \d*:? ?)?([\w.+-]+): command not found/,
    hint: (m) => missingCommandHint(m[1]),
  },
  // ★ R17（v30+ story 会话实证）：Node 模块解析失败的确定 hint——
  //   「Cannot find module' 是 CJS 运行器的确定性错误（模块根本不在 require
  //   路径上），原样重试必再挂。此前模型反复试不同写法规避，浪费多轮。
  {
    re: /Cannot find module ['"]?([\w.@/][^'"\s]*)['"]?/,
    hint: (m) =>
      `模块 '${m[1]}' 不在 Node 的 require 解析路径上（CJS 确定性错误，原样重试必再挂）。` +
      `先确认它确实在 node_modules 里（pnpm ls ${m[1]} || ls node_modules/${m[1]}），` +
      `脚本在宿主外运行时用绝对路径 require（如 /home/chy/EvoClaw/node_modules/${m[1]}），` +
      `或改用宿主内可直接 import 的等价物。`,
  },
  {
    // ★ R17：ESM 下 Node 内建模块名（Module 等）未绑定（new Module() / 直接引用
    //   内建导出）——故事会话的探针脚本反复在此摔，确定性错误。
    re: /(ReferenceError|TypeError):\s+(\w+) is not defined/,
    hint: (m) =>
      `ESM 顶层作用域没有 '${m[2]}' 绑定。若要用 Node 内建模块，用顶层 import 或 await import('node:<模块>')，` +
      `不要 new ${m[2]}()（内建模块导出的是函数/命名空间而非可直接 new 的类）。`,
  },
  {
    re: /(?:ModuleNotFoundError|ImportError): No module named '?([\w.]+)/,
    hint: (m) =>
      `Python 无法导入 '${m[1]}'。最常见原因是跑错解释器：激活项目 venv（如 \`source .venv/bin/activate\`）` +
      `或直接用它调用；只有确实缺包时才 pip install。`,
  },
  {
    re: /(?:fatal|error):.*?'([^']+)' already exists/,
    hint: (m) =>
      `'${m[1]}' 已存在——原样重试会一直失败。复用、换个名字，或确认它确实过时后再删除。`,
  },
  {
    re: /API rate limit|was submitted too quickly/,
    hint: () => "触发 API 限流——立即重试会继续失败。先做别的工作，稍后再重试该操作。",
  },
  {
    re: /Permission denied|EACCES/,
    hint: () =>
      "权限不足。用 `ls -la` 检查目标路径的属主/模式；优先写到用户可写位置。" +
      "只有任务确实需要时才提权。",
  },
  {
    // ★ 2026-12-18：WSL 里调 Windows 程序（tasklist.exe/powershell.exe/
    //   python.exe）时，Windows 默认用 GBK(936) 输出中文，而 shell_exec 按
    //   UTF-8 解码 → 每个汉字变成 2 个 U+FFFD。会话实证有 14 个字符被腐蚀。
    //   错误文本看不懂，模型只能反复换命令重试。提示它把输出写文件后转码。
    re: /\uFFFD{2,}/,
    hint: () => GBK_TRANSCODE_HINT,
  },
];

/**
 * 失败命令的一条恢复提示；退出码 0 返回 null。
 * 先按输出模式匹配（更具体），再退到通用退出码提示。
 */
export function annotateFailure(command: string, exitCode: number, output: string): string | null {
  const window = (output || "").slice(0, SCAN_CHARS);
  // ★ 2026-12-20：GBK 被按 UTF-8 解码是**输出层**的损坏，与退出码无关——
  //   tasklist.exe 等 Windows 程序常以 exit 0 输出乱码。旧实现 `if(exitCode===0)
  //   return null` 让最常见的情况拿不到转码提示，模型只能反复换命令重试。
  //   把这一条输出模式匹配提到退出码判断之前；对 exit 0 只给输出层提示，
  //   不给失败提示（其它 OUTPUT_HINTS 仍只在失败时给）。
  if (/\uFFFD{2,}/.test(window)) return GBK_TRANSCODE_HINT;
  if (exitCode === 0) return null;
  if (window) {
    for (const { re, hint } of OUTPUT_HINTS) {
      const m = re.exec(window);
      if (m) return hint(m);
    }
  }
  return EXIT_CODE_HINTS[exitCode] ?? null;
}

// ─────────────────────────── 掩盖成功 ───────────────────────────

/** 退出状态与上游命令无关的管道消费者。 */
const PASSTHROUGH_CONSUMERS = "(?:tail|head|cat|tee|less|more|wc|sort|uniq)";

/** 吞掉上游退出码的命令形态（按序检查）。 */
const MASKING_SHAPES: Array<{ re: RegExp; note: string }> = [
  {
    re: new RegExp(`(?<!\\|)\\|(?!\\|)\\s*${PASSTHROUGH_CONSUMERS}\\b[^|]*$`),
    note:
      "这里的 exit_code 0 是管道最后一条命令（tail/head/cat/…）的状态，不是管道前那条命令的——" +
      "而输出里有失败特征。在证实之前按**失败**处理：去掉管道重跑原命令拿真实退出码" +
      "（输出会自动截断并落盘，不需要再接 tail/head）。",
  },
  {
    re: /\|\|\s*(?:echo\b|printf\b|true\b|:\s|:$)/,
    note:
      "这里的 exit_code 0 是 `||` 兜底命令（echo/true）的状态，不是前面那条命令的——" +
      "而输出里有失败特征。在证实之前按**失败**处理：去掉 `|| …` 裸跑原命令拿真实退出码。",
  },
];

/** 只读命令头：它们的输出本来就可能是错误文本（grep 源码里的 error 字样）。 */
const READONLY_HEADS = new Set([
  "grep", "rg", "ag", "find", "ls", "cat", "head", "tail", "jq", "awk",
  "sed", "strings", "zcat", "journalctl", "dmesg", "echo", "printf",
]);

/** 强失败特征（按具体工具锚定，避免命中 diff/日志/提交信息里的 error 字样）。 */
const FAILURE_SHAPES = new RegExp(
  [
    "error\\[E\\d+\\]", // rustc
    "error: could not compile", // cargo
    "error: aborting due to", // rustc 汇总
    "Traceback \\(most recent call last\\)", // python
    "(?:^|\\n)\\s*(?:=+ )?\\d+ failed", // pytest 汇总
    "(?:^|\\n)FAILED (?:\\S+::|\\S+\\.py)", // pytest 逐条
    "compilation terminated\\.", // gcc/clang
    "npm ERR!", // npm
    "BUILD FAILED|Build FAILED", // gradle/msbuild
    "FAILED: ", // ninja
    "(?:^|\\n)make(?:\\[\\d+\\])?: \\*\\*\\*", // make
  ].join("|"),
);

/** 命令头（跳过前置 VAR=val 赋值）。 */
function firstToken(command: string): string {
  for (const tok of String(command || "").trim().split(/\s+/)) {
    if (!tok) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
    return tok.replace(/\\/g, "/").split("/").pop() || "";
  }
  return "";
}

/**
 * 退出码 0 但很可能掩盖了上游失败时的告警（仅告警，**不改退出码**）。
 * 三个条件同时成立才触发：掩盖形态 + 强失败特征 + 非只读命令头。
 */
export function annotateMaskedSuccess(command: string, output: string): string | null {
  const cmd = command || "";
  const window = (output || "").slice(0, SCAN_CHARS);
  if (!cmd || !window) return null;
  if (READONLY_HEADS.has(firstToken(cmd))) return null;
  if (!FAILURE_SHAPES.test(window)) return null;
  return MASKING_SHAPES.find(({ re }) => re.test(cmd))?.note ?? null;
}

/**
 * 管道上游失败告警：顶层 exitCode 0 只代表管道**最后一段**成功，
 * `pipelineStatus` 里前面的非零码才是上游真实结果。
 *
 * ★ 会话实证（2026-12-17 中医养生时钟任务）：
 *   `apt-get install -y python3-tk 2>&1 | tail -20` → exitCode 0，
 *   pipelineStatus=[100,0]，输出 `E: Could not open lock file ... Permission denied`。
 *   模型把 success:true 读成「装成功了」，又换 pip/sudo/pkexec 反复试错十几轮。
 *   顶层退出码语义不能改（tail 确实是 0），但必须把上游失败显式告知模型。
 *
 * 只对「最终码 0 + 上游非零」告警；信息性上游（grep 无匹配的 1）不在这里
 * 处理——那种情况最终码通常本身就是 1，走 interpretExitCode 的常规语义。
 */
export function annotatePipelineFailure(
  pipelineStatus: number[] | null | undefined,
  finalExitCode: number,
): string | null {
  if (finalExitCode !== 0 || !pipelineStatus || pipelineStatus.length < 2) return null;
  const upstream = pipelineStatus.slice(0, -1).filter((code) => code !== 0);
  if (upstream.length === 0) return null;
  return (
    `管道的退出码 0 只代表最后一段成功；上游有失败（pipelineStatus=${JSON.stringify(pipelineStatus)}，` +
    `非零段：${upstream.join(", ")}）。在证实之前按**失败**处理：去掉管道裸跑上游命令拿真实退出码，` +
    `不要仅凭 success:true 认定命令成功。`
  );
}

/**
 * WSL 下 shell_exec 的默认 cwd 是 `/home/...`，Windows 侧看到的是 UNC 路径
 * `\\wsl.localhost\Ubuntu\home\...`。cmd.exe 不能把 UNC 当当前目录，
 * 于是任何 `cmd.exe /c ...` 都先报「UN 路径不受支持」，退出码 1——
 * 根因与命令本身无关。会话实证：同一任务连续 6 次栽在这里。
 *
 * 只在命令确实调用 cmd.exe 且输出含 UNC 当前目录报错时提示，避免误报。
 */
export function annotateCmdExactCwd(command: string, output: string, exitCode?: number): string | null {
  // ★ 2026-12-20：旧版 `\bcmd\b` 会匹配 `python cmd.py` / `echo cmd`，
  //   只看 `wsl.localhost` 子串会把「成功列出 UNC 路径」也判成失败——
  //   实测 `cmd.exe /c dir \\wsl.localhost\...` exit 0 也误报。
  //   收紧为：显式 cmd.exe 调用 + 明确的 UNC-cwd 报错签名 + 非零退出。
  if (!/\bcmd\.exe\b/i.test(command || "")) return null;
  if (exitCode !== undefined && exitCode === 0) return null;
  const window = (output || "").slice(0, SCAN_CHARS);
  if (!/(?:UNC\s*(?:路径|path).{0,20}(?:当前目录|current\s*directory)|不是当前目录的路径|UNC\s*path.*not\s*current\s*directory|当前目录.*UNC|current\s*directory.*UNC)/i.test(window)) return null;
  return (
    "cmd.exe 拒绝了 WSL 工作区路径（UNC 不能作为 cmd 的当前目录），与命令本身无关。" +
    "在命令开头加 `cd /d C:\\` 切到任意本地盘符再执行，例如 " +
    "'cmd.exe /c \"cd /d C:\\\\ && <你的命令>\"'；或用 `/mnt/c/.../cmd.exe` 的绝对路径调用，" +
    "并把要访问的 Windows 文件写成 C:\\... 本地路径而非 /mnt/... 路径。"
  );
}

/**
 * `curl -sL URL -o file` 不带 `-f` 时，HTTP 404/500 的错误页会以 exit 0 保存成
 * 目标文件（会话实证：280 字节的 404 HTML 存成 python3-tk.deb，模型据此继续
 * dpkg-deb，白烧十几轮）。curl 的退出码 22 只在 `-f/--fail` 时才给出。
 *
 * 只在「命令含 curl」+「输出含明确 HTTP 错误页标记」时提示，避免把正常抓取
 * 到的网页内容（可能含 404 字样）误判。
 */
export function annotateCurlHttpError(command: string, output: string): string | null {
  if (!/\bcurl\b/.test(command || "")) return null;
  const window = (output || "").slice(0, SCAN_CHARS);
  if (!/<title>\s*(?:4\d\d|5\d\d)\b|<h1>\s*(?:4\d\d|5\d\d)\b|\b(?:4\d\d|5\d\d)\s+Not Found\b/.test(window)) {
    return null;
  }
  return (
    "curl 命令的输出里出现了 HTTP 错误页（404/5xx）——`curl -sL` 不带 `-f/--fail` 时，" +
    "HTTP 错误会以退出码 0 保存成目标文件，不能用 success:true 判断下载成功。" +
    "用 `curl -fL` 重下，或用 `file <目标文件>` 确认它是预期格式后再继续。"
  );
}

/**
 * 检测 `pkill -f <pattern>` 自杀式命令：pattern 的字面文本出现在命令行自身，
 * `pkill -f` 会连执行该命令的 shell 一起匹配并杀死，结果是 `exitCode:null`
 * + `SIGTERM`，模型完全看不出发生了什么（会话里连续 5 次栽在这上面）。
 *
 * 只针对 `-f`（整命令行匹配）；`pkill <进程名>` 按进程名匹配不受影响。
 * 保守起见只在 pattern 是**包含 CJK 或非单词字符的裸串**时提示——
 * `pkill -f python` 这类泛匹配也可能自杀，但给出提示同样有价值，
 * 所以一律提示，措辞说明「可能」而非断言。
 */
export function detectPkillSelfMatch(command: string): string | null {
  // ★ 2026-12-20：旧正则 `(?:-[A-Za-z0-9]+\s+)*-...f...` 只允许裸标志，
  //   漏掉带值的选项（`pkill -u "$(id -u)" -f ...`）和长选项 `--full`。
  //   实测 `pkill -u "$(id -u)" -f "ZZZSELFKILL123"` 会自杀但守卫返回 null。
  //   新做法：用 tokenizer 找 pkill 调用里的 -f/--full 及其取值，
  //   跳过已知带值选项（-u/-U/-g/-G/-P/-t/-F/-s/-o/-n）的参数。
  const tokens = command.match(/[^\s"']+|"[^"]*"|'[^']*'/g) ?? [];
  // pkill 的 -f/--full 是布尔标志；-F 才是带值选项。必须大小写敏感，
  // 否则 /i 下 -f 命中 -F，导致真正的 -f 被当成带值选项跳过（回归实测）。
  const VALUE_OPTIONS = /^-(?:u|U|g|G|P|t|F|s|o|n)$/;
  const FULL_FLAG = /^-{1,2}(?:[A-Za-z0-9]*f[A-Za-z0-9]*|full)$/i;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].toLowerCase() !== "pkill") continue;
    let j = i + 1;
    while (j < tokens.length) {
      const tok = tokens[j];
      if (tok === "&&" || tok === "||" || tok === ";" || tok === "|") break;
      if (VALUE_OPTIONS.test(tok)) { j += 2; continue; } // 跳过选项 + 其值
      if (FULL_FLAG.test(tok)) {
        const pattern = tokens[j + 1]?.replace(/^["']|["']$/g, "") ?? "";
        if (pattern && command.includes(pattern)) {
          return (
            `检测到 \`pkill -f ${pattern}\`：pattern 的字面文本出现在命令行自身，` +
            `pkill -f 按完整命令行匹配会连当前 shell 一起杀掉（结果通常是 exitCode:null + SIGTERM）。` +
            `请改用以下安全写法（不要再用任何形式的 pkill -f）：` +
            `① \`for pid in $(pgrep -f "<精确特征>" | grep -v $$); do kill "$pid"; done\`——` +
            `\`grep -v $$\` 排除当前 shell；PID 由 shell 展开为数字，不要写成字面字符串 '$$'；` +
            `② \`pkill -x "<进程名>"\` 按精确进程名匹配（不支持正则，但绝不误伤自身）；` +
            `③ 用 \`process_manage\` 的 session_id 精确结束 shell_exec 启动的后台进程（最可靠）。` +
            `Windows 进程改用 \`tasklist.exe /fi ...\` 查 PID 后 \`taskkill.exe /PID <pid>\`。`
          );
        }
      }
      j++;
    }
  }
  return null;
}

/**
 * 统一入口：为一次 shell_exec 结果生成可选注解字段。
 *
 * 只返回需要追加的键；调用方用 `Object.assign` 合并，绝不覆盖既有字段。
 * `output` 应传 stdout+stderr 的合并文本（错误可能在任一管道）。
 */
export function shellResultAnnotations(
  command: string,
  exitCode: number,
  output: string,
  signal?: string | null,
): { exit_code_meaning?: string; hint?: string; non_error_exit?: true } {
  const out: { exit_code_meaning?: string; hint?: string; non_error_exit?: true } = {};
  // ★ WSL→cmd.exe 的 UNC 当前目录错误优先于通用提示（根因不在命令本身）。
  const cmdCwdError = annotateCmdExactCwd(command, output, exitCode);
  if (cmdCwdError) out.hint = cmdCwdError;
  // ★ curl 的 HTTP 错误页伪装成成功（exit 0）——优先于常规失败提示。
  const curlError = annotateCurlHttpError(command, output);
  if (curlError) out.hint = curlError;
  // ★ 信号名优先于退出码：被信号杀死时 code 为 null（本函数收到 -1 哨兵），
  //   `interpretSignalExit` 对 -1 一律返回 null（那是「退出码不可得」），
  //   只有 signal 名能给出真事实。
  const meaning = interpretSignalName(signal) ?? interpretExitCode(command, exitCode);
  if (meaning) out.exit_code_meaning = meaning;
  // ★ 信息性退出码（grep/diff/test 的 1）打上 non_error_exit 标记，
  //   失败分类器据此不把它计进 failedTools。此前 grep 无匹配会让
  //   success:false 进失败链 → 无谓的自动续跑 + 「本轮失败工具」措辞。
  if (isInformationalExit(command, exitCode)) out.non_error_exit = true;
  if (exitCode === 0) {
    const masked = annotateMaskedSuccess(command, output);
    if (masked) out.hint = masked;
    // ★ 2026-12-20：GBK 乱码是输出层问题，exit 0 的 Windows 程序同样会中招。
    //   原先只在非零分支调 annotateFailure，最常见的情况反而拿不到转码提示。
    const gbk = annotateFailure(command, exitCode, output);
    if (gbk) out.hint = gbk;
  } else {
    // ★ 2026-12-20：信号退出（137=SIGKILL 等）的 exit_code_meaning 更精确，
    //   但「先查自己的 kill -9」这条可操作提示同样必须给模型——旧实现
    //   `!meaning` 把它整条吞掉，改过的 137 文案在统一入口里是死代码。
    if (cmdCwdError) {
      // UNC cwd 提示已写入 out.hint，不覆盖。
    } else {
      const hint = annotateFailure(command, exitCode, output);
      if (hint && !out.hint) out.hint = hint;
    }
  }
  return out;
}
