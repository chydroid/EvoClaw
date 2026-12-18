/**
 * 上下文用量 SSE 事件的字段提取（分母「?词元」回归守护）。
 *
 * 背景：分子（promptTokens）随 usage 事件实时下发，分母（contextLimit）
 * 历史上只在终态 done 帧出现——长任务执行期间分母长期停在「?」。
 * 现在 usage 事件也带 contextLimit；本模块把「取合法正整数」的规则
 * 收敛到一处，供 SSE 解析与测试共用，避免前端各处手写判断漂移。
 */

/** 只接受有限正整数（0 / NaN / 负数 / 字符串数字一律忽略）。 */
export function positiveTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}
