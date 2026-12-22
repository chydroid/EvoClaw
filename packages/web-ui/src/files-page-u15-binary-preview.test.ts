/**
 * U15（2026-12-21 审计）：FilesPage 二进制文件渲染乱码。
 *
 * 根因：isTextFile 定义了但从未调用，navigateTo 对任意文件都 fetch 后 res.text()
 * 当文本渲染，二进制内容显示为乱码。
 * 修复：navigateTo 渲染前调用 isTextFile 判定，二进制文件不发起文本预览，
 * 仅展示预览卡片（previewContent 保持 null → 「无法预览」空态），引导下载。
 * 本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("FilesPage 二进制预览（U15 回归）", () => {
  it("navigateTo 渲染前调用 isTextFile 判定", () => {
    const src = readSrc("FilesPage.tsx");
    const navStart = src.indexOf("const navigateTo = useCallback");
    expect(navStart).toBeGreaterThan(-1);
    const navRegion = src.slice(navStart, src.indexOf("const goUp", navStart));
    expect(navRegion, "navigateTo 必须调用 isTextFile").toContain("isTextFile(entry.name)");
    expect(navRegion).toContain("if (!isTextFile(entry.name))");
  });

  it("二进制分支不发起文本预览 fetch，展示空态卡片", () => {
    const src = readSrc("FilesPage.tsx");
    const navStart = src.indexOf("const navigateTo = useCallback");
    const navRegion = src.slice(navStart, src.indexOf("const goUp", navStart));
    // 二进制分支：设置预览卡片后直接返回，不 fetch、不置 loading
    expect(navRegion).toContain("setPreviewFile(entry)");
    expect(navRegion).toContain("setPreviewContent(null)");
    expect(navRegion).toContain("setPreviewLoading(false)");
    expect(navRegion).toContain("return;");
  });

  it("文本分支仍走 fetch + res.text() 内联预览", () => {
    const src = readSrc("FilesPage.tsx");
    const navStart = src.indexOf("const navigateTo = useCallback");
    const navRegion = src.slice(navStart, src.indexOf("const goUp", navStart));
    expect(navRegion).toContain('fetch(entry.downloadUrl || "")');
    expect(navRegion).toContain("res.text()");
  });

  it("isTextFile 保持文本扩展名白名单判定（未被误改）", () => {
    const src = readSrc("FilesPage.tsx");
    const fnStart = src.indexOf("function isTextFile");
    expect(fnStart).toBeGreaterThan(-1);
    const fnRegion = src.slice(fnStart, src.indexOf("export function FilesPage", fnStart));
    expect(fnRegion).toContain("TEXT_EXTS.has(name.slice(dot + 1).toLowerCase())");
  });
});
