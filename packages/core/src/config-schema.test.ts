import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// Re-export test - validate config schema types are importable
describe("ConfigSchema types", () => {
  it("should export CONFIG_SCHEMA", async () => {
    const mod = await import("./config-schema.js");
    expect(mod.CONFIG_SCHEMA).toBeDefined();
    expect(mod.CONFIG_SCHEMA.gateway).toBeDefined();
    expect(mod.CONFIG_SCHEMA.agent).toBeDefined();
    expect(mod.CONFIG_SCHEMA.llm).toBeDefined();
    expect(mod.CONFIG_SCHEMA.security).toBeDefined();
  });

  it("should export ConfigValidator class", async () => {
    const mod = await import("./config-schema.js");
    expect(mod.ConfigValidator).toBeDefined();
    const validator = new mod.ConfigValidator();
    expect(typeof validator.validate).toBe("function");
    expect(typeof validator.validateAndFill).toBe("function");
  });

  it("should export ConfigWatcher class", async () => {
    const mod = await import("./config-schema.js");
    expect(mod.ConfigWatcher).toBeDefined();
    const watcher = new mod.ConfigWatcher();
    expect(typeof watcher.watch).toBe("function");
    expect(typeof watcher.onChange).toBe("function");
    expect(typeof watcher.stopAll).toBe("function");
  });

  it("should export ValidationError", async () => {
    const mod = await import("./config-schema.js");
    expect(mod.ValidationError).toBeDefined();
  });
});

// P0-1：热重载路径对 config.json 的 strict 校验曾 100% 拒绝含 server/auth/other
// 等非 schema 顶层键的生产配置，导致 markDegraded + 热重载永不生效。
describe("ConfigValidator.loadFromFile — 生产 config.json 热重载（P0-1）", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-cfg-schema-"));

  afterEach(() => {
    for (const f of fs.readdirSync(tmpDir)) {
      fs.rmSync(path.join(tmpDir, f), { force: true });
    }
  });

  const write = (name: string, obj: unknown): string => {
    const p = path.join(tmpDir, name);
    fs.writeFileSync(p, JSON.stringify(obj), "utf-8");
    return p;
  };

  it("接受含 server/other 等非 schema 顶层键的生产配置（不再整份拒绝）", async () => {
    const { ConfigValidator } = await import("./config-schema.js");
    // 与仓库根真实 config.json 同形：security + other + server
    const p = write("prod.json", {
      security: { securityLevel: "risky" },
      other: { mySetting: 42 },
      server: { port: 27788 },
    });
    const result = ConfigValidator.loadFromFile(p);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    // schema 段补齐默认值，非 schema 段原样保留
    expect((result.data.security as Record<string, unknown>).securityLevel).toBe("risky");
    expect((result.data.other as Record<string, unknown>).mySetting).toBe(42);
  });

  it("schema 段内的未知键仍按 strict 拦截（拼写错误不静默放过）", async () => {
    const { ConfigValidator } = await import("./config-schema.js");
    const p = write("typo-section.json", { gateway: { prot: 3000 } });
    const result = ConfigValidator.loadFromFile(p);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("config.gateway.prot"))).toBe(true);
  });

  it("schema 顶层段名拼写错误（gatewy）仍判非法，保留 typo 检测", async () => {
    const { ConfigValidator } = await import("./config-schema.js");
    const p = write("typo-top.json", { gatewy: { port: 1 } });
    const result = ConfigValidator.loadFromFile(p);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("config.gatewy"))).toBe(true);
  });

  it("非 schema 顶层键（server/auth/other）无论拼写都放行，不误杀生产配置", async () => {
    const { ConfigValidator } = await import("./config-schema.js");
    const p = write("non-schema-keys.json", { server: { port: 1 }, auth: { tokenExpiry: "1h" }, other: { x: 1 } });
    const result = ConfigValidator.loadFromFile(p);
    expect(result.valid).toBe(true);
  });
});
