/**
 * missed-window — 停机错过的发生时刻（occurrence）账本与宽限窗口（对标 hermes cron/missed_runs.py）。
 *
 * hermes 不变量（cron/AGENTS.md）：「Every recurring occurrence is accounted for —
 * Never drop a slot silently (#107485)」。机器睡眠/服务停机错过的 tick 不能静默丢失：
 *  - 宽限窗口（grace）= 半周期 clamp [120s, 2h]；显式 graceMinutes=0 = 永不补跑（真值而非 unset）
 *  - catch_up 三态：任务级 true/false 覆盖；缺省继承全局 cron.catch_up_missed（默认 true）
 *  - 跳过/折叠的槽位都记账一行 missed ×N（运行历史显示缺口而非空白）
 *  - 计数封顶 1000 槽（超长停机 count 是下界不是精确值，标注 capped）
 *
 * 纯函数模块：不持有任何状态，供 ScheduleManager.start() 的停机窗口判定调用。
 */

import { CronExpression } from "./cron-scheduler";

// ── 常量 ──────────────────────────────────────────────────────────────────────

/** 宽限窗口下限（tick 容差；hermes ONESHOT_GRACE_SECONDS=120 同源）。 */
export const MIN_GRACE_MS = 120_000;
/** 宽限窗口上限（2h；hermes clamp）。 */
export const MAX_GRACE_MS = 2 * 60 * 60_000;
/** 补跑槽位计数上限（hermes _MAX_COUNTED_SLOTS=1000）。 */
export const MAX_COUNTED_SLOTS = 1000;
/** 补跑计数的墙钟上限（90 天；超过则分钟步数爆炸，标注 capped）。 */
export const MAX_WALK_MS = 90 * 24 * 60 * 60_000;

/**
 * 阶梯重试（unreachable）：唤醒瞬间断网这类「瞬态网络失败」免费自愈。
 * hermes cron/unreachable_retry.py 的 Cowork 式阶梯：自首次失败起 5/15/30min 三次重试
 * （相邻间隔 5m/10m/15m，此处直接存每步间隔，arm=第 1 步 5m、第 2 步 15m、第 3 步 30m）。
 * 仅 recurring、仅零副作用的瞬态失败（判据见 isTransientRunError）。
 */
export const UNREACHABLE_RETRY_OFFSETS_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000];

// ── 宽限窗口 ──────────────────────────────────────────────────────────────────

/** 半周期宽限窗口，clamp 到 [120s, 2h]。periodMs 非有限/非正时返回默认值（下限）。 */
export function resolveGraceMs(periodMs: number): number {
  if (!Number.isFinite(periodMs) || periodMs <= 0) return MIN_GRACE_MS;
  return Math.min(Math.max(periodMs / 2, MIN_GRACE_MS), MAX_GRACE_MS);
}

/**
 * catch_up 三态归一（对标 hermes jobs_tristate + missed_runs.job_catches_up）：
 *  - taskCatchUp 显式 true/false 优先
 *  - graceMinutes === 0 = 显式「跳过过期槽位」→ false（0 是真值，不是 unset）
 *  - 其余继承全局 defaultCatchUp（hermes cron.catch_up_missed 默认 true）
 */
export function resolveCatchUp(
  taskCatchUp: boolean | undefined,
  graceMinutes: number | undefined,
  defaultCatchUp: boolean,
): boolean {
  if (typeof taskCatchUp === "boolean") return taskCatchUp;
  if (graceMinutes !== undefined && graceMinutes === 0) return false;
  return defaultCatchUp;
}

// ── 周期估计 ──────────────────────────────────────────────────────────────────

/**
 * 估计 cron 表达式的周期（ms）：从 from 起算前两个发生时刻的间隔。
 * 无法估计（表达式异常）返回 0，调用方按 MIN_GRACE_MS 兜底。
 */
export function estimatePeriodMs(expr: string, from: Date): number {
  try {
    // 复用同包自研解析器（纯函数、支持 from 锚点，与 CronScheduler 行为一致）
    const first = CronExpression.nextDate(expr, from);
    if (!first) return 0;
    const second = CronExpression.nextDate(expr, first);
    if (!second) return 0;
    const period = second.getTime() - first.getTime();
    return period > 0 ? period : 0;
  } catch {
    return 0;
  }
}

// ── 错过槽位计数 ─────────────────────────────────────────────────────────────

export interface MissedCountResult {
  /** 命中的槽位数（含被折叠/跳过的那一次；达到封顶时为下界）。 */
  count: number;
  /** true = 触及封顶（count 是下界非精确值，hermes capped 语义）。 */
  capped: boolean;
  /** 最新一次错过的发生时刻（ms）；count=0 时为 undefined。 */
  lastMissedAt?: number;
}

/**
 * 统计 [fromMs, toMs] 区间内 expr 命中的发生时刻数。
 * 双封顶：MAX_COUNTED_SLOTS 槽 或 MAX_WALK_MS 墙钟（超长停机 count 为下界并标注 capped）。
 * 表达式无法解析时返回 0（不应发生——createTask 已校验）。
 */
/**
 * ★ R29（A11）：把绝对时刻投影到指定 IANA 时区的墙上钟字段。
 * CronExpression.matches 读 date.getHours()（宿主本地时区），任务级 timezone
 * 非宿主时区时 missed 窗口计数会整段漂移。Intl 分解出目标时区的年月日时分
 * 再匹配；无效时区回退宿主本地（与 node-cron 校验路径一致）。
 */
