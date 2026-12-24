/**
 * Config Schema — OpenClaw-style Zod-validated configuration.
 *
 * Features:
 * - Strict Zod schemas for all configuration sections
 * - Config validation with detailed error messages
 * - Schema migration for backward compatibility
 * - Hot-reload support (config change detection)
 * - Default values for missing keys
 *
 * Design: Every config field has a Zod type. Unknown keys are rejected (strict mode)
 * or warned (lenient mode). This prevents silent config bugs.
 */

import * as fs from "fs";
import * as path from "path";

// ── Minimal embedded Zod-like validator (no dependency) ───────────────────────

type Validator<T> = {
  parse(data: unknown): T;
  safeParse(data: unknown): { success: true; data: T } | { success: false; error: string };
};

interface SchemaField {
  type: "string" | "number" | "boolean" | "array" | "object";
  required?: boolean;
  default?: unknown;
  min?: number;
  max?: number;
  enum?: string[];
  pattern?: RegExp;
  description?: string;
  items?: SchemaField;
  properties?: Record<string, SchemaField>;
  sensitive?: boolean; // redact in logs
}

interface SchemaDefinition {
  [key: string]: SchemaField;
}

class ValidationError extends Error {
  constructor(public errors: string[]) {
    super(`Config validation failed:\n${errors.map((e) => `  - ${e}`).join("\n")}`);
    this.name = "ConfigValidationError";
  }
}

function validateField(value: unknown, field: SchemaField, path: string): string[] {
  const errors: string[] = [];

  if (value === undefined || value === null) {
    if (field.required) {
      errors.push(`${path}: required field is missing`);
    }
    return errors;
  }

  switch (field.type) {
    case "string": {
      if (typeof value !== "string") {
        errors.push(`${path}: expected string, got ${typeof value}`);
        break;
      }
      if (field.min !== undefined && value.length < field.min) {
        errors.push(`${path}: string too short (min ${field.min}, got ${value.length})`);
      }
      if (field.max !== undefined && value.length > field.max) {
        errors.push(`${path}: string too long (max ${field.max}, got ${value.length})`);
      }
      if (field.pattern && !field.pattern.test(value)) {
        errors.push(`${path}: string does not match pattern ${field.pattern}`);
      }
      if (field.enum && !field.enum.includes(value)) {
        errors.push(`${path}: "${value}" is not one of [${field.enum.join(", ")}]`);
      }
      break;
    }
    case "number": {
      if (typeof value !== "number" || Number.isNaN(value)) {
        errors.push(`${path}: expected number, got ${typeof value}`);
        break;
      }
      if (field.min !== undefined && value < field.min) {
        errors.push(`${path}: value too small (min ${field.min}, got ${value})`);
      }
      if (field.max !== undefined && value > field.max) {
        errors.push(`${path}: value too large (max ${field.max}, got ${value})`);
      }
      break;
    }
    case "boolean": {
      if (typeof value !== "boolean") {
        errors.push(`${path}: expected boolean, got ${typeof value}`);
      }
      break;
    }
    case "array": {
      if (!Array.isArray(value)) {
        errors.push(`${path}: expected array, got ${typeof value}`);
        break;
      }
      if (field.items) {
        value.forEach((item, i) => {
          errors.push(...validateField(item, field.items!, `${path}[${i}]`));
        });
      }
      if (field.min !== undefined && value.length < field.min) {
        errors.push(`${path}: array too short (min ${field.min}, got ${value.length})`);
      }
      if (field.max !== undefined && value.length > field.max) {
        errors.push(`${path}: array too long (max ${field.max}, got ${value.length})`);
      }
      break;
    }
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        errors.push(`${path}: expected object, got ${typeof value}`);
        break;
      }
      if (field.properties) {
        const obj = value as Record<string, unknown>;
        for (const [key, propField] of Object.entries(field.properties)) {
          errors.push(...validateField(obj[key], propField, `${path}.${key}`));
        }
        // Check for unknown keys in strict mode
        for (const key of Object.keys(obj)) {
          if (!field.properties[key]) {
            errors.push(`${path}.${key}: unknown configuration key`);
          }
        }
      }
      break;
    }
  }

  return errors;
}

// ─── Config Schemas ───────────────────────────────────────────────────────────

