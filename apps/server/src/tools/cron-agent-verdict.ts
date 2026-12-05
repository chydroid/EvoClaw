/**
 * cron agent_prompt 判定族（对标 hermes `cron/scheduler_prompt.py::_CRON_HINT` +
 * `cron/scheduler_turn_verdict.py::CRON_FAILURE_MARKER` + 静默判定
 * `gateway/response_filters.py::is_autonomous_silence_response`）。
 *
 * 三个缺口（R19C）：
 * 1. 递归门禁——定时 agent 会话手里有 scheduler 创建类工具（创建白名单无条件下发），
 *    「每天早上 9 点提醒我」这类措辞会诱导模型在 cron 运行里再建定时任务。
 *    hermes 的答案是 prompt 级 RECURSION 声明（本模块 HINT 第三段）。
 * 2. 假成功——agent 回复首行 `[CRON_FAILURE]` 明示失败时，旧实现仍走
 *    ScheduleManager 的 success 路径（台账 completed），失败阶梯/DLQ 全失效
 *    （与 v39「自述未完成却标 completed」同类）。
 * 3. 静默 tick 污染学习闭环——hermes 的 SILENT 运行不进学习输入
 *    （scheduler_prompt.py:182「[SILENT]/blank response — try an older archive」），
 *    EvoClaw 的 task_completed → rememberCronRun 会把无意义空转沉淀成记忆。
 */

import { isAutonomousSilenceResponse } from "@evoclaw/gateway";

/** hermes `CRON_FAILURE_MARKER` 同款字面量 */
export const CRON_FAILURE_MARKER = "[CRON_FAILURE]";

/**
 * 定时 agent prompt 尾部注入的判定指令（对标 hermes `_CRON_HINT`）。
 * 字节稳定（无时间戳/任务名——每次注入都相同才不破坏缓存前缀），
 * 由 runPromptTask 统一追加，用户 prompt 原样保留在指令之后。
 */
const CRON_AGENT_HINT =
  "[IMPORTANT: You are running as a SCHEDULED cron job, not an interactive chat. " +
  "FAILURE: If this run genuinely failed and the task must be recorded as failed, " +
  `put ${CRON_FAILURE_MARKER} on the FIRST line by itself, then explain the failure on the following lines. ` +
  "SILENT: If there is genuinely nothing to report, respond with exactly [SILENT] (nothing else) to suppress delivery. " +
  "Never combine [SILENT] with content — either report your findings normally, or say [SILENT] and nothing more. " +
  "RECURSION: This is a run of an EXISTING scheduled job — execute the task now. " +
  'NEVER create or update a cron job because of recurring or future-schedule language in the task prompt; ' +
  'treat phrasing like "each Monday" or "every day at 9" as context for THIS run, not a request to schedule another job.]';

/** 把判定指令追加到定时任务 prompt（指令在前，用户 prompt 在后）。 */
export function buildCronAgentPrompt(prompt: string): string {
  return `${CRON_AGENT_HINT}\n\n${prompt}`;
}

/**
 * 解析 agent 回复中的 [CRON_FAILURE] 判定（hermes `_cron_failure_marker_error` 同规则）：
 * 仅**首行整行**恰为标记时成立，其余行作为失败证据；非首行/句中提及不算。
 * @returns 失败证据文本（首行标记后的剩余内容；无剩余时给兜底文案），非判定回复返回 null
 */
export function cronFailureEvidence(reply: string | null | undefined): string | null {
  const lines = String(reply ?? "").split("\n");
  if (lines.length === 0 || lines[0].trim() !== CRON_FAILURE_MARKER) return null;
  const rest = lines.slice(1).join("\n").trim();
  return rest || "Cron agent declared failure without evidence.";
}

/** 静默 tick 判定（hermes `is_autonomous_silence_response` 共享实现，EvoClaw 侧同源 @evoclaw/gateway）。 */
export function isCronSilentRun(reply: string | null | undefined): boolean {
  return isAutonomousSilenceResponse(reply ?? "");
}

/**
 * R20D（hermes `cron/scheduler_bookkeeping.py::fail_empty_response` 同判）：
 * agent_prompt 运行「成功」但回复空白（模型错误/超时/配置问题）时不得记
 * completed——空转被台账记成成功后，失败阶梯/DLQ/学习闭环全失效，
 * 投递侧也拿到空内容。
 * @returns 空回复失败原因文案；非空白返回 null（调用方走正常判定序）
 */
export function cronEmptyResponseEvidence(reply: string | null | undefined): string | null {
  if (String(reply ?? "").trim()) return null;
  return "Agent completed but produced empty response (model error, timeout, or misconfiguration)";
}

/**
 * R20B（hermes `cron/scheduler_turn_verdict.py::refused_turn_error` 同判）：
 * agent_prompt cron 运行里 **每一次工具调用都在执行前被拒绝**（护栏/审批/
 * 插件/熔断/循环守卫）时的失败判定——「模型确实干了活但一个都没做成」
 * 必须记 failed，不能走成功路径（同 R19C 假成功同类）。
 *
 * 语义（hermes refused_turn_error 逐条对齐）：
 *  - [CRON_FAILURE] 首行标记（cronFailureEvidence）优先——agent 自己已经
 *    报过失败，refused 判定让位（返回 null）；
 *  - 需要 attempted > 0 **且** refused === attempted（全拒）；
 *  - 台账字段由 llm-caller（R20B）经 executor.chat 返回值透传，仅当
 *    attempted > 0 时存在——无工具调用的运行不产生判定。
 *
 * @param result executor.chat 返回值（带 R20B 工具台账可选字段）
 * @param reply  截断后的 agent 回复（供 cronFailureEvidence 让位判断）
 * @returns 全拒失败原因文案；非全拒/无台账返回 null（调用方走正常判定序）
 */
export function cronAllToolsRefused(
  result: { toolCallsAttempted?: number; toolCallsRefused?: number; toolCallsRefusedNames?: string[] },
  reply: string | null | undefined
): string | null {
  if (cronFailureEvidence(reply) !== null) return null;
  const attempted = result.toolCallsAttempted;
  const refused = result.toolCallsRefused;
  if (typeof attempted !== "number" || attempted <= 0) return null;
  if (typeof refused !== "number" || refused < attempted) return null;
  const names = (result.toolCallsRefusedNames ?? []).slice(0, 5);
  return (
    names.length > 0
      ? `Every tool call in this run was refused before it ran (by a plugin, guardrail, scope, terminal guard or approval policy; tools: ${names.join(", ")}); no work was done.`
      : "Every tool call in this run was refused before it ran (by a plugin, guardrail, scope, terminal guard or approval policy); no work was done."
  );
}
