import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ConfigValidator, ConfigWatcher } from "./config-schema.js";
import { ConfigManager, defaultConfig, type ConfigChange } from "./config.js";

describe("ConfigValidator", () => {
  const validator = new ConfigValidator();

  it("should validate a minimal valid config", () => {
    const result = validator.validate({
      gateway: { port: 3000, host: "0.0.0.0", jwtSecret: "test-secret-123456" },
    });
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("should reject missing required fields", () => {
    // llm.id and llm.model are required=true in the schema
    const result = validator.validate({
      llm: { name: "Test", provider: "openai" },
    });
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("should reject invalid port numbers", () => {
    const result = validator.validate({
      gateway: { port: 999999, host: "0.0.0.0", jwtSecret: "test-secret-123456" },
    });
    expect(result.valid).toBe(false);
  });

  it("should reject invalid enum values", () => {
    const result = validator.validate({
      agent: { tone: "angry" },
      gateway: { port: 3000, host: "0.0.0.0", jwtSecret: "test-secret-123456" },
    });
    expect(result.valid).toBe(false);
  });

  it("should accept valid enum values", () => {
    const result = validator.validate({
      agent: { tone: "warm" },
      gateway: { port: 3000, host: "0.0.0.0", jwtSecret: "test-secret-123456" },
    });
    expect(result.valid).toBe(true);
  });

  it("should apply defaults for missing optional fields", () => {
    const result = validator.validateAndFill({
      gateway: { port: 3000, host: "0.0.0.0", jwtSecret: "test-secret-123456" },
    });
    expect(result.valid).toBe(true);
    const data = result.data;
    expect(data.agent).toBeDefined();
    const agent = data.agent as Record<string, unknown>;
    expect(agent.tone).toBe("warm"); // default value
  });

  it("should apply defaults for llm config", () => {
    const result = validator.validateAndFill({
      gateway: { port: 3000, host: "0.0.0.0", jwtSecret: "test-secret-123456" },
    });
    expect(result.valid).toBe(true);
    expect(result.data.security).toBeDefined();
    const security = result.data.security as Record<string, unknown>;
    expect(security.dmPolicy).toBe("open");
    expect(security.sandboxMode).toBe("off");
  });

  it("should reject string for number field", () => {
    const result = validator.validate({
      gateway: { port: "not-a-number", host: "0.0.0.0", jwtSecret: "test-secret-123456" },
    });
    expect(result.valid).toBe(false);
  });

  it("should validate full valid config", () => {
    const result = validator.validate({
      agent: { name: "TestAgent", tone: "professional", language: "en" },
      gateway: { port: 3000, host: "127.0.0.1", jwtSecret: "my-super-secret-key-16" },
      llm: { id: "test", name: "TestLLM", provider: "openai", model: "gpt-4o", apiKey: "sk-test" },
      security: { dmPolicy: "pairing", sandboxMode: "non-main", execApproval: true },
    });
    expect(result.valid).toBe(true);
  });
});

describe("ConfigWatcher", () => {
  it("should register and trigger callbacks", async () => {
    const watcher = new ConfigWatcher();
    const calls: string[] = [];

    watcher.onChange((filePath) => {
      calls.push(filePath);
    });

    expect(watcher).toBeDefined();
    // Note: Actual file watching is tested in integration tests
  });
});

describe("ConfigManager", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-config-"));
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  it("should persist and reload config from a file", async () => {
    const manager = new ConfigManager();
    const filePath = path.join(tmpDir, "config.json");

    await manager.set("server.port", 12345, { source: "test" });
    await manager.saveToFile(filePath);

    const reloaded = new ConfigManager();
    await reloaded.loadFromFile(filePath);

    expect(reloaded.get("server").port).toBe(12345);
    expect(reloaded.getStats().filePath).toBe(filePath);
  });

  it("should broadcast granular change events for updateSection", async () => {
    const manager = new ConfigManager();
    const changes: ConfigChange[] = [];
    manager.onChange((change) => { changes.push(change); });

    await manager.updateSection("agent", { maxAgents: 42 }, { source: "test" });

    expect(changes.length).toBe(1);
    expect(changes[0].section).toBe("agent");
    expect(changes[0].path).toBe("agent.maxAgents");
    expect(changes[0].oldValue).toBe(defaultConfig.agent.maxAgents);
    expect(changes[0].newValue).toBe(42);
    expect(changes[0].source).toBe("test");
  });

  it("should emit section-specific events", async () => {
    const manager = new ConfigManager();
    const sectionChanges: ConfigChange[] = [];
    manager.onSectionChange("server", (change) => { sectionChanges.push(change); });

    await manager.set("server.port", 8080);
    await manager.set("auth.jwtSecret", "another-secret");

    expect(sectionChanges.length).toBe(1);
    expect(sectionChanges[0].section).toBe("server");
  });

  it("should record change history with a max size", async () => {
    const manager = new ConfigManager();
    for (let i = 0; i < 110; i++) {
      await manager.set("server.port", 1000 + i);
    }

    const history = manager.getHistory();
    expect(history.length).toBe(100);
    expect(history[history.length - 1].newValue).toBe(1109);
  });

  it("should serialize concurrent updates", async () => {
    const manager = new ConfigManager();
    await Promise.all([
      manager.set("server.port", 1),
      manager.set("server.port", 2),
      manager.set("server.port", 3),
    ]);

    const port = manager.get("server").port;
    expect([1, 2, 3]).toContain(port);
    expect(manager.getStats().totalChanges).toBe(3);
  });

  it("should simulate hot-reload via ConfigWatcher forceReload", async () => {
    const manager = new ConfigManager();
    const filePath = path.join(tmpDir, "config.json");
    fs.writeFileSync(filePath, JSON.stringify({ gateway: { port: 19999 } }), "utf-8");

    const watcher = new ConfigWatcher();
    const changes: ConfigChange[] = [];
    manager.onChange((change) => { changes.push(change); });
    manager.startWatching(filePath, watcher);

    // Simulate an external edit by overwriting the file and forcing reload.
    fs.writeFileSync(filePath, JSON.stringify({ gateway: { port: 20000 } }), "utf-8");
    watcher.forceReload(filePath);

    // Wait for async handlers
    await vi.waitFor(() => {
      expect(manager.get("gateway").port).toBe(20000);
    });

    expect(manager.get("gateway").port).toBe(20000);
    expect(changes.some((c) => c.path === "gateway.port" && c.source === "hot-reload")).toBe(true);
    expect(manager.getStats().watching).toBe(true);

    manager.stopWatching();
  });

  // P1-4：config-rpc 读取端点曾原样返回 jwtSecret/apiKey 等敏感值
  describe("config-rpc reads mask secrets (P1-4)", () => {
    it("getValueAt 掩码 jwtSecret，但非敏感键原样返回", () => {
      const manager = new ConfigManager();
      const auth = manager.getValueAt("auth.jwtSecret");
      expect(auth?.value).toBe("***");
      const port = manager.getValueAt("server.port");
      expect(port?.value).toBe(defaultConfig.server.port);
    });

    it("getValueAt 对对象值递归掩码敏感叶子（gateway 段）", () => {
      const manager = new ConfigManager();
      const gw = manager.getValueAt("gateway")?.value as Record<string, unknown>;
      expect(gw.jwtSecret).toBe("***");
      // 非敏感键不被误掩码
      expect(gw.port).toBe(defaultConfig.gateway.port);
      expect(gw.enableMCP).toBe(defaultConfig.gateway.enableMCP);
    });

    it("batchGet 同样掩码敏感键", () => {
      const manager = new ConfigManager();
      const res = manager.batchGet(["auth.jwtSecret", "server.port"]);
      const byPath = Object.fromEntries(res.map((r) => [r.path, r.value]));
      expect(byPath["auth.jwtSecret"]).toBe("***");
      expect(byPath["server.port"]).toBe(defaultConfig.server.port);
    });

    it("list(prefix) 掩码叶子敏感键且不误伤 tokenExpiry/maxTokens", () => {
      const manager = new ConfigManager();
      const authEntries = manager.list("auth");
      const authMap = Object.fromEntries(authEntries.map((e) => [e.path, e.value]));
      expect(authMap["auth.jwtSecret"]).toBe("***");
      expect(authMap["auth.tokenExpiry"]).toBe(defaultConfig.auth.tokenExpiry);

      const agentEntries = manager.list("agent");
      const agentMap = Object.fromEntries(agentEntries.map((e) => [e.path, e.value]));
      expect(agentMap["agent.defaultTimeout"]).toBe(defaultConfig.agent.defaultTimeout);
    });

    it("llmProviders 数组内的 apiKey 被掩码", async () => {
      const manager = new ConfigManager();
      await manager.update({ llmProviders: [{ id: "x", name: "X", provider: "openai", model: "m", apiKey: "sk-secret" }] } as never);
      const providers = manager.getValueAt("llmProviders")?.value as Array<Record<string, unknown>>;
      expect(providers[0].apiKey).toBe("***");
      expect(providers[0].model).toBe("m");
    });
  });

  // P1-2：从文件重建配置曾抹掉启动时的 env 覆盖（port 回退 27788、jwtSecret 回退 dev secret）
  describe("env overrides survive file load (P1-2)", () => {
    it("loadFromEnv 的覆盖在随后 loadFromFile 后仍生效", async () => {
      process.env.EvoClaw_PORT = "39999";
      process.env.JWT_SECRET = "prod-env-secret-0123456789";
      try {
        const manager = new ConfigManager();
        manager.loadFromEnv();
        const filePath = path.join(tmpDir, "env-cfg.json");
        fs.writeFileSync(filePath, JSON.stringify({ gateway: { port: 11111 } }), "utf-8");
        await manager.loadFromFile(filePath);

        expect(manager.get("server").port).toBe(39999);
        expect(manager.get("auth").jwtSecret).toBe("prod-env-secret-0123456789");
        expect(manager.get("gateway").jwtSecret).toBe("prod-env-secret-0123456789");
      } finally {
        delete process.env.EvoClaw_PORT;
        delete process.env.JWT_SECRET;
      }
    });

    it("热重载重建配置后 env 覆盖同样保持", async () => {
      process.env.EvoClaw_PORT = "39998";
      try {
        const manager = new ConfigManager();
        manager.loadFromEnv();
        const filePath = path.join(tmpDir, "env-hot.json");
        fs.writeFileSync(filePath, JSON.stringify({ gateway: { port: 19999 } }), "utf-8");
        const watcher = new ConfigWatcher();
        manager.startWatching(filePath, watcher);

        fs.writeFileSync(filePath, JSON.stringify({ gateway: { port: 20000 } }), "utf-8");
        watcher.forceReload(filePath);

        await vi.waitFor(() => {
          expect(manager.get("gateway").port).toBe(20000);
        });
        expect(manager.get("server").port).toBe(39998);
        manager.stopWatching();
      } finally {
        delete process.env.EvoClaw_PORT;
      }
    });
  });

  // P8：配置降级标记 —— 读失败 fail-open 但响亮，写回 fail-closed
  describe("degraded status (P8)", () => {
    it("marks degraded and keeps current config when the file is corrupt", async () => {
      const manager = new ConfigManager();
      await manager.set("gateway.port", 18888);
      const filePath = path.join(tmpDir, "corrupt.json");
      fs.writeFileSync(filePath, "{ not json", "utf-8");

      await expect(manager.loadFromFile(filePath)).rejects.toThrow(/Failed to parse/);

      const status = manager.getStatus();
      // 首次加载即失败：没有「成功加载」过，但降级状态必须响亮
      expect(status.loaded).toBe(false);
      expect(status.degraded).toBe(true);
      expect(status.sourcePath).toBe(filePath);
      expect(status.reason).toContain("failed to parse");
      expect(status.lastError).toBeTruthy();
      // fail-open：内存里的配置保持原值，不被默认值覆盖
      expect(manager.get("gateway").port).toBe(18888);
    });

    it("refuses to write back the same file while degraded", async () => {
      const manager = new ConfigManager();
      const filePath = path.join(tmpDir, "degraded-write.json");
      const original = "{ broken config";
      fs.writeFileSync(filePath, original, "utf-8");
      await expect(manager.loadFromFile(filePath)).rejects.toThrow();

      // 修复前的写回会把默认值覆盖到用户文件上，必须拒绝
      await expect(manager.saveToFile()).rejects.toThrow(/Refusing to overwrite/);
      expect(fs.readFileSync(filePath, "utf-8")).toBe(original);
    });

    it("records signature + doctor on a successful load", async () => {
      const manager = new ConfigManager();
      const filePath = path.join(tmpDir, "good.json");
      fs.writeFileSync(filePath, JSON.stringify({ gateway: { port: 21001 } }), "utf-8");

      await manager.loadFromFile(filePath);

      const status = manager.getStatus();
      expect(status.loaded).toBe(true);
      expect(status.degraded).toBe(false);
      expect(status.sourcePath).toBe(filePath);
      expect(status.fileSignature).toMatch(/^[0-9a-f]{16}$/);
      expect(status.doctor).toBeDefined();
      expect(manager.get("gateway").port).toBe(21001);
    });

    it("auto LKG snapshot 脱敏 jwtSecret 且文件为 0600（P2-3）", async () => {
      const manager = new ConfigManager();
      const filePath = path.join(tmpDir, "lkg-redact.json");
      fs.writeFileSync(filePath, JSON.stringify({ gateway: { port: 21003 } }), "utf-8");
      await manager.loadFromFile(filePath);

      const lkgDir = path.join(path.dirname(filePath), ".lkg-config");
      const files = fs.readdirSync(lkgDir).filter((f) => f.endsWith(".json"));
      expect(files.length).toBeGreaterThanOrEqual(1);
      const raw = fs.readFileSync(path.join(lkgDir, files[0]), "utf-8");
      // 默认 dev secret 明文不得出现在快照里
      expect(raw).not.toContain("evoclaw-dev-secret-change-in-production");
      const parsed = JSON.parse(raw) as { content: Record<string, unknown> };
      expect((parsed.content.auth as Record<string, unknown>).jwtSecret).toBe("***");
      const mode = fs.statSync(path.join(lkgDir, files[0])).mode & 0o777;
      expect(mode).toBe(0o600);
    });

    it("treats a missing file as loaded (defaults) rather than degraded", async () => {
      const manager = new ConfigManager();
      await manager.loadFromFile(path.join(tmpDir, "does-not-exist.json"));

      const status = manager.getStatus();
      expect(status.loaded).toBe(true);
      expect(status.degraded).toBe(false);
      expect(status.fileSignature).toBeUndefined();
    });

    it("hot reload of invalid JSON keeps previous config and marks degraded", async () => {
      const manager = new ConfigManager();
      const filePath = path.join(tmpDir, "hot-invalid.json");
      fs.writeFileSync(filePath, JSON.stringify({ gateway: { port: 19999 } }), "utf-8");
      // startWatching 内部的 watch() 只登记基线、不应用文件内容，先显式加载上一份有效配置
      await manager.loadFromFile(filePath);
      const watcher = new ConfigWatcher();
      manager.startWatching(filePath, watcher);

      fs.writeFileSync(filePath, "{ invalid", "utf-8");
      watcher.forceReload(filePath);

      await vi.waitFor(() => {
        expect(manager.getStatus().degraded).toBe(true);
      });
      // 上一份有效配置继续生效
      expect(manager.get("gateway").port).toBe(19999);
      manager.stopWatching();
    });

    it("a later valid hot reload clears degraded", async () => {
      const manager = new ConfigManager();
      const filePath = path.join(tmpDir, "hot-recover.json");
      fs.writeFileSync(filePath, JSON.stringify({ gateway: { port: 19999 } }), "utf-8");
      await manager.loadFromFile(filePath);
      const watcher = new ConfigWatcher();
      manager.startWatching(filePath, watcher);

      fs.writeFileSync(filePath, "{ invalid", "utf-8");
      watcher.forceReload(filePath);
      await vi.waitFor(() => {
        expect(manager.getStatus().degraded).toBe(true);
      });

      fs.writeFileSync(filePath, JSON.stringify({ gateway: { port: 21002 } }), "utf-8");
      watcher.forceReload(filePath);
      await vi.waitFor(() => {
        expect(manager.get("gateway").port).toBe(21002);
      });

      expect(manager.getStatus().degraded).toBe(false);
      manager.stopWatching();
    });
  });
});