/**
 * R29 A9/A10 家族回归：损坏的整文件 JSON 数组必须隔离备份 + fail-closed，
 * 绝不静默当空数组后覆盖原路径（long-term.json / tasks.json 同族）。
 */

import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { readJsonArraySafe } from "./atomic-write";

function withTmp<T>(fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-json-r29-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("R29 readJsonArraySafe：损坏文件隔离 + 拒绝覆盖", () => {
  it("合法数组正常读取", () => {
    withTmp((dir) => {
      const file = path.join(dir, "data.json");
      fs.writeFileSync(file, JSON.stringify([{ id: "a" }, { id: "b" }]));
      expect(readJsonArraySafe<{ id: string }>(file)).toEqual([{ id: "a" }, { id: "b" }]);
      expect(fs.readdirSync(dir)).toEqual(["data.json"]);
    });
  });

  it("不存在的文件返回空数组（正常启动）", () => {
    withTmp((dir) => expect(readJsonArraySafe(path.join(dir, "missing.json"))).toEqual([]));
  });

  it("损坏 JSON → 原文件原子重命名为 .bak（字节完整），返回 null", () => {
    withTmp((dir) => {
      const file = path.join(dir, "data.json");
      const corrupt = '{"broken": [tru';
      fs.writeFileSync(file, corrupt);
      expect(readJsonArraySafe(file)).toBeNull();
      expect(fs.existsSync(file)).toBe(false); // 原路径已让出，调用方不得写回
      const backups = fs.readdirSync(dir).filter((f) => f.includes(".corrupt-") && f.endsWith(".bak"));
      expect(backups.length).toBe(1);
      expect(fs.readFileSync(path.join(dir, backups[0]), "utf-8")).toBe(corrupt);
    });
  });

  it("非数组顶层值同样拒绝并隔离", () => {
    withTmp((dir) => {
      const file = path.join(dir, "data.json");
      fs.writeFileSync(file, '{"key": "value"}');
      expect(readJsonArraySafe(file)).toBeNull();
      expect(fs.readdirSync(dir).some((f) => f.endsWith(".bak"))).toBe(true);
    });
  });
});
