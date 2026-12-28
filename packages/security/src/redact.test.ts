import { describe, it, expect } from "vitest";
import {
  redactSensitiveText,
  maskSecret,
  containsSecret,
  redactObject,
  redactUrlCredentials,
  redactEnvValue,
  redactingFormatter,
} from "./redact";

describe("redactSensitiveText", () => {
  it("F4.1 回归：global flag 应脱敏同一密钥的所有出现", () => {
    // 使用 Bearer token（匹配模式含 +，满足 minLength 15）
    const text = "Bearer abcdefghijklmnop123456 Bearer abcdefghijklmnop123456";
    const result = redactSensitiveText(text);
    expect(result.count).toBe(2);
    // 两处都应被替换为 [REDACTED:bearer]
    expect(result.redacted).not.toContain("abcdefghijklmnop123456");
    expect(result.redacted.match(/\[REDACTED:bearer\]/g)).toHaveLength(2);
  });

  it("应脱敏单个密钥", () => {
    const result = redactSensitiveText("token=abcdefghijklmnop1234567890");
    expect(result.count).toBe(1);
    expect(result.redacted).not.toContain("abcdefghijklmnop1234567890");
  });

  it("空文本应返回空结果", () => {
    const result = redactSensitiveText("");
    expect(result.count).toBe(0);
    expect(result.redacted).toBe("");
  });

  it("preservePrefix=false 时不保留前缀", () => {
    const text = "Bearer abcdefghijklmnop123456";
    const result = redactSensitiveText(text, { preservePrefix: false });
    expect(result.redacted).not.toContain("Bear");
    expect(result.redacted).toContain("[REDACTED:bearer]");
  });

  it("自定义 placeholder 应被使用", () => {
    const text = "Bearer abcdefghijklmnop123456";
    const result = redactSensitiveText(text, {
      preservePrefix: false,
      placeholder: () => "***HIDDEN***",
    });
    expect(result.redacted).toContain("***HIDDEN***");
  });

  it("无密钥文本应原样返回", () => {
    const text = "just a normal string with no secrets";
    const result = redactSensitiveText(text);
    expect(result.count).toBe(0);
    expect(result.redacted).toBe(text);
  });
});

describe("maskSecret", () => {
  it("应遮蔽中间保留首尾", () => {
    const result = maskSecret("sk-abc123xyz789");
    // 默认 visiblePrefix=4, visibleSuffix=4
    expect(result.startsWith("sk-a")).toBe(true);
    expect(result.endsWith("z789")).toBe(true);
    expect(result).toContain("*");
  });

  it("空字符串应返回空", () => {
    expect(maskSecret("")).toBe("");
  });

  it("过短密钥应全部遮蔽", () => {
    const result = maskSecret("ab");
    expect(result).toBe("**");
  });

  it("自定义 visiblePrefix/visibleSuffix", () => {
    const result = maskSecret("sk-abcdefghij", { visiblePrefix: 2, visibleSuffix: 2 });
    expect(result.startsWith("sk")).toBe(true);
    expect(result.endsWith("ij")).toBe(true);
  });
});

describe("containsSecret", () => {
  it("应检测包含密钥的文本", () => {
    expect(containsSecret("Bearer abcdefghijklmnop123456")).toBe(true);
  });

  it("无密钥文本应返回 false", () => {
    expect(containsSecret("just plain text")).toBe(false);
  });

  it("空文本应返回 false", () => {
    expect(containsSecret("")).toBe(false);
  });
});

describe("redactObject", () => {
  it("应脱敏对象中的敏感字段", () => {
    const obj = { apiKey: "sk-somekey1234567890", name: "test" };
    const result = redactObject(obj);
    expect(result.apiKey).not.toBe("sk-somekey1234567890");
    expect(result.apiKey).toContain("*");
    expect(result.name).toBe("test");
  });

  it("应递归脱敏嵌套对象", () => {
    const obj = { config: { secret: "abcdefghijklmnop1234" }, other: "val" };
    const result = redactObject(obj);
    expect(result.config.secret).toContain("*");
    expect(result.other).toBe("val");
  });

  it("应处理数组", () => {
    const obj = { items: ["Bearer abcdefghijklmnop123456", "normal"] };
    const result = redactObject(obj);
    expect(result.items[0]).not.toContain("abcdefghijklmnop123456");
  });

  it("depth=0 时应原样返回", () => {
    const obj = { secret: "abcdefghijklmnop" };
    const result = redactObject(obj, 0);
    expect(result).toBe(obj);
  });

  it("★ R23E：数字形态的敏感键值同样打码（凭据被 JSON 装载成 number 不漏放）", () => {
    const obj = { access_key: 9182736455463728, port: 8080 };
    const result = redactObject(obj);
    expect(result.access_key).toBe("[REDACTED:credential]");
    expect(result.port).toBe(8080); // 非敏感键数字原样保留
  });
});

