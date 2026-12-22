/**
 * C2/C3（2026-12-21 审计）回归：doctor 退出码 + .env 键值读取。
 *
 * C2：doctor 此前从不设置退出码，有 error 级检查失败仍 exit 0，CI 健康门禁
 *     永远判定通过。修复后 errors > 0 → exitCode 1（JSON 路径同样生效）。
 * C3：JWT_SECRET / EvoClaw_PORT 此前只查 process.env，CLI 进程不载入 .env，
 *     .env 已配置时仍报 "Not set" 假阴性。修复后从 .env 解析键值（process.env 优先）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";

// 服务器探测在测试中不可用且非被测对象：mock 为确定性 false，避免连真实端口
vi.mock("../src/utils/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/api")>();
  return { ...actual, checkServer: vi.fn().mockResolvedValue(false) };
});

import { register } from "../src/commands/doctor";

const originalCwd = process.cwd();
const originalJwt = process.env.JWT_SECRET;
const originalPort = process.env.EvoClaw_PORT;

let dir: string;
let logs: string[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-doctor-"));
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  delete process.env.JWT_SECRET;
  delete process.env.EvoClaw_PORT;
});

afterEach(() => {
  process.chdir(originalCwd);
  fs.rmSync(dir, { recursive: true, force: true });
  process.exitCode = undefined;
  if (originalJwt === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalJwt;
  if (originalPort === undefined) delete process.env.EvoClaw_PORT;
  else process.env.EvoClaw_PORT = originalPort;
  // clearAllMocks：保留模块 mock 实现（restoreAllMocks 会清空 checkServer 实现，
  // 后续用例拿到 undefined 走 "server not running" 分支，测试假阴性通过）
  vi.clearAllMocks();
});

/** 在临时工作区执行 doctor（--json 或非 JSON），返回退出码与 JSON 结果 */
async function runDoctor(args: string[], envFile: string): Promise<{ code: number | undefined; json?: Record<string, unknown> }> {
  fs.writeFileSync(path.join(dir, ".env"), envFile);
  process.chdir(dir);
  const program = new Command();
  program.exitOverride();
  register(program, (c) => c, () => {});
  await program.parseAsync(["node", "evoclaw", "doctor", ...args]);
  const jsonLine = logs.find((l) => l.startsWith("{"));
  return { code: process.exitCode, json: jsonLine ? JSON.parse(jsonLine) : undefined };
}

const VALID_ENV = `EvoClaw_PORT=27789\nJWT_SECRET=${"a".repeat(32)}\nEvoClaw_EVOLUTION_ENABLED=true\n`;

/** 补齐 error 级检查项（package.json / node_modules），使误差只来自被测键值 */
function prepareBasicWorkspace(): void {
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: { a: "1.0.0" } }));
  fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true });
}

describe("doctor 退出码（C2）", () => {
  it("JSON 路径：无 error 级失败 → exitCode 0", async () => {
    prepareBasicWorkspace();
    const { code, json } = await runDoctor(["--json"], VALID_ENV);
    expect(code).toBe(0);
    expect(json?.summary).toMatchObject({ errors: 0 });
  });

  it("JSON 路径：JWT_SECRET 缺失（error 级）→ exitCode 1", async () => {
    prepareBasicWorkspace();
    const { code, json } = await runDoctor(["--json"], "EvoClaw_PORT=27789\n");
    expect(code).toBe(1);
    expect(json?.summary).toMatchObject({ errors: 1 });
    const jwt = (json?.checks as Array<{ name: string; ok: boolean }>).find((c) => c.name === "JWT_SECRET");
    expect(jwt?.ok).toBe(false);
  });

  it("非 JSON 路径：有 error 级失败 → exitCode 1 且输出失败提示", async () => {
    const { code } = await runDoctor([], "EvoClaw_PORT=27789\n");
    expect(code).toBe(1);
    expect(logs.some((l) => l.includes("Some checks failed"))).toBe(true);
  });

  it("非 JSON 路径：无 error 级失败 → exitCode 0", async () => {
    // 补齐 error 级项（package.json / node_modules）使 errors 归零
    prepareBasicWorkspace();
    const { code } = await runDoctor([], VALID_ENV);
    expect(code).toBe(0);
  });
});

describe("doctor .env 键值读取（C3）", () => {
  it(".env 配置的 JWT_SECRET 被正确读取（process.env 未设置时）", async () => {
    const { json } = await runDoctor(["--json"], VALID_ENV);
    const jwt = (json?.checks as Array<{ name: string; ok: boolean; detail: string }>).find((c) => c.name === "JWT_SECRET");
    expect(jwt?.ok).toBe(true);
    expect(jwt?.detail).toBe("32 chars");
  });

  it(".env 配置的 EvoClaw_PORT 被正确读取与校验", async () => {
    const { json } = await runDoctor(["--json"], VALID_ENV);
    const port = (json?.checks as Array<{ name: string; ok: boolean; detail: string }>).find((c) => c.name === "EvoClaw_PORT");
    expect(port?.ok).toBe(true);
    expect(port?.detail).toBe("27789");
  });

  it(".env 的非法端口值报不通过", async () => {
    const { json } = await runDoctor(["--json"], `EvoClaw_PORT=abc\nJWT_SECRET=${"a".repeat(32)}\n`);
    const port = (json?.checks as Array<{ name: string; ok: boolean; detail: string }>).find((c) => c.name === "EvoClaw_PORT");
    expect(port?.ok).toBe(false);
    expect(port?.detail).toBe("abc");
  });

  it("process.env 优先于 .env（已导出的短密钥仍判不通过）", async () => {
    process.env.JWT_SECRET = "short";
    const { json } = await runDoctor(["--json"], VALID_ENV);
    const jwt = (json?.checks as Array<{ name: string; ok: boolean }>).find((c) => c.name === "JWT_SECRET");
    expect(jwt?.ok).toBe(false);
  });

  it("引号包裹的 .env 值按值解析", async () => {
    const quotedEnv = 'EvoClaw_PORT="27790"\nJWT_SECRET="' + "b".repeat(16) + '"\n';
    const { json } = await runDoctor(["--json"], quotedEnv);
    const port = (json?.checks as Array<{ name: string; ok: boolean; detail: string }>).find((c) => c.name === "EvoClaw_PORT");
    const jwt = (json?.checks as Array<{ name: string; ok: boolean }>).find((c) => c.name === "JWT_SECRET");
    expect(port?.ok).toBe(true);
    expect(port?.detail).toBe("27790");
    expect(jwt?.ok).toBe(true);
  });
});
