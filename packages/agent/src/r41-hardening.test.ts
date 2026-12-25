import { describe, it, expect, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildChildEnv } from "@evoclaw/security";
import { stripBinaryPayloads, dumpFailedApiRequest } from "./request-dump";
import { isSyntheticUserRow } from "./synthetic-user";
import { classifyLLMError, LLMErrorType } from "./error-classifier";
import { truncateCommandOutput } from "./llm-caller";

/** R41 加固回归：子进程密钥清洗、快照 base64 省略、合成 user 判定、错误分类。 */
describe("R41 hardening regressions", () => {
  const savedKeys: Record<string, string | undefined> = {};
  const setEnv = (k: string, v: string): void => {
    if (!(k in savedKeys)) savedKeys[k] = process.env[k];
    process.env[k] = v;
  };
  const tmpDirs: string[] = [];
  const tmpDir = (): string => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "r41-h-"));
    tmpDirs.push(d);
    return d;
  };

  afterEach(() => {
    for (const [k, v] of Object.entries(savedKeys)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
      delete savedKeys[k];
    }
    delete process.env.EVOCLAW_REQUEST_DUMP_DIR;
    for (const d of tmpDirs.splice(0)) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    vi.restoreAllMocks();
  });

  describe("buildChildEnv（子进程不继承宿主密钥）", () => {
    it("剥掉 API_KEY / TOKEN / SECRET / PAT / 密码类环境变量", () => {
      setEnv("OPENAI_API_KEY", "sk-secret-123");
      setEnv("ANTHROPIC_API_KEY", "sk-ant-123");
      setEnv("EVOCLAW_TOKEN", "tok-123");
      setEnv("JWT_SECRET", "jwt-123");
      setEnv("GITHUB_PAT", "ghp_123");
      setEnv("DB_PASSWORD", "pw-123");
      const env = buildChildEnv();
      for (const k of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "EVOCLAW_TOKEN", "JWT_SECRET", "GITHUB_PAT", "DB_PASSWORD"]) {
        expect(env[k]).toBeUndefined();
      }
    });

    it("保留 PATH / HOME 等定位与运行时前缀", () => {
      setEnv("PATH", "/usr/bin");
      setEnv("HOME", "/home/tester");
      setEnv("PYTHONIOENCODING", "utf-8");
      const env = buildChildEnv();
      expect(env.PATH).toBe("/usr/bin");
      expect(env.HOME).toBe("/home/tester");
      expect(env.PYTHONIOENCODING).toBe("utf-8");
    });

    it("显式 userEnv 覆盖层生效", () => {
      const env = buildChildEnv({ MY_SKILL_API_KEY: "declared-by-skill", EVOCLAW_KERNEL_SENTINEL: "abc" });
      expect(env.MY_SKILL_API_KEY).toBe("declared-by-skill");
      expect(env.EVOCLAW_KERNEL_SENTINEL).toBe("abc");
    });
  });

  describe("stripBinaryPayloads（快照不含 MB 级 base64）", () => {
    it("把超长 data URI 替换为规模与哈希说明", () => {
      const b64 = "data:image/png;base64," + "A".repeat(200_000);
      const out = stripBinaryPayloads({ messages: [{ content: [{ type: "image_url", image_url: { url: b64 } }] }] }) as Record<string, unknown>;
      const json = JSON.stringify(out);
      expect(json.length).toBeLessThan(1000);
      expect(json).toContain("[base64 omitted");
      expect(json).toContain("sha256=");
    });

    it("dumpFailedApiRequest 落盘 JSON 不含 base64 原文", () => {
      const dir = tmpDir();
      process.env.EVOCLAW_REQUEST_DUMP_DIR = dir;
      const b64 = "data:image/png;base64," + "B".repeat(150_000);
      const file = dumpFailedApiRequest({
        sessionId: "sess-r41",
        provider: "openai",
        model: "gpt-test",
        statusCode: 400,
        errorBody: "bad request",
        body: { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: b64 } }] }] },
      } as never);
      expect(file).toBeTruthy();
      const text = fs.readFileSync(file!, "utf-8");
      expect(text).not.toContain(b64.slice(0, 5000));
      expect(text).toContain("[base64 omitted");
      expect(() => JSON.parse(text)).not.toThrow();
    });
  });

  describe("isSyntheticUserRow（合成 user 行不作真人标题/诉求）", () => {
    it("识别运行时脚手架前缀", () => {
      expect(isSyntheticUserRow("[CONTEXT COMPACTION] compressed history")).toBe(true);
      expect(isSyntheticUserRow("  [Runtime note: resume]")).toBe(true);
      expect(isSyntheticUserRow("我们之前在处理一个任务但没有完成（已保存检查点，可恢复）。")).toBe(true);
    });
    it("真人的普通输入不误判", () => {
      expect(isSyntheticUserRow("请帮我分析一下这份报告")).toBe(false);
      expect(isSyntheticUserRow("上下文压缩的原理是什么")).toBe(false);
      expect(isSyntheticUserRow("")).toBe(false);
      expect(isSyntheticUserRow(undefined)).toBe(false);
    });
  });

  describe("classifyLLMError（误分类修复）", () => {
    it("3xx 重定向（手动不跟随）归类为 UPSTREAM_BLOCKED 而非格式错误", () => {
      const c = classifyLLMError(302, "Found", "");
      expect(c.type).toBe(LLMErrorType.UPSTREAM_BLOCKED);
    });
    it("本地文件权限错误不被误判为 AUTH", () => {
      const c = classifyLLMError(401, "Error: EACCES: permission denied, open '/home/chy/.evoclaw/token'", "");
      expect(c.type).not.toBe(LLMErrorType.AUTH);
    });
  });

  describe("truncateCommandOutput（批准的命令输出不静默截断）", () => {
    it("未超限原样返回", () => {
      expect(truncateCommandOutput("abc", 10)).toBe("abc");
    });
    it("超限带统一截断标记与省略字数", () => {
      const out = truncateCommandOutput("a".repeat(5000), 4000);
      expect(out.startsWith("a".repeat(4000))).toBe(true);
      expect(out).toContain("[OUTPUT TRUNCATED - 1000 chars omitted out of 5000 total]");
    });
  });
});
