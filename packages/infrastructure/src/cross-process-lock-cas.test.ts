/**
 * I1（2026-12-21 审计）：CrossProcessLock stale 抢占的 fd-pinned-inode CAS。
 *
 * 旧实现「重读校验 → rename 抢占」存在 TOCTOU：锁在「校验→rename」之间被新持有者
 * wx 替换时，rename 会把**新锁**移走，旧持有者仍以为持锁、新持有者随后 wx 成功
 * → 双持（互斥失效）。修复改为：
 *   1) O_EXCL 认领文件串行化抢占者（.lock.claim.<pid>）；
 *   2) open(r+) 钉住锁文件 inode + 经 fd 复核内容；
 *   3) 向同一 fd 原子写入新锁 + 写后校验路径 inode；
 *   4) 锁被替换时写入落在孤儿 inode、路径 inode 不符 → 放弃，绝不移动/删除新锁。
 *
 * 本文件验证协议的行为面：抢占成功、认领串行化/超龄/损坏清理、认领文件不残留、
 * release token 守卫。TOCTOU 注入切点（校验→open、open→write 的竞态）见
 * cross-process-lock-cas-toctou.test.ts（vi.mock("fs") 精确注入）。
 */

import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CrossProcessLock } from "./filesystem-manager";

/** 伪造一把 stale 锁（owner 已死），返回锁文件路径 */
function writeStaleLock(dir: string, name: string, token = "stale-token"): string {
  const lockPath = path.join(dir, `${name}.lock`);
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: 999_999_999, token, acquiredAt: Date.now() - 5_000 }),
  );
  return lockPath;
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) {
    try {
      fn();
    } catch {
      // 忽略清理失败
    }
  }
});

describe("CrossProcessLock — I1 stale 抢占 CAS", () => {
  it("死主锁被 fd-CAS 抢占：写入经同一 fd，锁内容更新为本持有者", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-cas-1-"));
    const lockPath = writeStaleLock(dir, "dead");
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const lock = new CrossProcessLock(dir, "dead");
    await lock.acquire(5000);

    const data = JSON.parse(fs.readFileSync(lockPath, "utf-8")) as { pid: number };
    expect(data.pid).toBe(process.pid);
    // 认领文件不残留
    expect(fs.existsSync(`${lockPath}.claim.${process.pid}`)).toBe(false);

    lock.release();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("认领串行化：认领文件存在时抢占者等待，认领被移除后继续抢占", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-cas-4-"));
    const lockPath = writeStaleLock(dir, "serialized");
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    // 伪造另一个抢占者的新鲜认领（模拟其正持认领做 CAS）
    const claimPath = `${lockPath}.claim.${process.pid}`;
    fs.writeFileSync(claimPath, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));

    const lock = new CrossProcessLock(dir, "serialized");
    const acquiring = lock.acquire(8000);

    // 给抢占者足够时间进入「认领等待」分支
    await new Promise((r) => setTimeout(r, 250));
    expect(fs.existsSync(claimPath)).toBe(true); // 仍在等待，未越权抢占

    // 模拟认领持有者完成并清理认领
    fs.unlinkSync(claimPath);
    await acquiring;

    // 抢占成功：锁内容已更新为本持有者
    const data = JSON.parse(fs.readFileSync(lockPath, "utf-8")) as { pid: number };
    expect(data.pid).toBe(process.pid);
    lock.release();
  });

  it("认领超龄清理：死抢占者遗留的旧认领被清理后重新认领", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-cas-5-"));
    const lockPath = writeStaleLock(dir, "oldclaim");
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    // 伪造一个超过 MAX_LOCK_HOLD_MS 的认领（抢占者中途死亡）
    const claimPath = `${lockPath}.claim.${process.pid}`;
    fs.writeFileSync(
      claimPath,
      JSON.stringify({ pid: process.pid, acquiredAt: Date.now() - 11 * 60_000 }),
    );

    const lock = new CrossProcessLock(dir, "oldclaim");
    await lock.acquire(5000);

    const data = JSON.parse(fs.readFileSync(lockPath, "utf-8")) as { pid: number };
    expect(data.pid).toBe(process.pid);
    expect(fs.existsSync(claimPath)).toBe(false); // 旧认领被清理
    lock.release();
  });

  it("认领文件损坏（不可解析）→ 清理后重认", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-cas-6-"));
    const lockPath = writeStaleLock(dir, "badclaim");
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    // 损坏的认领文件：读取/解析失败路径
    const claimPath = `${lockPath}.claim.${process.pid}`;
    fs.writeFileSync(claimPath, "not-json{{{");

    const lock = new CrossProcessLock(dir, "badclaim");
    await lock.acquire(5000);

    const data = JSON.parse(fs.readFileSync(lockPath, "utf-8")) as { pid: number };
    expect(data.pid).toBe(process.pid);
    lock.release();
  });

  it("同进程多实例：锁被替换（同 pid 不同 token）后，迟到 release 不误删新锁", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-cas-7-"));
    const lockPath = writeStaleLock(dir, "guard");
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const a = new CrossProcessLock(dir, "guard");
    await a.acquire(5000);
    const aToken = (JSON.parse(fs.readFileSync(lockPath, "utf-8")) as { token: string }).token;

    // 模拟锁被同进程另一实例经 CAS 替换（同 pid、新 token）——A 的 heldToken 已过期
    const bToken = "b-new-token";
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, token: bToken, acquiredAt: Date.now() }),
    );

    a.release(); // 持旧 token → 不得删除 B 的锁
    const afterARelease = JSON.parse(fs.readFileSync(lockPath, "utf-8")) as { token: string };
    expect(afterARelease.token).toBe(bToken); // 锁仍在

    // 正常持有者的 release 才删除（Reflect 注入私有 heldToken，模拟 B 正常 acquire 后的状态）
    const b = new CrossProcessLock(dir, "guard");
    Reflect.set(b, "heldToken", bToken);
    b.release();
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(aToken).toBeTruthy();
  });
});
