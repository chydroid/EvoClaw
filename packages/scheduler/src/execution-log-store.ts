/**
 * SchedulerExecutionStore — ScheduleManager 的 SQLite 执行台账（投递闭环）。
 *
 * 对标 hermes cron/executions.py 的执行台账：给「这个任务跑过没有、结果如何」
 * 一个重启后仍可审计的答案。ScheduleManager 的 runHistory 仅是内存环形
 * （1000→500），进程重启即全丢——台账把每次运行的终态落 SQLite。
 *
 * 设计原则（与 run-log-store.ts 同族）：
 *  - 不直接依赖 better-sqlite3 类型，接受外部传入的 Database 实例
 *  - 仅声明所用到的方法子集（SqliteDatabaseLike）
 *  - ScheduleManager 侧 best-effort 调用：写入失败不阻断调度主流程
 *
 * 与 RunLogStore（cron_run_logs）的差异：
 *  - RunLogStore 服务 CronScheduler（运行中的中间态 running→终态）
 *  - 本台账服务 ScheduleManager（生产主力），handler 跑完一次性写终态
 */

import type { SqliteDatabaseLike } from "./run-log-store";

// ── 类型 ──────────────────────────────────────────────────────────────────────

/** 台账中的一条执行记录（终态）。 */
export interface SchedulerExecutionRecord {
  /** 任务 ID。 */
  taskId: string;
  /** 运行开始时间。 */
  runAt: Date;
  /** 运行完成时间。 */
  completedAt?: Date;
  /**
   * 终态：completed / failed /
   * missed（③：错过的发生时刻账本行——机器停机/服务停止错过的 tick 在此可见，
   * 对标 hermes missed_runs 的 "missed ×N" 行；绝不静默丢槽位 #107485）
   */
  status: "completed" | "failed" | "missed" | "cancelled";
  /** 耗时（毫秒）。 */
  durationMs?: number;
  /** 失败错误（脱敏截断后）。 */
  error?: string;
  /** 输出摘要（截断后）。missed 行存 detail（如 "skipped, catch-up off"）。 */
  outputSummary?: string;
  /** ③：missed 行的错过发生时刻计数（missed ×N 的 N）。 */
  missedCount?: number;
}

/** 查询参数。 */
export interface SchedulerExecutionQuery {
  /** 按 taskId 过滤。 */
  taskId?: string;
  /** 按 status 过滤。 */
  status?: SchedulerExecutionRecord["status"];
  /** 仅返回 runAt >= startedAfter 的记录。 */
  startedAfter?: Date;
  /** 仅返回 runAt <= startedBefore 的记录。 */
  startedBefore?: Date;
  /** 返回记录上限（默认 100）。 */
  limit?: number;
}

/** 台账统计。 */
export interface SchedulerExecutionStats {
  total: number;
  completed: number;
  failed: number;
  missed: number;
  failureRate: number;
}

// ── 常量 ──────────────────────────────────────────────────────────────────────

/** 默认过期阈值（30 天）。 */
const DEFAULT_PRUNE_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** 默认查询上限。 */
const DEFAULT_QUERY_LIMIT = 100;
/** 错误/摘要字段最大长度（1KB，对齐 RunLogStore）。 */
const MAX_TEXT_LENGTH = 1024;

// ── SQLite 行结构 ────────────────────────────────────────────────────────────

interface ExecutionRow {
  id: number;
  task_id: string;
  run_at: number;
  completed_at: number | null;
  status: string;
  duration_ms: number | null;
  error: string | null;
  output_summary: string | null;
  missed_count: number | null;
}

/** 安全截断字符串，避免把代理对切成两半。 */
function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return [...s].slice(0, max).join("");
}

// ── Store ─────────────────────────────────────────────────────────────────────

export class SchedulerExecutionStore {
  constructor(private db: SqliteDatabaseLike) {}

