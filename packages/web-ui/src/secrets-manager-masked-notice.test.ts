/**
 * U7（2026-12-21 审计）：SecretsManager 查看密钥弹窗展示掩码值误导用户。
 *
 * 根因：服务端 POST /api/secrets/:name/get 恒定返回掩码值（value 为
 * xxxx****yyyy 形态）并带 masked:true；前端类型无 masked 字段，弹窗直接
 * 渲染掩码值，用户误以为拿到真实密钥。
 * 修复：api-client 类型透出 masked?: boolean，弹窗对掩码响应明确提示。
 * 本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("SecretsManager 掩码提示（U7 回归）", () => {
  it("api-client secretsApi.get 类型透出 masked 标志", () => {
    const src = readSrc("api-client.ts");
    const getIdx = src.indexOf("secretsApi = {");
    const getDef = src.slice(getIdx, src.indexOf("rotate:", getIdx));
    expect(getDef).toContain("post<{ value: string; masked?: boolean }>");
  });

  it("handleReveal 捕获 masked 标志并随弹窗展示提示", () => {
    const src = readSrc("SecretsManagerPage.tsx");
    // 标志写入
    expect(src).toContain("revealMaskedRef.current = res.masked === true;");
    // 弹窗内掩码提示
    expect(src).toContain("revealMaskedRef.current && (");
    expect(src).toContain("secrets.masked_notice");
    // 关闭时复位
    expect(src).toContain("revealMaskedRef.current = false;");
  });
});
