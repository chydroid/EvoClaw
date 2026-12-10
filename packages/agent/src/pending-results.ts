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
 */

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
    const head = e.type === "watch_match"
      ? `[后台进程 ${e.sessionId}${e.command ? `（${e.command}）` : ""} 输出命中模式 ${e.match ? `"${e.match}"` : ""}]`
      : `[后台进程 ${e.sessionId}${e.command ? `（${e.command}）` : ""} 已结束，退出码 ${e.exitCode ?? "unknown"}]`;
    const body = (e.output ?? "").trim() || "(无输出)";
    return `${head}\n${body}`;
  });
  return `【后台进程结果】\n${parts.join("\n\n")}`;
}

/** 兼容旧调用名 */
export const formatProcessCompletions = formatProcessEvents;

/**
 * 消息边界统一回投：取走后台子代理 + 后台 shell 进程的完成结果，前置到
 * 用户输入前。无待回投内容时**原样返回 input**（逐字节不变，缓存安全）。
 */
export function drainPendingResults(
  deps: PendingDrainDeps,
  sessionId: string,
  input: string,
): string {
  const delegates =
    deps.delegateEngine?.takePendingResults?.(sessionId) ?? [];
  // A1（hermes watch_patterns）：watch_match 与 completion 都要回投。
  // 旧实现只回投 completion、把 watch_match 静默丢弃——工具面一旦暴露模式匹配
  // 就永远等不到通知；两类事件共用同一【后台进程结果】块。
  const processes = (deps.takeProcessEvents?.(sessionId) ?? []).filter(
    (e) => e.type === "completion" || e.type === "watch_match",
  );
  if (delegates.length === 0 && processes.length === 0) return input;

  const blocks: string[] = [];
  if (processes.length > 0) blocks.push(formatProcessEvents(processes));
  if (delegates.length > 0) blocks.push(formatDelegateResults(delegates));
  // formatDelegateResults 自带「以下是用户最新消息」引导；只有进程块时补一句。
  const lead = delegates.length === 0 ? "\n\n以下是用户最新消息，请结合以上结果回复：" : "";
  return `${blocks.join("\n\n")}${lead}\n\n${input}`;
}
