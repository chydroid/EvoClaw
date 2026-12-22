import { Command } from "commander";
import { c } from "../utils/colors";

/**
 * ★ C10（2026-12-21 审计）：qrcode-terminal 未安装时的诚实回退。
 * 原回退路径用种子伪随机填充矩阵画一个「像 QR 的图案」——只有定位框、
 * 数据模块是随机噪声，任何扫码器都扫不出来，用户却误以为能扫。
 * 修复：不渲染伪 QR，直接打印明文内容 + 安装提示。
 */
export function printQrFallback(text: string): void {
  console.log();
  console.log(c("yellow", `⚠ 未安装 qrcode-terminal，无法生成可扫描的二维码`));
  console.log(c("gray", `  明文内容: "${text}"`));
  console.log(c("gray", "  安装后重试可生成可扫描 QR: npm install qrcode-terminal"));
  console.log();
  console.log(c("gray", `  Encoded: "${text.slice(0, 60)}${text.length > 60 ? "..." : ""}"`));
}

export function register(program: Command, _shared: (c: Command) => Command, _apply: (o: Record<string, unknown>) => void): void {
  const qr = program
    .command("qr")
    .description("Generate QR code in terminal (OpenClaw compatible)");

  qr
    .argument("<text>", "Text or URL to encode")
    .option("--compact", "Compact mode (smaller output)")
    .action(async (text: string, opts: Record<string, unknown>) => {
      const compact = !!opts.compact;

      try {
        const qrcode = require("qrcode-terminal");
        console.log();
        qrcode.generate(text, { small: compact }, (output: string) => {
          const indented = output.split("\n").map((line: string) => "  " + line).join("\n");
          console.log(indented);
        });
        console.log();
        console.log(c("gray", `  Encoded: "${text.slice(0, 60)}${text.length > 60 ? "..." : ""}"`));
        return;
      } catch {}

      printQrFallback(text);
    });
}
