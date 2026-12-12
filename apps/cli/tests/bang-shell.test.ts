/** TUI `!<cmd>` 本地 shell：解析、安全门、环境变量过滤、工作区解析。 */
import { describe, it, expect } from "vitest";
import { BANG_USAGE, checkBangSafety, isBangCommand, parseBangCommand, resolveBangCwd, runBangCommand, sanitizedEnv } from "../src/tui/bang-shell";

describe("bang shell", () => {
  it("仅行首 ! 触发；!! 保留第二个 !", () => {
    expect(isBangCommand("!git status")).toBe(true);
    expect(isBangCommand("fix the bug!")).toBe(false);
    expect(parseBangCommand("!  ls -la")).toBe("ls -la");
    expect(parseBangCommand("!!")).toBe("!");
  });

  it("空命令给出用法提示", () => {
    const r = checkBangSafety("");
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe(BANG_USAGE);
  });

  it("安全分级联动：危险命令硬拦、普通命令放行", () => {
    expect(checkBangSafety("echo hello").allowed).toBe(true);
    expect(checkBangSafety("rm -rf /").allowed).toBe(false);
  });

  it("过滤敏感环境变量（key/token/secret）", () => {
    const env = sanitizedEnv();
    expect(env.PATH).toBe(process.env.PATH);
    const snapshot = { ...process.env };
    try {
      process.env.EVOCLAW_TEST_SECRET_VALUE = "shh";
      const filtered = sanitizedEnv();
      expect(filtered.EVOCLAW_TEST_SECRET_VALUE).toBeUndefined();
    } finally {
      process.env = snapshot;
    }
  });

  it("优先 data/workspace，不存在时回退当前目录", () => {
    expect(resolveBangCwd("/nonexistent-evoclaw-root")).toBe("/nonexistent-evoclaw-root");
  });

  it("本地执行并合并输出；非零退出码如实返回", async () => {
    const r = await runBangCommand("printf 'hello\\n'; printf 'err\\n' >&2; exit 3", process.cwd());
    expect(r.output).toContain("hello");
    expect(r.output).toContain("err");
    expect(r.exitCode).toBe(3);
    expect(r.timedOut).toBe(false);
  });
});
