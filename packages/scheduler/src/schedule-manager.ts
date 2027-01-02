import { ServiceRegistry, EventBus, atomicWriteFileSync, readJsonArraySafe } from "@evoclaw/core";
import {
  degradedStatus,
  dispatchBlocked,
  isUnwritableError,
  noteUnwritable,
  noteWritable,
} from "./cron-store-health";
import * as cron from "node-cron";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import type { SchedulerExecutionStore } from "./execution-log-store";
import { CredentialGuard } from "./credential-guard";
import { sanitizePersistedError } from "./sanitize-persisted-error";
import { isValidIanaTimezone } from "./cron-protocol-conformance";
import { resolveZonedWallClockMs } from "./zone-offset";
import {
  resolveGraceMs,
  resolveCatchUp,
  estimatePeriodMs,
  countMissedSlots,
  UNREACHABLE_RETRY_OFFSETS_MS,
  isTransientRunError,
  exprFingerprint,
  MIN_GRACE_MS,
  nextOccurrenceMs,
} from "./missed-window";

export interface ScheduledTask {
  id: string;
  name: string;
  cronExpression: string;
  description: string;
  handlerType: "email_check" | "report_generate" | "browser_action" | "system_cleanup" | "custom" | "shell" | "agent_prompt";
  handlerConfig: Record<string, unknown>;
  enabled: boolean;
  lastRun?: Date;
  nextRun?: Date;
  runCount: number;
  errorCount: number;
  /** 连续失败次数（对标 hermes failure_streak） */
  failureStreak: number;
  maxRetries: number;
  retryDelayMs: number;
  lastError?: string;
  createdAt: Date;
  updatedAt: Date;
  /**
   * P7：派发前写入的「已认领窗口」。进程崩溃后重启时据此只补跑一次；
   * owner 存活且未过期时其他进程不得接手。
   */
  pendingSlot?: {
    /** 该次运行对应的计划触发时间（ISO） */
    scheduledAt: string;
    /** 认领时间（ISO） */
    stampedAt: string;
    /** 认领进程 PID */
    owner: number;
    /** true 表示这是重启后的恢复认领（只恢复一次） */
    recovered?: boolean;
  };
  /**
   * P7：每任务运行配额（EvoClaw 扩展，非 Hermes quota_hold）。
   * windowMs 窗口内最多 limit 次；未配置 = 不限制。
   */
  quota?: {
    windowMs: number;
    limit: number;
    windowStart?: string;
    used?: number;
  };
  /** P7：每任务时区（IANA）；未配置时回落全局 EVOCLAW_TIMEZONE */
  timezone?: string;
  /**
   * ③（对标 hermes catch_up 三态）：停机错过的发生时刻是否补跑一次。
   * true = 折叠补跑；false = 跳过过期槽位（记账 missed ×N 不执行）；
   * undefined = 继承全局 defaultCatchUp（缺省 true）。graceMinutes===0 隐含 false。
   */
  catchUp?: boolean;
  /**
   * ③（对标 hermes grace_minutes）：补跑宽限窗口覆盖（分钟）。
   * 缺省 = 半周期 clamp [120s, 2h]；0 = 永不补跑（真值，非 unset）。
   */
  graceMinutes?: number;
  /**
   * 一次性任务原语（治本「20 秒后做 X」类相对/绝对延迟需求）：
   * ISO 时间戳。设置后该任务在 runAt 触发**一次**并自动停用（不再周期重排），
   * 等价 hermes one_shot / 相对延迟语义。cronExpression 可留空（""）。
   * 与周期任务互斥：同时给了 runAt 时以 runAt 为准。
   *
   * R23A：接受绝对（带 Z/±HH:MM）或 naive（无偏移）两种形——
   * naive 按任务 `timezone`（回落 EVOCLAW_TIMEZONE / "Asia/Shanghai"）解释，
   * 落盘时钉死为绝对 Z 形（`resolveOneShotRunAtMs`），重启重挂不再二次解释。
   */
  runAt?: string;
  /**
   * R25（对标 hermes repeat）：周期任务最大**调度**运行次数，到点自动停用
   * （保留任务记录供 history/台账追溯，不删除）。
   * 一次性任务（runAt）天然一次，该字段被忽略。缺省 = 不限（forever）。
   * 与 quota（窗口内频次）正交：repeatCount 是总次数上限，quota 是滑动窗口限频。
   */
  repeatCount?: number;
  /** R25：repeatCount 已消耗的**调度**运行次数（跨重启持久；手动 extra fire 与阶梯重试不计数） */
  repeatCompleted?: number;
  /**
   * ③（对标 hermes unreachable_retry / R49 oneshot_retry）：瞬态网络失败的阶梯重试
   * （仅零副作用瞬态错误）。存下次重试时刻（ISO）+ 剩余步数；周期任务的表达式指纹
   * 变化即失效；一次性任务记录原 runAt 指纹，用户改时刻即失效。
   */
  unreachableRetry?: {
    nextRetryAt: string;
    attemptsLeft: number;
    exprFingerprint: string;
    /** 一次性任务专用：发起重试时所依据的 runAt，runAt 变更即作废旧阶梯。 */
    oneShotRunAt?: string;
  };
  /**
   * R20A（对标 hermes cron/monitor.py 的 job["monitor_state"]）：monitor hash 抑制门状态。
   * 仅 agent_prompt/custom（带 monitorScript/monitorUrl 源）任务使用——
   * hash 不变时抑制 agent run（silent no_change 台账），变了注入 bounded diff。
   */
  monitorState?: import("./cron-monitor").MonitorState | null;
}

/** P7：pendingSlot 超过该时长即视为过期（owner 可能假活/停滞） */
/** ★ R42：一次性时刻宽限 120s（对齐 hermes ONESHOT_GRACE_SECONDS=120）。 */
const ONESHOT_GRACE_MS = 120_000;

const PENDING_SLOT_TTL_MS = 300_000;

// ─── R23A（对齐 hermes 480722fe98d jobs_time.zone_for_job）─────────────────
// 一次性任务 naive 墙上钟戳按任务固定时区读；带偏移（Z / ±HH:MM）戳为绝对时刻不受影响。
const DEFAULT_SCHEDULER_TZ = "Asia/Shanghai";

/**
 * R23A：解析一次性任务 runAt（治本 naive 戳按 host 本地时区误读）。
 * - 带偏移 / Z（绝对时刻，如 2026-12-04T18:30:00Z）：直接 parse，时区不介入。
 * - 无偏移（naive 墙上钟，如 2026-12-04T09:00:00）：按
 *   `zone || EVOCLAW_TIMEZONE || "Asia/Shanghai"` 解释（与周期任务 node-cron
 *   回落链一致）——对齐 hermes「pinned 时区读 naive one-shot」。
 * - naive 且时区名不可识别（如 EVOCLAW_TIMEZONE 配错）：回落 host 本地 parse
 *   （与 node-cron 静默回退同语义；显式指定 task.timezone 已被 createTask 校验）。
 * @returns 绝对时刻 ms；不可解析时 NaN（调用方同既有 Invalid 门判定）
 */
/** 任务时区生效链：任务级 > EVOCLAW_TIMEZONE > Asia/Shanghai（单一真相）。 */
export function effectiveSchedulerTimezone(zone?: string): string {
  return zone || process.env.EVOCLAW_TIMEZONE || DEFAULT_SCHEDULER_TZ;
}

export function resolveOneShotRunAtMs(runAt: string, zone?: string): number {
  const trimmed = runAt.trim();
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
    return Date.parse(trimmed);
  }
  // 纯日期（"2026-12-04"）：ECMA 语义 = UTC 零点，不经时区介入（与 Date.parse 一致）
  if (!trimmed.includes(":")) return Date.parse(trimmed);
  const naiveAsUtc = Date.parse(trimmed + "Z");
  if (!Number.isFinite(naiveAsUtc)) return NaN;
  const tz = effectiveSchedulerTimezone(zone);
  try {
    // 单次偏移求值（探测点 = 墙上钟当 UTC）：常规墙上钟精确；
    // 两个 DST corner（每年各 1h 窗口）取标准语义：
    //   不存在墙上钟（gap）→ 按后段偏移平移（= Java/Python ZonedDateTime gap-shift）
    //   歧义墙上钟（fall-back 两次出现）→ 取较早一次（fold=0）
    return resolveZonedWallClockMs(naiveAsUtc, tz);
  } catch {
    return Date.parse(trimmed);
  }
}

export interface TaskRunResult {
  taskId: string;
  runAt: Date;
  success: boolean;
  duration: number;
  error?: string;
  output?: unknown;
}

export interface ScheduleStats {
  totalTasks: number;
  activeTasks: number;
  totalRuns: number;
  totalErrors: number;
  lastRun?: Date;
  /** Cron 存储健康度（Hermes store_health 对齐；不可写时任务派发被跳过）。 */
  storeHealth?: {
    degraded: boolean;
    error?: string;
    since?: string;
    skippedRuns: number;
  };
}

export class ScheduleManager {
  private tasks: Map<string, ScheduledTask> = new Map();
  private cronJobs: Map<string, cron.ScheduledTask> = new Map();
  /** 一次性任务（runAt 原语）：taskId → 定时器。触发一次后自动停用，不进 cronJobs。 */
  private oneShotTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  /**
   * ★ R29（A4/A5）：阶梯重试的活定时器（taskId → timer）。
   * 旧实现 armUnreachableRetry 只写磁盘、不挂 timer——运行中失败后 5/15/30min 阶梯
   * 永不到期（只有下次 start() 才检查）；start() 里挂的 timer 又是裸 setTimeout，
   * stop()/停用/删除任务均不清理（停机后仍会在后台触发），且无指纹复核。
   * 统一由本表管理：arm 即挂表，stop/变更/删除即清表（含指纹失效），到期单次触发。
   */
  private retryTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private runHistory: TaskRunResult[] = [];
  private handlers: Map<string, (task: ScheduledTask) => Promise<unknown>> = new Map();
  private runningTasks: Set<string> = new Set();
  /** A5（hermes cron/cancels 语义）：运行中任务的取消请求——taskId → {reason, cancelled} */
  private cancelRequests = new Map<string, { reason: string; cancelled: boolean; requested: boolean }>();
  private dataDir: string;
  private started = false;
  /** ★ R29（A10）：tasks.json 损坏已隔离 → fail-closed 停止写回，避免空任务集覆盖原数据。 */
  private loadCorrupted = false;
  private failureNudgeThreshold: number;
  /** 批次①：创建/更新路径的凭据泄露门禁（对标 hermes cron base_url 凭据阻断） */
  private credentialGuard: CredentialGuard;
  /** ③：全局 catch_up 缺省（任务级 catchUp/graceMinutes 优先，缺省回落此值） */
  private defaultCatchUp: boolean;
  /** P7：loadTasks 恢复的待补跑任务（start() 时执行一次） */
  private recoveredTaskIds = new Set<string>();
  /** ③：reconcileMissedOccurrences 新排入的 catch-up 补跑任务（与 P7 recoveredTaskIds 区分，防双跑） */
  private catchUpTaskIds = new Set<string>();
  /** ★ R42：运行期每 60s 扫描一次被睡眠/事件循环阻塞吞掉的迟到槽位（D1）。 */
  private reconcileTimer: ReturnType<typeof setInterval> | undefined;
  /**
   * 投递闭环：SQLite 执行台账。注入后 recordResult 把每次运行终态落盘，
   * getExecutionHistory 优先走台账（跨重启可审计）；未注入则行为与历史一致。
   */
  private executionStore?: SchedulerExecutionStore;

