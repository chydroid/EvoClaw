/**
 * U5（2026-12-21 审计）：微信 binded_redirect 分支启用状态未持久化。
 *
 * 旧实现中 confirmed 分支会把「personal_wechat 启用」PUT 保存到服务端，
 * 而 binded_redirect 分支只改本地状态、不落盘——服务端配置与本地状态
 * 不一致，重启后通道仍为禁用。修复：两分支统一走 markConnectedAndEnable
 * （内含 PUT 持久化）。本测试以源码级断言钉住该行为，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("ChannelConfig 微信绑定启用持久化（U5 回归）", () => {
  it("markConnectedAndEnable 助手内含 PUT 持久化到 /api/config/channels", () => {
    const src = readSrc("ChannelConfig.tsx");
    expect(src).toMatch(
      /markConnectedAndEnable\s*=\s*\(\)\s*=>\s*\{[\s\S]*?fetch\("\/api\/config\/channels"[\s\S]*?method:\s*"PUT"/
    );
  });

  it("binded_redirect 分支走 markConnectedAndEnable（与 confirmed 一致持久化）", () => {
    const src = readSrc("ChannelConfig.tsx");
    expect(src).toMatch(/binded_redirect"\)\s*\{\s*markConnectedAndEnable\(\)/);
  });

  it("confirmed 与 binded_redirect 两个分支都调用持久化助手", () => {
    const src = readSrc("ChannelConfig.tsx");
    // 分支内调用点：confirmed 分支 + binded_redirect 分支，至少两处
    const calls = src.match(/markConnectedAndEnable\(\);/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(2);
  });

  it("binded_redirect 分支不再缺少持久化（分支内必须有持久化调用）", () => {
    const src = readSrc("ChannelConfig.tsx");
    // 从 binded_redirect 分支起点截取到该轮 poll 回调结尾，分支内必须
    // 走持久化助手（旧实现仅改本地状态、无任何保存调用）。
    const start = src.indexOf('data.status === "binded_redirect"');
    expect(start).toBeGreaterThan(-1);
    const branchRegion = src.slice(start, src.indexOf("}, 2000);"));
    expect(branchRegion).toContain("markConnectedAndEnable()");
  });
});
