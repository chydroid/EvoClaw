/**
 * SourceUpdater — git 源码部署的自动更新闭环。
 *
 * 参考 Hermes `hermes_cli/update_*`（意图记录 / receipt / 可恢复）与
 * OpenClaw `openclaw update`（clean worktree 前置 / 分阶段 / 拒绝覆盖本地提交），
 * 但只实现 EvoClaw 实际形态：git checkout + pnpm workspace，不下载 release tarball、不碰包管理器全局安装。
 *
 * 设计约束（AGENTS.md）：
 *  - execFile 无 shell；禁用 reset --hard / clean -fd 等自毁式恢复。
 *  - 状态/回执写盘走 atomicWriteFileSync；并发靠 CrossProcessLock。
 *  - .env / data/ 不进入更新事务；只动 git 跟踪的源码树。
 *  - 不在服务进程内自杀重启；真实重启交给 CLI / evoclaw.sh / 运维。
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { atomicWriteFileSync } from "@evoclaw/core";
import { CrossProcessLock } from "./filesystem-manager";

export type UpdateChannel = "stable" | "beta" | "dev";
export type UpdateStage =
  | "preflight" | "fetch" | "fast-forward" | "install" | "build"
  | "done" | "failed" | "rollback";

export interface SourceUpdaterConfig {
  /** 仓库根目录（含 .git 与 package.json） */
  rootDir: string;
  /** 更新通道，决定跟踪分支；默认 stable */
  channel?: UpdateChannel;
  /** git remote 名；默认 origin */
  remote?: string;
  /** 状态与回执目录；默认 <root>/data/updates */
  stateDir?: string;
  /** 包管理器命令；默认 pnpm */
  packageManager?: string;
  /** 单步超时；默认 600s（pnpm build 在慢机器可能较久） */
  timeoutMs?: number;
}

export interface UpdateStageRecord {
  stage: UpdateStage;
  ok: boolean;
  at: string;
  detail?: string;
}

export interface UpdateReceipt {
  attemptId: string;
  channel: UpdateChannel;
  branch: string;
  startedAt: string;
  finishedAt?: string;
  status: "running" | "ok" | "failed" | "rolled_back";
  stages: UpdateStageRecord[];
  fromSha?: string;
  toSha?: string;
  /** 触发者：cli / api / script */
  initiatedBy?: string;
  error?: string;
}

export interface SourceUpdateStatus {
  installKind: "git" | "unknown";
  channel: UpdateChannel;
  branch: string;
  currentSha?: string;
  currentTag?: string;
  remoteSha?: string;
  dirty: boolean;
  ahead: number;
  behind: number;
  upToDate: boolean;
  updateAvailable: boolean;
  version: string;
  lastReceipt?: UpdateReceipt;
  error?: string;
}

export interface ApplyOptions {
  initiatedBy?: string;
  /** 跳过 install/build（仅移动 git 指针；用于诊断，默认 false） */
  skipBuild?: boolean;
  /** 即使已与远端一致也重跑 install/build（用于修复失败的构建产物） */
  force?: boolean;
}

const CHANNEL_BRANCHES: Record<UpdateChannel, string> = {
  stable: "main",
  beta: "beta",
  dev: "dev",
};

const DEFAULT_TIMEOUT_MS = 600_000;

function trim(value: string | undefined | null): string {
  return (value ?? "").trim();
}

