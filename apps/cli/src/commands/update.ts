/**
 * evoclaw update — 基于 Hermes / OpenClaw 的 source-update 闭环。
 *
 * 所有状态判定与写盘集中在 @evoclaw/infrastructure 的 SourceUpdater；
 * 本文件只负责 CLI 呈现与交互闸门。检测到更新只提示，绝不静默安装。
 */
import { Command } from "commander";
import * as path from "node:path";
import { SourceUpdater, channelToBranch } from "@evoclaw/infrastructure";
import type { SourceUpdateStatus, UpdateChannel, UpdateReceipt } from "@evoclaw/infrastructure";
import { c, ICONS, section } from "../utils/colors";
import { VERSION } from "../utils/api";

const CHANNELS: UpdateChannel[] = ["stable", "beta", "dev"];

function resolveRoot(): string {
  // apps/cli/dist/commands/update.js → 仓库根（与 utils/api.ts 的 VERSION 查找一致）
  const fromDist = path.resolve(__dirname, "../../../..");
  return process.env.EVOCLAW_ROOT || fromDist;
}

function makeUpdater(channel: UpdateChannel): SourceUpdater {
  return new SourceUpdater({ rootDir: resolveRoot(), channel });
}

function statusLine(status: SourceUpdateStatus): string[] {
  const lines: string[] = [];
  lines.push(`  ${ICONS.arrow()} Channel:       ${c("cyan", status.channel)} (branch: ${status.branch})`);
  lines.push(`  ${ICONS.arrow()} Current:       v${VERSION}`);
  if (status.currentSha) lines.push(`  ${ICONS.arrow()} HEAD:          ${status.currentSha.slice(0, 8)}${status.currentTag ? ` (${status.currentTag})` : ""}`);
  if (status.remoteSha) lines.push(`  ${ICONS.arrow()} Remote:        ${status.remoteSha.slice(0, 8)}`);
  lines.push(`  ${ICONS.arrow()} Worktree:      ${status.dirty ? c("yellow", "dirty（有未提交改动）") : c("green", "clean")}`);
  if (status.ahead) lines.push(`  ${ICONS.arrow()} Ahead:         ${c("yellow", String(status.ahead))}`);
  if (status.behind) lines.push(`  ${ICONS.arrow()} Behind:        ${c("yellow", String(status.behind))}`);
  if (status.error) {
    lines.push(`  ${ICONS.warn()} ${status.error}`);
    return lines;
  }
  if (status.dirty) {
    lines.push(`  ${ICONS.warn()} 工作区不干净：更新被拒绝，请先提交或 stash`);
  } else if (status.ahead > 0) {
    lines.push(`  ${ICONS.warn()} 本地领先远端：请先 git push；不会覆盖本地提交`);
  } else if (status.updateAvailable) {
    lines.push(`  ${ICONS.warn()} ${c("yellow", "有新版本可用")} — 运行 evoclaw update --yes 应用`);
  } else {
    lines.push(`  ${ICONS.ok()} ${c("green", "已是最新")}`);
  }
  return lines;
}

function printReceipt(receipt: UpdateReceipt): void {
  console.log(section("Update Receipt"));
  console.log(`  ${ICONS.arrow()} Attempt:  ${receipt.attemptId}`);
  console.log(`  ${ICONS.arrow()} Status:   ${receipt.status}`);
  if (receipt.fromSha && receipt.toSha) {
    console.log(`  ${ICONS.arrow()} Commit:   ${receipt.fromSha.slice(0, 8)} → ${receipt.toSha.slice(0, 8)}`);
  }
  for (const s of receipt.stages) {
    const mark = s.ok ? ICONS.ok() : ICONS.error();
    const color = s.ok ? "green" : "yellow";
    console.log(c(color, `  ${mark} ${s.stage}${s.detail ? `: ${s.detail}` : ""}`));
  }
  if (receipt.error) console.log(c("red", `  ${ICONS.error()} ${receipt.error}`));
}