  /** 初始化 schema（幂等：多次调用安全）。 */
  init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS scheduler_executions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        run_at INTEGER NOT NULL,
        completed_at INTEGER,
        status TEXT NOT NULL,
        duration_ms INTEGER,
        error TEXT,
        output_summary TEXT,
        missed_count INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_scheduler_exec_task ON scheduler_executions(task_id, run_at);
      CREATE INDEX IF NOT EXISTS idx_scheduler_exec_run_at ON scheduler_executions(run_at);
    `);
  }

  /**
   * 记录一次运行终态。
   * @returns 是否成功写入（best-effort，由调用方决定是否上抛）。
   */
  recordExecution(opts: {
    taskId: string;
    runAt: Date;
    completedAt?: Date;
    status: "completed" | "failed" | "missed" | "cancelled";
    durationMs?: number;
    error?: string;
    outputSummary?: string;
    /** ③：missed 行的错过发生时刻计数（missed ×N 的 N）。 */
    missedCount?: number;
  }): boolean {
    try {
      const stmt = this.db.prepare(
        `INSERT INTO scheduler_executions
         (task_id, run_at, completed_at, status, duration_ms, error, output_summary, missed_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      stmt.run(
        opts.taskId,
        opts.runAt.getTime(),
        opts.completedAt ? opts.completedAt.getTime() : null,
        opts.status,
        opts.durationMs ?? null,
        opts.error ? truncate(opts.error, MAX_TEXT_LENGTH) : null,
        opts.outputSummary ? truncate(opts.outputSummary, MAX_TEXT_LENGTH) : null,
        opts.missedCount ?? null,
      );
      return true;
    } catch {
      return false;
    }
  }

  /** 查询执行记录，按 runAt 降序。 */
  query(opts: SchedulerExecutionQuery = {}): SchedulerExecutionRecord[] {
    const where: string[] = [];
    const params: unknown[] = [];

    if (opts.taskId) {
      where.push("task_id = ?");
      params.push(opts.taskId);
    }
    if (opts.status) {
      where.push("status = ?");
      params.push(opts.status);
    }
    if (opts.startedAfter) {
      where.push("run_at >= ?");
      params.push(opts.startedAfter.getTime());
    }
    if (opts.startedBefore) {
      where.push("run_at <= ?");
      params.push(opts.startedBefore.getTime());
    }

    const limit = Math.max(0, opts.limit ?? DEFAULT_QUERY_LIMIT);
    const sql = `SELECT * FROM scheduler_executions
                 ${where.length > 0 ? "WHERE " + where.join(" AND ") : ""}
                 ORDER BY run_at DESC
                 LIMIT ?`;
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params) as ExecutionRow[];
    return rows.map((row) => decodeExecutionRow(row));
  }

  /** 统计信息。 */
  stats(): SchedulerExecutionStats {
    const row = this.db.prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN status = 'missed' THEN 1 ELSE 0 END) AS missed
       FROM scheduler_executions`,
    ).get() as
      | { total: number; completed: number | null; failed: number | null; missed: number | null }
      | undefined;

    const total = row?.total ?? 0;
    const completed = row?.completed ?? 0;
    const failed = row?.failed ?? 0;
    const missed = row?.missed ?? 0;
    return {
      total,
      completed,
      failed,
      missed,
      failureRate: total > 0 ? failed / total : 0,
    };
  }

  /** 清理过期记录（默认 30 天前）。返回被清理的记录数。 */
  prune(olderThanMs: number = DEFAULT_PRUNE_AGE_MS, now: Date = new Date()): number {
    const cutoff = now.getTime() - olderThanMs;
    const countStmt = this.db.prepare(
      `SELECT COUNT(*) AS c FROM scheduler_executions WHERE run_at < ?`,
    );
    const before = (countStmt.get(cutoff) as { c: number } | undefined)?.c ?? 0;
    this.db.prepare(`DELETE FROM scheduler_executions WHERE run_at < ?`).run(cutoff);
    return before;
  }
}

function decodeExecutionRow(row: ExecutionRow): SchedulerExecutionRecord {
  const record: SchedulerExecutionRecord = {
    taskId: row.task_id,
    runAt: new Date(row.run_at),
    status: row.status as SchedulerExecutionRecord["status"],
  };
  if (row.completed_at !== null && row.completed_at !== undefined) {
    record.completedAt = new Date(row.completed_at);
  }
  if (row.duration_ms !== null && row.duration_ms !== undefined) {
    record.durationMs = row.duration_ms;
  }
  if (row.error) record.error = row.error;
  if (row.output_summary) record.outputSummary = row.output_summary;
  if (row.missed_count !== null && row.missed_count !== undefined) {
    record.missedCount = row.missed_count;
  }
  return record;
}
