/**
 * 滚动跟随判据回归：用户上滚后不得被新输出拽回底部（WebUI 聊天 + CLI TUI 共用）。
 */
import { describe, it, expect } from "vitest";
import { isPinnedToBottom, shouldFollowOutput, SCROLL_BOTTOM_THRESHOLD_PX } from "./chat-scroll";

describe("isPinnedToBottom", () => {
  const bottom = { scrollTop: 100, clientHeight: 50, scrollHeight: 150 };

  it("视口在底部时返回 true（含 ≤24px 的舍入容差）", () => {
    expect(isPinnedToBottom(bottom)).toBe(true);
    expect(isPinnedToBottom({ ...bottom, scrollTop: 100 - SCROLL_BOTTOM_THRESHOLD_PX })).toBe(true);
    expect(isPinnedToBottom({ ...bottom, scrollTop: 100 - SCROLL_BOTTOM_THRESHOLD_PX - 1 })).toBe(false);
  });

  it("用户向上滚动后返回 false，即使只上滚了几行", () => {
    expect(isPinnedToBottom({ ...bottom, scrollTop: 40 })).toBe(false);
  });

  it("内容为空 / 视口比内容高时视为贴底", () => {
    expect(isPinnedToBottom({ scrollTop: 0, clientHeight: 100, scrollHeight: 100 })).toBe(true);
    expect(isPinnedToBottom({ scrollTop: 0, clientHeight: 100, scrollHeight: 20 })).toBe(true);
  });
});

describe("shouldFollowOutput", () => {
  it("仅在跟随旗标未释放时跟随", () => {
    expect(shouldFollowOutput(true)).toBe(true);
    expect(shouldFollowOutput(false)).toBe(false);
  });
});
