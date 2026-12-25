/**
 * cron agent_prompt 任务的不活跃看门狗（R42，对标 hermes cron/scheduler_liveness.py
 * `_inactivity_watchdog_loop` + `raise_inactivity_timeout`）。
 *
 * 缺陷（旧实现）：`executor.chat(...)` 没有任何时间上界——agent 在某个 provider
 * 流式调用里无声卡死（网关不回包、tool 循环打转），这次 cron run 永久「在飞」：
 * `running` 标志不清、task_running 事件不落终态、后续 tick 全部跳过该任务，
 * 而调度台账里它看起来一直健康。hermes 的做法是**不活跃**（inactivity）上界：
 * 只要 agent 还在产出进展（onProgress 事件）就一直续命，静默超过 limit 才中断。
 *
 * 语义（与 hermes 逐条对齐）：
 *  - limit 缺省 600s；`inactivitySeconds: 0` = 不限（显式关闭）。
 *  - 每次 onProgress 事件刷新 lastActivityMs（hermes：stamp 由事件驱动，不是轮询）。
 *  - 到点复查一次真实 idle（事件可能在定时器触发的同一 tick 才到）→ 与 hermes
 *    「activity re-read at raise」一致。
 *  - 触发时先 `executor.abortSession(sessionId)` 硬中断在飞 LLM，再抛
 *    `[CRON_FAILURE]`（确定性终局失败，不进瞬态重试阶梯）。
 *  - 不阻止 durable 续跑：chat 返回 durableTaskId 时 watchdog 已 disarm，后台
 *    任务按自身生命周期运行（与 hermes「不活跃是上限，不是总时长」一致）。
 */

/** hermes `_DEFAULT_CRON_INACTIVITY_TIMEOUT = 600.0` */
export const DEFAULT_CRON_INACTIVITY_SECONDS = 600;

/** env `EVOCLAW_CRON_TIMEOUT`（秒）→ 任务级 `inactivitySeconds` 优先。0 = 不限；非法 = 缺省。 */
export function resolveCronInactivitySeconds(taskLevel?: unknown): number {
  const fromTask = toPositiveLimit(taskLevel);
  if (fromTask !== null) return fromTask;
  const fromEnv = toPositiveLimit(process.env.EVOCLAW_CRON_TIMEOUT);
  return fromEnv ?? DEFAULT_CRON_INACTIVITY_SECONDS;
}

/** 解析为「秒」：正数原样、0 表示不限（返回 0）、非法/缺省返回 null。 */
function toPositiveLimit(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

export interface CronInactivityWatchdog {
  /** 刷新活动时间（挂到 onProgress 上）。 */
  touch(): void;
  /** 停止看门狗（chat 返回/抛错后调用；幂等）。 */
  disarm(): void;
  /** 已触发中断（调用方据此决定是否把 chat 的后续结果丢弃）。 */
  tripped(): boolean;
}

export function armCronInactivityWatchdog(opts: {
  taskName: string;
  /** 总时长上限（秒）；0/undefined = 不限 → 返回一个 no-op watchdog。 */
  limitSeconds: number;
  /** 触发中断：硬中止在飞 LLM（executor.abortSession）。 */
  onTrip: () => void;
  /** 中断瞬间的真实 idle 毫秒数（测试注入用；缺省用 Date.now）。 */
  now?: () => number;
}): CronInactivityWatchdog {
  const now = opts.now ?? Date.now;
  if (!Number.isFinite(opts.limitSeconds) || opts.limitSeconds <= 0) {
    return { touch: () => { /* 不限 */ }, disarm: () => { /* no-op */ }, tripped: () => false };
  }
  const limitMs = opts.limitSeconds * 1000;
  let lastActivityMs = now();
  let stopped = false;
  let tripped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = (): void => {
    if (stopped) return;
    const remaining = limitMs - (now() - lastActivityMs);
    if (timer) clearTimeout(timer);
    // 每 tick 只再检查一次（hermes poll_s 语义）：单次 setTimeout 比 interval 更省。
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped || tripped) return;
      const idleMs = now() - lastActivityMs;
      if (idleMs < limitMs) {
        schedule(); // 定时器到期前有活动 → 续命到新的 lastActivity + limit
        return;
      }
      tripped = true;
      const idleSec = Math.round(idleMs / 1000);
      process.stderr.write(
        `[scheduler] cron task "${opts.taskName}" idle for ${idleSec}s (inactivity limit ${opts.limitSeconds}s) — aborting agent run\n`,
      );
      try {
        opts.onTrip();
      } catch (err) {
        process.stderr.write(`[scheduler] cron inactivity abort failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }, Math.max(0, remaining));
    timer?.unref?.();
  };
  schedule();

  return {
    touch: () => {
      if (stopped || tripped) return;
      lastActivityMs = now();
    },
    disarm: () => {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
    tripped: () => tripped,
  };
}

/** 触发时的失败消息（hermes `TimeoutError` 文案，带 last activity 的语义位）。 */
export function cronInactivityFailureMessage(taskName: string, limitSeconds: number): string {
  return `[CRON_FAILURE] Cron task "${taskName}" idle for more than ${limitSeconds}s (inactivity limit) — last activity: no progress events (agent run aborted)`;
}
