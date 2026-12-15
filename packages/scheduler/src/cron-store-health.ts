/**
 * Cron 存储健康度（Hermes cron/store_health.py 对齐）。
 *
 * 磁盘满/只读挂载会让每次 tasks.json 写入都失败；旧实现每个调用点各打印一行
 * stderr，然后继续派发任务 —— 没有耐久的 advance/claim，崩溃恢复和 at-most-once
 * 语义全部失效。本模块给每个 store 维护一条**进程内**降级记录：首次写失败进入
 * degraded 并只 WARN 一次，写成功即清除；降级期间跳过必然失败的 dispatch
 * advance/claim，并以最多每分钟一次的节流重新探测。状态通过 getStats() 暴露给
 * scheduler_list / doctor，供运维看到「为何任务不跑」而不是静默停摆。
 */

import * as fs from "fs";
import * as path from "path";

/** 触发降级的 errno（对齐 Hermes UNWRITABLE_ERRNOS）。 */
const UNWRITABLE_ERRNOS = new Set(["EROFS", "EACCES", "EPERM", "ENOSPC", "EDQUOT"]);
/** 重新探测间隔（ms，对齐 Hermes 60s）。 */
export const STORE_PROBE_INTERVAL_MS = 60_000;

/** 仅这些 errno 触发降级；未知错误仍记为失败但不吞掉调用方原有的 stderr 记录。 */
export function isUnwritableError(err: unknown): boolean {
  return UNWRITABLE_ERRNOS.has((err as NodeJS.ErrnoException | null)?.code ?? "");
}

export interface StoreDegradedRecord {
  store: string;
  since: number;
  error: string;
  /** 累计跳过的 (taskId, scheduledAt) 键，去重。 */
  skipped: Set<string>;
  /** 最近一次 dispatch 失败或重探测的单调时刻；null 表示尚未尝试 dispatch。 */
  lastProbe: number | null;
}

interface StoreState {
  degraded: StoreDegradedRecord | null;
  /** 刚结束的故障窗口保留到一次落盘扫描完成（避免 one-shot 在恢复瞬间被重复/漏跑）。 */
  recovered: StoreDegradedRecord | null;
}

const stores = new Map<string, StoreState>();

function stateFor(store: string): StoreState {
  let state = stores.get(store);
  if (!state) {
    state = { degraded: null, recovered: null };
    stores.set(store, state);
  }
  return state;
}

function describeError(err: unknown): string {
  const e = err as NodeJS.ErrnoException | null;
  return `${e?.code ?? "ERROR"}: ${e?.message ?? String(err)}`;
}

/** 一次写入失败：进入/更新降级记录。返回 true 表示这是本次故障的首条（调用方只 WARN 一次）。 */
export function noteUnwritable(store: string, err: unknown, consequence: string, site: string, skippedRuns: Iterable<string> = []): boolean {
  const state = stateFor(store);
  let entered = false;
  let record = state.degraded;
  if (!record) {
    const ended = state.recovered;
    state.recovered = null;
    record = state.degraded = {
      store,
      since: ended ? ended.since : Date.now(),
      error: describeError(err),
      skipped: new Set(ended?.skipped ?? []),
      lastProbe: null,
    };
    entered = true;
  }
  record.error = describeError(err);
  if (site === "advance" || site === "claim" || record.lastProbe !== null) {
    record.lastProbe = Date.now();
  }
  for (const key of skippedRuns) record.skipped.add(key);
  if (entered) {
    process.stderr.write(
      `[ScheduleManager] Cron store ${store} is unwritable (${record.error}); ${consequence}. ` +
      `Scheduled jobs are skipped until writes succeed again. Fix: free disk space, remount read-write, or fix permissions on ${store}\n`,
    );
  }
  return entered;
}

/** 一次成功的 jobs/tasks 落盘：清除降级记录（保留刚结束的窗口供恢复宽限判定）。 */
export function noteWritable(store: string): void {
  const state = stateFor(store);
  const record = state.degraded;
  if (!record) return;
  state.degraded = null;
  state.recovered = record;
  process.stderr.write(
    `[ScheduleManager] Cron store ${store} is writable again; ${record.skipped.size} skipped run(s) will catch up once each\n`,
  );
}

/** 降级记录的可序列化视图（getStats 用）。 */
export function degradedStatus(store: string): {
  degraded: boolean;
  error?: string;
  since?: string;
  skippedRuns: number;
} {
  const record = stateFor(store).degraded;
  if (!record) return { degraded: false, skippedRuns: 0 };
  return {
    degraded: true,
    error: record.error,
    since: new Date(record.since).toISOString(),
    skippedRuns: record.skipped.size,
  };
}

/**
 * 探测 store 是否恢复：尝试创建一个空探针文件，成功返回 null，失败返回错误。
 * 豁免 atomicWriteFile 约定：探针文件创建后立即删除，不承载任何持久状态，
 * 原子写（temp + fsync + rename）在此只会掩盖目标目录的真实写权限问题。
 */
function probe(store: string): NodeJS.ErrnoException | null {
  try {
    fs.mkdirSync(store, { recursive: true });
    const probePath = path.join(store, ".write-probe");
    fs.writeFileSync(probePath, "");
    fs.unlinkSync(probePath);
    return null;
  } catch (err) {
    return err as NodeJS.ErrnoException;
  }
}

/**
 * 调度派发的门禁：store 已知不可写且 60s 节流窗口内 → 跳过 advance/claim；
 * 窗口到期则真探测一次，成功放行（随后的 save 会确认恢复），失败继续跳。
 */
export function dispatchBlocked(store: string, skippedRuns: Iterable<string> = []): boolean {
  const record = stateFor(store).degraded;
  // 尚未在 dispatch 点失败过（首次失败来自 load/scan）：让 dispatch 尝试一次。
  if (!record || record.lastProbe === null) return false;
  const now = Date.now();
  const throttled = now - record.lastProbe < STORE_PROBE_INTERVAL_MS;
  const err = throttled ? null : probe(store);
  if (!throttled) record.lastProbe = now;
  // 节流内直接跳过（未真探测）和探测仍失败都要记 skipped 账，便于运维看到漏跑数。
  if (throttled || err) {
    if (err) record.error = describeError(err);
    for (const key of skippedRuns) record.skipped.add(key);
    return true;
  }
  return false;
}

/** 供测试隔离：清空所有 store 记录。 */
export function resetStoreHealth(): void {
  stores.clear();
}
