/**
 * C7（2026-12-21 审计）回归：status/acp/onboard/enhancements/webhooks/doctor
 * 的端口显示须用 getPort()（探测后更新值），不得用模块级 DEFAULT_PORT 快照。
 *
 * 原实现：checkServer 探测到真实端口后会 setPort 更新全局 port，但显示仍读
 * DEFAULT_PORT（模块加载时的初始快照）——服务跑在非默认端口时，status 等
 * 命令显示的端口与实际不符。测试模拟「探测到端口 31234 并更新全局」的场景，
 * 断言显示跟随探测结果。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Command } from "commander";

// 模拟真实 checkServer 的副作用：探测到目标端口后 setPort 更新全局
vi.mock("../src/utils/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/api")>();
  return {
    ...actual,
    checkServer: vi.fn().mockImplementation(async () => {
      actual.setPort(31234);
      return true;
    }),
    apiRequest: vi.fn().mockImplementation(async (_method: string, p: string) => {
      if (p === "/health") {
        return { status: 200, data: { status: "ok", version: "1.2.3", uptime: 60, nodeVersion: "22", platform: "linux" } };
      }
      if (p === "/api/system/services") return { status: 200, data: [] };
      if (p === "/api/status") {
        return { status: 200, data: { online: true, uptime: 60, uptimeFormatted: "1m", memory: { heapUsed: 1, heapTotal: 2, rss: 3 }, platform: "linux", nodeVersion: "22", agentStatuses: [] } };
      }
      return { status: 200, data: {} };
    }),
  };
});

import { setPort, DEFAULT_PORT } from "../src/utils/api";
import { register as registerStatus } from "../src/commands/status";
import { register as registerDoctor } from "../src/commands/doctor";

let logs: string[];

beforeEach(() => {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  process.exitCode = undefined;
});

afterEach(() => {
  // 还原全局端口，避免模块状态泄漏到其他测试文件
  setPort(DEFAULT_PORT);
  process.exitCode = undefined;
  vi.clearAllMocks();
});

async function runStatus(args: string[]): Promise<string[]> {
  const program = new Command();
  program.exitOverride();
  registerStatus(program, (c) => c, () => {});
  await program.parseAsync(["node", "evoclaw", "status", ...args]);
  return logs;
}

async function runDoctor(args: string[]): Promise<string[]> {
  const program = new Command();
  program.exitOverride();
  registerDoctor(program, (c) => c, () => {});
  await program.parseAsync(["node", "evoclaw", "doctor", ...args]);
  return logs;
}

describe("C7 端口显示跟随探测结果", () => {
  it("status --json：port 字段为探测后的端口 31234", async () => {
    const out = await runStatus(["--json"]);
    const payload = JSON.parse(out.join("\n"));
    expect(payload.port).toBe(31234);
    expect(payload.port).not.toBe(DEFAULT_PORT);
  });

  it("status 文本：显示探测后的端口而非初始快照", async () => {
    const out = await runStatus([]);
    const joined = out.join("\n");
    expect(joined).toContain("on port 31234");
    expect(joined).not.toContain(`on port ${DEFAULT_PORT}`);
  });

  it("doctor：Gateway 服务详情显示探测后的端口", async () => {
    const out = await runDoctor(["--json"]);
    // doctor 在 JSON 之前可能打印提示行（如 chmod 600 .env），取首个 JSON 对象
    const jsonStart = out.findIndex((line) => line.trimStart().startsWith("{"));
    const payload = JSON.parse(out.slice(jsonStart).join("\n"));
    const gateway = payload.checks.find((c: { name: string }) => c.name === "Gateway service");
    expect(gateway.detail).toBe("Running on port 31234");
  });
});
