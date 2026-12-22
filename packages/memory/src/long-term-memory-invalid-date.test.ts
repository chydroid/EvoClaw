/**
 * 2026-12-22 审计修复回归：LongTermMemoryStore.store() Invalid Date 防护。
 * `entry.createdAt || new Date()` 对 Invalid Date 不兜底（Invalid Date 为
 * truthy）——畸形时间戳产出的 Invalid Date 会让 saveToSqlite/saveToDisk
 * 的 toISOString() 抛错，JSON 落盘全部静默失败且条目永不过期（NaN 比较
 * 恒 false）。入口校验，无效时回退当前时间。
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import type { MemoryMetadata } from "@evoclaw/core";
import { LongTermMemoryStore } from "./long-term-memory";

const metadata: MemoryMetadata = {
  source: "test",
  sessionId: "sess-audit",
  userId: "user-audit",
  tags: [],
  importance: 0.5,
  associations: [],
  entities: [],
};

describe("LongTermMemoryStore Invalid Date（2026-12-22 审计修复）", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("Invalid Date createdAt 回退为有效时间，不毒化落盘", async () => {
    // fake timers：防抖落盘定时器不推进，避免写入真实 data/memory 目录
    vi.useFakeTimers();
    const store = new LongTermMemoryStore();
    const bad = new Date("not-a-date");
    expect(Number.isNaN(bad.getTime())).toBe(true);

    const entry = await store.store({
      id: "mem-bad-date",
      type: "knowledge",
      content: "test",
      embedding: null,
      metadata,
      ttl: 0,
      createdAt: bad,
      accessedAt: new Date(),
    });

    expect(Number.isFinite(entry.createdAt.getTime())).toBe(true);
    expect(Number.isNaN(entry.createdAt.getTime())).toBe(false);
  });

  it("有效 createdAt 原样保留，不误替换", async () => {
    vi.useFakeTimers();
    const store = new LongTermMemoryStore();
    const created = new Date("2026-01-01T00:00:00Z");
    const entry = await store.store({
      id: "mem-good-date",
      type: "knowledge",
      content: "test",
      embedding: null,
      metadata,
      ttl: 0,
      createdAt: created,
      accessedAt: new Date(),
    });
    expect(entry.createdAt.getTime()).toBe(created.getTime());
  });
});
