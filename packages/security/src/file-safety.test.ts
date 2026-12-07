/**
 * R21C 伪文件系统写拒绝谓词测试（对标 hermes-agent commit 802d3d71be5
 * `is_pseudo_filesystem_write_path`）：
 *   - /dev、/proc、/sys 任意子路径 → 拒（含 /dev/mem、/dev/tty、/proc/sysrq-trigger）
 *   - 词法归一：`/dev/../proc/x`、`//dev/null` 等变形仍命中
 *   - /dev/shm 豁免（POSIX tmpfs scratch，程序合法写临时文件）
 *   - Windows 反斜杠 / 相对路径 / 非伪路径不误伤
 */
import { describe, it, expect } from "vitest";
import { isPseudoFilesystemWritePath, checkPseudoFilesystemWriteTarget } from "./file-safety";

describe("isPseudoFilesystemWritePath — /dev /proc /sys 写拒绝谓词", () => {
  it("拒 /dev 任意子路径（不止 7 个精确设备名）", () => {
    for (const p of ["/dev/zero", "/dev/mem", "/dev/tty", "/dev/sda", "/dev/kmsg", "/dev/"]) {
      expect(isPseudoFilesystemWritePath(p), p).toBe(true);
    }
  });

  it("拒 /proc 与 /sys 任意子路径", () => {
    for (const p of [
      "/proc/sysrq-trigger",
      "/proc/sys/vm/drop_caches",
      "/proc/1234/mem",
      "/sys/kernel/debug",
      "/sys",
    ]) {
      expect(isPseudoFilesystemWritePath(p), p).toBe(true);
    }
  });

  it("词法变形仍命中（归一后判定）", () => {
    for (const p of ["/dev/../proc/sysrq-trigger", "//dev/null", "/proc//self/maps"]) {
      expect(isPseudoFilesystemWritePath(p), p).toBe(true);
    }
  });

  it("/dev/shm 及其子路径豁免（tmpfs scratch）", () => {
    expect(isPseudoFilesystemWritePath("/dev/shm")).toBe(false);
    expect(isPseudoFilesystemWritePath("/dev/shm/tmp-file")).toBe(false);
  });

  it("非伪路径不误伤", () => {
    for (const p of [
      "/home/user/project/x",
      "/etc/hosts",
      "/var/tmp/dev-note.txt",
      "/devlike",
      "dev/zero", // 相对路径不匹配
      "/home/x/dev", // dev 作为普通目录名
      "C:/dev/x", // Windows 盘符
      "C:\\proc\\sysrq-trigger",
      "",
    ]) {
      expect(isPseudoFilesystemWritePath(p), p).toBe(false);
    }
  });

  it("Windows 盘符 / 反斜杠形式不误伤（非 POSIX 绝对路径）", () => {
    // 真实伪 fs 目标永远是 POSIX 绝对路径（`/dev/...`、`/proc/...`）。
    // Windows 盘符（`C:\dev`）或反斜杠前缀都不是 POSIX 绝对路径，不匹配。
    expect(isPseudoFilesystemWritePath("C:/dev/x")).toBe(false);
    expect(isPseudoFilesystemWritePath("C:\\dev\\x")).toBe(false);
    expect(isPseudoFilesystemWritePath("\\dev\\x")).toBe(false);
    // 但一旦是 POSIX 绝对路径就命中，无论内部用什么分隔符拼进来
    expect(isPseudoFilesystemWritePath("/dev/shm/x")).toBe(false);
  });
});

describe("checkPseudoFilesystemWriteTarget — 多目标联合判定（词法 + realpath）", () => {
  it("任一目标命中即返回拒绝文案", () => {
    const r = checkPseudoFilesystemWriteTarget("/home/x/a.txt", "/proc/sysrq-trigger", null, undefined);
    expect(r).not.toBeNull();
    expect(r).toContain("pseudo-filesystem");
    expect(r).toContain("/proc/sysrq-trigger");
  });

  it("全部安全目标返回 null", () => {
    expect(checkPseudoFilesystemWriteTarget("/home/x/a.txt", "/dev/shm/x", null, undefined)).toBeNull();
  });

  it("空/null/undefined 目标被跳过", () => {
    expect(checkPseudoFilesystemWriteTarget(null, undefined, "", "/home/x/a.txt")).toBeNull();
  });
});
