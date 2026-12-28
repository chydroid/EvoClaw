/**
 * 后台结果消息边界回投（Hermes between-turns 语义，★ R27 统一收口）。
 *
 * 背景：delegate_task background 派发 + 后台 shell 进程的完成结果，按父会话
 * 暂存在引擎侧队列；父会话的**每条新消息**在进 LLM 前先取走并前置——
 * 这是子代理/后台进程结果回到主对话的唯一通道（无消息即无回投）。
 *
 * ★ R27（F1 反双份表）：格式与取走逻辑此前散在 apps/server（channel/room/a2a
 * 三入口）里，web/SSE 入口（gateway protocol-adapter 三个 chat 站点）**整条
 * 缺失**——web 会话派发的后台子代理完成结果永远无人取走（且因 ALS 未包裹，
 * 队列键位还是 "web-ui" 兜底串而非真实会话 id，双缺口叠加）。现收口为单一
 * 真相：index.ts 与 protocol-adapter.ts 都调本文件的 drainPendingResults，
 * 格式串不再各写一份。
 *
 * ★ R48（hermes 0481ed5a477 位）：后台进程输出走 USER 消息边界回投，不经过
 * tool-result 脱敏管线；若把原始 output 直接拼进用户消息，进程打印的密钥会
 * 原样进入 LLM 上下文。回投前统一做脱敏 + ANSI 剥离，与前台结果同口径。
 */

import { redactSensitiveText, stripAnsi } from "@evoclaw/security";

/** 回投所需的最小结果行（status 放宽为 string——调用侧可能是 ServiceRegistry
 * 结构化引用，不绑死 DelegateRunStatus 字面量联合；DelegateRunResult 可满足） */
export interface DelegateResultRow {
  id: string;
  goal: string;
  status: string;
  summary: string;
  error?: string;
}

/**
 * 子代理结果取走的最小接口（narrow API）：调用侧可传真实 DelegateEngine，
 * 也可传 ServiceRegistry 里结构化的服务引用（方法可能缺失）——不绑死完整类
 * 类型；方法缺失时 drainPendingResults 跳过子代理侧。
 */
export interface DelegateResultsDrainer {
  takePendingResults?(sessionId: string): DelegateResultRow[];
  /**
   * ★ R42（peek/ack 两段式）：只**查看**就绪的子代理结果，不出队。
   * 提供时 drainPendingResults 改走 peek → chat → ack：chat 失败（provider 全挂/
   * 用户 Stop/抛错）结果仍在队列，用户下一条消息时重投。缺失时退回 take 语义。
   */
  peekPendingResults?(sessionId: string): DelegateResultRow[];
  /** 确认已投递：把 peek 到的同组就绪结果出队。 */
  ackPendingResults?(sessionId: string): DelegateResultRow[];
}

/** 后台进程完成事件（processRegistry.takeNotificationsForSession 的返回形态） */
export interface PendingProcessEvent {
  sessionId: string;
  type: string;
  exitCode?: number;
  /** watch_patterns 命中的模式（type=watch_match） */
  match?: string;
  output?: string;
  /** 供格式化的进程元信息（command 摘要）；缺失时不显示 */
  command?: string;
}

export interface PendingDrainDeps {
  /** delegateEngine 未装配时跳过子代理侧 */
  delegateEngine?: DelegateResultsDrainer;
  /** 取走指定会话的后台进程完成事件（只应回投 completion） */
  takeProcessEvents?: (sessionId: string) => PendingProcessEvent[];
  /**
   * ★ R42：查看（不出队）指定会话的后台进程完成事件。与 delegateEngine 的
   * peekPendingResults 配套：提供时 drainPendingResults 走 peek 语义，
   * 由调用方在 chat 成功后调 ackPendingResults() 出队。
   */
  peekProcessEvents?: (sessionId: string) => PendingProcessEvent[];
  /** ★ R42：确认已投递——出队该会话的后台进程完成事件（chat 成功后调用） */
  ackProcessEvents?: (sessionId: string) => void;
}

/**
 * ★ R42（peek/ack 两段式，hermes drain-on-success 对齐）：回投结果只能在
 * **chat 成功之后**出队。旧实现（take 语义）在 chat 之前就把子代理结果与进程
 * 完成事件取走——chat 抛错（provider 全挂 / 用户 Stop / 超时）时这些结果
 * 永久丢失：子代理白跑、后台进程完成通知再也无人回投。
 *
 * 调用方持有返回的 drain 句柄：
 *   const drain = drainPendingResults(deps, sid, input);
 *   try { await chat(drain.input); drain.ackPendingResults(); } catch { …结果保留，下条消息重投… }
 *
 * 兼容：deps 只提供 take* 方法（旧结构化服务引用/测试夹具）时，drainPendingResults
 * 保持旧 take 语义，ackPendingResults 为 no-op——行为不变。
 */
