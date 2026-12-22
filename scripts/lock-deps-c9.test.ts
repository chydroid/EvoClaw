/**
 * C9（2026-12-21 审计）回归：lock-deps --allow 缺值不得静默吞掉。
 *
 * 原实现：`--allow` 位于末尾时 allowFile 被赋 undefined 静默吞掉；
 * 下一 token 是选项（如 --fix）时该选项被当作文件名吞掉，白名单静默失效。
 * 修复后：两种情况均打印用法并以退出码 2 报错。
 *
 * 脚本为 TS 且通过 `npx --yes tsx` 运行（本地无 tsx 依赖），测试直接用
 * Node 原生类型剥离执行（本环境 Node 24），行为与 tsx 一致。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(__dirname, "..");
const script = path.join(root, "scripts", "lock-deps.ts");

function run(args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf-8", cwd: root });
}

let dir: string;
let allowFile: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "evoclaw-lockdeps-"));
  allowFile = path.join(dir, "allow.txt");
  // 内容为不存在包名的空白名单：验证 --allow 被正常接受
  writeFileSync(allowFile, "# 测试白名单\n");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("C9 lock-deps --allow 缺值报错", () => {
  it("--allow 位于末尾：打印用法且退出码 2", () => {
    const res = run(["--allow"]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("--allow 缺少文件值");
    expect(res.stderr).toContain("用法");
  });

  it("--allow 后跟选项：报错且不吞掉该选项语义", () => {
    const res = run(["--allow", "--fix"]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("--allow 缺少文件值");
    expect(res.stderr).toContain('--fix');
  });

  it("--allow 带合法文件：正常执行，不报缺值错误", () => {
    const res = run(["--allow", allowFile, "--json"]);
    // 0=已锁定 / 1=存在范围版本；只断言不再走「执行出错」路径
    expect(res.status).not.toBe(2);
    expect(res.stderr).not.toContain("--allow 缺少文件值");
    const payload = JSON.parse(res.stdout);
    expect(payload).toHaveProperty("totalChecked");
    expect(payload).toHaveProperty("issues");
  });
});