describe("redactUrlCredentials", () => {
  it("F4.2 回归：mongodb+srv scheme 含 + 应脱敏凭据", () => {
    const result = redactUrlCredentials("mongodb+srv://user:pass@host/db");
    expect(result).not.toContain("user:pass");
    expect(result).toContain("[REDACTED:url-cred]");
    expect(result).toContain("host/db");
  });

  it("应脱敏 postgresql URL 凭据", () => {
    const result = redactUrlCredentials("postgresql://admin:secret@localhost:5432/db");
    expect(result).not.toContain("admin:secret");
    expect(result).toContain("[REDACTED:url-cred]");
  });

  it("无凭据的 URL 应原样返回", () => {
    const url = "https://example.com/path";
    expect(redactUrlCredentials(url)).toBe(url);
  });

  it("应脱敏同一文本中多个 URL 凭据", () => {
    const text = "mongodb://u1:p1@h1/db mongodb://u2:p2@h2/db";
    const result = redactUrlCredentials(text);
    expect(result.match(/\[REDACTED:url-cred\]/g)).toHaveLength(2);
  });
});

describe("redactEnvValue", () => {
  it("敏感 key 应遮蔽值", () => {
    const result = redactEnvValue("API_KEY", "sk-abcdefghij123456");
    expect(result).not.toBe("sk-abcdefghij123456");
    expect(result).toContain("*");
  });

  it("非敏感 key 且值非密钥应原样返回", () => {
    expect(redactEnvValue("PORT", "3000")).toBe("3000");
  });

  it("非敏感 key 但值为密钥应遮蔽", () => {
    const result = redactEnvValue("CONFIG", "Bearer abcdefghijklmnop123456");
    expect(result).not.toContain("abcdefghijklmnop123456");
  });

  it("空值应原样返回", () => {
    expect(redactEnvValue("KEY", "")).toBe("");
  });
});

describe("redactingFormatter", () => {
  it("应脱敏日志 message 中的密钥", () => {
    const formatter = redactingFormatter();
    const info = { message: "Bearer abcdefghijklmnop123456", level: "info" };
    const result = formatter.transform(info);
    expect(result.message).not.toContain("abcdefghijklmnop123456");
  });

  it("应脱敏 meta 中的敏感字段", () => {
    const formatter = redactingFormatter();
    const info = { message: "ok", apiKey: "sk-secret1234567890abcd" };
    const result = formatter.transform(info);
    expect(result.apiKey).not.toBe("sk-secret1234567890abcd");
    expect(result.apiKey).toContain("*");
  });
});

