/**
 * tool_call id 兜底生成（R22B3，hermes 4411e33a89e「uniquify Responses tool
 * call ids」同族）——provider 响应缺 id 时的确定性单调计数器。
 *
 * 旧实现 `call_${Date.now()}`：同一响应内多个缺 id 调用落在同一毫秒 → 同轮
 * 重复 id → 严格网关 400；且毫秒级 id 无单调性，跨响应重发也易撞。计数器
 * 保证响应内唯一 + 进程内单调不重发，`call_` 前缀维持既有 id 命名空间。
 */
let toolCallIdSeq = 0;

/**
 * 生成一个进程内唯一的兜底 tool_call id。
 * @param index 该调用在响应内的序号（可读性；唯一性由 seq 保证）
 */
export function mintToolCallId(index: number): string {
  toolCallIdSeq += 1;
  return `call_${toolCallIdSeq}_${index}`;
}
