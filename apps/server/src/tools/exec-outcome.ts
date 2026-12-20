/**
 * Node `child_process` 执行结果语义（单点真相，F1 反双份表）。
 *
 * 消费者：
 *  - scheduler-tools.ts 的 cron shell handler
 *  - cron-monitor-source.ts 的 monitorScript 执行器
 *
 * ★ 2026-12-19 审计的根因族：**把 execFile 的错误字段当成超时判据**。
 *   Node 24.21.0 实测（execFile + { timeout }）：
 *
 *   | 场景              | err.timedOut | err.killed | err.signal |
 *   |-------------------|--------------|------------|------------|
 *   | 真超时            | undefined    | **true**   | SIGTERM    |
 *   | 命令自杀 kill -TERM $$ | undefined | **false**  | SIGTERM    |
 *   | 外部 kill（parent .kill） | undefined    | **true** | SIGTERM    |
 *
 *   推论：
 *   - `err.signal === "SIGTERM"` **无法**区分超时与其它 SIGTERM 终止（三种场景全中）；
 *   - `err.timedOut` 在新版 Node 上是 undefined（只有旧版本/部分实现才有），不可单用；
 *   - `err.killed === true` 表示「Node 侧调过 child.kill()」——既覆盖超时，也覆盖
 *     外部对子进程的 kill；两者在回调错误对象上**不可区分**（Node 字段限制）。
 *     去掉 `signal` 判据后，自杀/自终止（killed=false）不再被误报为超时——这才是
 *     本模块修的那族 bug；外部 kill 误报属 Node 信息缺失，非本模块可解。
 *
 * 两个历史缺陷（均已实证）：
 *   - scheduler-tools 只看 signal → 任意 SIGTERM 被误报为超时（事件类型与
 *     「timed out after 60000ms」文案全错，根因误导）。
 *   - cron-monitor-source 只看 timedOut → **真超时被判成功**（`{ok:true}`），
 *     monitor 源失败被静默吞成「无变化」，首跑还会把空输出写成基线 hash。
 */

/** execFile 回调错误对象（Node 的 ExecException 之外补齐实测字段）。 */
export interface ExecFailureLike {
  timedOut?: boolean;
  killed?: boolean;
  signal?: NodeJS.Signals | string | null;
  message?: string;
}

/**
 * 该次 execFile 失败是否为**超时**（Node 自己因 timeout 杀了子进程）。
 *
 * 只认两个字段：`timedOut === true`（旧 Node 兼容）与 `killed === true`
 * （Node 侧调用过 child.kill()）。**刻意不认 `signal`**——自终止 SIGTERM 的
 * signal 与超时完全相同但 killed=false，认它会把非超时误报成超时。
 * 外部对子进程的 kill 与超时都置 killed=true，Node 回调错误对象上不可区分。
 */
export function isExecTimeout(err: ExecFailureLike | null | undefined): boolean {
  if (!err) return false;
  return err.timedOut === true || err.killed === true;
}

/**
 * 取失败的可读原因（用于把「失败」如实呈报给模型/运维）。
 *
 * 优先用子进程真实的 stderr；stderr 为空时回退到 err.message（Node 的
 * `Command failed: …`）并附带信号名——**不能丢**，否则「非零退出但无 stderr」
 * 的失败（如 `exit 3`）会退化成空字符串，让下游 `stderr.trim()` 判空后
 * 把失败当成成功。
 */
export function describeExecFailure(stderr: string | null | undefined, err: ExecFailureLike | null | undefined): string {
  const stderrText = String(stderr ?? "");
  if (stderrText.trim()) return stderrText;
  const message = err?.message ?? "command failed";
  const signal = err?.signal ? ` (signal ${err.signal})` : "";
  return `${message}${signal}`;
}