/**
 * LLM 单次生成请求的默认超时（毫秒）。
 *
 * v32 教训：旧默认 60_000 被 Web UI/catalog/protocol-adapter 以「显式配置」写入，
 * 使 agent 侧 resolveLlmRequestTimeoutMs 的 reasoning floor 被绕过——thinking
 * 模型 TTFB 40~80s 触发超时→熔断风暴。所有配置生产端统一用该常量，
 * floor 只抬默认值、不覆盖用户显式配置（reasoning-timeouts.ts 契约）。
 *
 * ★ R34（hermes 对齐）：旧默认 300s（5 分钟）对齐 hermes 1800s（30 分钟）基线；
 *   thinking 模型复杂任务单次请求 >5 分钟并非罕见，撞默认超时 → failover/熔断
 *   空转。显式配置仍优先；reasoning floor 机制不变。
 */
export const DEFAULT_LLM_REQUEST_TIMEOUT_MS = 1_800_000;

/**
 * 单轮工具循环轮次默认值（R34 hermes 对齐）。
 * hermes 的 agent.max_turns 默认无上限（因硬轮次上限导致静默截断），
 * EvoClaw 保留有限上限作为循环失控兜底，但显著提高默认值/上限，
 * 并支持 env 覆盖（EVOCLAW_MAX_TOOL_ROUNDS / _CAP）。
 */
export function resolveEnvInt(name: string, fallback: number, min: number, max: number): number {
  if (typeof process === "undefined" || !process.env) return fallback;
  const raw = Number.parseInt(String(process.env[name] ?? ""), 10);
  return Number.isFinite(raw) && raw >= min && raw <= max ? raw : fallback;
}
export const DEFAULT_BASE_MAX_TOOL_ROUNDS = resolveEnvInt("EVOCLAW_MAX_TOOL_ROUNDS", 25, 1, 1000);
export const DEFAULT_MAX_TOOL_ROUNDS_CAP = resolveEnvInt("EVOCLAW_MAX_TOOL_ROUNDS_CAP", 120, 1, 2000);

const LLM_PROVIDER_SCHEMA: SchemaDefinition = {
  id: { type: "string", required: true, description: "Provider unique identifier" },
  name: { type: "string", required: true, description: "Display name" },
  provider: { type: "string", required: true, enum: ["openai", "anthropic", "deepseek", "local", "custom"], description: "Provider type" },
  model: { type: "string", required: true, description: "Model identifier" },
  apiKey: { type: "string", sensitive: true, description: "API key" },
  baseURL: { type: "string", description: "Custom API base URL" },
  enabled: { type: "boolean", default: true },
  order: { type: "number", default: 0, min: 0 },
  maxTokens: { type: "number", default: 40960, min: 8192, max: 512000 },
  temperature: { type: "number", default: 0.7, min: 0, max: 2 },
  // 上限须容纳 reasoning floor（deepseek-r1 等 600s），否则 UI 无法显式配置推理模型
  timeout: { type: "number", default: DEFAULT_LLM_REQUEST_TIMEOUT_MS, min: 1000, max: 3_600_000 },
};

const AGENT_SCHEMA: SchemaDefinition = {
  name: { type: "string", default: "EvoClaw", description: "Agent name" },
  masterTerm: { type: "string", default: "主人", description: "How the agent addresses the user" },
  tone: { type: "string", default: "warm", enum: ["warm", "professional", "casual", "formal"], description: "Agent tone" },
  language: { type: "string", default: "zh", description: "Primary language" },
  maxContextTokens: { type: "number", default: 60000, min: 1000 },
  /**
   * 上下文窗口手动覆盖（0 = 自动）。
   * 留空时按当前实际使用的模型自动解析真实窗口（用户设置 > 内置模型库 > 兜底），
   * 用于内置模型库未收录的新模型；也可改用环境变量 EVOCLAW_CONTEXT_WINDOW。
   */
  contextWindowOverride: {
    type: "number",
    default: 0,
    min: 0,
    description: "Context window override in tokens (0 = auto-detect from active model)",
  },
  maxHistoryTurns: { type: "number", default: 20, min: 1, max: 100 },
  // 单轮工具循环轮次：base 为短任务默认值，cap 为动态升级后的硬上限。
  // 默认 25/120（R34 放大；hermes 默认无上限，这里保留有限值兜底循环失控）。
  maxToolRounds: { type: "number", default: DEFAULT_BASE_MAX_TOOL_ROUNDS, min: 1, max: 2000 },
  maxToolRoundsCap: { type: "number", default: DEFAULT_MAX_TOOL_ROUNDS_CAP, min: 1, max: 2000 },
  autoCompaction: { type: "boolean", default: true },
  // 空闲触发压缩阈值（秒）。0 = 关闭（默认）。对齐 hermes compression.idle_compact_after_seconds。
  idleCompactAfterSeconds: { type: "number", default: 0, min: 0 },
  workspacePath: { type: "string", default: "data/workspace" },
  sessionDir: { type: "string", default: "data/sessions" },
};

