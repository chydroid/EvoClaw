/**
 * I1（2026-12-21 审计）：CrossProcessLock stale 抢占的 TOCTOU 窗口行为。
 *
 * 通过 vi.mock("fs") 把 openSync / writeSync 替换为可编程的委托 spy，
 * 在 CAS 协议的精确切点注入「锁被替换 / 被清掉」的竞态，验证：
 *   - 锁在「校验→open」之间被替换 → 抢占放弃，新锁零损伤（无双持）；
 *   - 锁在「open→write」之间被替换（不同 inode）→ 写落孤儿 inode，
 *     写后 inode 校验放弃；
 *   - 锁在「校验→open」之间被清掉（ENOENT）→ 回退循环顶 wx 创建成功。
 */

import { describe, it, expect, afterEach, vi } from "vitest";

/** 捕获真实 fs 函数（mock 工厂内赋值，测试内通过它委托真实实现） */
const real = vi.hoisted(() => ({
  openSync: null as null | ((...args: Parameters<typeof fs.openSync>) => number),
  writeSync: null as null | ((...args: Parameters<typeof fs.writeSync>) => number),
}));

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  real.openSync = actual.openSync.bind(actual);
  real.writeSync = actual.writeSync.bind(actual);
  return {
    ...actual,
    openSync: vi.fn((...args: unknown[]) => (real.openSync as (...a: unknown[]) => number)(...args)),
    writeSync: vi.fn((...args: unknown[]) => (real.writeSync as (...a: unknown[]) => number)(...args)),
  };
});

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CrossProcessLock } from "./filesystem-manager";

const openSpy = fs.openSync as unknown as ReturnType<typeof vi.fn>;
const writeSpy = fs.writeSync as unknown as ReturnType<typeof vi.fn>;

/** 伪造一把 stale 锁（owner 已死） */
function writeStaleLock(dir: string, name: string, token = "stale-token"): string {
  const lockPath = path.join(dir, `${name}.lock`);
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: 999_999_999, token, acquiredAt: Date.now() - 5_000 }),
  );
  return lockPath;
}

afterEach(() => {
  openSpy.mockRestore();
  writeSpy.mockRestore();
});

describe("CrossProcessLock — I1 TOCTOU 注入", () => {
  it("锁在校验→open 之间被替换 → 抢占放弃，新锁零损伤（无双持）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-toctou-1-"));
    const lockPath = writeStaleLock(dir, "race");
    try {
      const newToken = "new-holder-token";
      let fired = false;
      openSpy.mockImplementation((p: unknown, flags: unknown, ...rest: unknown[]) => {
        if (!fired && String(p) === lockPath && String(flags).includes("r")) {
          fired = true;
          // 模拟新持有者：stealer open 的瞬间把锁替换为活锁
          fs.writeFileSync(
            lockPath,
            JSON.stringify({ pid: process.pid, token: newToken, acquiredAt: Date.now() }),
          );
        }
        return (real.openSync as (...a: unknown[]) => number)(p, flags, ...rest);
      });

      const stealer = new CrossProcessLock(dir, "race");
      // 短超时：验证抢占失败后正确退避，而不是破坏新锁
      await expect(stealer.acquire(500)).rejects.toThrow(/timed out/);

      // ★ 核心断言：新持有者的锁原样保留（未被 rename/删除/覆写）
      const data = JSON.parse(fs.readFileSync(lockPath, "utf-8")) as { token: string };
      expect(data.token).toBe(newToken);
      // 认领文件不残留
      expect(fs.existsSync(`${lockPath}.claim.${process.pid}`)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("锁在 open→write 之间被替换（不同 inode）→ 写落孤儿 inode，写后 inode 校验放弃", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-toctou-2-"));
    const lockPath = writeStaleLock(dir, "race2");
    try {
      const newToken = "new-holder-token-2";
      let stealerFd: number | null = null;
      let fired = false;

      openSpy.mockImplementation((p: unknown, flags: unknown, ...rest: unknown[]) => {
        const fd = (real.openSync as (...a: unknown[]) => number)(p, flags, ...rest);
        if (String(p) === lockPath && String(flags).includes("r")) {
          stealerFd = fd;
        }
        return fd;
      });
      writeSpy.mockImplementation((fd: unknown, ...args: unknown[]) => {
        if (!fired && fd === stealerFd) {
          fired = true;
          // 整体替换：unlink+重建 → 不同 inode；fd 仍指向孤儿 inode
          fs.unlinkSync(lockPath);
          fs.writeFileSync(
            lockPath,
            JSON.stringify({ pid: process.pid, token: newToken, acquiredAt: Date.now() }),
          );
        }
        return (real.writeSync as (...a: unknown[]) => number)(fd, ...args);
      });

      const stealer = new CrossProcessLock(dir, "race2");
      await expect(stealer.acquire(600)).rejects.toThrow(/timed out/);

      // ★ 写落在孤儿 inode、路径 inode 不符 → 放弃；新持有者的锁零损伤
      const data = JSON.parse(fs.readFileSync(lockPath, "utf-8")) as { token: string };
      expect(data.token).toBe(newToken);
      expect(fs.existsSync(`${lockPath}.claim.${process.pid}`)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("锁在校验→open 之间被清掉（ENOENT）→ 回退循环顶 wx 创建成功", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-toctou-3-"));
    const lockPath = writeStaleLock(dir, "vanish");
    try {
      let fired = false;
      openSpy.mockImplementation((p: unknown, flags: unknown, ...rest: unknown[]) => {
        if (!fired && String(p) === lockPath && String(flags).includes("r")) {
          fired = true;
          // 模拟另一抢占者已清掉锁
          fs.unlinkSync(lockPath);
        }
        return (real.openSync as (...a: unknown[]) => number)(p, flags, ...rest);
      });

      const lock = new CrossProcessLock(dir, "vanish");
      await lock.acquire(5000);

      const data = JSON.parse(fs.readFileSync(lockPath, "utf-8")) as { pid: number };
      expect(data.pid).toBe(process.pid);
      lock.release();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
