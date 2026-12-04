/**
 * buildMcpSafeEnv — MCP stdio 子进程安全 env（hermes _build_safe_env 对位）
 *
 * 契约：
 * - 宿主密钥（*_API_KEY / *_TOKEN / JWT_SECRET 等）默认不可见；
 * - 安全基线键（PATH/HOME/LANG/TZ/… + Windows 定位键）保留；
 * - XDG_* 前缀键保留；
 * - 用户显式 config.env 最后合并覆盖。
 */
import { describe, it, expect, afterEach } from "vitest";
import { buildMcpSafeEnv } from "./mcp-safe-env";

const SECRET_KEYS = ["OPENAI_API_KEY", "EVOCLAW_TOKEN", "JWT_SECRET", "GITHUB_PAT"];

describe("buildMcpSafeEnv", () => {
  const saved = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    EVOCLAW_TOKEN: process.env.EVOCLAW_TOKEN,
    JWT_SECRET: process.env.JWT_SECRET,
    GITHUB_PAT: process.env.GITHUB_PAT,
  };

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("剥掉宿主 provider 密钥与令牌（默认 env 无 userEnv）", () => {
    for (const k of SECRET_KEYS) process.env[k] = `value-of-${k}`;
    const env = buildMcpSafeEnv();
    for (const k of SECRET_KEYS) {
      expect(env[k]).toBeUndefined();
    }
  });

  it("保留安全基线键", () => {
    process.env.PATH = "/usr/bin";
    process.env.LANG = "C.UTF-8";
    process.env.TZ = "Asia/Shanghai";
    const env = buildMcpSafeEnv();
    expect(env.PATH).toBe("/usr/bin");
    expect(env.LANG).toBe("C.UTF-8");
    expect(env.TZ).toBe("Asia/Shanghai");
  });

  it("保留 XDG_ 前缀键", () => {
    process.env.XDG_DATA_HOME = "/home/x/.local/share";
    const env = buildMcpSafeEnv();
    expect(env.XDG_DATA_HOME).toBe("/home/x/.local/share");
  });

  it("用户显式声明的 env 最后合并（同名覆盖 + 新增放行）", () => {
    process.env.PATH = "/usr/bin";
    process.env.FOO_API_KEY = "user-declared-key";
    const env = buildMcpSafeEnv({ FOO_API_KEY: "user-declared-key", EXTRA: "x" });
    expect(env.FOO_API_KEY).toBe("user-declared-key");
    expect(env.EXTRA).toBe("x");
    // 显式层可覆盖基线
    const env2 = buildMcpSafeEnv({ PATH: "/custom/bin" });
    expect(env2.PATH).toBe("/custom/bin");
  });

  it("未定义的变量不产生 undefined 值", () => {
    delete process.env.PATH;
    const env = buildMcpSafeEnv();
    expect(env.PATH).toBeUndefined();
  });
});
