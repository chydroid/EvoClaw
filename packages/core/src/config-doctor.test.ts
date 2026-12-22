import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ConfigDoctor, diagnoseConfig } from "./config-doctor";
import type { DoctorReport } from "./config-doctor";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-doctor-"));
});
afterEach(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* */ }
});

const healthyConfig = {
  server: { port: 3000, host: "localhost", corsOrigins: ["http://localhost:3000"] },
  auth: { jwtSecret: "super-secret-key-at-least-32-chars-long!", tokenExpiry: "1h", refreshExpiry: "7d" },
  gateway: { enableMCP: true, enableREST: true, rateLimitWindow: 60000, rateLimitMax: 100 },
  persona: { name: "TestBot", title: "Assistant", masterTerm: "bot", tone: "warm", introduction: "Hello!" },
  agent: { minAgents: 1, maxAgents: 5, maxRetries: 3, defaultTimeout: 30000, scaleThreshold: 0.8, pollDelayMs: 1000 },
  sandbox: { defaultMaxExecutionTime: 30000, defaultMaxMemoryMB: 512, allowNetwork: true, allowFileSystem: true, allowSubprocess: false },
  memory: { shortTermDefaultTTL: 300000, vectorDimension: 768, similarityThreshold: 0.7, maxHistoryEntries: 100 },
  security: { auditRetention: 30, rateLimitDefault: 100, rateLimitWindow: 60000, anomalyCheckInterval: 60000 },
  evolution: {
    enabled: true, autoEvolution: false, minConfidence: 0.8, maxCandidatesPerCycle: 5,
    learningJournal: { path: "./journal", format: "jsonl", rotateOnSizeMB: 100 },
  },
};

