// computer-use-native-screenshot.test.ts — Linux 原生截图路径回归
//
// 历史缺陷：native-backend 用 `scrot -z -` 写 /dev/stdout，在 execFileSync
// 的 pipe fd 上重开失败（ENXIO: No such device or address），shell 管道却正常。
// 修复：写临时文件 → 读取 → 清理。本测试直接驱动真实 scrot（若环境有），
// 断言返回 PNG 字节且临时目录已清理。

import { describe, it, expect } from "vitest";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { NativeComputerBackend } from "../src/tools/computer-use/native-backend";

function commandExists(cmd: string): boolean {
  try {
    execFileSync("which", [cmd], { stdio: "pipe", timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

const canTestLinux =
  process.platform === "linux" &&
  !!process.env.DISPLAY &&
  commandExists("xdotool") &&
  commandExists("scrot");

describe.skipIf(!canTestLinux)("NativeComputerBackend Linux 截图", () => {
  it("返回合法 PNG 且不留下临时目录", async () => {
    const backend = new NativeComputerBackend();
    expect(backend.isAvailable()).toBe(true);
    const before = readdirSync(tmpdir()).filter((n) => n.startsWith("evoclaw-shot-"));
    const buf = await backend.screenshot();
    expect(buf.length).toBeGreaterThan(100);
    expect(buf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const after = readdirSync(tmpdir()).filter((n) => n.startsWith("evoclaw-shot-"));
    expect(after).toEqual(before);
  });
});
