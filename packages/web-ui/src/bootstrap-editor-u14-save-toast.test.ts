/**
 * U14（2026-12-21 审计）：BootstrapEditor 保存成功提示被立即清除。
 *
 * 根因：内容同步 effect 的依赖为 [activeFile, files]，体内调用 setSaveStatus(null)。
 * handleSave 保存成功后在同一批次里先 setFiles 再 setSaveStatus（成功提示），
 * files 变化立即触发该 effect，把刚设置的提示清空，提示一闪而过。
 * 修复：同步 effect 不再清空提示；新增只依赖 [activeFile] 的 effect 在切换文件时清除。
 * 本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

/** 从 marker（依赖数组文本）向前找到所属 useEffect，按花括号配对截取完整块 */
function extractUseEffect(src: string, depMarker: string): string {
  const depIdx = src.indexOf(depMarker);
  expect(depIdx, `未找到依赖数组 ${depMarker}`).toBeGreaterThan(-1);
  const useIdx = src.lastIndexOf("useEffect", depIdx);
  expect(useIdx, `${depMarker} 前未找到 useEffect`).toBeGreaterThan(-1);
  const open = src.indexOf("{", useIdx);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(useIdx, i + 1);
    }
  }
  return src.slice(useIdx);
}

describe("BootstrapEditor 保存提示（U14 回归）", () => {
  it("内容同步 effect（[activeFile, files]）不再清空 saveStatus", () => {
    const src = readSrc("BootstrapEditor.tsx");
    const syncEffect = extractUseEffect(src, "[activeFile, files]");
    expect(syncEffect).toContain("setEditContent(files[activeFile].content)");
    expect(syncEffect).toContain("setDirty(false)");
    expect(syncEffect, "同步 effect 不得再调用 setSaveStatus(null)").not.toContain("setSaveStatus(null)");
  });

  it("提示清除 effect 只依赖 activeFile（切换文件时才清除）", () => {
    const src = readSrc("BootstrapEditor.tsx");
    // 依赖行 "[activeFile]" 唯一匹配提示清除 effect（同步 effect 是 [activeFile, files]，
    // 且 files[activeFile] 只出现在同步 effect 体内，故用完整依赖行做标记）
    const clearEffect = extractUseEffect(src, "[activeFile]);");
    expect(clearEffect).toContain("setSaveStatus(null)");
    // 不得把 files 再放进提示清除的依赖（否则保存后又被清空）
    expect(clearEffect).not.toContain("files");
  });

  it("保存成功路径仍先 setFiles 再设置成功提示", () => {
    const src = readSrc("BootstrapEditor.tsx");
    expect(src).toContain("setFiles({ ...files, [activeFile]: { ...file, content: editContent } })");
    expect(src).toContain('setSaveStatus(t("bootstrap.save_success"))');
  });
});
