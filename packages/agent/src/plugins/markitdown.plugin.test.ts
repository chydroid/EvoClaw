/**
 * MarkItDown 插件截断语义回归（★ R41）。
 *
 * 旧实现 `markdown.slice(0, 30000)` 静默截断：无 truncated 标记、无回读途径，
 * 模型会把残本当全文使用（长文档/PDF 的结论在尾部）。新口径与
 * markitdown_convert 工具一致：置 truncated + 统一截断标记 + 全文落盘可回读。
 */
import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { mergeConvertedMarkdown } from "./markitdown.plugin";

describe("mergeConvertedMarkdown — 截断如实告知 + 全文可回读", () => {
  const spills: string[] = [];

  afterEach(() => {
    for (const f of spills.splice(0)) {
      try { fs.rmSync(f, { force: true }); } catch { /* best-effort */ }
    }
  });

  it("未超限：全文原样，truncated=false", () => {
    const merged = mergeConvertedMarkdown({ url: "https://x" }, "# Short\n\nbody");
    expect(merged.markdown).toBe("# Short\n\nbody");
    expect(merged.truncated).toBe(false);
    expect(merged.full_output_path).toBeUndefined();
    expect(merged.url).toBe("https://x"); // 原结果字段保留
    expect(merged.convertedBy).toBe("markitdown");
  });

  it("超限：置 truncated + 标记 + 落盘全文路径（下游可识别）", () => {
    const big = "a".repeat(1200);
    const merged = mergeConvertedMarkdown({}, big, 1000);
    expect(merged.truncated).toBe(true);
    expect(String(merged.markdown)).toContain("[OUTPUT TRUNCATED - 200 chars omitted out of 1200 total]");
    const spillPath = String(merged.full_output_path ?? "");
    expect(spillPath.length).toBeGreaterThan(0);
    spills.push(spillPath);
    // 全文可回读（spill 先脱敏再落盘；这里无密钥，内容不变）
    expect(fs.readFileSync(spillPath, "utf8")).toBe(big);
  });
});
