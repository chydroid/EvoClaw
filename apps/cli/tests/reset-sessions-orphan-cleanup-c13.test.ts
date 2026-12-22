/**
 * C13（2026-12-21 审计）回归：reset --sessions-only 在线路径须清理磁盘孤儿。
 *
 * 原实现：服务端只列举已注册会话，在线路径删完 API 会话即 return；磁盘上
 * 从未注册的孤儿目录（崩溃残留/历史遗留）与离线全量删除语义不一致，被
 * 永久遗留。修复：API 删除后重新拉取已注册会话集合，按集合精确清理
 * 未注册的会话目录与扁平 <sid>.jsonl 记录，已注册的一律保留；无法确认
 * 已注册集合时跳过清理（绝不误删在途会话）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";

// 服务器探测与 API 在测试中不可用且非被测对象：mock 为在线，apiRequest
// 按端点返回确定性数据
vi.mock("../src/utils/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/api")>();
  return {
    ...actual,
    checkServer: vi.fn().mockResolvedValue(true),
    apiRequest: vi.fn().mockImplementation(async (method: string, p: string) => {
      if (method === "GET" && p === "/api/sessions") {
        return { data: { sessions: [{ agentId: "a1", sessionId: "live-session" }] } };
      }
      return { data: { success: true } };
    }),
  };
});

import { register } from "../src/commands/reset";

const originalCwd = process.cwd();
let dir: string;
let logs: string[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-reset-"));
  // findProjectRoot 向上找 .env：临时目录放一个空 .env 使其成为项目根，
  // 避免误操作真实仓库 data/ 目录
  fs.writeFileSync(path.join(dir, ".env"), "");
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  process.exitCode = undefined;
});

afterEach(() => {
  process.chdir(originalCwd);
  fs.rmSync(dir, { recursive: true, force: true });
  process.exitCode = undefined;
  vi.clearAllMocks();
});

function buildSessionsFixture(): void {
  const sessionsDir = path.join(dir, "data", "sessions");
  // 已注册会话（API 仍持有，必须保留）
  fs.mkdirSync(path.join(sessionsDir, "a1", "live-session"), { recursive: true });
  fs.writeFileSync(path.join(sessionsDir, "a1", "live-session", "history.jsonl"), "x");
  // 孤儿会话目录（从未注册，必须清理）
  fs.mkdirSync(path.join(sessionsDir, "a1", "orphan-session"), { recursive: true });
  // 孤儿扁平记录
  fs.writeFileSync(path.join(sessionsDir, "orphan.jsonl"), "x");
}

async function runReset(args: string[]): Promise<void> {
  process.chdir(dir);
  const program = new Command();
  program.exitOverride();
  register(program, (c) => c, () => {});
  await program.parseAsync(["node", "evoclaw", "reset", ...args]);
}

describe("C13 reset --sessions-only 在线孤儿清理", () => {
  it("API 删除后清理未注册孤儿，保留已注册会话", async () => {
    buildSessionsFixture();
    await runReset(["--sessions-only", "--confirm"]);

    const sessionsDir = path.join(dir, "data", "sessions");
    // 孤儿目录与扁平记录被清理
    expect(fs.existsSync(path.join(sessionsDir, "a1", "orphan-session"))).toBe(false);
    expect(fs.existsSync(path.join(sessionsDir, "orphan.jsonl"))).toBe(false);
    // 已注册会话保留
    expect(fs.existsSync(path.join(sessionsDir, "a1", "live-session"))).toBe(true);
    expect(logs.join("\n")).toContain("Cleaned 2 orphan session dir(s)");
    expect(logs.join("\n")).toContain("Sessions reset complete");
  });

  it("无孤儿时不打印清理行，流程照常完成", async () => {
    buildSessionsFixture();
    // 仅剩已注册会话
    fs.rmSync(path.join(dir, "data", "sessions", "a1", "orphan-session"), { recursive: true, force: true });
    fs.unlinkSync(path.join(dir, "data", "sessions", "orphan.jsonl"));
    await runReset(["--sessions-only", "--confirm"]);

    const joined = logs.join("\n");
    expect(joined).not.toContain("Cleaned");
    expect(joined).toContain("Sessions reset complete");
    expect(fs.existsSync(path.join(dir, "data", "sessions", "a1", "live-session"))).toBe(true);
  });
});