describe("redactSensitiveText — 凭据语境裸值（回归）", () => {
  it("★ 散文中裸写的邮箱授权码必须被脱敏，且不残留任何原始字符", () => {
    const secret = "DCq4QHXN46bMPCc9";
    const text = `用 imaplib 直连（用户名 chydroid@163.com，密码填授权码 ${secret}）拉取收件箱`;
    const out = redactSensitiveText(text).redacted;
    expect(out).not.toContain(secret);
    // 保留的前缀应落在引导词上，值本身一个字符都不出现
    expect(out).not.toContain("DCq4");
    expect(out).toContain("[REDACTED:credential_value]");
  });

  it("英文 authorization code 语境同样脱敏", () => {
    const out = redactSensitiveText("authorization code is AbCdEf123456GhIj").redacted;
    expect(out).not.toContain("AbCdEf123456GhIj");
  });

  it("app-specific password 语境脱敏", () => {
    const out = redactSensitiveText("app-specific password: Zx9Qw7Er5Ty3Ui1").redacted;
    expect(out).not.toContain("Zx9Qw7Er5Ty3Ui1");
  });

  it("普通长字符串（文件名/哈希）不应被误伤", () => {
    const text = "产物文件名是 webpackbundleprod20260101abcdef 已生成";
    expect(redactSensitiveText(text).redacted).toBe(text);
  });

  it("统计结果中包含 credential_value 种类", () => {
    const r = redactSensitiveText("授权码 AbCdEf123456GhIj");
    expect(r.count).toBeGreaterThan(0);
    expect(r.kinds).toContain("credential_value");
  });

  it("★ R48：长空白/无凭据文本不再因连续空白量词灾难性回溯", () => {
    const secret = "DCq4QHXN46bMPCc9";
    const start = performance.now();
    const out = redactSensitiveText(`授权码${" ".repeat(6400)}X`, { preservePrefix: false }).redacted;
    expect(performance.now() - start).toBeLessThan(200);
    expect(out).not.toContain("[REDACTED:credential_value]");
    // 原子化后真实凭据与 Unicode 引号变形仍照常脱敏（每次调用独立，不受全局正则 lastIndex 影响）
    let variant = redactSensitiveText(`授权码：「${secret}」`, { preservePrefix: false }).redacted;
    for (let i = 0; i < 3; i++) {
      variant = redactSensitiveText(`授权码：「${secret}」`, { preservePrefix: false }).redacted;
      expect(variant).not.toContain(secret);
    }
  });
});

describe("★ 审计 2026-12-24（F-15）：私钥整块 / JWT 专用优先于通用模式", () => {
  it("PEM 私钥正文不残留（BEGIN→END 整块脱敏）", () => {
    const pem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEpAIBAAKCAQEAtXyzSecretMaterial0123456789",
      "abcdefghijklmnop",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const out = redactSensitiveText(`配置如下：\n${pem}\n请勿外传`).redacted;
    expect(out).not.toContain("MIIEpAIBAAKCAQEA");
    expect(out).not.toContain("abcdefghijklmnop");
    expect(out).not.toContain("PRIVATE KEY-----");
    expect(out).toContain("[REDACTED:private_key]");
    expect(out).toContain("请勿外传");
  });

  it("OPENSSH / EC / PKCS8 私钥同样整块脱敏", () => {
    for (const head of ["OPENSSH PRIVATE KEY", "EC PRIVATE KEY", "PRIVATE KEY", "ENCRYPTED PRIVATE KEY"]) {
      const body = "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW";
      const pem = `-----BEGIN ${head}-----\n${body}\n-----END ${head}-----`;
      const out = redactSensitiveText(pem).redacted;
      expect(out).not.toContain("b3BlbnNzaC1rZXk");
      expect(out).toContain("[REDACTED:private_key]");
    }
  });

  it("截断私钥（只有 BEGIN 头）也脱敏（minLength ≤ 27）", () => {
    const out = redactSensitiveText("-----BEGIN PRIVATE KEY-----").redacted;
    expect(out).toContain("[REDACTED:private_key]");
  });

  it("带 key= 前缀的 JWT 整体按 jwt 脱敏，不被 generic_api_key 截断", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const r = redactSensitiveText(`token: ${jwt}`);
    expect(r.redacted).not.toContain("eyJzdWIiOiIxMjM0NTY3ODkwIn0");
    expect(r.redacted).not.toContain(".dozjgNryP4J3");
    expect(r.kinds).toContain("jwt");
    expect(r.kinds).not.toContain("generic_api_key");
  });

  it("Bearer JWT 整体按 jwt 脱敏，不残留签名段", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const out = redactSensitiveText(`Authorization: Bearer ${jwt}`).redacted;
    expect(out).not.toContain("eyJzdWIiOiIxMjM0NTY3ODkwIn0");
    expect(out).toContain("[REDACTED:jwt]");
  });

  it("通用 key=value 仍兜底脱敏（priority 不为负影响）", () => {
    const out = redactSensitiveText("api_key = Zx9Qw7Er5Ty3Ui1AbCdEf2").redacted;
    expect(out).not.toContain("Zx9Qw7Er5Ty3Ui1AbCdEf2");
    expect(out).toContain("[REDACTED:generic_api_key]");
  });
});
