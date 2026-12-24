/**
 * MCP Server 启动回归（P0-1）。
 *
 * 事故：package.json 是 `type: module`，编译产物是 ESM；src/index.ts 里
 * 直接用 `__dirname` 计算 package.json 候选路径，ESM 作用域没有 __dirname，
 * `node dist/index.js` 在模块求值阶段即抛
 * `ReferenceError: __dirname is not defined in ES module scope`，MCP server
 * 根本无法启动。
 *
 * 本测试以子进程方式加载编译产物（stdio 关闭、3s 内无崩溃即视为启动成功），
 * 失败先行：去掉修复后子进程会立刻以 ReferenceError 退出。
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const distEntry = join(here, "..", "dist", "index.js");

describe("mcp-server 启动", () => {
  it("编译产物作为 ESM 可被加载（不再因 __dirname 崩溃）", () => {
    if (!existsSync(distEntry)) {
      // 未构建时跳过——CI 流程先 build 再 test
      return;
    }
    // stdio 关闭 stdin 会让 server 优雅退出；我们只关心「模块求值阶段是否崩溃」。
    const r = spawnSync(process.execPath, [distEntry], {
      input: "",
      timeout: 3000,
      encoding: "utf-8",
    });
    const stderr = r.stderr || "";
    expect(stderr).not.toContain("__dirname is not defined");
    expect(stderr).not.toContain("ReferenceError");
  });
});
