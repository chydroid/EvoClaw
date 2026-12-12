/** SSE 帧解析器：按空行切帧、跨 chunk 不丢、\r\n 归一、非法 JSON 防御。 */
import { describe, it, expect } from "vitest";
import { parseSseBuffer } from "../src/utils/sse";

describe("parseSseBuffer", () => {
  it("解析单帧", () => {
    const r = parseSseBuffer("event: token\ndata: {\"delta\":\"你\"}\n\n");
    expect(r.frames).toEqual([{ event: "token", data: '{"delta":"你"}' }]);
    expect(r.rest).toBe("");
  });

  it("解析多帧", () => {
    const r = parseSseBuffer("event: a\ndata: 1\n\nevent: b\ndata: 2\n\n");
    expect(r.frames).toEqual([
      { event: "a", data: "1" },
      { event: "b", data: "2" },
    ]);
  });

  it("event 名跨 chunk 不丢失（复刻 web-ui 缺陷的回归防线）", () => {
    // 帧被拆成两次到达，event 与 data 分属两个 buffer
    const first = parseSseBuffer("event: done");
    expect(first.frames).toEqual([]);
    expect(first.rest).toBe("event: done");
    const second = parseSseBuffer(first.rest + "\ndata: {\"ok\":true}\n\n");
    expect(second.frames).toEqual([{ event: "done", data: '{"ok":true}' }]);
  });

  it("\r\n 归一化", () => {
    const r = parseSseBuffer("event: x\r\ndata: y\r\n\r\n");
    expect(r.frames).toEqual([{ event: "x", data: "y" }]);
  });

  it("多行 data 以换行拼接", () => {
    const r = parseSseBuffer("event: t\ndata: a\ndata: b\n\n");
    expect(r.frames[0].data).toBe("a\nb");
  });

  it("尾部无空行的残留帧保留在 rest（等待后续）", () => {
    const r = parseSseBuffer("event: t\ndata: x");
    expect(r.frames).toEqual([]);
    expect(r.rest).toBe("event: t\ndata: x");
  });

  it("空 buffer 返回空", () => {
    expect(parseSseBuffer("")).toEqual({ frames: [], rest: "" });
  });

  it("无 data 的帧不产出", () => {
    expect(parseSseBuffer("event: a\n\n").frames).toEqual([]);
  });
});