export interface PendingDrainResult {
  /** 回投文本 + 原 input（无待回投内容时逐字节等于原 input，缓存安全） */
  input: string;
  /** 确认已投递：出队本次回投的子代理结果与进程事件（幂等；peek 模式下才需要） */
  ackPendingResults: () => void;
}

/** 把后台子代理结果格式化为父会话消息边界的回投文本 */
export function formatDelegateResults(results: DelegateResultRow[]): string {
  const parts = results.map((r) => {
    const head = `[子代理 ${r.id}（${r.status}）: ${r.goal}]`;
    const body = r.error ? `错误: ${r.error}` : r.summary;
    return `${head}\n${body}`;
  });
  return `【后台子代理结果】\n${parts.join("\n\n")}\n\n以下是用户最新消息，请结合以上结果回复：`;
}

/** 把后台进程完成 / watch_match 通知格式化为回投文本 */
export function formatProcessEvents(events: PendingProcessEvent[]): string {
  const parts = events.map((e) => {
    const headRaw = e.type === "watch_match"
      ? `[后台进程 ${e.sessionId}${e.command ? `（${e.command}）` : ""} 输出命中模式 ${e.match ? `"${e.match}"` : ""}]`
      : `[后台进程 ${e.sessionId}${e.command ? `（${e.command}）` : ""} 已结束，退出码 ${e.exitCode ?? "unknown"}]`;
    const head = stripAnsi(redactSensitiveText(headRaw).redacted);
    const body = stripAnsi(redactSensitiveText(e.output ?? "").redacted).trim() || "(无输出)";
    return `${head}\n${body}`;
  });
  return `【后台进程结果】\n${parts.join("\n\n")}`;
}

/** 兼容旧调用名 */
export const formatProcessCompletions = formatProcessEvents;

/**
 * 消息边界统一回投：查看后台子代理 + 后台 shell 进程的完成结果，前置到
 * 用户输入前。无待回投内容时**原样返回 input**（逐字节不变，缓存安全）。
 * ★ R42：优先走 peek（不出队），调用方 chat 成功后必须调 ackPendingResults()。
 */
export function drainPendingResults(
  deps: PendingDrainDeps,
  sessionId: string,
  input: string,
): PendingDrainResult {
  const engine = deps.delegateEngine;
  const delegatePeek = typeof engine?.peekPendingResults === "function";
  const processPeek = typeof deps.peekProcessEvents === "function";
  // A1（hermes watch_patterns）：watch_match 与 completion 都要回投。
  // 旧实现只回投 completion、把 watch_match 静默丢弃——工具面一旦暴露模式匹配
  // 就永远等不到通知；两类事件共用同一【后台进程结果】块。
  const isDeliverable = (e: PendingProcessEvent): boolean =>
    e.type === "completion" || e.type === "watch_match";

  const delegates = delegatePeek
    ? engine!.peekPendingResults!(sessionId)
    : engine?.takePendingResults?.(sessionId) ?? [];
  const processes = (processPeek
    ? deps.peekProcessEvents!(sessionId)
    : deps.takeProcessEvents?.(sessionId) ?? []
  ).filter(isDeliverable);

  const ackPendingResults = (): void => {
    // 只出队「本次 peek 过的」就绪结果（引擎按组出队，未满员的组保留）；
    // 进程事件按会话出队——期间新到的同会话事件一并出队可接受（已进入下一轮）。
    if (delegatePeek) {
      try { engine!.ackPendingResults?.(sessionId); } catch { /* 出队失败只影响下轮去重 */ }
    }
    if (processPeek) {
      try { deps.ackProcessEvents?.(sessionId); } catch { /* 同上 */ }
    }
  };

  if (delegates.length === 0 && processes.length === 0) {
    return { input, ackPendingResults: () => { /* 无可出队 */ } };
  }

  const blocks: string[] = [];
  if (processes.length > 0) blocks.push(formatProcessEvents(processes));
  if (delegates.length > 0) blocks.push(formatDelegateResults(delegates));
  // formatDelegateResults 自带「以下是用户最新消息」引导；只有进程块时补一句。
  const lead = delegates.length === 0 ? "\n\n以下是用户最新消息，请结合以上结果回复：" : "";
  return { input: `${blocks.join("\n\n")}${lead}\n\n${input}`, ackPendingResults };
}
