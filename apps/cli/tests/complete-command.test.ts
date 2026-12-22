/**
 * 回归：`complete` 子命令（shell 补全候选词生成）。
 * 2026-12-21 审计：completion 生成的 bash/zsh/fish 脚本都调用 `EvoClaw complete
 * --position ...`，但该子命令从未注册 → 三种 shell 的 Tab 补全静默失效。
 */
import { describe, it, expect } from "vitest";
import { Command } from "commander";
import { register, computeCandidates } from "../src/commands/complete";
import { generateCompletion } from "../src/commands/completion";

function buildProgram(): Command {
  const program = new Command();
  program.exitOverride();
  program
    .command("config")
    .description("config group");
  const config = program.commands.find((c) => c.name() === "config")!;
  config.command("set").description("set a value").arguments("<key> <value>");
  config.command("unset").description("unset a value").arguments("<key>");
  config.command("list").description("list values").option("--json", "json output");

  program.command("mcp").description("mcp group").alias("m");
  const mcp = program.commands.find((c) => c.name() === "mcp")!;
  mcp.command("serve").description("serve").option("--port <port>", "port");
  mcp.command("oauth").description("oauth");

  program.option("--json", "global json");
  register(program, (c) => c, () => {});
  return program;
}

describe("complete 命令注册", () => {
  it("complete 子命令已注册且带 --position 选项与变参", () => {
    const program = buildProgram();
    const complete = program.commands.find((c) => c.name() === "complete");
    expect(complete).toBeDefined();
    expect(complete!.options.some((o) => o.long === "--position")).toBe(true);
    expect(complete!.registeredArguments.length).toBe(1);
    expect(complete!.registeredArguments[0].required).toBe(true);
    expect(complete!.registeredArguments[0].variadic).toBe(true);
  });

  it("生成的补全脚本在词表前加 -- 分隔符（旗标补全词不被 commander 当选项）", () => {
    // commander 会把 `-` 开头的 token 当选项、把词表中的独立 `--` 当分隔符剥离；
    // 词表必须放在 `--` 之后，否则旗标补全（如 --json）被拒、独立 `--` 丢失。
    for (const shell of ["bash", "zsh", "fish"] as const) {
      const script = generateCompletion(shell);
      const line = script.split("\n").find((l) => l.includes("--position"));
      expect(line, `${shell} 脚本应包含 --position 调用行`).toBeDefined();
      // 词表前必须有 ` -- ` 分隔符
      expect(line).toMatch(/ -- /);
    }
  });
});

describe("computeCandidates 命令树遍历", () => {
  const program = buildProgram();

  it("补全顶层子命令名", () => {
    expect(computeCandidates(program, ["EvoClaw", ""], 1)).toContain("config");
    expect(computeCandidates(program, ["EvoClaw", ""], 1)).toContain("mcp");
    expect(computeCandidates(program, ["EvoClaw", ""], 1)).toContain("complete");
  });

  it("按前缀过滤顶层子命令（含别名本身作为候选）", () => {
    // "m" 既是 mcp 的前缀，mcp 的别名 m 本身也是合法输入，两者都应出现在候选中
    expect(computeCandidates(program, ["EvoClaw", "m"], 1)).toEqual(["mcp", "m"]);
    expect(computeCandidates(program, ["EvoClaw", "c"], 1)).toEqual(["config", "complete"]);
  });

  it("下钻到子命令组并补全其子命令（按注册序）", () => {
    expect(computeCandidates(program, ["EvoClaw", "config", ""], 2)).toEqual(["set", "unset", "list"]);
  });

  it("别名可被匹配并出现在候选中", () => {
    // m 是 mcp 的别名：走别名下钻后补全 mcp 的子命令
    expect(computeCandidates(program, ["EvoClaw", "m", "s"], 2)).toEqual(["serve"]);
  });

  it("补全选项旗标（当前词以 - 开头）", () => {
    expect(computeCandidates(program, ["EvoClaw", "config", "list", "--"], 3)).toEqual(["--json"]);
    expect(computeCandidates(program, ["EvoClaw", "config", "list", "--j"], 3)).toEqual(["--json"]);
  });

  it("带值选项跳过其值再继续下钻", () => {
    // mcp serve --port 9999 <cursor>：--port 带值，值被跳过，光标处补全 serve 的子命令（无）→ 空
    expect(computeCandidates(program, ["EvoClaw", "mcp", "serve", "--port", "9999", ""], 5)).toEqual([]);
    // 但 --port 本身应能被补全
    expect(computeCandidates(program, ["EvoClaw", "mcp", "serve", "--"], 3)).toEqual(["--port"]);
  });

  it("位置越界时退化为走完全部 token，在最深匹配节点补全空词", () => {
    // ["EvoClaw","config"] 且位置越界 → 走到 config 节点，补全其全部子命令
    expect(computeCandidates(program, ["EvoClaw", "config"], 99)).toEqual(["set", "unset", "list"]);
    expect(computeCandidates(program, ["EvoClaw"], -1)).toContain("config");
  });

  it("无法匹配的 token 视为当前补全词并停止下钻", () => {
    // config set 的参数不是子命令：光标在 "llm.x" 处，config 组下没有以它开头的子命令
    expect(computeCandidates(program, ["EvoClaw", "config", "set", "llm.x"], 3)).toEqual([]);
  });
});
