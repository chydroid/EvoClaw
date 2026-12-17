import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { SourceUpdater, channelToBranch } from "./source-updater";
import type { UpdateReceipt } from "./source-updater";

/** 测试夹具：造一个 git 仓库 + 远端裸库 + package.json。 */
function initRepo(root: string): void {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "0.93.2", name: "evoclaw" }));
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf-8", stdio: "pipe" });
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  git(["add", "package.json"]);
  git(["commit", "-qm", "initial"]);
  git(["checkout", "-qb", "main"]);
  // 真实本地 bare remote：让 apply 的显式 refspec fetch 走通。
  const bare = path.join(root, "..", `${path.basename(root)}-remote.git`);
  execFileSync("git", ["init", "-q", "--bare", bare], { encoding: "utf-8" });
  git(["remote", "add", "origin", bare]);
  git(["push", "-q", "origin", "main"]);
  // 让分支引用存在（getStatus 用 rev-parse origin/<branch>）
  git(["fetch", "-q", "origin"]);
}

function makeUpdater(root: string, opts: Record<string, unknown> = {}): SourceUpdater {
  return new SourceUpdater({ rootDir: root, packageManager: "/bin/true", ...opts } as never);
}

/** 把指定本地提交推为 bare origin 的 main（先推对象，再改远端引用），并同步本地 tracking ref。 */
function setRemote(root: string, shaOrRef: string): void {
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf-8", stdio: "pipe" });
  const sha = git(["rev-parse", shaOrRef]).trim();
  // 让对象在 bare 中存在：推到临时分支（force 覆盖），再把 main 指过去。
  git(["push", "-q", "--force", "origin", `${sha}:refs/heads/__updater_fixture`]);
  const bare = git(["remote", "get-url", "origin"]).trim();
  execFileSync("git", ["--git-dir", bare, "update-ref", "refs/heads/main", sha], { encoding: "utf-8" });
  execFileSync("git", ["--git-dir", bare, "update-ref", "-d", "refs/heads/__updater_fixture"], { encoding: "utf-8" });
  git(["fetch", "-q", "origin"]);
}

