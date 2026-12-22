/**
 * complete — 输出 shell 补全候选词。
 *
 * 由 `completion bash|zsh|fish` 生成的补全脚本调用（`EvoClaw complete --position N <words...>`）。
 * 2026-12-21 审计修复：此前脚本引用的 `complete` 子命令从未注册，三种 shell 的 Tab
 * 补全都静默失效（错误被脚本的 `2>/dev/null` 吞掉）。
 *
 * 语义：words[0] 是程序名（对应 COMP_WORDS[0]），words[position] 是当前正在补全的词；
 * 从程序根沿已输入的 token 走命令树，在当前命令节点上按前缀输出：
 * - 当前词以 `-` 开头 → 输出该命令的选项旗标；
 * - 否则 → 输出该命令的子命令名与别名。
 * 候选词每行一个（bash 的 $(...) 按空白分词、zsh 的 (f) 分词、fish 按行读取，
 * 三种 shell 都兼容）。错误写 stderr，不污染 stdout 的候选词。
 *
 * ★ 调用协议：词表必须放在 `--` 分隔符之后（`EvoClaw complete --position N -- <words...>`）。
 *   commander 会把 `-` 开头的 token 当选项解析、并把词表中的独立 `--` 当分隔符剥离；
 *   加 `--` 后词表整体按位置参数传入，以 `-` 开头的补全词（旗标补全的常态）才能保留。
 */
import { Command, Option } from "commander";

export function register(program: Command, _shared: (c: Command) => Command, _apply: (o: Record<string, unknown>) => void): void {
  program
    .command("complete")
    .description("输出 shell 补全候选词（由 completion 脚本调用，不直接使用）")
    .option("--position <index>", "当前补全词的下标（含程序名，从 0 计）")
    .arguments("<words...>")
    .action((words: string[], opts: Record<string, unknown>) => {
      const raw = String(opts.position ?? "");
      const position = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : -1;
      let candidates: string[];
      try {
        candidates = computeCandidates(program, words, position);
      } catch (err) {
        process.stderr.write(`[complete] 候选词计算失败: ${err instanceof Error ? err.message : String(err)}\n`);
        candidates = [];
      }
      for (const candidate of candidates) process.stdout.write(candidate + "\n");
    });
}

/** 在命令树中定位「当前补全位置」对应的命令节点，返回按前缀过滤后的候选词。 */
export function computeCandidates(program: Command, words: string[], position: number): string[] {
  // 当前正在补全的词：words[position]；此前的 token 应沿命令树逐级匹配。
  // position 非法（-1 / 越界）时退化为走完所有 token、补全空词。
  const end = position >= 0 && position < words.length ? position : words.length;
  let cmd: Command = program;
  let i = 1; // words[0] 是程序名，跳过

  while (i < end) {
    const token = words[i];
    if (token.startsWith("-")) {
      // 选项旗标：若该选项带值则连同值一起跳过（值不参与命令树匹配）
      const option = findOption(cmd, token);
      i += option && takesValue(option) ? 2 : 1;
      continue;
    }
    const sub = cmd.commands.find((c) => c.name() === token || c.aliases().includes(token));
    if (!sub) break; // 无法匹配的 token 即当前补全词，停止下钻
    cmd = sub;
    i += 1;
  }

  const current = i < words.length ? words[i] : "";
  const prefix = current.startsWith("-") ? current : current;

  if (current.startsWith("-")) {
    // 补全选项旗标
    return cmd.options
      .flatMap((option) => {
        const names: string[] = [];
        const long = option.long && option.long.startsWith("--") ? option.long : option.long ? `--${option.long}` : null;
        if (long) names.push(long);
        if (option.short) names.push(option.short);
        return names;
      })
      .filter((name) => name.startsWith(prefix));
  }

  // 补全子命令名与别名
  return cmd.commands
    .flatMap((c) => [c.name(), ...c.aliases()])
    .filter((name) => name.startsWith(prefix));
}

function findOption(cmd: Command, token: string): Option | undefined {
  return cmd.options.find((option) => {
    const long = option.long && option.long.startsWith("--") ? option.long : option.long ? `--${option.long}` : null;
    return long === token || option.short === token;
  });
}

function takesValue(option: Option): boolean {
  // required/optional 参数形态的选项带值；boolean 开关不带值
  return option.required || option.optional;
}
