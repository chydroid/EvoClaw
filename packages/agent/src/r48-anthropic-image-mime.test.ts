import { describe, it, expect } from "vitest";
import { convertMessagesToAnthropic, sniffAnthropicImageMediaType } from "./llm-caller";

// ★ R48（hermes 5a68d8cd2fb + 9f0b58add9c）：Anthropic 按 media_type 校验内联图片魔数，
// 调用方硬编码的 image/png 标签若指向 JPEG，会让该消息在后续每轮重放持续 400。

const b64 = (bytes: number[]): string => Buffer.from(bytes).toString("base64");

describe("R48 Anthropic 内联图片按魔数标注 media_type", () => {
  it("JPEG/PNG/GIF/WebP 字节头优先于调用方标签", () => {
    const jpeg = b64([0xff, 0xd8, 0xff, 0xe0]);
    const png = b64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const gif = b64([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    const webp = b64([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    expect(sniffAnthropicImageMediaType(jpeg, "image/png")).toBe("image/jpeg");
    expect(sniffAnthropicImageMediaType(png, "image/jpeg")).toBe("image/png");
    expect(sniffAnthropicImageMediaType(gif, "image/png")).toBe("image/gif");
    expect(sniffAnthropicImageMediaType(webp, "image/png")).toBe("image/webp");
  });

  it("无法识别或非 Anthropic 图片格式时回退调用方标签", () => {
    expect(sniffAnthropicImageMediaType(b64([0x42, 0x4d, 0x10, 0x00]), "image/bmp")).toBe("image/bmp");
    expect(sniffAnthropicImageMediaType(b64([0, 0, 0, 0]), "image/png")).toBe("image/png");
    expect(sniffAnthropicImageMediaType("", "image/png")).toBe("image/png");
    expect(sniffAnthropicImageMediaType("éAAA", "image/png")).toBe("image/png");
  });

  it("convertMessagesToAnthropic 把错误标注的 JPEG 工具结果图片纠正为 image/jpeg", () => {
    const jpeg = b64([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2, 3]);
    const png = b64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1]);
    const messages = [
      { role: "user", content: "screenshot please" },
      { role: "assistant", content: "", tool_calls: [{ id: "call_1", function: { name: "browser", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_1", content: [
        { type: "text", text: "attached" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${jpeg}` } },
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${png}` } },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ] },
    ];
    const { messages: out } = convertMessagesToAnthropic(messages);
    const toolResult = out.flatMap((m) => (Array.isArray(m.content) ? m.content as Array<Record<string, unknown>> : []))
      .find((b) => b.type === "tool_result")!;
    expect(String(toolResult.content)).toContain('"media_type":"image/jpeg"');
    // 内联图片被 convertMessagesToAnthropic 保留为 content blocks 时，media_type 以字节为准
    const viaUser = convertMessagesToAnthropic([
      { role: "user", content: [
        { type: "text", text: "attached" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${jpeg}` } },
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${png}` } },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ] },
    ]);
    const blocks = viaUser.messages[0].content as Array<Record<string, unknown>>;
    const images = blocks.filter((b) => b.type === "image").map((b) => (b.source as Record<string, unknown>).media_type);
    expect(images).toEqual(["image/jpeg", "image/png", "image/png"]);
  });
});
