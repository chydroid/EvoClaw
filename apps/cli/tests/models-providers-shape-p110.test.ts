/**
 * P1-10（2026-12-24 审计）回归：`models list/scan/status` 对 providers 迭代
 * `p.models` 必崩。
 *
 * /api/system/providers 实际返回 { name, provider, model, status, ... }，
 * 没有 models 数组。旧 CLI 直接 `for (const m of p.models)` → TypeError，
 * 命令崩溃。修复后归一化条目，缺失字段不崩、正常展示。
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import * as http from "http";
import { Command } from "commander";
import { checkServer } from "../src/utils/api";

// checkServer 在测试里不可用：mock 为 true，直连我们起的假网关
vi.mock("../src/utils/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/api")>();
  return { ...actual, checkServer: vi.fn().mockResolvedValue(true) };
});

import { setPort } from "../src/utils/api";
import { register } from "../src/commands/models";

/** 起一个假网关：返回真实形状的 /api/system/providers 与空的 /api/config/llm */
async function fakeGateway(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const url = req.url || "";
    res.writeHead(200, { "Content-Type": "application/json" });
    if (url.startsWith("/api/system/providers")) {
      res.end(JSON.stringify([
        { name: "OpenAI", provider: "openai", model: "gpt-4o", status: "active", successCount: 1, failureCount: 0 },
        { name: "Anthropic", provider: "anthropic", model: "claude-x", status: "inactive" },
      ]));
      return;
    }
    res.end(JSON.stringify({ providers: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as { port: number }).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function buildProgram(): Command {
  const program = new Command();
  program.exitOverride();
  register(program, (c: Command) => c, () => undefined);
  return program;
}

beforeEach(() => {
  // restoreAllMocks 会清掉 checkServer 的 resolved 值，每例重新钉 true
  vi.mocked(checkServer).mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  setPort(27788);
});

describe("CLI models list/scan/status 对真实 providers 形状不崩溃（P1-10）", () => {
  it("models list 正常输出，不抛 TypeError", async () => {
    const gw = await fakeGateway();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
    try {
      setPort(gw.port);
      await buildProgram().parseAsync(["node", "cli", "models", "list"]);
      const out = logs.join("\n");
      expect(out).toContain("OpenAI");
      expect(out).toContain("gpt-4o");
      expect(out).not.toContain("Failed to list models");
    } finally {
      await gw.close();
    }
  });

  it("models scan 正常输出，不抛 TypeError", async () => {
    const gw = await fakeGateway();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
    try {
      setPort(gw.port);
      await buildProgram().parseAsync(["node", "cli", "models", "scan"]);
      const out = logs.join("\n");
      expect(out).toContain("OpenAI");
      expect(out).not.toContain("Failed to scan");
    } finally {
      await gw.close();
    }
  });

  it("models status 正常输出，不抛 TypeError", async () => {
    const gw = await fakeGateway();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
    try {
      setPort(gw.port);
      await buildProgram().parseAsync(["node", "cli", "models", "status"]);
      const out = logs.join("\n");
      expect(out).toContain("OpenAI");
      expect(out).not.toContain("Failed to get status");
    } finally {
      await gw.close();
    }
  });
});
