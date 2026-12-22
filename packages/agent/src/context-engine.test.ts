import { describe, it, expect, beforeEach, vi } from "vitest";
import { ContextEngine } from "./context-engine";
import * as fs from "fs";
import * as crypto from "crypto";

vi.mock("fs", () => ({
  existsSync: vi.fn().mockReturnValue(false),
  readFileSync: vi.fn(),
  mkdirSync: vi.fn(),
}));

describe("ContextEngine", () => {
  let engine: ContextEngine;

  beforeEach(() => {
    vi.clearAllMocks();
    engine = new ContextEngine({
      workspacePath: "/tmp/test-workspace",
      maxContextTokens: 60000,
      reserveTokens: 4000,
      promptMode: "full",
    });
  });

  const makeInput = (overrides?: Partial<import("./context-engine").ContextAssemblyInput>) => ({
    conversationHistory: [],
    systemPrompt: "You are a helpful assistant.",
    ...overrides,
  });

  it("buildFrozenPrefix returns cached result when content unchanged", () => {
    const input = makeInput();
    const first = engine.buildFrozenPrefix(input);
    const second = engine.buildFrozenPrefix(input);
    expect(first.hash).toBe(second.hash);
    expect(first).toBe(second);
  });

  it("buildFrozenPrefix rebuilds when content changes after invalidateFrozen", () => {
    const input1 = makeInput({ systemPrompt: "System A" });
    const first = engine.buildFrozenPrefix(input1);
    engine.invalidateFrozen();
    const input2 = makeInput({ systemPrompt: "System B" });
    const second = engine.buildFrozenPrefix(input2);
    expect(first.hash).not.toBe(second.hash);
    expect(first.content).not.toBe(second.content);
  });

  it("buildEphemeralSuffix includes timezone and platform hint", () => {
    const engineWithHints = new ContextEngine({
      workspacePath: "/tmp/test-workspace",
      timezone: "Asia/Singapore",
      timeFormat: "24",
      platformHint: "linux",
    });
    const input = makeInput();
    const suffix = engineWithHints.buildEphemeralSuffix(input);
    expect(suffix).toContain("Asia/Singapore");
    expect(suffix).toContain("24h format");
    expect(suffix).toContain("Platform: linux");
  });

  it("assembleContext returns LayeredContextResult with frozenHash", () => {
    const input = makeInput();
    const result = engine.assembleContext(input);
    expect(result.frozenHash).toBeDefined();
    expect(typeof result.frozenHash).toBe("string");
    expect(result.frozenHash.length).toBe(64);
    expect(result.frozenContent).toBeDefined();
    expect(result.ephemeralContent).toBeDefined();
  });

  it("cache control annotations are present", () => {
    const input = makeInput();
    const result = engine.assembleContext(input);
    expect(result.cacheControlAnnotations).toBeDefined();
    expect(result.cacheControlAnnotations.length).toBeGreaterThan(0);
    expect(result.cacheControlAnnotations[0].role).toBe("system");
    expect(result.cacheControlAnnotations[0].cache_control).toBeDefined();
    expect(result.cacheControlAnnotations[0].cache_control.type).toBe("ephemeral");
  });

  it("getFrozenHash returns null initially, then returns hash after build", () => {
    expect(engine.getFrozenHash()).toBeNull();
    const input = makeInput();
    engine.buildFrozenPrefix(input);
    const hash = engine.getFrozenHash();
    expect(hash).not.toBeNull();
    expect(typeof hash).toBe("string");
    expect(hash!.length).toBe(64);
  });

  it("assembleContext still works without using new methods directly", () => {
    const input = makeInput({
      conversationHistory: [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi there!" },
      ],
      systemPrompt: "You are helpful.",
    });
    const result = engine.assembleContext(input);
    expect(result.messages.length).toBeGreaterThanOrEqual(2);
    expect(result.tokenEstimate).toBeGreaterThan(0);
    expect(result.truncated).toBe(false);
    expect(result.warnings).toBeDefined();
    expect(result.loadedBootstrapFiles).toBeDefined();
  });

  it("容量警告使用生效窗口而非 config 默认值（2026-12-22 审计修复）", () => {
    // 1M 窗口模型：占用 ~2k tokens（远超 config 默认 128k 的 80%，
    // 但远低于 1M 的 80%）。修复前用 config.maxContextTokens 计算，
    // 会误报「999% of limit」；修复后用 effectiveMaxTokens，不告警。
    const bigWindowEngine = new ContextEngine({
      workspacePath: "/tmp/test-workspace",
      maxContextTokens: 1000,
      reserveTokens: 0,
      promptMode: "full",
    });
    const filler = "字".repeat(2000); // ~2000 tokens（CJK 约 1 token/字）
    const input = makeInput({
      systemPrompt: "You are a helpful assistant.",
      conversationHistory: [{ role: "user", content: filler }],
      maxContextTokens: 1_000_000,
    });
    const result = bigWindowEngine.assembleContext(input);
    expect(result.warnings.some((w) => w.includes("of limit"))).toBe(false);

    // 不传窗口覆盖时回退 config 值——同一占用应告警（对照，证明窗口生效）
    const fallbackInput = makeInput({
      systemPrompt: "You are a helpful assistant.",
      conversationHistory: [{ role: "user", content: filler }],
    });
    const fallbackResult = bigWindowEngine.assembleContext(fallbackInput);
    expect(fallbackResult.warnings.some((w) => w.includes("of limit"))).toBe(true);
  });

  it("assembleContext 回填 loadedBootstrapFiles 为本轮实际加载的 bootstrap 文件（2026-12-21 审计修复）", () => {
    // fs 已整体 mock：让 existsSync 命中、readFileSync 返回内容，
    // 验证结果元信息不再是恒为空数组的死字段。
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue("# Bootstrap content\n");
    const engineWithBootstrap = new ContextEngine({
      workspacePath: "/tmp/test-workspace",
      bootstrapFiles: ["AGENTS.md", "MISSING.md"],
    });
    // MISSING.md 的 readFileSync 抛错 → 跳过但不中断，AGENTS.md 正常加载
    vi.mocked(fs.readFileSync).mockImplementation((filePath: unknown) => {
      if (String(filePath).endsWith("MISSING.md")) {
        throw new Error("ENOENT");
      }
      return "# Bootstrap content\n";
    });

    const result = engineWithBootstrap.assembleContext(makeInput());
    expect(result.loadedBootstrapFiles).toEqual(["AGENTS.md"]);
  });

  it("token estimation still works", () => {
    expect(engine.estimateTokens("")).toBe(0);
    expect(engine.estimateTokens("hello")).toBe(2);
    expect(engine.estimateTokens("a".repeat(100))).toBe(25);
    expect(engine.estimateTokens("This is a test sentence.")).toBe(6);
  });

  it("buildEphemeralSuffix 不含 currentTask（P0-4：避免与 user 消息重复）", () => {
    const engineWithHints = new ContextEngine({
      workspacePath: "/tmp/test-workspace",
      timezone: "UTC",
    });
    const input = makeInput({ currentTask: "Fix the login bug" });
    const suffix = engineWithHints.buildEphemeralSuffix(input);
    expect(suffix).not.toContain("Fix the login bug");
    expect(suffix).not.toContain("Current task:");
  });

  it("buildEphemeralSuffix returns empty string when no hints configured", () => {
    const bareEngine = new ContextEngine({
      workspacePath: "/tmp/test-workspace",
    });
    const input = makeInput();
    const suffix = bareEngine.buildEphemeralSuffix(input);
    expect(suffix).toBe("");
  });

  it("assembleContext truncates history when context limit is exceeded", () => {
    const smallEngine = new ContextEngine({
      workspacePath: "/tmp/test-workspace",
      maxContextTokens: 100,
      reserveTokens: 10,
    });
    const longHistory = Array.from({ length: 50 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: "This is a somewhat long message that takes up tokens. ".repeat(10),
    }));
    const input = makeInput({
      conversationHistory: longHistory,
      systemPrompt: "You are helpful.",
    });
    const result = smallEngine.assembleContext(input);
    expect(result.truncated).toBe(true);
    expect(result.messages.length).toBeLessThan(longHistory.length + 1);
  });

  it("needsCompaction returns true when context is large", () => {
    const smallEngine = new ContextEngine({
      workspacePath: "/tmp/test-workspace",
      maxContextTokens: 100,
    });
    const history = Array.from({ length: 20 }, (_, i) => ({
      role: "user" as const,
      content: "This is a message that adds to the token count significantly. ".repeat(5),
    }));
    expect(smallEngine.needsCompaction(history, "system prompt")).toBe(true);
  });

  it("needsCompaction returns false when context is small", () => {
    const history = [{ role: "user", content: "Hi" }];
    expect(engine.needsCompaction(history, "system")).toBe(false);
  });

  it("getAvailableTokens returns correct remaining tokens", () => {
    const available = engine.getAvailableTokens("short text");
    expect(available).toBeGreaterThan(0);
    expect(available).toBeLessThan(engine.getConfig().maxContextTokens);
  });

  it("updateConfig changes configuration", () => {
    engine.updateConfig({ maxContextTokens: 100000 });
    expect(engine.getConfig().maxContextTokens).toBe(100000);
  });

  it("estimateMessagesTokens accounts for role overhead", () => {
    const messages = [
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi" },
    ];
    const tokens = engine.estimateMessagesTokens(messages);
    const rawTokens = engine.estimateTokens("Hello") + engine.estimateTokens("Hi");
    expect(tokens).toBe(rawTokens + 8);
  });

  it("P0-4: buildFrozenPrefix 不含 bootstrap 文件重复（systemPrompt 已含 bootstrap）", () => {
    // systemPrompt 模拟 buildSystemPrompt 的输出——已包含 bootstrap 内容
    const systemPromptWithBootstrap = "You are helpful.\n\n## Your Identity\n\nI am EvoClaw.";
    const input = makeInput({ systemPrompt: systemPromptWithBootstrap });
    const frozen = engine.buildFrozenPrefix(input);
    // bootstrap 内容不应重复出现——"## Your Identity" 只应出现一次
    const identityCount = (frozen.content.match(/## Your Identity/g) || []).length;
    expect(identityCount).toBe(1);
  });

  it("P0-4: buildFrozenPrefix 使用 skillsContext 原样拼接（不添加额外标题）", () => {
    const stableCapabilities = "## Available Capabilities\n\n### Tools\nweb_search\n\n### Skills\nskill_list";
    const input = makeInput({ systemPrompt: "You are helpful.", skillsContext: stableCapabilities });
    const frozen = engine.buildFrozenPrefix(input);
    // stableCapabilities 应原样出现在 frozen content 中
    expect(frozen.content).toContain(stableCapabilities);
    // 不应添加 "## Available Skills" 标题（stableCapabilities 自带标题）
    expect(frozen.content).not.toContain("## Available Skills\n\n## Available Capabilities");
  });

  it("P0-4: assembleContext 的 system 消息 = frozen + ephemeral（与 fallback 路径一致）", () => {
    const engineWithHints = new ContextEngine({
      workspacePath: "/tmp/test-workspace",
      timezone: "Asia/Shanghai",
      platformHint: "linux",
    });
    const stableCapabilities = "## Available Capabilities\n\n### Tools\nweb_search";
    const input = makeInput({
      systemPrompt: "You are helpful.",
      skillsContext: stableCapabilities,
    });
    const result = engineWithHints.assembleContext(input);
    const systemMsg = result.messages[0];
    expect(systemMsg.role).toBe("system");
    // system 消息应包含 frozen 内容 + ephemeral 后缀
    expect(systemMsg.content).toContain("You are helpful.");
    expect(systemMsg.content).toContain(stableCapabilities);
    expect(systemMsg.content).toContain("Current timezone: Asia/Shanghai");
    expect(systemMsg.content).toContain("Platform: linux");
  });
});
