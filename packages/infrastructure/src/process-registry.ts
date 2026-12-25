/**
 * Process-registry — 后台进程注册表 + watch pattern 限速 + 断路器 + PID 复用保护。
 *
 * 对标 Hermes `tools/process_registry.py`：
 *   追踪通过 terminal(background=true) 启动的后台进程，提供：
 *   - 输出缓冲（200KB 滚动窗口）
 *   - 状态轮询与日志检索
 *   - 阻塞等待（带中断支持）
 *   - 进程杀死（进程树终止 + 幸存者验证，Hermes ProcessTerminationMixin）
 *   - 崩溃恢复（JSON checkpoint）
 *   - 会话级 watch pattern 限速 + 全局断路器
 *   - PID 复用保护（host_start_time 内核 tick）
 *   - wait policy 静默等待策略（连续静默 2 轮后转让完成通知，Hermes _PROMOTE_AFTER）
 *
 * 限速策略：
 *   - per-session: 至少 15s 间隔一次 watch 通知，3 次连续 strike 后降级为 notify_on_complete
 *   - 全局: 10s 窗口内最多 15 次命中，超限后 30s 冷却
 */

import { ChildProcess } from "node:child_process";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { killProcessTree, pidExists } from "./process-tree-killer";
import type { KillOptions } from "./process-tree-killer";
import { ProcessCheckpointStore, readHostStartTime, redactCommand } from "./process-checkpoint";
import { WaitPolicyTracker } from "./process-wait-policy";

// ── 常量 ────────────────────────────────────────────────────

const MAX_OUTPUT_CHARS = 200_000; // 200KB 滚动输出缓冲
const FINISHED_TTL_SECONDS = 1800; // 完成进程保留 30 分钟
const MAX_PROCESSES = 64; // 追踪上限（running + finished 合计；只剪 finished，绝不杀运行中进程）

const WATCH_MIN_INTERVAL_SECONDS = 15; // per-session watch 通知最小间隔
const WATCH_STRIKE_LIMIT = 3; // 连续 strike 上限 → 禁用 watch

const WATCH_GLOBAL_MAX_PER_WINDOW = 15; // 全局 10s 窗口最大命中数
const WATCH_GLOBAL_WINDOW_SECONDS = 10;
const WATCH_GLOBAL_COOLDOWN_SECONDS = 30;

/** 静默晋升停轮注（对齐 Hermes process_registry._STOP_NOTE）：
 *  通知模型不要继续紧密轮询此静默进程——输出无变化时完成通知已接管。 */
const STOP_NOTE = "该进程连续两轮轮询输出无变化，已转为完成后主动通知模式；不再需要紧密轮询。";

/** wait 阻塞等待的事件门控步长（对齐 Hermes completion_event.wait(timeout≤1.0) 的 1s 节奏） */
const WAIT_TICK_MS = 1000;

// ── 类型定义 ────────────────────────────────────────────────

export type CompletionReason = "exited" | "killed" | "lost" | "failed_start" | "already_exited";
export type TerminationSource = "process.kill" | "kill_all" | "backend_lost" | "failed_start";
export type PidScope = "host" | "sandbox";

export interface ProcessSession {
  /** 唯一会话 ID（"proc_xxxxxxxxxxxx"） */
  id: string;
  /** 原始命令字符串 */
  command: string;
  /** 任务/沙箱隔离 key */
  taskId: string;
  /** 网关会话 key（用于 reset 保护） */
  sessionKey: string;
  /** OS 进程 ID */
  pid: number | null;
  /** ChildProcess 句柄（仅本地） */
  process: ChildProcess | null;
  /** 工作目录 */
  cwd: string | null;
  /** 启动时间（time.time() 等价） */
  startedAt: number;
  /** 完成时间戳（markCompleted 时设置；null 表示仍在运行）。
   *  pruneExpired 用此字段而非 startedAt 算 TTL，避免长任务一完成就被清理。 */
  finishedAt: number | null;
  /** 内核启动 ticks — PID 复用保护（/proc/<pid>/stat f22） */
  hostStartTime: number | null;
  /** 是否已完成 */
  exited: boolean;
  /** 退出码（运行中为 null） */
  exitCode: number | null;
  /** 完成原因 */
  completionReason: CompletionReason;
  /** 终止来源 */
  terminationSource: TerminationSource | "";
  /** 滚动输出缓冲（最后 MAX_OUTPUT_CHARS 字符） */
  outputBuffer: string;
  /** 累计输出字符数（spawn 时从 0 单调递增）— wait policy 静默判定依据
   * （对齐 Hermes ProcessSession.total_output_chars） */
  totalOutputChars: number;
  /** wait policy 晋升停轮注（对齐 Hermes _STOP_NOTE）：告知模型不再需要紧密轮询 */
  stopNote: string;
  /** 最大输出字符数 */
  maxOutputChars: number;
  /** 是否从崩溃恢复（无管道） */
  detached: boolean;
  /** PID 范围：host / sandbox */
  pidScope: PidScope;
  /** watcher 平台 */
  watcherPlatform: string;
  /** watcher chat id */
  watcherChatId: string;
  /** watcher user id */
  watcherUserId: string;
  /** watcher thread id */
  watcherThreadId: string;
  /** watcher 消息 id（reply anchor） */
  watcherMessageId: string;
  /** watcher 轮询间隔（0 = 无 watcher） */
  watcherInterval: number;
  /** 进程退出时排队通知 agent */
  notifyOnComplete: boolean;
  /** watch 模式列表 — 输出匹配任一模式时触发通知 */
  watchPatterns: string[];
}

