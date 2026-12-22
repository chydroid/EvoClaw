/**
 * 2026-12-22 审计修复回归：MemoryHost 持久化健壮性。
 * - 数组含 null 元素：`entry.id` 抛 TypeError，被外层 catch 吞掉后
 *   **其后**的条目全部丢失（无隔离）。
 * - 损坏 JSON：此前仅写一行 stderr 并以空集启动，之后 flush 把当前
 *   条目原子写回同路径，静默覆盖损坏原文件（原数据丢失）。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { MemoryHost } from "./memory-host-sdk";

describe("MemoryHost 持久化健壮性（2026-12-22 审计修复）", () => {
  let tmpDir: string;
  let storePath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-sdk-"));
    storePath = path.join(tmpDir, "memory-host.json");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function entry(id: string) {
    return {
      id,
      content: `content-${id}`,
      metadata: {},
      source: "test",
      scope: "global" as const,
      tags: [],
      priority: 5,
    };
  }

  it("数组含 null 元素时逐条容错，后续条目不丢失", () => {
    fs.writeFileSync(
      storePath,
      JSON.stringify([entry("a"), null, { id: "c", content: "x", metadata: {}, source: "t", scope: "global", tags: [], priority: 1 }]),
    );
    const host = new MemoryHost({ storePath, autoSaveMs: 0 });
    const ids = host.search({ scope: "all" }).map((e) => e.id);
    expect(ids).toContain("a");
    expect(ids).toContain("c");
  });

  it("损坏 JSON 隔离为 .bak 且 flush 拒绝覆盖原路径", () => {
    fs.writeFileSync(storePath, "{ this is not json !!!");
    const host = new MemoryHost({ storePath, autoSaveMs: 0 });

    // 原文件已被隔离（不残留损坏内容）
    const backups = fs.readdirSync(tmpDir).filter((f) => f.startsWith("memory-host.json.corrupt-"));
    expect(backups.length).toBe(1);

    // 添加条目触发落盘：loadCorrupted 置位后 flush 拒绝覆盖
    host.add(entry("new-1"));
    host.flush();
    expect(fs.existsSync(storePath)).toBe(false);

    // 恢复原文件后可正常加载
    fs.copyFileSync(path.join(tmpDir, backups[0]), storePath);
    const host2 = new MemoryHost({ storePath, autoSaveMs: 0 });
    expect(host2.search({ scope: "all" }).length).toBe(0);
  });
});
