/**
 * T3/T4/T5（2026-12-21 审计）回归：
 * - T3：Linux wmctrl 窗口列表把 hostname 拼进标题。
 * - T4：Windows keyPress/keyType 的反引号键未转义，PowerShell 解析错误。
 * - T5：Windows windowFocus 无主窗口分支只写 stderr 不设退出码，静默成功。
 */
import { describe, it, expect } from "vitest";
import {
  sendKeysChar,
  windowsSendKeys,
  parseWmctrlList,
  psWindowFocusScript,
} from "../src/tools/computer-use/native-backend";

describe("wmctrl 窗口列表解析（T3 回归）", () => {
  it("hostname 不拼进标题，仅保留窗口标题", () => {
    const out = "0x02000003  0  myhost  Window Title";
    const [win] = parseWmctrlList(out);
    expect(win.id).toBe("0x02000003");
    expect(win.title).toBe("Window Title");
    expect(win.title).not.toContain("myhost");
  });

  it("多行输出逐行解析且均不含 hostname", () => {
    const out = [
      "0x02000003  0  host-a  Terminal",
      "0x02000008  1  host-b  Editor Window",
    ].join("\n");
    const wins = parseWmctrlList(out);
    expect(wins).toHaveLength(2);
    expect(wins[0].title).toBe("Terminal");
    expect(wins[1].title).toBe("Editor Window");
    expect(wins.map((w) => w.title).join(" ")).not.toContain("host-");
  });
});

describe("SendKeys 反引号转义（T4 回归）", () => {
  it("反引号键被转义为 {`}（PowerShell 双引号串的转义符）", () => {
    expect(sendKeysChar("`")).toBe("{`}");
    expect(windowsSendKeys("`")).toBe("{`}");
  });

  it("既有元字符转义不受影响", () => {
    expect(sendKeysChar("[")).toBe("{[}");
    expect(sendKeysChar("\\")).toBe("{\\}");
    expect(sendKeysChar("+")).toBe("{+}");
    expect(sendKeysChar("a")).toBe("a");
  });
});

describe("windowFocus 脚本无主窗口退出码（T5 回归）", () => {
  it("无主窗口分支写 stderr 后显式 exit 1，不再静默成功", () => {
    const script = psWindowFocusScript(12345);
    expect(script).toContain('[Console]::Error.Write("no-main-window");');
    // exit 1 必须出现在 else 分支的 Write 之后
    const writeIdx = script.indexOf('[Console]::Error.Write("no-main-window");');
    const exitIdx = script.indexOf("exit 1;", writeIdx);
    expect(writeIdx).toBeGreaterThan(-1);
    expect(exitIdx).toBeGreaterThan(writeIdx);
  });
});