export function register(program: Command, _shared: (c: Command) => Command, _apply: (o: Record<string, unknown>) => void): void {
  program
    .command("update [action]")
    .description("Check for and apply updates (git source checkout)")
    .option("--check", "Only check for updates, do not apply")
    .option("--channel <name>", "Update channel (stable, beta, dev)", "stable")
    .option("--yes", "Skip confirmation prompts")
    .option("--no-restart", "Do not print restart instructions after update")
    .option("--json", "Print machine-readable JSON result")
    .option("--force", "Allow re-running install/build even when already up to date")
    .action(async (action: string | undefined, opts: Record<string, unknown>) => {
      const requestedChannel = String(opts.channel);
      if (!CHANNELS.includes(requestedChannel as UpdateChannel)) {
        // ★ C8（2026-12-21 审计）：非法 channel 此前静默回退 stable，
        // 用户误以为在按指定通道更新。改显式警告后再回退。
        console.log(c("yellow", `⚠ 非法更新通道 "${requestedChannel}"（可选：${CHANNELS.join(", ")}）；回退至 stable`));
      }
      const channel = (CHANNELS.includes(requestedChannel as UpdateChannel)
        ? requestedChannel
        : "stable") as UpdateChannel;
      const updater = makeUpdater(channel);

      if (action && !["status", "receipt", "rollback"].includes(action)) {
        // ★ C8（2026-12-21 审计）：未知子命令此前仅红字后返回，进程退出码
        // 仍为 0，脚本/CI 误判调用成功。置退出码 1。
        console.log(c("red", `未知 update 子命令：${action}（status / receipt / rollback）`));
        process.exitCode = 1;
        return;
      }

      if (action === "receipt") {
        const last = updater.readLastReceipt();
        if (!last) { console.log(c("yellow", "暂无更新回执")); return; }
        if (opts.json) { console.log(JSON.stringify(last, null, 2)); return; }
        printReceipt(last);
        return;
      }

      if (action === "rollback") {
        if (!opts.yes) {
          console.log(c("yellow", "回滚会把源码恢复到上一次成功更新的起点；请显式加 --yes 确认"));
          return;
        }
        const result = await updater.rollback();
        if (opts.json) { console.log(JSON.stringify(result, null, 2)); return; }
        printReceipt(result);
        if (result.status === "rolled_back") console.log(c("cyan", "源码已回滚；请重启服务后验证"));
        return;
      }

      if (action === "status" || opts.check) {
        const status = await updater.check();
        if (opts.json) { console.log(JSON.stringify(status, null, 2)); return; }
        console.log(section("Update Status"));
        for (const line of statusLine(status)) console.log(line);
        if (status.lastReceipt) {
          console.log(`  ${ICONS.arrow()} Last attempt: ${status.lastReceipt.status} (${status.lastReceipt.attemptId})`);
        }
        return;
      }

      // ★ F19：--json 模式禁止打印人类可读横幅/状态，否则脚本 JSON.parse 失败
      if (!opts.json) {
        console.log(section("EvoClaw Update"));
      }
      const status = await updater.check();
      if (opts.json) {
        // 前置门不满足时也输出结构化 JSON，保证 --json 契约始终可解析
        if (status.error || status.dirty || status.ahead > 0) {
          console.log(JSON.stringify({ status: "blocked", reason: status.error ?? (status.dirty ? "dirty" : "ahead"), ...status }, null, 2));
          return;
        }
      } else {
        for (const line of statusLine(status)) console.log(line);
      }
      if (status.error || status.dirty || status.ahead > 0) return;

      // ★ F19：--force 只透传给 updater.apply（跳过"已是最新"），不绕过 --yes 确认门
      if (!opts.yes) {
        if (opts.json) console.log(JSON.stringify({ status: "needs_confirmation", message: "应用更新请加 --yes（不静默安装）" }, null, 2));
        else console.log(c("yellow", "  --check 仅预览；应用更新请加 --yes（不静默安装）"));
        return;
      }

      const receipt = await updater.apply({
        initiatedBy: "cli",
        skipBuild: false,
        force: Boolean(opts.force),
      });
      if (opts.json) { console.log(JSON.stringify(receipt, null, 2)); return; }
      printReceipt(receipt);
      if (receipt.status === "ok") {
        if (opts.restart === false) console.log(c("cyan", "  已跳过重启提示（--no-restart）"));
        else console.log(c("cyan", `  更新完成。请重启服务：evoclaw.sh restart 或 ./evoclaw.sh restart（通道 ${channel} → ${channelToBranch(channel)}）`));
      }
    });
}
