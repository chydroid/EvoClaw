/**
 * U6（2026-12-21 审计）：LLMConfig 聚焦 apiKey 后保存静默抹掉已存密钥引用。
 *
 * 根因：onFocus 把已配置的 apiKey 置为掩码 "****"；saveConfig 把 "****"
 * 转成 `apiKey: undefined`，JSON.stringify 丢弃键；服务端
 * /api/config/llm 的掩码保留分支只对**存在且为字符串**的 "****" 生效，
 * 键缺失 → 不触发保留 → 已存 ${VAR} 引用被整体抹除。
 * 修复：掩码原样发送，由服务端掩码分支保留引用。本测试以源码级断言钉住。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("LLMConfig 保存载荷（U6 回归）", () => {
  it("saveConfig 载荷不再把掩码 apiKey 转成 undefined", () => {
    const src = readSrc("LLMConfig.tsx");
    // 载荷构造处不得再出现 apiKey: undefined 的掩码转换
    expect(src).not.toContain('p.apiKey === "****" ? { ...rest, apiKey: undefined }');
    expect(src).not.toContain("apiKey: undefined");
  });

  it("saveConfig 载荷原样透传 rest（含掩码），交由服务端掩码分支保留引用", () => {
    const src = readSrc("LLMConfig.tsx");
    const saveStart = src.indexOf("async function saveConfig()");
    const payloadIdx = src.indexOf("const payload = stamped.map", saveStart);
    const fetchIdx = src.indexOf('fetch("/api/config/llm"', payloadIdx);
    const payloadBlock = src.slice(payloadIdx, fetchIdx);
    expect(payloadBlock).toContain("const { catalog, ...rest } = p;");
    expect(payloadBlock).toContain("return rest;");
  });
});
