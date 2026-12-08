/**
 * R23I 回归：CompactionManager 路径穿越防线
 *
 * 治本缺陷：sessionId 来自 /api/chat body（不经 URL 归一化），`../..` 形态
 * 此前可让压缩链读写 data/compactions 之外（loadCompactionChain 任意 .json
 * 读、persistCompaction 任意 .json 写）。与 SessionManager R23H 同口径。
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CompactionManager } from "./compaction-manager";

describe("CompactionManager R23I：路径穿越防线", () => {
  let tmpRoot: string;
  let dataDir: string;
  let cm: CompactionManager;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-r23i-"));
    dataDir = path.join(tmpRoot, "compactions");
    cm = new CompactionManager({ dataDir });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("正常 sessionId 的压缩链读写路径不变（dataDir 内）", () => {
    expect(cm.loadCompactionChain("sess-1").length).toBe(0);
    // 无文件时读回空数组——既有语义
    expect(cm.loadCompactionChain("sess-1")).toEqual([]);
  });

  it("`../..` sessionId 不得逃出 dataDir（拒绝读，不外泄任意 .json）", () => {
    // 在 tmpRoot（dataDir 的父目录）放一个敏感 json
    const secret = path.join(tmpRoot, "secret.json");
    fs.writeFileSync(secret, JSON.stringify({ topsecret: 1 }));
    // 穿越形态：dataDir/../../secret.json → 归一化到 tmpRoot/secret.json（dataDir 外）
    const result = cm.loadCompactionChain("../secret");
    expect(result).toEqual([]); // 拒绝而非读出
  });

  it("绝对路径 sessionId 同样拒绝（path.resolve 归一后必须仍在 dataDir 内）", () => {
    const abs = path.join(tmpRoot, "outside.json");
    fs.writeFileSync(abs, JSON.stringify([]));
    const result = cm.loadCompactionChain(abs);
    expect(result).toEqual([]);
  });

  it("clearCompactions 对穿越 sessionId 不删外部文件", () => {
    const outside = path.join(tmpRoot, "outside.json");
    fs.writeFileSync(outside, JSON.stringify([]));
    cm.clearCompactions("../outside");
    expect(fs.existsSync(outside)).toBe(true); // 未删
  });
});
