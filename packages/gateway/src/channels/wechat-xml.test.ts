/**
 * ★ 审计 2026-12-24（P1）：微信公众号 XML 回调里 CDATA 正文可含换行。
 *
 * 旧缺陷：CDATA 正则 `<(\w+)><!\[CDATA\[(.*?)\]\]><\/\1>` 缺 `s` 标志，`.` 不匹配
 * 换行 → 多行文本的正文匹配失败，退到 simpleRegex `[^<]+` 把正文吞到第一个 `<`，
 * 导致 msg.text 截断为第一行、甚至相邻的 MsgId 一并丢失（去重退化为时间戳）。
 */
import { describe, it, expect } from "vitest";
import { WeChatAdapter, parseWeComCallback } from "./wechat";
import type { ChannelConfig } from "../types";

function parse(xml: string): Record<string, unknown> | null {
  const adapter = new WeChatAdapter({
    type: "wechat",
    enabled: false,
    label: "wechat",
    dmPolicy: "open",
    allowFrom: [],
    blockFrom: [],
    settings: { mode: "official" },
  } as unknown as ChannelConfig);
  return (adapter as unknown as { parseWeChatXML(x: string): Record<string, unknown> | null }).parseWeChatXML(xml);
}

describe("WeChatAdapter.parseWeChatXML（P1：CDATA 跨行）", () => {
  it("多行 CDATA 正文完整保留", () => {
    const xml =
      "<xml>" +
      "<ToUserName><![CDATA[gh_bot]]></ToUserName>" +
      "<FromUserName><![CDATA[user_1]]></FromUserName>" +
      "<Content><![CDATA[hello\nworld\nthird]]></Content>" +
      "<MsgId>1234567890</MsgId>" +
      "</xml>";
    const r = parse(xml)!;
    expect(r.Content).toBe("hello\nworld\nthird");
    expect(r.MsgId).toBe("1234567890");
    expect(r.FromUserName).toBe("user_1");
  });

  it("单行 CDATA 与相邻非 CDATA 字段互不吞并", () => {
    const xml =
      "<xml>" +
      "<Content><![CDATA[hi]]></Content>" +
      "<MsgId>999</MsgId>" +
      "</xml>";
    const r = parse(xml)!;
    expect(r.Content).toBe("hi");
    expect(r.MsgId).toBe("999");
  });
});

describe("WeCom 智能机器人 JSON 回调（F-11：字段映射）", () => {
  it("群聊文本：from.userid / text.content / chatid / chattype=group", () => {
    const msg = parseWeComCallback({
      msgtype: "text",
      msgid: "m-1",
      aibotid: "bot-1",
      chattype: "group",
      chatid: "chat-9",
      from: { userid: "zhangsan" },
      create_time: 1735000000,
      text: { content: "帮我查一下库存" },
    });
    expect(msg.messageId).toBe("m-1");
    expect(msg.from).toBe("zhangsan");
    expect(msg.to).toBe("chat-9");
    expect(msg.text).toBe("帮我查一下库存");
    expect(msg.isGroup).toBe(true);
    expect(msg.isDirect).toBe(false);
    expect(msg.timestamp).toBe(new Date(1735000000 * 1000).toISOString());
  });

  it("单聊：chattype=single → to=aibotid，isDirect", () => {
    const msg = parseWeComCallback({
      msgtype: "text",
      msgid: "m-2",
      aibotid: "bot-1",
      chattype: "single",
      from: { userid: "lisi" },
      text: { content: "hi" },
    });
    expect(msg.isDirect).toBe(true);
    expect(msg.to).toBe("bot-1");
    expect(msg.text).toBe("hi");
  });

  it("非文本类型给出占位文本；未知类型不产出空串以外的噪音", () => {
    expect(parseWeComCallback({ msgtype: "image", from: { userid: "u" }, msgid: "x" }).text).toBe("[图片]");
    expect(parseWeComCallback({ msgtype: "voice", from: { userid: "u" }, msgid: "x" }).text).toBe("[语音]");
    expect(parseWeComCallback({ msgtype: "weird", from: { userid: "u" }, msgid: "x" }).text).toBe("[weird]");
  });

  it("兼容 XML 风格字段（FromUserName/MsgType/Content）", () => {
    const msg = parseWeComCallback({ MsgType: "text", FromUserName: "u1", Content: "hello" });
    expect(msg.from).toBe("u1");
    expect(msg.text).toBe("hello");
  });

  it("缺字段时回退：from=unknown，时间不为 Invalid Date", () => {
    const msg = parseWeComCallback({});
    expect(msg.from).toBe("unknown");
    expect(Number.isNaN(Date.parse(msg.timestamp))).toBe(false);
  });
});