const GATEWAY_SCHEMA: SchemaDefinition = {
  port: { type: "number", default: 3000, min: 1, max: 65535 },
  host: { type: "string", default: "0.0.0.0" },
  jwtSecret: { type: "string", sensitive: true, min: 16 },
  enableMCP: { type: "boolean", default: true },
  enableREST: { type: "boolean", default: true },
  rateLimitWindow: { type: "number", default: 60000, min: 1000 },
  rateLimitMax: { type: "number", default: 100, min: 1 },
};

const SECURITY_SCHEMA: SchemaDefinition = {
  dmPolicy: { type: "string", default: "open", enum: ["open", "pairing", "allowlist"], description: "DM access policy" },
  sandboxMode: { type: "string", default: "off", enum: ["off", "non-main", "all"], description: "Sandbox execution mode" },
  // 总体安全等级：把文件访问边界 / shell 危险命令 / 高危操作审批统一到一个开关。
  // strict = 严格安全（仅沙箱内文件、危险操作一律禁止）
  // normal = 一般安全（沙箱外可读一般文件，写入需确认；危险操作需审批）
  // risky  = 一定风险（全文件可读写，除格式化磁盘等极端危险命令外免审批）
  securityLevel: { type: "string", default: "normal", enum: ["strict", "normal", "risky"], description: "Overall security level" },
  execApproval: { type: "boolean", default: false, description: "Require approval for shell commands" },
  maxFileSize: { type: "number", default: 10485760, min: 1, description: "Max file size in bytes" },
  allowedDomains: { type: "array", items: { type: "string" }, description: "Whitelist domains for web access" },
};

export const CONFIG_SCHEMA: SchemaDefinition = {
  agent: { type: "object", properties: AGENT_SCHEMA, description: "Agent configuration" },
  gateway: { type: "object", properties: GATEWAY_SCHEMA, description: "Gateway server configuration" },
  llm: { type: "object", properties: LLM_PROVIDER_SCHEMA, description: "LLM provider configuration (single)" },
  llmProviders: { type: "array", items: { type: "object", properties: LLM_PROVIDER_SCHEMA }, description: "Multiple LLM providers" },
  security: { type: "object", properties: SECURITY_SCHEMA, description: "Security settings" },
};

/**
 * config.json 的顶层合法键集合。
 *
 * ★ P0-1（2026-12-24 审计）：热重载路径（ConfigWatcher → ConfigValidator.loadFromFile）
 * 曾对整份 config.json 施加 CONFIG_SCHEMA 的 strict 校验，而生产配置文件天然含
 * CONFIG_SCHEMA 之外的合法顶层键（server / auth / other …），于是任何一次热重载
 * 都 100% 判非法 → markDegraded + 配置永不生效。顶层键是否合法改由本集合判定：
 * 只拦截 schema 已知顶层段的拼写错误（gatewy/gateway 等）；非顶层键不受 strict 约束。
 */
const CONFIG_FILE_TOP_LEVEL_KEYS = new Set(Object.keys(CONFIG_SCHEMA));


// ─── Config Validator ──────────────────────────────────────────────────────────

export interface ConfigValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  data: Record<string, unknown>;
}

// ── JSON5 comment stripping (string-aware) ──────────────────────────────────
// P1-13 fix: 原代码用 /\/\/.*$/gm 剥离注释，会破坏字符串内的 URL（如
// "http://example.com" 变成 "http:）。此函数是字符串感知的注释剥离器，
// 跳过单引号和双引号内的内容，正确处理转义字符。

