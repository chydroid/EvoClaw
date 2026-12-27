/**
 * 合成 user 行 provenance（对标 hermes `_SYNTHETIC_USER_ROW_PREFIXES` + `is_runtime_user_text`）。
 *
 * 背景：运行时会把「压缩交接占位」「todo 快照重注入」「检查点续跑指令」以 `role: "user"`
 * 写入持久历史/发给模型。它们在协议层是 user 角色，但**不是真人说的话**——若摘要器
 * 把它们包进 `<real_user_turn>`，LLM 会把脚手架里的旧任务复述当成用户当前诉求或
 * 偏好（v20 Task 6「重做已完成工作」同源）；若标题派生拿它当 opener，cron/durable
 * 拉起会话的标题会变成「我们之前在处理一个任务…」。
 *
 * 本模块是内容层判定的**单一真相**（兼容重启后无 metadata 的历史行）。
 */

export const SYNTHETIC_USER_ROW_PREFIXES: ReadonlyArray<string> = [
  "[CONTEXT COMPACTION",
  "[CONVERSATION SUMMARY",
  "[Your active task list was preserved across context compression]",
  "[Runtime note:",
  "[System note:",
  "[System note: the language server reported problems in files you edited this turn,",
  "[SYSTEM]",
  "[System: The active model for this chat has changed to ",
  "Cronjob Response: ",
  "我们之前在处理一个任务但没有完成（已保存检查点，可恢复）。",
];

/** 判断一条 user 文本是否为运行时脚手架/合成行（非真人输入）。 */
export function isSyntheticUserRow(text: unknown): boolean {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  return SYNTHETIC_USER_ROW_PREFIXES.some((p) => trimmed.startsWith(p));
}
