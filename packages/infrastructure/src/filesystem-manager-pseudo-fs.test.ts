/**
 * R21C 纵深防御：FileSystemManager 绝对路径通道拒写内核伪文件系统
 * （对标 hermes-agent commit 802d3d71be5）。
 *
 * operateAbsolute / deleteFileAbsolute 是「沙箱外已授权通道」——file-tools 的
 * preflight 是主防线，本测试证明即使旁路 preflight 直接调 manager，也不会
 * 把 /dev、/proc、/sys 当普通文件写/删（/dev/shm 豁免）。
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { FileSystemManager } from "./filesystem-manager";

let mgr: FileSystemManager;
let tmpBase: string;

beforeAll(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-fsm-r21c-"));
  mgr = new FileSystemManager(new ServiceRegistry(), new EventBus());
  mgr.setBasePath(tmpBase);
});

afterAll(() => {
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe("R21C FileSystemManager 伪文件系统写拒绝（纵深防御）", () => {
  it("operateAbsolute 拒写 /proc 目标", async () => {
    await expect(mgr.operateAbsolute("/proc/sysrq-trigger", "o", "create", true)).rejects.toThrow(
      /pseudo-filesystem/,
    );
  });

  it("operateAbsolute 拒写 /sys 与 /dev 任意子路径", async () => {
    await expect(mgr.operateAbsolute("/sys/kernel/debug/x", "o", "create", true)).rejects.toThrow(
      /pseudo-filesystem/,
    );
    await expect(mgr.operateAbsolute("/dev/mem", "o", "create", true)).rejects.toThrow(
      /pseudo-filesystem/,
    );
  });

  it("deleteFileAbsolute 拒删 /proc 目标", async () => {
    await expect(mgr.deleteFileAbsolute("/proc/self")).rejects.toThrow(/pseudo-filesystem/);
  });

  it("普通 workspace 文件仍可写（谓词不误伤合法路径）", async () => {
    const target = path.join(tmpBase, "ok.txt");
    await expect(mgr.operateAbsolute(target, "hello", "create")).resolves.toMatchObject({
      size: 5,
    });
    expect(fs.existsSync(target)).toBe(true);
    await mgr.deleteFileAbsolute(target);
    expect(fs.existsSync(target)).toBe(false);
  });

  it("/dev/shm 豁免（tmpfs scratch 可写）—— 谓词不误伤合法 scratch 目标", async () => {
    // /dev/shm 不在伪 fs 拒绝清单内。写一个可辨识的临时文件验证「能写进去」，
    // 随后立即清理——绝不把 pseudo-filesystem 拒绝误伤到合法 scratch。
    const shmTarget = "/dev/shm/evoclaw-r21c-shm-exempt-check.txt";
    try {
      const res = await mgr.operateAbsolute(shmTarget, "exempt", "create", true);
      // 成功路径：确实写进去了（证明谓词放行），清理
      if (res) {
        expect(fs.existsSync(shmTarget)).toBe(true);
        fs.unlinkSync(shmTarget);
      }
    } catch (e: unknown) {
      // IO/权限失败（非伪 fs 拒绝）也接受——关键是**不是** pseudo-filesystem 拒绝
      const msg = e instanceof Error ? e.message : String(e);
      expect(msg).not.toMatch(/pseudo-filesystem/);
    }
  });
});