/** watch 通知事件 */
export interface WatchEvent {
  sessionId: string;
  type: "watch_match" | "completion";
  match?: string;
  output?: string;
  exitCode?: number;
  timestamp: number;
}

// ── 内部状态（per-session 限速） ───────────────────────────

interface WatchRateLimitState {
  lastEmitAt: number;
  cooldownUntil: number;
  strikeCandidate: boolean;
  consecutiveStrikes: number;
  hits: number;
  suppressed: number;
  disabled: boolean;
}

// ── ProcessRegistry 类 ─────────────────────────────────────

/**
 * 后台进程注册表（单例）。
 *
 * 线程安全（通过方法同步保证）。被以下方访问：
 *   - Executor 线程（terminal_tool, process tool handlers）
 *   - 网关事件循环（watcher tasks, session reset checks）
 *   - 清理线程（沙箱 reaping 协调）
 */
export class ProcessRegistry {
  private running: Map<string, ProcessSession> = new Map();
  private finished: Map<string, ProcessSession> = new Map();
  private watchState: Map<string, WatchRateLimitState> = new Map();
  private completionQueue: WatchEvent[] = [];
  private completionConsumed: Set<string> = new Set();
  private pollObserved: Set<string> = new Set();
  /** wait policy 静默计数器（对齐 Hermes process_registry_wait_policy） */
  private waitPolicy = new WaitPolicyTracker();

  // 全局 watch 断路器
  private globalWindowStart = 0;
  private globalWindowHits = 0;
  private globalTrippedUntil = 0;
  private globalSuppressedDuringTrip = 0;

  private static instance: ProcessRegistry | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  /** checkpoint 持久化（未 attach 时崩溃恢复/自动写均为 no-op，不影响前台路径） */
  private checkpointStore: ProcessCheckpointStore | null = null;
  /** 存活探针（默认 pidExists；测试可注入控制恢复命运判定） */
  private pidAliveProbe: (pid: number) => Promise<boolean> = pidExists;

  /** 定时清理过期会话（每 5 分钟）。unref 避免阻止进程退出。 */
  constructor() {
    this.pruneTimer = setInterval(() => this.pruneExpired(), 5 * 60 * 1000);
    this.pruneTimer.unref?.();
  }

  /** 单例访问 */
  static getInstance(): ProcessRegistry {
    if (!ProcessRegistry.instance) {
      ProcessRegistry.instance = new ProcessRegistry();
    }
    return ProcessRegistry.instance;
  }

  /** 停止定时清理（用于关闭/测试） */
  dispose(): void {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
  }

  /**
   * 注册一个后台进程。
   *
   * @param opts 进程信息
   */
  register(opts: {
    command: string;
    taskId?: string;
    sessionKey?: string;
    pid?: number | null;
    process?: ChildProcess | null;
    cwd?: string | null;
    hostStartTime?: number | null;
    watchPatterns?: string[];
    notifyOnComplete?: boolean;
    pidScope?: PidScope;
  }): ProcessSession {
    const id = `proc_${randomUUID()}`;
    const pid = opts.pid ?? opts.process?.pid ?? null;
    // PID 复用保护基准：显式传入优先；否则 spawn 时即时读取（/proc/<pid>/stat f22）。
    // 非 Linux 读不到 → null（降级为纯存活探测，见 readHostStartTime 注释）。
    const hostStartTime =
      opts.hostStartTime !== undefined ? opts.hostStartTime : pid != null ? readHostStartTime(pid) : null;
    const session: ProcessSession = {
      id,
      command: opts.command,
      taskId: opts.taskId ?? "",
      sessionKey: opts.sessionKey ?? "",
      pid,
      process: opts.process ?? null,
      cwd: opts.cwd ?? null,
      startedAt: Date.now(),
      finishedAt: null,
      hostStartTime,
      exited: false,
      exitCode: null,
      completionReason: "exited",
      terminationSource: "",
      outputBuffer: "",
      totalOutputChars: 0,
      stopNote: "",
      maxOutputChars: MAX_OUTPUT_CHARS,
      detached: false,
      pidScope: opts.pidScope ?? "host",
      watcherPlatform: "",
      watcherChatId: "",
      watcherUserId: "",
      watcherThreadId: "",
      watcherMessageId: "",
      watcherInterval: 0,
      notifyOnComplete: opts.notifyOnComplete ?? false,
      watchPatterns: opts.watchPatterns ?? [],
    };

    // ★ R29（P1/P5，对齐 hermes _prune_if_needed）：容量剪枝只淘汰 finished 记录，
    // 绝不 kill 运行中的用户进程。旧实现在 running 满 64 时杀最旧运行进程——
    // 注册第 65 个后台任务会静默终止一个仍在工作的任务（数据丢失）。
    this.pruneIfNeeded();

    this.running.set(id, session);
    // R33（对齐 Hermes pm/client.py 759a620fb99）：工作进程在请求写完前就死掉时，
    // stdin.write() 会异步 emit EPIPE error —— 没有监听器会变成未捕获异常，
    // 一次后台任务失败就能拖垮整个网关。这里统一给三个管道挂 no-op error 监听，
    // 并把错误记入 stopNote；写侧 writeStdin 已有同步 try/catch，两侧收口后
    // 「进程早死」只表现为一次普通的失败返回，而不是进程崩溃。
    if (session.process) {
      for (const pipe of [session.process.stdin, session.process.stdout, session.process.stderr]) {
        // 测试里 ChildProcess 常用简化 stub（只有 write/end，没有 EventEmitter），
        // 运行时的真实管道一定有 on；用 typeof 守卫兼顾两者。
        if (typeof pipe?.on === "function") {
          pipe.on("error", (err: NodeJS.ErrnoException) => {
            const detail = err?.code ?? err?.message ?? String(err);
            session.stopNote = `pipe error: ${detail}`;
          });
        }
      }
    }
    if (session.watchPatterns.length > 0) {
      this.watchState.set(id, {
        lastEmitAt: 0,
        cooldownUntil: 0,
        strikeCandidate: false,
        consecutiveStrikes: 0,
        hits: 0,
        suppressed: 0,
        disabled: false,
      });
    }

    // checkpoint：spawn 后立即落盘（Hermes _write_checkpoint 时机①）。
    // 未 attach 时 saveCheckpoint 为 no-op；fire-and-forget 不阻塞命令路径。
    if (this.checkpointStore) void this.saveCheckpoint().catch(() => {});

    return session;
  }

