/**
 * ★ 审计 2026-12-24：/api/reply-refs/:rootId/chain 归一（旧形态 chain 为对象）。
 */
import { describe, it, expect } from "vitest";
import { normalizeReplyChain } from "./api-client";

describe("normalizeReplyChain", () => {
  it("新投影（数组）原样消费", () => {
    const out = normalizeReplyChain([
      { id: "c1", parentId: "r", rootId: "r", author: "", content: "", timestamp: "2026-12-24T00:00:00.000Z", channelId: "wechat" },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe("c1");
    expect(out[0].channelId).toBe("wechat");
  });

  it("旧 ReplyChainContext（chain 为数组、元素是 childId/channel/毫秒）归一", () => {
    const out = normalizeReplyChain({
      rootId: "root",
      chain: [{ chainId: "x", parentId: "root", childId: "kid", depth: 1, timestamp: 1735000000000, channel: "feishu" }],
      maxDepth: 1,
    });
    expect(out[0].id).toBe("kid");
    expect(out[0].parentId).toBe("root");
    expect(out[0].channelId).toBe("feishu");
    expect(out[0].timestamp).toBe(new Date(1735000000000).toISOString());
  });

  it("非数组 / null / {error} → []（不让 .map 崩溃）", () => {
    expect(normalizeReplyChain(undefined)).toEqual([]);
    expect(normalizeReplyChain(null)).toEqual([]);
    expect(normalizeReplyChain({ error: "x" })).toEqual([]);
    expect(normalizeReplyChain("nope")).toEqual([]);
  });
});