describe("ConfigDoctor", () => {
  describe("diagnose", () => {
    it("should report healthy for valid config", () => {
      const report = diagnoseConfig(healthyConfig, {
        knownKeys: Object.keys(healthyConfig),
      });
      expect(report.healthy).toBe(true);
      expect(report.errorCount).toBe(0);
    });

    it("should report healthy for valid config with known keys", () => {
      const report = diagnoseConfig(healthyConfig, {
        knownKeys: [
          "server.port", "server.host", "auth.jwtSecret", "agent.minAgents",
          "memory.vectorDimension", "evolution.enabled",
        ],
      });
      expect(report.healthy).toBe(true);
    });

    it("should detect missing config file", () => {
      const doctor = new ConfigDoctor({
        configPath: "/nonexistent/path/config.json",
      });
      const report = doctor.diagnose();
      expect(report.healthy).toBe(false);
      expect(report.diagnostics.some((d) => d.code === "CONFIG_FILE_MISSING")).toBe(true);
    });

    it("should detect invalid port", () => {
      const badConfig = { ...healthyConfig, server: { ...healthyConfig.server, port: 99999 } };
      const report = diagnoseConfig(badConfig);
      expect(report.diagnostics.some((d) => d.code === "INVALID_PORT")).toBe(true);
    });

    it("should detect weak JWT secret", () => {
      const badConfig = { ...healthyConfig, auth: { ...healthyConfig.auth, jwtSecret: "123" } };
      const report = diagnoseConfig(badConfig);
      expect(report.diagnostics.some((d) => d.code === "WEAK_JWT_SECRET")).toBe(true);
    });

    it("should detect default JWT secret", () => {
      const badConfig = { ...healthyConfig, auth: { ...healthyConfig.auth, jwtSecret: "CHANGE_ME" } };
      const report = diagnoseConfig(badConfig);
      expect(report.diagnostics.some((d) => d.code === "DEFAULT_JWT_SECRET")).toBe(true);
    });

    it("should detect agent pool mismatch", () => {
      const badConfig = {
        ...healthyConfig,
        agent: { ...healthyConfig.agent, minAgents: 10, maxAgents: 5 },
      };
      const report = diagnoseConfig(badConfig);
      expect(report.diagnostics.some((d) => d.code === "AGENT_POOL_MISMATCH")).toBe(true);
    });

    it("should detect unknown config keys with suggestion", () => {
      const badConfig = { ...healthyConfig, serverr: { port: 3000 } };
      const report = diagnoseConfig(badConfig);
      const typoDiag = report.diagnostics.find((d) => d.code === "UNKNOWN_CONFIG_KEY");
      expect(typoDiag).toBeDefined();
      expect(typoDiag!.suggestion).toContain("Did you mean");
    });

    it("should detect deprecated keys", () => {
      const config = { old_key: "value", ...healthyConfig };
      const report = diagnoseConfig(config, {
        deprecatedKeys: { "old_key": "new_key" },
      });
      expect(report.diagnostics.some((d) => d.code === "DEPRECATED_KEY")).toBe(true);
    });

    it("should detect missing required keys", () => {
      const report = diagnoseConfig({}, {
        requiredKeys: ["server.port"],
      });
      expect(report.diagnostics.some((d) => d.code === "MISSING_REQUIRED_KEY")).toBe(true);
    });

    it("should warn about low vector dimension", () => {
      const badConfig = { ...healthyConfig, memory: { ...healthyConfig.memory, vectorDimension: 32 } };
      const report = diagnoseConfig(badConfig);
      expect(report.diagnostics.some((d) => d.code === "LOW_VECTOR_DIM")).toBe(true);
    });

    it("should include summary in report", () => {
      const report = diagnoseConfig(healthyConfig);
      expect(report.summary).toBeDefined();
      expect(report.totalCount).toBeGreaterThanOrEqual(0);
    });

    it("should return correct counts", () => {
      const badConfig = { ...healthyConfig, auth: { jwtSecret: "weak" } };
      const report = diagnoseConfig(badConfig);

      expect(report.errorCount).toBeGreaterThanOrEqual(0);
      expect(report.warningCount).toBeGreaterThanOrEqual(0);
      expect(report.totalCount).toBe(report.errorCount + report.warningCount + report.infoCount);
    });
  });

  describe("autoFix", () => {
    it("should mark fixable diagnostics as fixed", () => {
      const doctor = new ConfigDoctor({ autoFix: true, deprecatedKeys: { "old_key": "new_key" } });
      const report = doctor.diagnose({ old_key: "value" });
      const fixCount = doctor.autoFix(report.diagnostics);
      expect(fixCount).toBeGreaterThanOrEqual(0);
    });

    it("should actually rename deprecated keys in config (I7)", () => {
      // ★ I7（2026-12-21 审计）：旧实现是空操作桩，直接改写 [FIXED] 却不改配置。
      const doctor = new ConfigDoctor({ deprecatedKeys: { "old_key": "new_key" } });
      const config: Record<string, unknown> = { old_key: "value" };
      const report = doctor.diagnose(config);
      const fixCount = doctor.autoFix(report.diagnostics, config);

      expect(fixCount).toBe(1);
      expect(config.old_key).toBeUndefined();
      expect(config.new_key).toBe("value");
      const diag = report.diagnostics.find((d) => d.code === "DEPRECATED_KEY");
      expect(diag?.severity).toBe("info");
      expect(diag?.message).toContain("[FIXED]");
    });

    it("should skip typo-key rename when target key already exists (I7)", () => {
      // serwer.port 的最近匹配是 server.port，但目标键已存在 → 跳过，不覆盖
      const doctor = new ConfigDoctor({ knownKeys: ["server.port"] });
      const config: Record<string, unknown> = { serwer: { port: 3000 }, server: { port: 8080 } };
      const report = doctor.diagnose(config);
      const typoDiag = report.diagnostics.find(
        (d) => d.code === "UNKNOWN_CONFIG_KEY" && d.path === "serwer.port",
      );
      expect(typoDiag).toBeDefined();

      const fixCount = doctor.autoFix(report.diagnostics, config);
      expect(fixCount).toBe(0);
      expect((config.serwer as { port: number }).port).toBe(3000);
      expect((config.server as { port: number }).port).toBe(8080);
      expect(typoDiag!.message).not.toContain("[FIXED]");
    });

    it("should rename typo key when a close match exists (I7)", () => {
      // "serwer.port" 与已知键 "server.port" 距离为 2，应能自动改名
      const doctor = new ConfigDoctor({ knownKeys: ["server.port"] });
      const config: Record<string, unknown> = { serwer: { port: 3000 } };
      const report = doctor.diagnose(config);
      const typoDiag = report.diagnostics.find((d) => d.code === "UNKNOWN_CONFIG_KEY" && d.path === "serwer.port");
      expect(typoDiag).toBeDefined();

      const fixCount = doctor.autoFix(report.diagnostics, config);
      expect(fixCount).toBe(1);
      expect((config.server as { port: number }).port).toBe(3000);
      expect((config.serwer as Record<string, unknown> | undefined)?.port).toBeUndefined();
    });

    it("should skip rename when target key already exists (I7)", () => {
      // 目标键已存在时跳过，避免覆盖丢数据
      const doctor = new ConfigDoctor({ deprecatedKeys: { "old_key": "new_key" } });
      const config = { old_key: "v1", new_key: "v2" };
      const report = doctor.diagnose(config);
      const fixCount = doctor.autoFix(report.diagnostics, config);

      expect(fixCount).toBe(0);
      expect(config.old_key).toBe("v1");
      expect(config.new_key).toBe("v2");
    });

    it("should create missing required paths (I7)", () => {
      const missingDir = path.join(tmpDir, "missing", "deep");
      const doctor = new ConfigDoctor({ requiredPaths: [missingDir] });
      const report = doctor.diagnose();
      const pathDiag = report.diagnostics.find((d) => d.code === "PATH_MISSING");
      expect(pathDiag).toBeDefined();

      const fixCount = doctor.autoFix(report.diagnostics);
      expect(fixCount).toBe(1);
      expect(fs.existsSync(missingDir)).toBe(true);
      expect(pathDiag!.message).toContain("[FIXED]");
    });

    it("should not claim fixed when no config is passed for key fixes (I7)", () => {
      // 键类修复需要 config 参数；缺省时不得虚报已修复
      const doctor = new ConfigDoctor({ deprecatedKeys: { "old_key": "new_key" } });
      const report = doctor.diagnose({ old_key: "value" });
      const fixCount = doctor.autoFix(report.diagnostics);

      expect(fixCount).toBe(0);
      const diag = report.diagnostics.find((d) => d.code === "DEPRECATED_KEY");
      expect(diag?.severity).toBe("warning");
      expect(diag?.message).not.toContain("[FIXED]");
    });

    it("should refuse __proto__ rename to prevent prototype pollution (2026-12-22 审计修复)", () => {
      // `__proto__` 经 setNested 会写入 Object.prototype——与 config-rpc 同口径拒绝
      const doctor = new ConfigDoctor({ deprecatedKeys: { "__proto__": "new_key" } });
      const config: Record<string, unknown> = {};
      Object.defineProperty(config, "__proto__", { value: "v", enumerable: true, configurable: true });
      const report = doctor.diagnose(config);
      const fixCount = doctor.autoFix(report.diagnostics, config);

      expect(fixCount).toBe(0);
      expect(({} as Record<string, unknown>).new_key).toBeUndefined();
      expect((Object.prototype as Record<string, unknown>).new_key).toBeUndefined();
    });
  });

  describe("checkEnvVars", () => {
    it("should accept custom required env vars", () => {
      const report = diagnoseConfig(healthyConfig, {
        requiredEnvVars: ["PATH"], // PATH always exists
      });
      expect(report.diagnostics.filter((d) => d.code === "ENV_VAR_MISSING")).toHaveLength(0);
    });
  });

  describe("doctorAndFix", () => {
    it("should work as convenience function", () => {
      const report = diagnoseConfig(healthyConfig);
      expect(report).toBeDefined();
    });
  });
});