  /**
   * 追加输出到会话的滚动缓冲。
   */
  appendOutput(sessionId: string, chunk: string): void {
    const session = this.running.get(sessionId);
    if (!session) return;
    const trimmedChunk = this.stripShellNoise(chunk);
    // wait policy 计数器：累计吞入字符数（log buffer 滚动丢弃早期字符不影响，
    // 静默判定基于"自上次轮询起是否有新输出"）
    session.totalOutputChars += trimmedChunk.length;
    session.outputBuffer = (session.outputBuffer + trimmedChunk).slice(-session.maxOutputChars);

    // 检查 watch patterns
    if (session.watchPatterns.length > 0 && !session.exited) {
      this.checkWatchPatterns(sessionId, trimmedChunk);
    }
  }

  /** 剥离 shell 启动噪声 */
  private stripShellNoise(text: string): string {
    const noiseSubstrings = [
      "bash: cannot set terminal process group",
      "bash: no job control in this shell",
      "no job control in this shell",
      "cannot set terminal process group",
      "tcsetattr: Inappropriate ioctl for device",
    ];
    let result = text;
    for (const noise of noiseSubstrings) {
      while (result.includes(noise)) {
        const idx = result.indexOf(noise);
        const lineEnd = result.indexOf("\n", idx);
        if (lineEnd < 0) {
          result = result.slice(0, idx);
        } else {
          result = result.slice(0, idx) + result.slice(lineEnd + 1);
        }
      }
    }
    return result;
  }

  /**
   * 标记会话为已完成。
   * wait policy：退出即 forget（静默计数失效）。
   */
  markCompleted(sessionId: string, exitCode: number | null, reason: CompletionReason = "exited", source: TerminationSource | "" = ""): void {
    const session = this.running.get(sessionId);
    if (!session) return;
    session.exited = true;
    session.exitCode = exitCode;
    session.completionReason = reason;
    session.terminationSource = source;
    session.finishedAt = Date.now();
    this.waitPolicy.forget(sessionId);

    // 移到 finished 表
    this.running.delete(sessionId);
    this.finished.set(sessionId, session);

    // checkpoint：完成态落盘（Hermes _write_checkpoint 时机：退出时写，恢复方
    // 据此区分「死会话」与「运行中待探测」）。未 attach 为 no-op。
    if (this.checkpointStore) void this.saveCheckpoint().catch(() => {});

    // 排队完成通知
    if (session.notifyOnComplete && !this.completionConsumed.has(sessionId)) {
      this.completionQueue.push({
        sessionId,
        type: "completion",
        exitCode: exitCode ?? undefined,
        output: session.outputBuffer.slice(-2000),
        timestamp: Date.now(),
      });
    }
  }

  /**
   * 轮询会话状态（只读，不消费通知）。
   * wait policy：poll 是观察行为 → 静默计数推进（连续 2 轮无输出晋升完成通知接管）。
   */
  poll(sessionId: string): ProcessSession | null {
    const session = this.running.get(sessionId) ?? this.finished.get(sessionId);
    if (session) {
      this.pollObserved.add(sessionId);
      this.waitPolicy.sawObserver(sessionId);
      if (!session.exited) {
        this.observeWaiting(sessionId, session, "poll");
      }
    }
    return session ?? null;
  }

  /**
   * 只读获取会话（不推进 wait policy）。
   * `poll()` 带观察副作用；process_manage 的 log/list 需要无副作用的查找。
   */
  get(sessionId: string): ProcessSession | null {
    return this.running.get(sessionId) ?? this.finished.get(sessionId) ?? null;
  }

  /**
   * 读取会话日志。
   */
  readLog(sessionId: string, tailBytes?: number): string {
    const session = this.running.get(sessionId) ?? this.finished.get(sessionId);
    if (!session) return "";
    const buf = session.outputBuffer;
    if (tailBytes && tailBytes > 0 && buf.length > tailBytes) {
      return buf.slice(-tailBytes);
    }
    return buf;
  }

