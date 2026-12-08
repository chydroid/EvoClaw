/**
 * CrossProcessLock 同进程多实例的 ABA 防护：
 * A 的迟到 release 不得删除 B 后来获得的同名锁。
 */

import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CrossProcessLock } from "./filesystem-manager";

describe("CrossProcessLock", () => {
  it("stale release 不删除其他实例持有的锁", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-aba-"));
    try {
      const a = new CrossProcessLock(dir, "t");
      const b = new CrossProcessLock(dir, "t");
      const c = new CrossProcessLock(dir, "t");

      await a.acquire(2000);
      a.release();

      await b.acquire(2000);
      // A 的迟到 release（未持有 token）不应影响 B 的锁
      a.release();

      // C 无法获得仍被 B 持有的锁
      await expect(c.acquire(250)).rejects.toThrow(/timed out/);

      b.release();
      await c.acquire(2000);
      c.release();
      expect(fs.existsSync(path.join(dir, "t.lock"))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R24I：锁龄超过 MAX_LOCK_HOLD_MS 即视为可抢占（活而卡死的持有者不再无限饿死）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-age-"));
    const lockPath = path.join(dir, "hung.lock");
    try {
      // 伪造一把「owner 仍存活但持有已超 10min」的锁（acquiredAt 回扫的触发面）
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, token: "hung-token", acquiredAt: Date.now() - 11 * 60_000 }),
      );
      const lock = new CrossProcessLock(dir, "hung");
      await lock.acquire(5000); // 旧实现会轮询到超时——锁龄判定让它立即抢占
      lock.release();
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R24I：新鲜锁（owner 存活、未超龄）仍不可抢占（不误伤正常持有）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-fresh-"));
    try {
      const lockPath = path.join(dir, "f.lock");
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, token: "fresh-token", acquiredAt: Date.now() }),
      );
      const lock = new CrossProcessLock(dir, "f");
      await expect(lock.acquire(300)).rejects.toThrow(/timed out/);
      expect(fs.existsSync(lockPath)).toBe(true); // 未越权删除活锁
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