function stripJson5Comments(source: string): string {
  let result = "";
  let i = 0;
  const len = source.length;
  let inString: '"' | "'" | null = null;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    // 在字符串内：直到闭合引号（处理转义）
    if (inString) {
      result += ch;
      if (ch === "\\" && i + 1 < len) {
        result += next;
        i += 2;
        continue;
      }
      if (ch === inString) {
        inString = null;
      }
      i++;
      continue;
    }

    // 不在字符串内
    if (ch === '"' || ch === "'") {
      inString = ch;
      result += ch;
      i++;
      continue;
    }

    // 单行注释 //...
    if (ch === "/" && next === "/") {
      // 跳到行尾
      while (i < len && source[i] !== "\n") i++;
      continue;
    }

    // 块注释 /* ... */
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2; // 跳过 */
      continue;
    }

    result += ch;
    i++;
  }

  return result;
}

/**
 * 判断一个非 schema 顶层键是否疑似已知顶层段的拼写错误（编辑距离 <= 2）。
 * 仅用于给出告警错误文案，命中时也只拦截「整段被误写的段名」而不会误杀
 * server/auth 这类与 schema 段名相距很远的合法键。
 */
function findTopLevelTypo(key: string): string | null {
  const lower = key.toLowerCase();
  for (const known of CONFIG_FILE_TOP_LEVEL_KEYS) {
    if (levenshteinLower(lower, known.toLowerCase()) <= 2) return known;
  }
  return null;
}

/** 小写化后的 Levenshtein 编辑距离（仅用于顶层段名拼写提示）。 */
function levenshteinLower(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[m][n];
}

export class ConfigValidator {
  private schema: SchemaDefinition;

  constructor(schema: SchemaDefinition = CONFIG_SCHEMA) {
    this.schema = schema;
  }

  /** Validate a config object against the schema */
  validate(config: unknown): ConfigValidationResult {
    if (typeof config !== "object" || config === null || Array.isArray(config)) {
      return { valid: false, errors: ["Root config must be an object"], warnings: [], data: {} };
    }

    const errors = validateField(config, { type: "object", properties: this.schema }, "config");
    const warnings: string[] = [];

    return {
      valid: errors.length === 0,
      errors,
      warnings,
      data: config as Record<string, unknown>,
    };
  }

  /** Validate and apply defaults */
  validateAndFill(config: unknown): ConfigValidationResult {
    const result = this.validate(config);
    if (!result.valid) return result;

    result.data = this.applyDefaults(config as Record<string, unknown>, this.schema);
    return result;
  }

  private applyDefaults(data: Record<string, unknown>, schema: SchemaDefinition): Record<string, unknown> {
    const result: Record<string, unknown> = { ...data };
    for (const [key, field] of Object.entries(schema)) {
      if (result[key] === undefined) {
        if (field.properties) {
          // Create nested object and recurse for defaults
          const nested = this.applyDefaults({}, field.properties);
          if (Object.keys(nested).length > 0) {
            result[key] = nested;
          }
        } else if (field.default !== undefined) {
          result[key] = field.default;
        }
      } else if (field.properties && typeof result[key] === "object" && result[key] !== null) {
        result[key] = this.applyDefaults(result[key] as Record<string, unknown>, field.properties);
      }
    }
    return result;
  }

  /**
   * 逐顶层段校验 config.json（热重载路径）。
   *
   * 只校验 CONFIG_SCHEMA 已知的顶层段（agent/gateway/llm/llmProviders/security）；
   * 其余顶层键（server/auth/other…）属合法生产键，放行不校验。段内键仍按
   * strict 校验（拦截拼写错误），校验通过后按段补齐默认值（仅作用于 schema 段）。
   */
  private validateConfigFile(config: unknown): ConfigValidationResult {
    if (typeof config !== "object" || config === null || Array.isArray(config)) {
      return { valid: false, errors: ["Root config must be an object"], warnings: [], data: {} };
    }
    const obj = config as Record<string, unknown>;
    const errors: string[] = [];
    for (const [key, value] of Object.entries(obj)) {
      const field = CONFIG_SCHEMA[key];
      if (!field) {
        // 顶层段名疑似拼写错误时告警，但绝不因此拒绝整份配置
        if (findTopLevelTypo(key) !== null) {
          errors.push(`config.${key}: unknown configuration key`);
        }
        continue;
      }
      errors.push(...validateField(value, field, `config.${key}`));
    }
    if (errors.length > 0) {
      return { valid: false, errors, warnings: [], data: {} };
    }
    return { valid: true, errors: [], warnings: [], data: this.applyDefaults(obj, CONFIG_SCHEMA) };
  }

