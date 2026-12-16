/**
 * R38 后台复盘写入闸门测试：
 * - 来源标记沿异步调用链传递；
 * - 无人值守 review 只能 add/search，不能 patch/remove 既有记忆；
 * - 前台调用保持原有 patch/remove 能力。
 */

import { describe, it, expect } from "vitest";
import type { MemoryEntry } from "@evoclaw/core";
import { getReviewOrigin, guardReviewSkillAction, withReviewOrigin } from "../src/review-origin";
import { registerMemoryTools } from "../src/tools/memory-tools";

function makeEntry(id: string, content: string): MemoryEntry {
  const now = new Date("2026-11-13T00:00:00Z");
  return {
    id, type: "knowledge", content, embedding: null,
    metadata: {
      source: "agent", sessionId: "s-1", userId: "u-1",
      tags: [], importance: 0.5, associations: [], entities: [],
    },
    ttl: 0, createdAt: now, accessedAt: now,
  };
}

function createHarness() {
  const entries = new Map([makeEntry("m1", "stable fact A")].map((e) => [e.id, e]));
  const longTerm = {
    async get(id: string) { return entries.get(id); },
    async getAll() { return [...entries.values()]; },
    async delete(id: string) { return entries.delete(id); },
  };
  const memoryHub = {
    getLongTerm: () => longTerm,
    async remember(entry: MemoryEntry) {
      const created = { ...entry, id: "m2" };
      entries.set(created.id, created);
      return created;
    },
    async updateMemoryContent(id: string, content: string) {
      const existing = entries.get(id);
      if (!existing) return null;
      const updated = { ...existing, content };
      entries.set(id, updated);
      return updated;
    },
  };
  const handlers = new Map<string, (params: Record<string, unknown>) => Promise<Record<string, unknown>>>();
  registerMemoryTools({
    registry: { resolveService: (n: string) => (n === "memoryHub" ? memoryHub : undefined) },
    registerTool(_name: string, _def: unknown, handler: typeof handlers extends Map<string, infer H> ? H : never) {
      handlers.set("memory", handler);
    },
  } as never);
  const call = (params: Record<string, unknown>) => handlers.get("memory")!(params);
  return { entries, call };
}

describe("review-origin 来源标记", () => {
  it("默认来源是 foreground，且沿异步调用链传递", async () => {
    expect(getReviewOrigin()).toBe("foreground");
    await withReviewOrigin("background_review", async () => {
      expect(getReviewOrigin()).toBe("background_review");
      await Promise.resolve();
      expect(getReviewOrigin()).toBe("background_review");
    });
    expect(getReviewOrigin()).toBe("foreground");
  });

  it("review 禁止 create/install/uninstall/find_and_install/orchestrate，前台放行", async () => {
    for (const action of ["create", "install", "uninstall", "find_and_install", "orchestrate"]) {
      expect(guardReviewSkillAction(action)).toBeNull();
    }
    await withReviewOrigin("background_review", async () => {
      for (const action of ["create", "install", "uninstall", "find_and_install", "orchestrate"]) {
        expect(guardReviewSkillAction(action)).toContain("不允许");
      }
      expect(guardReviewSkillAction("execute")).toBeNull();
    });
  });
});

describe("后台 review 记忆写入闸门", () => {
  it("review 下 patch/remove 被拒，add 仍可追加", async () => {
    const { entries, call } = createHarness();
    await withReviewOrigin("background_review", async () => {
      const patched = await call({ action: "patch", id: "m1", old_string: "stable fact A", new_string: "changed" });
      expect(patched.success).toBe(false);
      expect(String(patched.error)).toContain("不允许 patch");

      const removed = await call({ action: "remove", id: "m1" });
      expect(removed.success).toBe(false);
      expect(String(removed.error)).toContain("不允许 remove");

      const added = await call({ action: "add", content: "new durable fact" });
      expect(added.success).toBe(true);
    });
    expect(entries.get("m1")?.content).toBe("stable fact A");
    expect(entries.has("m2")).toBe(true);
  });

  it("前台 patch/remove 能力不变", async () => {
    const { entries, call } = createHarness();
    expect((await call({ action: "patch", id: "m1", old_string: "stable fact A", new_string: "changed" })).success).toBe(true);
    expect(entries.get("m1")?.content).toBe("changed");
    expect((await call({ action: "remove", id: "m1" })).success).toBe(true);
    expect(entries.has("m1")).toBe(false);
  });
});
