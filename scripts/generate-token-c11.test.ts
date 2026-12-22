/**
 * C11（2026-12-21 审计）回归：generate-token.mjs .env 解析脆弱性修复。
 *
 * 原实现：① 整行正则要求 `$` 紧跟值，带行内注释的行整体被丢弃；
 * ② 不识别 `export KEY=value` 前缀，键名解析成 "export KEY"；
 * ③ readFileSync 无 try/catch，.env 缺失直接崩溃。
 * 另在验证中发现真实运行时缺陷：脚本顶部 `import 'jsonwebtoken'` 在
 * 干净检出时无法解析（jsonwebtoken 是 packages/gateway 的依赖），脚本
 * 完全无法运行——改为 gateway createRequire 便携化解析。
 */
import { describe, it, expect } from "vitest";
import { parseEnv, loadEnv } from "./generate-token.mjs";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

describe("C11 parseEnv .env 解析", () => {
  it("识别 export 前缀（原键名被解析成 \"export KEY\"）", () => {
    const vars = parseEnv("export JWT_SECRET=abc123\n");
    expect(vars.JWT_SECRET).toBe("abc123");
    expect(vars["export JWT_SECRET"]).toBeUndefined();
  });

  it("行内注释行不再被整体丢弃（原正则 $ 锚点导致丢行）", () => {
    const vars = parseEnv("PLAIN=def # 行内注释\n");
    expect(vars.PLAIN).toBe("def");
  });

  it("URL 片段中的 # 不被误剥离（仅空白+井号视为注释）", () => {
    const vars = parseEnv("URL=http://example.com/x#frag\n");
    expect(vars.URL).toBe("http://example.com/x#frag");
  });

  it("跳过空行、整行注释与无 = 行", () => {
    const vars = parseEnv("# 整行注释\n\nNOEQ_LINE\nA=1\n");
    expect(vars.A).toBe("1");
    expect(Object.keys(vars)).toHaveLength(1);
  });

  it("混合场景整体正确", () => {
    const vars = parseEnv(
      "export JWT_SECRET=sec # 主密钥\nPLAIN=def\nURL=http://h#x # 片段保留\n",
    );
    expect(vars.JWT_SECRET).toBe("sec");
    expect(vars.PLAIN).toBe("def");
    expect(vars.URL).toBe("http://h#x");
  });
});

describe("C11 loadEnv 缺文件友好报错", () => {
  it(".env 缺失时抛出带明确提示的错误（而非裸 ENOENT 崩溃）", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "evoclaw-gen-token-"));
    try {
      expect(() => loadEnv(path.join(dir, "no-such-env"))).toThrow(
        /未找到 \.env 文件.*no-such-env/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("C11 generate-token.mjs 可运行性", () => {
  it("直接执行脚本退出码 0 并输出令牌（原 bare import 直接 ERR_MODULE_NOT_FOUND）", () => {
    const root = path.resolve(__dirname, "..");
    const res = spawnSync(process.execPath, ["scripts/generate-token.mjs"], {
      encoding: "utf-8",
      cwd: root,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("JWT_SECRET length:");
    expect(res.stdout).toContain("Generated token:");
  });
});