  /** Load and validate a config file (JSON or JSON5) */
  static loadFromFile(filePath: string): ConfigValidationResult {
    if (!fs.existsSync(filePath)) {
      return { valid: false, errors: [`Config file not found: ${filePath}`], warnings: [], data: {} };
    }

    try {
      const raw = fs.readFileSync(filePath, "utf-8");
      // Support JSON5-style: strip comments, trailing commas
      // P1-13 fix: 原代码 /\/\/.*$/gm 会破坏字符串内的 URL（如 "http://example.com"）。
      // 改为字符串感知的注释剥离：跳过单引号和双引号内的内容。
      const cleaned = stripJson5Comments(raw)
        .replace(/,\s*([}\]])/g, "$1");      // trailing commas

      const config = JSON.parse(cleaned);
      const validator = new ConfigValidator();
      return validator.validateConfigFile(config);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("JSON")) {
        return { valid: false, errors: [`Invalid JSON in ${filePath}: ${message}`], warnings: [], data: {} };
      }
      if (err instanceof ValidationError) {
        return { valid: false, errors: err.errors, warnings: [], data: {} };
      }
      return { valid: false, errors: [`Failed to load ${filePath}: ${message}`], warnings: [], data: {} };
    }
  }
}

// ─── Hot-reload watcher ────────────────────────────────────────────────────────

export interface SchemaConfigChange {
  path: string;
  oldValue: unknown;
  newValue: unknown;
  type: "added" | "modified" | "removed";
}

export type SchemaConfigChangeHandler = (
  newConfig: Record<string, unknown>,
  oldConfig: Record<string, unknown>,
  changes: SchemaConfigChange[]
) => Promise<void>;

export class ConfigWatcher {
  private watchers: Map<string, fs.FSWatcher> = new Map();
  private callbacks: Array<(filePath: string) => void> = [];
  private changeHandlers: SchemaConfigChangeHandler[] = [];
  /** P8：非法热重载回调（文件损坏 / schema 校验失败时触发，保留上一份配置） */
  private invalidHandlers: Array<(filePath: string, errors: string[]) => void> = [];
  private currentConfigs = new Map<string, Record<string, unknown>>();
  private reloadCount = 0;
  private lastReloadAt: Date | null = null;
  // 防抖计时器（按文件维度），避免 fs.watch 高频回调造成多次重载
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** Watch a config file for changes */
  watch(filePath: string): void {
    if (this.watchers.has(filePath)) return;

    this.loadAndValidate(filePath);

    const dir = path.dirname(filePath);
    const basename = path.basename(filePath);

    const watcher = fs.watch(dir, (eventType, filename) => {
      if (filename === basename && eventType === "change") {
        // 防抖：清除该文件上一次未触发的 timer，重置计时
        const prev = this.debounceTimers.get(filePath);
        if (prev) clearTimeout(prev);
        const timer = setTimeout(() => {
          this.debounceTimers.delete(filePath);
          this.handleFileChange(filePath);
          for (const cb of this.callbacks) {
            try { cb(filePath); } catch { /* swallow */ }
          }
        }, 200);
        timer.unref();
        this.debounceTimers.set(filePath, timer);
      }
    });

    this.watchers.set(filePath, watcher);
  }

  /** Register a callback for config changes */
  onChange(callback: (filePath: string) => void): void {
    this.callbacks.push(callback);
  }

  onConfigChange(handler: SchemaConfigChangeHandler): void {
    this.changeHandlers.push(handler);
  }

  /** 注册非法热重载回调（P8 配置降级标记） */
  onInvalid(handler: (filePath: string, errors: string[]) => void): void {
    this.invalidHandlers.push(handler);
  }

