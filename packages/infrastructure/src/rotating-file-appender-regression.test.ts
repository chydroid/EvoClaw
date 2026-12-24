/**
 * RotatingFileAppender 异步滚动回归：
 * 旧实现 stream.end() 后立刻 renameSync，未等待 finish，导致旧 inode 中的缓冲日志
 * 在 rename 后丢失或顺序错乱；并且触发滚动的本行未进入 pendingBuffer。
 * 修法：异步 end() 回调（finish）后再 rename，期间缓存 append 输入（含触发行），
 * 回调完成后按序回放缓存。
 */
import { describe, it, expect } from "vitest";
import { RotatingFileAppender } from "./rotating-file-appender";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

describe("RotatingFileAppender 异步滚动", () => {
  it("滚动期间不丢行、不乱序且不超过 maxFiles", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rot-async-"));
    try {
      const file = path.join(dir, "app.log");
      const maxFileSize = 50;
      const appender = new RotatingFileAppender({
        filePath: file,
        maxFileSize,
        maxFiles: 3,
        sync: false,
      });
      const total = 2000;
      for (let i = 0; i < total; i++) {
        appender.append(`line-${i}-${"x".repeat(20)}\n`);
      }
      // 等待异步 end/finish 回调链全部完成
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const s = (appender as unknown as { state: { rotating: boolean; pendingBuffer: string[] } }).state;
        if (!s.rotating && s.pendingBuffer.length === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      appender.close();
      await new Promise((resolve) => setTimeout(resolve, 50));

      const files = fs.readdirSync(dir).sort();
      expect(files.length).toBeLessThanOrEqual(3);
      // 文件后缀越大越旧：从最旧到最新按时间顺序拼接
      const chronological = [...files].reverse();
      const lines = chronological.flatMap((f) =>
        fs.readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean)
      );
      expect(lines.length).toBeGreaterThan(0);
      expect(lines[lines.length - 1]).toBe(`line-${total - 1}-${"x".repeat(20)}`);
      for (let i = 1; i < lines.length; i++) {
        const prev = Number(lines[i - 1].split("-")[1]);
        const curr = Number(lines[i].split("-")[1]);
        expect(curr).toBe(prev + 1);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P1-10：滚动进行中 close() 不得丢弃 pendingBuffer（关闭前同步落盘）", () => {
    // 旧实现 close() 只 end 流，pendingBuffer 直接丢失：异步 rotate 的 end 回调
    // 尚未执行时进程退出，这批日志永久消失。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rot-close-"));
    try {
      const file = path.join(dir, "app.log");
      const appender = new RotatingFileAppender({ filePath: file, maxFileSize: 10_000, maxFiles: 3, sync: false });
      // 直接注入「滚动中」状态，模拟异步 rotate 的 end 回调窗口
      const state = (appender as unknown as { state: { rotating: boolean; pendingBuffer: string[] } }).state;
      state.rotating = true;
      appender.append("pending-line-1\n");
      appender.append("pending-line-2\n");
      expect(state.pendingBuffer.length).toBe(2);
      appender.close();
      const content = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      expect(content).toContain("pending-line-1");
      expect(content).toContain("pending-line-2");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

});
