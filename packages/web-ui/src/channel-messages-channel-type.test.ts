/**
 * U1（2026-12-21 审计）：非 feishu 频道会话列表恒为空。
 *
 * 服务端 GET /api/channels/active 返回裸频道类型字符串数组（"feishu"/"weixin"）。
 * 旧实现对字符串条目恒回退 `type: "feishu"`，会话按 "feishu-" 前缀过滤时
 * weixin 会话恒空。修复：字符串条目的 type 即字符串本身。
 * 本测试以源码级断言钉住该映射，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("ChannelMessagesPage 频道类型映射（U1 回归）", () => {
  it("字符串频道条目的 type 取字符串本身，不恒回退 feishu", () => {
    const src = readSrc("ChannelMessagesPage.tsx");
    // 字符串条目 → type 即 c 本身；对象条目 → c.type 回退 feishu
    expect(src).toContain('type: typeof c === "string" ? c : (c.type || "feishu")');
  });

  it("不再存在对字符串条目恒回退 feishu 的旧写法", () => {
    const src = readSrc("ChannelMessagesPage.tsx");
    expect(src).not.toContain('(typeof c === "object" ? c.type : undefined) || "feishu"');
  });
});
