import { describe, it, expect } from "vitest";
import {
  deriveTitle,
  isTitleableUserMessage,
  stripControlWrappers,
  shouldApplyTitle,
  applyDerivedTitle,
  MAX_DERIVED_TITLE_CHARS,
  type TitleSource,
} from "../src/session-title";

describe("isTitleableUserMessage", () => {
  it("普通用户消息可派生", () => {
    expect(isTitleableUserMessage("帮我修复登录按钮在手机上没反应的问题")).toBe(true);
  });
  it("空消息不可派生", () => {
    expect(isTitleableUserMessage("   ")).toBe(false);
  });
  it("机器 opener 不可派生", () => {
    expect(isTitleableUserMessage("[CONTEXT COMPACTION HANDOFF] ...")).toBe(false);
    expect(isTitleableUserMessage("[System: The active model for this chat has changed to x")).toBe(false);
  });
  it("附件-only opener 不可派生", () => {
    expect(isTitleableUserMessage("@file:src/deep/path/really/long/file.ts")).toBe(false);
  });
});

describe("stripControlWrappers", () => {
  it("剥除控制标签保留正文", () => {
    expect(stripControlWrappers("<command-name>x</command-name>帮我重构")).toBe("x帮我重构");
  });
});

describe("deriveTitle", () => {
  it("取首个有意义行，压到 16 字以内", () => {
    expect(deriveTitle("\n\n  修复 Postgres 连接池耗尽  \n更多内容")).toBe("修复 Postgres…");
  });

  it("未超上限原样，保留行为前缀", () => {
    expect(deriveTitle("帮我分析这段日志")).toBe("帮我分析这段日志");
  });

  it("超上限按词边界裁 + 省略号", () => {
    const long = "Investigate and fix the issue where the login button does not respond on mobile devices";
    const t = deriveTitle(long)!;
    expect(t.length).toBeLessThanOrEqual(MAX_DERIVED_TITLE_CHARS);
    expect(t.endsWith("…")).toBe(true);
  });

  it("剥 Windows 路径和「有一个文件」背景噪声，取可读意图句", () => {
    const title = deriveTitle(
      '在D:\\develop\\pyprojects\\edu-cool里有一个"中医养生时钟.py"文件，帮我运行看看效果',
    );
    expect(title).toBe("帮我运行看看效果");
    expect(title).not.toContain("D:");
    expect(title).not.toContain("edu-cool");
  });

  it("不可派生返回 null", () => {
    expect(deriveTitle("@file:foo.ts")).toBeNull();
    expect(deriveTitle("[SYSTEM] x")).toBeNull();
  });

  it("剥 tick 控制包裹后派生", () => {
    expect(deriveTitle("<task-notification>build done</task-notification>记录一下")).toContain("记录一下");
  });
});

describe("shouldApplyTitle（provenance 权威序 derived < llm < user）", () => {
  it("空标题可应用任意来源", () => {
    expect(shouldApplyTitle(null, "derived")).toBe(true);
    expect(shouldApplyTitle({}, "derived")).toBe(true);
  });
  it("derived 不能覆盖 llm", () => {
    expect(shouldApplyTitle({ title: "llm title", titleSource: "llm" }, "derived")).toBe(false);
  });
  it("llm 可覆盖 derived", () => {
    expect(shouldApplyTitle({ title: "d", titleSource: "derived" }, "llm")).toBe(true);
  });
  it("任何来源都不能覆盖 user", () => {
    expect(shouldApplyTitle({ title: "u", titleSource: "user" }, "llm")).toBe(false);
    expect(shouldApplyTitle({ title: "u", titleSource: "user" }, "derived")).toBe(false);
  });
});

describe("applyDerivedTitle", () => {
  it("空会话应用 derived", () => {
    const r = applyDerivedTitle({}, "帮我分析这段日志");
    expect(r).toEqual({ title: "帮我分析这段日志", titleSource: "derived" });
  });
  it("已有 derived 不重复覆盖", () => {
    expect(applyDerivedTitle({ title: "x", titleSource: "derived" }, "新消息")).toBeNull();
  });
  it("用户 customName 永不覆盖", () => {
    expect(applyDerivedTitle({ customName: "用户命名" }, "帮我分析")).toBeNull();
  });
  it("已有 llm 标题不被 derived 覆盖", () => {
    expect(applyDerivedTitle({ title: "llm", titleSource: "llm" }, "新消息")).toBeNull();
  });
  it("不可派生的消息返回 null", () => {
    expect(applyDerivedTitle({}, "@file:x.ts")).toBeNull();
  });
});

describe("TitleSource 类型完整性", () => {
  it("三档来源齐全", () => {
    const srcs: TitleSource[] = ["derived", "llm", "user"];
    expect(srcs.length).toBe(3);
  });
});

describe("路径前缀剥离后的悬空方位词清理（v45 侧边栏实证）", () => {
  it("「在 <绝对路径> 下创建…」不留「在 下…」", () => {
    const t = deriveTitle("在 /home/chy/EvoClaw/data/workspace/v45-s2/ 下创建 counter.py，实现 Counter 类");
    expect(t).toBeTruthy();
    expect(t).not.toContain("在 下");
    expect(t).toContain("创建");
  });
  it("「目录 <path>/ 下已有…」剥路径后不留「目录 下」", () => {
    const t = deriveTitle("目录 /home/chy/EvoClaw/data/workspace/v45-s1/ 下已有 data.json，请统计");
    expect(t).toBeTruthy();
    expect(t).not.toMatch(/^(?:目录|在|从)\s+(?:下|里|中)/);
  });
});
