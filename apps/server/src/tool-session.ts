/**
 * 工具会话 ID 解析（P1-3）。
 *
 * 事故：多处工具面（todo_list / process / delegate）回退 `currentSessionId || "web-ui"`，
 * 但 currentSessionId 仅由斜杠命令维护、普通 chat 从不赋值 → 所有普通会话共享
 * 同一个 "web-ui" 存储（todo_list 相互串扰）。
 *
 * llm-caller 派发工具时已用 runWithToolCallContext 注入真实 sessionId，故优先
 * 取 ALS 上下文，再退回 currentSessionId，最后才用 "web-ui" 兜底。
 */
import { getCurrentToolCallContext } from "@evoclaw/agent";

export interface ToolSessionSource {
  /** AgentModelExecutor 上的当前会话 ID（可能未设置） */
  currentSessionId?: string;
}

/** 解析当前工具调用所属 sessionId：ALS 上下文 > currentSessionId > "web-ui"。 */
export function resolveToolSessionId(executor: ToolSessionSource): string {
  return getCurrentToolCallContext()?.sessionId
    || executor.currentSessionId
    || "web-ui";
}
