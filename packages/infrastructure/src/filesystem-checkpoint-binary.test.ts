/**
 * 审计 2026-12-24 P2-6：rollback 以 utf-8 读回 git blob，非 UTF-8 字节与跨块边界的
 * 多字节序列被 U+FFFD 替换 → 回滚后二进制文件损坏。修法：binary 模式按 Buffer 累积、
 * 以 "binary"(latin1) 编解码逐字节还原。
 *
 * 注意：本用例手工预初始化 bare store 并注入 git 身份——FileSystemCheckpointManager.initialize()
 * 在当前 git 版本下会把 GIT_WORK_TREE 与 GIT_DIR 同设为 storeRoot，`git init --bare` 报错；
 * 该问题与 P2-6 无关，不在本用例范围。
 */
import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import { FileSystemCheckpointManager } from "./filesystem-checkpoint";

describe("审计 2026-12-24 P2-6：rollback 逐字节还原二进制文件", () => {
  it("非 UTF-8 字节与跨块多字节字符回滚后完全一致", async () => {
    process.env.GIT_AUTHOR_NAME = "t"; process.env.GIT_AUTHOR_EMAIL = "t@t";
    process.env.GIT_COMMITTER_NAME = "t"; process.env.GIT_COMMITTER_EMAIL = "t@t";
    const store = fs.mkdtempSync(path.join(os.tmpdir(), "cp-store-"));
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), "cp-proj-"));
    const file = path.join(proj, "bin.dat");
    // 无效 UTF-8 序列 0xff 0xfe 0x80 / 截断的多字节序列 0xe4 0xb8 / 中文「中」
    const bytes = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0xe4, 0xb8, 0xad, 0x41, 0x80, 0x81]);
    try {
      execFileSync("git", ["init", "--bare", store], { stdio: "ignore" });
      fs.writeFileSync(file, bytes);
      const mgr = new FileSystemCheckpointManager({ storeRoot: store });
      expect(await mgr.initialize()).toBe(true);
      const cp = await mgr.createCheckpoint(proj, ["bin.dat"], "c1");
      expect(cp.success, JSON.stringify(cp)).toBe(true);
      fs.writeFileSync(file, "corrupted");
      const rb = await mgr.rollback(proj, cp.commitHash!);
      expect(rb.success, JSON.stringify(rb)).toBe(true);
      expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    } finally {
      fs.rmSync(store, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });
});
