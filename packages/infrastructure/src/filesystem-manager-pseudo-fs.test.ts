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

/**
 * R24I 举一反三族回归：
 *  - I2：operateAbsolute 的父树 realpath 判据（祖先目录是 symlink 不误伤，
 *        文件级 symlink 调包仍拦）；
 *  - I3：resolvePath 的 ".." 判定改按**段**（文件名含 .. 不再被拒）。
 */
describe("R24I FileSystemManager 符号链接/穿越判据", () => {
  let dir: string;
  let mgr2: FileSystemManager;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-fsm-r24i-"));
    mgr2 = new FileSystemManager(new ServiceRegistry(), new EventBus());
    mgr2.setBasePath(dir);
  });

  afterAll(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it("I2：父目录是 symlink（/tmp→/private/tmp 同族形态）时普通文件不被误拒", async () => {
    const realDir = path.join(dir, "realdir");
    fs.mkdirSync(realDir);
    const linkDir = path.join(dir, "linkdir");
    fs.symlinkSync(realDir, linkDir, "dir");
    const target = path.join(linkDir, "inner.txt");
    // create：父链 realpath 后仍在父树内 → 放行
    const res = await mgr2.operateAbsolute(target, "via-symlink-parent", "create");
    expect(res.created).toBe(true);
    expect(fs.readFileSync(path.join(realDir, "inner.txt"), "utf-8")).toBe("via-symlink-parent");
  });

  it("I2：文件级 symlink 调包（目标逃逸出父目录树）仍拒绝", async () => {
    // 授权路径的父目录 realpath = realA；文件 symlink 指向 realB（realA 之外）
    // → 实际写目标逃逸出父树，必须拦（「授权写 A 实际写 B」调包形态）
    const realA = path.join(dir, "realA");
    const realB = path.join(dir, "realB.txt");
    fs.mkdirSync(realA);
    fs.writeFileSync(realB, "real target outside parent tree");
    const escape = path.join(realA, "swapped.txt");
    fs.symlinkSync(realB, escape, "file");
    await expect(mgr2.operateAbsolute(escape, "evil", "modify", true)).rejects.toThrow(
      /outside its parent/,
    );
  });

  it("I3：文件名含 .. 字样的合法相对路径不再被拒（段判定）", async () => {
    // 旧版 includes("..") 子串判定会把 report..final.md、a..b.txt 这类文件名一并拒绝。
    // 写入能成功 = 段判定已放行文件名里的 ..（这是行为面证明，最稳）。
    await mgr2.writeFile("a..b.txt", "x");
    expect(fs.readFileSync(path.join(dir, "a..b.txt"), "utf-8")).toBe("x");
  });

  it("I3：真正的 ../ 段逃逸仍拒绝", async () => {
    await expect(mgr2.readFile("../escape.txt")).rejects.toThrow(/traversal/);
    await expect(mgr2.readFile("a/../../escape.txt")).rejects.toThrow(/traversal/);
  });
});

// ── 审计 2026-12-24（P0-3）────────────────────────────────────────────────
describe("审计 2026-12-24 P0-3：validatePath 沿符号链接父目录 + 多级新目录逃逸", () => {
  let base: string;
  let outside: string;
  let m: FileSystemManager;

  beforeAll(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-fsm-p03-"));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-fsm-p03-out-"));
    // workspace 内 evil → 外部目录的符号链接
    fs.symlinkSync(outside, path.join(base, "evil"), "dir");
    m = new FileSystemManager(new ServiceRegistry(), new EventBus());
    m.setBasePath(base);
  });

  afterAll(() => {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(outside, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("经 symlink 父目录创建多级新目录下的文件被拒绝（旧实现父目录 ENOENT 直接放行）", async () => {
    await expect(m.createFile("evil/sub/new.txt", "x")).rejects.toThrow(/symlink|outside/);
    expect(fs.existsSync(path.join(outside, "sub", "new.txt"))).toBe(false);
  });

  it("workspace 内的多级新目录仍可正常创建（不误伤合法路径）", async () => {
    const res = await m.createFile("ok/deeper/file.txt", "hello");
    expect(res.created).toBe(true);
    expect(fs.readFileSync(path.join(base, "ok", "deeper", "file.txt"), "utf-8")).toBe("hello");
  });
});