  constructor(
    private registry: ServiceRegistry,
    private eventBus: EventBus,
    options?: { dataDir?: string; failureNudgeThreshold?: number; executionStore?: SchedulerExecutionStore; defaultCatchUp?: boolean }
  ) {
    this.dataDir = options?.dataDir || path.join(process.cwd(), "data", "scheduler");
    // 2026-10-25 P2：连续失败审查阈值（对标 hermes cron.failure_nudge_threshold，默认 3）
    this.failureNudgeThreshold = options?.failureNudgeThreshold ?? 3;
    // ③：全局 catch_up 缺省（对标 hermes cron.catch_up_missed，默认 true）；
    // 任务级 catchUp/graceMinutes 优先，缺省回落此值。
    this.defaultCatchUp = options?.defaultCatchUp ?? true;
    this.credentialGuard = new CredentialGuard();
    if (options?.executionStore) {
      this.executionStore = options.executionStore;
      try {
        this.executionStore.init();
      } catch (err) {
        process.stderr.write(`[ScheduleManager] executionStore init failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  }

  /** 供外部（server）注入 SQLite 执行台账（幂等：init 已在构造/setter 内做）。 */
  setExecutionStore(store: SchedulerExecutionStore | undefined): void {
    this.executionStore = store;
    if (store) {
      try {
        store.init();
      } catch (err) {
        process.stderr.write(`[ScheduleManager] executionStore init failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  }

  async initialize(): Promise<void> {
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }
    await this.loadTasks();
  }

  registerHandler(
    handlerType: ScheduledTask["handlerType"],
    handler: (task: ScheduledTask) => Promise<void | unknown>
  ): void {
    this.handlers.set(handlerType, handler);
  }

  /**
   * 批次①：凭据泄露门禁（对标 hermes cron base_url 凭据阻断）。
   * handlerConfig 里若含明文 token/URL 内嵌凭据/已知 API key，按等级处置：
   * critical/high 阻断创建；medium/low 放行但发告警事件（不静默落盘）。
   */
  private assertCredentialsClean(name: string, handlerConfig: Record<string, unknown>): void {
    const scan = this.credentialGuard.scan({ name, handlerConfig });
    if (!scan.hasRisks) return;
    if (scan.maxRiskLevel === "critical" || scan.maxRiskLevel === "high") {
      const top = scan.warnings.find((w) => w.level === scan.maxRiskLevel);
      throw new Error(
        `任务配置含凭据泄露风险（${scan.maxRiskLevel}）：${top?.description ?? scan.warnings[0]?.description}。${top?.remediation ?? ""}`,
      );
    }
    // medium/low：放行但发告警，避免凭据静默落盘无人知晓
    this.eventBus.publish(
      "scheduler.credential_warning",
      {
        taskName: name,
        riskCount: scan.riskCount,
        maxRiskLevel: scan.maxRiskLevel,
        warnings: scan.warnings.map((w) => ({ level: w.level, type: w.type, fieldPath: w.fieldPath })),
      },
      "schedule-manager",
    );
  }

  createTask(options: {
    name: string;
    cronExpression?: string;
    description?: string;
    handlerType: ScheduledTask["handlerType"];
    handlerConfig?: Record<string, unknown>;
    maxRetries?: number;
    retryDelayMs?: number;
    enabled?: boolean;
    /** P7：任务时区（IANA），缺省回落全局 */
    timezone?: string;
    /** P7：每任务运行配额 */
    quota?: ScheduledTask["quota"];
    /** ③：停机错过是否补跑（三态；缺省继承全局 defaultCatchUp） */
    catchUp?: boolean;
    /** ③：补跑宽限窗口覆盖（分钟）；0 = 永不补跑（真值，非 unset） */
    graceMinutes?: number;
    /** R25（对标 hermes repeat）：周期任务最大调度运行次数，到点自动停用；缺省 = 不限 */
    repeatCount?: number;
    /**
     * 一次性任务原语（「20 秒后做 X」治本）：ISO 时间戳，到点触发一次后自动停用。
     * 给了 runAt 即可省略 cronExpression（存 ""，周期相关计算按「非周期」跳过）；
     * 同时给了 cronExpression 与 runAt 时以 runAt 为准（一次性语义，防周期重排）。
     * R23A：带 Z/±HH:MM 为绝对时刻；无偏移（naive）按 timezone（回落
     * EVOCLAW_TIMEZONE / "Asia/Shanghai"）解释，落盘钉死为 Z 形。
     */
    runAt?: string;
  }): ScheduledTask {
    const hasRunAt = options.runAt !== undefined;
    let pinnedRunAt: string | undefined;
    if (hasRunAt) {
      // R23A：naive 戳按 options.timezone（任务固定时区）解释，绝对戳原样
      const runAtMs = resolveOneShotRunAtMs(options.runAt as string, options.timezone);
      if (!Number.isFinite(runAtMs)) {
        throw new Error(`Invalid runAt: "${options.runAt}"（需 ISO 时间戳，如 2026-12-04T18:30:00Z；无偏移时刻按任务时区读）`);
      }
      // ★ R42：一次性时刻宽限 120s（hermes ONESHOT_GRACE_SECONDS）——超过 2 分钟前的一次性时刻
      // 不再无条件下发（休眠数小时后补发过时的「20 秒后开会」提醒毫无意义）；宽限内允许补跑。
      if (Date.now() - runAtMs > ONESHOT_GRACE_MS) {
        throw new Error(`runAt 已过去超过 120 秒（一次性宽限）：${options.runAt}；如需定时请给未来时刻`);
      }
      // 宽限内过去时刻允许创建后立即补跑，但拒绝过远的未来（防挂死定时器）
      if (runAtMs - Date.now() > 30 * 24 * 60 * 60_000) {
        throw new Error(`runAt 距现在超过 30 天：${options.runAt}（一次性任务上限）`);
      }
      // 钉死绝对时刻（Z 形）：重启重挂/台账读取不再经时区二次解释（对齐 hermes
      // jobs_time 落盘即 instant；naive 输入只在创建时解释一次）
      pinnedRunAt = new Date(runAtMs).toISOString();
    } else if (!options.cronExpression || !cron.validate(options.cronExpression)) {
      throw new Error(`Invalid cron expression: ${options.cronExpression ?? ""}`);
    }

    // 批次①：IANA 时区校验（此前死码 cron-protocol-conformance 的 isValidIanaTimezone
    // 首次接入生产路径）。非法时区会让 node-cron 静默回退，任务在错误墙上钟触发。
    if (options.timezone !== undefined && !isValidIanaTimezone(options.timezone)) {
      throw new Error(`Invalid IANA timezone: "${options.timezone}"（node-cron 会回退默认时区，任务将按错误墙上钟触发）`);
    }

    // 批次①：凭据门禁（阻断 critical/high）
    this.assertCredentialsClean(options.name, options.handlerConfig ?? {});

    // R25：repeatCount 仅周期任务生效且须为正整数（hermes normalize_repeat_value 同门）
    if (options.repeatCount !== undefined) {
      if (!Number.isInteger(options.repeatCount) || options.repeatCount < 1) {
        throw new Error(`Invalid repeatCount: ${options.repeatCount}（需正整数；一次性任务天然一次，无需设置）`);
      }
    }

    const id = `task-${crypto.randomUUID()}`;
    const task: ScheduledTask = {
      id,
      name: options.name,
      // 一次性任务 cronExpression 留空（""）；周期任务必填已校验
      cronExpression: hasRunAt ? "" : (options.cronExpression as string),
      description: options.description || "",
      handlerType: options.handlerType,
      handlerConfig: options.handlerConfig || {},
      enabled: options.enabled !== false,
      runCount: 0,
      errorCount: 0,
      failureStreak: 0,
      maxRetries: options.maxRetries ?? 3,
      retryDelayMs: options.retryDelayMs ?? 60000,
      nextRun: hasRunAt ? new Date(pinnedRunAt!) : this.calculateNextRun(options.cronExpression as string, effectiveSchedulerTimezone(options.timezone)),
      createdAt: new Date(),
      updatedAt: new Date(),
      ...(options.timezone ? { timezone: options.timezone } : {}),
      ...(options.quota ? { quota: options.quota } : {}),
      ...(options.catchUp !== undefined ? { catchUp: options.catchUp } : {}),
      ...(options.graceMinutes !== undefined ? { graceMinutes: options.graceMinutes } : {}),
      // R25：repeatCount 仅周期任务有意义（一次性任务天然一次，字段忽略）
      ...(options.repeatCount !== undefined && !hasRunAt ? {
        repeatCount: options.repeatCount,
        repeatCompleted: 0,
      } : {}),
      ...(hasRunAt ? { runAt: pinnedRunAt! } : {}),
    };

    this.tasks.set(id, task);
    this.saveTasks();

    if (this.started && task.enabled) {
      if (hasRunAt) this.armOneShot(task);
      else this.startTask(task);
    }

    this.eventBus.publish(
      "scheduler.task_created",
      { taskId: id, name: task.name, cronExpression: task.cronExpression, ...(hasRunAt ? { runAt: pinnedRunAt! } : {}) },
      "schedule-manager"
    );

    return { ...task };
  }

  /**
   * 一次性任务（runAt）：挂 unref 定时器到点触发一次，随后自动停用。
   * 定时器触发走 runTask("manual")——extra_fire 语义：不占 pendingSlot 认领窗口、
   * 不耗配额（与 hermes 一次性/相对延迟任务「错过即补、不补跑」一致）。
   * 重启存活：loadTasks 恢复时由 start() 统一重挂（过去时刻立即触发、未来时刻挂定时器）。
   */
  private armOneShot(task: ScheduledTask): void {
    // R24S：三重守门治本一次性任务「幽灵再触发」族（S1/S2 同根因）：
    // 1. runningTasks 守卫——updateTask 在首跑 in-flight 时重挂定时器会变成
    //    delay=0 的第二发（首跑的 .then(completeOneShot) 与新定时器双双触发）；
    //    首跑结束后任务已被 completeOneShot 停用，无需再挂。
    // 2. 定时器触发时复查任务仍存在——deleteTask/updateTask 与触发竞争时
    //    （回调已出 oneShotTimers 表、runTask 尚未入 runningTasks 的窗口），
    //    已删任务不得再执行（孤儿对象跑 handler + 台账/事件记账给不存在的任务）。
    if (!task.runAt || this.cronJobs.has(task.id) || this.oneShotTimers.has(task.id)) return;
    if (this.runningTasks.has(task.id)) return;
    // ★ R49（对标 hermes oneshot_retry.park 重写 run_at）：瞬态失败后一次性任务的
    //   runAt 仍保留、enabled 仍为 true，由 5/15/30min 阶梯独占排程。此时若 start()
    //   重启或 updateTask 再走 armOneShot，delay=0 会立即重发一次（与阶梯定时器
    //   双跑，提前于 5min 退避窗口）。挂有阶梯时直接返回，运行权交给 armRetryTimer；
    //   阶梯终结时 runUnreachableRetry 会调 completeOneShot 停用并消耗 runAt。
    if (task.unreachableRetry) return;
    // R23A：经解析器（带偏移戳直接 parse、naive 按任务时区）——与 createTask 同源，
    // 即便磁盘上是旧版存下的 naive 值也按 task.timezone 解释，不裸 Date.parse 二次漂移
    // ★ R28（Node setTimeout 32 位溢出族）：createTask 允许 runAt 距今最多 30 天，
    //   但 setTimeout delay > 2^31-1ms（~24.85 天）会被截断为 **1ms** —— 26~30 天的
    //   一次性任务创建成功却立刻触发并被 completeOneShot 消耗，永远不在目标时刻执行。
    //   复用 CronScheduler 的「分段重挂 + 每段重算剩余」口径（对齐 hermes 按 due 时间扫描，
    //   不依赖定时器整数宽度）；重算也让中途改 runAt 的任务自动顺延到新时刻。
    const MAX_TIMER_DELAY = 2_000_000_000; // ~23 天，安全低于 2^31-1
    const armWithCap = (): void => {
      const delay = Math.max(0, resolveOneShotRunAtMs(task.runAt!, task.timezone) - Date.now());
      const capped = Math.min(delay, MAX_TIMER_DELAY);
      const timer = setTimeout(() => {
        // 仅当表里仍是本段定时器才继续：并发 updateTask 可能已重挂新定时器。
        if (this.oneShotTimers.get(task.id) !== timer) return;
        this.oneShotTimers.delete(task.id);
        if (capped < delay) {
          // 尚未到点：重新计算剩余（含中途改 runAt 的情况），继续分段等待。
          armWithCap();
          return;
        }
        // R24S：删除/停用竞态守门（S1）——回调出表后 runTask 尚未入 runningTasks
        // 的窗口内，deleteTask/updateTask(enabled:false) 都合法；已删/停用任务不得再执行。
        const live = this.tasks.get(task.id);
        if (!live || !live.enabled) return;
        // 到点时复查 runAt 未被改到未来（分段期间 updateTask 可能重排）
        if (task.runAt && resolveOneShotRunAtMs(task.runAt, task.timezone) > Date.now()) {
          armWithCap();
          return;
        }
        // ★ R42：休眠/停机导致超 120s 宽限才唤醒的一次性任务：停用 + 记 missed（不补发过时的提醒），
        // 对齐 hermes retire_expired_oneshot（catchUp=true 显式开启的例外）。
        if (task.runAt && resolveOneShotRunAtMs(task.runAt, task.timezone) + ONESHOT_GRACE_MS < Date.now()
            && !resolveCatchUp(task.catchUp, task.graceMinutes, this.defaultCatchUp)) {
          task.lastError = `One-shot scheduled time missed by more than 120s grace; retired without firing`;
          this.completeOneShot(task);
          this.recordExecution(task.id, {
            taskId: task.id, runAt: new Date(), success: false, duration: 0,
            error: "missed: one-shot past 120s grace (catch-up off)",
          }, "missed");
          this.saveTasksSync();
          return;
        }
        // firedRunAt 必须在触发时捕获（task 是活对象；in-flight 期间用户可能已改 runAt）
        const firedRunAt = task.runAt;
        // ★ R49 自查（F5）：一次性定时触发用独立 "oneshot" 触发语义——与手动 run-now
        //（"manual" extra_fire）区分：手动 run-now 不得挂阶梯也不得清阶梯（测试触发失败
        // 不该在后台反复重放），只有本定时触发才允许进入 5/15/30min 阶梯资格。
        void this.runTask(task, "oneshot").then(() => {
          // R49：一次性任务的瞬态失败已挂 5/15/30min 阶梯重试——此时不得停用/清 runAt
          //（hermes oneshot_retry.park）。若未挂阶梯则照常消耗本次机会。
          if (task.unreachableRetry && this.tasks.get(task.id) === task) return;
          this.completeOneShot(task, firedRunAt);
        }).catch((err: unknown) => {
          process.stderr.write(`[ScheduleManager] one-shot run failed for "${task.id}": ${err}\n`);
          this.completeOneShot(task, firedRunAt);
        });
      }, capped);
      timer.unref?.();
      this.oneShotTimers.set(task.id, timer);
    };
    armWithCap();
  }

  /**
   * 一次性任务完成后停用（保留任务记录供 history 追溯，不删除）。
   * R24S/S3：清除 runAt 排程字段——注释早已承诺「清除」但旧代码没做：
   * runAt 残留 + enabled 翻回 true（用户重新启用）会经 armOneShot 以 delay=0
   * **立即重放已完成的任务**。终态语义：完成即消耗掉 runAt，再触发须显式给新时刻。
   *
   * @param firedRunAt 本次触发的 runAt。若首跑 in-flight 期间用户 updateTask 改了
   *   runAt（重排语义），则**不**消耗新时刻——任务保持 enabled 并在新时刻重挂。
   */
  private completeOneShot(task: ScheduledTask, firedRunAt?: string): void {
    // R24S：任务在首跑 in-flight 期间被删除 → 不触碰孤儿对象、不发事件、不落盘
    if (!this.tasks.has(task.id)) return;

    // R24S/S3：首跑 in-flight 期间用户重排了 runAt（仍是一次性、给了新时刻）：
    // 旧时刻已被本次跑消耗，runningTasks 此刻已清，可安全重挂新时刻。
    if (firedRunAt !== undefined && task.runAt && task.runAt !== firedRunAt && !task.cronExpression) {
      if (task.enabled) this.armOneShot(task);
      return;
    }

    // R24S：首跑 in-flight 期间用户把任务转回了周期任务（runAt 清空 + cron 生效）：
    // updateTask 已重挂 cron；这里只消耗掉一次性时刻，不动 enabled、不停 cron
    //（旧代码的无条件停用会误杀用户刚转好的周期任务——S3 族的同根延伸）。
    if (task.cronExpression) {
      task.runAt = undefined;
      this.saveTasks();
      return;
    }

    // 正常终态：一次性跑完 → 停用 + 消耗 runAt（有阶梯重试待跑时除外）
    //（旧代码不清 runAt：runAt 残留 + enabled 翻回 true 会经 armOneShot
    // 以 delay=0 **立即重放已完成任务**。再触发须显式给新时刻。）
    if (!this.tasks.has(task.id)) return;
    if (task.unreachableRetry) {
      this.saveTasks();
      return;
    }
    task.enabled = false;
    task.runAt = undefined;
    task.nextRun = undefined;
    task.updatedAt = new Date();
    this.stopTask(task.id);
    this.saveTasks();
    this.eventBus.publish(
      "scheduler.one_shot_completed",
      { taskId: task.id, name: task.name },
      "schedule-manager",
    );
  }

  updateTask(
    taskId: string,
    updates: Partial<Pick<ScheduledTask, "name" | "cronExpression" | "description" | "handlerType" | "handlerConfig" | "enabled" | "maxRetries" | "retryDelayMs" | "timezone" | "quota" | "catchUp" | "graceMinutes" | "runAt" | "repeatCount">>
  ): ScheduledTask | null {
    const task = this.tasks.get(taskId);
    if (!task) return null;

    const wasEnabled = task.enabled;
    const cronChanged = updates.cronExpression && updates.cronExpression !== task.cronExpression;

    // ★ S1（2026-12-21 审计）：runAt 与周期互斥、以 runAt 为准（同 createTask 语义：
    //   cronExpression 存 ""）。此前 updateTask 写入 runAt 后 cronExpression 仍在，
    //   isOneShot 判 false → startTask 用 cron 重算 nextRun，runAt 被**静默丢弃**、
    //   一次性时刻永不触发。现：给 runAt 即转一次性——cronExpression 清空
    //   （含本次更新带的），cron 校验仅在未给 runAt 时执行。
    const runAtProvided = updates.runAt !== undefined && updates.runAt !== "";
    if (updates.cronExpression !== undefined && !runAtProvided) {
      if (!cron.validate(updates.cronExpression)) {
        throw new Error(`Invalid cron expression: ${updates.cronExpression}`);
      }
    }

    // 一次性原语：runAt 变更（含删除）时按 createTask 同门校验 ISO 时间戳
    let pinnedUpdateRunAt: string | undefined;
    let clearRunAt = false;
    if (updates.runAt !== undefined) {
      const raw = updates.runAt;
      if (!raw) {
        // R24S/S4："" 是文档承诺的「转回周期任务」路径——旧代码在此直接抛错，
        // 且「需同时给 cronExpression」的提示其实救不了（抛在前、cron 判断在后），
        // 模型被错误文案引导反复重试同一失败调用。现：清空 runAt，任务必须
        // 有周期表达式（现存或本次更新提供）否则明确报「无调度原语」。
        const cronAfterUpdate = updates.cronExpression ?? task.cronExpression;
        if (!cronAfterUpdate) {
          throw new Error(`runAt 置空转回周期任务需有 cronExpression（本次给或任务现存）`);
        }
        clearRunAt = true;
      } else {
        // R23A：naive 戳按「本次更新后的有效时区」解释（updates.timezone 优先，回落任务现存时区），
        // 对齐 createTask 与 hermes zone_for_job；绝对戳原样
        const ms = resolveOneShotRunAtMs(raw, updates.timezone ?? task.timezone);
        if (!Number.isFinite(ms)) {
          throw new Error(`Invalid runAt: "${raw}"（需 ISO 时间戳；无偏移时刻按任务时区读）`);
        }
        if (Date.now() - ms > ONESHOT_GRACE_MS) {
          throw new Error(`runAt 已过去超过 120 秒（一次性宽限）：${raw}；如需定时请给未来时刻`);
        }
        if (ms - Date.now() > 30 * 24 * 60 * 60_000) {
          throw new Error(`runAt 距现在超过 30 天：${raw}（一次性任务上限）`);
        }
        // 钉死绝对时刻（Z 形）：落盘 / armOneShot / 台账不再经时区二次解释
        pinnedUpdateRunAt = new Date(ms).toISOString();
        task.nextRun = new Date(ms);
      }
    }

    // 批次①：IANA 时区校验（与 createTask 双门同验，防 update 旁路静默平移）
    if (updates.timezone !== undefined && !isValidIanaTimezone(updates.timezone)) {
      throw new Error(`Invalid IANA timezone: "${updates.timezone}"`);
    }

    // 过滤危险键防止原型污染
    const safeUpdates = Object.fromEntries(
      Object.entries(updates).filter(([k]) => k !== "__proto__" && k !== "constructor" && k !== "prototype")
    );
    // R23A：runAt 以钉死的绝对时刻覆盖 raw naive 串（与 createTask 落盘形态一致）
    if (pinnedUpdateRunAt !== undefined) {
      safeUpdates.runAt = pinnedUpdateRunAt;
      // ★ S1：runAt 生效即转一次性——cronExpression 清空（同 createTask 落盘形态，
      //   防 startTask 用旧 cron 重算 nextRun 把 runAt 静默丢弃）
      safeUpdates.cronExpression = "";
      task.cronExpression = "";
    }
    // R24S/S4：runAt 清空（转回周期任务）——safeUpdates 里的 runAt: "" 必须删掉，
    // 否则 Object.assign 会把它写回 task（runAt 残留会让「重新启用」经 armOneShot
    // 以 delay=0 立即重放已完成任务，S3 族），改直接删 task.runAt 键。
    if (clearRunAt) {
      delete safeUpdates.runAt;
      delete task.runAt;
      task.nextRun = undefined;
    }
    // ★ 2026-12-22 审计修复 S1 补全：互斥必须双向生效。此前仅处理「给
    // runAt → 清 cron」，反向（给 cron → 清 runAt）缺失：一次性任务
    // `updateTask({ cronExpression })` 后 runAt 仍残留，任务记录/落盘
    // 形态自相矛盾（runAt 永不触发却保留），下游按 runAt 判一次性会
    // 得到错误语义。cron 生效即转周期——runAt 与 nextRun 清空，与
    // pinnedUpdateRunAt 分支对称。
    if (cronChanged && !runAtProvided && task.runAt) {
      delete task.runAt;
      task.nextRun = undefined;
    }
    // 批次①：凭据门禁——handlerConfig 变更时同 createTask 双门同验（防 update 旁路）
    if (updates.handlerConfig) {
      this.assertCredentialsClean(task.name, updates.handlerConfig);
    }
    // R25：repeatCount 更新门（hermes normalize_repeat_value 同语义：缺省 = 不限）。
    // 改动 repeatCount 或「停用→重新启用」= 重新排程（hermes re-arm 语义），计数重置。
    if (updates.repeatCount !== undefined) {
      if (!Number.isInteger(updates.repeatCount) || updates.repeatCount < 1) {
        throw new Error(`Invalid repeatCount: ${updates.repeatCount}（需正整数；缺省 = 不限）`);
      }
      task.repeatCompleted = 0;
    } else if (wasEnabled === false && updates.enabled === true && task.repeatCount !== undefined) {
      task.repeatCompleted = 0;
    }
    Object.assign(task, safeUpdates, { updatedAt: new Date() });

    const isOneShot = task.enabled && !!task.runAt && !task.cronExpression;

    if (this.started) {
      this.stopTask(taskId);
      // 清一次性定时器（stopTask 已清 cronJob；oneShotTimers 单独清）
      const timer = this.oneShotTimers.get(taskId);
      if (timer) { clearTimeout(timer); this.oneShotTimers.delete(taskId); }
      // ★ R29（A5）：变更时旧阶梯失效（指纹/表达式可能变了），先清定时器
      this.clearRetryTimer(taskId);
      if (task.unreachableRetry && exprFingerprint(task.cronExpression) !== task.unreachableRetry.exprFingerprint) {
        task.unreachableRetry = undefined;
      }
      // R49：一次性任务重排 runAt 后旧阶梯作废（不再补跑旧时刻）
      if (isOneShot && task.unreachableRetry && task.unreachableRetry.oneShotRunAt !== task.runAt) {
        task.unreachableRetry = undefined;
      }

      if (cronChanged && !isOneShot) {
        task.nextRun = this.calculateNextRun(task.cronExpression, effectiveSchedulerTimezone(task.timezone));
      }

      if (task.enabled) {
        if (isOneShot) this.armOneShot(task);
        else this.startTask(task);
        // ★ R29（A5）：更新路径清表后，未失效的阶梯必须重新挂表，
        // 否则「改了描述」也会永久丢掉 5/15/30min 重试。
        if (task.unreachableRetry) this.armRetryTimer(task);
      }
    } else if (wasEnabled && updates.enabled === false) {
      this.stopTask(taskId);
      const timer = this.oneShotTimers.get(taskId);
      if (timer) { clearTimeout(timer); this.oneShotTimers.delete(taskId); }
      this.clearRetryTimer(taskId);
    }

    this.saveTasks();
    return { ...task };
  }

  deleteTask(taskId: string): boolean {
    this.stopTask(taskId);
    const timer = this.oneShotTimers.get(taskId);
    if (timer) { clearTimeout(timer); this.oneShotTimers.delete(taskId); }
    this.clearRetryTimer(taskId);
    const removed = this.tasks.delete(taskId);
    if (removed) {
      this.saveTasks();
      this.eventBus.publish(
        "scheduler.task_deleted",
        { taskId },
        "schedule-manager"
      );
    }
    return removed;
  }

  getTask(taskId: string): ScheduledTask | undefined {
    const task = this.tasks.get(taskId);
    return task ? { ...task } : undefined;
  }

  listTasks(): ScheduledTask[] {
    return [...this.tasks.values()].map((t) => ({ ...t }));
  }

  getStats(): ScheduleStats {
    const tasks = [...this.tasks.values()];
    return {
      totalTasks: tasks.length,
      activeTasks: tasks.filter((t) => t.enabled).length,
      totalRuns: tasks.reduce((sum, t) => sum + t.runCount, 0),
      totalErrors: tasks.reduce((sum, t) => sum + t.errorCount, 0),
      lastRun: this.runHistory.length > 0
        ? this.runHistory[this.runHistory.length - 1].runAt
        : undefined,
      storeHealth: degradedStatus(this.dataDir),
    };
  }

  getRunHistory(taskId?: string, limit = 50): TaskRunResult[] {
    let history = this.runHistory;
    if (taskId) {
      history = history.filter((r) => r.taskId === taskId);
    }
    if (limit <= 0) return [];
    return history.slice(-limit);
  }

  /**
   * 投递闭环：持久执行历史（SQLite 台账）。
   * 与 getRunHistory（内存，重启即丢）互补——本方法重启后仍可读。
   * 未注入 executionStore 时回退到内存历史（向后兼容）。
   * @returns 新近记录在前
   */
  getExecutionHistory(
    taskId?: string,
    limit = 100,
  ): Array<{ taskId: string; runAt: Date; completedAt?: Date; status: "completed" | "failed" | "missed" | "cancelled"; durationMs?: number; error?: string; outputSummary?: string; missedCount?: number }> {
    if (this.executionStore) {
      try {
        return this.executionStore.query({ taskId, limit });
      } catch (err) {
        process.stderr.write(`[ScheduleManager] executionStore query failed, falling back to memory: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    // 回退：从内存 runHistory 映射
    let history = this.runHistory;
    if (taskId) history = history.filter((r) => r.taskId === taskId);
    return history
      .slice(-Math.max(0, limit))
      .map((r) => ({
        taskId: r.taskId,
        runAt: r.runAt,
        completedAt: r.runAt,
        status: r.success ? ("completed" as const) : ("failed" as const),
        durationMs: r.duration,
        error: r.error,
        outputSummary: r.output != null ? String(r.output).slice(0, 1024) : undefined,
      }));
  }

  /** 持久执行台账统计（未注入时返回全 0）。 */
  getExecutionStats(): { total: number; completed: number; failed: number; failureRate: number } {
    if (!this.executionStore) return { total: 0, completed: 0, failed: 0, failureRate: 0 };
    try {
      return this.executionStore.stats();
    } catch (err) {
      process.stderr.write(`[ScheduleManager] executionStore stats failed: ${err instanceof Error ? err.message : String(err)}\n`);
      return { total: 0, completed: 0, failed: 0, failureRate: 0 };
    }
  }

  /** 清理过期执行记录（默认 30 天）。 */
  pruneExecutions(olderThanMs = 30 * 24 * 60 * 60 * 1000): number {
    if (!this.executionStore) return 0;
    try {
      return this.executionStore.prune(olderThanMs);
    } catch (err) {
      process.stderr.write(`[ScheduleManager] executionStore prune failed: ${err instanceof Error ? err.message : String(err)}\n`);
      return 0;
    }
  }

  /**
   * 投递闭环：把一次运行终态写入 SQLite 台账（best-effort，缺 store 或写失败均不阻断）。
   * @param statusOverride R24S/S6：非 handler 终态的记账（如配额 skipped tick → "missed" 行），
   *   缺省按 result.success 推导 completed/failed。
   */
  private recordExecution(taskId: string, result: TaskRunResult, statusOverride?: "missed" | "cancelled"): void {
    if (!this.executionStore) return;
    try {
      this.executionStore.recordExecution({
        taskId,
        runAt: result.runAt,
        completedAt: new Date(),
        status: statusOverride ?? (result.success ? "completed" : "failed"),
        durationMs: result.duration,
        // ★ R28：与 tasks.json lastError 同源脱敏——此前台账 error 只截断不脱敏，
        //   Bearer/sk-* 凭据留在 SQLite 里经 /api/scheduler/executions 泄漏。
        error: sanitizePersistedError(result.error),
        outputSummary:
          result.output == null
            ? undefined
            : typeof result.output === "string"
              ? result.output
              : JSON.stringify(result.output),
      });
    } catch (err) {
      process.stderr.write(`[ScheduleManager] executionStore recordExecution failed for "${taskId}": ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  /**
   * A5（对齐 hermes cronjob action=cancel）：协作式取消**当前正在运行**的一次执行。
   * - 只认 running 中的任务；无在飞执行 → false（幂等 no-op，不报错）。
   * - 第一次请求的 reason 生效（first wins）；不触碰排程/启用状态/nextRun。
   * - 在飞 handler 在下一个检查点（重试前 / handler 完成时）感知 cancelled：
   *   不 arm 重试、不写失败台账、不增 failureStreak；台账落 cancelled 行。
   */
  cancelRunningTask(taskId: string, reason = "operator request"): boolean {
    if (!this.runningTasks.has(taskId)) return false;
    const existing = this.cancelRequests.get(taskId);
    if (!existing) this.cancelRequests.set(taskId, { reason, cancelled: false, requested: true });
    return true;
  }

  private isCancelRequested(taskId: string): boolean {
    const req = this.cancelRequests.get(taskId);
    return !!req && (req.cancelled || !!req.requested);
  }

  async executeTask(taskId: string): Promise<TaskRunResult> {
    const task = this.tasks.get(taskId);
    if (!task) {
      return {
        taskId,
        runAt: new Date(),
        success: false,
        duration: 0,
        error: "Task not found",
      };
    }

    // 批次①（对标 hermes extra_fire）：手动 run-now 是 EXTRA fire——不耗配额、不占
    // pendingSlot/认领窗口、不动排程 nextRun；但仍记录执行台账与内存历史（用户可见）。
    // 原实现让手动执行也过 consumeQuota 门（P7 计划允许的「统一过 quota」），与 hermes
    // 语义相悖：测试触发一个带配额的任务会白白烧掉窗口内的一次预算。
    return this.runTask(task, "manual");
  }

  /**
   * 批次①：按「调度触发」语义运行一次（配额门 + pendingSlot 认领窗口），即 node-cron tick
   * 走到任务时调用的路径。暴露为公共 seam 供测试确定性驱动调度分支（手动 executeTask
   * 走 extra_fire 不耗配额，两者语义自此分离，对齐 hermes extra_fire 与调度 tick 的区分）。
   */
  async triggerScheduled(taskId: string): Promise<TaskRunResult> {
    const task = this.tasks.get(taskId);
    if (!task) {
      return {
        taskId,
        runAt: new Date(),
        success: false,
        duration: 0,
        error: "Task not found",
      };
    }
    return this.runTask(task, "scheduled");
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    // P7：崩溃恢复 —— loadTasks→recoverPendingSlots 把 owner 死亡的 pendingSlot 任务
    // 认领进 recoveredTaskIds；先补跑它们（runningTasks 守卫防与后续 tick 双跑）。
    const recovered = [...this.recoveredTaskIds];
    this.recoveredTaskIds.clear();
    for (const taskId of recovered) {
      const task = this.tasks.get(taskId);
      if (!task || !task.enabled) continue;
      void this.runTask(task, "scheduled");
    }

    // ③：停机窗口错过账本（必须在 startTask 重算 nextRun 之前——锚点是磁盘 nextRun）。
    // 错过账本 + 可选 catch-up；P7 已重锚 nextRun 的任务（elapsed≈0）在此自动跳过，无双跑。
    this.reconcileMissedOccurrences();
    this.drainCatchUps();

    // ★ R49 自查（F6）：阶梯排程必须先于下方 armOneShot——armOneShot 遇阶梯会直接让位，
    // 若它先跑、而阶梯在此处因 runAt 被改/指纹不符而作废，任务会成为
    // 「enabled + 过去 runAt + 无任何定时器」的僵尸（直到下次重启才被救回）。
    // 先清/挂阶梯，armOneShot 再据剩余状态决定让位或补跑。
    this.scheduleUnreachableRetries();

    // 挂 cron（重算 nextRun 到下个未来发生时刻，阻止重复触发已错过的槽位）；
    // 一次性任务（runAt）走定时器，过去时刻立即触发（错过的「20 秒后」补跑一次）。
    for (const task of this.tasks.values()) {
      if (!task.enabled) continue;
      if (task.runAt && !task.cronExpression) this.armOneShot(task);
      else this.startTask(task);
    }

    // ★ R42（D1）：node-cron 只匹配整分钟整秒，进程睡眠/事件循环阻塞跨过整分时刻后该槽位永久丢失。
    // 每 60s 轻量核对一次：启动后 `startTask` 已把 nextRun 推到下一个未来时刻，
    // 若发现 nextRun 落在过去且未超宽限（刚跨过应触发时刻），reconcile 会补派一次。
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = setInterval(() => {
      if (!this.started) return;
      this.reconcileMissedOccurrences();
      this.drainCatchUps();
    }, 60_000);
    this.reconcileTimer.unref?.();

    this.eventBus.publish(
      "scheduler.started",
      { activeTaskCount: [...this.tasks.values()].filter((t) => t.enabled).length },
      "schedule-manager"
    );
  }

  /** 派发 reconcile 新排入的 catch-up 补跑（start() 与 60s reconcile 定时器共用）。 */
  private drainCatchUps(): void {
    const ids = [...this.catchUpTaskIds];
    this.catchUpTaskIds.clear();
    for (const id of ids) {
      const task = this.tasks.get(id);
      if (task && task.enabled && !this.runningTasks.has(id)) void this.runTask(task, "scheduled");
    }
  }

  /**
   * ③：停机窗口错过账本。对每个启用任务，以 nextRun（上次派发/完成时推进的计划时刻）为锚，
   * 统计 (锚, now] 内错过的发生时刻数；超过宽限窗口（半周期 clamp [120s,2h]，或
   * graceMinutes===0 = 永不补跑）则：
   *  - catch_up 开：折叠补跑一次（P7 pendingSlot 恢复语义），其余槽位记账 missed ×(N-1)
   *  - catch_up 关：全部槽位记账 missed ×N（skipped, catch-up off）
   * 台账未注入时仅 stderr 记账，行为与历史一致（向后兼容）。
   */
  private reconcileMissedOccurrences(): void {
    const now = Date.now();
    let changed = false;
    for (const task of this.tasks.values()) {
      if (!task.enabled || !task.nextRun) continue;
      // 一次性任务（runAt）走 armOneShot 定时器，不参与周期错过账本
      if (task.runAt && !task.cronExpression) continue;
      const anchorMs = task.nextRun.getTime();
      if (anchorMs >= now) continue; // 未过期（锚在将来/刚过），不是停机错过
      const elapsedMs = now - anchorMs;

      const periodMs = estimatePeriodMs(task.cronExpression, task.nextRun);
      const graceMs = task.graceMinutes === 0
        ? 0
        : task.graceMinutes !== undefined
          ? Math.max(task.graceMinutes * 60_000, MIN_GRACE_MS)
          : resolveGraceMs(periodMs);
      if (graceMs === 0) {
        // graceMinutes===0：显式永不补跑——槽位全部记账 missed（skipped, never catch-up）
        const missed = countMissedSlots(task.cronExpression, anchorMs, now, effectiveSchedulerTimezone(task.timezone));
        if (missed.count > 0) {
          this.bookMissed(task, missed.count, "skipped, grace_minutes=0 (never catch up)", now, missed.capped);
          task.nextRun = new Date(now);
          changed = true;
        }
        continue;
      }
      if (elapsedMs <= graceMs) {
        // ★ R42（hermes cron/missed_runs.py `fast_forward_missed_recurring`）：
        //   迟到在宽限内 → **照常执行**（hermes: elapsed<=grace 返回 False = 不跳过）。
        //   旧实现 `continue`（不记账也不补跑）→ 被睡眠/事件循环长阻塞吞掉的整分 tick
        //   永久丢失：node-cron 只匹配当秒（recoverMissedExecutions=false），错过就再无机会。
        //   宽限内迟到（含重启后 2 分钟内到期）补跑一次；超过宽限的才走下方 catch-up 折叠账本。
        //   仅当任务没在跑、且本进程没有未过期 pendingSlot 时派发（防与正常 cron tick 双跑）。
        const slot = task.pendingSlot;
        if (this.started && !this.runningTasks.has(task.id) && !(slot && slot.owner === process.pid)) {
          task.nextRun = this.calculateNextRun(task.cronExpression, effectiveSchedulerTimezone(task.timezone));
          changed = true;
          this.catchUpTaskIds.add(task.id);
        }
        continue;
      }

      const catchUp = resolveCatchUp(task.catchUp, task.graceMinutes, this.defaultCatchUp);
      const missed = countMissedSlots(task.cronExpression, anchorMs, now, effectiveSchedulerTimezone(task.timezone));

      if (catchUp) {
        // 折叠补跑：补跑最新一次，其余 (count-1) 槽位记账 missed ×N（collapsed）
        if (missed.count > 1) {
          this.bookMissed(task, missed.count - 1, "collapsed into one catch-up run", now, missed.capped);
        }
        task.pendingSlot = {
          scheduledAt: new Date(missed.lastMissedAt ?? anchorMs).toISOString(),
          stampedAt: new Date(now).toISOString(),
          owner: process.pid,
          recovered: true,
        };
        task.nextRun = new Date(now);
        this.catchUpTaskIds.add(task.id);
        changed = true;
        process.stderr.write(
          `[ScheduleManager] Task "${task.name}" (${task.id}) missed ${missed.count} occurrence(s) ` +
          `(window ${elapsedMs}ms > grace ${graceMs}ms); running one catch-up, booking ${Math.max(0, missed.count - 1)} missed\n`,
        );
      } else {
        // catch_up 关：跳过全部过期槽位，记账 missed ×N（skipped, catch-up off）
        if (missed.count > 0) {
          this.bookMissed(task, missed.count, "skipped, catch-up off", now, missed.capped);
        }
        task.nextRun = new Date(now);
        changed = true;
        process.stderr.write(
          `[ScheduleManager] Task "${task.name}" (${task.id}) missed ${missed.count} occurrence(s); ` +
          `catch-up off, next run re-anchored to now\n`,
        );
      }
    }
    if (changed) this.saveTasksSync();
  }

  /** ③：记账一行 missed ×N（无台账时 stderr 兜底；best-effort）。 */
  private bookMissed(
    task: ScheduledTask,
    count: number,
    detail: string,
    nowMs: number,
    capped = false,
  ): void {
    if (this.executionStore) {
      this.executionStore.recordExecution({
        taskId: task.id,
        runAt: new Date(nowMs),
        status: "missed",
        missedCount: count,
        // ★ M6：只有真正被上限截断时才标 (capped)，误导性标记会污染 missed 审计。
        outputSummary: `missed ×${count}${capped ? " (capped)" : ""}: ${detail}`,
      });
    } else {
      process.stderr.write(`[ScheduleManager] Task "${task.name}" (${task.id}) missed ×${count}: ${detail}\n`);
    }
  }

  /**
   * ③：阶梯重试排程。停机前留下的 unreachableRetry（瞬态失败 5/15/30min 阶梯）在此到期检查；
   * 到点且指纹匹配 → 立即补跑一次（重试不计 repeat，hermes is_retry_run 语义）；
   * 指纹变化（用户改了 cron 表达式）→ 阶梯失效清除；步数耗尽 → 清除并记账一次 skipped。
   */
  private scheduleUnreachableRetries(): void {
    const now = Date.now();
    let changed = false;
    for (const task of this.tasks.values()) {
      const r = task.unreachableRetry;
      if (!r) continue;
      if (!task.enabled) {
        task.unreachableRetry = undefined;
        this.clearRetryTimer(task.id);
        changed = true;
        continue;
      }
      const fp = exprFingerprint(task.cronExpression);
      if (r.exprFingerprint !== fp) {
        // 表达式变更：旧阶梯不得继承（hermes expr 指纹不变量）
        task.unreachableRetry = undefined;
        this.clearRetryTimer(task.id);
        changed = true;
        process.stderr.write(`[ScheduleManager] Task "${task.name}" retry ladder invalidated (expression changed)\n`);
        continue;
      }
      if (r.oneShotRunAt && r.oneShotRunAt !== task.runAt) {
        // R49：一次性任务时刻被改 → 旧阶梯作废
        task.unreachableRetry = undefined;
        this.clearRetryTimer(task.id);
        changed = true;
        continue;
      }
      if (Date.parse(r.nextRetryAt) > now) {
        // 未到期：挂一次性 timer（unref，不阻止退出）；走统一挂表口，
        // stop()/任务变更/删除均会清掉——裸 timer 会在停机后误触发（A5）。
        this.armRetryTimer(task);
        continue;
      }
      // 到期：立即补跑（先取剩余步数再清 ladder）
      const remaining = r.attemptsLeft;
      // ★ R49 自查（F7）：续期时必须携带原 oneShotRunAt（runUnreachableRetry 里
      // task.unreachableRetry 已被上面清空，续期读不到）——否则一次性任务续期的阶梯
      // 丢失 runAt 指纹，「改 runAt 作废旧阶梯」失效、改名重挂会提前重发。
      const oneShotRunAt = r.oneShotRunAt;
      task.unreachableRetry = undefined;
      changed = true;
      void this.runUnreachableRetry(task.id, remaining, oneShotRunAt);
    }
    if (changed) this.saveTasksSync();
  }

  /**
   * ★ R29（A4/A5）：统一挂表口。timer 到期时**重新读取**任务的 ladder 并复核指纹/
   * 启用态——挂表后用户改了表达式或停用了任务，定时器不得再用旧快照触发。
   */
  private armRetryTimer(task: ScheduledTask): void {
    this.clearRetryTimer(task.id);
    const r = task.unreachableRetry;
    if (!r || !this.started || !task.enabled) return;
    const delay = Math.max(0, Date.parse(r.nextRetryAt) - Date.now());
    const fp = r.exprFingerprint;
    const remaining = r.attemptsLeft;
    const timer = setTimeout(() => {
      this.retryTimers.delete(task.id);
      const current = this.tasks.get(task.id);
      const currentLadder = current?.unreachableRetry;
      if (!current || !current.enabled || !currentLadder) return;
      if (currentLadder.exprFingerprint !== fp || currentLadder.attemptsLeft !== remaining) return;
      if (currentLadder.oneShotRunAt && currentLadder.oneShotRunAt !== current.runAt) return;
      void this.runUnreachableRetry(task.id, remaining).catch((err: unknown) => {
        process.stderr.write(`[ScheduleManager] unreachable retry failed for "${task.id}": ${err}\n`);
      });
    }, delay);
    timer.unref?.();
    this.retryTimers.set(task.id, timer);
  }

  /** 清掉某任务的阶梯定时器（停用/删除/表达式变更/停机时调用）。 */
  private clearRetryTimer(taskId: string): void {
    const timer = this.retryTimers.get(taskId);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(taskId);
  }

  /** ③：执行一次阶梯重试（不计配额/不写 pendingSlot——同 extra_fire，hermes is_retry_run 不占 repeat 预算）。
   *  `remaining` 为执行本次重试前的剩余步数；失败后若仍有后续步，按步序取偏移排下一步。
   *  `carriedOneShotRunAt`：从已清空的旧 ladder 带过来的 oneShotRunAt（F7 续期用）。 */
  private async runUnreachableRetry(taskId: string, remaining: number, carriedOneShotRunAt?: string): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task || !task.enabled) return;
    // ★ R49 自查（F8）：重试 in-flight 期间用户可能 updateTask 重排 runAt（清阶梯并挂新时刻），
    // 跑完后不得无保护地停用任务——捕获本次重试对应的 runAt 交给 completeOneShot 的 firedRunAt 保护。
    const firedRunAt = task.runAt;
    const result = await this.runTask(task, "ladder");
    const newRemaining = result.success ? 0 : remaining - 1;
    // 本阶梯所服务的一次性时刻（ladder 指纹）。scheduleUnreachableRetries 在调用前
    // 已清空 task.unreachableRetry，故需用 carriedOneShotRunAt 携带（F7）。
    const ladderRunAt = task.unreachableRetry?.oneShotRunAt ?? carriedOneShotRunAt;
    // ★ R49 自查（F12）：用户在重试 in-flight 期间改了 runAt → 旧阶梯指纹作废
    //   （hermes：用户改时刻即重新开始，旧阶梯不得续期）。旧实现此时照常续期，
    //   把已作废的指纹写回并挂一个注定被 armRetryTimer 守门丢弃的定时器，
    //   而新时刻又因 runningTasks 守卫没被 armOneShot 重挂 → 任务成僵尸
    //   （enabled + 有 runAt + 无任何定时器，直到下次重启才被救回）。
    //   判据：本次重试开始时锁定的 runAt 与跑完后的 runAt 不一致 → 阶梯作废。
    const runAtChanged = firedRunAt !== undefined && task.runAt !== undefined && task.runAt !== firedRunAt;
    // 指纹与当前 runAt 不符（阶梯服务的是另一个时刻）→ 同作废
    const ladderStale = runAtChanged
      || (!!task.runAt && !task.cronExpression && ladderRunAt !== undefined && ladderRunAt !== task.runAt);
    // ★ R42（hermes unreachable_retry.py:167-187）：任一次运行离开瞬态失败门（成功或非瞬态失败）即清阶梯；
    // 只有仍为瞬态失败且剩余步数>0、且自然下一槽位在重试时刻之后才排下一步（不越过自然槽位）。
    if (!ladderStale && !result.success && isTransientRunError(result.error) && newRemaining >= 1) {
      const total = UNREACHABLE_RETRY_OFFSETS_MS.length;
      const idx = total - newRemaining;
      const offset = UNREACHABLE_RETRY_OFFSETS_MS[idx] ?? UNREACHABLE_RETRY_OFFSETS_MS[total - 1];
      const retryAtMs = this.nextLadderAfterNatural(task, Date.now() + offset);
      if (retryAtMs !== null) {
        // 一次性任务的阶梯指纹恒等于当前 runAt（缺失时以 task.runAt 兜底——
        // 无指纹的阶梯会让「改 runAt 作废旧阶梯」的保护失效）。
        const nextOneShotRunAt = task.runAt && !task.cronExpression
          ? (ladderRunAt ?? task.runAt)
          : undefined;
        task.unreachableRetry = {
          nextRetryAt: new Date(retryAtMs).toISOString(),
          attemptsLeft: newRemaining,
          exprFingerprint: exprFingerprint(task.cronExpression),
          ...(nextOneShotRunAt ? { oneShotRunAt: nextOneShotRunAt } : {}),
        };
        this.armRetryTimer(task);
      } else {
        task.unreachableRetry = undefined;
        this.clearRetryTimer(task.id);
      }
    } else {
      task.unreachableRetry = undefined;
      this.clearRetryTimer(task.id);
    }
    // R49：一次性任务阶梯终结（成功 / 非瞬态失败 / 步数耗尽 / 阶梯作废）→ 停用并消耗 runAt
    //（带 firedRunAt：重试期间用户重排的新时刻不被吞掉——此时会走 completeOneShot 的
    //  重排分支，保留 enabled 并按新时刻重新挂一次性定时器）
    if (!task.cronExpression && task.runAt && !task.unreachableRetry) {
      this.completeOneShot(task, firedRunAt);
    }
    this.saveTasksSync();
  }

  /** 若自然下一次触发早于或等于重试时刻，则该次自然运行本身就是重试 → 返回 null（不另挂定时器）。 */
  private nextLadderAfterNatural(task: ScheduledTask, retryAtMs: number): number | null {
    if (!task.cronExpression) return retryAtMs;
    try {
      // ★ R42 修正：calculateNextRun 在表达式无效时返回 undefined——旧写法直接 .getTime()
      // 会抛 TypeError，把「表达式无效」变成 arm 阶段崩溃；按保留重试时刻处理。
      const natural = this.calculateNextRun(task.cronExpression, effectiveSchedulerTimezone(task.timezone));
      if (natural && natural.getTime() <= retryAtMs) return null;
    } catch { /* 表达式无效时保留原重试时刻 */ }
    return retryAtMs;
  }

  /**
   * ③：登记瞬态失败的阶梯重试（由 recordResult 的失败路径调用）。
   * 周期任务需有 nextRun 锚；一次性任务（R49 / hermes `oneshot_retry.py`）仅当
   * catch_up 允许迟到运行时复用同一 5/15/30min 阶梯，并在重试期间保留 runAt
   * （不立即停用），否则首跑耗尽即终态。仅零副作用的瞬态网络错误进入阶梯。
   */
  private armUnreachableRetry(task: ScheduledTask, errorMessage: string | undefined): void {
    const isOneShot = !task.cronExpression && !!task.runAt;
    if (!isTransientRunError(errorMessage)
        || (isOneShot && !resolveCatchUp(task.catchUp, task.graceMinutes, this.defaultCatchUp))) {
      task.unreachableRetry = undefined;
      this.clearRetryTimer(task.id);
      this.saveTasksSync();
      return;
    }
    if (!isOneShot && !task.nextRun) {
      // ★ R49 自查（F9）：无 nextRun 锚的周期任务不得保留旧阶梯（早退前清理，
      // 否则旧 retryTimer 到期仍会按旧 ladder 触发）。
      task.unreachableRetry = undefined;
      this.clearRetryTimer(task.id);
      this.saveTasksSync();
      return;
    }
    const [first] = UNREACHABLE_RETRY_OFFSETS_MS;
    const firstRetryMs = this.nextLadderAfterNatural(task, Date.now() + first);
    if (firstRetryMs === null) {
      task.unreachableRetry = undefined;
      this.clearRetryTimer(task.id);
      this.saveTasksSync();
      return;
    }
    task.unreachableRetry = {
      nextRetryAt: new Date(firstRetryMs).toISOString(),
      attemptsLeft: UNREACHABLE_RETRY_OFFSETS_MS.length, // 5/15/30min 共三步
      exprFingerprint: exprFingerprint(task.cronExpression),
      ...(isOneShot ? { oneShotRunAt: task.runAt } : {}),
    };
    // ★ R29（A4）：arm 即挂活定时器——旧实现只写磁盘，运行中失败后必须等重启
    // 才会检查阶梯（5/15/30min 的首次重试永不发生）。
    this.armRetryTimer(task);
    // 持久化——阶梯需跨重启存活（停机前 arm，下次 start() 的 scheduleUnreachableRetries 检查）
    this.saveTasksSync();
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.reconcileTimer) { clearInterval(this.reconcileTimer); this.reconcileTimer = undefined; }
    // 停止所有 cron job 与一次性定时器，阻止新任务触发
    for (const [id, timer] of this.oneShotTimers) {
      clearTimeout(timer);
      this.oneShotTimers.delete(id);
    }
    // ★ R29（A5）：阶梯重试定时器一并清理——裸 timer 在 stop() 后仍会
    // 触发一次后台重跑（用户已停机却看到任务被执行）。
    for (const id of [...this.retryTimers.keys()]) this.clearRetryTimer(id);
    for (const [id] of this.tasks) {
      this.stopTask(id);
    }
    // 等待运行中任务完成（带超时，避免永久阻塞关闭流程）
    const STOP_TIMEOUT_MS = 5000;
    const deadline = Date.now() + STOP_TIMEOUT_MS;
    while (this.runningTasks.size > 0 && Date.now() < deadline) {
      // unref 防止定时器阻止进程优雅退出
      await new Promise(resolve => {
        const t = setTimeout(resolve, 100);
        t.unref();
      });
    }
    await this.eventBus.publish("scheduler.stopped", {}, "schedule-manager");
  }

  async healthCheck(): Promise<boolean> {
    return true;
  }

  private startTask(task: ScheduledTask): void {
    if (this.cronJobs.has(task.id)) return;

    try {
      const job = cron.schedule(task.cronExpression, async () => {
        await this.runTask(task);
      }, {
        scheduled: true,
        // ★ R29（A11）：任务级时区优先；老任务无该字段时保持原全局行为，避免静默平移
        timezone: effectiveSchedulerTimezone(task.timezone),
      });

      this.cronJobs.set(task.id, job);
      task.nextRun = this.calculateNextRun(task.cronExpression, effectiveSchedulerTimezone(task.timezone));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.eventBus.publish("scheduler.task_error", {
        taskId: task.id,
        error: `Failed to start cron job: ${msg}`,
      }, "schedule-manager");
    }
  }

  private stopTask(taskId: string): void {
    const job = this.cronJobs.get(taskId);
    if (job) {
      job.stop();
      this.cronJobs.delete(taskId);
    }
  }

  private async runTask(
    task: ScheduledTask,
    trigger: "scheduled" | "manual" | "ladder" | "oneshot" = "scheduled",
  ): Promise<TaskRunResult> {
    // 防止同一任务并发执行（cron tick 可能在前一次运行未完成时再次触发）
    if (this.runningTasks.has(task.id)) {
      process.stderr.write(`[ScheduleManager] Task "${task.name}" (${task.id}) already running, skipping this tick\n`);
      return { taskId: task.id, runAt: new Date(), success: false, duration: 0, error: "Already running" };
    }

    // R25（对标 hermes repeat 预算门）：有限 repeatCount 的周期任务，调度/阶梯触发
    // 耗尽预算即终态停用（手动 extra fire 不占预算，与 quota 门同侧）。
    const repeatRemaining =
      trigger === "scheduled" && task.repeatCount !== undefined
        ? task.repeatCount - (task.repeatCompleted ?? 0)
        : null;
    if (repeatRemaining !== null && repeatRemaining <= 0) {
      this.retireRepeatingTask(task);
      return {
        taskId: task.id,
        runAt: new Date(),
        success: false,
        duration: 0,
        error: "Repeat budget exhausted",
      };
    }

    // P7：配额门——仅调度触发消耗配额；手动 run-now 是 EXTRA fire（批次①，对标 hermes
    // extra_fire.py）：不耗配额、不占 pendingSlot 认领窗口。
    if (trigger === "scheduled" && !this.consumeQuota(task)) {
      const result: TaskRunResult = {
        taskId: task.id,
        runAt: new Date(),
        success: false,
        duration: 0,
        error: "Quota exceeded",
      };
      // R24S/S6：配额跳过的 tick 也落台账（missed 行）——旧代码在记账前 return，
      // 运维在 getExecutionHistory/台账里看不见这些静默缺口（任务停摆 vs 记账不对称）。
      // 不碰 failureStreak/errorCount（跳过不是 handler 失败）。
      this.recordExecution(task.id, result, "missed");
      this.eventBus.publish(
        "scheduler.task_skipped",
        { taskId: task.id, name: task.name, reason: "quota", quota: task.quota },
        "schedule-manager",
      );
      process.stderr.write(`[ScheduleManager] Task "${task.name}" skipped: quota exceeded\n`);
      return result;
    }

    // Hermes store_health：store 已知不可写时，跳过必然失败的 advance/claim
    //（无耐久认领就派发会破坏 at-most-once 与崩溃恢复）。节流重探测通过后恢复派发。
    if (trigger === "scheduled" && dispatchBlocked(this.dataDir, [`${task.id}:${task.nextRun?.toISOString() ?? ""}`])) {
      const result: TaskRunResult = {
        taskId: task.id,
        runAt: new Date(),
        success: false,
        duration: 0,
        error: "Cron store unwritable; dispatch skipped",
      };
      this.recordExecution(task.id, result, "missed");
      this.eventBus.publish(
        "scheduler.task_skipped",
        { taskId: task.id, name: task.name, reason: "store_unwritable", store: this.dataDir },
        "schedule-manager",
      );
      return result;
    }

    this.runningTasks.add(task.id);
    this.cancelRequests.delete(task.id);

    // P7：派发前持久认领窗口（at-most-once）。同步落盘，崩溃后可据此恢复一次。
    // 手动 run-now 不写认领窗口——它不代表一个「计划发生时刻」，写了会让重启误补跑。
    if (trigger === "scheduled") {
      // R24S/S7：catch-up 补跑（reconcile 写的 pendingSlot 带 recovered 标记、scheduledAt
      // 是真实错过槽位时刻）——旧代码无条件覆写成 nextRun(now)，崩溃恢复会把补跑认领
      // 时刻误记为 now（at-most-once 台账漂移）。保留其 scheduledAt 只换 owner/stamp。
      const preserved = task.pendingSlot?.recovered ? task.pendingSlot.scheduledAt : undefined;
      task.pendingSlot = {
        scheduledAt: preserved ?? (task.nextRun ?? new Date()).toISOString(),
        stampedAt: new Date().toISOString(),
        owner: process.pid,
      };
      this.saveTasksSync("claim");
    }

    let result: TaskRunResult;
    let cancel: { reason: string; cancelled: boolean; requested: boolean } | undefined;
    try {
      result = await this.runTaskInner(task, trigger === "scheduled");
      cancel = this.cancelRequests.get(task.id);
    } finally {
      this.runningTasks.delete(task.id);
      this.cancelRequests.delete(task.id);
      // 正常路径 recordResult 已清除；异常路径在此兜底，避免窗口永久悬挂
      if (task.pendingSlot?.owner === process.pid) {
        task.pendingSlot = undefined;
        this.saveTasksSync();
      }
    }

    // ③（对标 hermes unreachable_retry）：调度触发（recurring）撞上瞬态网络失败 →
    // arm 5/15/30min 阶梯重试。manual extra_fire 不 arm（测试触发失败不该在后台反复重放）。
    // ★ 2026-12-20 审计修复：[CRON_FAILURE] 是 agent/监控源**明示终局失败**的
    //   前缀契约（见 cron-agent-verdict.ts），不得因证据文本里出现「fetch failed」
    //   之类瞬态标记就重新武装阶梯——否则声明失败的任务反被后台重放 3 次，
    //   与调用方注释「前缀保证 isTransientRunError 不 arm 阶梯」完全相反。
    //   isTransientRunError 是无锚子串匹配，这里按首行锚定的标记显式否决。
    const terminalFailure = /^\[CRON_FAILURE\]/m.test(result.error ?? "");
    // R49：一次性任务由 armOneShot 以 "oneshot" 触发（与手动 run-now 的 "manual" 区分），
    // 仅当 catchUp 允许迟到运行时才允许进入阶梯——手动 run-now 失败不得在后台反复重放。
    const isOneShotLadderEligible = trigger === "oneshot"
      && !task.cronExpression
      && resolveCatchUp(task.catchUp, task.graceMinutes, this.defaultCatchUp);
    const mayArm = (trigger === "scheduled" || isOneShotLadderEligible)
      && !result.success && !cancel && !terminalFailure && isTransientRunError(result.error);
    if (mayArm) {
      this.armUnreachableRetry(task, result.error);
    } else if (trigger === "scheduled" && task.unreachableRetry) {
      // ★ R42（D6）：自然槽位跑过了瞬态门（成功或非瞬态失败）→ 旧阶梯作废，防止阶梯定时器稍后重复执行。
      task.unreachableRetry = undefined;
      this.clearRetryTimer(task.id);
      this.saveTasksSync();
    }

    return result;
  }

  private async runTaskInner(task: ScheduledTask, countRepeat = true): Promise<TaskRunResult> {
    const startTime = Date.now();
    const runAt = new Date();

    const handler = this.handlers.get(task.handlerType);
    if (!handler) {
      const result: TaskRunResult = {
        taskId: task.id,
        runAt,
        success: false,
        duration: Date.now() - startTime,
        error: `No handler registered for handlerType: ${task.handlerType}`,
      };
      this.recordResult(task, result, countRepeat);
      return result;
    }

    let lastError: Error | undefined;

    for (let attempt = 0; attempt <= task.maxRetries; attempt++) {
      try {
        if (attempt > 0) {
          await this.sleep(task.retryDelayMs);
        }
        // A5：取消请求不打断当前 handler（协作式，与 hermes 一致），
        // 但绝不开始下一次重试——handler 返回/抛错后在下方统一落 cancelled 终态。
        if (this.isCancelRequested(task.id)) break;

        const output = await handler(task);

        if (this.isCancelRequested(task.id)) break;

        const result: TaskRunResult = {
          taskId: task.id,
          runAt,
          success: true,
          duration: Date.now() - startTime,
          output: output ?? undefined,
        };

        this.recordResult(task, result, countRepeat);

        // R19C：透传 agent_prompt 的 silent 判定（handler 输出 { reply, silent }）——
        // 学习闭环（task_completed → rememberCronRun）据此跳过静默 tick，
        // 对齐 hermes「[SILENT]/blank response — try an older archive」。
        const outputObj = output && typeof output === "object" ? output as { silent?: unknown } : null;
        await this.eventBus.publish(
          "scheduler.task_completed",
          {
            taskId: task.id, name: task.name, duration: result.duration,
            ...(outputObj?.silent === true ? { silent: true } : {}),
          },
          "schedule-manager"
        );

        return result;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (this.isCancelRequested(task.id)) break;

        // R19C：agent 明示失败（[CRON_FAILURE] 判定族，前缀由 cron-agent-verdict 抛出）
        // 是**终局裁决**——agent 已判断任务失败，盲目重跑 3 次只会重复同一失败并
        // 烧掉迭代预算（hermes 同款：declared failure 不走网络瞬态阶梯）。
        // 直接跳出重试环，走下方 failed 台账/事件。
        if (lastError.message.startsWith("[CRON_FAILURE]")) {
          break;
        }

        await this.eventBus.publish(
          "scheduler.task_retry",
          {
            taskId: task.id,
            name: task.name,
            attempt: attempt + 1,
            maxRetries: task.maxRetries,
            error: lastError.message,
          },
          "schedule-manager"
        );
      }
    }

    const cancel = this.cancelRequests.get(task.id);
    if (cancel) cancel.cancelled = true;
    const result: TaskRunResult = {
      taskId: task.id,
      runAt,
      success: false,
      duration: Date.now() - startTime,
      error: cancel ? `cancelled: ${cancel.reason}` : (lastError?.message || "Max retries exceeded"),
    };

    // 取消的运行不烧配额/repeat 预算、不增 failureStreak、不发 failed 事件
    if (cancel) {
      task.pendingSlot = undefined;
      task.lastRun = result.runAt;
      task.updatedAt = new Date();
      this.recordExecution(task.id, result, "cancelled");
      await this.eventBus.publish(
        "scheduler.task_cancelled",
        { taskId: task.id, name: task.name, reason: cancel.reason, duration: result.duration },
        "schedule-manager",
      );
      return result;
    }

    this.recordResult(task, result, countRepeat);

    await this.eventBus.publish(
      "scheduler.task_failed",
      {
        taskId: task.id,
        name: task.name,
        error: lastError?.message,
        totalAttempts: task.maxRetries + 1,
      },
      "schedule-manager"
    );

    return result;
  }

  /**
   * P7：消费一次配额。窗口滚动时重置计数。
   * @returns true = 允许运行；false = 配额耗尽（本窗口不再运行）
   */
  private consumeQuota(task: ScheduledTask): boolean {
    const quota = task.quota;
    if (!quota || quota.limit <= 0) return true;
    const now = Date.now();
    const windowStart = quota.windowStart ? Date.parse(quota.windowStart) : NaN;
    if (!Number.isFinite(windowStart) || now - windowStart >= quota.windowMs) {
      quota.windowStart = new Date(now).toISOString();
      quota.used = 0;
    }
    if ((quota.used ?? 0) >= quota.limit) {
      this.saveTasksSync();
      return false;
    }
    quota.used = (quota.used ?? 0) + 1;
    return true;
  }

  /**
   * R25（对标 hermes _advance_after_run）：repeatCount 耗尽 → 终态停用（保留记录供
   * history/台账追溯，不删除；重启用 = 用户显式更新，重复重置计数后重挂）。
   * 与 completeOneShot 同形态：清排程字段 + 停 cron + 落盘 + 事件。
   */
  private retireRepeatingTask(task: ScheduledTask): void {
    if (!this.tasks.has(task.id)) return;
    task.enabled = false;
    task.nextRun = undefined;
    task.updatedAt = new Date();
    this.stopTask(task.id);
    this.saveTasks();
    this.eventBus.publish(
      "scheduler.repeat_budget_exhausted",
      {
        taskId: task.id, name: task.name,
        repeatCount: task.repeatCount, repeatCompleted: task.repeatCompleted ?? 0,
      },
      "schedule-manager",
    );
  }

  private recordResult(task: ScheduledTask, result: TaskRunResult, countRepeat = true): void {
    // P7：运行结束（成功/失败）即释放认领窗口
    task.pendingSlot = undefined;
    task.runCount++;
    // R25（hermes _advance_after_run 语义）：repeat.completed 每次**计划**槽位运行计一次
    //（成功或失败都计——失败也烧掉该槽位的预算；阶梯重试是已计数槽位的补跑，
    // hermes is_retry_run 不计；手动 extra fire 不经此路，天然不计）。
    if (countRepeat && task.repeatCount !== undefined) {
      task.repeatCompleted = (task.repeatCompleted ?? 0) + 1;
      // R25（hermes _advance_after_run）：预算耗尽即终态停用——保留记录供
      // history/台账追溯，不删除；下一个调度 tick 的预算门是双保险。
      if (task.repeatCompleted >= task.repeatCount) {
        this.retireRepeatingTask(task);
      }
    }
    task.lastRun = result.runAt;
    // 一次性任务（runAt，无周期表达式）不重排 nextRun；周期任务照旧
    task.nextRun = task.cronExpression ? this.calculateNextRun(task.cronExpression, effectiveSchedulerTimezone(task.timezone)) : undefined;
    task.updatedAt = new Date();

    // 投递闭环：运行终态落 SQLite 执行台账（best-effort，失败不阻断主流程）。
    // 内存 runHistory 重启即丢；台账跨重启可审计（对标 hermes executions 台账）。
    this.recordExecution(task.id, result);

    if (!result.success) {
      task.errorCount++;
      // 批次①：持久化前脱敏+截断（对标 hermes jobs_error_text）——lastError 随 tasks.json
      // 落盘，handler 报错常含 env 展开后的 Bearer/API key/DB URL，不能原文写盘。
      task.lastError = sanitizePersistedError(result.error);
      // 2026-10-25 P2：连续失败计数（对标 hermes _failure_streak_nudge）
      task.failureStreak++;
      if (this.failureNudgeThreshold > 0 && task.failureStreak >= this.failureNudgeThreshold) {
        // 发布审查建议事件——由上层（slash command / notification）消费
        this.eventBus.publish(
          "scheduler.failure_streak_review",
          {
            taskId: task.id,
            taskName: task.name,
            streak: task.failureStreak,
            lastError: task.lastError,
            nudge: `此任务已连续失败 ${task.failureStreak} 次。建议检查任务配置或提示词，或暂停该任务。`,
          },
          "schedule-manager",
        );
      }
    } else {
      task.lastError = undefined;
      task.failureStreak = 0;
    }

    this.runHistory.push(result);
    if (this.runHistory.length > 1000) {
      this.runHistory = this.runHistory.slice(-500);
    }

    this.saveTasks();
  }

  private calculateNextRun(cronExpression: string, timezone?: string): Date | undefined {
    // ★ R42（致命缺陷）：旧实现调 node-cron 的 `interval.nextDate()` —— node-cron 3.0.3
    //   根本没有这个方法（@types/node-cron 声明了它，类型撒谎），调用抛 TypeError 被
    //   catch 吞掉 → **所有周期任务的 nextRun 恒为 undefined**：reconcile 的错过账本、
    //   catch-up 补跑、dispatch 去重锚点、Web UI「下次执行」自上线起全部失效。
    //   改用本仓 cron-scheduler 解析器逐分钟游走（与 countMissedSlots 同一套判定）。
    //   ★ R29（A11）语义保留：预览与实际任务使用同一时区，否则 recoverPendingSlots /
    //   missed 窗口拿错误时刻做锚点。
    const ms = nextOccurrenceMs(cronExpression, Date.now(), effectiveSchedulerTimezone(timezone));
    return ms === null ? undefined : new Date(ms);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
    });
  }

  private async loadTasks(): Promise<void> {
    try {
      const filePath = path.join(this.dataDir, "tasks.json");
      if (fs.existsSync(filePath)) {
        // ★ R29（A10）：损坏 tasks.json 隔离为 .bak，拒绝写回——
        // 旧实现 catch 后静默空任务集，下一次 saveTasksSync 把全部定时任务清空。
        const data = readJsonArraySafe<ScheduledTask>(filePath);
        if (data === null) {
          this.loadCorrupted = true;
          return; // 不跑 recoverPendingSlots：没有可信任务可恢复
        }
        for (const t of data) {
          this.tasks.set(t.id, {
            ...t,
            failureStreak: t.failureStreak ?? 0,
            createdAt: new Date(t.createdAt),
            updatedAt: new Date(t.updatedAt),
            lastRun: t.lastRun ? new Date(t.lastRun) : undefined,
            nextRun: t.nextRun ? new Date(t.nextRun) : undefined,
          });
        }
      }
      this.recoverPendingSlots();
    } catch (err) {
      process.stderr.write("[ScheduleManager] Failed to load tasks:" + " " + err + "\n");
    }
  }

  /**
   * P7 恢复：pendingSlot 的 owner 仍存活且未超过 TTL → 不动（另一个进程正在跑）；
   * 否则本进程认领一次，start() 时补跑。停用的任务只清窗口、不补跑。
   */
  private recoverPendingSlots(): void {
    const now = Date.now();
    let changed = false;
    for (const task of this.tasks.values()) {
      const slot = task.pendingSlot;
      if (!slot) continue;

      const stampedAt = Date.parse(slot.stampedAt);
      const fresh = Number.isFinite(stampedAt) && now - stampedAt < PENDING_SLOT_TTL_MS;
      // ★ R42：本进程在 loadTasks 阶段 runningTasks 必为空——若戳记 owner 恰等于 process.pid
      // （容器重启后 PID=1 复用），那属于上一个进程留下的孤儿戳，不能当成「本进程正在跑」。
      if (slot.owner !== process.pid && isPidAlive(slot.owner) && fresh) {
        continue;
      }

      if (!task.enabled) {
        task.pendingSlot = undefined;
        changed = true;
        continue;
      }

      // 只恢复一次：覆盖为当前进程的认领窗口 + 标记 recovered
      task.pendingSlot = {
        scheduledAt: slot.scheduledAt,
        stampedAt: new Date(now).toISOString(),
        owner: process.pid,
        recovered: true,
      };
      task.nextRun = new Date(now);
      this.recoveredTaskIds.add(task.id);
      changed = true;
      process.stderr.write(
        `[ScheduleManager] Recovering missed slot for task "${task.name}" (${task.id}) ` +
        `scheduled at ${slot.scheduledAt} (owner ${slot.owner})\n`,
      );
    }
    if (changed) {
      this.saveTasksSync();
    }
  }

  private async saveTasks(): Promise<void> {
    this.saveTasksSync();
  }

  // ── R20A（hermes cron/monitor.py 状态面）：monitor hash 抑制门的状态与快照 ──
  // 快照文件：data/scheduler/monitor/<taskId>.txt（上次触发 agent 的输出，供 diff）；
  // hash 状态：tasks.json 的 task.monitorState（随 saveTasksSync 原子落盘）。

  /** monitor 快照目录（data/scheduler/monitor/）。 */
  private monitorSnapshotDir(): string {
    return path.join(this.dataDir, "monitor");
  }

  /**
   * 读上次 monitor 输出快照（供 diff）。best-effort：不存在/读失败返回 ""。
   */
  readMonitorSnapshot(taskId: string): string {
    try {
      const p = path.join(this.monitorSnapshotDir(), `${taskId}.txt`);
      return fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : "";
    } catch {
      return "";
    }
  }

  /** monitor 快照文件的绝对路径（R41：截断提示注入用，供 agent file_read 回读）。 */
  getMonitorSnapshotPath(taskId: string): string {
    return path.resolve(this.monitorSnapshotDir(), `${taskId}.txt`);
  }

  /** 写 monitor 输出快照（原子写；检测时刻即状态边界，agent 跑之前落盘）。 */
  writeMonitorSnapshot(taskId: string, output: string): void {
    try {
      const p = path.join(this.monitorSnapshotDir(), `${taskId}.txt`);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      atomicWriteFileSync(p, output);
    } catch (err) {
      process.stderr.write(`[ScheduleManager] monitor snapshot write failed for "${taskId}": ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  /** 持久化 monitor hash 状态（null = 清除；随 tasks.json 落盘）。 */
  setTaskMonitorState(taskId: string, state: import("./cron-monitor").MonitorState | null): void {
    const task = this.tasks.get(taskId);
    if (!task) return;
    task.monitorState = state ?? undefined;
    this.saveTasksSync();
  }

  /**
   * 同步落盘（P7：派发前认领窗口必须在下一次 tick 前写入磁盘）。
   * site="claim" 记录 dispatch 写失败并启动节流重探测；其他站点（save/scan）仅记降级。
   */
  private saveTasksSync(site: "claim" | "save" = "save"): void {
    if (this.loadCorrupted) {
      process.stderr.write("[ScheduleManager] Refusing to overwrite corrupt tasks.json (quarantined .bak kept; restore or rebuild explicitly)\n");
      return;
    }
    try {
      const filePath = path.join(this.dataDir, "tasks.json");
      const data = [...this.tasks.values()];
      atomicWriteFileSync(filePath, JSON.stringify(data, null, 2));
      noteWritable(this.dataDir);
    } catch (err) {
      if (isUnwritableError(err)) {
        noteUnwritable(this.dataDir, err, "tasks.json save failed", site);
      }
      process.stderr.write("[ScheduleManager] Failed to save tasks:" + " " + err + "\n");
    }
  }
}

/** PID 存活检测：EPERM 视为存活（与 CrossProcessLock 语义一致） */
function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}
