/**
 * R49 Hermes 对齐回归（对标 hermes fb102923d99 `webhook_manager` 过滤递归深度上限）：
 * 超过 32 层的嵌套 filter 必须直接拒绝（false + 告警），绝不能被外层 `not` 取反成 true。
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { matchFilter, type WebhookFilter } from "./webhook-manager";

function nest(depth: number, leaf: WebhookFilter = { field: "event_type", operator: "equals", value: "no-match" }): WebhookFilter {
  let f = leaf;
  for (let i = 0; i < depth; i++) f = { op: "not", conditions: [f] };
  return f;
}

describe("R49：Webhook 过滤器递归深度上限", () => {
  afterEach(() => vi.restoreAllMocks());

  it("32 层嵌套仍正常求值，33 层拒绝且不被外层 not 取反", () => {
    const ctx = { payload: {}, headers: {}, eventType: "push" };
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    // 32 层 not：偶数取反 → leaf 结果（false）
    expect(matchFilter(nest(32), ctx)).toBe(false);
    // 33 层 not：超深 → 抛 FilterDepthExceeded → 入口捕获返回 false（不取反）
    expect(matchFilter(nest(33), ctx)).toBe(false);
    // 再用外层 not 包超深子树：仍应 false，不得因 not 翻成 true
    expect(matchFilter({ op: "not", conditions: [nest(33)] }, ctx)).toBe(false);
    // 正向对照：同样深度但叶子为真时，偶数次 not 仍为 true
    const trueLeaf: WebhookFilter = { field: "event_type", operator: "equals", value: "push" };
    expect(matchFilter(nest(32, trueLeaf), ctx)).toBe(true);
    expect(matchFilter({ op: "not", conditions: [nest(33, trueLeaf)] }, ctx)).toBe(false);
  });
});
