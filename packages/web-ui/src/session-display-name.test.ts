import { describe, it, expect } from "vitest";
import { sessionDisplayName } from "./session-display-name";

describe("sessionDisplayName — 会话名优先级", () => {
  const base = { sessionId: "sess_mxrc2dax_df99104e" };

  it("无标题时仍回退 Session ID 尾段", () => {
    expect(sessionDisplayName(base)).toBe("Session df99104e");
  });

  it("派生标题优先于消息预览与 ID", () => {
    expect(sessionDisplayName({ ...base, title: "帮我运行看看效果", preview: "在D:\\develop..." }))
      .toBe("帮我运行看看效果");
  });

  it("用户自定义名优先于派生标题", () => {
    expect(sessionDisplayName({ ...base, customName: "养生时钟", title: "帮我运行看看效果" }))
      .toBe("养生时钟");
  });

  it("预览作为兜底并按显示宽度截断", () => {
    expect(sessionDisplayName({ ...base, preview: "  a  b  " })).toBe("a b");
  });
});
