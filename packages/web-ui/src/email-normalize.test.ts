/**
 * ★ 审计 2026-12-24：邮件详情归一（from/to 对象数组 + 顶层 text/html）。
 */
import { describe, it, expect } from "vitest";
import { normalizeParsedEmail } from "./email-normalize";

describe("normalizeParsedEmail", () => {
  it("服务端原样结构：from/to 对象数组转展示串，顶层 text 填入 body", () => {
    const n = normalizeParsedEmail({
      id: "uid-1",
      from: [{ name: "Alice", address: "alice@example.com" }],
      to: [{ name: "", address: "bob@example.com" }, { name: "Carol", address: "carol@example.com" }],
      subject: "Hi",
      date: "2026-12-24T08:00:00.000Z",
      text: "正文第一行\n第二行",
      html: null,
      attachments: [{ filename: "a.pdf", contentType: "application/pdf", size: 1234 }],
      headers: {},
    })!;
    expect(n.uid).toBe("uid-1");
    expect(n.from).toBe("Alice <alice@example.com>");
    expect(n.to).toEqual(["bob@example.com", "Carol <carol@example.com>"]);
    expect(n.body.text).toContain("第二行");
    expect(n.body.html).toBeUndefined();
    expect(n.attachments).toEqual([{ filename: "a.pdf", size: 1234 }]);
  });

  it("旧页面形状（字符串 from / body.text）仍可用（幂等）", () => {
    const legacy = { uid: "u", subject: "s", from: "x@y.com", to: ["z@y.com"], date: "2026-01-01", body: { text: "t" }, attachments: [] };
    const once = normalizeParsedEmail(legacy)!;
    expect(once.from).toBe("x@y.com");
    expect(once.body.text).toBe("t");
    const twice = normalizeParsedEmail(once)!;
    expect(twice.from).toBe("x@y.com");
    expect(twice.body.text).toBe("t");
  });

  it("null / 非对象返回 null（调用方保持空态）", () => {
    expect(normalizeParsedEmail(null)).toBeNull();
    expect(normalizeParsedEmail(undefined)).toBeNull();
    expect(normalizeParsedEmail("x")).toBeNull();
  });

  it("缺失 from/to/date 不产生 undefined 拼接噪音", () => {
    const n = normalizeParsedEmail({ subject: "only" })!;
    expect(n.from).toBe("");
    expect(n.to).toEqual([]);
    expect(n.date).toBe("");
  });

  it("Date 对象 date 转 ISO 字符串", () => {
    const n = normalizeParsedEmail({ date: new Date("2026-12-24T00:00:00Z") })!;
    expect(n.date).toBe("2026-12-24T00:00:00.000Z");
  });
});
