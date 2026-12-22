/**
 * C4/C5（2026-12-21 审计）回归：mcp serve 端口构造 + config unset 真实删除。
 *
 * C4：mcp serve 此前用 `process.env.EvoClaw_PORT || "27788"` 绕过 .env 端口；
 *     修复后走 detectPort()（环境变量 → .env → 27788）。
 * C5：config unset 此前仅打印假成功、无任何 API 动作；修复后与 set 同构：
 *     GET 段 → 删除键 → PUT 回写，未知根/插件条目给诚实提示。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { Command } from "commander";

const { store, calls } = vi.hoisted(() => ({
  store: {} as Record<string, Record<string, unknown>>,
  calls: [] as Array<{ method: string; path: string; body?: unknown }>,
}));

vi.mock("../src/utils/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/api")>();
  return {
    ...actual,
    checkServer: vi.fn().mockResolvedValue(true),
    serverRequired: vi.fn(),
    detectPort: vi.fn().mockReturnValue(27788),
    apiRequest: vi.fn(async (method: string, p: string, body?: unknown) => {
      calls.push({ method, path: p, body });
      if (method === "GET") return { status: 200, data: store[p] };
      if (method === "PUT") { store[p] = body as Record<string, unknown>; return { status: 200, data: store[p] }; }
      return { status: 200, data: {} };
    }),
  };
});

import { register as registerConfig } from "../src/commands/config";
import { mcpGatewayUrl } from "../src/commands/mcp";
import { detectPort } from "../src/utils/api";

let logs: string[];

beforeEach(() => {
  Object.keys(store).forEach((k) => delete store[k]);
  store["/api/config/llm"] = { defaultModel: "gpt-4o", defaultProvider: "openai" };
  store["/api/config/channels"] = { wechat: { enabled: true, token: "t" } };
  calls.length = 0;
  logs = [];
  vi.mocked(detectPort).mockReturnValue(27788);
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
});

afterEach(() => {
  // clearAllMocks：只清调用记录，保留模块 mock 的实现（restoreAllMocks 会把
  // checkServer/apiRequest 的实现清空，后续用例拿到 undefined 全部假阴性）
  vi.clearAllMocks();
});

function buildConfigProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerConfig(program, (c) => c, () => {});
  return program;
}

async function runUnset(key: string): Promise<void> {
  const program = buildConfigProgram();
  await program.parseAsync(["node", "evoclaw", "config", "unset", key]);
}

describe("mcp serve 网关 URL（C4）", () => {
  it("URL 由 detectPort() 构造（.env 端口生效，不再绕过）", () => {
    vi.mocked(detectPort).mockReturnValue(27799);
    expect(mcpGatewayUrl()).toBe("http://localhost:27799");
  });

  it("serve 动作使用 mcpGatewayUrl() 而非裸 process.env.EvoClaw_PORT（源码级接线）", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "..", "src", "commands", "mcp.ts"), "utf-8");
    // 断言只看代码行，注释里的说明文字不参与（注释引用了旧写法）
    const code = src.split("\n").filter((l) => !/^\s*(\/\/|\*)/.test(l)).join("\n");
    expect(code).toContain("env.EVOCLAW_GATEWAY_URL = mcpGatewayUrl();");
    expect(code).not.toMatch(/process\.env\.EvoClaw_PORT\s*\|\|\s*"27788"/);
  });
});

/** 去掉 ANSI 颜色码（输出里 key 被 c("cyan", ...) 包裹） */
function plain(s: string): string {
  return s.replace(/\[[0-9;]*m/g, "");
}

describe("config unset（C5）", () => {
  it("unset llm.defaultModel：GET → 删除键 → PUT 回写", async () => {
    await runUnset("llm.defaultModel");
    expect(store["/api/config/llm"]).toEqual({ defaultProvider: "openai" });
    const put = calls.find((c) => c.method === "PUT");
    expect(put?.path).toBe("/api/config/llm");
    expect(logs.some((l) => plain(l).includes("Unset llm.defaultModel"))).toBe(true);
  });

  it("unset 嵌套键 channels.wechat.enabled 沿点路径删除", async () => {
    await runUnset("channels.wechat.enabled");
    expect(store["/api/config/channels"]).toEqual({ wechat: { token: "t" } });
  });

  it("键不存在：如实提示且不发 PUT", async () => {
    await runUnset("llm.nope");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    expect(logs.some((l) => l.includes("not present"))).toBe(true);
  });

  it("未知根：诚实提示且不发请求", async () => {
    await runUnset("foo.bar");
    expect(calls).toHaveLength(0);
    expect(logs.some((l) => l.includes("Unknown config root"))).toBe(true);
  });

  it("插件条目：不猜测动作，提示改用 config set", async () => {
    await runUnset("plugins.entries.demo");
    expect(calls).toHaveLength(0);
    expect(logs.some((l) => l.includes("不支持插件条目"))).toBe(true);
  });

  it("整段 unset（无点路径）：段内无该键时如实提示，不整段清除", async () => {
    // 与 set 的点路径语义同构：首段即已 GET 的段，unset llm 是在 llm 段内找键
    // "llm"；段内不存在 → 不猜测整段清除（避免误删整个配置段）
    await runUnset("llm");
    expect(store["/api/config/llm"]).toEqual({ defaultModel: "gpt-4o", defaultProvider: "openai" });
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    expect(logs.some((l) => plain(l).includes("not present"))).toBe(true);
  });
});
