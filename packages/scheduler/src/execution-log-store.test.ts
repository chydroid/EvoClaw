import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SchedulerExecutionStore } from "./execution-log-store";
import { asSqliteDatabase, type SqliteDatabaseLike } from "./run-log-store";

// better-sqlite3 是项目根级依赖；native binding 不可用时优雅跳过（与 run-log-store.test 同模式）。
function loadDatabase(): { new (path: string): SqliteDatabaseLike } | null {
  try {
    const Ctor = require("better-sqlite3") as { new (path: string): SqliteDatabaseLike };
    const probe = new Ctor(":memory:");
    try { probe.close?.(); } catch { /* ignore */ }
    return Ctor;
  } catch {
    return null;
  }
}

const DatabaseCtor = loadDatabase();

describe.skipIf(!DatabaseCtor)("SchedulerExecutionStore (sqlite)", () => {
  let db: SqliteDatabaseLike;
  let store: SchedulerExecutionStore;

  beforeEach(() => {
    db = new DatabaseCtor!(":memory:");
    store = new SchedulerExecutionStore(db);
    store.init();
  });

  afterEach(() => {
    try { db.close?.(); } catch { /* ignore */ }
  });

  it("init 幂等（重复调用不抛错）", () => {
    expect(() => store.init()).not.toThrow();
    expect(store.query()).toEqual([]);
  });

  it("recordExecution 写终态行（completed/failed）", () => {
    const runAt = new Date("2026-01-01T00:00:00Z");
    expect(store.recordExecution({
      taskId: "t1", runAt, status: "completed", durationMs: 1200, outputSummary: "ok",
    })).toBe(true);
    expect(store.recordExecution({
      taskId: "t1", runAt: new Date("2026-01-01T01:00:00Z"),
      status: "failed", durationMs: 50, error: "boom",
    })).toBe(true);

    const rows = store.query({ taskId: "t1", limit: 10 });
    expect(rows).toHaveLength(2);
    // 降序：新近在前
    expect(rows[0].status).toBe("failed");
    expect(rows[0].error).toBe("boom");
    expect(rows[1].status).toBe("completed");
    expect(rows[1].outputSummary).toBe("ok");
  });

  it("missed 行带 missedCount（③ missed ×N 台账）", () => {
    store.recordExecution({
      taskId: "t2",
      runAt: new Date("2026-01-01T00:00:00Z"),
      status: "missed",
      missedCount: 7,
      outputSummary: "missed ×7 (capped): collapsed into one catch-up run",
    });
    const rows = store.query({ taskId: "t2", status: "missed" });
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("missed");
    expect(rows[0].missedCount).toBe(7);
  });

  it("error/outputSummary 截断到 1KB（代理对安全）", () => {
    const long = "a".repeat(2000);
    store.recordExecution({ taskId: "t3", runAt: new Date(), status: "failed", error: long });
    const row = store.query({ taskId: "t3" })[0];
    expect(row.error).toHaveLength(1024);
  });

  it("status 过滤 + 时间范围", () => {
    const t0 = new Date("2026-01-01T00:00:00Z").getTime();
    store.recordExecution({ taskId: "t4", runAt: new Date(t0), status: "completed" });
    store.recordExecution({ taskId: "t4", runAt: new Date(t0 + 3_600_000), status: "failed" });

    expect(store.query({ taskId: "t4", status: "completed" })).toHaveLength(1);
    expect(store.query({ taskId: "t4", startedAfter: new Date(t0 + 1_800_000) })).toHaveLength(1);
    expect(store.query({ taskId: "t4", startedBefore: new Date(t0 + 1_800_000) })).toHaveLength(1);
  });

  it("stats：total/completed/failed/missed + failureRate", () => {
    store.recordExecution({ taskId: "t5", runAt: new Date(), status: "completed" });
    store.recordExecution({ taskId: "t5", runAt: new Date(), status: "completed" });
    store.recordExecution({ taskId: "t5", runAt: new Date(), status: "failed" });
    store.recordExecution({ taskId: "t5", runAt: new Date(), status: "missed", missedCount: 3 });
    const s = store.stats();
    expect(s.total).toBe(4);
    expect(s.completed).toBe(2);
    expect(s.failed).toBe(1);
    expect(s.missed).toBe(1);
    expect(s.failureRate).toBeCloseTo(0.25);
  });

  it("prune：30 天前的行被清理，新的保留", () => {
    const oldAt = new Date("2020-01-01T00:00:00Z");
    store.recordExecution({ taskId: "t6", runAt: oldAt, status: "completed" });
    store.recordExecution({ taskId: "t6", runAt: new Date(), status: "failed" });
    const pruned = store.prune();
    expect(pruned).toBe(1);
    const remaining = store.query({ taskId: "t6" });
    expect(remaining).toHaveLength(1);
    expect(remaining[0].status).toBe("failed");
  });

  it("asSqliteDatabase 守卫（非 Database 对象上抛）", () => {
    expect(() => asSqliteDatabase(null)).toThrow();
    expect(() => asSqliteDatabase({ foo: 1 })).toThrow();
  });
});
