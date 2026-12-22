/**
 * C12（2026-12-21 审计）回归：fix-skill-warnings "已存在" 裸子串匹配
 * 跨变量名误判。
 *
 * 原实现：`existing.includes(`${varName}=`)`——.env 里存在
 * `MY_OPENAI_API_KEY=` 时，检查 `OPENAI_API_KEY=` 同样命中（子串），
 * 真实缺失的键被误判为已存在而跳过追加。修复：逐行解析键名精确比较。
 *
 * 为可测性，脚本主流程加了直接执行守卫（导入不再触发扫描/写盘），
 * collectEnvKeys / applyEnvFixes 导出供测试。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { collectEnvKeys, applyEnvFixes } from "./fix-skill-warnings.ts";

type CollectedWarning = {
  skillName: string;
  category: "ENV" | "PRIMARYENV" | "BINARY" | "OS" | "VALIDATION";
  message: string;
  envVar?: string;
  binary?: string;
};

const originalCwd = process.cwd();
let dir: string;
let logs: string[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-fix-skill-"));
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
});

afterEach(() => {
  process.chdir(originalCwd);
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("C12 collectEnvKeys 精确键名解析", () => {
  it("仅收集精确键名，不把 MY_OPENAI_API_KEY 当作 OPENAI_API_KEY", () => {
    const keys = collectEnvKeys("MY_OPENAI_API_KEY=abc\nOPENAI_API_KEY=def\n");
    expect(keys.has("OPENAI_API_KEY")).toBe(true);
    expect(keys.has("MY_OPENAI_API_KEY")).toBe(true);
  });

  it("剥 export 前缀、跳过注释与空行、按首个 = 切分", () => {
    const keys = collectEnvKeys("# 注释\n\nexport FOO=1\nBAR=baz=qux\nNOEQ\n");
    expect(keys.has("FOO")).toBe(true);
    expect(keys.has("BAR")).toBe(true);
    expect(keys.has("NOEQ")).toBe(false);
    expect(keys.has("# 注释")).toBe(false);
  });
});

describe("C12 applyEnvFixes 跨变量名不误判", () => {
  function envWarning(envVar: string): CollectedWarning {
    return { skillName: "s", category: "ENV", message: "m", envVar };
  }

  it(".env 含 MY_OPENAI_API_KEY 时，OPENAI_API_KEY 仍应追加（原实现被误判已存在）", () => {
    process.chdir(dir);
    fs.writeFileSync(path.join(dir, ".env"), "MY_OPENAI_API_KEY=user-key\nOTHER=1\n");
    applyEnvFixes([envWarning("OPENAI_API_KEY")]);
    const content = fs.readFileSync(path.join(dir, ".env"), "utf-8");
    // 行首精确匹配（注意 MY_OPENAI_API_KEY= 含子串 OPENAI_API_KEY=，
    // 单纯 toContain 会假通过——这正是原 bug 的形态）
    expect(content).toMatch(/^OPENAI_API_KEY=/m);
    expect(logs.join("\n")).toContain("Added 1 env var entries");
  });

  it(".env 已含精确键时不重复追加", () => {
    process.chdir(dir);
    fs.writeFileSync(path.join(dir, ".env"), "OPENAI_API_KEY=real-key\n");
    applyEnvFixes([envWarning("OPENAI_API_KEY")]);
    const content = fs.readFileSync(path.join(dir, ".env"), "utf-8");
    expect(content).not.toContain("OPENAI_API_KEY=  #");
    expect(logs.join("\n")).toContain("All env vars already present");
  });
});
