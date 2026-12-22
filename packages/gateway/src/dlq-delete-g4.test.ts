/**
 * G4（2026-12-21 审计）回归：DeadLetterQueue.delete 对非法 id 同步抛异常 → HTTP 500。
 *
 * 旧实现 `const msgFile = this.messageFile(id)` 在 try 块之外，非法 id
 * （如路径穿越串）直接抛错穿透到 /api/dlq/:id 处理器 → 500 且回显原始 id。
 * 修复：路径解析移入 try，非法 id 按「未找到」返回 false（HTTP 404），
 * 日志不回显原始 id。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DeadLetterQueue } from "./dead-letter-queue";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dlq-g4-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeDlq(): DeadLetterQueue {
  return new DeadLetterQueue({ storageDir: tmpDir });
}

describe("DeadLetterQueue.delete 非法 id（G4 回归）", () => {
  it("路径穿越型非法 id 不抛异常，返回 false（HTTP 层映射 404）", () => {
    const dlq = makeDlq();
    expect(() => dlq.delete("../../etc/passwd")).not.toThrow();
    expect(dlq.delete("../../etc/passwd")).toBe(false);
  });

  it("格式非法 id 不抛异常，返回 false", () => {
    const dlq = makeDlq();
    expect(dlq.delete("not a valid id!!")).toBe(false);
    expect(dlq.delete("")).toBe(false);
  });

  it("非法 id 不产生任何文件副作用", () => {
    const dlq = makeDlq();
    dlq.delete("../../evil");
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  });

  it("合法 id 的删除语义不受影响", () => {
    const dlq = makeDlq();
    dlq.enqueue({
      channel: "telegram",
      target: "user123",
      content: "hello",
      contentType: "text",
      error: "test",
    });
    // 找到实际落盘的条目 id（enqueue 生成），删除后文件消失
    const files = fs.readdirSync(tmpDir).filter((f) => f.endsWith(".json"));
    expect(files.length).toBe(1);
    const realId = path.basename(files[0], ".json");
    expect(dlq.delete(realId)).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, `${realId}.json`))).toBe(false);
  });

  it("不存在的合法格式 id 返回 false", () => {
    const dlq = makeDlq();
    expect(dlq.delete("dl_1700000000000_abcdef_a1b2c3")).toBe(false);
  });
});
