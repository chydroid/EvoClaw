import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

// Mock child_process.execFile（必须在 import GitOperations 之前）
vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
}));

import { execFile } from "node:child_process";
import { GitOperations } from "./git-operations";
import { CodeIntelligence } from "./code-intelligence";
import { parsePatch, applyPatch } from "./apply-patch-tool";

let tmpDir: string;

/** 检测当前环境是否支持创建 symlink（Windows 非管理员/未开启开发者模式时会失败） */
const SYMLINK_SUPPORTED = (() => {
  try {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "symtest-"));
    const t = path.join(d, "target.txt");
    const l = path.join(d, "link.txt");
    fs.writeFileSync(t, "");
    fs.symlinkSync(t, l);
    fs.rmSync(d, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
})();

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-test-"));
  vi.mocked(execFile).mockReset();
});

afterEach(() => {
  vi.mocked(execFile).mockReset();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** 设置 execFile mock：固定输出或按 args 动态返回 */
function setGitMock(output: string | ((args: string[]) => string)): void {
  vi.mocked(execFile).mockImplementation(
    ((...args: unknown[]) => {
      const cmdArgs = (args[1] as string[]) ?? [];
      const cb = args[args.length - 1] as (
        err: Error | null,
        stdout?: string,
        stderr?: string,
      ) => void;
      if (typeof cb !== "function") return undefined;
      const out = typeof output === "function" ? output(cmdArgs) : output;
      cb(null, out, "");
      return undefined;
    }) as unknown as typeof execFile,
  );
}

/** 访问 GitOperations 的 private run 方法用于测试危险命令拦截 */
function callRun(git: GitOperations, args: string[]): Promise<string> {
  return (git as unknown as { run: (a: string[]) => Promise<string> }).run(args);
}

// ── GitOperations ────────────────────────────────────────────

describe("GitOperations", () => {
  it("应正确解析 porcelain v1 status 输出", async () => {
    setGitMock(
      "M  src/foo.ts\n M src/bar.ts\n?? src/baz.ts\nA  src/new.ts\nR  src/renamed.ts -> src/old.ts",
    );
    const git = new GitOperations({ cwd: tmpDir });
    const result = await git.status();
    expect(result).toHaveLength(5);
    expect(result[0]).toEqual({ path: "src/foo.ts", staged: "modified", unstaged: null });
    expect(result[1]).toEqual({ path: "src/bar.ts", staged: "untracked", unstaged: "modified" });
    expect(result[2]).toEqual({ path: "src/baz.ts", staged: "untracked", unstaged: null });
    expect(result[3]).toEqual({ path: "src/new.ts", staged: "added", unstaged: null });
    expect(result[4]).toEqual({ path: "src/renamed.ts", staged: "renamed", unstaged: null });
  });

  it("应正确解析 log 输出（pretty + numstat）", async () => {
    setGitMock(
      "abc123|John|john@x.com|2024-01-01 12:00:00 +0000|fix: bug\n1\t2\tsrc/foo.ts\n\ndef456|Jane|jane@x.com|2024-01-01 11:00:00 +0000|refactor\n3\t0\tsrc/bar.ts",
    );
    const git = new GitOperations({ cwd: tmpDir });
    const result = await git.log();
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      hash: "abc123",
      author: "John",
      email: "john@x.com",
      date: "2024-01-01 12:00:00 +0000",
      message: "fix: bug",
      filesChanged: 1,
    });
    expect(result[1]).toMatchObject({
      hash: "def456",
      author: "Jane",
      message: "refactor",
      filesChanged: 1,
    });
  });

  it("应正确解析 blame -p 输出", async () => {
    // 注意：git blame -p 内容行必须以 \t 开头
    setGitMock(
      "abc123 1 1\nauthor John\nauthor-mail <john@x.com>\nauthor-time 1704067200\nsummary fix\n\ttest line 1\nabc123 2 2\nauthor John\nauthor-time 1704067200\nsummary fix\n\tline 2 content",
    );
    const git = new GitOperations({ cwd: tmpDir });
    const result = await git.blame("src/foo.ts");
    expect(result).toHaveLength(2);
    expect(result[0].hash).toBe("abc123");
    expect(result[0].author).toBe("John");
    expect(result[0].line).toBe(1);
    expect(result[1].line).toBe(2);
  });

  it("push 不带 force 时不应添加 --force 参数", async () => {
    setGitMock("");
    const git = new GitOperations({ cwd: tmpDir });
    await git.push("origin", "main");
    const callArgs = vi.mocked(execFile).mock.calls.at(-1);
    const args = (callArgs?.[1] as string[]) ?? [];
    expect(args).not.toContain("--force");
  });

  it("push 带 force=true 时应添加 --force 并 warn", async () => {
    setGitMock("");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const git = new GitOperations({ cwd: tmpDir });
    // 使用非保护分支 feature/test，避免触发 main/master 分支保护
    await git.push("origin", "feature/test", true);
    const callArgs = vi.mocked(execFile).mock.calls.at(-1);
    const args = (callArgs?.[1] as string[]) ?? [];
    expect(args).toContain("--force");
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("push --force 到 main/master 应被拦截", async () => {
    const git = new GitOperations({ cwd: tmpDir });
    await expect(git.push("origin", "main", true)).rejects.toThrow("protected branch");
    await expect(git.push("origin", "master", true)).rejects.toThrow("protected branch");
  });

  it("应拦截 reset --hard 命令", async () => {
    const git = new GitOperations({ cwd: tmpDir });
    await expect(callRun(git, ["reset", "--hard", "HEAD"])).rejects.toThrow(
      "reset --hard is not allowed",
    );
  });

  it("应拦截 clean -fd 命令", async () => {
    const git = new GitOperations({ cwd: tmpDir });
    await expect(callRun(git, ["clean", "-fd"])).rejects.toThrow("clean -fd is not allowed");
  });

  it("应拦截 branch -D 命令", async () => {
    const git = new GitOperations({ cwd: tmpDir });
    await expect(callRun(git, ["branch", "-D", "feature"])).rejects.toThrow(
      "branch -D is not allowed",
    );
  });

  it("run() 应注入 -c 覆盖：仓库 color/diff.suppressBlankEmpty 配置不污染输出（hermes e2cc8fdfc2f 同族）", async () => {
    setGitMock("");
    const git = new GitOperations({ cwd: tmpDir });
    await git.diffStat();
    const callArgs = vi.mocked(execFile).mock.calls.at(-1);
    const args = (callArgs?.[1] as string[]) ?? [];
    // -c 命令行级覆盖必须压在仓库/全局配置之上（diff/blame/numstat 全走 run()）
    expect(args).toEqual([
      "-C",
      tmpDir,
      "-c", "color.ui=false",
      "-c", "color.diff=false",
      "-c", "diff.suppressBlankEmpty=false",
      "diff", "--numstat",
    ]);
  });

  it("git 命令失败时 reject 的 Error 应包含 stderr", async () => {
    // 重新 mock 让 cb 返回 err+stderr
    vi.mocked(execFile).mockImplementation(((...args: unknown[]) => {
      const cb = args[args.length - 1] as (
        err: Error | null,
        stdout?: string,
        stderr?: string,
      ) => void;
      if (typeof cb === "function") cb(new Error("exit code 1"), "", "fatal: not a git repository");
      return undefined;
    }) as unknown as typeof execFile);
    const git = new GitOperations({ cwd: tmpDir });
    await expect(git.status()).rejects.toThrow(/fatal: not a git repository/);
  });
});

// ── CodeIntelligence ─────────────────────────────────────────

describe("CodeIntelligence", () => {
  it("detectLanguage 应按扩展名映射语言", () => {
    const ci = new CodeIntelligence(tmpDir);
    expect(ci.detectLanguage("foo.ts")).toBe("typescript");
    expect(ci.detectLanguage("foo.tsx")).toBe("typescript");
    expect(ci.detectLanguage("foo.js")).toBe("javascript");
    expect(ci.detectLanguage("foo.py")).toBe("python");
    expect(ci.detectLanguage("foo.go")).toBe("go");
    expect(ci.detectLanguage("foo.rs")).toBe("rust");
    expect(ci.detectLanguage("foo.unknown")).toBe("unknown");
  });

  it("parseSymbols 应解析 TS 文件的函数/类/接口/类型/变量/类方法", async () => {
    const tsContent = [
      "export function foo() { return 1; }",
      "export class Bar { baz() {} }",
      "export interface Qux {}",
      "export type Quux = number;",
      "const x = 1;",
    ].join("\n");
    fs.writeFileSync(path.join(tmpDir, "test.ts"), tsContent);
    const ci = new CodeIntelligence(tmpDir);
    const symbols = await ci.parseSymbols("test.ts");
    const names = symbols.map((s) => s.name);
    expect(names).toContain("foo");
    expect(names).toContain("Bar");
    expect(names).toContain("Qux");
    expect(names).toContain("Quux");
    expect(names).toContain("x");
    // 类方法应被提取
    expect(names).toContain("baz");

    const fooSym = symbols.find((s) => s.name === "foo");
    expect(fooSym?.kind).toBe("function");
    expect(fooSym?.language).toBe("typescript");
    expect(fooSym?.startLine).toBe(1);

    const bazSym = symbols.find((s) => s.name === "baz");
    expect(bazSym?.kind).toBe("method");

    const quxSym = symbols.find((s) => s.name === "Qux");
    expect(quxSym?.kind).toBe("interface");
  });

  it("searchSymbols 应能找到类方法（回归：之前只提取 function/class 声明，不提取方法）", async () => {
    const tsContent = [
      "export class AgentModelExecutor {",
      "  async chat(message: string) { return message; }",
      "  private async tryCallLLM(msg: string) { return msg; }",
      "}",
    ].join("\n");
    fs.writeFileSync(path.join(tmpDir, "methods.ts"), tsContent);
    const ci = new CodeIntelligence(tmpDir);
    const chatResults = await ci.searchSymbols("chat");
    expect(chatResults.length).toBeGreaterThan(0);
    expect(chatResults.some((r) => r.symbol.name === "chat")).toBe(true);

    const tryCallResults = await ci.searchSymbols("tryCallLLM");
    expect(tryCallResults.length).toBeGreaterThan(0);
    expect(tryCallResults.some((r) => r.symbol.name === "tryCallLLM")).toBe(true);
  });

  it("parseSymbols 应解析 Python 文件的 def/class", async () => {
    const pyContent = [
      "def foo():",
      "    pass",
      "",
      "class Bar:",
      "    def baz(self):",
      "        pass",
    ].join("\n");
    fs.writeFileSync(path.join(tmpDir, "test.py"), pyContent);
    const ci = new CodeIntelligence(tmpDir);
    const symbols = await ci.parseSymbols("test.py");
    const names = symbols.map((s) => s.name);
    expect(names).toContain("foo");
    expect(names).toContain("Bar");
    expect(names).toContain("baz");

    const bazSym = symbols.find((s) => s.name === "baz");
    expect(bazSym?.kind).toBe("method");
    expect(bazSym?.language).toBe("python");

    const fooSym = symbols.find((s) => s.name === "foo");
    expect(fooSym?.kind).toBe("function");
  });

  it("findReferences 应在指定文件中查找引用并跳过注释行", async () => {
    const tsContent = [
      "export function foo() { return 1; }",
      "const x = foo();",
      "const y = foo() + 1;",
      "// foo comment",
    ].join("\n");
    fs.writeFileSync(path.join(tmpDir, "ref.ts"), tsContent);
    const ci = new CodeIntelligence(tmpDir);
    const refs = await ci.findReferences("foo", "ref.ts");
    // 定义行 + 2 个调用行（注释行被跳过）
    expect(refs).toHaveLength(3);
    expect(refs.every((r) => r.filePath.endsWith("ref.ts"))).toBe(true);
    const lines = refs.map((r) => r.line).sort((a, b) => a - b);
    expect(lines).toEqual([1, 2, 3]);
  });

  it("planRename 应构建重命名计划", async () => {
    const tsContent = ["export function foo() { return 1; }", "const x = foo();"].join("\n");
    fs.writeFileSync(path.join(tmpDir, "rename.ts"), tsContent);
    const ci = new CodeIntelligence(tmpDir);
    const plan = await ci.planRename("foo", "bar", "rename.ts");
    expect(plan.oldName).toBe("foo");
    expect(plan.newName).toBe("bar");
    expect(plan.totalOccurrences).toBe(2);
    expect(plan.changes).toHaveLength(1);
    expect(plan.changes[0].changes).toHaveLength(2);
  });

  it("applyRename 应实际修改文件内容", async () => {
    const tsContent = ["export function foo() { return 1; }", "const x = foo();"].join("\n");
    const filePath = path.join(tmpDir, "rename-apply.ts");
    fs.writeFileSync(filePath, tsContent);
    const ci = new CodeIntelligence(tmpDir);
    const plan = await ci.planRename("foo", "bar", "rename-apply.ts");
    const result = await ci.applyRename(plan);
    expect(result.filesChanged).toBe(1);
    expect(result.occurrences).toBe(2);
    const newContent = fs.readFileSync(filePath, "utf-8");
    expect(newContent).toContain("function bar()");
    expect(newContent).toContain("x = bar()");
    expect(newContent).not.toContain("foo");
  });

  it("parseSymbols 应拒绝工作区外的路径（防路径越界）", async () => {
    // ../../etc/passwd 或绝对路径都应被拒绝
    const ci = new CodeIntelligence(tmpDir);
    await expect(ci.parseSymbols("../../etc/passwd")).rejects.toThrow(/Path escapes workspace/i);
    await expect(
      ci.parseSymbols("../../../windows/system32/config/sam"),
    ).rejects.toThrow(/Path escapes workspace/i);
  });

  it("findReferences 应拒绝工作区外的路径", async () => {
    const ci = new CodeIntelligence(tmpDir);
    await expect(ci.findReferences("foo", "../../etc/passwd")).rejects.toThrow(
      /Path escapes workspace/i,
    );
  });
});

// ── applyPatch ───────────────────────────────────────────────

describe("applyPatch", () => {
  it("parsePatch 应解析 SEARCH/REPLACE 块格式", () => {
    const patch = [
      "<<<<<<< SEARCH src/foo.ts",
      "old line 1",
      "old line 2",
      "=======",
      "new line 1",
      "new line 2",
      ">>>>>>> REPLACE",
    ].join("\n");
    const hunks = parsePatch(patch);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].relativePath).toBe("src/foo.ts");
    expect(hunks[0].search).toBe("old line 1\nold line 2");
    expect(hunks[0].replace).toBe("new line 1\nnew line 2");
  });

  it("parsePatch 应解析 unified diff 格式", () => {
    const patch = [
      "--- a/src/foo.ts",
      "+++ b/src/foo.ts",
      "@@ -1,2 +1,2 @@",
      " context line",
      "-old line",
      "+new line",
    ].join("\n");
    const hunks = parsePatch(patch);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].relativePath).toBe("src/foo.ts");
    expect(hunks[0].search).toContain("old line");
    expect(hunks[0].replace).toContain("new line");
  });

  // ── 2026-11-06 回归：失败会话（sess_mw4remtr_9f9b11d7）实测——8/19 次
  //    apply_patch 调用以 `<<<<<<< SEARCH`（无内联路径）开头，此前正则
  //    要求路径 → 整份 patch 解析为 0 hunk → 幽灵错误 "No valid hunks"。

  it("parsePatch 应解析无路径 SEARCH 块（沿用 *** Update File 游标）", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/foo.ts",
      "@@",
      " const keep = 0;",
      "-const keep = 0;",
      "+const keep = 1;",
      "<<<<<<< SEARCH",
      "old x",
      "=======",
      "new x",
      ">>>>>>> REPLACE",
      "*** End Patch",
    ].join("\n");
    const hunks = parsePatch(patch);
    expect(hunks.length).toBeGreaterThanOrEqual(2);
    expect(hunks.every((h) => h.relativePath === "src/foo.ts")).toBe(true);
    const sr = hunks.find((h) => h.search === "old x" && h.replace === "new x");
    expect(sr?.relativePath).toBe("src/foo.ts");
  });

  it("parsePatch 应干净解析模型的路径前缀变体 path:/home/...", () => {
    const patch = [
      "<<<<<<< SEARCH path:/home/chy/EvoClaw/packages/agent/src/llm-caller.ts",
      "old",
      "=======",
      "new",
      ">>>>>>> REPLACE",
    ].join("\n");
    const [h] = parsePatch(patch);
    expect(h?.relativePath).toBe("/home/chy/EvoClaw/packages/agent/src/llm-caller.ts");
  });

  // ★ 2026-11-26 容错（近十条会话取证）：模型写过的标记变体——`<<< SEARCH`
  //   （3 尖角）、`SEARCH /path` 裸头、`>>> REPLACE`（3 尖角）、
  //   路径写在 SEARCH 头的下一行 `path: /x/y.py`。旧正则只认 7 尖角 + 行内路径，
  //   这些整份 patch 解析为 0 hunk，报 "No valid hunks parsed"。
  it("parsePatch 应容错 3 尖角 SEARCH/REPLACE 标记", () => {
    const patch = ["<<< SEARCH", "old a", "=======", "new a", ">>> REPLACE"].join("\n");
    const hunks = parsePatch(patch);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].search).toBe("old a");
    expect(hunks[0].replace).toBe("new a");
  });

  it("parsePatch 应容错 `SEARCH /abs/path` 裸头", () => {
    const patch = ["SEARCH /home/x/queens.py", "old", "=======", "new", ">>>>>>> REPLACE"].join("\n");
    const [h] = parsePatch(patch);
    expect(h?.relativePath).toBe("/home/x/queens.py");
    expect(h?.search).toBe("old");
  });

  it("parsePatch 应把 SEARCH 头下一行的 path: 行认作目标文件（v26-t9）", () => {
    const patch = [
      "<<< SEARCH",
      "path: /home/chy/EvoClaw/data/workspace/v26-t9/gql.py",
      'r"|(?P<number>)\\."',
      "=======",
      'r"|(?P<number>)"',
      ">>> REPLACE",
    ].join("\n");
    const [h] = parsePatch(patch);
    expect(h?.relativePath).toBe("/home/chy/EvoClaw/data/workspace/v26-t9/gql.py");
    // path 行不得混进 search 正文
    expect(h?.search).toBe('r"|(?P<number>)\\."');
  });

  it("parsePatch 不把正文首行 `path = ...` 误认成目标文件", () => {
    const patch = [
      "<<< SEARCH",
      "path = os.path.join(a, b)",
      "=======",
      "path = os.path.join(a, c)",
      ">>> REPLACE",
    ].join("\n");
    const [h] = parsePatch(patch);
    // 没有可信路径 → 保持空（交给 applyPatch 报「未指定目标文件」），
    // 正文首行必须留在 search 里
    expect(h?.relativePath).toBe("");
    expect(h?.search).toBe("path = os.path.join(a, b)");
  });

  it("parsePatch+applyPatch：全无路径时给明确错误而非 no-hunks 幽灵错误", async () => {
    fs.writeFileSync(path.join(tmpDir, "ghost.ts"), "alpha");
    const hunks = parsePatch("<<<<<<< SEARCH\nalpha\n=======\nbeta\n>>>>>>> REPLACE");
    expect(hunks).toHaveLength(1); // Parser 不丢块
    const result = await applyPatch(tmpDir, hunks);
    expect(result.success).toBe(false);
    expect(result.errors[0]?.reason).toContain("目标文件路径");
    expect(fs.readFileSync(path.join(tmpDir, "ghost.ts"), "utf-8")).toBe("alpha"); // 不写盘
  });

  it("applyPatch：*** Add File 应整文件写入且拒绝覆盖已存在文件", async () => {
    const addHunks = parsePatch(
      ["*** Begin Patch", "*** Add File: brand.ts", "export const x = 1;", "*** End Patch"].join("\n"),
    );
    expect(addHunks[0]?.wholeFile).toBe(true);
    const created = await applyPatch(tmpDir, addHunks);
    expect(created.success).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, "brand.ts"), "utf-8")).toBe("export const x = 1;");
    // 二次 Add 同路径应拒绝
    const again = await applyPatch(tmpDir, addHunks);
    expect(again.success).toBe(false);
    expect(again.errors[0]?.reason).toContain("already exists");
  });

  it("applyPatch 应应用单个 hunk", async () => {
    fs.writeFileSync(path.join(tmpDir, "single.ts"), "old content\nline 2");
    const result = await applyPatch(tmpDir, [
      { relativePath: "single.ts", search: "old content", replace: "new content" },
    ]);
    expect(result.success).toBe(true);
    expect(result.appliedHunks).toBe(1);
    expect(result.failedHunks).toBe(0);
    expect(fs.readFileSync(path.join(tmpDir, "single.ts"), "utf-8")).toBe("new content\nline 2");
  });

  it("applyPatch 应对同文件应用多个 hunk（累积修改）", async () => {
    fs.writeFileSync(path.join(tmpDir, "multi.ts"), "alpha\nbeta\ngamma");
    const result = await applyPatch(tmpDir, [
      { relativePath: "multi.ts", search: "alpha", replace: "ALPHA" },
      { relativePath: "multi.ts", search: "gamma", replace: "GAMMA" },
    ]);
    expect(result.success).toBe(true);
    expect(result.appliedHunks).toBe(2);
    expect(fs.readFileSync(path.join(tmpDir, "multi.ts"), "utf-8")).toBe("ALPHA\nbeta\nGAMMA");
  });

  it("applyPatch 应拦截路径逃逸（../../）", async () => {
    const result = await applyPatch(tmpDir, [
      { relativePath: "../../../etc/passwd", search: "x", replace: "y" },
    ]);
    expect(result.success).toBe(false);
    expect(result.failedHunks).toBe(1);
    expect(result.errors[0].reason).toContain("Path escape");
  });

  it("applyPatch 在 SEARCH 不存在时应给出相似行 hint", async () => {
    fs.writeFileSync(path.join(tmpDir, "hint.ts"), "function foo() {}\nfunction bar() {}");
    const result = await applyPatch(tmpDir, [
      { relativePath: "hint.ts", search: "function baz() {}", replace: "function qux() {}" },
    ]);
    expect(result.success).toBe(false);
    expect(result.failedHunks).toBe(1);
    expect(result.errors[0].reason).toContain("similar");
  });

  it("applyPatch 4-pass 匹配应支持行尾空白差异", async () => {
    // 文件中行尾有多余空格，search 不带空格 → Pass 2 (rstrip) 应命中
    fs.writeFileSync(path.join(tmpDir, "rstrip.ts"), "line one   \nline two");
    const result = await applyPatch(tmpDir, [
      { relativePath: "rstrip.ts", search: "line one", replace: "LINE ONE" },
    ]);
    expect(result.success).toBe(true);
    const newContent = fs.readFileSync(path.join(tmpDir, "rstrip.ts"), "utf-8");
    expect(newContent).toContain("LINE ONE");
  });

  it.skipIf(!SYMLINK_SUPPORTED)("applyPatch 应拦截 symlink 逃逸（symlink 指向 workspace 外）", async () => {
    const outsideFile = path.join(os.tmpdir(), `outside-target-${Date.now()}.txt`);
    fs.writeFileSync(outsideFile, "outside content");
    const symlinkPath = path.join(tmpDir, "link.ts");
    fs.symlinkSync(outsideFile, symlinkPath);
    try {
      const result = await applyPatch(tmpDir, [
        { relativePath: "link.ts", search: "outside", replace: "hacked" },
      ]);
      expect(result.success).toBe(false);
      // 原文件未被修改
      expect(fs.readFileSync(outsideFile, "utf-8")).toBe("outside content");
    } finally {
      fs.unlinkSync(outsideFile);
    }
  });

  // ══ 2026-11-26 失败会话取证：apply_patch 的 5 类调用失败 ══
  // 取证口径：192 条会话 jsonl 里 apply_patch 的失败签名——File not found 16 次、
  // SEARCH block not found 6 次、No valid hunks 5 次。下面按根因各一条回归。

  it("路径容错：patch 头多带 data/workspace/ 前缀时按存在性剥离（v29-t4 实证 5 次）", async () => {
    fs.mkdirSync(path.join(tmpDir, "data", "workspace", "v29-t4"), { recursive: true });
    // 真实落点在「工作区根 + v29-t4/x.js」，模型却写了 data/workspace/v29-t4/x.js
    fs.mkdirSync(path.join(tmpDir, "v29-t4"), { recursive: true });
    const target = path.join(tmpDir, "v29-t4", "ratelimit.js");
    fs.writeFileSync(target, "const x = 1;\n");
    const result = await applyPatch(tmpDir, [
      { relativePath: "data/workspace/v29-t4/ratelimit.js", search: "const x = 1;", replace: "const x = 2;" },
    ]);
    expect(result.success).toBe(true);
    expect(fs.readFileSync(target, "utf-8")).toBe("const x = 2;\n");
  });

  it("路径容错：unified diff 剥 a/ 后丢掉的根斜杠可还原（v26-t3/v26-t9 实证 6 次）", async () => {
    // `--- a/<tmpDir>/x.js` → cleanPatchPath 剥 `a/` 后成「相对路径」，
    // 实际是去掉开头 / 的绝对路径；按 / + rel 存在性还原。
    const abs = path.join(tmpDir, "restored.js");
    fs.writeFileSync(abs, "old\n");
    const rel = abs.slice(1); // 去掉开头的 /
    const result = await applyPatch(tmpDir, [
      { relativePath: rel, search: "old", replace: "new" },
    ]);
    expect(result.success).toBe(true);
    expect(fs.readFileSync(abs, "utf-8")).toBe("new\n");
  });

  it("路径容错：裸文件名在工作区内唯一命中时自动锚定（v26-t4/v27-t1/v27-t10/v30-t1 实证 5 次）", async () => {
    fs.mkdirSync(path.join(tmpDir, "task-sub"), { recursive: true });
    const target = path.join(tmpDir, "task-sub", "sqleng.py");
    fs.writeFileSync(target, "x = 1\n");
    const result = await applyPatch(tmpDir, [
      { relativePath: "sqleng.py", search: "x = 1", replace: "x = 2" },
    ]);
    expect(result.success).toBe(true);
    expect(fs.readFileSync(target, "utf-8")).toBe("x = 2\n");
  });

  it("路径容错：裸文件名有歧义时不猜（保持原解析并给出可执行错误）", async () => {
    fs.mkdirSync(path.join(tmpDir, "a"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "b"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "a", "dup.py"), "x = 1\n");
    fs.writeFileSync(path.join(tmpDir, "b", "dup.py"), "x = 1\n");
    const result = await applyPatch(tmpDir, [
      { relativePath: "dup.py", search: "x = 1", replace: "x = 2" },
    ]);
    expect(result.success).toBe(false);
    expect(result.errors[0].reason).toContain("File not found");
    // 两份都没被动
    expect(fs.readFileSync(path.join(tmpDir, "a", "dup.py"), "utf-8")).toBe("x = 1\n");
    expect(fs.readFileSync(path.join(tmpDir, "b", "dup.py"), "utf-8")).toBe("x = 1\n");
  });

  it("已落盘检测：重发同一 patch 返回成功形状空操作（不报 SEARCH 未命中）", async () => {
    // 上一次 patch 已生效：文件里是新文本、旧文本已消失
    fs.writeFileSync(path.join(tmpDir, "applied.ts"), "const answer = 42;\n");
    const result = await applyPatch(tmpDir, [
      { relativePath: "applied.ts", search: "const answer = 41;", replace: "const answer = 42;" },
    ]);
    expect(result.success).toBe(true);
    expect(result.alreadyAppliedHunks).toBe(1);
    expect(result.note).toContain("已在文件中");
    // 未重复写盘
    expect(fs.readFileSync(path.join(tmpDir, "applied.ts"), "utf-8")).toBe("const answer = 42;\n");
  });

  it("已落盘检测不误判：new_string 过短或旧文本仍在时不走空操作", async () => {
    fs.writeFileSync(path.join(tmpDir, "s.ts"), "a = 1;\nb = 2;\n");
    // old 仍在文件里（真未应用）→ 必须正常失败
    const r1 = await applyPatch(tmpDir, [
      { relativePath: "s.ts", search: "a = 1;", replace: "a = 2;" },
    ]);
    expect(r1.success).toBe(true); // 能正常应用
    // 短文本（<8 字符）不做 already-applied 判定
    fs.writeFileSync(path.join(tmpDir, "short.ts"), "x\n");
    const r2 = await applyPatch(tmpDir, [
      { relativePath: "short.ts", search: "y", replace: "x" },
    ]);
    expect(r2.success).toBe(false);
  });

  // ── R29：V4A "+" 前缀 / lazy-hunk / 歧义拒绝（对齐 hermes patch_parser）──

  it("R29 H1：Add File 正文带 '+' 前缀时剥掉（标准 V4A 形不再每行多一个 +）", async () => {
    const hunks = parsePatch(
      ["*** Begin Patch", "*** Add File: plus.py", "+print(1)", "+print(2)", "*** End Patch"].join("\n"),
    );
    expect(hunks[0]?.wholeFile).toBe(true);
    const r = await applyPatch(tmpDir, hunks);
    expect(r.success).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, "plus.py"), "utf-8")).toBe("print(1)\nprint(2)");
  });

  it("R29 M8：Update File 无 @@ 的 lazy-hunk 正文不再被丢弃", async () => {
    fs.writeFileSync(path.join(tmpDir, "lazy.py"), "a = 1\nb = 2\n");
    const hunks = parsePatch(
      ["*** Begin Patch", "*** Update File: lazy.py", "-a = 1", "+a = 9", " b = 2", "*** End Patch"].join("\n"),
    );
    expect(hunks.length).toBeGreaterThan(0);
    const r = await applyPatch(tmpDir, hunks);
    expect(r.success).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, "lazy.py"), "utf-8")).toBe("a = 9\nb = 2\n");
  });

  it("R29 M8 守卫：lazy-hunk 不吞下一个文件的 ---/+++ diff 头", async () => {
    fs.writeFileSync(path.join(tmpDir, "d1.py"), "x = 1\n");
    fs.writeFileSync(path.join(tmpDir, "d2.py"), "y = 1\n");
    const hunks = parsePatch(
      [
        "*** Begin Patch",
        "*** Update File: d1.py",
        "-x = 1",
        "+x = 2",
        "--- a/d2.py",
        "+++ b/d2.py",
        "@@ -1 +1 @@",
        "-y = 1",
        "+y = 2",
        "*** End Patch",
      ].join("\n"),
    );
    const r = await applyPatch(tmpDir, hunks);
    expect(r.success).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, "d1.py"), "utf-8")).toBe("x = 2\n");
    expect(fs.readFileSync(path.join(tmpDir, "d2.py"), "utf-8")).toBe("y = 2\n");
  });

  it("R29 H3：search 多处命中时歧义拒绝（不再首命中即改），报错附行号", async () => {
    fs.writeFileSync(path.join(tmpDir, "amb.ts"), "const v = 1;\nconst v = 1;\n");
    const r = await applyPatch(tmpDir, [
      { relativePath: "amb.ts", search: "const v = 1;", replace: "const v = 2;" },
    ]);
    expect(r.success).toBe(false);
    expect(r.errors[0].reason).toContain("2 处匹配");
    expect(r.errors[0].reason).toMatch(/L1:/);
    // 两处都没被动
    expect(fs.readFileSync(path.join(tmpDir, "amb.ts"), "utf-8")).toBe("const v = 1;\nconst v = 1;\n");
  });
});
