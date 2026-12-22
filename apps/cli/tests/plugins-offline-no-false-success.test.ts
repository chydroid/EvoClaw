/**
 * C6（2026-12-21 审计）回归：plugins enable/disable/remove/doctor 离线分支
 * 不得打印假成功绿勾。
 *
 * 原实现：服务未运行时三个操作命令仍打印 `✅ Plugin "x" enabled (offline)` /
 * `disabled (offline)` / `removed (offline)`，doctor 打印
 * `All plugins loaded successfully (offline)`——操作实际未执行却报成功，
 * 脚本/CI 据此误判完成。修复后：诚实文案 + exitCode=1；服务在线路径行为不变。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Command } from "commander";

// 服务器探测与请求在测试中不可用且非被测对象：默认 mock 为离线（false），
// 在线用例显式改写 mock 返回值
vi.mock("../src/utils/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/api")>();
  return {
    ...actual,
    checkServer: vi.fn().mockResolvedValue(false),
    apiRequest: vi.fn().mockResolvedValue({ data: {} }),
  };
});

import { checkServer, apiRequest } from "../src/utils/api";
import { register } from "../src/commands/plugins";

let logs: string[];

beforeEach(() => {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  process.exitCode = undefined;
  vi.mocked(checkServer).mockResolvedValue(false);
  vi.mocked(apiRequest).mockResolvedValue({ data: {} });
});

afterEach(() => {
  process.exitCode = undefined;
  // clearAllMocks：保留模块 mock 实现（restoreAllMocks 会清空 checkServer 实现，
  // 后续用例拿到 undefined 走错误分支，测试假阴性通过）
  vi.clearAllMocks();
});

/** 执行一条 plugins 子命令，返回退出码与全部输出行 */
async function runPlugins(args: string[]): Promise<{ code: number | undefined; out: string[] }> {
  const program = new Command();
  program.exitOverride();
  register(program, (c) => c, () => {});
  await program.parseAsync(["node", "evoclaw", "plugins", ...args]);
  return { code: process.exitCode, out: logs };
}

describe("C6 plugins 离线分支不得假成功", () => {
  it("enable：离线时不报绿勾成功，且退出码为 1", async () => {
    const { code, out } = await runPlugins(["enable", "demo-plugin"]);
    expect(code).toBe(1);
    const joined = out.join("\n");
    expect(joined).not.toMatch(/✅/);
    expect(joined).toContain("was not enabled");
  });

  it("disable：离线时不报绿勾成功，且退出码为 1", async () => {
    const { code, out } = await runPlugins(["disable", "demo-plugin"]);
    expect(code).toBe(1);
    const joined = out.join("\n");
    expect(joined).not.toMatch(/✅/);
    expect(joined).toContain("was not disabled");
  });

  it("remove：离线时不报绿勾成功，且退出码为 1", async () => {
    const { code, out } = await runPlugins(["remove", "demo-plugin"]);
    expect(code).toBe(1);
    const joined = out.join("\n");
    expect(joined).not.toMatch(/✅/);
    expect(joined).toContain("was not removed");
  });

  it("doctor：离线时不声称插件已加载成功，且退出码为 1", async () => {
    const { code, out } = await runPlugins(["doctor"]);
    expect(code).toBe(1);
    const joined = out.join("\n");
    expect(joined).not.toMatch(/✅/);
    expect(joined).not.toContain("loaded successfully");
    expect(joined).toContain("not checked");
  });

  it("服务在线时 remove 仍报真实成功，退出码保持 0", async () => {
    vi.mocked(checkServer).mockResolvedValue(true);
    vi.mocked(apiRequest).mockResolvedValue({ data: {} });
    const { code, out } = await runPlugins(["remove", "demo-plugin"]);
    expect(code).toBeUndefined();
    const joined = out.join("\n");
    expect(joined).toContain('✅ Plugin "demo-plugin" removed');
  });
});
