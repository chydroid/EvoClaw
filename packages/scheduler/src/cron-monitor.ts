/**
 * cron monitor hash 抑制门 — 纯逻辑模块（R20，对标 hermes cron/monitor.py）。
 *
 * 带 monitorScript/monitorUrl 源的 agent_prompt 定时任务，每个 tick **先跑源**，
 * 对输出精确字节做 SHA-256（hermes 同款：不做时间戳/空白归一——脚本必须产出稳定输出）
 * 与上次触发 agent 的 tick 的 hash 比对：
 *   - 不变 → 抑制 agent run（silent no_change 台账，零 LLM 成本）
 *   - 变了 / 首跑 → 生成注入 prompt 的 context block（bounded unified diff + 新输出）
 *   - 源失败 → 返回 error（调用方判 failed；**绝不**当变化处理，hash 不动）
 *
 * 状态边界（hermes 同款纪律）：hash + 快照在 agent 跑**之前**持久化——
 * 检测时刻即状态边界，agent run 失败不会导致同一内容反复告警。
 *
 * 本模块纯逻辑（无 fs / 无网络 / 无 crypto 以外的依赖外 IO）：
 * 快照文件 IO 与源执行由 server 侧 runner（apps/server cron-monitor-source）负责。
 */

import * as crypto from "node:crypto";

// ── prompt 注入上限（hermes monitor.py 常量同款）──
/** unified diff 注入上限 */
export const MONITOR_MAX_DIFF_CHARS = 4000;
/** 新输出注入上限（hermes 镜像 scheduler context_from 的 8k 截断） */
export const MONITOR_MAX_OUTPUT_CHARS = 8000;

/** tasks.json 上的 monitor 状态（对标 hermes job["monitor_state"]）。 */
export interface MonitorState {
  /** 上次触发 agent 的 tick 的输出 SHA-256 hex（精确 UTF-8 字节） */
  lastOutputHash: string;
  /** 上次变化时刻（ISO） */
  lastChangedAt: string;
}

/** 参与判定视图的任务（只读 hash 状态；写入经返回值交给调用方）。 */
export interface MonitorTaskView {
  monitorState?: MonitorState | null;
}

/** 一次 monitor 判定结果。 */
export interface MonitorOutcome {
  ok: boolean;
  /** false = 输出 hash 未变，抑制 agent run */
  changed: boolean;
  /** true = 该源第一次观察（无历史 hash） */
  firstRun: boolean;
  /** changed/firstRun 时注入 prompt 的 context block */
  contextBlock?: string;
  /** ok=false 时的错误（源失败——绝不视为变化） */
  error?: string;
  /** changed/firstRun 时调用方必须随快照一并持久化的新状态 */
  newState?: MonitorState;
}

/** 源失败结果（hermes：source failure is an ERROR, never a change）。 */
export function monitorSourceError(message: string): MonitorOutcome {
  return { ok: false, changed: false, firstRun: false, error: message };
}

/** 对输出精确 UTF-8 字节做 SHA-256（hermes hash_monitor_output 同款，无归一化）。 */
export function hashMonitorOutput(output: string): string {
  return crypto.createHash("sha256").update(output, "utf8").digest("hex");
}

/**
 * 有界 unified 行 diff（previous → current），上限 MONITOR_MAX_DIFF_CHARS。
 * hermes 用 difflib.unified_diff（LCS）；此处为 LCS 行 diff 的轻量实现，
 * 行数积超预算时退化为「新输出前 20 行」摘要（防巨型快照 O(n·m) 爆炸）。
 */
export function buildMonitorDiff(oldText: string, newText: string): string {
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");
  const lines: string[] = ["--- previous", "+++ current"];
  if (oldLines.length * newLines.length > 1_500_000) {
    lines.push("... [diff too large; showing first lines of new output]");
    for (const l of newLines.slice(0, 20)) lines.push(`+${l}`);
  } else {
    lines.push(...lcsDiffLines(oldLines, newLines));
  }
  let diff = lines.join("\n");
  if (diff.length > MONITOR_MAX_DIFF_CHARS) {
    // 注记计入预算（旧实现 slice(MAX) + 注记 → 总长超预算 79 字符）。
    const note = ` ... [showing first part of ${diff.length} chars] ... [diff truncated]`;
    const headLen = Math.max(0, MONITOR_MAX_DIFF_CHARS - note.length - 1);
    diff = diff.slice(0, headLen) + `\n` + note;
  }
  return diff;
}

/** LCS 行 diff：输出 `-`/`+`/` `（前缀空格）行（无 @@ hunk 头，注入 prompt 用）。 */
function lcsDiffLines(a: string[], b: string[]): string[] {
  const n = a.length;
  const m = b.length;
  // DP：dp[i][j] = LCS(a[i:], b[j:]) 长度
  const rows = m + 1;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(rows).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push(` ${a[i]}`);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push(`-${a[i]}`);
      i++;
    } else {
      out.push(`+${b[j]}`);
      j++;
    }
  }
  while (i < n) out.push(`-${a[i++]}`);
  while (j < m) out.push(`+${b[j++]}`);
  return out;
}