describe("SourceUpdater", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "source-updater-"));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("maps channels to branches consistently", () => {
    expect(channelToBranch("stable")).toBe("main");
    expect(channelToBranch("beta")).toBe("beta");
    expect(channelToBranch("dev")).toBe("dev");
  });

  it("reports unknown install kind outside a git repo", async () => {
    const updater = makeUpdater(tmp);
    const status = await updater.getStatus();
    expect(status.installKind).toBe("unknown");
    expect(status.error).toMatch(/不是 git 仓库/);
  });

  it("detects up-to-date state against cached remote ref", async () => {
    initRepo(tmp);
    const git = (args: string[]) => execFileSync("git", args, { cwd: tmp, encoding: "utf-8" });
    setRemote(tmp, "HEAD");
    const status = await new SourceUpdater({ rootDir: tmp, packageManager: "/bin/true" }).getStatus();
    expect(status.installKind).toBe("git");
    expect(status.upToDate).toBe(true);
    expect(status.updateAvailable).toBe(false);
    expect(status.dirty).toBe(false);
    expect(status.version).toBe("0.93.2");
  });

  it("counts behind and ahead independently", async () => {
    initRepo(tmp);
    const git = (args: string[]) => execFileSync("git", args, { cwd: tmp, encoding: "utf-8" });
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmp, encoding: "utf-8" }).trim();
    fs.writeFileSync(path.join(tmp, "a.txt"), "a");
    git(["add", "a.txt"]);
    git(["commit", "-qm", "local"]);
    // 远端停在 base → 本地 ahead 1
    setRemote(tmp, base);
    let status = await new SourceUpdater({ rootDir: tmp, packageManager: "/bin/true" }).getStatus();
    expect(status.ahead).toBe(1);
    expect(status.behind).toBe(0);
    expect(status.upToDate).toBe(false);

    // 远端指向本地 HEAD 的父提交之外再造一个提交 → behind 1, ahead 0
    git(["checkout", "-q", "--detach", base]);
    fs.writeFileSync(path.join(tmp, "b.txt"), "b");
    git(["add", "b.txt"]);
    git(["commit", "-qm", "remote"]);
    setRemote(tmp, "HEAD");
    // 本地切回 main（local commit），则 ahead=1 behind=1
    git(["checkout", "-q", "main"]);
    status = await new SourceUpdater({ rootDir: tmp, packageManager: "/bin/true" }).getStatus();
    expect(status.ahead).toBe(1);
    expect(status.behind).toBe(1);
  });

  it("refuses to apply when worktree is dirty", async () => {
    initRepo(tmp);
    const git = (args: string[]) => execFileSync("git", args, { cwd: tmp, encoding: "utf-8" });
    setRemote(tmp, "HEAD");
    fs.writeFileSync(path.join(tmp, "package.json"), "dirty");
    const updater = new SourceUpdater({ rootDir: tmp, packageManager: "/bin/true" });
    const receipt = await updater.apply({ initiatedBy: "test" });
    expect(receipt.status).toBe("failed");
    expect(receipt.stages.some((s) => s.stage === "preflight" && !s.ok)).toBe(true);
    expect(receipt.error).toMatch(/未提交改动/);
    expect(fs.readFileSync(path.join(tmp, "package.json"), "utf-8")).toBe("dirty");
  });

  it("refuses to apply when local commits are ahead", async () => {
    initRepo(tmp);
    const git = (args: string[]) => execFileSync("git", args, { cwd: tmp, encoding: "utf-8" });
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmp, encoding: "utf-8" }).trim();
    fs.writeFileSync(path.join(tmp, "x.txt"), "x");
    git(["add", "x.txt"]);
    git(["commit", "-qm", "local"]);
    setRemote(tmp, base);
    const updater = new SourceUpdater({ rootDir: tmp, packageManager: "/bin/true" });
    const receipt = await updater.apply({ initiatedBy: "test" });
    expect(receipt.status).toBe("failed");
    expect(receipt.error).toMatch(/领先远端/);
  });

  it("fast-forwards and records a successful receipt", async () => {
    initRepo(tmp);
    const git = (args: string[]) => execFileSync("git", args, { cwd: tmp, encoding: "utf-8" });
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmp, encoding: "utf-8" }).trim();
    // 造一个"远端已前进"的场景：在本地先建提交，再把分支退回 base，远端引用指向新提交。
    fs.writeFileSync(path.join(tmp, "remote-change.txt"), "remote");
    git(["add", "remote-change.txt"]);
    git(["commit", "-qm", "remote commit"]);
    const remoteSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmp, encoding: "utf-8" }).trim();
    git(["reset", "--soft", base]);
    // reset --soft 会保留索引的 remote-change；用 checkout 清掉暂存再让工作区干净。
    git(["reset", "--mixed", base]);
    fs.rmSync(path.join(tmp, "remote-change.txt"), { force: true });
    setRemote(tmp, remoteSha);

    const updater = new SourceUpdater({ rootDir: tmp, packageManager: "/bin/true" });
    const receipt = await updater.apply({ initiatedBy: "test" });
    expect(receipt.status, JSON.stringify(receipt)).toBe("ok");
    expect(receipt.fromSha).toBe(base);
    expect(receipt.toSha).toBe(remoteSha);
    expect(receipt.stages.map((s) => s.stage)).toEqual(
      expect.arrayContaining(["preflight", "fetch", "fast-forward", "install", "build", "done"]),
    );
    expect(fs.existsSync(path.join(tmp, "data", "updates", `receipt-${receipt.attemptId}.json`))).toBe(true);
    expect(updater.readLastReceipt()?.attemptId).toBe(receipt.attemptId);
  });

  it("persists a failed receipt when a stage command fails", async () => {
    initRepo(tmp);
    const git = (args: string[]) => execFileSync("git", args, { cwd: tmp, encoding: "utf-8" });
    const base = git(["rev-parse", "HEAD"]).trim();
    // 造一个远端 ahead 的提交并推到 bare origin。
    fs.writeFileSync(path.join(tmp, "remote-change.txt"), "remote");
    git(["add", "remote-change.txt"]);
    git(["commit", "-qm", "remote commit"]);
    setRemote(tmp, "HEAD");
    git(["reset", "--mixed", base]);
    fs.rmSync(path.join(tmp, "remote-change.txt"), { force: true });
    // packageManager 指向必失败命令 → install 阶段失败，但 receipt 必须落盘。
    const updater = new SourceUpdater({ rootDir: tmp, packageManager: "/bin/false" });
    const receipt = await updater.apply({ initiatedBy: "test" });
    expect(receipt.status, JSON.stringify(receipt)).toBe("failed");
    expect(receipt.stages.some((s) => s.stage === "install" && !s.ok)).toBe(true);
    expect(updater.readLastReceipt()?.status).toBe("failed");
  });

  it("rolls back to the previous commit from a successful receipt", async () => {
    initRepo(tmp);
    const git = (args: string[]) => execFileSync("git", args, { cwd: tmp, encoding: "utf-8" });
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmp, encoding: "utf-8" }).trim();
    fs.writeFileSync(path.join(tmp, "remote-change.txt"), "remote");
    git(["add", "remote-change.txt"]);
    git(["commit", "-qm", "remote commit"]);
    const remoteSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmp, encoding: "utf-8" }).trim();
    // 模拟"已经更新到 remoteSha"：把本地 main 快进到 remote commit。
    git(["update-ref", "refs/heads/main", remoteSha]);
    git(["reset", "--hard", remoteSha]);
    setRemote(tmp, remoteSha);

    // 手工构造一份"已成功更新到 remoteSha，来自 base"的回执，验证 rollback 只看 fromSha。
    const stateDir = path.join(tmp, "data", "updates");
    fs.mkdirSync(stateDir, { recursive: true });
    const prior: UpdateReceipt = {
      attemptId: "prior-ok",
      channel: "stable",
      branch: "main",
      startedAt: new Date().toISOString(),
      status: "ok",
      stages: [],
      fromSha: base,
      toSha: remoteSha,
    };
    fs.writeFileSync(path.join(stateDir, "receipt-prior-ok.json"), JSON.stringify(prior));

    const updater = new SourceUpdater({ rootDir: tmp, packageManager: "/bin/true" });
    const result = await updater.rollback();
    expect(result.status).toBe("rolled_back");
    const headAfter = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmp, encoding: "utf-8" }).trim();
    expect(headAfter).toBe(base);
  });
});
