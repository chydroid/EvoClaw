/**
 * U19（2026-12-21 审计）：PluginsPage 中文描述字段路径错误恒不渲染。
 *
 * 根因：服务端 /api/plugins（protocol-adapter.ts:5766-5797）把中文描述放在
 * 插件对象顶层的 i18n 字段（result.i18n = { description_zh, translatedAt }，
 * 行 5791），而非 manifest 内；前端原取 `p.manifest?.description_zh` 恒
 * undefined，中文描述永不渲染。
 * 修复：取值路径改为优先 `p.i18n?.description_zh`（服务端契约），回退
 * `p.manifest?.description_zh`（内置插件 manifest 自带该字段）。
 * 本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("PluginsPage 中文描述字段路径（U19 回归）", () => {
  it("取值路径优先读插件顶层 i18n.description_zh（服务端契约字段）", () => {
    const src = readSrc("PluginsPage.tsx");
    const start = src.indexOf("i18n: {");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("},", start);
    const block = src.slice(start, end);
    // 服务端契约路径：插件对象顶层的 i18n.description_zh
    expect(block).toContain("p.i18n?.description_zh");
    // 必须存在 U19 审计标记注释
    expect(block).toContain("★ U19");
  });

  it("不再只从 manifest 取中文描述（原错误路径不再是唯一来源）", () => {
    const src = readSrc("PluginsPage.tsx");
    const start = src.indexOf("i18n: {");
    const end = src.indexOf("},", start);
    const block = src.slice(start, end);
    // 原实现只有 p.manifest?.description_zh 单一来源——修复后必须以
    // 服务端 i18n 字段为主，manifest 仅作回退
    expect(block).toMatch(/p\.i18n\?\.description_zh\s*\?\?\s*p\.manifest\?\.description_zh/);
    // 不允许出现「仅从 manifest 取值」的旧形态
    expect(block).not.toMatch(/description_zh:\s*p\.manifest\?\.description_zh\s*\|\|\s*undefined/);
  });
});