/**
 * 生成注入 prompt 的 context block（hermes check_monitor 的 first-run/changed 两态）。
 *
 * ★ R41（hermes 91494cd91d 同源）：输出/diff 超预算被截断时，旧实现只留
 *   `[output truncated]` 标记，agent 无从取回全文。现在若调用方给出快照
 *   文件路径（server 侧在 agent 跑之前已原子写全文快照），在截断提示里
 *   指名该路径与「下次 tick 覆盖」的时效提醒。
 */
function buildMonitorContextBlock(
  firstRun: boolean,
  oldOutput: string,
  newOutput: string,
  snapshotPath?: string,
): string {
  let shown = newOutput;
  if (shown.length > MONITOR_MAX_OUTPUT_CHARS) {
    const tail = snapshotPath
      ? `\n... [output truncated: showing first ${MONITOR_MAX_OUTPUT_CHARS} of ${newOutput.length} chars; the full latest snapshot is saved at ${snapshotPath} — read it with file_read before the next scheduled run overwrites it]`
      : `\n... [output truncated: showing first ${MONITOR_MAX_OUTPUT_CHARS} of ${newOutput.length} chars]`;
    shown = shown.slice(0, MONITOR_MAX_OUTPUT_CHARS) + tail;
  }
  const current = `### Current output\n\n\`\`\`\n${shown}\n\`\`\``;
  if (firstRun) {
    return (
      "## Monitor Baseline (first run)\n\n" +
      "This is the first observation of the monitored source — there is no previous output to diff against.\n\n" +
      current
    );
  }
  const diff = buildMonitorDiff(oldOutput, newOutput);
  return (
    "## MONITOR CHANGE DETECTED\n\n" +
    "The monitored source's output changed since the last agent-triggering run.\n\n" +
    `### Diff (previous → current)\n\n\`\`\`diff\n${diff}\n\`\`\`\n\n` +
    current
  );
}

/**
 * 判定一次 monitor 源输出是否触发 agent run（hermes check_monitor 的纯函数版，
 * 状态读写移出——快照/任务字段由调用方持久化）。
 *
 * @param output        源本次输出（精确字节语义）
 * @param view          任务当前 monitorState（null/缺省 = 首跑）
 * @param readOldSnapshot 读上次触发 agent 时的输出快照（首跑返回 ""）
 * @param now           状态时间戳（注入便于测试确定性）
 */
export function checkMonitorChange(opts: {
  output: string;
  view: MonitorTaskView;
  readOldSnapshot: () => string;
  now?: string;
  /** 快照文件绝对路径（截断时注入提示，agent 可 file_read 回读） */
  snapshotPath?: string;
}): MonitorOutcome {
  const rawState = opts.view.monitorState;
  const lastHash =
    rawState && typeof rawState.lastOutputHash === "string" && rawState.lastOutputHash
      ? rawState.lastOutputHash
      : undefined;

  const newHash = hashMonitorOutput(opts.output);
  if (lastHash !== undefined && newHash === lastHash) {
    return { ok: true, changed: false, firstRun: false };
  }

  const firstRun = lastHash === undefined;
  const oldOutput = firstRun ? "" : opts.readOldSnapshot();
  const contextBlock = buildMonitorContextBlock(firstRun, oldOutput, opts.output, opts.snapshotPath);
  const newState: MonitorState = {
    lastOutputHash: newHash,
    lastChangedAt: opts.now ?? new Date().toISOString(),
  };
  return { ok: true, changed: true, firstRun, contextBlock, newState };
}

/**
 * 判定 + 持久化的组合入口（调用方一行拿到「是否触发 agent」的结论）：
 * changed/firstRun 时**立即**调用 persistState（hash + 快照，agent 跑之前——
 * 检测时刻即状态边界）；不变时不写任何状态。
 */
export function evaluateMonitorChange(opts: {
  output: string;
  view: MonitorTaskView;
  /** 读上次触发 agent 时的输出快照（首跑返回 ""） */
  readSnapshot: () => string;
  /** 持久化新 hash 状态（快照一并由调用方在此回调里写） */
  persistState: (state: MonitorState) => void;
  now?: string;
  /** 快照文件绝对路径（截断时注入提示，agent 可 file_read 回读） */
  snapshotPath?: string;
}): MonitorOutcome {
  const outcome = checkMonitorChange({
    output: opts.output,
    view: opts.view,
    readOldSnapshot: opts.readSnapshot,
    now: opts.now,
    snapshotPath: opts.snapshotPath,
  });
  if (outcome.changed && outcome.newState) {
    opts.persistState(outcome.newState);
  }
  return outcome;
}

/** handlerConfig 是否声明了 monitor 源（monitorScript / monitorUrl）。 */
export function hasMonitorSource(config: Record<string, unknown> | null | undefined): boolean {
  if (!config) return false;
  const script = typeof config.monitorScript === "string" ? config.monitorScript.trim() : "";
  const url = typeof config.monitorUrl === "string" ? config.monitorUrl.trim() : "";
  return script.length > 0 || url.length > 0;
}