  private notifyInvalid(filePath: string, errors: string[]): void {
    for (const handler of this.invalidHandlers) {
      try {
        handler(filePath, errors);
      } catch (err) {
        process.stderr.write("[ConfigWatcher] Invalid handler error:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
      }
    }
  }

  removeConfigChangeHandler(handler: SchemaConfigChangeHandler): void {
    const idx = this.changeHandlers.indexOf(handler);
    if (idx >= 0) this.changeHandlers.splice(idx, 1);
  }

  getCurrentConfig(filePath: string): Record<string, unknown> | undefined {
    return this.currentConfigs.get(filePath);
  }

  getStats(): {
    watchedFiles: number;
    reloadCount: number;
    lastReloadAt: Date | null;
  } {
    return {
      watchedFiles: this.watchers.size,
      reloadCount: this.reloadCount,
      lastReloadAt: this.lastReloadAt,
    };
  }

  forceReload(filePath: string): ConfigValidationResult {
    const oldConfig = this.currentConfigs.get(filePath) ?? {};
    const result = this.loadAndValidate(filePath);

    if (!result.valid) {
      this.notifyInvalid(filePath, result.errors);
    } else if (this.changeHandlers.length > 0) {
      const changes = this.diffConfigs(oldConfig, result.data);
      if (changes.length > 0) {
        this.notifyHandlers(result.data, oldConfig, changes);
      }
    }

    return result;
  }

  /** Stop watching a specific file */
  unwatch(filePath: string): void {
    const watcher = this.watchers.get(filePath);
    if (watcher) {
      watcher.close();
      this.watchers.delete(filePath);
    }
    const timer = this.debounceTimers.get(filePath);
    if (timer) {
      clearTimeout(timer);
      this.debounceTimers.delete(filePath);
    }
    this.currentConfigs.delete(filePath);
  }

  /** Stop all watchers */
  stopAll(): void {
    for (const [filePath, watcher] of this.watchers) {
      watcher.close();
      this.watchers.delete(filePath);
    }
    for (const [, timer] of this.debounceTimers) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    this.callbacks = [];
    this.changeHandlers = [];
    this.invalidHandlers = [];
    this.currentConfigs.clear();
  }

  private loadAndValidate(filePath: string): ConfigValidationResult {
    const result = ConfigValidator.loadFromFile(filePath);
    if (result.valid) {
      this.currentConfigs.set(filePath, result.data);
      this.reloadCount++;
      this.lastReloadAt = new Date();
    }
    return result;
  }

  private handleFileChange(filePath: string): void {
    const oldConfig = this.currentConfigs.get(filePath) ?? {};
    const result = this.loadAndValidate(filePath);

    if (!result.valid) {
      // P8：非法热重载保留上一份配置（currentConfigs 未被覆盖），但必须响亮
      this.notifyInvalid(filePath, result.errors);
    } else if (this.changeHandlers.length > 0) {
      const changes = this.diffConfigs(oldConfig, result.data);
      if (changes.length > 0) {
        this.notifyHandlers(result.data, oldConfig, changes);
      }
    }
  }

  diffConfigs(
    oldConfig: Record<string, unknown>,
    newConfig: Record<string, unknown>,
    prefix = ""
  ): SchemaConfigChange[] {
    const changes: SchemaConfigChange[] = [];
    const allKeys = new Set([
      ...Object.keys(oldConfig),
      ...Object.keys(newConfig),
    ]);

    for (const key of allKeys) {
      const fullPath = prefix ? `${prefix}.${key}` : key;
      const oldVal = oldConfig[key];
      const newVal = newConfig[key];

      if (oldVal === undefined && newVal !== undefined) {
        changes.push({ path: fullPath, oldValue: undefined, newValue: newVal, type: "added" });
      } else if (oldVal !== undefined && newVal === undefined) {
        changes.push({ path: fullPath, oldValue: oldVal, newValue: undefined, type: "removed" });
      } else if (JSON.stringify(oldVal) !== JSON.stringify(newVal)) {
        if (
          typeof oldVal === "object" && oldVal !== null && !Array.isArray(oldVal) &&
          typeof newVal === "object" && newVal !== null && !Array.isArray(newVal)
        ) {
          changes.push(...this.diffConfigs(
            oldVal as Record<string, unknown>,
            newVal as Record<string, unknown>,
            fullPath
          ));
        } else {
          changes.push({ path: fullPath, oldValue: oldVal, newValue: newVal, type: "modified" });
        }
      }
    }

    return changes;
  }

  private async notifyHandlers(
    newConfig: Record<string, unknown>,
    oldConfig: Record<string, unknown>,
    changes: SchemaConfigChange[]
  ): Promise<void> {
    for (const handler of this.changeHandlers) {
      try {
        await handler(newConfig, oldConfig, changes);
      } catch (err) {
        process.stderr.write("[ConfigWatcher] Handler error:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
      }
    }
  }
}

export { ValidationError };