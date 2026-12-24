/**
 * P1-7（2026-12-24 审计）回归：CLI `--no-color` 无效。
 *
 * commander 对 `--no-color` 生成的是 `opts.color === false`（选项名去掉 no-
 * 前缀，取反布尔），而 applySharedOptions 此前读 `opts.noColor`（恒 undefined），
 * 导致 `EvoClaw <cmd> --no-color` 仍输出 ANSI 颜色。
 *
 * 本测试直接驱动 commander 解析 `--no-color` 并断言 applySharedOptions 关闭颜色。
 */
import { describe, it, expect, afterEach } from "vitest";
import { Command } from "commander";
import { applySharedOptions } from "../src/utils/shared-options";
import { isColorEnabled, setColorEnabled } from "../src/utils/colors";

afterEach(() => setColorEnabled(true));

function parseFlags(args: string[]): Record<string, unknown> {
  const p = new Command();
  p.exitOverride();
  p.option("--no-color").option("--dev");
  p.parse(["node", "cli", ...args]);
  return p.opts();
}

describe("CLI --no-color（P1-7）", () => {
  it("commander 把 --no-color 解析为 opts.color === false", () => {
    const opts = parseFlags(["--no-color"]);
    expect(opts.color).toBe(false);
    // noColor 键并不存在（确认根因）
    expect(opts.noColor).toBeUndefined();
  });

  it("--no-color 经 applySharedOptions 真正关闭颜色", () => {
    setColorEnabled(true);
    applySharedOptions(parseFlags(["--no-color"]));
    expect(isColorEnabled()).toBe(false);
  });

  it("未传 --no-color 时保持颜色开启", () => {
    setColorEnabled(true);
    applySharedOptions(parseFlags([]));
    expect(isColorEnabled()).toBe(true);
  });
});
