/**
 * LLM 流式「无进展」看门狗（hermes 对齐 R43，`agent/chat_completion_stream_monitor.py`
 * `last_chunk_time` / `_kill_stale_stream` + `auxiliary_stream_watchdog.py` 同族）。
 *
 * 缺陷：EvoClaw 主循环的流只有**整请求**超时（默认 30 分钟，推理模型另有 floor），
 * 且 `reader.read()` 裸 await、无每 chunk 截止期。provider 回了 200 响应头后
 * 中途静默（网关回显了 header 就挂住 / 上游 SSE 断了但 TCP 未关 / 推理模型卡在
 * 长时间 thinking），调用会一直 pending 到 30 分钟，`isSessionBusy` 全程 true。
 *
 * 修法（与 hermes 语义一致，但按 EvoClaw 的单 signal 架构落地）：
 *   - 以「相邻两个 chunk 的间隔」为判据，超过 window → abort 本次请求的 controller；
 *   - **首 token 窗口**单独设：推理模型在产出第一个 token 前会静默数分钟，
 *     用 reasoning-timeouts floor 作下限，避免误杀（hermes first_token_window）；
 *   - **终态之后的静默是收尾不是故障**：已拿到 finish_reason / [DONE] 后挂住，
 *     视为流已完成，不再 abort（hermes `consume_chat_stream` 的
 *     `if watchdog.fired and not acc.finish_reason`）；
 *   - abort 沿用既有 reason 约定（`new Error("Request timeout after Nms")`），
 *     error-classifier 按超时而非用户取消分类 → 正常走 failover/退避重试。
 */

/** 环境变量：覆盖「无进展」窗口（秒）。0 / 非法值回默认。 */
export const STALL_ENV = "EVOCLAW_LLM_STALL_TIMEOUT_SECONDS";

/** 默认「无进展」窗口（秒）。与 hermes `_DEFAULT_STREAM_STALE_TIMEOUT` 同量级。 */
export const DEFAULT_STALL_SECONDS = 180;

/**
 * 解析「无进展」窗口（毫秒）。优先级：env 显式值 > reasoning-timeouts floor > 默认值。
 * 结果不会超过整请求超时（窗口比总超时还长时总超时先生效，看门狗无意义）。
 *
 * @param requestTimeoutMs 整请求超时（`resolveLlmRequestTimeoutMs` 的结果）
 * @param reasoningFloorMs 推理模型 floor（毫秒；非推理模型传 0）
 * @param envValue 环境变量值（便于单测注入）
 */
export function resolveStreamStallMs(
  requestTimeoutMs: number,
  reasoningFloorMs: number,
  envValue: string | undefined = process.env[STALL_ENV],
): number {
  const floorMs = Math.max(0, reasoningFloorMs);
  let windowMs = Math.max(DEFAULT_STALL_SECONDS * 1000, floorMs);
  if (envValue !== undefined) {
    const parsed = Number(envValue);
    if (Number.isFinite(parsed) && parsed > 0) windowMs = parsed * 1000;
  }
  // 窗口不可能长于整请求超时：超时本就会先触发。
  return Math.min(windowMs, requestTimeoutMs);
}

/** 看门狗窗口配置（传进 `parseStreamingResponse` 的 `stall` 参数）。 */
export interface StreamStallConfig {
  /** 相邻 chunk 之间的最长静默（毫秒） */
  windowMs: number;
  /** 首个 chunk 到达前的最长静默（毫秒）——推理模型静默 thinking 用 floor 放宽 */
  firstChunkWindowMs: number;
}

/**
 * 由「整请求超时 + provider 模型」推导看门狗窗口（单一所有者）。
 *
 * - 中途静默：`resolveStreamStallMs(requestTimeoutMs, floor)`（env 可覆盖）；
 * - 首 token：同一窗口，但**不低于**推理模型 floor（hermes
 *   `first_token_window = max(window, cloud_stale)`）——推理模型产出首个
 *   token 前的静默属于正常 thinking，不能被中途窗口误杀。
 */
export function resolveStreamStallConfig(
  requestTimeoutMs: number,
  reasoningFloorMs: number,
  envValue: string | undefined = process.env[STALL_ENV],
): StreamStallConfig {
  const windowMs = resolveStreamStallMs(requestTimeoutMs, reasoningFloorMs, envValue);
  const firstChunkWindowMs = Math.min(requestTimeoutMs, Math.max(windowMs, reasoningFloorMs));
  return { windowMs, firstChunkWindowMs };
}

export interface StreamStallWatchdogOptions {
  /** 相邻 chunk 之间的最长静默（毫秒） */
  windowMs: number;
  /** 首个 chunk 到达前的最长静默（毫秒）；缺省 = windowMs */
  firstChunkWindowMs?: number;
  /** 超时触发：实现方负责 abort 本次请求（reason 必须是超时语义） */
  onStall: (elapsedMs: number) => void;
}

/**
 * 流式请求的无进展看门狗。
 *
 * 用法：`onProgress()` 在每个**有进展**的 chunk 到达时调用（正文/推理/工具参数/
 * usage/finish_reason 任一到货）；终态（finish_reason / [DONE]）后不再调用，
 * 因而后续挂住不会被判故障。`finish()` 在读取循环结束时关闭定时器。
 *
 * 计时用 `setTimeout` 自续期（每次进度重排一次；未到期触发则复查剩余时间），
 * 不依赖宿主时钟；`unref` 让空闲看门狗不阻止进程退出。
 */
export class StreamStallWatchdog {
  private timer: NodeJS.Timeout | null = null;
  private deadline = 0;
  private startedAt = Date.now();
  private done = false;
  private fired = false;
  private sawProgress = false;

  constructor(private readonly opts: StreamStallWatchdogOptions) {
    this.arm(this.opts.firstChunkWindowMs ?? opts.windowMs);
  }

  /** 是否有过任何进展（用于区分「首 token 前静默」与「中途静默」） */
  get progressed(): boolean {
    return this.sawProgress;
  }

  /** 是否已因静默触发 abort */
  get tripped(): boolean {
    return this.fired;
  }

  /** 有进展的 chunk 到达：重置截止期（首个 chunk 后改用 windowMs）。 */
  onProgress(): void {
    if (this.done) return;
    this.sawProgress = true;
    this.arm(this.opts.windowMs);
  }

  /** 读取循环结束（正常或异常）：关闭定时器，永不触发。 */
  finish(): void {
    this.done = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private arm(windowMs: number): void {
    const window = Math.max(0, windowMs);
    this.deadline = Date.now() + window;
    if (this.timer) clearTimeout(this.timer);
    const schedule = (): void => {
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.done) return;
        const remaining = this.deadline - Date.now();
        if (remaining > 0) {
          schedule(); // 被 onProgress 顺延过：继续等到新截止期
          return;
        }
        this.fired = true;
        this.opts.onStall(Date.now() - this.startedAt);
      }, window);
      this.timer.unref?.();
    };
    schedule();
  }
}
