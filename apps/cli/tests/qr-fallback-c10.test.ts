/**
 * C10（2026-12-21 审计）回归：qr 无 qrcode-terminal 时不得输出不可扫伪 QR。
 *
 * 原实现：回退路径用种子伪随机填充矩阵画一个「像 QR 的图案」——只有定位框、
 * 数据模块是随机噪声，任何扫码器都扫不出来，用户却误以为能扫。
 * 修复后：回退路径不渲染伪 QR，直接打印明文内容 + 安装提示。
 *
 * 注：qrcode-terminal 是 apps/cli 的声明依赖，测试环境中 require 真实可解析
 * （vi.mock 不拦截 ESM 转换代码中的 require），故回退行为抽为
 * printQrFallback() 直接单测，action 层保留在线路径不变。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Command } from "commander";

import { printQrFallback, register } from "../src/commands/qr";

let logs: string[];

beforeEach(() => {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("C10 qr 回退路径不渲染伪 QR", () => {
  it("printQrFallback：打印明文与安装提示，不输出伪 QR 方块矩阵", () => {
    printQrFallback("https://example.com/onboard");
    const joined = logs.join("\n");

    // 诚实警告 + 明文内容
    expect(joined).toContain("未安装 qrcode-terminal");
    expect(joined).toContain("https://example.com/onboard");

    // 关键回归断言：不得再输出伪 QR 的方块矩阵
    expect(joined).not.toContain("█");
    expect(joined).not.toContain("▄");
  });

  it("printQrFallback：长文本仍完整打印明文", () => {
    const long = "https://example.com/onboard?token=abcdefghijklmnopqrstuvwxyz0123456789";
    printQrFallback(long);
    const joined = logs.join("\n");
    expect(joined).toContain(long);
  });

  it("action 在线路径（qrcode-terminal 可用）仍渲染真实 QR", async () => {
    const program = new Command();
    program.exitOverride();
    register(program, (c) => c, () => {});
    await program.parseAsync(["node", "evoclaw", "qr", "https://example.com/x"]);
    const joined = logs.join("\n");
    // qrcode-terminal 是 apps/cli 声明依赖，在线路径输出真实 QR 图案
    // （默认模式用 ANSI 着色空格构成矩阵，非方块字符）
    expect(joined).toContain("[47m");
    expect(joined).toContain("Encoded:");
    expect(joined).not.toContain("未安装 qrcode-terminal");
  });
});
