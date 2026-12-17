/**
 * 聊天/终端输出区滚动跟随判据（Hermes pty-scroll 同款：用户上滚即释放跟随）。
 *
 * 纯函数抽出，便于在无 DOM 的 Node 测试环境验证判据；组件只负责把真实
 * scrollTop/clientHeight/scrollHeight 喂进来、并按结果决定是否贴底。
 *
 * 贴底容差覆盖：浏览器小数行高、1px 边框/舍入，以及新消息刚插入还没
 * 重排导致 scrollHeight 短暂差几像素的情形。
 */
export const SCROLL_BOTTOM_THRESHOLD_PX = 24;

/** 视口是否贴在底部（含允许的小偏差）。 */
export function isPinnedToBottom(
  viewport: { scrollTop: number; clientHeight: number; scrollHeight: number },
  threshold = SCROLL_BOTTOM_THRESHOLD_PX,
): boolean {
  return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= threshold;
}

/**
 * 新内容到达时是否应自动跟随到底部。
 * 仅在用户未上滚（跟随旗标仍为真）时跟随：用户主动上滚后不再抢滚动条。
 */
export function shouldFollowOutput(sticky: boolean): boolean {
  return sticky;
}
