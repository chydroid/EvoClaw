import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * ★ T1（2026-12-24 审计）：`pnpm test` 包装器在测试失败时也必须返回非零退出码。
 * 旧实现 `process.exit(vitest ? 0 : 1)` 把 startVitest 写入 process.exitCode=1 覆盖成 0，
 * 导致本地与 CI 红灯全部按绿放行。
 */
const runnerPath = path.resolve(__dirname, "vitest-runner.mjs");

function runOnCase(testBody: string): { status: number | null; output: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-vr-test-"));
  try {
    fs.writeFileSync(path.join(dir, "case.test.ts"), testBody);
    const res = spawnSync(process.execPath, [runnerPath, "--root", dir], {
      encoding: "utf-8",
      timeout: 60_000,
      env: { ...process.env, EVOCLAW_TEST_TMPDIR: dir },
    });
    return { status: res.status, output: `${res.stdout}\n${res.stderr}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("scripts/vitest-runner.mjs 退出码传播（T1 回归）", () => {
  it("测试失败时退出码非 0", () => {
    const { status, output } = runOnCase(
      'import { it, expect } from "vitest";\nit("fail", () => { expect(1).toBe(2); });\n',
    );
    expect(output).toContain("1 failed");
    expect(status).toBe(1);
  }, 90_000);

  it("测试通过时退出码为 0", () => {
    const { status } = runOnCase(
      'import { it, expect } from "vitest";\nit("pass", () => { expect(1).toBe(1); });\n',
    );
    expect(status).toBe(0);
  }, 90_000);
});