  /**
   * 写入 stdin（原样，不补换行）。
   * 返回 false 表示会话不存在 / 已退出 / 启动时未接 stdin 管道。
   */
  writeStdin(sessionId: string, data: string): boolean {
    const session = this.running.get(sessionId) ?? this.finished.get(sessionId);
    if (!session || session.exited || !session.process?.stdin || session.process.stdin.destroyed) return false;
    // R33：异步 EPIPE 已由 register() 的 error 监听记入 stopNote；这里同步返回
    // 失败，调用方拿到统一的 false（而不是有时 false、有时进程崩溃）。
    if (session.stopNote.startsWith("pipe error:")) return false;
    try {
      session.process.stdin.write(data);
      return true;
    } catch {
      session.stopNote = "pipe error: sync write failed";
      return false;
    }
  }

  /** 写入 stdin 并补一个换行（回答交互式提示）。 */
  submitStdin(sessionId: string, data: string): boolean {
    return this.writeStdin(sessionId, `${data}\n`);
  }

  /** 关闭 stdin（发送 EOF）。 */
  closeStdin(sessionId: string): boolean {
    const session = this.running.get(sessionId) ?? this.finished.get(sessionId);
    if (!session || session.exited || !session.process?.stdin || session.process.stdin.destroyed) return false;
    try {
      session.process.stdin.end();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 杀死进程。
   * 对已退出的进程 kill() 会抛 ESRCH；捕获后仍标记完成，避免僵尸会话驻留。
   *
   * 挂接进程树终止 + 幸存者验证（对齐 Hermes ProcessTerminationMixin fail-closed）：
   *   SIGTERM 后 settle 复查有幸存者 → 不写 killed 收据、会话保留在 running，返回 false。
   */
  async kill(sessionId: string, killOpts?: KillOptions): Promise<boolean> {
    const session = this.running.get(sessionId);
    if (!session) {
      // 不在 running 表（未知 / 已完成 / adopt 时判 lost）→ 旧契约：false。
      // process_manage 对 finished 会话据此如实报「Process already exited.」，
      // 不假装刚杀掉了它。
      return false;
    }
    if (!session.process) {
      // 无句柄（崩溃恢复认领的 detached 会话）→ PID + host_start_time 双校验路径
      return this.killDetached(session, killOpts);
    }
    let alreadyExited = false;
    try {
      session.process.kill("SIGTERM");
    } catch (err: unknown) {
      const code = (err as { code?: string } | null)?.code;
      // ESRCH (No such process) / ENOENT (Windows 等价) → 进程已退出
      if (code === "ESRCH" || code === "ENOENT") {
        alreadyExited = true;
      } else {
        return false;
      }
    }

    // 进程树终止 + 幸存者验证（grace 上限 2s；无真实 pid 时跳过复查）。
    // killOpts 透传（测试注入 isAlive stub / 缩短 settle）。
    // 已确认进程退出（ESRCH/ENOENT）时不再 killProcessTree：
    // PID 可能已被系统复用，对已退出会话执行整树击杀会误杀无关进程。
    const pid = alreadyExited ? undefined : session.process.pid ?? session.pid;
    if (pid) {
      const tree = await killProcessTree(pid, {
        gracePeriodMs: killOpts?.gracePeriodMs ?? 2000,
        killSettleMs: killOpts?.killSettleMs,
        isAlive: killOpts?.isAlive,
      });
      if ((tree.survivors?.length ?? 0) > 0) {
        // fail-closed：无法确认整棵树终止 → 不写 killed 收据、会话保留在 running
        console.warn("[process-registry] kill 幸存者验证失败，会话保留在 running", {
          sessionId,
          pid,
          survivors: tree.survivors,
        });
        return false;
      }
    }

    this.markCompleted(
      sessionId,
      null,
      alreadyExited ? "already_exited" : "killed",
      "process.kill",
    );
    return true;
  }

  /**
   * 杀死无句柄的 detached 会话（崩溃恢复认领的进程）。
   *
   * PID 复用保护（Hermes _terminate_host_pid 语义）：发信号前做
   * 存活 + host_start_time 双校验——
   *   - PID 不存活 → 直接标记完成（already_exited），不发任何信号；
   *   - tick 正性不符（PID 已被复用给陌生进程）→ **不发信号**，
   *     记 lost 完成（不发明退出码）；陌生 PID 归别人管；
   *   - tick 不可读（非 Linux / 旧 checkpoint）→ 存活即属我们（fail-open
   *     仅限存活探测；误杀风险由「无句柄 + detached」场景的低频性兜底）。
   * 校验通过才走 killProcessTree（递归=false：无句柄无法枚举子进程，
   * 只信号记录里的 PID，不扩张后代集——避免误伤复用 PID 的子孙树）。
   */
  private async killDetached(session: ProcessSession, killOpts?: KillOptions): Promise<boolean> {
    const pid = session.pid;
    if (pid == null) {
      // 连 PID 都没有（spawn 即失败 / 记录不全）→ 无法探测也无法信号，
      // 保持旧契约：返回 false、不改会话状态（会话留在 running，LRU/剪枝兜底）
      return false;
    }
    const alive = await this.pidAliveProbe(pid);
    if (!alive) {
      this.markCompleted(session.id, null, "already_exited", "process.kill");
      return true;
    }
    if (session.hostStartTime !== null) {
      const current = readHostStartTime(pid);
      if (current !== null && current !== session.hostStartTime) {
        // PID 已复用 → 记 lost，**绝不信号**（对齐 Hermes _close_reused_detached）
        this.markCompleted(session.id, null, "lost", "process.kill");
        return true;
      }
    }
    const tree = await killProcessTree(pid, {
      gracePeriodMs: killOpts?.gracePeriodMs ?? 2000,
      killSettleMs: killOpts?.killSettleMs,
      isAlive: killOpts?.isAlive,
      recursive: false,
    });
    if ((tree.survivors?.length ?? 0) > 0) {
      console.warn("[process-registry] detached kill 幸存者验证失败，会话保留在 running", {
        sessionId: session.id,
        pid,
        survivors: tree.survivors,
      });
      return false;
    }
    this.markCompleted(session.id, null, "killed", "process.kill");
    return true;
  }

  /**
   * 杀死所有运行中的进程（用于 session reset）。
   */
  async killAll(sessionKey?: string): Promise<number> {
    // 先快照待杀死的 id，避免迭代 Map 时 kill()->markCompleted()->running.delete
    // 修改 Map 导致迭代器跳过条目。
    const ids = Array.from(this.running.entries())
      .filter(([, session]) => !sessionKey || session.sessionKey === sessionKey)
      .map(([id]) => id);
    let killed = 0;
    for (const id of ids) {
      if (await this.kill(id)) killed++;
    }
    return killed;
  }

  /** R32：wait 实测耗时（毫秒）。仅在 wait() 内设置，调用方需在调用前置 null。 */
  lastWaitMs: number | null = null;

  /**
   * 阻塞等待会话结束或超时。
   *
   * 对齐 Hermes wait policy（process_registry_wait_policy.py）：
   *   - 节奏：≤1s 事件门控轮询（sleep 而非空转；WAIT_TICK_MS 对齐 Hermes 1.0s 上限）；
   *   - 超时歧义：等待期间输出无变化 → 该次等待计一次静默轮；连续 2 次静默后晋升
   *     ——notify_on_complete 接管 + stop note 告知模型不再紧密轮询（Hermes _STOP_NOTE 语义）；
   *   - 进程已退出 → 计数器 forget，返回快照（调用方可选 drainNotifications）。
   */
  /** R32（对齐 hermes 83345f8d79e「wait reports the seconds it slept」）：
   *  wait 除会话快照外返回本次真实等待毫秒数。此前工具层上报请求秒数，
   *  进程 1s 退出却报等了 300s —— 模型据此误判进程响应性。 */
  async wait(sessionId: string, timeoutMs: number = 1000): Promise<ProcessSession | null> {
    const existing = this.running.get(sessionId) ?? this.finished.get(sessionId);
    if (!existing) return null;
    this.waitPolicy.sawObserver(sessionId);

    // 事件门控节奏轮询（Hermes completion_event.wait(timeout≤1.0) 语义）
    const started = Date.now();
    const deadline = started + Math.max(0, timeoutMs);
    for (;;) {
      // R32：先看退出再睡——此前无论进程是否已结束都要先睡满一个 tick，
      // 对「进程早已退出」的会话白白阻塞 1s，也让实测等待秒数失真。
      if (existing.exited) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await this.sleep(Math.min(WAIT_TICK_MS, remaining));
      if (existing.exited) break; // 同一对象引用：markCompleted 置位 exited 即可提前退出等待
    }

    const session = this.running.get(sessionId) ?? this.finished.get(sessionId);
    this.lastWaitMs = session ? Date.now() - started : null;
    if (!session) return null;
    if (session.exited) {
      this.waitPolicy.forget(sessionId); // 退出 → 计数失效
      return session;
    }
    // 本次 wait 的静默观察（超时仍在运行）→ 静默计数推进 / 晋升
    const observed = this.waitPolicy.observeAction(sessionId, "wait", session.totalOutputChars, true);
    if (observed.promoted) {
      session.notifyOnComplete = true;
      session.stopNote = STOP_NOTE;
    }
    return session;
  }

  /**
   * 会话是否已被 wait policy 晋升（测试/诊断用）。
   */
  isWaitPromoted(sessionId: string): boolean {
    return this.waitPolicy.isPromoted(sessionId);
  }

  /**
   * 读取会话静默晋升 stop note（测试/诊断用）。
   */
  getStopNote(sessionId: string): string {
    const s = this.running.get(sessionId) ?? this.finished.get(sessionId);
    return s?.stopNote ?? "";
  }

  // ── wait policy 观察辅助 ──────────────────────────────────

  /**
   * 一次 wait/poll 观察 → 静默计数推进；晋升时执行副作用
   * （notify_on_complete 接管 + stop note，Hermes _STOP_NOTE 语义）。
   */
  private observeWaiting(sessionId: string, session: ProcessSession, action: "wait" | "poll"): void {
    const observed = this.waitPolicy.observeAction(sessionId, action, session.totalOutputChars, !session.exited);
    if (observed.promoted) {
      session.notifyOnComplete = true;
      session.stopNote = STOP_NOTE;
    }
  }

  /** 等待用 sleep（unref 不阻止进程退出——wait() 自身驱动等待不受其影响） */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, Math.max(1, ms));
      t.unref?.();
    });
  }

  /**
   * 排空通知队列。
   */
  drainNotifications(): WatchEvent[] {
    const events = [...this.completionQueue];
    this.completionQueue = [];
    return events;
  }

  /**
   * 标记通知已被消费（agent 通过 wait/log 已获取）。
   * 同时清掉尚未取走的同会话完成通知，避免重复回投。
   */
  markConsumed(sessionId: string): void {
    this.completionConsumed.add(sessionId);
    this.completionQueue = this.completionQueue.filter((e) => e.sessionId !== sessionId);
  }

  /**
   * ★ R42：查看（不出队）指定会话的完成通知——与 takeNotificationsForSession
   * 过滤条件逐字一致。消息边界回投改为「peek → chat → ack」：chat 失败时
   * 事件仍在队列，下条消息重投；旧 take 语义下 chat 抛错即永久丢失。
   */
  peekNotificationsForSession(sessionKey: string): WatchEvent[] {
    if (!sessionKey) return [];
    return this.completionQueue.filter((event) => {
      const session = this.running.get(event.sessionId) ?? this.finished.get(event.sessionId);
      return session?.sessionKey === sessionKey;
    });
  }

  /**
   * 按网关会话 key 取走完成通知（其余会话的通知保留）。
   * 背景进程登记时写入 sessionKey；服务器在消息边界按会话回投。
   */
  takeNotificationsForSession(sessionKey: string): WatchEvent[] {
    if (!sessionKey) return [];
    const taken: WatchEvent[] = [];
    const kept: WatchEvent[] = [];
    const takenIds = new Set<string>();
    for (const event of this.completionQueue) {
      const session = this.running.get(event.sessionId) ?? this.finished.get(event.sessionId);
      if (session?.sessionKey === sessionKey) {
        taken.push(event);
        takenIds.add(event.sessionId);
      } else kept.push(event);
    }
    this.completionQueue = kept;
    // ★ 审计 2026-12-24（P1-11）：本会话的完成事件已被取走并回投 → 同一事务内
    //   标记已消费。旧实现不标记，finished 会话被 retainedForDelivery 永久豁免：
    //   pruneExpired 永远剪不掉它（内存/进程表只增不减），且同会话的
    //   watch_match 事件已被静默过滤丢弃、永远不会触发 markConsumed。
    for (const id of takenIds) this.completionConsumed.add(id);
    return taken;
  }

  // ── watch pattern 限速 ───────────────────────────────────

  /**
   * 检查输出是否匹配 watch patterns，命中时排队通知（受限于限速）。
   */
  private checkWatchPatterns(sessionId: string, chunk: string): void {
    const session = this.running.get(sessionId);
    if (!session || session.watchPatterns.length === 0) return;

    const state = this.watchState.get(sessionId);
    if (!state || state.disabled) return;

    // 全局断路器
    const now = Date.now();
    if (now < this.globalTrippedUntil) {
      this.globalSuppressedDuringTrip++;
      state.suppressed++;
      return;
    }

    // 检查是否在 cooldown 内
    if (now < state.cooldownUntil) {
      if (state.strikeCandidate) {
        // 已经是 candidate 的窗口内又命中 → strike
      } else {
        state.strikeCandidate = true;
        state.consecutiveStrikes++;
        state.suppressed++;

        if (state.consecutiveStrikes >= WATCH_STRIKE_LIMIT) {
          state.disabled = true;
          // 降级为 notify_on_complete
          session.notifyOnComplete = true;
        }
      }
      return;
    }

    // cooldown 已过期：重置 strike 状态（与 Hermes _check_watch_patterns 一致，
    // 健康窗口过后清零 consecutiveStrikes，避免偶发命中累计导致永久降级）
    // 仅当上一窗口未产生 strike_candidate（即无 match）时重置 consecutiveStrikes，
    // 保持 strike 序列的连续性语义。
    if (!state.strikeCandidate) {
      state.consecutiveStrikes = 0;
    }
    state.strikeCandidate = false;

    // 实际匹配检测（逐行 substring，与 Hermes _check_watch_patterns 一致；
    // 避免 regex 元字符误匹配 + 防 ReDoS）
    let matchedPattern: string | null = null;
    const lines = chunk.split("\n");
    outer: for (const line of lines) {
      for (const pattern of session.watchPatterns) {
        if (line.includes(pattern)) {
          matchedPattern = pattern;
          break outer;
        }
      }
    }
    if (!matchedPattern) return;

    // 全局窗口检查
    if (now - this.globalWindowStart > WATCH_GLOBAL_WINDOW_SECONDS * 1000) {
      this.globalWindowStart = now;
      this.globalWindowHits = 0;
    }
    this.globalWindowHits++;
    if (this.globalWindowHits > WATCH_GLOBAL_MAX_PER_WINDOW) {
      this.globalTrippedUntil = now + WATCH_GLOBAL_COOLDOWN_SECONDS * 1000;
      this.globalSuppressedDuringTrip = 0;
      state.suppressed++;
      return;
    }

    // 通过限速 → 排队通知
    state.lastEmitAt = now;
    state.cooldownUntil = now + WATCH_MIN_INTERVAL_SECONDS * 1000;
    state.strikeCandidate = false; // 重置 strike candidate
    state.consecutiveStrikes = 0; // 成功 emit 重置连续 strike
    state.hits++;

    this.completionQueue.push({
      sessionId,
      type: "watch_match",
      match: matchedPattern,
      output: chunk.slice(-500),
      timestamp: now,
    });
  }

  /**
   * 获取 watch 限速统计。
   */
  getWatchStats(sessionId: string): {
    hits: number;
    suppressed: number;
    disabled: boolean;
    consecutiveStrikes: number;
  } | null {
    const state = this.watchState.get(sessionId);
    if (!state) return null;
    return {
      hits: state.hits,
      suppressed: state.suppressed,
      disabled: state.disabled,
      consecutiveStrikes: state.consecutiveStrikes,
    };
  }

  // ── 清理 ─────────────────────────────────────────────────

  /**
   * 清理过期的已完成会话（超过 FINISHED_TTL_SECONDS）。
   * 用 finishedAt 而非 startedAt 算 age：长任务一完成就立即清理会丢失日志读取窗口。
   * （有意区别于 hermes 的 started_at 口径——回归测试锁定，勿改回。）
   * ★ R29（P5）：完成通知尚未送达的会话豁免——剪掉它会抹掉「通知在路上」的唯一
   * 记录（takeNotificationsForSession 查不到 sessionKey → 通知滞留队列永不投递）。
   */
  pruneExpired(): number {
    const now = Date.now();
    let pruned = 0;
    for (const [id, session] of this.finished.entries()) {
      if (this.retainedForDelivery(id, session)) continue;
      // 用 finishedAt（若存在）作为 TTL 起点；否则回退到 startedAt
      const baseTime = session.finishedAt ?? session.startedAt;
      const ageSeconds = (now - baseTime) / 1000;
      if (ageSeconds > FINISHED_TTL_SECONDS) {
        this.dropFinished(id);
        pruned++;
      }
    }
    return pruned;
  }

  /**
   * 完成通知是否仍在投递途中（对齐 hermes retained_for_delivery）。
   * 两种在途形态：① 事件仍在 completionQueue 排队；② 已开启完成通知但尚未被
   * 消费（completionConsumed 未标记）——drain/take 取走事件后、markConsumed 前
   * 的窗口同样受保护。
   */
  private retainedForDelivery(id: string, session: ProcessSession): boolean {
    if (session.notifyOnComplete && !this.completionConsumed.has(id)) return true;
    return this.completionQueue.some((e) => e.sessionId === id);
  }

  /** 移除一条 finished 记录及其全部伴生状态（单一出口，防漏删）。 */
  private dropFinished(id: string): void {
    this.finished.delete(id);
    this.watchState.delete(id);
    this.completionConsumed.delete(id);
    this.pollObserved.delete(id);
  }

  /**
   * ★ R29（P1，对齐 hermes _prune_if_needed）：容量剪枝。
   * 上限按 running + finished 合计；只淘汰 finished（先过期、再最旧），
   * 运行中进程永不被剪枝路径终止。在途通知的 finished 记录豁免；
   * 若 finished 全部受保护则允许暂时超限（与 hermes 一致，投递完成后自然回落）。
   */
  private pruneIfNeeded(): void {
    this.pruneExpired();
    while (this.running.size + this.finished.size >= MAX_PROCESSES) {
      let oldestId: string | null = null;
      let oldestTime = Infinity;
      for (const [id, session] of this.finished.entries()) {
        if (this.retainedForDelivery(id, session)) continue;
        if (session.startedAt < oldestTime) {
          oldestTime = session.startedAt;
          oldestId = id;
        }
      }
      if (!oldestId) break; // 无可剪记录（全运行中 / 全在途）→ 允许暂时超限
      this.dropFinished(oldestId);
    }
  }

  /**
   * 列出所有运行中会话。
   */
  listRunning(): ProcessSession[] {
    return Array.from(this.running.values());
  }

  /**
   * 列出所有已完成会话。
   */
  listFinished(): ProcessSession[] {
    return Array.from(this.finished.values());
  }

  /**
   * PID 复用保护：检查 PID 是否仍指向同一进程。
   *
   * 通过比较 hostStartTime（内核启动 ticks）判断。
   * 若 hostStartTime 不同，说明 PID 已被复用，原进程已死。
   */
  isPidReused(sessionId: string, currentHostStartTime: number): boolean {
    const session = this.running.get(sessionId) ?? this.finished.get(sessionId);
    if (!session || session.hostStartTime === null) return false;
    return session.hostStartTime !== currentHostStartTime;
  }

  // ── 崩溃恢复（checkpoint） ───────────────────────────────

  /**
   * 持久化 checkpoint 到文件（用于崩溃恢复）。
   *
   * 注意：调用方需使用 atomicWriteFile 写入（项目硬约束）。
   * 本方法返回 JSON 字符串，由调用方负责原子写入。
   * command 落盘前脱敏（recovery 只展示、绝不重跑，脱敏无损，对齐 Hermes #77484）。
   */
  serializeCheckpoint(): string {
    const sessions = [...this.running.values(), ...this.finished.values()].map((s) => ({
      id: s.id,
      command: redactCommand(s.command),
      taskId: s.taskId,
      sessionKey: s.sessionKey,
      pid: s.pid,
      cwd: s.cwd,
      startedAt: s.startedAt,
      // ★ 审计 2026-12-24（P2-5）：finishedAt 必须随 checkpoint 落盘。旧实现丢弃它，
      //   重启恢复后 finished 会话以 null 回填，pruneExpired 退回 startedAt 计龄——
      //   长任务一恢复就立即过期被剪掉（日志读取窗口丢失）。
      finishedAt: s.finishedAt,
      hostStartTime: s.hostStartTime,
      exited: s.exited,
      exitCode: s.exitCode,
      completionReason: s.completionReason,
      detached: true, // 恢复后无管道
      pidScope: s.pidScope,
      totalOutputChars: s.totalOutputChars,
    }));
    return JSON.stringify({
      version: 1,
      savedAt: Date.now(),
      sessions,
    }, null, 2);
  }

  /**
   * 从 checkpoint 恢复。
   */
  restoreFromCheckpoint(json: string): number {
    try {
      const data = JSON.parse(json) as {
        sessions: Array<Partial<ProcessSession> & { id: string }>;
      };
      if (!data.sessions || !Array.isArray(data.sessions)) return 0;

      let restored = 0;
      for (const s of data.sessions) {
        if (!s.id || !s.command) continue;
        const session: ProcessSession = {
          id: s.id,
          command: s.command,
          taskId: s.taskId ?? "",
          sessionKey: s.sessionKey ?? "",
          pid: s.pid ?? null,
          process: null,
          cwd: s.cwd ?? null,
          startedAt: s.startedAt ?? Date.now(),
          finishedAt: s.finishedAt ?? null,
          hostStartTime: s.hostStartTime ?? null,
          exited: s.exited ?? false,
          exitCode: s.exitCode ?? null,
          completionReason: s.completionReason ?? "exited",
          terminationSource: "",
          outputBuffer: "",
          totalOutputChars: s.totalOutputChars ?? 0,
          stopNote: "",
          maxOutputChars: MAX_OUTPUT_CHARS,
          detached: true,
          pidScope: s.pidScope ?? "host",
          watcherPlatform: "",
          watcherChatId: "",
          watcherUserId: "",
          watcherThreadId: "",
          watcherMessageId: "",
          watcherInterval: 0,
          notifyOnComplete: false,
          watchPatterns: [],
        };

        if (session.exited) {
          this.finished.set(session.id, session);
        } else {
          // 恢复的运行中进程已无管道，标记为 detached
          this.running.set(session.id, session);
        }
        restored++;
      }
      return restored;
    } catch {
      return 0;
    }
  }

  /**
   * 接入 checkpoint 存储（服务启动时由 server 调用；不 attach 则自动写 / 恢复全为 no-op，
   * 测试与嵌入场景零副作用）。传 null 解绑。
   */
  setCheckpointStore(store: ProcessCheckpointStore | null): void {
    this.checkpointStore = store;
  }

  /** 注入存活探针（默认 pidExists；测试用桩控制恢复命运判定）。 */
  setPidAliveProbe(probe: (pid: number) => Promise<boolean>): void {
    this.pidAliveProbe = probe;
  }

  /** 删除 checkpoint 文件（正常关停、全部进程已清理后调用；未 attach 为 no-op）。 */
  clearCheckpoint(): void {
    this.checkpointStore?.clear();
  }

  /**
   * 把当前 checkpoint 落盘（原子写 + 跨进程锁，best-effort 不上抛）。
   * spawn / markCompleted / kill / killAll 后调用——恢复方据此重建运行中/已完成记录。
   */
  async saveCheckpoint(): Promise<void> {
    if (!this.checkpointStore) return;
    await this.checkpointStore.save(() => this.serializeCheckpoint());
  }

  /**
   * 启动时从 checkpoint 认领（adopt）前代进程留下的会话（对齐 Hermes
   * recover_from_checkpoint + _detached_host_fate 的三态命运判定）：
   *
   *   - running：PID 存活且 host_start_time 一致（或任一不可读 → 无法证伪，按仍属我们
   *     处理——误判「死」会让活进程失控，误判「活」最多是轮询一次空会话）
   *   - reused：PID 存活但内核 tick 正性不符 → PID 已被复用给陌生进程。
   *     **不认领、永不向该 PID 发信号**，直接记为已完成（exited=true，reason=lost，
   *     不发明退出码）——陌生 PID 的 kill 由后续路径的存活+tick 双校验兜底
   *   - gone：PID 已死 → 同样 exited=true, reason=lost
   *
   * 与旧 restoreFromCheckpoint 的差异：旧方法信任 checkpoint 原样重建（无 PID 验证，
   * 会复活死会话且把 PID 复用风险留给后续 kill）；本方法把 fail-safe 放在恢复入口。
   * 返回实际认领的会话数（含被判定 lost 的记录——它们也进了 finished 表）。
   */
  async adoptFromCheckpoint(): Promise<number> {
    const store = this.checkpointStore;
    if (!store) return 0;
    const json = store.load();
    if (json == null) return 0;
    const adopted = this.restoreFromCheckpoint(json);
    // 命运判定：对恢复出的未退出 detached 会话逐一探测（只探测 checkpoint 记录的 pid）
    for (const s of this.listRunning()) {
      if (!s.detached || s.exited || s.pid == null) continue;
      const alive = await this.pidAliveProbe(s.pid);
      let fate: "running" | "reused" | "gone";
      if (!alive) {
        fate = "gone";
      } else if (s.hostStartTime !== null) {
        const current = readHostStartTime(s.pid);
        // tick 不可读（非 Linux 等）→ 无法证伪 → running（Hermes「no baseline」语义）
        fate = current !== null && current !== s.hostStartTime ? "reused" : "running";
      } else {
        fate = "running";
      }
      if (fate !== "running") {
        s.exited = true;
        s.completionReason = "lost";
        s.finishedAt = Date.now();
        this.running.delete(s.id);
        this.finished.set(s.id, s);
        this.waitPolicy.forget(s.id);
      }
    }
    return adopted;
  }
}

/** 单例便捷访问 */
export const processRegistry = ProcessRegistry.getInstance();

/**
 * 格式化运行时间。
 */
export function formatUptimeShort(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  if (mins < 60) {
    if (secs === 0) return `${mins}m`;
    return `${mins}m ${secs}s`;
  }
  const hours = Math.floor(mins / 60);
  const minsRem = mins % 60;
  if (minsRem === 0) return `${hours}h`;
  return `${hours}h ${minsRem}m`;
}
