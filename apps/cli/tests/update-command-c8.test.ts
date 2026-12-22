/**
 * C8（2026-12-21 审计）回归：update 未知子命令退出码 + 非法 channel 显式警告。
 *
 * 原实现：未知子命令仅红字后 return，进程退出码仍为 0，脚本/CI 误判调用
 * 成功；非法 --channel 静默回退 stable，用户误以为在按指定通道更新。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Command } from "commander";

// SourceUpdater 的 git 操作在测试中非被测对象：mock 为记录构造参数的桩，
// check/rollback/readLastReceipt 返回最小结果，避免触碰真实仓库
const constructed: Array<{ channel: string }> = [];

vi.mock("@evoclaw/infrastructure", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@evoclaw/infrastructure")>();
  class MockSourceUpdater {
    rootDir: string;
    channel: string;
    constructor(config: { rootDir: string; channel: string }) {
      this.rootDir = config.rootDir;
      this.channel = config.channel;
      constructed.push({ channel: config.channel });
    }
    async check() {
      return { channel: this.channel, branch: "main", currentSha: "", remoteSha: "", dirty: false, ahead: 0, behind: 0, updateAvailable: false };
    }
    async rollback() {
      return { attemptId: "t", status: "rolled_back", stages: [], fromSha: "", toSha: "" };
    }
    readLastReceipt() {
      return undefined;
    }
  }
  return { ...actual, SourceUpdater: MockSourceUpdater };
});

import { register } from "../src/commands/update";

let logs: string[];

beforeEach(() => {
  logs = [];
  constructed.length = 0;
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  process.exitCode = undefined;
});

afterEach(() => {
  process.exitCode = undefined;
  vi.clearAllMocks();
});

async function runUpdate(args: string[]): Promise<{ code: number | undefined; out: string[] }> {
  const program = new Command();
  program.exitOverride();
  register(program, (c) => c, () => {});
  await program.parseAsync(["node", "evoclaw", "update", ...args]);
  return { code: process.exitCode, out: logs };
}

describe("C8 update 退出码与 channel 警告", () => {
  it("未知子命令：红字报错且退出码为 1", async () => {
    const { code, out } = await runUpdate(["bogus"]);
    expect(code).toBe(1);
    expect(out.join("\n")).toContain("未知 update 子命令：bogus");
  });

  it("非法 channel：打印显式警告并回退 stable", async () => {
    const { code, out } = await runUpdate(["status", "--channel", "nightly", "--check"]);
    expect(code).toBeUndefined();
    const joined = out.join("\n");
    expect(joined).toContain('非法更新通道 "nightly"');
    expect(joined).toContain("回退至 stable");
    // 回退后构造的更新器通道必须是 stable
    expect(constructed.length).toBe(1);
    expect(constructed[0].channel).toBe("stable");
  });

  it("合法 channel 不触发警告", async () => {
    const { code, out } = await runUpdate(["status", "--channel", "beta", "--check"]);
    expect(code).toBeUndefined();
    expect(out.join("\n")).not.toContain("非法更新通道");
    expect(constructed[0].channel).toBe("beta");
  });
});
