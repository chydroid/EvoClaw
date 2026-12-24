/**
 * CLI 共享全局标志（--no-color / --dev / --profile / --log-level）。
 *
 * 从 index.ts 抽出为独立模块：便于单元测试直接驱动，无需加载整个 CLI
 * bootstrap（那会 require 全部命令模块、产生噪声）。
 */
import type { Command } from "commander";
import * as path from "path";
import * as fs from "fs";
import { DEFAULT_PORT, DEV_PORT, setPort } from "./api";
import { setColorEnabled, c } from "./colors";
import { setLogLevel, getValidLevels } from "./logger";

/** 挂载全局标志到命令（含根 program 与各子命令）。 */
export function sharedFlags(cmd: Command): Command {
  return cmd
    .option("--no-color", "Disable colored output")
    .option("--dev", "Use development port and config")
    .option("--profile <name>", "Run under a named profile", (v) => v.replace(/[^a-zA-Z0-9_-]/g, ""))
    .option("--log-level <level>", `Set log level (${getValidLevels().join("|")})`, "info");
}

/**
 * 在命令 action 前应用全局标志。
 *
 * ★ 2026-12-24 审计修复（P1-7）：commander 对 `--no-color` 生成的是
 *   `opts.color === false`（而非 `opts.noColor`），此前只读 noColor 恒
 *   undefined，`--no-color` 完全无效。两处兼容（旧调用方显式传 noColor 仍生效）。
 */
export function applySharedOptions(opts: Record<string, unknown>): void {
  if (opts.color === false || opts.noColor) setColorEnabled(false);
  if (opts.logLevel && !setLogLevel(String(opts.logLevel))) {
    process.stderr.write(c("yellow", `⚠ Invalid log level "${opts.logLevel}". Expected: ${getValidLevels().join(", ")}\n`));
  }
  if (opts.dev) {
    process.env.EvoClaw_DEV = "1";
    setPort(DEV_PORT);
    const baseDir = path.join(process.cwd(), ".evoclaw-dev");
    if (!fs.existsSync(baseDir)) fs.mkdirSync(baseDir, { recursive: true });
  }
  if (opts.profile) {
    const profileName = String(opts.profile);
    if (profileName) {
      process.env.EvoClaw_PROFILE = profileName;
      if (!opts.dev) setPort(DEFAULT_PORT);
      const baseDir = path.join(process.cwd(), `.evoclaw-${profileName}`);
      if (!fs.existsSync(baseDir)) fs.mkdirSync(baseDir, { recursive: true });
    }
  }
}
