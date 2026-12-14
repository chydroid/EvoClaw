// R32 电脑操作文本输入跨平台回归。
// 通过导出的纯策略钩子验证：Linux 长文本分片（默认 delay 12ms 会在 10s
// 内只输入半截）、macOS 换行/Tab 指令拆分、Windows SendKeys 单字符键转义。
import { describe, it, expect } from "vitest";
import { ALLOWED_KEYS } from "@evoclaw/core";
import {
  cliclickTypeCommands,
  macosKeyCode,
  sendKeysChar,
  splitXdotypeText,
  windowsSendKeys,
} from "../src/tools/computer-use/native-backend";

describe("R32 文本输入跨平台可靠性", () => {
  it("Linux 长文本按 400 字符分片，CJK 不被切开", () => {
    const text = "中".repeat(1000);
    const chunks = splitXdotypeText(text);
    expect(chunks).toHaveLength(3);
    expect(chunks.map((c) => c.length)).toEqual([400, 400, 200]);
    expect(chunks.join("")).toBe(text);
  });

  it("空文本产生零个 xdotool 调用", () => {
    expect(splitXdotypeText("")).toEqual([]);
  });

  it("macOS 多行文本拆成 t:/return 指令，末行不额外回车", () => {
    expect(cliclickTypeCommands("第一行\n第二行")).toEqual([
      "t:第一行", "return", "t:第二行",
    ]);
    // 空行也要发 return，否则丢行
    expect(cliclickTypeCommands("A\n\nB")).toEqual([
      "t:A", "return", "t:", "return", "t:B",
    ]);
  });

  it("Windows SendKeys 单字符键元字符被转义（keyPress 与 keyType 同判）", () => {
    for (const key of ["[", "]", "\\", "+", "^", "%", "~", "{", "}"]) {
      const escaped = sendKeysChar(key);
      expect(escaped).not.toBe(key);
      expect(escaped.startsWith("{")).toBe(true);
    }
    expect(sendKeysChar("a")).toBe("a");
    expect(sendKeysChar("\n")).toBe("{ENTER}");
    expect(sendKeysChar("\t")).toBe("{TAB}");
  });
});

describe("R35 macOS 按键覆盖（白名单三平台同判，2026-12-14 回归）", () => {
  it("core ALLOWED_KEYS 的每个键都有 cliclick 映射，不再抛 Unsupported key", () => {
    const unmapped = [...ALLOWED_KEYS].filter((key) => macosKeyCode(key) === null);
    expect(unmapped).toEqual([]);
  });

  it("别名与功能键归一到 cliclick 命名", () => {
    expect(macosKeyCode("control")).toBe("ctrl");
    expect(macosKeyCode("option")).toBe("alt");
    expect(macosKeyCode("command")).toBe("cmd");
    expect(macosKeyCode("pgup")).toBe("page_up");
    expect(macosKeyCode("F12")).toBe("f12");
  });

  it("白名单外的键仍被拒绝（不借别名绕过护栏）", () => {
    expect(macosKeyCode("sysrq")).toBeNull();
    expect(macosKeyCode("ctrl+alt+delete")).toBeNull();
  });

  it("Windows 功能键与 win 别名不能退化成裸文本", () => {
    expect(windowsSendKeys("f1")).toBe("{F1}");
    expect(windowsSendKeys("F12")).toBe("{F12}");
    expect(windowsSendKeys("meta")).toBe("{LWIN}");
    expect(windowsSendKeys("super")).toBe("{LWIN}");
    expect(windowsSendKeys("a")).toBe("a");
  });
});