const ZONED_DTF_CACHE = new Map<string, Intl.DateTimeFormat | null>();
function zonedDtf(timezone: string): Intl.DateTimeFormat | null {
  if (ZONED_DTF_CACHE.has(timezone)) return ZONED_DTF_CACHE.get(timezone)!;
  let dtf: Intl.DateTimeFormat | null = null;
  try {
    dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
  } catch {
    dtf = null; // 无效时区名：回退宿主本地（与 node-cron 校验路径一致）
  }
  ZONED_DTF_CACHE.set(timezone, dtf);
  return dtf;
}

function zonedWallClock(date: Date, timezone?: string): Date {
  if (!timezone) return date;
  const fmt = zonedDtf(timezone);
  if (!fmt) return date;
  // ★ R42：复用 Intl 实例——nextOccurrenceMs 逐年逐分钟游走，旧写法每分钟
  //   重建一个 DateTimeFormat（构造成本远高于 formatToParts 本身）。
  const parts = fmt.formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  // 本地时间构造器生成「墙上钟投影」——CronExpression.matches 读本地 getters，
  // 故必须让本地 getters 返回目标时区的字段值（不能用 UTC setter）。
  const wall = new Date(value("year"), value("month") - 1, value("day"), value("hour"), value("minute"), 0, 0);
  return wall;
}

export function countMissedSlots(
  expr: string,
  fromMs: number,
  toMs: number,
  timezone?: string,
): MissedCountResult {
  let parser;
  try {
    parser = CronExpression.parse(expr);
  } catch {
    return { count: 0, capped: false };
  }

  const horizon = Math.min(toMs, fromMs + MAX_WALK_MS);
  const capped = toMs - fromMs > MAX_WALK_MS;
  let count = 0;
  let lastMissedAt: number | undefined;

  // 统计 [fromMs, toMs] 内（含 fromMs 所在分钟）expr 命中的发生时刻数。
  // 对标 hermes count_missed_slots(schedule, first, now)：first 到 now 含端点——
  // 首条错过的 occurrence（= 任务 nextRun）本身要计入。cron 发生时刻均在分钟边界
  // （second=0），故从 fromMs 所在分钟的起点开始逐分钟推进。
  const startMs = Math.floor(fromMs / 60_000) * 60_000;
  const cursor0 = startMs;
  const candidate = new Date(cursor0);
  candidate.setSeconds(0, 0);
  for (let cursor = cursor0; cursor <= horizon; cursor += 60_000) {
    candidate.setTime(cursor);
    const wall = zonedWallClock(candidate, timezone);
    if (parser.matches(wall)) {
      count += 1;
      lastMissedAt = cursor;
      if (count >= MAX_COUNTED_SLOTS) return { count, capped: true, lastMissedAt };
    }
  }
  return { count, capped, lastMissedAt };
}

// ── 瞬态失败判据（unreachable_retry 门）──────────────────────────────────────

/**
 * 判据（hermes unreachable_retry L624-631 的单用户退化）：仅「瞬态网络/DNS/连接类」
 * 错误才值得阶梯重跑——这类失败零副作用（没到达模型/没执行任何 handler 写路径）。
 * 非瞬态（handler 自身报错、EACCES、逻辑失败）绝不进入阶梯。
 */
const TRANSIENT_MARKERS =
  /(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ESOCKETTIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|EPROTO|ECONNABORTED|EUNDERRUNNING|fetch failed|socket hang up|network socket|connection reset|connection refused|TLS handshake|read EAGAIN)/i;

export function isTransientRunError(message?: string | null): boolean {
  if (!message) return false;
  return TRANSIENT_MARKERS.test(message);
}

/** 表达式指纹（hermes L682-689：用户直接改 tasks.json 换表达式后，旧阶梯不得继承）。 */
export function exprFingerprint(expr: string): string {
  // 简单稳定哈希（非加密）：表达式变化即指纹变化
  let h = 0x811c9dc5;
  for (let i = 0; i < expr.length; i++) {
    h ^= expr.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

/**
 * ★ R42：expr 在 fromMs **之后**的第一个发生时刻（绝对毫秒）。
 *
 * 存在的原因：schedule-manager.calculateNextRun 旧实现依赖
 * `cron.schedule(...).nextDate()`，而 node-cron 3.0.3 的 ScheduledTask
 * **没有 nextDate**（@types/node-cron 声明了它——类型撒谎）；调用抛 TypeError
 * 被 catch 吞成 undefined → 所有周期任务的 nextRun 从未被写入，reconcile
 * （`!task.nextRun` 直接跳过）、missed 账本、catchUp、Web UI「下次执行」自上线起全灭。
 * 这里改用本仓自带 cron-scheduler 解析器（与 countMissedSlots 同形态，逐分钟游走 +
 * 时区墙上钟投影），封顶 1 年。表达式无效或一年内无匹配 → null。
 */
export function nextOccurrenceMs(
  expression: string,
  fromMs: number,
  timezone?: string,
): number | null {
  let parser: CronExpression;
  try {
    parser = CronExpression.parse(expression);
  } catch {
    return null;
  }
  const MAX_STEPS = 366 * 24 * 60; // 1 年的分钟槽位
  const candidate = new Date(fromMs);
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1); // 严格晚于 fromMs
  for (let i = 0; i < MAX_STEPS; i++) {
    if (parser.matches(zonedWallClock(candidate, timezone))) return candidate.getTime();
    candidate.setMinutes(candidate.getMinutes() + 1);
  }
  return null;
}