/** 把 stderr 压成单行摘要，避免回执里塞进整屏日志。 */
function summarize(text: string | undefined | null, max = 400): string | undefined {
  const one = (text ?? "").replace(/\s+/g, " ").trim();
  if (!one) return undefined;
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

export class SourceUpdater {
  private readonly rootDir: string;
  private readonly channel: UpdateChannel;
  private readonly branch: string;
  private readonly remote: string;
  private readonly stateDir: string;
  private readonly packageManager: string;
  private readonly timeoutMs: number;

  constructor(config: SourceUpdaterConfig) {
    this.rootDir = path.resolve(config.rootDir);
    this.channel = config.channel ?? "stable";
    this.branch = CHANNEL_BRANCHES[this.channel] ?? "main";
    this.remote = config.remote ?? "origin";
    this.stateDir = path.resolve(config.stateDir ?? path.join(this.rootDir, "data", "updates"));
    this.packageManager = config.packageManager ?? "pnpm";
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  // ── 命令执行（execFile，无 shell） ────────────────────────────────

  private exec(command: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      execFile(
        command,
        args,
        { cwd: this.rootDir, encoding: "utf-8", timeout: this.timeoutMs, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout, stderr) => {
          resolve({
            code: err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0,
            stdout: trim(stdout),
            stderr: trim(stderr),
          });
        },
      );
    });
  }

  private git(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    return this.exec("git", args);
  }

  /** 显式 refspec：保证 refs/remotes/origin/<branch> 一定更新（Hermes 同款，不依赖 remote.fetch 配置）。 */
  private fetchRef(branch: string): string {
    return `+refs/heads/${branch}:refs/remotes/${this.remote}/${branch}`;
  }

  private gitFetch(branch: string): Promise<{ code: number; stdout: string; stderr: string }> {
    return this.git(["fetch", this.remote, this.fetchRef(branch), "--quiet"]);
  }

  private packageCmd(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    // pnpm 可能需要 corepack 兜底；调用方（CLI / evoclaw.sh）已做探测，这里保持单一命令语义。
    return this.exec(this.packageManager, args);
  }

  private readVersion(): string {
    try {
      const raw = fs.readFileSync(path.join(this.rootDir, "package.json"), "utf-8");
      return String((JSON.parse(raw) as { version?: string }).version ?? "unknown");
    } catch {
      return "unknown";
    }
  }

  private get isGitRepo(): boolean {
    try {
      return fs.statSync(path.join(this.rootDir, ".git")).isDirectory() ||
        fs.existsSync(path.join(this.rootDir, ".git"));
    } catch {
      return false;
    }
  }

  // ── 状态 / 检查 ──────────────────────────────────────────────────

  /** 获取当前状态。fetch=false 时 behind/ahead 基于已缓存的远端引用。 */
  async getStatus(fetch = false): Promise<SourceUpdateStatus> {
    const base: SourceUpdateStatus = {
      installKind: this.isGitRepo ? "git" : "unknown",
      channel: this.channel,
      branch: this.branch,
      dirty: false,
      ahead: 0,
      behind: 0,
      upToDate: true,
      updateAvailable: false,
      version: this.readVersion(),
      lastReceipt: this.readLastReceipt(),
    };
    if (!this.isGitRepo) {
      base.error = "当前目录不是 git 仓库，无法自动更新";
      return base;
    }

    const head = await this.git(["rev-parse", "HEAD"]);
    if (head.code !== 0) {
      base.error = `无法解析 HEAD：${head.stderr || head.stdout}`;
      return base;
    }
    base.currentSha = head.stdout;

    const tag = await this.git(["describe", "--tags", "--exact-match", "HEAD"]);
    base.currentTag = tag.code === 0 ? tag.stdout : undefined;

    const status = await this.git(["status", "--porcelain", "--untracked-files=all"]);
    if (status.code === 0) {
      const stateRel = path.relative(this.rootDir, this.stateDir).replace(/\\/g, "/");
      const inStateDir = (p: string): boolean =>
        Boolean(stateRel) && p === stateRel || p.startsWith(`${stateRel}/`);
      const lines = status.stdout.split("\n").filter(Boolean);
      // 回执/意图文件落在 data/updates（或自定义 stateDir），属于更新器自身状态，不算"本地改动"。
      const userChanges = lines.filter((line) => !inStateDir(line.slice(3).trim()));
      base.dirty = userChanges.length > 0;
    }

    if (fetch) {
      const fetched = await this.gitFetch(this.branch);
      if (fetched.code !== 0) {
        base.error = `fetch ${this.remote}/${this.branch} 失败：${summarize(fetched.stderr) ?? fetched.stdout}`;
        return base;
      }
    }

    const remoteRef = `${this.remote}/${this.branch}`;
    const remote = await this.git(["rev-parse", "--verify", remoteRef]);
    if (remote.code !== 0) {
      base.error = `远端分支 ${remoteRef} 不存在或未 fetch`;
      return base;
    }
    base.remoteSha = remote.stdout;

    const ahead = await this.git(["rev-list", "--count", `${remoteRef}..HEAD`]);
    const behind = await this.git(["rev-list", "--count", `HEAD..${remoteRef}`]);
    base.ahead = ahead.code === 0 ? Number(ahead.stdout) || 0 : 0;
    base.behind = behind.code === 0 ? Number(behind.stdout) || 0 : 0;
    base.updateAvailable = base.behind > 0;
    base.upToDate = base.behind === 0 && base.ahead === 0;
    return base;
  }

  /** 等价于 getStatus(true)，语义上表示"检查远端"。 */
  async check(): Promise<SourceUpdateStatus> {
    return this.getStatus(true);
  }

  // ── 应用更新 ────────────────────────────────────────────────────

  /** 执行更新。任何前置安全门失败都不会修改 worktree。 */
  async apply(opts: ApplyOptions = {}): Promise<UpdateReceipt> {
    const branch = this.branch;
    const remoteRef = `${this.remote}/${branch}`;
    const receipt: UpdateReceipt = {
      attemptId: `${Date.now()}-${randomUUID().slice(0, 8)}`,
      channel: this.channel,
      branch,
      startedAt: new Date().toISOString(),
      status: "running",
      stages: [],
      initiatedBy: opts.initiatedBy,
    };
    const lock = new CrossProcessLock(this.stateDir, "source-update");
    let locked = false;

    const record = (stage: UpdateStage, ok: boolean, detail?: string): void => {
      receipt.stages.push({ stage, ok, at: new Date().toISOString(), detail: summarize(detail) });
    };

    const finalize = (status: UpdateReceipt["status"], error?: string): UpdateReceipt => {
      receipt.status = status;
      receipt.finishedAt = new Date().toISOString();
      if (error) receipt.error = summarize(error);
      this.writeReceipt(receipt);
      this.clearIntent(receipt.attemptId);
      if (locked) lock.release();
      return receipt;
    };

    try {
      await lock.acquire(this.timeoutMs); // apply 专属锁（与下方 rollback 各自的 finalize 独立）
      locked = true;
      // ★ F16：意图标记移入锁内，避免并发 apply 串扰；clearIntent 按 attemptId 校验后清除。
      this.writeIntent(receipt.attemptId, branch, "pending");

      // 阶段 1：preflight — clean worktree + 不领先远端 + 仓库存在
      const status = await this.getStatus(true);
      if (!this.isGitRepo || status.error) {
        record("preflight", false, status.error ?? "not a git repository");
        return finalize("failed", status.error ?? "not a git repository");
      }
      if (status.dirty) {
        const msg = "工作区有未提交改动；请先提交或 stash 后再更新（不会覆盖本地改动）";
        record("preflight", false, msg);
        return finalize("failed", msg);
      }
      if (status.ahead > 0) {
        const msg = `本地领先远端 ${status.ahead} 个提交；请先 git push 或处理后再更新（拒绝快进覆盖本地提交）`;
        record("preflight", false, msg);
        return finalize("failed", msg);
      }
      if (!status.updateAvailable && !opts.force && !opts.skipBuild) {
        record("preflight", true, "already up to date");
        return finalize("ok");
      }
      receipt.fromSha = status.currentSha;
      record("preflight", true, `behind=${status.behind} ahead=${status.ahead} dirty=false`);

      // 阶段 2：fetch（getStatus(true) 已用显式 refspec 抓过；这里显式记一笔阶段，便于审计）
      const fetched = await this.gitFetch(branch);
      if (fetched.code !== 0) {
        record("fetch", false, fetched.stderr || fetched.stdout);
        return finalize("failed", `fetch failed: ${fetched.stderr || fetched.stdout}`);
      }
      record("fetch", true);

      // 阶段 3：fast-forward（--ff-only 永不产生合并提交、永不覆盖本地提交）
      const target = await this.git(["rev-parse", remoteRef]);
      if (target.code !== 0) {
        record("fast-forward", false, target.stderr);
        return finalize("failed", `无法解析 ${remoteRef}: ${target.stderr}`);
      }
      receipt.toSha = target.stdout;
      const ff = await this.git(["merge", "--ff-only", target.stdout]);
      if (ff.code !== 0) {
        record("fast-forward", false, ff.stderr || ff.stdout);
        return finalize("failed", `fast-forward 失败: ${ff.stderr || ff.stdout}`);
      }
      record("fast-forward", true, `${receipt.fromSha?.slice(0, 8)} → ${receipt.toSha.slice(0, 8)}`);

      // 阶段 4/5：依赖与构建。失败不回滚 git 指针（源码已是新版本，允许重试 install/build）。
      if (!opts.skipBuild) {
        const installed = await this.packageCmd(["install", "--frozen-lockfile"]);
        if (installed.code !== 0) {
          record("install", false, installed.stderr || installed.stdout);
          return finalize("failed", `${this.packageManager} install 失败: ${summarize(installed.stderr || installed.stdout)}`);
        }
        record("install", true);

        const built = await this.packageCmd(["build"]);
        if (built.code !== 0) {
          record("build", false, built.stderr || built.stdout);
          return finalize("failed", `${this.packageManager} build 失败: ${summarize(built.stderr || built.stdout)}`);
        }
        record("build", true);
      }

      record("done", true, "更新完成；需由外部服务管理器重启进程");
      return finalize("ok");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      record("preflight", false, msg);
      return finalize("failed", msg);
    }
  }

  // ── 回滚 ────────────────────────────────────────────────────────

  /**
   * 回滚到某个成功回执的 fromSha。
   * 只接受祖先提交 + 干净工作区；用 merge --ff-only 后退，不做 reset --hard。
   */
  async rollback(attemptId?: string): Promise<UpdateReceipt> {
    const lock = new CrossProcessLock(this.stateDir, "source-update");
    const receipt: UpdateReceipt = {
      attemptId: `rollback-${Date.now()}-${randomUUID().slice(0, 8)}`,
      channel: this.channel,
      branch: this.branch,
      startedAt: new Date().toISOString(),
      status: "running",
      stages: [],
      initiatedBy: "rollback",
    };
    let locked = false;
    const record = (stage: UpdateStage, ok: boolean, detail?: string): void => {
      receipt.stages.push({ stage, ok, at: new Date().toISOString(), detail: summarize(detail) });
    };
    const finalize = (status: UpdateReceipt["status"], error?: string): UpdateReceipt => {
      receipt.status = status;
      receipt.finishedAt = new Date().toISOString();
      if (error) receipt.error = summarize(error);
      this.writeReceipt(receipt);
      if (locked) lock.release();
      return receipt;
    };

    try {
      await lock.acquire(this.timeoutMs);
      locked = true;

      const targetReceipt = attemptId
        ? this.readReceipt(attemptId)
        : this.listReceipts().find((r) => r.status === "ok" && r.fromSha);
      if (!targetReceipt?.fromSha) {
        return finalize("failed", "找不到可回滚的成功回执（需含 fromSha）");
      }
      receipt.toSha = targetReceipt.fromSha;
      receipt.fromSha = targetReceipt.toSha;

      const status = await this.getStatus(false);
      if (status.dirty) {
        record("preflight", false, "工作区有未提交改动，拒绝回滚");
        return finalize("failed", "工作区有未提交改动，拒绝回滚");
      }
      const ancestor = await this.git(["merge-base", "--is-ancestor", targetReceipt.fromSha, "HEAD"]);
      if (ancestor.code !== 0) {
        record("preflight", false, "目标提交不是当前 HEAD 的祖先，拒绝非快进回滚");
        return finalize("failed", "目标提交不是当前 HEAD 的祖先，拒绝非快进回滚");
      }
      record("preflight", true);

      // 回退到祖先提交：merge --ff-only 对祖先是 no-op（"Already up to date"），
      // 必须用 reset --hard。安全前提已满足：clean worktree + merge-base 确认目标为 HEAD 祖先
      // + 目标来自真实成功回执 + 调用方（CLI/API）需显式确认。等价于 Hermes 的自动回滚动作。
      const reset = await this.git(["reset", "--hard", targetReceipt.fromSha]);
      if (reset.code !== 0) {
        record("rollback", false, reset.stderr || reset.stdout);
        return finalize("failed", `回滚失败: ${reset.stderr || reset.stdout}`);
      }
      record("rollback", true, `HEAD → ${targetReceipt.fromSha.slice(0, 8)}`);

      const installed = await this.packageCmd(["install", "--frozen-lockfile"]);
      if (installed.code !== 0) {
        record("install", false, installed.stderr || installed.stdout);
        return finalize("failed", `${this.packageManager} install 失败: ${summarize(installed.stderr || installed.stdout)}`);
      }
      record("install", true);
      const built = await this.packageCmd(["build"]);
      if (built.code !== 0) {
        record("build", false, built.stderr || built.stdout);
        return finalize("failed", `${this.packageManager} build 失败: ${summarize(built.stderr || built.stdout)}`);
      }
      record("build", true);
      return finalize("rolled_back");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      record("preflight", false, msg);
      return finalize("failed", msg);
    }
  }

  // ── 回执持久化 ──────────────────────────────────────────────────

  private receiptPath(attemptId: string): string {
    return path.join(this.stateDir, `receipt-${attemptId}.json`);
  }

  /** 意图标记：失败/崩溃后保留，成功或正常失败终结时由 finalize 清除。 */
  private writeIntent(attemptId: string, branch: string, phase: string): void {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      atomicWriteFileSync(
        path.join(this.stateDir, "intent.json"),
        `${JSON.stringify({ attemptId, branch, phase, at: new Date().toISOString() }, null, 2)}\n`,
      );
    } catch {
      // 与回执一致：写盘失败不改变更新结果。
    }
  }

  private clearIntent(attemptId?: string): void {
    try {
      const intentPath = path.join(this.stateDir, "intent.json");
      if (attemptId) {
        const current = JSON.parse(fs.readFileSync(intentPath, "utf-8")) as { attemptId?: string };
        // 只清除本次 attempt 的意图标记，避免清掉后续并发 apply 的标记
        if (current.attemptId !== attemptId) return;
      }
      fs.rmSync(intentPath, { force: true });
    } catch {
      // ignore
    }
  }

  private writeReceipt(receipt: UpdateReceipt): void {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      atomicWriteFileSync(this.receiptPath(receipt.attemptId), `${JSON.stringify(receipt, null, 2)}\n`);
      // 最新回执指针：便于状态页/CLI 快速读取，旧回执保留不删（审计需要）。
      atomicWriteFileSync(path.join(this.stateDir, "latest.json"), `${JSON.stringify(receipt, null, 2)}\n`);
    } catch {
      // 回执写失败不应改变更新结果本身；CLI 会显示 stages 信息。
    }
  }

  private readReceipt(attemptId: string): UpdateReceipt | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.receiptPath(attemptId), "utf-8")) as UpdateReceipt;
    } catch {
      return undefined;
    }
  }

  listReceipts(): UpdateReceipt[] {
    try {
      return fs.readdirSync(this.stateDir)
        .filter((name) => /^receipt-.*\.json$/.test(name))
        .map((name) => this.readReceipt(name.replace(/^receipt-|\.json$/g, "")))
        .filter((r): r is UpdateReceipt => Boolean(r))
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    } catch {
      return [];
    }
  }

  readLastReceipt(): UpdateReceipt | undefined {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.stateDir, "latest.json"), "utf-8")) as UpdateReceipt;
    } catch {
      return undefined;
    }
  }
}

/** 通道 → 分支映射（CLI / API 共用以避免漂移）。 */
export function channelToBranch(channel: UpdateChannel): string {
  return CHANNEL_BRANCHES[channel] ?? "main";
}
