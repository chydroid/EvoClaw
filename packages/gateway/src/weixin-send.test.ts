import { describe, it, expect } from "vitest";
import { classifyWeixinSendResponse, splitWeixinText, WEIXIN_MAX_MESSAGE_LENGTH } from "./weixin-send";

describe("classifyWeixinSendResponse — Hermes iLink ret/errcode 语义", () => {
  it("HTTP 200 且 ret/errcode 非 0 判失败（旧实现判成功丢消息）", () => {
    const v = classifyWeixinSendResponse(200, JSON.stringify({ ret: -1, errmsg: "bad param" }));
    expect(v.ok).toBe(false);
    expect(v.sessionExpired).toBe(false);
  });

  it("HTTP 200 空 body 或 ret=0 判成功", () => {
    expect(classifyWeixinSendResponse(200, "").ok).toBe(true);
    expect(classifyWeixinSendResponse(200, "{}").ok).toBe(true);
    expect(classifyWeixinSendResponse(200, '{"ret":0}').ok).toBe(true);
  });

  it("-14 会话过期 / -2 stale（prepare failed / unknown error）识别为 sessionExpired", () => {
    expect(classifyWeixinSendResponse(200, '{"ret":-14}').sessionExpired).toBe(true);
    expect(classifyWeixinSendResponse(200, '{"ret":-2,"errmsg":"prepare failed"}').staleSession).toBe(true);
    expect(classifyWeixinSendResponse(200, '{"errcode":-2,"errmsg":"unknown error"}').sessionExpired).toBe(true);
  });

  it("普通 -2 是频率限制而不是会话过期", () => {
    const v = classifyWeixinSendResponse(200, '{"ret":-2,"errmsg":"freq limit"}');
    expect(v.rateLimited).toBe(true);
    expect(v.sessionExpired).toBe(false);
  });
});

describe("splitWeixinText — Markdown 块分片", () => {
  it("不超过 2000 字返回单条", () => {
    expect(splitWeixinText("你好")).toEqual(["你好"]);
  });

  it("超长文本全部拼接无损且每片 ≤ max", () => {
    const text = Array.from({ length: 200 }, (_, i) => `第${i}段内容，包含一些中文文本用于凑长度。`).join("\n\n");
    const chunks = splitWeixinText(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(WEIXIN_MAX_MESSAGE_LENGTH);
    expect(chunks.join("\n\n")).toBe(text);
  });

  it("超长单行也会硬切不超限", () => {
    const text = "a".repeat(4500);
    const chunks = splitWeixinText(text);
    expect(chunks).toHaveLength(3);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(WEIXIN_MAX_MESSAGE_LENGTH);
  });
});
