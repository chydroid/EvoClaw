import { describe, expect, it } from "vitest";
import { batchExec, TransactionError } from "./sqlite-transaction";
import type { SqliteDb } from "./sqlite-pragma";

function makeDb(opts: {
  failFirstCommit?: boolean;
  failRollback?: boolean;
  failOnInsertCall?: number;
} = {}): SqliteDb & { statements: string[]; inTx: boolean } {
  let commitCount = 0;
  let insertCalls = 0;
  const db = {
    statements: [] as string[],
    inTx: false,
    exec(sql: string) {
      db.statements.push(sql);
      if (sql.startsWith("BEGIN")) {
        db.inTx = true;
        return;
      }
      if (sql.startsWith("COMMIT;")) {
        db.inTx = false;
        commitCount += 1;
        if (opts.failFirstCommit && commitCount === 1) throw new Error("SQLITE_BUSY: database is locked");
        return;
      }
      if (sql.startsWith("ROLLBACK;")) {
        if (opts.failRollback) throw new Error("rollback failed");
        db.inTx = false;
        return;
      }
      if (sql.startsWith("INSERT")) {
        insertCalls += 1;
        if (opts.failOnInsertCall === insertCalls) throw new Error("bad statement");
      }
    },
    prepare: () => { throw new Error("unused"); },
  };
  return db;
}

describe("R45 SQLite COMMIT 失败后的 provenRolledBack 与批量兜底", () => {
  it("COMMIT 失败且 ROLLBACK 成功 → batchExec 逐条重试保住其余语句", () => {
    const db = makeDb({ failFirstCommit: true });
    batchExec(db, ["INSERT INTO t VALUES (1)", "INSERT INTO t VALUES (2)"]);
    expect(db.statements.filter((s: string) => s.startsWith("INSERT"))).toEqual([
      "INSERT INTO t VALUES (1)", "INSERT INTO t VALUES (2)",
      "INSERT INTO t VALUES (1)", "INSERT INTO t VALUES (2)",
    ]);
    expect(db.inTx).toBe(false);
  });

  it("ROLLBACK 也失败 → 不重放，原 TransactionError 抛出", () => {
    const db = makeDb({ failFirstCommit: true, failRollback: true });
    let caught: unknown;
    try { batchExec(db, ["INSERT INTO t VALUES (1)"]); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(TransactionError);
    expect((caught as TransactionError).phase).toBe("commit");
    expect((caught as TransactionError).provenRolledBack).toBeUndefined();
    expect(db.statements.filter((s: string) => s.startsWith("INSERT"))).toHaveLength(1);
  });

  it("逐条重试时单条语句仍失败 → 抛出该条错误（仅这一条丢失）", () => {
    const db = makeDb({ failFirstCommit: true, failOnInsertCall: 4 });
    expect(() => batchExec(db, ["INSERT INTO t VALUES (1)", "INSERT INTO t VALUES (2)", "INSERT INTO t VALUES (3)"]))
      .toThrow("bad statement");
    expect(db.statements.filter((s: string) => s.startsWith("INSERT"))).toContain("INSERT INTO t VALUES (3)");
  });
});
