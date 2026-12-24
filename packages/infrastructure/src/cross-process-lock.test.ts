/**
 * CrossProcessLock 同进程多实例的 ABA 防护：
 * A 的迟到 release 不得删除 B 后来获得的同名锁。
 */

import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";
import { pathToFileURL } from "url";
import { CrossProcessLock } from "./filesystem-manager";

/**
 * 子进程以 Node 类型转换模式直接加载**源码**（dist 是修复前产物，不能用于验证修复）。
 * 复现 P0-2：轮询定时器 unref 后，仅有等待锁的进程被 Node 判定无事可做，
 * 以退出码 0 静默退出。
 */
const ISOLATED_RUNNER = `
import(process.argv[1]).then(({ CrossProcessLock }) => {
  const lock = new CrossProcessLock(process.argv[2], "p02");
  return lock.acquire(30000);
}).then(() => { process.stdout.write("ACQUIRED\\n"); });
`.trim();
const LOCK_SOURCE = path.resolve(__dirname, "filesystem-manager.ts");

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

  it("P0-2：仅有等待锁的异步操作时进程不得静默退出（旧实现轮询定时器 unref → exit 0）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-exit-"));
    const lockPath = path.join(dir, "p02.lock");
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "held", acquiredAt: Date.now() }));
      const child = spawn(
        process.execPath,
        ["--experimental-transform-types", "--no-warnings", "-e", ISOLATED_RUNNER, pathToFileURL(LOCK_SOURCE).href, dir],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
      const exitCode = await new Promise<number>((resolve) => {
        const t = setTimeout(() => { child.kill("SIGKILL"); resolve(-999); }, 6000);
        child.on("close", (code) => { clearTimeout(t); resolve(code ?? -1); });
      });
      // 持锁者不死也不超龄 → 子进程必须仍阻塞等待，而不是静默退出
      expect(exitCode, `child exited early with ${exitCode}; stdout=${out}`).toBe(-999);
      expect(out).not.toContain("ACQUIRED");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
