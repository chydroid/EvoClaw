/**
 * P1-11（2026-12-24 审计）回归：approvals allowlist remove 恒成功。
 *
 * 服务端 DELETE /api/permission/whitelist 恒返回 200 + {success: removed}，
 * 条目不存在时 success:false。旧 CLI 用 `r.data?.success || r.status === 200`
 * 判定，200 即打印「Removed」→ 删除不存在的条目也谎报成功。只认 success。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Command } from "commander";
import { checkServer } from "../src/utils/api";

const apiRequestMock = vi.fn();
vi.mock("../src/utils/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/api")>();
  return {
    ...actual,
    checkServer: vi.fn().mockResolvedValue(true),
    apiRequest: (...args: unknown[]) => apiRequestMock(...args),
  };
});

import { register } from "../src/commands/approvals";

function buildProgram(): Command {
  const program = new Command();
  program.exitOverride();
  register(program, (c: Command) => c, () => undefined);
  return program;
}

let logs: string[];

beforeEach(() => {
  apiRequestMock.mockReset();
  vi.mocked(checkServer).mockResolvedValue(true);
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
});
afterEach(() => vi.restoreAllMocks());

describe("approvals allowlist remove 如实反映结果（P1-11）", () => {
  it("200 + success:false（条目不存在）→ 不打印 Removed", async () => {
    apiRequestMock.mockResolvedValue({ status: 200, data: { success: false } });
    await buildProgram().parseAsync(["node", "cli", "approvals", "allowlist", "remove", "/some/path"]);
    const out = logs.join("\n");
    expect(out).not.toContain("Removed");
    expect(out).toContain("Could not remove");
  });

  it("200 + success:true → 打印 Removed", async () => {
    apiRequestMock.mockResolvedValue({ status: 200, data: { success: true } });
    await buildProgram().parseAsync(["node", "cli", "approvals", "allowlist", "remove", "/some/path"]);
    expect(logs.join("\n")).toContain("Removed");
  });
});
