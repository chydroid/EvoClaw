import { Express, Request, Response } from "express";
import { ServiceRegistry, EventBus, FeatureFlagStore, atomicWriteFileSync, DEFAULT_LLM_REQUEST_TIMEOUT_MS, computerUseDoctor, validateCoords, validateKeySequence, MAX_COMPUTER_TEXT_LEN } from "@evoclaw/core";
import { taskStatusTracker, taskCheckpointManager, ModelFailoverManager, getToolResultMiddleware, resolveContextWindow, getLiveProviderHealthSnapshot, resetLiveProviderCircuit, drainPendingResults, registerDerivedExactSecrets } from "@evoclaw/agent";
// ★ R27（D1）：processRegistry 是模块级单例（未注册进 ServiceRegistry），
// gateway 直接 import 同一实例——与 server 侧共享同一份后台进程通知队列。
import { processRegistry } from "@evoclaw/infrastructure";
import * as crypto from "crypto";
import { IncomingWebhookManager } from "./webhook-manager";
import type { WebhookEndpoint } from "./webhook-manager";
import { spawn } from "child_process";
import * as path from "path";
import * as os from "os";
import * as fs from "fs";
import { DeadLetterQueue } from "./dead-letter-queue";
import { configSaveGate } from "./save-gate";
import { HealthAggregator } from "./health-aggregator";
import { ReplyReferenceManager } from "./reply-reference";
import { MessageTemplateEngine } from "./message-templates";
import { CanvasHost } from "./canvas-host";
import { detectCapabilityGap, detectUserCorrection, RecentSignalStore } from "./user-signal-detector";
import { FeishuAdapter } from "./channels/feishu";
import { MatrixAdapter } from "./channels/matrix";
import { DingtalkAdapter } from "./channels/dingtalk";
import { QQAdapter } from "./channels/qq";
import { WeiboAdapter } from "./channels/weibo";
import { TelegramAdapter, type TelegramConfig } from "./channels/telegram";
import { DiscordAdapter, type DiscordConfig } from "./channels/discord";
import { SlackAdapter, type SlackConfig } from "./channels/slack";
import { WhatsAppAdapter, type WhatsAppConfig } from "./channels/whatsapp";
import { WeChatAdapter } from "./channels/wechat";
import type { ChannelAdapter, ChannelConfig, ChannelType } from "./channel-manager";
import {
  getActiveSecurityPolicy,
  setActiveSecurityLevel,
  listSecurityPolicies,
  normalizeSecurityLevel,
} from "@evoclaw/security";

const CLI_SCRIPT_PATH = path.resolve(__dirname, "..", "..", "..", "apps", "cli", "dist", "index.js");

const ALLOWED_CLI_COMMANDS = [
  "setup", "onboard", "configure", "config", "doctor", "dashboard", "completion",
  "health", "status", "sessions",
  "agent", "agents", "message", "acp",
  "skills", "memory", "models",
  "gateway", "logs", "system",
  "channels", "security", "secrets", "approvals", "pairing",
  "sandbox", "tasks", "hooks",
  "cron", "webhooks", "plugins", "mcp",
  "directory", "docs",
  "update", "backup", "uninstall", "reset",
] as const;

const FORBIDDEN_PATTERNS = [
  /rm\s+-rf/, /sudo\s/, /\|.*rm/, /;\s*rm/, /`.*`/,
  /delete\s+-\w*i\w*/, /DROP\s+TABLE/i, /TRUNCATE/i,
  /format\s+[A-Z]:/i, /del\s+\/f\s+\/s/i,
];

const CLI_TIMEOUT_MS = 30000;
const MAX_OUTPUT_BYTES = 1024 * 512;

const DATA_DIR = path.resolve(process.cwd(), "data", "config");
const LLM_CONFIG_FILE = path.join(DATA_DIR, "llm-providers.json");
const IMAGE_GEN_CONFIG_FILE = path.join(DATA_DIR, "image-gen-providers.json");
const VIDEO_GEN_CONFIG_FILE = path.join(DATA_DIR, "video-gen-providers.json");
const CHANNELS_CONFIG_FILE = path.join(DATA_DIR, "channels.json");
const ENV_FILE = path.resolve(process.cwd(), ".env");

/** 将用户填写的 baseURL 规整为 OpenAI 兼容的 chat/completions 端点 */
function normalizeChatEndpoint(baseURL: string): string {
  const u = baseURL.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(u)) return u;
  return `${u}/chat/completions`;
}

// ── 默认图片生成提供商 ──────────────────────────────────────────────────────
const DEFAULT_IMAGE_GEN_PROVIDERS: Record<string, unknown>[] = [
  {
    id: "pollinations",
    name: "Pollinations.ai (Free)",
    apiKey: "",
    baseURL: "https://image.pollinations.ai/prompt",
    model: "flux",
    enabled: true,
    order: 1,
  },
  {
    id: "fal",
    name: "Fal.ai",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/flux-2/klein/9b",
    enabled: false,
    order: 2,
  },
  {
    id: "openai",
    name: "OpenAI (DALL-E / GPT Image)",
    apiKey: "",
    baseURL: "https://api.openai.com/v1",
    model: "gpt-image-2",
    enabled: false,
    order: 3,
  },
  {
    id: "google",
    name: "Google (Nano Banana / Imagen)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/nano-banana-2",
    enabled: false,
    order: 4,
  },
  {
    id: "jimeng",
    name: "即梦 (Jimeng / 字节)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/jimeng",
    enabled: false,
    order: 5,
  },
  {
    id: "doubao-image",
    name: "豆包图像 (Doubao / Seedream)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/seedream-5",
    enabled: false,
    order: 6,
  },
  {
    id: "qwen-wanx",
    name: "通义万相 (Wanx)",
    apiKey: "",
    baseURL: "https://dashscope.aliyuncs.com/api/v1",
    model: "wanx-v1",
    enabled: false,
    order: 7,
  },
  {
    id: "kling-image",
    name: "可灵图像 (Kling Image)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/kling/image-to-image",
    enabled: false,
    order: 8,
  },
  {
    id: "zhipu-cogview",
    name: "智谱CogView",
    apiKey: "",
    baseURL: "https://open.bigmodel.cn/api/paas/v4",
    model: "cogview-4",
    enabled: false,
    order: 9,
  },
  {
    id: "baidu-ernie",
    name: "百度文心一格",
    apiKey: "",
    baseURL: "https://aip.baidubce.com/rpc/2.0/ai_custom/v1",
    model: "ernie-vilg-v2",
    enabled: false,
    order: 10,
  },
  {
    id: "minimax-image",
    name: "MiniMax 图片生成",
    apiKey: "",
    baseURL: "https://api.minimax.chat/v1",
    model: "image-01",
    enabled: false,
    order: 11,
  },
  {
    id: "ideogram",
    name: "Ideogram",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/ideogram/v3",
    enabled: false,
    order: 12,
  },
  {
    id: "recraft",
    name: "Recraft",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/recraft/v4/pro/text-to-image",
    enabled: false,
    order: 13,
  },
];

// ── 默认视频生成提供商 ──────────────────────────────────────────────────────
const DEFAULT_VIDEO_GEN_PROVIDERS: Record<string, unknown>[] = [
  {
    id: "fal",
    name: "Fal.ai (Wan 2.2 Fast)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/wan/v2.2-5b/text-to-video/fast-wan",
    enabled: false,
    order: 1,
  },
  {
    id: "kling",
    name: "可灵视频 (Kling 3.0)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/kling-video/v3/standard/text-to-video",
    enabled: false,
    order: 2,
  },
  {
    id: "doubao-video",
    name: "豆包视频 (Seedance 2.0 / 字节)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "bytedance/seedance-2.0/text-to-video",
    enabled: false,
    order: 3,
  },
  {
    id: "qwen-wan-video",
    name: "通义万相视频 (Wan Video A14B)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/wan/v2.2-a14b/text-to-video",
    enabled: false,
    order: 4,
  },
  {
    id: "luma",
    name: "Luma Dream Machine",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/luma-dream-machine",
    enabled: false,
    order: 5,
  },
  {
    id: "vidu",
    name: "Vidu Q3",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/vidu/q3/text-to-video",
    enabled: false,
    order: 6,
  },
  {
    id: "hailuo",
    name: "海螺视频 (Hailuo 2.3)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/hailuo-video-2.3/text-to-video",
    enabled: false,
    order: 7,
  },
  {
    id: "seedance",
    name: "Seedance 1.5 Pro",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/seedance-1.5-pro/text-to-video",
    enabled: false,
    order: 8,
  },
  {
    id: "google-veo",
    name: "Google Veo 3.1",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/google/veo-3.1/fast/text-to-video",
    enabled: false,
    order: 9,
  },
  {
    id: "minimax-video",
    name: "MiniMax 视频生成",
    apiKey: "",
    baseURL: "https://api.minimax.chat/v1",
    model: "video-01",
    enabled: false,
    order: 10,
  },
  {
    id: "replicate",
    name: "Replicate",
    apiKey: "",
    baseURL: "https://api.replicate.com/v1",
    model: "lightricks/ltx-video",
    enabled: false,
    order: 11,
  },
  {
    id: "local",
    name: "Local FFmpeg",
    apiKey: "",
    baseURL: "",
    model: "ffmpeg-slideshow",
    enabled: true,
    order: 12,
  },
];

// ── EnvSecretManager: manages sensitive credentials in .env ──────────────────
// JSON configs store "${VAR_NAME}" references; real values live in .env
const ENV_REF_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

class EnvSecretManager {
  private cache: Map<string, string> = new Map();
  private loaded = false;

  /** Load .env file into cache */
  load(): void {
    this.cache.clear();
    try {
      if (!fs.existsSync(ENV_FILE)) { this.loaded = true; return; }
      const lines = fs.readFileSync(ENV_FILE, "utf-8").split("\n");
      for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq < 1) continue;
        const key = line.slice(0, eq).trim();
        let val = line.slice(eq + 1).trim();
        // Remove surrounding quotes if present
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        this.cache.set(key, val);
      }
    } catch { /* ignore */ }
    this.loaded = true;
  }

  /** Get a value from .env cache (also checks process.env) */
  get(key: string): string | undefined {
    if (!this.loaded) this.load();
    return this.cache.get(key) ?? process.env[key];
  }

  /** Set a value in .env cache and persist to file */
  set(key: string, value: string): void {
    if (!this.loaded) this.load();
    this.cache.set(key, value);
    this.persist();
  }

  /** Delete a key from .env cache and persist */
  delete(key: string): void {
    if (!this.loaded) this.load();
    this.cache.delete(key);
    this.persist();
  }

  /** Resolve a value: if it's a ${VAR} reference, return the real value; otherwise return as-is */
  resolve(value: unknown): unknown {
    if (typeof value !== "string") return value;
    const m = value.match(ENV_REF_RE);
    if (m) {
      const resolved = this.get(m[1]);
      return resolved ?? value; // Return reference itself if not found in .env
    }
    return value;
  }

  /** Check if a value is a ${VAR} reference */
  isRef(value: unknown): boolean {
    return typeof value === "string" && ENV_REF_RE.test(value);
  }

  /** Get all key names from cache */
  keys(): string[] {
    return Array.from(this.cache.keys());
  }

  /** Generate an env var name for a provider/channel secret */
  static makeLLMKeyVar(providerId: string): string {
    const safe = providerId.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase();
    return `LLM_${safe}_API_KEY`;
  }

  static makeChannelVar(channelId: string, field: string): string {
    const safe = channelId.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase();
    const safeField = field.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase();
    return `CHANNEL_${safe}_${safeField}`;
  }

  static makeImageGenKeyVar(providerId: string): string {
    const safe = providerId.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase();
    return `IMAGE_GEN_${safe}_API_KEY`;
  }

  static makeVideoGenKeyVar(providerId: string): string {
    const safe = providerId.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase();
    return `VIDEO_GEN_${safe}_API_KEY`;
  }

  /** Persist all cached values to .env file, preserving comments and structure */
  private persist(): void {
    try {
      // Read existing file to preserve comments and non-secret keys
      const existingLines: string[] = [];
      const existingKeys = new Set<string>();
      if (fs.existsSync(ENV_FILE)) {
        const raw = fs.readFileSync(ENV_FILE, "utf-8");
        for (const line of raw.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith("#")) {
            existingLines.push(line);
            continue;
          }
          const eq = trimmed.indexOf("=");
          if (eq < 1) { existingLines.push(line); continue; }
          const key = trimmed.slice(0, eq).trim();
          existingKeys.add(key);
          if (this.cache.has(key)) {
            // Update with new value
            existingLines.push(`${key}=${this.cache.get(key)}`);
          } else {
            existingLines.push(line);
          }
        }
      }

      // Add new keys that don't exist in file yet
      const newKeys = [...this.cache.keys()].filter((k) => !existingKeys.has(k));
      if (newKeys.length > 0) {
        existingLines.push("");
        existingLines.push("# Auto-managed credentials (do not edit manually)");
        for (const key of newKeys) {
          existingLines.push(`${key}=${this.cache.get(key)}`);
        }
      }

      // 原子写入 .env：temp + fsync + rename，防止崩溃时 .env 损坏导致所有环境变量丢失
      atomicWriteFileSync(ENV_FILE, existingLines.join("\n") + "\n", { encoding: "utf-8" });
      // ★ R46：.env 落盘后同步精确凭据值到派生文本脱敏器（摘要/会话搜索）
      registerDerivedExactSecrets(
        Array.from(this.cache.keys())
          .filter((k) => /API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY|APP_ID|ENCRYPT_KEY/i.test(k))
          .map((k) => this.cache.get(k) || "")
          .filter((v) => v.length >= 4),
      );
    } catch (err) {
      process.stderr.write("[EnvSecretManager] Failed to persist .env:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
    }
  }
}

// Sensitive field names for channels — 覆盖全部适配器实际使用的密钥字段。
// ★ 2026-12-21 审计修复 G1：此前仅 4 个字段，telegram/discord/slack 的 botToken、
// telegram secretToken、wechat corpSecret/botKey、weibo/dingtalk appKey、
// dingtalk aesKey、matrix password 等明文回传，且端点免鉴权 → 未授权泄漏。
// ★ 2026-12-22 审计修复 G1-扩展：清单仍不完整——QQ/wecom 的 `token`、
// Slack 的 `appToken`/`signingSecret`、Matrix/Weibo/WhatsApp 的 `accessToken`、
// WhatsApp 的 `verifyToken` 同样明文落盘并回传（PUT 不转 ${VAR}、GET 不掩码）。
const CHANNEL_SECRET_FIELDS = [
  "appId", "appSecret", "verificationToken", "encryptKey",
  "botToken", "secretToken", "corpSecret", "botKey",
  "appKey", "aesKey", "password",
  "token", "accessToken", "appToken", "signingSecret", "verifyToken",
];

export type TaskComplexity = "simple" | "medium" | "complex" | "very_complex";

export interface ComplexityEstimate {
  level: TaskComplexity;
  timeoutMs: number;
  shouldAutoSplit: boolean;
  maxSubtasks: number;
}

const COMPLEXITY_TIMEOUT_MAP: Record<TaskComplexity, number> = {
  simple: 300_000,
  medium: 600_000,
  complex: 1_200_000,
  very_complex: 1_800_000,
};

const COMPLEXITY_PATTERNS: Array<{ patterns: RegExp[]; complexity: TaskComplexity; excludePatterns?: RegExp[] }> = [
  {
    patterns: [
      /实现.*完整.*系统/i, /implement.*complete.*system/i,
      /全栈.*应用/i, /full.?stack.*app/i,
      /设计.*架构.*实现/i, /design.*architecture.*implement/i,
      /从零.*构建/i, /build.*from.*scratch/i,
      /多模块.*项目/i, /multi.?module.*project/i,
      /端到端.*测试/i, /end.?to.?end.*test/i,
      /复杂.*编码.*任务/i, /complex.*coding.*task/i,
      /重构.*整个/i, /refactor.*entire/i,
    ],
    complexity: "very_complex",
  },
  {
    patterns: [
      /创建.*(?:Word|Excel|PPT|文档|表格|演示).*(?:图形|图片|表格|图表|漂亮|完整|详细)/i,
      /create.*(?:Word|Excel|PPT|document|spreadsheet|presentation).*(?:image|picture|table|chart|diagram|pretty|complete|detailed)/i,
      /创建.*项目/i, /create.*project/i,
      /编写.*类.*方法/i, /write.*class.*method/i,
      /实现.*算法/i, /implement.*algorithm/i,
      /开发.*功能/i, /develop.*feature/i,
      /编写.*测试/i, /write.*test/i,
      /代码.*审查/i, /code.*review/i,
      /调试.*修复/i, /debug.*fix/i,
      /数据.*处理.*管道/i, /data.*pipeline/i,
      /API.*服务/i, /api.*server/i,
      /React.*组件/i, /react.*component/i,
      // Download/resource fetching tasks — need more time for web search + fetch + file creation
      // NOTE: "想听/播放/来首" are PLAYBACK intents, NOT download — excluded below via negative lookahead
      /^(?!.*(?:想听|播放|来首|听歌|听一下|放一首)).*下载.*(?:小说|音乐|视频|论文|电子书|书籍|电影|歌曲)/i,
      /^(?!.*(?:want to (?:listen|hear|play)|play some)).*download.*(?:novel|music|video|paper|ebook|book|movie|song)/i,
      /爬取.*(?:小说|文章|内容|数据)/i,
      /scrape.*(?:novel|article|content|data)/i,
      /(?:小说|音乐|视频|论文).*下载/i,
      /(?:novel|music|video|paper).*download/i,
      /^(?!.*(?:想听|播放|来首|听歌|听一下|放一首)).*帮我.*(?:下载|找.*下载|爬取|抓取)/i,
      /^(?!.*(?:want to (?:listen|hear|play)|play some)).*find.*download.*(?:novel|music|video|paper|book|song)/i,
    ],
    complexity: "complex",
    // Exclude simple document creation from complex classification
    excludePatterns: [
      /创建.*(?:Word|Excel|PPT|文档|表格|演示|文稿)/i,
      /create.*(?:Word|Excel|PPT|document|spreadsheet|presentation)/i,
      /写.*(?:文档|表格|报告|方案)/i,
    ],
  },
  {
    patterns: [
      /修改.*文件/i, /modify.*file/i,
      /添加.*功能/i, /add.*feature/i,
      /更新.*配置/i, /update.*config/i,
      /搜索.*信息/i, /search.*info/i,
      /分析.*代码/i, /analyze.*code/i,
      /生成.*报告/i, /generate.*report/i,
    ],
    complexity: "medium",
  },
];

export function estimateTaskComplexity(message: string): ComplexityEstimate {
  const lower = message.toLowerCase();
  let maxComplexity: TaskComplexity = "simple";

  for (const { patterns, complexity, excludePatterns } of COMPLEXITY_PATTERNS) {
    // Check if excluded patterns match
    if (excludePatterns && excludePatterns.some(p => p.test(lower) || p.test(message))) {
      continue;
    }
    if (patterns.some(p => p.test(lower) || p.test(message))) {
      const order: TaskComplexity[] = ["simple", "medium", "complex", "very_complex"];
      if (order.indexOf(complexity) > order.indexOf(maxComplexity)) {
        maxComplexity = complexity;
      }
    }
  }

  const codeBlockCount = (lower.match(/```/g) || []).length / 2;
  const lineCount = message.split("\n").length;
  const wordCount = message.split(/\s+/).filter(Boolean).length;

  if (codeBlockCount >= 3 || lineCount > 30 || wordCount > 200) {
    const order: TaskComplexity[] = ["simple", "medium", "complex", "very_complex"];
    const boosted: TaskComplexity = wordCount > 400 ? "very_complex" : wordCount > 200 ? "complex" : "medium";
    if (order.indexOf(boosted) > order.indexOf(maxComplexity)) {
      maxComplexity = boosted;
    }
  }

  const timeoutMs = COMPLEXITY_TIMEOUT_MAP[maxComplexity];
  const shouldAutoSplit = maxComplexity === "complex" || maxComplexity === "very_complex";
  const maxSubtasks = maxComplexity === "very_complex" ? 8 : maxComplexity === "complex" ? 5 : 3;

  return { level: maxComplexity, timeoutMs, shouldAutoSplit, maxSubtasks };
}

function validateCliCommand(input: string): { valid: boolean; reason?: string } {
  const trimmed = input.trim();
  if (!trimmed) return { valid: false, reason: "Empty command" };
  if (trimmed.length > 2048) return { valid: false, reason: "Command too long (max 2048 chars)" };

  for (const pattern of FORBIDDEN_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { valid: false, reason: "Command contains forbidden patterns" };
    }
  }

  if (!trimmed.toLowerCase().startsWith("evoclaw ")) return { valid: false, reason: 'Commands must start with "EvoClaw" (e.g. EvoClaw --help)' };

  return { valid: true };
}

function executeCliCommand(command: string): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
  return new Promise((resolve) => {
    const args = command.replace(/^[Ee][Vv][Oo][Cc][Ll][Aa][Ww]\s*/, "").trim().split(/\s+/).filter(Boolean);

    const childProcess = spawn("node", [CLI_SCRIPT_PATH, ...args], {
      windowsHide: true,
      cwd: process.cwd(),
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", CI: "1" },
    });

    let stdout = "";
    let stderr = "";
    let resolved = false;
    let timedOut = false;

    const timeoutId = setTimeout(() => {
      if (!resolved) {
        timedOut = true;
        childProcess.kill("SIGKILL");
        // 兜底：若进程未在宽限期内退出，强制清理并返回
        setTimeout(() => {
          if (!resolved) {
            resolved = true;
            cleanup();
            resolve({ stdout: stdout.trimEnd(), stderr: stderr.trimEnd(), exitCode: 1, timedOut: true });
          }
        }, 2000);
      }
    }, CLI_TIMEOUT_MS);

    const onStdoutData = (data: Buffer) => {
      stdout += data.toString("utf8");
      if (stdout.length > MAX_OUTPUT_BYTES) {
        stdout = stdout.slice(0, MAX_OUTPUT_BYTES) + "\n... (output truncated)";
        childProcess.kill("SIGTERM");
      }
    };

    const onStderrData = (data: Buffer) => {
      stderr += data.toString("utf8");
      if (stderr.length > MAX_OUTPUT_BYTES) {
        stderr = stderr.slice(0, MAX_OUTPUT_BYTES) + "\n... (output truncated)";
      }
    };

    const onClose = (code: number | null) => {
      if (!resolved) {
        resolved = true;
        cleanup();
        resolve({ stdout: stdout.trimEnd(), stderr: stderr.trimEnd(), exitCode: code ?? 1, timedOut });
      }
    };

    const onError = (err: Error) => {
      if (!resolved) {
        resolved = true;
        cleanup();
        resolve({ stdout: "", stderr: err.message, exitCode: 1, timedOut: false });
      }
    };

    const cleanup = () => {
      clearTimeout(timeoutId);
      childProcess.stdout?.off("data", onStdoutData);
      childProcess.stderr?.off("data", onStderrData);
      childProcess.off("close", onClose);
      childProcess.off("error", onError);
      // 确保子进程不会继续挂起
      try {
        if (!childProcess.killed) {
          childProcess.kill("SIGKILL");
        }
      } catch { /* ignore */ }
    };

    childProcess.stdout?.on("data", onStdoutData);
    childProcess.stderr?.on("data", onStderrData);
    childProcess.on("close", onClose);
    childProcess.on("error", onError);
  });
}

/**
 * 读取用户在配置中显式设置的上下文窗口上限。
 *
 * 需求：「实在做不到也要让用户来设置，不能定死 128k」。
 * 优先读环境变量 EVOCLAW_CONTEXT_WINDOW（便于容器部署），
 * 其次读 ConfigManager 的 contextWindowOverride；缺省即视为未设置。
 */
function readUserContextOverride(registry: ServiceRegistry): number | undefined {
  const raw = process.env.EVOCLAW_CONTEXT_WINDOW;
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  try {
    const cfg = registry.resolveService<{ get(key: string): unknown }>("configManager");
    const v = cfg?.get("contextWindowOverride");
    const n = typeof v === "number" ? v : Number(v);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  } catch { /* 未注册或未配置 → 视为未设置 */ }
  return undefined;
}

/**
 * 解析 SSE `done` 事件里上报的上下文窗口（分母）。
 *
 * 优先级：agent 回传的真实解析值（已按实际使用模型 + 用户设置算好）
 *        → 按当前启用模型用统一解析器计算
 *        → 最后兜底。
 * 任何分支都不再出现"硬编码 128k 覆盖模型判断"的情况。
 */
/**
 * 解析 done 事件要下发的 contextLimit（上下文窗口分母）。
 * 优先采用 agent 侧按**实际使用模型**解析出的真实值；缺失时回退到
 * 统一解析器（用户显式设置 > provider 上报 > 内置模型库 > 兜底）。
 *
 * 导出以便契约测试直接断言「字段可达」（P0 防回归，protocol-adapter-contract.test.ts）。
 */
export function resolveContextLimit(
  result: unknown,
  agentExecutor: unknown,
  registry: ServiceRegistry
): number {
  const fromResult = (result as { contextLimit?: unknown } | null)?.contextLimit;
  if (typeof fromResult === "number" && Number.isFinite(fromResult) && fromResult > 0) {
    return Math.floor(fromResult);
  }

  try {
    const getProvidersFn = (agentExecutor as Record<string, unknown>)?.getProviders;
    if (typeof getProvidersFn === "function") {
      const providers = (getProvidersFn as () => Array<{ enabled: boolean; model: string }>)();
      const active = providers?.find((p) => p.enabled);
      if (active?.model) {
        return resolveContextWindow({
          model: active.model,
          userOverride: readUserContextOverride(registry),
        }).limit;
      }
    }
  } catch { /* ignore provider lookup errors */ }

  return resolveContextWindow({ userOverride: readUserContextOverride(registry) }).limit;
}

/**
 * ★ R27（D1 治本 / F1 反双份表）：/api/chat 三个消息边界（SSE、非流式、
 * resume）共用的后台结果回投 + ALS 会话句柄。
 *
 * 根因：web/SSE 入口此前整条缺失回投通道——delegate background 结果按父会话
 * 暂存但无人在 web 路径取走；且 spawn 时 ALS 未包裹 → 队列键位停在 "web-ui"
 * 兜底串而非真实会话 id（双缺口叠加，结果永不回投）。
 *
 * 取走/格式收口到 @evoclaw/agent drainPendingResults（server 侧同实现）；
 * processRegistry 是模块级单例（未注册进 ServiceRegistry），直接 import 同一
 * 实例——与 server 侧共享同一份后台进程通知队列，不得再写一份。
 *
 * 导出以便契约测试直接断言「回投文本前置 + 原 input 逐字节保留」。
 */
export interface ChatDrainDeps {
  /** drain 后的消息（无待回投内容时 == 原 input，缓存安全） */
  input: string;
  /** delegateEngine 的 ALS 包裹句柄；未装配时 undefined（直连 chat） */
  withSession?: <T>(sessionId: string, fn: () => T | Promise<T>) => T | Promise<T>;
  /** ★ R42：chat **成功后**调用，确认出队本次回投的后台结果（失败时结果保留重投） */
  ackPendingResults: () => void;
}

export function drainChatInput(
  registry: ServiceRegistry,
  sessionId: string,
  message: string,
): ChatDrainDeps {
  const engine = registry.resolveService<{
    takePendingResults?(sessionId: string): Array<{ id: string; goal: string; status: string; summary: string; error?: string }>;
    peekPendingResults?(sessionId: string): Array<{ id: string; goal: string; status: string; summary: string; error?: string }>;
    ackPendingResults?(sessionId: string): Array<{ id: string; goal: string; status: string; summary: string; error?: string }>;
    withSession?<T>(sessionId: string, fn: () => T | Promise<T>): T | Promise<T>;
  } | undefined>("delegateEngine");
  // ★ R42：peek/ack 两段式——结果只在 chat 成功后出队（旧 take 语义下 chat 抛错即永久丢失）。
  const mapEvent = (e: { sessionId: string; type: string; exitCode?: number; match?: string; output?: string }) => ({
    sessionId: e.sessionId,
    type: e.type,
    exitCode: e.exitCode,
    match: e.match,
    output: e.output,
    command: (processRegistry.get(e.sessionId)?.command ?? "").slice(0, 120) || undefined,
  });
  const drain = drainPendingResults(
    {
      delegateEngine: engine,
      peekProcessEvents: (sid) => {
        try {
          return processRegistry.peekNotificationsForSession(sid).map(mapEvent);
        } catch {
          return [];
        }
      },
      ackProcessEvents: (sid) => {
        try { processRegistry.takeNotificationsForSession(sid); } catch { /* 出队失败只影响下轮去重 */ }
      },
    },
    sessionId,
    message,
  );
  return {
    input: drain.input,
    withSession: engine?.withSession ? engine.withSession.bind(engine) : undefined,
    ackPendingResults: drain.ackPendingResults,
  };
}

/**
 * ★ R29（A3）：DLQ 重试必须真正重新投递，而非仅标记 replayed。
 * 旧 /api/dlq/:id/retry 只调 markReplayed(id, true)——条目被标成 "dead" 但消息
 * 从未重新发给渠道，用户永久丢消息。这里经 ChannelManager 的 adapter 真发；
 * 投递成功才 markReplayed(true)，失败则 markReplayed(false)（保留在队列重试）。
 * 无 adapter（渠道未启用）→ 保持 unreplayed 并如实报错，绝不假成功。
 */
interface DlqRetryDeps {
  dlq: DeadLetterQueue;
  channelManager?: {
    getAdapter?(type: string): { sendMessage(target: string, text: string, options?: Record<string, unknown>): Promise<{ success: boolean; error?: string }> } | undefined;
    sendMessage?(channel: string, target: string, text: string, options?: Record<string, unknown>): Promise<{ success: boolean; error?: string }>;
  };
}

/** 在飞重投集合（进程内互斥）：挡住双击 / retry-all 与单条 retry 并发导致的同一死信重复外发 */
const dlqRetryInFlight = new Set<string>();

/**
 * ★ R29（A6）：retention 过期判据的单一真相。
 * 旧 stats/run 两处都用 OR：`now - created > maxAgeDays` 会删掉每天都在用的
 * 活跃会话（30 天前创建但昨天还在聊）。hermes session_retention 只按
 * last-active 截止（AND 语义）；这里保留 maxAge 上限，但改为两个阈值
 * 同时满足才过期——避免活跃会话被静默删除，也避免统计与实际清理漂移。
 * 时间解析失败（0）一律视为不过期：宁可漏清，绝不误删。
 */
export function isSessionExpiredForRetention(
  session: { createdAt?: unknown; updatedAt?: unknown; lastActivityAt?: unknown },
  now: number,
  policy: { maxAgeDays?: number; maxInactiveDays?: number },
): boolean {
  const lastActive = Date.parse(String(session.lastActivityAt ?? session.updatedAt ?? session.createdAt ?? "")) || 0;
  const created = Date.parse(String(session.createdAt ?? "")) || 0;
  if (!lastActive || !created) return false;
  const maxAgeMs = (policy.maxAgeDays || 30) * 86400000;
  const maxInactiveMs = (policy.maxInactiveDays || 7) * 86400000;
  return now - lastActive > maxInactiveMs && now - created > maxAgeMs;
}

export async function retryDeadLetter(
  registry: ServiceRegistry,
  id: string,
  deps?: Partial<DlqRetryDeps>,
): Promise<{ success: boolean; id: string; error?: string; sent?: boolean; statusCode?: number } | null> {
  const dlq = deps?.dlq ?? registry.resolveService<DeadLetterQueue>("deadLetterQueue");
  const cm = deps?.channelManager ?? registry.resolveService<DlqRetryDeps["channelManager"]>("channelManager");
  if (!dlq) return null;
  const entry = dlq.get(id);
  if (!entry) return null;
  if (entry.replayed) {
    return { success: false, id, error: "Dead letter already replayed", statusCode: 409 };
  }
  // 被出站安全钩子（ContentGuard）拦截的消息绝不重投，否则点一下 DLQ 即可绕过护栏直发用户
  if (entry.error && /message_sending hook blocked|Blocked by message_sending hook/i.test(entry.error)) {
    return { success: false, id, error: "Dead letter was blocked by an outbound security hook and cannot be replayed", statusCode: 403 };
  }
  if (!entry.target) {
    return { success: false, id, error: "Dead letter has no target recipient — cannot replay", statusCode: 422 };
  }
  if (dlqRetryInFlight.has(id)) {
    return { success: false, id, error: "Retry already in progress for this dead letter", statusCode: 409 };
  }
  const adapter = cm?.getAdapter?.(entry.channel);
  if (!cm?.sendMessage && !adapter) {
    return { success: false, id, error: `No active adapter for channel "${entry.channel}" — re-enable the channel and retry`, statusCode: 503 };
  }

  dlqRetryInFlight.add(id);
  try {
    // 优先走 ChannelManager.sendMessage（保留 message_sending/message_sent 钩子与分片/安全语义）
    const result = cm?.sendMessage
      ? await cm.sendMessage(entry.channel as ChannelType, entry.target, entry.content, entry.target ? { target: entry.target } : {})
      : await adapter!.sendMessage(entry.target, entry.content, { target: entry.target });
    if (!result.success) {
      // 投递失败：保留死信（retryCount++），返回 502 让 UI 显示失败（旧代码吞掉状态码恒 200）
      dlq.markReplayed(id, false);
      return { success: false, id, error: result.error ?? "Channel send failed", statusCode: 502 };
    }
    dlq.markReplayed(id, true);
    return { success: true, id, sent: true };
  } catch (err) {
    dlq.markReplayed(id, false);
    return { success: false, id, error: err instanceof Error ? err.message : String(err), statusCode: 502 };
  } finally {
    dlqRetryInFlight.delete(id);
  }
}

/** retry-all：逐条真投递，返回成功/失败/跳过（无 adapter）三类计数。 */
export async function retryAllDeadLetters(
  registry: ServiceRegistry,
  deps?: Partial<DlqRetryDeps>,
): Promise<{ success: boolean; retried: number; failed: number; skipped: number; total: number }> {
  const dlq = deps?.dlq ?? registry.resolveService<DeadLetterQueue>("deadLetterQueue");
  if (!dlq) return { success: false, retried: 0, failed: 0, skipped: 0, total: 0 };
  const unreplayed = dlq.getUnreplayed();
  let retried = 0;
  let failed = 0;
  let skipped = 0;
  for (const entry of unreplayed) {
    const result = await retryDeadLetter(registry, entry.id, deps);
    if (result?.success) retried++;
    else if (result?.error?.startsWith("No active adapter")) skipped++;
    else failed++;
  }
  return { success: true, retried, failed, skipped, total: unreplayed.length };
}

export class ProtocolAdapter {
  private savedLLMProviders: Record<string, unknown>[] | null = null;
  // 会话级 HTTP 请求代次：每发起一次 /api/chat 自增，旧连接的 res.close 事件（浏览器
  // 关页、Stop 按钮先 abort SSE 再发 cancel）只作用于「发起该请求的代次」。若会话已有更新
  // 的代次，旧 close 不再把新 turn 误转后台 durable 续跑。
  private chatRequestEpoch = new Map<string, number>();
  private savedImageGenProviders: Record<string, unknown>[] | null = null;
  private savedVideoGenProviders: Record<string, unknown>[] | null = null;
  private savedChannels: Record<string, unknown>[] | null = null;
  private incomingWebhookManager: IncomingWebhookManager;
  private canvasHost: CanvasHost;
  private envSecrets: EnvSecretManager;
  /** 用户信号（纠正/能力缺口）去重存储，防刷屏触发重复进化周期 */
  private userSignalStore: RecentSignalStore;

  constructor(
    private registry: ServiceRegistry,
    private eventBus: EventBus
  ) {
    this.incomingWebhookManager = new IncomingWebhookManager();
    this.incomingWebhookManager.setActionHandler(async (action, payload) => {
      this.eventBus.publish("webhook.triggered", {
        action,
        endpointId: payload.endpointId,
        path: payload.path,
        body: payload.body,
        headers: payload.headers,
        timestamp: new Date().toISOString(),
      }, "protocol-adapter");
      return { statusCode: 200, response: { received: true, action } };
    });
    this.canvasHost = new CanvasHost();
    this.envSecrets = new EnvSecretManager();
    this.envSecrets.load();
    this.userSignalStore = new RecentSignalStore();

    // ★ M2（2026-12-21 审计）：订阅 capability-upgrader 的模型切换请求。
    // 模型状态（savedLLMProviders/currentModelId）由本适配器独占管理，
    // 升级动作无法经 ServiceRegistry 触达，故经 EventBus 请求、此处执行。
    this.eventBus.subscribe("claude-code-tools:model-switch-requested", async (event) => {
      this.handleModelSwitchRequest(event.data as { suggestedCapability?: unknown; reason?: unknown });
    });
  }

  /**
   * 从对话结果中检测用户信号并广播给 EvolutionEngine：
   *   - 用户纠正（user.correction_received）→ 学习 + 进化
   *   - 能力缺口（capability.gap_detected）→ 学习 + 门槛受控进化
   * 保守检测 + 5 分钟去重，误报成本由 EvolutionThreshold 冷却期兜底。
   */
  private publishUserSignals(userMessage: string, reply: string, sessionId: string): void {
    try {
      const correction = detectUserCorrection(userMessage);
      if (correction) {
        const key = `correction:${correction.title}`;
        if (this.userSignalStore.isDuplicate(key)) return;
        this.eventBus.publish("user.correction_received", {
          title: correction.title,
          context: correction.context,
          correction: correction.correction,
          source: "protocol-adapter:auto-detected",
          taskId: `correction-${sessionId}-${Date.now()}`,
          description: correction.title,
          triggerEvolution: true,
        }, "protocol-adapter").catch(() => { /* EventBus 内部已 allSettled，此处兜底 */ });
      }

      const gap = detectCapabilityGap(reply, userMessage);
      if (gap) {
        const key = `gap:${gap.capability}`;
        if (this.userSignalStore.isDuplicate(key)) return;
        this.eventBus.publish("capability.gap_detected", {
          capability: gap.capability,
          title: gap.capability,
          context: gap.context,
          source: "protocol-adapter:auto-detected",
          taskId: `gap-${sessionId}-${Date.now()}`,
          description: `缺少能力: ${gap.capability}`,
          triggerEvolution: true,
        }, "protocol-adapter").catch(() => { /* EventBus 内部已 allSettled，此处兜底 */ });
      }
    } catch (err) {
      // 信号检测失败绝不影响对话主流程
      console.debug("[ProtocolAdapter] user signal detection failed:", err instanceof Error ? err.message : String(err));
    }
  }

  getIncomingWebhookManager(): IncomingWebhookManager {
    return this.incomingWebhookManager;
  }

  loadPersistedConfig(): void {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    } catch (err) {
      process.stderr.write(`[ProtocolAdapter] Failed to create config dir: ${err instanceof Error ? err.message : String(err)}\n`);
    }

    configSaveGate.runExclusive(() => {
      try {
        if (fs.existsSync(LLM_CONFIG_FILE)) {
          const raw = fs.readFileSync(LLM_CONFIG_FILE, "utf-8");
          const data = JSON.parse(raw);
          if (data.providers && Array.isArray(data.providers)) {
            // Migrate: convert plaintext apiKeys to ${VAR} references + store in .env
            let needsRewrite = false;
            for (const p of data.providers) {
              const apiKey = p.apiKey as string | undefined;
              if (apiKey && !this.envSecrets.isRef(apiKey) && apiKey !== "" && !apiKey.includes("****")) {
                const varName = EnvSecretManager.makeLLMKeyVar(p.id as string);
                this.envSecrets.set(varName, apiKey);
                p.apiKey = `\${${varName}}`;
                needsRewrite = true;
              }
              // v32 迁移：旧 UI 默认写入的 60000 是「伪显式值」，会绕过 agent 侧
              // reasoning floor（thinking 模型 TTFB 40~80s → 超时/熔断风暴）。
              // 只迁移恰好等于旧默认的签名值；用户显式设的其它值一律保留。
              if ((p.config as Record<string, unknown> | undefined)?.timeout === 60_000) {
                (p.config as Record<string, unknown>).timeout = DEFAULT_LLM_REQUEST_TIMEOUT_MS;
                needsRewrite = true;
              }
            }
            if (needsRewrite) {
              this.persistLLMProviders(data.providers);
              process.stdout.write("[ProtocolAdapter] Migrated LLM API keys to .env references / legacy 60s timeouts to 300s\n");
            }

            this.savedLLMProviders = data.providers;
            // Resolve references before applying
            const resolved = this.resolveLLMProviders(data.providers);
            this.applyLLMProviders(resolved);
            process.stdout.write(`[ProtocolAdapter] Loaded ${data.providers.length} LLM providers from disk\n`);
          }
        }
      } catch (err) {
        process.stderr.write("[ProtocolAdapter] Failed to load LLM config:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
      }

      // 无论是否有配置文件，都同步一次（空表会把历史记录里虚构的默认成本归零）。
      this.syncModelPricingToUsageTracker(this.savedLLMProviders || []);

      try {
        if (fs.existsSync(IMAGE_GEN_CONFIG_FILE)) {
          const raw = fs.readFileSync(IMAGE_GEN_CONFIG_FILE, "utf-8");
          const data = JSON.parse(raw);
          if (data.providers && Array.isArray(data.providers)) {
            // Migrate: convert plaintext apiKeys to ${VAR} references + store in .env
            let needsRewrite = false;
            for (const p of data.providers) {
              const apiKey = p.apiKey as string | undefined;
              if (apiKey && !this.envSecrets.isRef(apiKey) && apiKey !== "" && !apiKey.includes("****")) {
                const varName = EnvSecretManager.makeImageGenKeyVar(p.id as string);
                this.envSecrets.set(varName, apiKey);
                p.apiKey = `\${${varName}}`;
                needsRewrite = true;
              }
            }
            if (needsRewrite) {
              this.persistImageGenProviders(data.providers);
              process.stdout.write("[ProtocolAdapter] Migrated image-gen API keys to .env references\n");
            }

            this.savedImageGenProviders = data.providers;
            process.stdout.write(`[ProtocolAdapter] Loaded ${data.providers.length} image-gen providers from disk\n`);
          }
        } else {
          // Initialize with defaults and persist
          this.savedImageGenProviders = DEFAULT_IMAGE_GEN_PROVIDERS;
          this.persistImageGenProviders(DEFAULT_IMAGE_GEN_PROVIDERS);
          process.stdout.write("[ProtocolAdapter] Initialized default image-gen providers\n");
        }
      } catch (err) {
        process.stderr.write("[ProtocolAdapter] Failed to load image-gen config:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
      }

      try {
        if (fs.existsSync(VIDEO_GEN_CONFIG_FILE)) {
          const raw = fs.readFileSync(VIDEO_GEN_CONFIG_FILE, "utf-8");
          const data = JSON.parse(raw);
          if (data.providers && Array.isArray(data.providers)) {
            // Migrate: convert plaintext apiKeys to ${VAR} references + store in .env
            let needsRewrite = false;
            for (const p of data.providers) {
              const apiKey = p.apiKey as string | undefined;
              if (apiKey && !this.envSecrets.isRef(apiKey) && apiKey !== "" && !apiKey.includes("****")) {
                const varName = EnvSecretManager.makeVideoGenKeyVar(p.id as string);
                this.envSecrets.set(varName, apiKey);
                p.apiKey = `\${${varName}}`;
                needsRewrite = true;
              }
            }
            if (needsRewrite) {
              this.persistVideoGenProviders(data.providers);
              process.stdout.write("[ProtocolAdapter] Migrated video-gen API keys to .env references\n");
            }

            this.savedVideoGenProviders = data.providers;
            process.stdout.write(`[ProtocolAdapter] Loaded ${data.providers.length} video-gen providers from disk\n`);
          }
        } else {
          // Initialize with defaults and persist
          this.savedVideoGenProviders = DEFAULT_VIDEO_GEN_PROVIDERS;
          this.persistVideoGenProviders(DEFAULT_VIDEO_GEN_PROVIDERS);
          process.stdout.write("[ProtocolAdapter] Initialized default video-gen providers\n");
        }
      } catch (err) {
        process.stderr.write("[ProtocolAdapter] Failed to load video-gen config:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
      }

      try {
        if (fs.existsSync(CHANNELS_CONFIG_FILE)) {
          const raw = fs.readFileSync(CHANNELS_CONFIG_FILE, "utf-8");
          const data = JSON.parse(raw);
          if (data.channels && Array.isArray(data.channels)) {
            // Migrate: convert plaintext channel secrets to ${VAR} references + store in .env
            let needsRewrite = false;
            for (const ch of data.channels) {
              for (const field of CHANNEL_SECRET_FIELDS) {
                const val = ch[field] as string | undefined;
                if (val && !this.envSecrets.isRef(val) && val !== "" && !val.includes("****")) {
                  const varName = EnvSecretManager.makeChannelVar(ch.id as string, field);
                  this.envSecrets.set(varName, val);
                  ch[field] = `\${${varName}}`;
                  needsRewrite = true;
                }
              }
            }
            if (needsRewrite) {
              this.persistChannels(data.channels);
              process.stdout.write("[ProtocolAdapter] Migrated channel secrets to .env references\n");
            }

            this.savedChannels = data.channels;
            // Resolve references before applying
            const resolved = this.resolveChannelConfigs(data.channels);
            void this.applyChannels(resolved).catch((err: unknown) => {
              process.stderr.write(`[ProtocolAdapter] applyChannels (load) failed: ${String(err)}\n`);
            });
            process.stdout.write(`[ProtocolAdapter] Loaded ${data.channels.length} channels from disk\n`);
          }
        }
      } catch (err) {
        process.stderr.write("[ProtocolAdapter] Failed to load channels config:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
      }
    });

    // Sync env secrets to secretsStore so they appear in the Secrets Manager UI
    this.syncEnvSecretsToStore();

    // Load persisted secrets from data/secrets.json
    this.loadPersistedSecrets();
    // Load persisted retention policy & stats from data/retention.json
    this.loadRetention();
  }

  /** Sync .env secrets into the secretsStore for UI display */
  private syncEnvSecretsToStore(): void {
    const SECRET_PATTERNS = [
      /API_KEY/i, /SECRET/i, /TOKEN/i, /PASSWORD/i, /PRIVATE_KEY/i,
      /APP_ID/i, /APP_SECRET/i, /ENCRYPT_KEY/i, /VERIFICATION_TOKEN/i,
    ];
    for (const key of this.envSecrets.keys()) {
      if (!this.secretsStore.has(key) && SECRET_PATTERNS.some(p => p.test(key))) {
        this.secretsStore.set(key, {
          name: key,
          source: "env",
          createdAt: new Date().toISOString(),
          revoked: false,
          rotationVersion: 0,
        });
      }
    }
    // ★ R46（hermes redact_registered_vault_values）：把 .env 中的精确凭据值
    // 登记到派生文本脱敏器（摘要/会话搜索片段），使无前缀的裸凭据也无法
    // 从派生文本泄漏。每次配置加载/保存后再同步一次。
    registerDerivedExactSecrets(
      Array.from(this.envSecrets.keys())
        .filter((k) => SECRET_PATTERNS.some((p) => p.test(k)))
        .map((k) => this.envSecrets.get(k) || "")
        .filter((v) => v.length >= 4),
    );
  }

  /** Load persisted secrets from data/secrets.json */
  private loadPersistedSecrets(): void {
    try {
      const secretsFile = path.join(DATA_DIR, "secrets.json");
      if (fs.existsSync(secretsFile)) {
        const data = JSON.parse(fs.readFileSync(secretsFile, "utf-8"));
        if (data.secrets) {
          for (const s of data.secrets) {
            if (!this.secretsStore.has(s.name)) {
              this.secretsStore.set(s.name, s);
            }
          }
        }
        if (data.auditLog) {
          this.secretsAuditLog = data.auditLog;
        }
      }
    } catch { /* start fresh */ }
  }

  /** Persist retention policy & stats to data/retention.json */
  private persistRetention(): void {
    try {
      const retentionFile = path.join(DATA_DIR, "retention.json");
      const data = {
        policy: this.retentionPolicy,
        stats: this.retentionStats,
      };
      atomicWriteFileSync(retentionFile, JSON.stringify(data, null, 2));
    } catch (err) {
      console.debug("[ProtocolAdapter]", err instanceof Error ? err.message : String(err));
    }
  }

  /** Load retention policy & stats from data/retention.json */
  private loadRetention(): void {
    try {
      const retentionFile = path.join(DATA_DIR, "retention.json");
      if (fs.existsSync(retentionFile)) {
        const data = JSON.parse(fs.readFileSync(retentionFile, "utf-8"));
        if (data.policy) {
          // 安全：过滤原型污染危险键
          const safePolicy = this.sanitizeKeys(data.policy);
          Object.assign(this.retentionPolicy, safePolicy);
        }
        if (data.stats) {
          const safeStats = this.sanitizeKeys(data.stats);
          Object.assign(this.retentionStats, safeStats);
        }
      }
    } catch (err) {
      console.debug("[ProtocolAdapter] Failed to load retention:", err instanceof Error ? err.message : String(err));
    }
  }

  /** 过滤原型污染危险键 */
  private sanitizeKeys<T extends Record<string, unknown>>(obj: Record<string, unknown>): T {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k !== "__proto__" && k !== "constructor" && k !== "prototype") {
        result[k] = v;
      }
    }
    return result as T;
  }

  /** Persist secrets to data/secrets.json */
  private persistSecrets(): void {
    try {
      const secretsFile = path.join(DATA_DIR, "secrets.json");
      const data = {
        secrets: Array.from(this.secretsStore.values()),
        auditLog: this.secretsAuditLog,
      };
      atomicWriteFileSync(secretsFile, JSON.stringify(data, null, 2));
    } catch (err) { console.debug("[ProtocolAdapter]", err instanceof Error ? err.message : String(err)); }
  }

  /** Resolve ${VAR} references in LLM providers for runtime use */
  private resolveLLMProviders(providers: Record<string, unknown>[]): Record<string, unknown>[] {
    return providers.map((p) => ({
      ...p,
      apiKey: this.envSecrets.resolve(p.apiKey),
      config: p.config
        ? Object.fromEntries(
            Object.entries(p.config as Record<string, unknown>).map(([k, v]) => [k, this.envSecrets.resolve(v)])
          )
        : p.config,
    }));
  }

  /** 在已保存（且已解析 ${VAR} 引用）的提供商中，按 modelId 找到其所属提供商 */
  private findProviderForModel(modelId: string): Record<string, unknown> | undefined {
    const resolved = this.resolveLLMProviders(this.savedLLMProviders || []);
    return resolved.find(
      (p) =>
        (Array.isArray(p.models) && (p.models as string[]).includes(modelId)) ||
        p.selectedModel === modelId ||
        (p as Record<string, unknown>).model === modelId,
    );
  }

  /**
   * ★ M2（2026-12-21 审计）：执行模型切换——更新目标提供商的 selectedModel
   * 并重新下发生成器，使切换真正生效。返回 { previous, current }；未找到
   * 包含该模型的已保存提供商时返回 null。
   * /api/models/switch（HTTP 路径）与 capability-upgrader 的 model_switch
   * 升级动作（事件请求路径）共用此方法，保证两条路径行为一致。
   */
  switchModel(modelId: string): { previous: string; current: string } | null {
    const provider = this.findProviderForModel(modelId);
    if (!provider) return null;

    const previous = this.currentModelId;
    const updated = (this.savedLLMProviders || []).map((p) =>
      p.id === provider.id
        ? { ...p, selectedModel: modelId, enabled: true }
        : p,
    );
    configSaveGate.runExclusive(() => {
      this.savedLLMProviders = updated;
      this.persistLLMProviders(updated);
      this.applyLLMProviders(this.resolveLLMProviders(updated));
    });
    this.currentModelId = modelId;
    if (this.configRpcStore) {
      this.configRpcStore.set("llm.currentModel", modelId);
    }
    return { previous, current: modelId };
  }

  /**
   * ★ M2（2026-12-21 审计）：解析 capability-upgrader 模型切换请求的目标
   * 模型。suggestedCapability 是能力档位（如 "high"），不是模型标识——
   * 在已保存的已启用提供商中排除当前模型所属提供商，取 order 最高者
   * （运行时按 order 升序取首个为当前模型，order 最高即「更强大」的备选）
   * 的已选模型。无可用备选时返回 null，如实报告不可用而非虚构切换。
   */
  resolveCapabilitySwitchTarget(): string | null {
    const providers = (this.savedLLMProviders || []).filter((p) => p.enabled !== false);
    if (providers.length === 0) return null;

    const current = this.currentModelId;
    // ★ 2026-12-22 审计修复：排除条件补上 models 数组——与 findProviderForModel
    // 同口径。此前只比较 selectedModel/model，当当前模型属于某提供商的 models
    // 数组而其 selectedModel 是另一模型时，该提供商不被排除，升级动作会切到
    // 「当前提供商的另一模型」而非「其他提供商的更强大备选」，违背设计意图。
    const candidates = providers.filter(
      (p) =>
        p.selectedModel !== current &&
        p.model !== current &&
        !(Array.isArray(p.models) && (p.models as string[]).includes(current)),
    );
    if (candidates.length === 0) return null;

    const ordered = [...candidates].sort(
      (a, b) => Number(a.order ?? 0) - Number(b.order ?? 0),
    );
    const pick = ordered[ordered.length - 1];
    const modelId = (pick.selectedModel as string) || (pick.model as string);
    return modelId || null;
  }

  /**
   * ★ M2（2026-12-21 审计）：处理 capability-upgrader 的模型切换请求
   * （事件 "claude-code-tools:model-switch-requested"）。模型状态由本适配器
   * 独占管理，故在此消费并执行真实切换；失败仅记日志，不影响升级流程。
   */
  private handleModelSwitchRequest(data: { suggestedCapability?: unknown; reason?: unknown }): void {
    try {
      const target = this.resolveCapabilitySwitchTarget();
      if (!target) return;
      const result = this.switchModel(target);
      if (result) {
        process.stdout.write(
          `[ProtocolAdapter] Model switch requested by capability-upgrader (capability=${String(data.suggestedCapability)}): ${result.previous || "(none)"} → ${result.current}\n`,
        );
      }
    } catch (err) {
      process.stderr.write(
        `[ProtocolAdapter] Model switch request failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  /** Resolve ${VAR} references in channel configs for runtime use */
  private resolveChannelConfigs(channels: Record<string, unknown>[]): Record<string, unknown>[] {
    return channels.map((ch) => {
      const resolved: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(ch)) {
        resolved[key] = this.envSecrets.resolve(value);
      }
      // Also resolve nested settings
      if (ch.settings && typeof ch.settings === "object") {
        resolved.settings = Object.fromEntries(
          Object.entries(ch.settings as Record<string, unknown>).map(([k, v]) => [k, this.envSecrets.resolve(v)])
        );
      }
      return resolved;
    });
  }

  private persistLLMProviders(providers: Record<string, unknown>[]): void {
    try {
      atomicWriteFileSync(LLM_CONFIG_FILE, JSON.stringify({ providers }, null, 2));
    } catch (err) {
      process.stderr.write("[ProtocolAdapter] Failed to persist LLM config:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
    }
  }

  /**
   * 把 LLM 配置里的每模型单价（USD / 1M tokens）推给 TokenUsageTracker。
   * 未配置的模型不写入 → 成本按 0 计。每次加载/保存配置后调用，
   * tracker 会按新单价重算已有记录。
   */
  private syncModelPricingToUsageTracker(providers: Record<string, unknown>[]): void {
    try {
      const tracker = this.registry.resolveService<{
        setModelPricing?: (pricing: Record<string, { inputCostPerMillion: number; outputCostPerMillion: number }>) => void;
      }>("tokenUsageTracker");
      if (!tracker?.setModelPricing) return;

      const pricing: Record<string, { inputCostPerMillion: number; outputCostPerMillion: number }> = {};
      for (const provider of providers) {
        const providerId = typeof provider.id === "string" ? provider.id : "";
        if (!providerId) continue;
        const table = provider.modelPricing as Record<string, { inputPerMillion?: unknown; outputPerMillion?: unknown }> | undefined;
        if (!table || typeof table !== "object") continue;
        const models = Array.isArray(provider.models) ? provider.models : [];
        for (const model of models) {
          const modelId = String(model);
          const entry = table[modelId];
          if (!entry || typeof entry !== "object") continue;
          const input = Number(entry.inputPerMillion);
          const output = Number(entry.outputPerMillion);
          if (!Number.isFinite(input) && !Number.isFinite(output)) continue;
          pricing[`${providerId}/${modelId}`] = {
            inputCostPerMillion: Number.isFinite(input) ? Math.max(0, input) : 0,
            outputCostPerMillion: Number.isFinite(output) ? Math.max(0, output) : 0,
          };
        }
      }
      tracker.setModelPricing(pricing);
    } catch (err) {
      process.stderr.write(`[ProtocolAdapter] syncModelPricingToUsageTracker failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  /** Resolve ${VAR} references in image-gen providers for runtime use */
  private resolveImageGenProviders(providers: Record<string, unknown>[]): Record<string, unknown>[] {
    return providers.map((p) => ({
      ...p,
      apiKey: this.envSecrets.resolve(p.apiKey),
    }));
  }

  /** Resolve ${VAR} references in video-gen providers for runtime use */
  private resolveVideoGenProviders(providers: Record<string, unknown>[]): Record<string, unknown>[] {
    return providers.map((p) => ({
      ...p,
      apiKey: this.envSecrets.resolve(p.apiKey),
    }));
  }

  private persistImageGenProviders(providers: Record<string, unknown>[]): void {
    try {
      atomicWriteFileSync(IMAGE_GEN_CONFIG_FILE, JSON.stringify({ providers }, null, 2));
    } catch (err) {
      process.stderr.write("[ProtocolAdapter] Failed to persist image-gen config:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
    }
  }

  private persistVideoGenProviders(providers: Record<string, unknown>[]): void {
    try {
      atomicWriteFileSync(VIDEO_GEN_CONFIG_FILE, JSON.stringify({ providers }, null, 2));
    } catch (err) {
      process.stderr.write("[ProtocolAdapter] Failed to persist video-gen config:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
    }
  }

  private persistChannels(channels: Record<string, unknown>[]): void {
    try {
      atomicWriteFileSync(CHANNELS_CONFIG_FILE, JSON.stringify({ channels }, null, 2));
    } catch (err) {
      process.stderr.write("[ProtocolAdapter] Failed to persist channels config:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
    }
  }

  private applyLLMProviders(providers: Record<string, unknown>[]): void {
    const executor = this.registry.resolveService<{
      configureProviders(providers: Array<{
        id: string;
        name: string;
        enabled: boolean;
        order: number;
        provider: string;
        model: string;
        apiKey: string;
        baseURL: string;
        maxTokens: number;
        temperature: number;
        timeout: number;
        topP?: number;
      }>): void;
    }>("agentModelExecutor");

    if (!executor) return;

    const configs = providers
      .filter((p) => p.enabled)
      .map((p) => {
        const cfg = p.config as Record<string, unknown> | undefined;
        const maxTokensRaw = cfg?.maxTokens;
        const maxTokens = Math.max(
          1,
          typeof maxTokensRaw === "number" && Number.isFinite(maxTokensRaw) ? maxTokensRaw : 4096,
        );
        const temperatureRaw = cfg?.temperature;
        const temperature = typeof temperatureRaw === "number" && Number.isFinite(temperatureRaw) ? temperatureRaw : 0.3;
        const timeoutRaw = cfg?.timeout;
        const timeout = typeof timeoutRaw === "number" && Number.isFinite(timeoutRaw) ? timeoutRaw : DEFAULT_LLM_REQUEST_TIMEOUT_MS;
        const topPRaw = cfg?.topP;
        const topP = typeof topPRaw === "number" && Number.isFinite(topPRaw) ? topPRaw : 1;
        const orderRaw = p.order;
        const order = typeof orderRaw === "number" && Number.isFinite(orderRaw) ? orderRaw : 1;
        return {
          id: (p.id as string) || "",
          name: (p.name as string) || "",
          enabled: true,
          order,
          provider: (p.id as string) || "custom",
          model: (p.selectedModel as string) || (Array.isArray(p.models) ? String(p.models[0]) : "") || "",
          apiKey: (p.apiKey as string) || "",
          baseURL: (p.baseURL as string) || "",
          maxTokens,
          temperature,
          timeout,
          topP,
          models: Array.isArray(p.models) ? (p.models as string[]) : [],
        };
      });

    if (configs.length > 0) {
      executor.configureProviders(configs);
    }

    // Sync provider info to CopilotRouter so it knows user's LLM config order
    const copilotRouter = this.registry.resolveService<{
      updateUserProviders(providers: Array<{ id: string; name: string; enabled: boolean; order: number; selectedModel: string; baseURL: string }>): void;
    }>("copilotRouter");
    if (copilotRouter) {
      copilotRouter.updateUserProviders(
        providers.map((p) => {
          const orderRaw = p.order;
          const order = typeof orderRaw === "number" && Number.isFinite(orderRaw) ? orderRaw : 1;
          return {
            id: (p.id as string) || "",
            name: (p.name as string) || "",
            enabled: (p.enabled as boolean) ?? false,
            order,
            selectedModel: (p.selectedModel as string) || "",
            baseURL: (p.baseURL as string) || "",
          };
        })
      );
    }
  }

  private async applyChannels(channels: Record<string, unknown>[]): Promise<void> {
    const channelManager = this.registry.resolveService<{
      registerChannel(config: ChannelConfig): void;
      attachAdapter(adapter: ChannelAdapter): Promise<void>;
      detachAdapter(type: ChannelType): Promise<void>;
      getAdapter(type: ChannelType): ChannelAdapter | undefined;
    }>("channelManager");

    if (!channelManager) return;

    for (const ch of channels) {
      const type = (ch.type as ChannelType) || "";
      const enabled = ch.enabled === true;

      // Merge top-level channel fields into settings (channels.json stores appId/appSecret at top level)
      const rawSettings = (ch.settings as Record<string, unknown>) || {};
      const settings: Record<string, unknown> = { ...rawSettings };
      const knownMetaKeys = new Set(["id", "name", "type", "enabled", "label", "dmPolicy", "allowFrom", "blockFrom", "settings"]);
      for (const [key, value] of Object.entries(ch)) {
        if (!knownMetaKeys.has(key) && value !== undefined && value !== "") {
          settings[key] = value;
        }
      }

      // Register channel config
      const config: ChannelConfig = {
        type,
        enabled,
        label: (ch.label as string) || (ch.name as string) || type,
        dmPolicy: (ch.dmPolicy as "open" | "pairing" | "closed") || "open",
        allowFrom: Array.isArray(ch.allowFrom) ? ch.allowFrom as string[] : [],
        blockFrom: Array.isArray(ch.blockFrom) ? ch.blockFrom as string[] : [],
        settings,
      };
      channelManager.registerChannel(config);

      if (!enabled) {
        // 禁用通道：停掉可能仍在运行的旧实例
        await channelManager.detachAdapter(type).catch((err: unknown) => {
          process.stderr.write(`[ProtocolAdapter] detach disabled ${type} failed: ${String(err)}\n`);
        });
        continue;
      }

      // ★ 审计 2026-12-24（P1）：applyChannels 此前每 enable 都 new 一个适配器
      //   直接 attach（覆盖 Map 引用、旧实例不 stop），改 enabled:false 也不停旧
      //   bot → 旧适配器持续轮询/收发（Telegram 双 getUpdates 冲突、消息重复投递）。
      //   先 detach（内部 stop + delete，无实例时为空操作）再挂新实例。
      if (enabled) {
        // 先停掉同类型旧实例（WebUI 保存配置会整批重放 applyChannels）
        await channelManager.detachAdapter(type).catch((err: unknown) => {
          process.stderr.write(`[ProtocolAdapter] detach ${type} before reattach failed: ${String(err)}\n`);
        });
        let adapter: ChannelAdapter | undefined;

        switch (type) {
          case "feishu": {
            if (settings.appId && settings.appSecret) {
              adapter = new FeishuAdapter(config);
            }
            break;
          }
          case "matrix": {
            if (settings.homeserver) {
              adapter = new MatrixAdapter(config);
            }
            break;
          }
          case "dingtalk": {
            if (settings.appKey && settings.appSecret) {
              adapter = new DingtalkAdapter(config);
            }
            break;
          }
          case "qq": {
            if (settings.appId && settings.token) {
              adapter = new QQAdapter(config);
            }
            break;
          }
          case "weibo": {
            if (settings.appKey && settings.appSecret) {
              adapter = new WeiboAdapter(config);
            }
            break;
          }
          case "telegram": {
            if (settings.botToken) {
              adapter = new TelegramAdapter(config.settings as unknown as TelegramConfig);
            }
            break;
          }
          case "discord": {
            if (settings.botToken) {
              adapter = new DiscordAdapter(config.settings as unknown as DiscordConfig);
            }
            break;
          }
          case "slack": {
            if (settings.botToken) {
              adapter = new SlackAdapter(config.settings as unknown as SlackConfig);
            }
            break;
          }
          case "whatsapp": {
            if (settings.phoneNumberId && settings.accessToken) {
              adapter = new WhatsAppAdapter(config.settings as unknown as WhatsAppConfig);
            }
            break;
          }
          case "wechat": {
            if (settings.mode) {
              adapter = new WeChatAdapter(config);
            }
            break;
          }
          // Other channel types can be added here
        }

        if (adapter) {
          channelManager.attachAdapter(adapter).catch((err: unknown) => {
            process.stderr.write(`[ProtocolAdapter] Failed to attach ${type} adapter:` + " " + err + "\n");
          });
          process.stdout.write(`[ProtocolAdapter] Applied channel: ${type} (enabled=${enabled})\n`);
        } else if (["feishu", "matrix", "dingtalk", "qq", "weibo", "telegram", "discord", "slack", "whatsapp", "wechat"].includes(type)) {
          process.stderr.write(`[ProtocolAdapter] Channel ${type} is enabled but missing required settings\n`);
        }
      }
    }
  }

  private authProvider: {
    generateToken(userId: string, roles?: string[]): string;
    generateRefreshToken(userId: string, roles?: string[]): string;
    verifyToken(token: string): { userId: string; roles: string[]; type?: "refresh" };
  } | null = null;

  private getAuthProvider(): typeof this.authProvider {
    if (!this.authProvider) {
      this.authProvider = this.registry.resolveService("authProvider") || null;
    }
    return this.authProvider;
  }

  private deadLetterQueue: DeadLetterQueue | null = null;
  private healthAggregator: HealthAggregator | null = null;
  private replyReferenceManager: ReplyReferenceManager | null = null;
  private messageTemplateEngine: MessageTemplateEngine | null = null;
  /** 消息模板的元数据（name/description/category/variables 等），与 MessageTemplateEngine 的 id→content 配对使用 */
  private templateMetadata = new Map<string, {
    name: string; description: string; category: string;
    variables: string[]; createdAt: string; updatedAt: string;
  }>();

  private secretsStore: Map<string, any> = new Map();
  private secretsAuditLog: Array<any> = [];
  private configRpcStore: Map<string, any> = new Map();
  private configRpcInitialized = false;
  private configRpcWatchers: Map<string, Array<{ subscriptionId: string }>> = new Map();
  private modelsStore: Map<string, any> = new Map();
  private currentModelId: string = "";
  private retentionPolicy: any = {
    maxAgeDays: 30, maxInactiveDays: 7,
    maxSessions: 1000, maxMessagesPerSession: 500,
    enabled: true,
  };
  private retentionStats: any = {
    totalSessions: 0, expiredSessions: 0,
    cleanedUp: 0, lastRun: "",
  };
  private migrationsStore: Map<string, any> = new Map();
  private configSnapshots: Map<string, { config: any; timestamp: string }> = new Map();
  private migrationVersion: number = 0;
  private migrationDataDir: string = "";
  private doctorIssues: Array<any> = [];

  /** 添加审计日志条目，并保持日志不超过 1000 条上限。 */
  private addSecretsAuditEntry(entry: any): void {
    this.secretsAuditLog.push(entry);
    while (this.secretsAuditLog.length > 1000) {
      this.secretsAuditLog.shift();
    }
  }

  /**
   * Initialize migration system: load persisted records and detect version changes.
   */
  initMigrations(dataDir: string, currentVersion: string): void {
    this.migrationDataDir = dataDir;
    // Load persisted migration records
    try {
      const fs = require("fs");
      const path = require("path");
      const migrationFile = path.join(dataDir, "migrations.json");
      if (fs.existsSync(migrationFile)) {
        const saved = JSON.parse(fs.readFileSync(migrationFile, "utf-8"));
        if (saved.migrations) {
          for (const m of saved.migrations) {
            this.migrationsStore.set(m.id, m);
          }
        }
        this.migrationVersion = saved.version || 0;
      }
    } catch (err) { /* start fresh */ process.stderr.write('[ProtocolAdapter] migration store corrupt: ' + err + '\n'); }

    // Detect version change and create migration record
    try {
      const fs = require("fs");
      const path = require("path");
      const versionFile = path.join(dataDir, "last-version.txt");
      let lastVersion = "";
      if (fs.existsSync(versionFile)) {
        lastVersion = fs.readFileSync(versionFile, "utf-8").trim();
      }
      if (lastVersion && lastVersion !== currentVersion) {
        const id = `migration-${lastVersion}-to-${currentVersion}-${Date.now()}`;
        const now = new Date().toISOString();
        const migration = {
          id,
          fromVersion: lastVersion,
          toVersion: currentVersion,
          status: "completed",
          startedAt: now,
          completedAt: now,
          changes: [
            { action: "version_upgrade", path: "system.version", description: `Version upgraded from ${lastVersion} to ${currentVersion}`, from: lastVersion, to: currentVersion },
          ],
        };
        this.migrationsStore.set(id, migration);
        this.migrationVersion++;
        this.persistMigrations();
      }
      // Save current version
      atomicWriteFileSync(versionFile, currentVersion);
    } catch (err) { console.debug("[ProtocolAdapter]", err instanceof Error ? err.message : String(err)); }
  }

  private persistMigrations(): void {
    try {
      if (!this.migrationDataDir) return;
      const migrationFile = path.join(this.migrationDataDir, "migrations.json");
      const data = {
        version: this.migrationVersion,
        migrations: Array.from(this.migrationsStore.values()),
      };
      atomicWriteFileSync(migrationFile, JSON.stringify(data, null, 2));
    } catch { /* non-critical */ }
  }

  private getDeadLetterQueue(): DeadLetterQueue {
    if (!this.deadLetterQueue) {
      this.deadLetterQueue = this.registry.resolveService("deadLetterQueue") || new DeadLetterQueue();
    }
    return this.deadLetterQueue;
  }

  private getHealthAggregator(): HealthAggregator {
    if (!this.healthAggregator) {
      this.healthAggregator = this.registry.resolveService("healthAggregator") || new HealthAggregator();
    }
    return this.healthAggregator;
  }

  private getReplyReferenceManager(): ReplyReferenceManager {
    if (!this.replyReferenceManager) {
      this.replyReferenceManager = this.registry.resolveService("replyReferenceManager") || new ReplyReferenceManager();
    }
    return this.replyReferenceManager;
  }

  private getMessageTemplateEngine(): MessageTemplateEngine {
    if (!this.messageTemplateEngine) {
      this.messageTemplateEngine = this.registry.resolveService("messageTemplateEngine") || new MessageTemplateEngine();
    }
    return this.messageTemplateEngine;
  }

  private handleError(err: unknown, res: Response, defaultMsg: string): void {
    const isProduction = process.env.NODE_ENV === "production";
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[ProtocolAdapter] ${defaultMsg}:` + " " + message + "\n");
    res.status(500).json({
      error: defaultMsg,
      ...(isProduction ? {} : { message }),
    });
  }

  private runConfigDiagnostics(): Array<{ path: string; severity: string; message: string; suggestion?: any; currentValue?: any }> {
    const issues: Array<{ path: string; severity: string; message: string; suggestion?: any; currentValue?: any }> = [];
    const config = this.registry.resolveService<any>("config");
    const authConfig = config?.get?.("auth") || config?.auth;
    if (authConfig) {
      if (!authConfig.jwtSecret || /change|dev|secret/i.test(authConfig.jwtSecret)) {
        issues.push({ path: "auth.jwtSecret", severity: "error", message: "JWT 密钥使用默认值或弱密码，存在安全风险", suggestion: "设置强随机密钥（至少16位）", currentValue: "******" });
      }
    }
    const gatewayConfig = config?.get?.("gateway") || config?.gateway;
    if (gatewayConfig) {
      if (gatewayConfig.enableMCP === false && gatewayConfig.enableREST === false) {
        issues.push({ path: "gateway.enableMCP", severity: "warning", message: "MCP 和 REST API 均已禁用，外部无法访问", suggestion: "至少启用一种通信协议" });
      }
    }
    const llmProviders = this.savedLLMProviders || [];
    if (llmProviders.length === 0) {
      issues.push({ path: "llm.providers", severity: "error", message: "未配置任何 LLM 提供商，Agent 无法工作", suggestion: "至少配置一个 LLM 提供商" });
    } else {
      for (const p of llmProviders) {
        if (!p.apiKey || p.apiKey === "" || p.apiKey === "sk-xxx") {
          issues.push({ path: `llm.providers.${p.id || p.name}.apiKey`, severity: "error", message: `LLM 提供商 "${p.name || p.id}" 未配置 API Key`, suggestion: "设置有效的 API Key" });
        }
      }
    }
    const channels = this.savedChannels || [];
    if (channels.length === 0) {
      issues.push({ path: "channels", severity: "warning", message: "未配置任何消息通道", suggestion: "配置至少一个消息通道（如微信、Telegram）" });
    }
    return issues;
  }

  private ensureConfigRpcInitialized(): void {
    if (this.configRpcInitialized) return;
    this.configRpcInitialized = true;
    const config = this.registry.resolveService<any>("config");
    if (config?.get) {
      try {
        const allConfig = config.getAll?.() || {};
        for (const key of Object.keys(allConfig)) {
          this.configRpcStore.set(key, allConfig[key]);
        }
      } catch {
        try {
          const sections = ["server", "auth", "gateway", "persona", "agent", "sandbox", "memory", "security", "evolution"];
          for (const section of sections) {
            const val = config.get(section);
            if (val) this.configRpcStore.set(section, val);
          }
        } catch (err) {
          process.stderr.write(`[ProtocolAdapter] Config RPC store update failed: ${err instanceof Error ? err.message : String(err)}\n`);
        }
      }
    }
    if (this.savedLLMProviders && this.savedLLMProviders.length > 0) {
      this.configRpcStore.set("llm.providers", this.savedLLMProviders);
    }
    if (this.savedChannels && this.savedChannels.length > 0) {
      this.configRpcStore.set("channels.list", this.savedChannels);
    }
  }

  mountREST(app: Express): void {
    const ha = this.getHealthAggregator();
    const services = [
      { name: "eventBus", type: "service" as const },
      { name: "sessionManager", type: "service" as const },
      { name: "pluginManager", type: "service" as const },
      { name: "skillManager", type: "service" as const },
      { name: "permissionManager", type: "service" as const },
      { name: "memoryHub", type: "service" as const },
      { name: "evolutionEngine", type: "service" as const },
    ];
    for (const svc of services) {
      const instance = this.registry.resolveService<any>(svc.name);
      if (instance && !ha.getComponent(svc.name)) {
        ha.registerComponent(
          svc.name,
          svc.type,
          async () => {
            try {
              if (instance.healthCheck) {
                const result = await instance.healthCheck();
                return { ok: !!result, responseTimeMs: 0 };
              }
              return { ok: true, responseTimeMs: 0 };
            } catch {
              return { ok: false, error: "Health check failed", responseTimeMs: 0 };
            }
          },
        );
      }
    }
    ha.startPolling();

    app.post("/api/auth/login", (req: Request, res: Response) => {
      try {
        const { username, password } = req.body || {};
        if (!username || !password) {
          res.status(400).json({ error: "Username and password are required" });
          return;
        }
        if (typeof username !== "string" || typeof password !== "string") {
          res.status(400).json({ error: "Username and password must be strings" });
          return;
        }
        if (username.length > 128 || password.length > 256) {
          res.status(400).json({ error: "Username or password too long" });
          return;
        }

        const auth = this.getAuthProvider();
        if (!auth) {
          res.status(503).json({ error: "Authentication service not available" });
          return;
        }

        const token = auth.generateToken(username);
        const refreshToken = auth.generateRefreshToken(username);
        res.json({ token, refreshToken, expiresIn: "24h" });
      } catch (err) {
        this.handleError(err, res, "Login failed");
      }
    });

    app.post("/api/auth/register", (req: Request, res: Response) => {
      try {
        const { username, password } = req.body || {};
        if (!username || !password) {
          res.status(400).json({ error: "Username and password are required" });
          return;
        }
        if (typeof username !== "string" || typeof password !== "string") {
          res.status(400).json({ error: "Username and password must be strings" });
          return;
        }
        if (username.length < 3 || username.length > 64) {
          res.status(400).json({ error: "Username must be 3-64 characters" });
          return;
        }
        if (password.length < 8 || password.length > 128) {
          res.status(400).json({ error: "Password must be 8-128 characters" });
          return;
        }

        const auth = this.getAuthProvider();
        if (!auth) {
          res.status(503).json({ error: "Authentication service not available" });
          return;
        }

        const token = auth.generateToken(username, ["user"]);
        res.status(201).json({ token, userId: username });
      } catch (err) {
        this.handleError(err, res, "Registration failed");
      }
    });

    app.get("/api/auth/check", (req: Request, res: Response) => {
      const auth = this.getAuthProvider();
      if (!auth) {
        res.json({ authenticated: true });
        return;
      }
      const webUiToken = process.env.WEB_UI_TOKEN || "";
      if (!webUiToken) {
        res.json({ authenticated: true });
        return;
      }
      const cookieHeader = req.headers.cookie || "";
      const cookies = cookieHeader.split(";").reduce<Record<string, string>>((acc, c) => {
        const [k, ...v] = c.trim().split("=");
        if (k) acc[k] = decodeURIComponent(v.join("="));
        return acc;
      }, {});
      const tokenFromCookie = cookies["web_ui_token"];
      // 使用常量时间比较防止计时攻击逐字节枚举 token
      const tokensMatch = tokenFromCookie && webUiToken && tokenFromCookie.length === webUiToken.length
        ? crypto.timingSafeEqual(Buffer.from(tokenFromCookie), Buffer.from(webUiToken))
        : false;
      if (tokensMatch) {
        res.json({ authenticated: true });
      } else {
        res.status(401).json({ authenticated: false, error: "Invalid or missing token" });
      }
    });

    // 掩码 skill.config 中的敏感值（API Key / Token / Secret 等），
    // 防止通过 /api/skills 与 /api/skills/:id 泄露真实凭证。
    // 规则：键名匹配 ENV_VAR 模式（大写+下划线，3 字符以上）或包含敏感关键词；
    // 值非空且非掩码占位符时，替换为 "****"。
    const maskSkillConfig = (skill: any): any => {
      if (!skill || typeof skill !== "object") return skill;
      const cfg = skill.config;
      if (!cfg || typeof cfg !== "object") return skill;
      const SENSITIVE_KEY = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|AUTH)/i;
      const ENV_VAR = /^[A-Z][A-Z0-9_]{2,}$/;
      const masked: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(cfg)) {
        if (v === undefined || v === null || v === "") { masked[k] = v; continue; }
        const isSensitive = ENV_VAR.test(k) || SENSITIVE_KEY.test(k);
        if (isSensitive && typeof v === "string") {
          masked[k] = v.includes("****") ? v : "****";
        } else {
          masked[k] = v;
        }
      }
      return { ...skill, config: masked };
    };

    app.get("/api/skills", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          listSkills(): Promise<unknown[]>;
          searchLocalSkills(query: Record<string, unknown>): Promise<unknown>;
          searchRemoteSkills(query: Record<string, unknown>): Promise<unknown>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }

        // If keyword parameter is provided, perform search
        const keyword = req.query.keyword as string;
        if (keyword) {
          const query = { keyword, limit: Math.max(1, Math.min(parseInt(String(req.query.limit), 10) || 20, 1000)) };
          const localResults = await skillManager.searchLocalSkills(query);
          const remoteResults = await skillManager.searchRemoteSkills(query);
          res.json({
            success: true,
            keyword,
            local: localResults,
            remote: remoteResults
          });
          return;
        }

        // Otherwise list all installed skills with optional sorting
        const skills = await skillManager.listSkills();
        const sortBy = req.query.sortBy as string;
        const sortOrder = req.query.sortOrder as string;

        if (sortBy && Array.isArray(skills)) {
          const sorted = [...skills].sort((a: any, b: any) => {
            let valA: any, valB: any;
            switch (sortBy) {
              case "name":
                valA = (a.name || "").toLowerCase();
                valB = (b.name || "").toLowerCase();
                break;
              case "category":
                valA = a.category || "zzz";
                valB = b.category || "zzz";
                break;
              case "status":
                valA = a.lifecycle?.status || "zzz";
                valB = b.lifecycle?.status || "zzz";
                break;
              case "invocations":
                valA = a.stats?.invocationCount || 0;
                valB = b.stats?.invocationCount || 0;
                break;
              case "rating":
                valA = a.stats?.userRating || 0;
                valB = b.stats?.userRating || 0;
                break;
              case "updated":
                valA = a.lifecycle?.lastUpdated || "";
                valB = b.lifecycle?.lastUpdated || "";
                break;
              default:
                return 0;
            }
            const cmp = valA < valB ? -1 : valA > valB ? 1 : 0;
            return sortOrder === "desc" ? -cmp : cmp;
          });
          res.json(sorted.map((s: any) => maskSkillConfig(s)));
          return;
        }

        res.json(Array.isArray(skills) ? skills.map((s: any) => maskSkillConfig(s)) : skills);
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/skills/check-updates", async (_req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          checkUpdates(): Promise<{
            updates: Array<{ skillId: string; skillName: string; currentVersion: string; latestVersion: string }>;
            upToDate: string[];
            unchecked: string[];
          }>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const result = await skillManager.checkUpdates();
        // R32：三态透传——unchecked 表示远端不可达/查无条目，绝不能折叠成
        // 「已是最新」；updatesAvailable 保留旧字段名兼容既有 CLI 消费者。
        res.json({
          updatesAvailable: result.updates,
          updates: result.updates,
          upToDate: result.upToDate,
          unchecked: result.unchecked,
        });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ── Optional skills：列出不默认启用的较重/小众技能 ──
    // 必须定义在 /api/skills/:id 之前，否则 "optional" 会被当作 :id 参数
    app.get("/api/skills/optional", async (_req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          listOptionalSkills(): Promise<Array<{ name: string; description: string; version: string; installed: boolean }>>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const optionalSkills = await skillManager.listOptionalSkills();
        res.json({ optionalSkills });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });



    // GET /api/skills/lineage-stats — 技能版本血缘 DAG 统计
    // 必须在 /api/skills/:id 之前注册，否则 "lineage-stats" 被当作 :id 匹配。
    app.get("/api/skills/lineage-stats", (_req: Request, res: Response) => {
      try {
        const skillMgr = this.registry.resolveService<{ getLineageStats?: () => unknown }>("skillManager");
        if (!skillMgr) {
          res.status(503).json({ error: "skillManager not available" });
          return;
        }
        if (!skillMgr.getLineageStats) {
          res.json({ enabled: false, totalLineages: 0, activeLineages: 0, roots: 0 });
          return;
        }
        const stats = skillMgr.getLineageStats();
        res.json({
          enabled: true,
          registered: true,
          wired: true,
          note: "lineage recorded on skill install/extraction (SkillManager) and on evolution apply (EvolutionApplier)",
          ...(stats as object || {}),
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    app.get("/api/skills/:id", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          getSkill(id: string): Promise<unknown>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const skill = await skillManager.getSkill(String(req.params.id));
        if (!skill) {
          res.status(404).json({ error: "Skill not found" });
          return;
        }
        res.json(maskSkillConfig(skill));
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/skills/install", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          installSkill(path: string, force?: boolean): Promise<unknown>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const skillPath = (req.body.path as string) || "";
        if (!skillPath) {
          res.status(400).json({ error: "Skill path is required (body.path)" });
          return;
        }
        // Round 10: 安装重试逻辑 — 对瞬时失败重试一次
        let lastErr: unknown = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const installed = await skillManager.installSkill(skillPath);
            res.json({ success: true, skill: installed, retries: attempt });
            return;
          } catch (err) {
            lastErr = err;
            const msg = String(err);
            // 仅对瞬时性错误重试（网络/IO/锁竞争），安全扫描失败不重试
            const isTransient = /ECONN|ETIMEDOUT|ENOTFOUND|ECONNRESET|EAI_AGAIN|lock|busy|temp/i.test(msg)
              && !/security|injection|exfiltration|critical/i.test(msg);
            if (!isTransient || attempt === 1) break;
            // 短暂等待后重试
            await new Promise((r) => setTimeout(r, 300));
          }
        }
        res.status(500).json({ error: String(lastErr) });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/skills/refresh", async (_req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          scanAndInstall(dir: string): Promise<{ installed: unknown[]; skipped: string[] }>;
          getDataSkillsDir(): string;
          getBundledSkillsDir(): string;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        // ★ R29（A2，举一反三）：扫描根取 skillManager 的公开访问器（单一真相，
        // 尊重 EvoClaw_DATA_DIR、__dirname 相对 dist/src 均正确）。旧实现 cwd 相对
        // 拼 "../../data/skills"，从 repo 根启动时解析到 /home/chy/data/skills（错树），
        // 刷新按钮扫不到任何技能。与 server 启动扫描（index.ts）同口径。
        const skillsDir = skillManager.getDataSkillsDir();
        const bundledSkillsDir = skillManager.getBundledSkillsDir();
        const dirsToScan: string[] = [skillsDir];
        if (fs.existsSync(bundledSkillsDir)) {
          dirsToScan.push(bundledSkillsDir);
        }
        let totalInstalled = 0;
        let totalSkipped = 0;
        const details: Array<{ dir: string; installed: number; skipped: number }> = [];
        for (const dir of dirsToScan) {
          try {
            const result = await skillManager.scanAndInstall(dir);
            totalInstalled += result.installed.length;
            totalSkipped += result.skipped.length;
            details.push({ dir, installed: result.installed.length, skipped: result.skipped.length });
          } catch (err) {
            process.stderr.write(`[Gateway] Skill refresh scan failed for "${dir}":` + " " + err + "\n");
            details.push({ dir, installed: 0, skipped: 0 });
          }
        }
        res.json({
          installed: totalInstalled,
          skipped: totalSkipped,
          details,
        });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ── Optional skills：安装一个不默认启用的较重/小众技能 ──
    // 从 packages/skills/optional/ 复制到 data/skills/ 并激活
    app.post("/api/skills/install-optional", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          installOptionalSkill(skillName: string): Promise<unknown>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const skillName = (req.body.name as string) || (req.body.skillName as string) || "";
        if (!skillName) {
          res.status(400).json({ error: "Skill name is required (body.name or body.skillName)" });
          return;
        }
        const installed = await skillManager.installOptionalSkill(skillName);
        res.json({ success: true, skill: installed });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ── Delete a single skill ──
    app.delete("/api/skills/:id", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          uninstallSkill(id: string): Promise<void>;
          getSkill(id: string): Promise<{ id: string; name: string; installPath: string } | undefined>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const skillId = req.params.id as string;
        const skill = await skillManager.getSkill(skillId);
        if (!skill) {
          res.status(404).json({ error: `Skill "${skillId}" not found` });
          return;
        }
        await skillManager.uninstallSkill(skillId);
        res.json({ success: true, name: skill.name });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ── Batch delete skills ──
    app.post("/api/skills/batch-delete", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          uninstallSkill(id: string): Promise<void>;
          getSkill(id: string): Promise<{ id: string; name: string } | undefined>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const skillIds: string[] = req.body.skillIds || [];
        const success: string[] = [];
        const failed: Array<{ id: string; reason: string }> = [];
        for (const id of skillIds) {
          try {
            const skill = await skillManager.getSkill(id);
            if (!skill) {
              failed.push({ id, reason: "Not found" });
              continue;
            }
            await skillManager.uninstallSkill(id);
            success.push(id);
          } catch (err) {
            failed.push({ id, reason: String(err) });
          }
        }
        res.json({ success, failed, total: skillIds.length });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.put("/api/skills/:id/config", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          getSkill(id: string): Promise<{ id: string; config: Record<string, unknown>; name: string } | undefined>;
          saveSkillConfig(id: string, config: Record<string, unknown>): boolean;
        }>("skillManager");
        const skillId = req.params.id as string;
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const skill = await skillManager.getSkill(skillId);
        if (!skill) {
          res.status(404).json({ error: "Skill not found" });
          return;
        }
        const incomingConfig = req.body.config || {};
        const saved = skillManager.saveSkillConfig(skillId, incomingConfig as Record<string, unknown>);
        if (!saved) {
          res.status(500).json({ error: "Failed to persist skill config" });
          return;
        }
        res.json({ success: true, skill });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/skills/translate", async (_req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          checkAndTranslateInstalledSkills(): Promise<{ checked: number; translated: number }>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const result = await skillManager.checkAndTranslateInstalledSkills();
        res.json({ success: true, ...result });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/skills/:id/evolution", async (req: Request, res: Response) => {
      try {
        const skillCurator = this.registry.resolveService<{
          getSkillEvolution(skillId: string): unknown;
          getAllEvolutions(): unknown[];
          getEvolutionStats(): Record<string, unknown>;
        }>("skillCurator");
        if (!skillCurator) {
          res.status(503).json({ error: "Skill curator not available" });
          return;
        }
        const skillId = String(req.params.id);
        const evolution = skillCurator.getSkillEvolution(skillId);
        if (!evolution) {
          res.status(404).json({ error: "Skill evolution not found" });
          return;
        }
        res.json({ success: true, evolution });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/skills/curate", async (req: Request, res: Response) => {
      try {
        const skillCurator = this.registry.resolveService<{
          extractSkillFromSolution(task: string, solution: string, context: Record<string, unknown>): Promise<unknown>;
        }>("skillCurator");
        if (!skillCurator) {
          res.status(503).json({ error: "Skill curator not available" });
          return;
        }
        const { task, solution, context } = req.body || {};
        if (!task || !solution) {
          res.status(400).json({ error: "task and solution are required" });
          return;
        }
        const skill = await skillCurator.extractSkillFromSolution(
          task,
          solution,
          context || {}
        );
        res.json({ success: true, skill });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/skills/:id/translate", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          getSkill(id: string): Promise<{ id: string; name: string; description: string; installPath: string; body: { instructions: string; examples: string[] }; i18n?: Record<string, unknown> } | undefined>;
          getLocalizationService(): { checkAndTranslateSkill(skill: { name: string; description: string; installPath: string; body: { instructions: string; examples: string[] }; i18n?: Record<string, unknown> }): Promise<Record<string, unknown> | undefined> };
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const skill = await skillManager.getSkill(String(req.params.id));
        if (!skill) {
          res.status(404).json({ error: "Skill not found" });
          return;
        }
        const localization = skillManager.getLocalizationService();
        const i18n = await localization.checkAndTranslateSkill(skill);
        res.json({ success: true, i18n });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/skills/:id/validate-config", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          validateSkillConfig(id: string): Promise<{ valid: boolean; errors: string[]; warnings: string[] }>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const result = await skillManager.validateSkillConfig(String(req.params.id));
        res.json(result);
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/skills/:id/health-check", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          checkSkillHealth(id: string): Promise<unknown>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const result = await skillManager.checkSkillHealth(String(req.params.id));
        if (!result) {
          res.status(404).json({ error: "Skill not found" });
          return;
        }
        res.json({ success: true, health: result });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/skills/:id/upgrade", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          upgradeSkill(id: string): Promise<{ success: boolean; message: string; newVersion?: string }>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const result = await skillManager.upgradeSkill(String(req.params.id));
        res.json(result);
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/skills/batch-upgrade", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          upgradeSkill(id: string): Promise<{ success: boolean; message: string; newVersion?: string }>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const { skillIds } = req.body || {};
        if (!Array.isArray(skillIds) || skillIds.length === 0) {
          res.status(400).json({ error: "skillIds array is required" });
          return;
        }
        const results: Array<{ skillId: string; success: boolean; message: string; newVersion?: string }> = [];
        for (const skillId of skillIds) {
          try {
            const result = await skillManager.upgradeSkill(String(skillId));
            results.push({ skillId: String(skillId), ...result });
          } catch (err) {
            results.push({
              skillId: String(skillId),
              success: false,
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }
        res.json({ success: true, results });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ============ ClawHub Marketplace Routes ============

    app.get("/api/marketplace/search", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          searchMarketplace(query: string, category?: string): { packages: unknown[]; total: number };
          getMarketplace(): {
            refreshCatalog(): Promise<number>;
            searchRemote(query: string, limit?: number): Promise<Array<{
              slug: string; displayName: string; summary?: string; version?: string; updatedAt?: number;
              metaContent?: {
                Files?: string[]; Keywords?: string[]; License?: string; DisplayDescription?: string;
                owner?: string; skillMd?: string;
                latest?: { commit?: string | null; publishedAt?: number; version?: string };
              } | null;
            }>>;
          };
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const q = (req.query.q as string) || "";
        if (!q) {
          res.status(400).json({ error: "Query parameter 'q' is required" });
          return;
        }

        // 1) 优先走 ClawHub 官方搜索 API（GET /api/v1/search?q=...）
        let refreshError: string | undefined;
        try {
          const remoteResults = await skillManager.getMarketplace().searchRemote(q, 20);
          // 透传给前端：含 metaContent（skillMd/owner/License 等）供详情面板直接展示
          const results = remoteResults.map((r) => ({
            slug: r.slug,
            name: r.slug,
            displayName: r.displayName,
            summary: r.summary ?? "",
            version: r.version ?? "",
            updatedAt: r.updatedAt,
            owner: r.metaContent?.owner ?? "",
            license: r.metaContent?.License ?? "",
            keywords: r.metaContent?.Keywords ?? [],
            files: r.metaContent?.Files ?? [],
            skillMd: r.metaContent?.skillMd ?? "",
            displayDescription: r.metaContent?.DisplayDescription ?? "",
          }));
          res.json({ success: true, results, total: results.length, partial: false });
          return;
        } catch (err: unknown) {
          refreshError = err instanceof Error ? err.message : String(err);
          process.stderr.write(`[ProtocolAdapter] Remote search failed, falling back to local catalog: ${refreshError}\n`);
        }

        // 2) 回退：刷新本地 catalog 后用本地过滤搜索
        const staleCount = await skillManager.getMarketplace().refreshCatalog().catch((err: unknown) => {
          refreshError = err instanceof Error ? err.message : String(err);
          return -1;
        });
        const searchResult = skillManager.searchMarketplace(q);
        res.json({
          success: true,
          results: searchResult.packages,
          total: searchResult.total,
          partial: staleCount < 0,
          refreshError,
        });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // 调试端点：检查 ClawHub registry 连通性和响应格式
    app.get("/api/marketplace/debug", async (_req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          getMarketplace(): { searchRemote(query: string, limit?: number): Promise<unknown[]> };
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const debug: { tests: Array<{ query: string; ok: boolean; count: number; error?: string; sample?: unknown }> } = { tests: [] };
        for (const q of ["brainstorming", "*", "trace"]) {
          try {
            const results = await skillManager.getMarketplace().searchRemote(q, 3);
            debug.tests.push({ query: q, ok: true, count: results.length, sample: results[0] });
          } catch (err: unknown) {
            debug.tests.push({ query: q, ok: false, count: 0, error: err instanceof Error ? err.message : String(err) });
          }
        }
        res.json(debug);
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/marketplace/install", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          installFromMarketplace(skillName: string): Promise<unknown>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const name = req.body.name as string;
        if (!name) {
          res.status(400).json({ error: "Skill name is required (body.name)" });
          return;
        }
        // Round 10: marketplace 安装重试逻辑 — 网络下载易失败，重试一次
        let lastErr: unknown = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const skill = await skillManager.installFromMarketplace(name);
            res.json({ success: true, skill, retries: attempt });
            return;
          } catch (err) {
            lastErr = err;
            const msg = String(err);
            // 安全扫描失败不重试
            if (/security|injection|exfiltration|critical/i.test(msg)) break;
            // 非瞬时错误不重试
            const isTransient = /ECONN|ETIMEDOUT|ENOTFOUND|ECONNRESET|EAI_AGAIN|fetch|network|timeout/i.test(msg)
              || attempt === 0;
            if (!isTransient || attempt === 1) break;
            await new Promise((r) => setTimeout(r, 500));
          }
        }
        res.status(500).json({ error: String(lastErr) });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/marketplace/trending", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          getMarketplace(): { refreshCatalog(): Promise<number>; getTrending(limit?: number): unknown[] };
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        let refreshError: string | undefined;
        const staleCount = await skillManager.getMarketplace().refreshCatalog().catch((err: unknown) => {
          refreshError = err instanceof Error ? err.message : String(err);
          return -1;
        });
        const limitParsed = parseInt(req.query.limit as string, 10);
        const limit = Math.max(1, Math.min(Number.isFinite(limitParsed) && limitParsed > 0 ? limitParsed : 10, 100));
        const trending = skillManager.getMarketplace().getTrending(limit);
        res.json({ success: true, skills: trending, partial: staleCount < 0, refreshError });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/marketplace/categories", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          getMarketplace(): { refreshCatalog(): Promise<number>; getCategories(): Array<{ name: string; count: number }> };
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        await skillManager.getMarketplace().refreshCatalog().catch((err) => { process.stderr.write('[ProtocolAdapter] refreshCatalog failed: ' + err + '\n'); });
        const categories = skillManager.getMarketplace().getCategories();
        res.json({ success: true, categories });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // GET /api/marketplace/skills/:slug/details — 从 ClawHub 获取技能完整详情（含完整 SKILL.md）
    // 前端点击技能列表时懒加载调用，确保详情面板始终有完整内容（不依赖搜索结果中的 skillMd 字段）
    app.get("/api/marketplace/skills/:slug/details", async (req: Request, res: Response) => {
      try {
        const slug = String(req.params.slug);
        const skillManager = this.registry.resolveService<{
          getMarketplace(): {
            fetchPackageDetails(name: string): Promise<unknown>;
            searchRemote(query: string, limit?: number): Promise<Array<{
              slug: string; displayName: string; summary?: string; version?: string; updatedAt?: number;
              metaContent?: {
                Files?: string[]; Keywords?: string[]; License?: string; DisplayDescription?: string;
                owner?: string; skillMd?: string;
                latest?: { commit?: string | null; publishedAt?: number; version?: string };
              } | null;
            }>>;
          };
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        // 直接调用 ClawHub 详情 API（GET /api/v1/skills/{slug}），返回 metaContent.skillMd 等完整字段
        const registryURL = process.env.EVOCLAW_MARKETPLACE_REGISTRY_URL || "https://cn.clawhub-mirror.com";
        const detailURL = `${registryURL}/api/v1/skills/${encodeURIComponent(slug)}`;
        const detailRes = await fetch(detailURL, {
          signal: AbortSignal.timeout(15_000),
          headers: { Accept: "application/json" },
        });
        if (!detailRes.ok) {
          res.status(detailRes.status).json({ error: `ClawHub API returned HTTP ${detailRes.status}` });
          return;
        }
        const data = await detailRes.json() as {
          skill?: { slug: string; displayName: string; summary?: string; tags?: Record<string, string>; createdAt: number; updatedAt: number } | null;
          latestVersion?: { version: string; createdAt: number; changelog?: string } | null;
          owner?: { handle?: string | null; displayName?: string | null } | null;
          metaContent?: {
            Files?: string[]; Keywords?: string[]; License?: string; DisplayDescription?: string;
            owner?: string; skillMd?: string; summary?: string; displayName?: string;
            requires?: { env?: string[]; bins?: string[] };
            latest?: { commit?: string | null; publishedAt?: number; version?: string };
          } | null;
        };
        if (!data.skill) {
          res.status(404).json({ error: "Skill not found" });
          return;
        }
        res.json({
          success: true,
          detail: {
            slug: data.skill.slug,
            displayName: data.metaContent?.displayName || data.skill.displayName,
            summary: data.metaContent?.summary || data.skill.summary || "",
            displayDescription: data.metaContent?.DisplayDescription || "",
            version: data.latestVersion?.version || data.metaContent?.latest?.version || "",
            owner: data.metaContent?.owner || data.owner?.handle || "",
            license: data.metaContent?.License || "",
            keywords: data.metaContent?.Keywords || [],
            files: data.metaContent?.Files || [],
            skillMd: data.metaContent?.skillMd || "",
            updatedAt: data.skill.updatedAt,
            createdAt: data.skill.createdAt,
            tags: data.skill.tags ? Object.keys(data.skill.tags) : [],
            requires: data.metaContent?.requires || null,
            detailPageURL: data.metaContent?.owner ? `${registryURL}/${data.metaContent.owner}/${data.skill.slug}` : "",
          },
        });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/skills/:id/upgrade-from-marketplace", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          upgradeFromMarketplace(skillId: string): Promise<unknown>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const skillId = String(req.params.id);
        const result = await skillManager.upgradeFromMarketplace(skillId);
        if (!result) {
          res.json({ success: true, message: "Skill is already up to date or not found on marketplace" });
          return;
        }
        res.json({ success: true, skill: result });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ============ Skill Integrity Routes (Round 7: 信任链) ============
    // GET /api/skills/integrity/verify — 校验所有已安装技能的完整性
    app.get("/api/skills/integrity/verify", (_req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          verifyAllSkillsIntegrity(): Array<{
            skillId: string;
            skillName: string;
            result: { ok: boolean; missingOrigin: boolean; missingFiles: string[]; mismatchedFiles: unknown[]; lockMismatches: string[]; errors: string[] };
          }>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const results = skillManager.verifyAllSkillsIntegrity();
        const summary = {
          total: results.length,
          ok: results.filter((r) => r.result.ok).length,
          missingOrigin: results.filter((r) => r.result.missingOrigin).length,
          failed: results.filter((r) => !r.result.ok && !r.result.missingOrigin).length,
        };
        res.json({ success: true, summary, results });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // GET /api/skills/integrity/verify/:id — 校验单个技能的完整性
    app.get("/api/skills/integrity/verify/:id", (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          verifySkillIntegrity(skillId: string): { ok: boolean; missingOrigin: boolean; missingFiles: string[]; mismatchedFiles: unknown[]; lockMismatches: string[]; errors: string[] } | null;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const result = skillManager.verifySkillIntegrity(String(req.params.id));
        if (!result) {
          res.status(404).json({ error: "Skill not found" });
          return;
        }
        res.json({ success: true, result });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // POST /api/skills/integrity/refresh-lock — 刷新 lock.json
    app.post("/api/skills/integrity/refresh-lock", (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          refreshLockfile(skillsRoot: string): boolean;
          getDataSkillsDir(): string;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        // ★ R29（A2）：默认根取 getDataSkillsDir()，与 refresh/启动扫描同口径。
        const skillsRoot = (req.body && typeof req.body.skillsRoot === "string")
          ? req.body.skillsRoot
          : skillManager.getDataSkillsDir();
        const ok = skillManager.refreshLockfile(skillsRoot);
        res.json({ success: ok, skillsRoot });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // GET /api/skills/integrity/verify-lock — 校验 lock.json
    app.get("/api/skills/integrity/verify-lock", (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          verifyLockfile(skillsRoot: string): { ok: boolean; missingOrigin: boolean; missingFiles: string[]; mismatchedFiles: unknown[]; lockMismatches: string[]; errors: string[] };
          getDataSkillsDir(): string;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        // ★ R29（A2）：默认根取 getDataSkillsDir()，与 refresh-lock 写入位置一致，
        // 否则 verify 读不到 refresh 写的 lock.json（cwd 相对 vs 受管根两棵树）。
        const skillsRoot = (typeof req.query.skillsRoot === "string")
          ? req.query.skillsRoot
          : skillManager.getDataSkillsDir();
        const result = skillManager.verifyLockfile(skillsRoot);
        res.json({ success: true, result });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // GET /api/skills/:id/security-scan — 获取技能安全扫描结果（Round 8: UI verdict chip）
    app.get("/api/skills/:id/security-scan", (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          getSecurityScan(skillId: string): {
            safe: boolean;
            riskLevel: "low" | "medium" | "high" | "critical";
            findings: Array<{
              type: string;
              severity: "low" | "medium" | "high" | "critical";
              description: string;
              location: string;
              recommendation: string;
            }>;
          } | null;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const result = skillManager.getSecurityScan(String(req.params.id));
        if (!result) {
          res.status(404).json({ error: "Skill not found" });
          return;
        }
        res.json({ success: true, scan: result });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // POST /api/skills/:id/install-binary — 安装技能缺失的系统 binary
    // 优先用技能声明的 openclaw.install 安装步骤，失败 fallback 到系统包管理器。
    // 由 WebUI 按钮触发（避免启动时自动安装带来的副作用）。
    app.post("/api/skills/:id/install-binary", async (req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          installMissingBins(skillId: string): Promise<{
            success: boolean;
            results: Array<{ binary: string; installed: boolean; message: string; error?: string }>;
            stillMissing: string[];
          }>;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ error: "Skill manager not available" });
          return;
        }
        const result = await skillManager.installMissingBins(String(req.params.id));
        res.json(result);
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // GET /api/skills/system/health — 技能系统健康检查（Round 10: 高可用性）
    app.get("/api/skills/system/health", (_req: Request, res: Response) => {
      try {
        const skillManager = this.registry.resolveService<{
          listSkills(): Promise<unknown[]>;
          getMarketplace?(): unknown;
        }>("skillManager");
        if (!skillManager) {
          res.status(503).json({ status: "unhealthy", error: "Skill manager not available" });
          return;
        }
        // 异步收集健康指标
        (async () => {
          try {
            const skills = await skillManager.listSkills();
            const skillCount = Array.isArray(skills) ? skills.length : 0;
            // 检查是否有 marketplace 可用
            let marketplaceAvailable = false;
            try {
              marketplaceAvailable = typeof skillManager.getMarketplace === "function";
            } catch { /* ignore */ }
            res.json({
              status: "healthy",
              skillCount,
              marketplaceAvailable,
              timestamp: new Date().toISOString(),
            });
          } catch (err) {
            res.status(503).json({
              status: "degraded",
              error: String(err),
              timestamp: new Date().toISOString(),
            });
          }
        })().catch(() => {
          res.status(503).json({ status: "unhealthy", error: "Health check failed" });
        });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ============ Skill Workshop Routes ============
    // 暴露 SkillWorkshop 能力：提案创建/提交/审核/修订/安装/回滚
    // 对齐 openclaw-main skills/workshop API 形态
    type WorkshopShape = {
      getStats(): { total: number; byStatus: Record<string, number>; avgReviewTime: number };
      getTodayActions(): {
        pendingReview: unknown[];
        recentlyApproved: unknown[];
        recentlyRejected: unknown[];
      };
      listProposals(status?: string): unknown[];
      getProposal(id: string): unknown;
      createProposal(
        name: string,
        description: string,
        author: string,
        files: Array<{ path: string; content: string; type: "skill" | "config" | "asset" | "script" }>
      ): unknown;
      submitProposal(id: string): unknown;
      reviewProposal(id: string, reviewer: string, decision: "approve" | "reject", comment?: string): unknown;
      reviseProposal(
        id: string,
        files: Array<{ path: string; content: string; type: "skill" | "config" | "asset" | "script" }>,
        comment?: string
      ): unknown;
      installApproved(id: string): Promise<boolean>;
      rollback(id: string): boolean;
    };
    const resolveWorkshop = (res: Response): WorkshopShape | null => {
      const skillManager = this.registry.resolveService<{
        getSkillWorkshop(): WorkshopShape | null;
      }>("skillManager");
      if (!skillManager) {
        res.status(503).json({ error: "Skill manager not available" });
        return null;
      }
      const workshop = skillManager.getSkillWorkshop();
      if (!workshop) {
        res.status(503).json({ error: "Skill workshop is disabled" });
        return null;
      }
      return workshop;
    };

    // GET /api/skills/workshop/stats — 工作台总览
    app.get("/api/skills/workshop/stats", (_req: Request, res: Response) => {
      try {
        const workshop = resolveWorkshop(res);
        if (!workshop) return;
        res.json({ success: true, stats: workshop.getStats() });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // GET /api/skills/workshop/today — 今日待办
    app.get("/api/skills/workshop/today", (_req: Request, res: Response) => {
      try {
        const workshop = resolveWorkshop(res);
        if (!workshop) return;
        res.json({ success: true, ...workshop.getTodayActions() });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // GET /api/skills/workshop/proposals — 列出提案（可选 status 过滤）
    app.get("/api/skills/workshop/proposals", (req: Request, res: Response) => {
      try {
        const workshop = resolveWorkshop(res);
        if (!workshop) return;
        const status = req.query.status as string | undefined;
        const validStatuses = ["draft", "submitted", "under_review", "approved", "rejected", "quarantined"];
        if (status && !validStatuses.includes(status)) {
          res.status(400).json({ error: `Invalid status. Allowed: ${validStatuses.join(", ")}` });
          return;
        }
        res.json({ success: true, proposals: workshop.listProposals(status) });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // POST /api/skills/workshop/proposals — 创建提案
    app.post("/api/skills/workshop/proposals", (req: Request, res: Response) => {
      try {
        const workshop = resolveWorkshop(res);
        if (!workshop) return;
        const { name, description, author, files } = req.body || {};
        if (!name || typeof name !== "string" || !name.trim()) {
          res.status(400).json({ error: "name is required" });
          return;
        }
        if (!description || typeof description !== "string") {
          res.status(400).json({ error: "description is required" });
          return;
        }
        if (!author || typeof author !== "string" || !author.trim()) {
          res.status(400).json({ error: "author is required" });
          return;
        }
        if (!Array.isArray(files) || files.length === 0) {
          res.status(400).json({ error: "files (non-empty array) is required" });
          return;
        }
        // 输入校验：限制单文件大小和文件数量，防止资源耗尽
        if (files.length > 20) {
          res.status(400).json({ error: "Too many files (max 20)" });
          return;
        }
        const allowedTypes = ["skill", "config", "asset", "script"];
        const sanitized = files.map((f: any, idx: number) => {
          if (!f || typeof f !== "object") {
            throw new Error(`File at index ${idx} is invalid`);
          }
          if (typeof f.path !== "string" || !f.path.trim()) {
            throw new Error(`File at index ${idx} has invalid path`);
          }
          // 禁止路径穿越
          if (f.path.includes("..") || /^[A-Za-z]:/.test(f.path) || f.path.startsWith("/")) {
            throw new Error(`File at index ${idx} has forbidden path: ${f.path}`);
          }
          if (typeof f.content !== "string" || f.content.length > 512 * 1024) {
            throw new Error(`File at index ${idx} content too large (>512KB) or invalid`);
          }
          const type = typeof f.type === "string" && allowedTypes.includes(f.type) ? f.type : "asset";
          return { path: f.path, content: f.content, type: type as "skill" | "config" | "asset" | "script" };
        });
        const proposal = workshop.createProposal(name.trim(), description, author.trim(), sanitized);
        res.status(201).json({ success: true, proposal });
      } catch (err) {
        res.status(400).json({ error: String(err) });
      }
    });

    // GET /api/skills/workshop/proposals/:id — 获取提案详情
    app.get("/api/skills/workshop/proposals/:id", (req: Request, res: Response) => {
      try {
        const workshop = resolveWorkshop(res);
        if (!workshop) return;
        const proposal = workshop.getProposal(String(req.params.id));
        if (!proposal) {
          res.status(404).json({ error: "Proposal not found" });
          return;
        }
        res.json({ success: true, proposal });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // POST /api/skills/workshop/proposals/:id/submit — 提交审核
    app.post("/api/skills/workshop/proposals/:id/submit", (req: Request, res: Response) => {
      try {
        const workshop = resolveWorkshop(res);
        if (!workshop) return;
        const proposal = workshop.submitProposal(String(req.params.id));
        if (!proposal) {
          res.status(409).json({ error: "Proposal not found or not in draft status" });
          return;
        }
        res.json({ success: true, proposal });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // POST /api/skills/workshop/proposals/:id/review — 审核提案
    app.post("/api/skills/workshop/proposals/:id/review", (req: Request, res: Response) => {
      try {
        const workshop = resolveWorkshop(res);
        if (!workshop) return;
        const { reviewer, decision, comment } = req.body || {};
        if (!reviewer || typeof reviewer !== "string") {
          res.status(400).json({ error: "reviewer is required" });
          return;
        }
        if (decision !== "approve" && decision !== "reject") {
          res.status(400).json({ error: "decision must be 'approve' or 'reject'" });
          return;
        }
        const proposal = workshop.reviewProposal(
          String(req.params.id),
          reviewer,
          decision,
          typeof comment === "string" ? comment : undefined
        );
        if (!proposal) {
          res.status(409).json({ error: "Proposal not found or not in reviewable status" });
          return;
        }
        res.json({ success: true, proposal });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // POST /api/skills/workshop/proposals/:id/revise — 修订提案
    app.post("/api/skills/workshop/proposals/:id/revise", (req: Request, res: Response) => {
      try {
        const workshop = resolveWorkshop(res);
        if (!workshop) return;
        const { files, comment } = req.body || {};
        if (!Array.isArray(files) || files.length === 0) {
          res.status(400).json({ error: "files (non-empty array) is required" });
          return;
        }
        if (files.length > 20) {
          res.status(400).json({ error: "Too many files (max 20)" });
          return;
        }
        const allowedTypes = ["skill", "config", "asset", "script"];
        const sanitized = files.map((f: any, idx: number) => {
          if (!f || typeof f !== "object") {
            throw new Error(`File at index ${idx} is invalid`);
          }
          if (typeof f.path !== "string" || !f.path.trim() || f.path.includes("..") || /^[A-Za-z]:/.test(f.path) || f.path.startsWith("/")) {
            throw new Error(`File at index ${idx} has invalid or forbidden path`);
          }
          if (typeof f.content !== "string" || f.content.length > 512 * 1024) {
            throw new Error(`File at index ${idx} content too large or invalid`);
          }
          const type = typeof f.type === "string" && allowedTypes.includes(f.type) ? f.type : "asset";
          return { path: f.path, content: f.content, type: type as "skill" | "config" | "asset" | "script" };
        });
        const proposal = workshop.reviseProposal(
          String(req.params.id),
          sanitized,
          typeof comment === "string" ? comment : undefined
        );
        if (!proposal) {
          res.status(409).json({ error: "Proposal not found or not in revisable status" });
          return;
        }
        res.json({ success: true, proposal });
      } catch (err) {
        res.status(400).json({ error: String(err) });
      }
    });

    // POST /api/skills/workshop/proposals/:id/install — 安装已批准的提案
    app.post("/api/skills/workshop/proposals/:id/install", async (req: Request, res: Response) => {
      try {
        const workshop = resolveWorkshop(res);
        if (!workshop) return;
        const ok = await workshop.installApproved(String(req.params.id));
        if (!ok) {
          res.status(409).json({ error: "Proposal not found, not approved, or hash verification failed" });
          return;
        }
        res.json({ success: true });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // POST /api/skills/workshop/proposals/:id/rollback — 回滚已安装的提案
    app.post("/api/skills/workshop/proposals/:id/rollback", (req: Request, res: Response) => {
      try {
        const workshop = resolveWorkshop(res);
        if (!workshop) return;
        const ok = workshop.rollback(String(req.params.id));
        if (!ok) {
          res.status(409).json({ error: "Proposal not installed or not found" });
          return;
        }
        res.json({ success: true });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ============ Bootstrap File Routes ============
    app.get("/api/bootstrap", async (_req: Request, res: Response) => {
      try {
        const bm = this.registry.resolveService<{
          listFiles(): { name: string; description: string; content: string; exists: boolean }[];
          getContext(): { bootstrapPending: boolean; missingFiles: string[] };
          getWorkspacePath(): string;
        }>("bootstrapManager");
        if (!bm) { res.status(503).json({ error: "bootstrapManager not available" }); return; }
        const files = bm.listFiles();
        const ctx = bm.getContext();
        res.json({ files, pending: ctx.bootstrapPending, missingFiles: ctx.missingFiles, workspacePath: bm.getWorkspacePath() });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/bootstrap/:filename", (req: Request, res: Response) => {
      try {
        const filename = String(req.params.filename);
        // 白名单校验：与 PUT/DELETE 一致，防止路径穿越
        if (!["AGENTS.md", "SOUL.md", "TOOLS.md", "IDENTITY.md"].includes(filename)) {
          res.status(400).json({ error: "Invalid filename" });
          return;
        }
        const bm = this.registry.resolveService<{
          readBootstrapFile(filename: string): string | null;
        }>("bootstrapManager");
        if (!bm) return res.status(404).json({ error: "Bootstrap manager not found" });
        const content = bm.readBootstrapFile(filename);
        if (content === null) return res.status(404).json({ error: "File not found" });
        res.json({ filename, content });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.put("/api/bootstrap/:filename", (req: Request, res: Response) => {
      try {
        const filename = String(req.params.filename);
        if (!["AGENTS.md", "SOUL.md", "TOOLS.md", "IDENTITY.md"].includes(filename)) {
          res.status(400).json({ error: "Invalid filename" });
          return;
        }
        const bm = this.registry.resolveService<{
          writeBootstrapFile(filename: string, content: string): void;
        }>("bootstrapManager");
        if (!bm) return res.status(404).json({ error: "Bootstrap manager not found" });
        const { content } = req.body || {};
        if (!content) return res.status(400).json({ error: "Content is required" });
        bm.writeBootstrapFile(filename, content);
        res.json({ success: true, filename });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.delete("/api/bootstrap/:filename", (req: Request, res: Response) => {
      try {
        const filename = String(req.params.filename);
        if (!["AGENTS.md", "SOUL.md", "TOOLS.md", "IDENTITY.md"].includes(filename)) {
          res.status(400).json({ error: "Invalid filename" });
          return;
        }
        const bm = this.registry.resolveService<{
          deleteBootstrapFile(filename: string): void;
        }>("bootstrapManager");
        if (!bm) return res.status(404).json({ error: "Bootstrap manager not found" });
        bm.deleteBootstrapFile(filename);
        res.json({ success: true, filename });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/bootstrap/complete", (_req: Request, res: Response) => {
      try {
        const bm = this.registry.resolveService<{
          completeBootstrap(): void;
        }>("bootstrapManager");
        if (!bm) return res.json({ success: false, message: "Not available" });
        bm.completeBootstrap();
        res.json({ success: true, message: "Bootstrap completed" });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ============ Status / Lifecycle Routes ============
    app.get("/api/status", (_req: Request, res: Response) => {
      try {
        const lm = this.registry.resolveService<{
          getAllStatuses(): Array<{ sessionId: string; state: string; currentAction: string; toolCalls: Array<{ name: string; status: string }>; lastActivity: string; tokensUsed: number; duration: number; runId: number; progress?: { current: number; total: number; label: string } }>;
          getStatus(sessionId: string): unknown;
        }>("lifecycleManager");
        const uptime = process.uptime();
        const memUsage = process.memoryUsage();
        res.json({
          online: true,
          uptime: Math.floor(uptime),
          uptimeFormatted: `${Math.floor(uptime / 3600)}h ${Math.floor((uptime % 3600) / 60)}m ${Math.floor(uptime % 60)}s`,
          memory: {
            heapUsed: Math.round(memUsage.heapUsed / 1024 / 1024),
            heapTotal: Math.round(memUsage.heapTotal / 1024 / 1024),
            rss: Math.round(memUsage.rss / 1024 / 1024),
          },
          platform: process.platform,
          nodeVersion: process.version,
          agentStatuses: lm?.getAllStatuses() || [],
          timestamp: new Date().toISOString(),
        });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/status/:sessionId", (req: Request, res: Response) => {
      try {
        const lm = this.registry.resolveService<{
          getStatus(sessionId: string): unknown;
        }>("lifecycleManager");
        if (!lm) return res.json({ sessionId: req.params.sessionId, state: "unknown" });
        const status = lm.getStatus(String(req.params.sessionId));
        if (!status) return res.json({ sessionId: req.params.sessionId, state: "idle" });
        res.json(status);
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // Queue routes are defined below in the main routing section.
    // See the "Queue API routes" section for full endpoints.

    // ============ Logs Routes ============
    // 读取 Logger 内存环形缓冲中的近期日志（已脱敏），供 WebUI 日志页展示。
    // 前端级别集合为 info/warn/error/debug；trace 归并为 debug、fatal 归并为 error。
    app.get("/api/logs", (req: Request, res: Response) => {
      try {
        const logger = this.registry.resolveService<{
          getRecentEntries(options?: {
            limit?: number;
            level?: "trace" | "debug" | "info" | "warn" | "error" | "fatal";
            subsystem?: string;
          }): Array<{
            timestamp: string;
            level: string;
            subsystem: string;
            message: string;
          }>;
        }>("logger");
        if (!logger) {
          res.status(503).json({ error: "logger not available" });
          return;
        }
        const levelParam = String(req.query.level ?? "");
        const validLevels = new Set(["trace", "debug", "info", "warn", "error", "fatal"]);
        const level = validLevels.has(levelParam)
          ? (levelParam as "trace" | "debug" | "info" | "warn" | "error" | "fatal")
          : undefined;
        const limit = Math.max(1, Math.min(parseInt(String(req.query.limit ?? "200"), 10) || 200, 500));
        const entries = logger.getRecentEntries({ limit, level });
        const logs = entries.map((e, i) => ({
          id: `log-${e.timestamp}-${i}`,
          timestamp: e.timestamp,
          level: e.level === "trace" ? "debug" : e.level === "fatal" ? "error" : e.level,
          source: e.subsystem,
          message: e.message,
        }));
        res.json({ success: true, logs });
      } catch (err) {
        this.handleError(err, res, "Failed to get logs");
      }
    });

    // ============ Compaction Routes ============
    app.get("/api/compactions/:sessionId", (req: Request, res: Response) => {
      try {
        const cm = this.registry.resolveService<{
          getCompactionChain(sessionId: string): unknown[];
          loadCompactionChain(sessionId: string): unknown[];
        }>("compactionManager");
        if (!cm) { res.status(503).json({ error: "compactionManager not available" }); return; }
        // loadCompactionChain 内存优先，内存缺失时从磁盘恢复（服务重启后仍可查询）
        const chain = cm.loadCompactionChain(String(req.params.sessionId));
        res.json({ compactions: chain });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/tasks", async (req: Request, res: Response) => {
      try {
        const taskOrchestrator = this.registry.resolveService<{
          createTask(input: unknown): Promise<unknown>;
        }>("taskOrchestrator");
        if (!taskOrchestrator) {
          res.status(503).json({ error: "Task orchestrator not available" });
          return;
        }
        const task = await taskOrchestrator.createTask(req.body);
        res.status(201).json(task);
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/tasks/:id", async (req: Request, res: Response) => {
      try {
        const taskOrchestrator = this.registry.resolveService<{
          getTaskStatus(id: string): Promise<unknown>;
        }>("taskOrchestrator");
        if (!taskOrchestrator) {
          res.status(503).json({ error: "Task orchestrator not available" });
          return;
        }
        const status = await taskOrchestrator.getTaskStatus(String(req.params.id));
        res.json(status);
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/chat", async (req: Request, res: Response) => {
      const sessionId = (req.body.sessionId as string) || "web-ui";
      try {
        const message = (req.body.message as string) || "";
        const attachments = req.body.attachments as Array<{ name: string; type: string; size: number; data: string | null }> | undefined;
        const useStream = (req.body.stream as boolean) || (req.query.stream === "true");
        if (!message.trim() && (!attachments || attachments.length === 0)) {
          res.status(400).json({ error: "Message or attachment is required" });
          return;
        }
        // 消息长度上限：防止超长输入长时间占用 LLM 处理链路（DoS 风险）。
        // 限制为 32KB（约 3.2 万字符），覆盖正常对话与代码片段场景。
        const MAX_MESSAGE_LENGTH = 32 * 1024;
        if (message.length > MAX_MESSAGE_LENGTH) {
          res.status(413).json({ error: `Message too large: ${message.length} bytes exceeds limit of ${MAX_MESSAGE_LENGTH} bytes` });
          return;
        }

        const rm = this.getReplyReferenceManager();
        if (rm && (req.body.replyTo || req.body.parentId || req.body.inReplyTo)) {
          try {
            rm.record(req.body.replyTo || req.body.parentId || req.body.inReplyTo, req.body.id || req.body.sessionId || "web-ui", {
              channel: req.body.channel || "webchat",
            });
          } catch (err) { process.stderr.write("[ProtocolAdapter] Failed to record reply reference:" + " " + err + "\n"); }
        }

        const agentExecutor = this.registry.resolveService<{
          chat(prompt: string, context?: Record<string, unknown>, onProgress?: (event: import("@evoclaw/agent").AgentProgressEvent) => void): Promise<{ reply: string; tokensUsed: number; contextTokens?: number; contextTokensEstimated?: boolean; contextLimit?: number; contextLimitSource?: "user" | "provider" | "catalog" | "fallback"; duration: number; permissionRequests?: Array<{ id: string; operation: string; description: string; target: string }>; files?: Array<{ path: string; size: number; downloadUrl: string }>; durableTaskId?: string }>;
          /** End-to-end cancellation: aborts in-flight LLM fetches for a session. */
          abortSession?(sessionId: string): boolean;
          /** 软超时 / 浏览器关闭时把在飞任务存检查点并转入后台续跑（而非失败）。 */
          requestDurablePause?(sessionId: string, message?: string, context?: Record<string, unknown>): void;
          getGreeting(): string | null;
          generateBriefUnderstanding(userMessage: string): Promise<string>;
        }>("agentModelExecutor");

        if (!agentExecutor) {
          res.status(503).json({ error: "Agent model executor not available" });
          return;
        }

        const resolvedSessionId = sessionId;
        const myChatEpoch = (this.chatRequestEpoch.get(resolvedSessionId) ?? 0) + 1;
        this.chatRequestEpoch.set(resolvedSessionId, myChatEpoch);
        // ★ R27（D1 治本）：消息边界回投后台结果 + ALS 会话包裹。
        // 取走/格式收口到 drainChatInput（→ @evoclaw/agent drainPendingResults，
        // server 侧同实现，F1 反双份表）；withSession 使 delegate spawn 的
        // ALS 键位 == 本请求会话而非 "web-ui" 兜底串。
        const drain = drainChatInput(this.registry, resolvedSessionId, message);
        const prependedInput = drain.input;
        const delegateEngine: {
          withSession?: <T>(sid: string, fn: () => T | Promise<T>) => T | Promise<T>;
        } = { withSession: drain.withSession };
        // 实际 chatPromise 的创建在各分支内完成（complexity / onProgress 是
        // 分支局部量），故这里只解析一次 drain，不提前发起 chat。

        // ── SSE Streaming Mode ──
        if (useStream) {
          res.setHeader("Content-Type", "text/event-stream");
          res.setHeader("Cache-Control", "no-cache");
          res.setHeader("Connection", "keep-alive");
          res.setHeader("X-Accel-Buffering", "no");
          res.flushHeaders();

          const sendSSE = (event: string, data: unknown) => {
            try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* closed */ }
          };

          try {
            const understanding = await agentExecutor.generateBriefUnderstanding(message);
            if (understanding) {
              sendSSE("understanding", { text: understanding });
            }
          } catch (err) { console.debug("[ProtocolAdapter]", err instanceof Error ? err.message : String(err)); }

          let webSearchCount = 0;
          let webFetchCount = 0;
          let lastSearchReportRound = 0;
          let lastFetchReportCount = 0;

          const onProgress = (event: import("@evoclaw/agent").AgentProgressEvent) => {
            if (event.type === "tool_result" && event.toolName === "web_search") {
              webSearchCount++;
              if (webSearchCount % 3 === 0 || webSearchCount === 1) {
                sendSSE("progress_summary", { type: "search_progress", count: webSearchCount, detail: event.detail });
                lastSearchReportRound = webSearchCount;
              }
            } else if (event.type === "tool_result" && event.toolName === "web_fetch") {
              webFetchCount++;
              if (webFetchCount % 3 === 0 || webFetchCount === 1) {
                sendSSE("progress_summary", { type: "fetch_progress", count: webFetchCount, detail: event.detail?.slice(0, 200) });
                lastFetchReportCount = webFetchCount;
              }
            } else if (event.type === "final") {
              if (webSearchCount > lastSearchReportRound) {
                sendSSE("progress_summary", { type: "search_done", count: webSearchCount });
              }
              if (webFetchCount > lastFetchReportCount) {
                sendSSE("progress_summary", { type: "fetch_done", count: webFetchCount });
              }
              sendSSE(event.type, event);
            } else {
              sendSSE(event.type, event);
            }
          };

          const complexity = estimateTaskComplexity(message);
          process.stdout.write(`[ProtocolAdapter] Chat complexity: ${complexity.level}, autoSplit: ${complexity.shouldAutoSplit}\n`);
          let keepAliveHandle: ReturnType<typeof setInterval> | undefined;
          // ── End-to-end cancellation: listen for client disconnect ──
          // When the browser closes the SSE connection (user navigates away,
          // clicks "stop", or the network drops), trigger abortSession so the
          // in-flight LLM fetch is cancelled and the tryCallLLM loop short-circuits.
          // Without this, the server keeps processing and burning tokens even
          // though no one is listening. The listener is removed in `finally`.
          let clientDisconnected = false;
          const onClose = () => {
            // Node.js 16+: req.on("close") 在请求体消费完即触发，会误判客户端断开。
            // 改用 res.on("close") + writableEnded 判断：仅当响应未写完时才算断开。
            if (res.writableEnded) return;
            // 只影响本请求所属代次：新消息已接管会话时，旧连接的 close 不再取消新 turn。
            if ((this.chatRequestEpoch.get(resolvedSessionId) ?? myChatEpoch) !== myChatEpoch) return;
            clientDisconnected = true;
            // 浏览器关闭：把在飞任务存检查点并转入后台续跑，而不是丢弃
            if (agentExecutor?.requestDurablePause) {
              try { agentExecutor.requestDurablePause(resolvedSessionId); } catch { /* best-effort */ }
            } else if (agentExecutor?.abortSession) {
              try { agentExecutor.abortSession(resolvedSessionId); } catch { /* best-effort */ }
            }
          };
          res.on("close", onClose);
          try {
            // Tell the user right away that a long-running task is being processed.
            sendSSE("working", { phase: "working", detail: "正在进行生成，请耐心等待..." });
            keepAliveHandle = setInterval(() => {
              sendSSE("working", { phase: "working", detail: "仍在处理中，请继续等待..." });
            }, 20_000);
            // unref 防止 keepAlive 定时器阻止进程优雅退出（请求挂起期间会一直 tick）
            keepAliveHandle.unref();

            const runChat = () =>
              agentExecutor.chat(prependedInput, {
                sessionId: resolvedSessionId, attachments, complexity: complexity.level, shouldAutoSplit: complexity.shouldAutoSplit, maxSubtasks: complexity.maxSubtasks,
              }, onProgress);
            // ★ R27（D1）：ALS 会话包裹——delegate background 派发的队列键位落到
            // 本请求会话而非 "web-ui" 兜底串，结果才能按会话被回投。
            // Promise.resolve 归一化：withSession 的返回值是 T | Promise<T> 联合。
            const chatPromise = Promise.resolve(
              delegateEngine?.withSession
                ? delegateEngine.withSession(resolvedSessionId, runChat)
                : runChat(),
            );
            chatPromise.catch(() => {}); // 防止 unhandledRejection
            // 不再设「失败式」硬超时：长任务会在超时 / 浏览器关闭时自动存检查点并转入后台续跑，
            // 不会以「请简化请求」失败告终。
            const result = await chatPromise;
            // ★ R42：chat 成功才出队回投结果；下方 catch 路径不出队 → 下条消息重投。
            drain.ackPendingResults();

            // 检测用户纠正/能力缺口信号 → EvolutionEngine（学习 + 进化触发源）
            this.publishUserSignals(message, result.reply, resolvedSessionId);

            let contextLimit = resolveContextLimit(result, agentExecutor, this.registry);
            let sessionTokensUsed = 0;
        try {
          const getProvidersFn2 = (agentExecutor as Record<string, unknown>).getProviders;
          if (typeof getProvidersFn2 === "function") {
            const providersList2 = (getProvidersFn2 as () => Array<{ enabled: boolean; model: string }>)();
            if (providersList2 && providersList2.length > 0) {
              const activeProvider2 = providersList2.find((p) => p.enabled);
              if (activeProvider2?.model) {
                // 兼容旧版 AgentModelExecutor 未回传 contextLimit 的情况：
                // 直接用统一解析器按模型名解析，不再使用过期的硬编码表。
                contextLimit = resolveContextWindow({
                  model: activeProvider2.model,
                  userOverride: readUserContextOverride(this.registry),
                }).limit;
              }
            }
          }
        } catch (err) { /* ignore provider lookup errors */ }
            try {
              const lifecycleMgr = this.registry.resolveService<{ getAllStatuses(): Array<{ sessionId: string; tokensUsed?: number }> }>("lifecycleManager");
              if (lifecycleMgr) {
                const s = lifecycleMgr.getAllStatuses().find(s => s.sessionId === resolvedSessionId);
                if (s?.tokensUsed) sessionTokensUsed = s.tokensUsed;
              }
            } catch (err) { console.debug("[ProtocolAdapter]", err instanceof Error ? err.message : String(err)); }

            sendSSE("done", {
              reply: result.reply,
              tokensUsed: result.tokensUsed > 0 ? result.tokensUsed : sessionTokensUsed,
              contextTokens: ("contextTokens" in result ? (result as Record<string, unknown>).contextTokens : 0) || 0,
              contextTokensEstimated: ("contextTokensEstimated" in result ? (result as Record<string, unknown>).contextTokensEstimated : false) === true,
              contextLimitSource: ("contextLimitSource" in result ? (result as Record<string, unknown>).contextLimitSource : undefined),
              contextLimit,
              duration: result.duration,
              sessionId: resolvedSessionId,
              permissionRequests: result.permissionRequests || [],
              files: result.files || [],
              // ★ durable 任务 ID 透传：软超时转入后台续跑时，⏳ 回复伴随
              //   durableTaskId 下发，前端据此轮询 /api/durable-tasks/:id
              //   直至 status 完成并把 finalReply 追加为助手消息 —— 否则
              //   web-ui（无 WebSocket）永远看不到后台完成的结果。
              ...(("durableTaskId" in result && (result as Record<string, unknown>).durableTaskId)
                ? { durableTaskId: (result as Record<string, unknown>).durableTaskId }
                : {}),
              // ★ 最终思考轨迹随终结 done 一起下发（2026-10-11）。
              //   agent 侧也可能发过一条带轨迹的 done，但那条**早于**
              //   完成声明对账等收尾写入；这里的快照取自结果返回的那一刻，
              //   与落盘内容完全一致，是"完成后展开看"的权威来源。
              //   同时覆盖了「模型没产出正文（空回复/全 provider 失败）」时
              //   前端拿不到任何轨迹的缺口。
              ...(("thinkingTrace" in result && (result as Record<string, unknown>).thinkingTrace)
                ? { thinkingSteps: (result as Record<string, unknown>).thinkingTrace }
                : {}),
            });
          } catch (chatErr) {
            if (clientDisconnected) {
              // 客户端已离开；后台续跑（如有）仍在继续，无需报错
              console.debug("[ProtocolAdapter] Client disconnected; background task (if any) continues");
            } else {
              const errMsg = chatErr instanceof Error ? chatErr.message : String(chatErr);
              sendSSE("error", { message: `❌ 处理请求时出错：${errMsg}\n\n如需帮助，请前往 Ops 页面检查系统状态，或稍后重试。` });
            }
          } finally {
            res.off("close", onClose);
            if (keepAliveHandle) clearInterval(keepAliveHandle);
            try { res.end(); } catch (err) { console.debug("[ProtocolAdapter]", err instanceof Error ? err.message : String(err)); }
          }
          return;
        }

        // ── Non-streaming Mode (original behavior) ──
        const complexity = estimateTaskComplexity(message);
        process.stdout.write(`[ProtocolAdapter] Chat (non-stream) complexity: ${complexity.level}, autoSplit: ${complexity.shouldAutoSplit}\n`);

        // ── Client disconnect detection (non-streaming) ──
        // When the client times out / disconnects while the agent is still
        // processing, abort the in-flight LLM fetch instead of burning tokens
        // for a response nobody will receive. Mirrors the streaming path's
        // onClose handler. The task is checkpointed for background resume
        // rather than discarded.
        let clientDisconnected = false;
        const onClose = () => {
          // Node.js 16+: req.on("close") 在请求体消费完即触发，会误判客户端断开。
          // 改用 res.on("close") + writableEnded 判断：仅当响应未写完时才算断开。
          if (res.writableEnded) return;
          if ((this.chatRequestEpoch.get(resolvedSessionId) ?? myChatEpoch) !== myChatEpoch) return;
          clientDisconnected = true;
          if (agentExecutor?.requestDurablePause) {
            try { agentExecutor.requestDurablePause(resolvedSessionId); } catch { /* best-effort */ }
          } else if (agentExecutor?.abortSession) {
            try { agentExecutor.abortSession(resolvedSessionId); } catch { /* best-effort */ }
          }
        };
        res.on("close", onClose);

        // ★ R27（D1）：与 SSE 分支同款——回投已在上方 drain 完成（prependedInput），
        // 这里补 ALS 会话包裹，保证 delegate spawn 的队列键位 == 本请求会话。
        const runNonStreamChat = () =>
          agentExecutor.chat(prependedInput, {
            sessionId: resolvedSessionId,
            attachments,
            complexity: complexity.level,
            shouldAutoSplit: complexity.shouldAutoSplit,
            maxSubtasks: complexity.maxSubtasks,
          });
        const chatPromise = Promise.resolve(
          delegateEngine?.withSession
            ? delegateEngine.withSession(resolvedSessionId, runNonStreamChat)
            : runNonStreamChat(),
        );

        let result;
        chatPromise.catch(() => {}); // 防止 unhandledRejection
        try {
          // 不再设「失败式」硬超时：长任务会存检查点转入后台续跑
          result = await chatPromise;
          // ★ R42：chat 成功才出队回投结果（异常时保留，下条消息重投）。
          drain.ackPendingResults();
        } catch (raceErr) {
          // 不再以超时失败；仅在真正异常时抛出（由外层兜住）
          throw raceErr;
        }

        // ── Client may have disconnected while we were processing ──
        // If so, skip sending the response — nobody is listening. The
        // task was already checkpointed / aborted by onClose.
        if (clientDisconnected) {
          res.off("close", onClose);
          console.debug("[ProtocolAdapter] Client disconnected (non-stream); response discarded");
          return;
        }
        res.off("close", onClose);
        // 检测用户纠正/能力缺口信号 → EvolutionEngine（非流式路径）
        this.publishUserSignals(message, result.reply, resolvedSessionId);
        // 上下文窗口（分母）：优先用 agent 按**实际使用模型**解析出的真实值，
        // 它已考虑用户显式设置 > provider 上报 > 内置模型库 > 兜底的优先级。
        // 旧实现在此硬编码 128000 并用一张只认识 gpt-4o/claude-3 的过期表去猜，
        // 最后还被 ContextEngine 的默认值无条件覆盖，导致任何模型都显示 128k。
        let contextLimit = resolveContextLimit(result, agentExecutor, this.registry);
        let sessionTokensUsed = 0;
        try {
          const lifecycleMgr = this.registry.resolveService<{
            getAllStatuses(): Array<{ sessionId: string; tokensUsed?: number; compactionCount?: number }>;
          }>("lifecycleManager");
          if (lifecycleMgr) {
            const statuses = lifecycleMgr.getAllStatuses();
            const sessionStatus = statuses.find(s => s.sessionId === resolvedSessionId);
            if (sessionStatus && sessionStatus.tokensUsed) {
              sessionTokensUsed = sessionStatus.tokensUsed;
            }
          }
        } catch (err) { console.debug("[ProtocolAdapter]", err instanceof Error ? err.message : String(err)); }

        const totalTokensUsed = result.tokensUsed > 0 ? result.tokensUsed : sessionTokensUsed;

        // Record reply reference: user message → agent reply
        try {
          const rm = this.getReplyReferenceManager();
          const userMsgId = `msg_${resolvedSessionId}_${Date.now() - Math.round(result.duration)}`;
          const agentMsgId = `msg_${resolvedSessionId}_${Date.now()}`;
          rm.record(userMsgId, agentMsgId, { channel: "webchat", peer: "user" });
        } catch (err) { console.debug("[ProtocolAdapter]", err instanceof Error ? err.message : String(err)); }

        res.json({
          reply: result.reply,
          tokensUsed: totalTokensUsed,
          contextTokens: result.contextTokens || 0,
          contextTokensEstimated: result.contextTokensEstimated === true,
          contextLimit,
          contextLimitSource: result.contextLimitSource,
          duration: result.duration,
          sessionId: resolvedSessionId,
          permissionRequests: result.permissionRequests || [],
          files: result.files || [],
          ...(("durableTaskId" in result && (result as Record<string, unknown>).durableTaskId)
            ? { durableTaskId: (result as Record<string, unknown>).durableTaskId }
            : {}),
          ...(("thinkingTrace" in result && (result as Record<string, unknown>).thinkingTrace)
            ? { thinkingSteps: (result as Record<string, unknown>).thinkingTrace }
            : {}),
        });
        return;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[ProtocolAdapter] Chat endpoint error: ${errMsg}\n`);
        res.json({
          reply: `❌ 处理您的请求时遇到了问题：${errMsg}\n\n替代方案：\n① 请稍后重试，可能是临时性故障\n② 尝试简化您的请求\n③ 如果问题持续，请前往 Ops 页面检查系统状态\n\n需要我帮您用其他方式完成吗？`,
          tokensUsed: 0,
          duration: 0,
          sessionId: sessionId || "unknown",
          permissionRequests: [],
        });
      }
    });

    // ── Task status polling: real-time progress for long-running chat tasks ──
    app.get("/api/chat/status", (req: Request, res: Response) => {
      const sessionId = (req.query.sessionId as string) || "";
      const status = taskStatusTracker.get(sessionId);
      if (!status) {
        res.json({ phase: "idle", detail: "no active task", progress: 0 });
        return;
      }
      res.json(status);
    });

    // ── End-to-end cancellation endpoint ──
    // Allows the WebUI / external clients to explicitly cancel an in-flight
    // chat for a session. Triggers AgentModelExecutor.abortSession, which
    // fires the per-session AbortController, propagating to:
    //  - in-flight LLM fetch (via signal wired into callLLMOnce)
    //  - tool execution (via retryAsync abortSignal)
    //  - tryCallLLM main loop (short-circuits at the next round boundary)
    app.post("/api/chat/cancel", (req: Request, res: Response) => {
      const sessionId = (req.body.sessionId as string) || (req.query.sessionId as string) || "";
      if (!sessionId) {
        res.status(400).json({ error: "sessionId is required" });
        return;
      }
      const agentExecutor = this.registry.resolveService<{
        abortSession?(sessionId: string): boolean;
        cancelSessionByUser?(sessionId: string): boolean;
      }>("agentModelExecutor");
      if (!agentExecutor?.abortSession) {
        res.status(501).json({ error: "Cancellation not supported by this agent executor" });
        return;
      }
      // 显式取消：作废会话当前 HTTP 代次，确保旧连接的 close 事件不再触发 durable 暂停。
      this.chatRequestEpoch.set(sessionId, (this.chatRequestEpoch.get(sessionId) ?? 0) + 1);
      // 显式取消走 cancelSessionByUser（清除暂停标志、阻止后台 durable 续跑）；
      // 旧实现回退 abortSession。用户点 Stop 与浏览器关闭（断连 durable 续跑）语义必须区分。
      const aborted = agentExecutor.cancelSessionByUser
        ? agentExecutor.cancelSessionByUser(sessionId)
        : agentExecutor.abortSession(sessionId);
      res.json({ aborted, sessionId });
    });

    app.get("/api/chat/checkpoint", (req: Request, res: Response) => {
      const sessionId = (req.query.sessionId as string) || "";
      if (!taskCheckpointManager.has(sessionId)) {
        res.json({ hasCheckpoint: false });
        return;
      }
      const checkpoint = taskCheckpointManager.get(sessionId);
      res.json({ hasCheckpoint: true, checkpoint });
    });

    // ── Durable 任务查询端点：web-ui 无 WebSocket 连接，后台续跑的完成
    //    事件（durable_task_completed）没有 WS 投递路径。前端在 SSE done
    //    带 durableTaskId 时轮询本端点，直到 status 变为
    //    completed/failed/cancelled，再把 finalReply 追加为新的助手消息。──
    //    这是「任务后台完成 → 用户实际看到结果」的确定性送达链路。
    app.get("/api/durable-tasks", (req: Request, res: Response) => {
      const sessionId = (req.query.sessionId as string) || "";
      const runner = this.registry.resolveService<{
        list(sessionId?: string): Array<{
          id: string; sessionId: string; status: string; progress: string[];
          finalReply?: string; error?: string; resumeCount: number;
          checkpointAt?: number; completedAt?: number; createdAt: number; updatedAt: number;
        }>;
      }>("durableTaskRunner");
      if (!runner) {
        res.status(503).json({ error: "durableTaskRunner service not available" });
        return;
      }
      const tasks = runner.list(sessionId || undefined);
      res.json({
        tasks: tasks.map((t) => ({
          id: t.id,
          sessionId: t.sessionId,
          status: t.status,
          progress: t.progress.slice(-20),
          finalReply: t.status === "completed" ? t.finalReply : undefined,
          error: t.status === "failed" ? t.error : undefined,
          resumeCount: t.resumeCount,
          checkpointAt: t.checkpointAt,
          completedAt: t.completedAt,
        })),
      });
    });

    app.get("/api/durable-tasks/:id", (req: Request, res: Response) => {
      const runner = this.registry.resolveService<{
        get(id: string): {
          id: string; sessionId: string; status: string; progress: string[];
          finalReply?: string; error?: string; resumeCount: number;
          checkpointAt?: number; completedAt?: number;
        } | undefined;
      }>("durableTaskRunner");
      if (!runner) {
        res.status(503).json({ error: "durableTaskRunner service not available" });
        return;
      }
      const rawId = req.params.id;
      const id = Array.isArray(rawId) ? rawId[0] : rawId;
      if (!id) {
        res.status(400).json({ error: "task id is required" });
        return;
      }
      const task = runner.get(id);
      if (!task) {
        res.status(404).json({ error: "task not found", id });
        return;
      }
      res.json({
        id: task.id,
        sessionId: task.sessionId,
        status: task.status,
        progress: task.progress.slice(-20),
        finalReply: task.status === "completed" ? task.finalReply : undefined,
        error: task.status === "failed" ? task.error : undefined,
        resumeCount: task.resumeCount,
        checkpointAt: task.checkpointAt,
        completedAt: task.completedAt,
      });
    });

    // ─── 工作区运行时切换 ────────────────────────────────────────────
    // GET /api/workspace: 读取当前工作区（含 source = runtime | env | default）。
    // POST /api/workspace { dir } 或 { reset: true }：切换或回退。
    //   - 服务端 WorkspaceManager 同步 AgentModelExecutor.setWorkspacePath + BootstrapManager.setWorkspacePath，
    //     并广播 WORKSPACE_SWITCHED / WORKSPACE_RESET 事件（订阅者可做审计/通知/UI 联动）。
    //   - 仅对「目录存在 + 是目录」做硬校验，不做路径白名单 —— admin API 本身即特权操作，
    //     非管理员前端调用应由 @evoclaw/security 的权限闸门另行把关。
    app.get("/api/workspace", (_req: Request, res: Response) => {
      const ws = this.registry.resolveService<{
        getInfo(): {
          dir: string; source: string; overridden: boolean;
          presets: { repoRoot: string; dataWorkspace: string };
        };
      }>("workspaceManager");
      if (!ws) {
        res.status(503).json({ error: "workspaceManager service not available" });
        return;
      }
      const info = ws.getInfo();
      res.json({
        dir: info.dir,
        source: info.source,
        overridden: info.overridden,
        presets: info.presets,
      });
    });

    app.post("/api/workspace", (req: Request, res: Response) => {
      const body = req.body ?? {};
      const reset = body.reset === true;
      const dirInput = body.dir;
      if (!reset && typeof dirInput !== "string") {
        res.status(400).json({ error: 'Either "dir" or "reset": true is required' });
        return;
      }
      const ws = this.registry.resolveService<{
        switchTo(dir: string): { success: boolean; dir: string; error?: string };
        reset(): { success: boolean; dir: string; error?: string };
        getInfo(): {
          dir: string; source: string; overridden: boolean;
          presets: { repoRoot: string; dataWorkspace: string };
        };
      }>("workspaceManager");
      if (!ws) {
        res.status(503).json({ error: "workspaceManager service not available" });
        return;
      }
      const result = reset ? ws.reset() : ws.switchTo(dirInput);
      const info = ws.getInfo();
      res.json({
        success: result.success,
        dir: info.dir,
        source: info.source,
        overridden: info.overridden,
        presets: info.presets,
        error: result.error,
      });
    });

    app.post("/api/chat/resume", async (req: Request, res: Response) => {
      const sessionId = (req.body.sessionId as string) || "";
      const message = (req.body.message as string) || "";
      const useStream = (req.body.stream as boolean) || (req.query.stream === "true");
      let resumeTimeoutHandle: ReturnType<typeof setTimeout> | undefined;

      const agentExecutor = this.registry.resolveService<{
        chat(prompt: string, context?: Record<string, unknown>, onProgress?: (event: import("@evoclaw/agent").AgentProgressEvent) => void): Promise<{ reply: string; tokensUsed: number; contextTokens?: number; contextTokensEstimated?: boolean; contextLimit?: number; contextLimitSource?: "user" | "provider" | "catalog" | "fallback"; duration: number; permissionRequests?: Array<{ id: string; operation: string; description: string; target: string }>; files?: Array<{ path: string; size: number; downloadUrl: string }> }>;
      }>("agentModelExecutor");

      if (!agentExecutor) {
        res.status(503).json({ error: "Agent model executor not available" });
        return;
      }

      const complexity = estimateTaskComplexity(message);
      // ★ R27（D1）：resume 也是消息边界——恢复前先回投后台子代理/进程结果，
      // 并用 withSession 包裹使 delegate 队列键位 == 本会话。
      const resumeDrain = drainChatInput(this.registry, sessionId, message);
      const resumeInput = resumeDrain.input;
      const resumeDelegateEngine: {
        withSession?: <T>(sid: string, fn: () => T | Promise<T>) => T | Promise<T>;
      } = { withSession: resumeDrain.withSession };

      if (useStream) {
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders();

        const sendSSE = (event: string, data: unknown) => {
          try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* closed */ }
        };
        const onProgress = (event: import("@evoclaw/agent").AgentProgressEvent) => {
          sendSSE(event.type, event);
        };

        try {
          const runResumeChat = () =>
            agentExecutor.chat(resumeInput, { sessionId, complexity: complexity.level, shouldAutoSplit: complexity.shouldAutoSplit, maxSubtasks: complexity.maxSubtasks }, onProgress);
          // ★ R27（D1）：ALS 会话包裹——delegate 队列键位落到本会话。
          // Promise.resolve 归一化：withSession 返回 T | Promise<T> 联合，
          // 直接 .catch 无法通过类型检查。
          const resumeChatPromise = Promise.resolve(
            resumeDelegateEngine?.withSession
              ? resumeDelegateEngine.withSession(sessionId, runResumeChat)
              : runResumeChat(),
          );
          resumeChatPromise.catch(() => {}); // 防止 unhandledRejection
          // 不再设「失败式」硬超时：恢复出的长任务同样会存检查点续跑
          const result = await resumeChatPromise;
          // ★ R42：resume 同样 peek/ack——成功才出队回投结果。
          resumeDrain.ackPendingResults();
          // ★ 2026-12-18：resume 的终 done 此前不发 contextLimit/contextTokens，
          //   前端收口时只写分子不写分母，恢复的会话分母停在「?」。与主
          //   /api/chat 的 done 帧同口径下发，保证恢复路径也能闭环。
          const resumeContextLimit = resolveContextLimit(result, agentExecutor, this.registry);
          sendSSE("done", {
            reply: result.reply,
            tokensUsed: result.tokensUsed,
            contextTokens: ("contextTokens" in result ? (result as Record<string, unknown>).contextTokens : 0) || 0,
            contextTokensEstimated: ("contextTokensEstimated" in result ? (result as Record<string, unknown>).contextTokensEstimated : false) === true,
            duration: result.duration,
            sessionId,
            contextLimit: resumeContextLimit,
            resumed: true,
          });
        } catch (chatErr) {
          // 仅在真正异常时提示；超时不再失败（进度已保存，可再次恢复）
          sendSSE("error", { message: String(chatErr) });
        } finally {
          if (resumeTimeoutHandle) clearTimeout(resumeTimeoutHandle);
          try { res.end(); } catch (err) { console.debug("[ProtocolAdapter]", err instanceof Error ? err.message : String(err)); }
        }
        return;
      }

      res.json({ reply: "恢复任务请使用流式模式 (stream: true)", resumed: false });
    });

    app.get("/api/system/services", (_req: Request, res: Response) => {
      const infos = this.registry.getAllServiceInfos?.() || [];
      res.json(infos);
    });

    // ─── Skill Index API ────────────────────────────────────────────────
    // 暴露 SkillIndex 服务的搜索与统计能力，供 WebUI 与外部客户端使用

    app.get("/api/skill-index/search", (req: Request, res: Response) => {
      try {
        const skillIndex = this.registry.resolveService<{
          search(query: string, limit?: number): unknown[];
          getSize(): number;
          getAll(): unknown[];
        }>("skillIndex");
        if (!skillIndex) {
          res.status(503).json({ error: "SkillIndex not available" });
          return;
        }
        const query = String(req.query.q ?? req.query.query ?? "").trim();
        if (!query) {
          res.status(400).json({ error: "Query parameter 'q' is required" });
          return;
        }
        const limit = Math.max(1, Math.min(parseInt(String(req.query.limit), 10) || 10, 100));
        const results = skillIndex.search(query, limit);
        res.json({ query, results, count: results.length });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/skill-index/stats", (_req: Request, res: Response) => {
      try {
        const skillIndex = this.registry.resolveService<{
          getSize(): number;
          getAll(): unknown[];
        }>("skillIndex");
        if (!skillIndex) {
          res.status(503).json({ error: "SkillIndex not available" });
          return;
        }
        res.json({ totalIndexed: skillIndex.getSize() });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ─── Reporting API ──────────────────────────────────────────────────
    // 暴露 ReportGenerator 服务的模板列表能力，供 WebUI 与外部客户端使用

    app.get("/api/reporting/templates", (_req: Request, res: Response) => {
      try {
        const reportGenerator = this.registry.resolveService<{
          getTemplateNames(): string[];
          getTemplate(name: string): unknown;
        }>("reportGenerator");
        if (!reportGenerator) {
          res.status(503).json({ error: "ReportGenerator not available" });
          return;
        }
        const names = reportGenerator.getTemplateNames();
        const templates = names.map((name) => ({ name, template: reportGenerator.getTemplate(name) }));
        res.json({ templates, count: templates.length });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/reporting/generate", async (req: Request, res: Response) => {
      try {
        const reportGenerator = this.registry.resolveService<{
          generateReport(data: unknown, options?: unknown): string;
          getTemplateNames(): string[];
        }>("reportGenerator");
        if (!reportGenerator) {
          res.status(503).json({ error: "ReportGenerator not available" });
          return;
        }
        const { data, options } = req.body || {};
        if (!data || typeof data !== "object") {
          res.status(400).json({ error: "data (ReportData) is required" });
          return;
        }
        const report = reportGenerator.generateReport(data as never, options as never);
        res.json({ report });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ─── Email API ──────────────────────────────────────────────────────
    // 暴露 EmailClient 的收发与收件箱能力，供 WebUI 邮件页面使用

    app.get("/api/email/accounts", (_req: Request, res: Response) => {
      try {
        const emailClient = this.registry.resolveService<{
          listAccounts(): unknown[];
        }>("emailClient");
        if (!emailClient) {
          res.status(503).json({ error: "EmailClient not available" });
          return;
        }
        res.json({ accounts: emailClient.listAccounts() });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/email/accounts", async (req: Request, res: Response) => {
      try {
        const emailClient = this.registry.resolveService<{
          addAccount(email: string, password: string, provider?: string, displayName?: string): unknown;
        }>("emailClient");
        if (!emailClient) {
          res.status(503).json({ error: "EmailClient not available" });
          return;
        }
        const { email, password, provider, displayName } = req.body || {};
        if (!email || !password) {
          res.status(400).json({ error: "email and password are required" });
          return;
        }
        const account = emailClient.addAccount(email, password, provider, displayName);
        res.json({ account });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.delete("/api/email/accounts/:id", (req: Request, res: Response) => {
      try {
        const emailClient = this.registry.resolveService<{
          removeAccount(accountId: string): boolean;
        }>("emailClient");
        if (!emailClient) {
          res.status(503).json({ error: "EmailClient not available" });
          return;
        }
        const removed = emailClient.removeAccount(String(req.params.id));
        res.json({ removed });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/email/send", async (req: Request, res: Response) => {
      try {
        const emailClient = this.registry.resolveService<{
          sendEmail(options: unknown): Promise<{ success: boolean; messageId?: string }>;
        }>("emailClient");
        if (!emailClient) {
          res.status(503).json({ error: "EmailClient not available" });
          return;
        }
        const { accountId, to, cc, bcc, subject, body, html, attachments } = req.body || {};
        if (!accountId || !to || !subject) {
          res.status(400).json({ error: "accountId, to and subject are required" });
          return;
        }
        const result = await emailClient.sendEmail({ accountId, to, cc, bcc, subject, body, html, attachments });
        if (!result?.success) {
          // 外部依赖失败 → EvolutionEngine（external.failure_detected 自动触发源）
          this.eventBus.publish("external.failure_detected", {
            service: "email",
            endpoint: String(to),
            error: result?.messageId ? `sendEmail failed with messageId ${result.messageId}` : "sendEmail returned success:false",
            context: `邮件发送失败: subject=${String(subject).slice(0, 120)}`,
            source: "email-route",
            severity: "high",
            triggerEvolution: true,
            taskId: `email-failure-${Date.now()}`,
            description: `邮件发送失败: ${String(to)}`,
          }, "protocol-adapter").catch(() => { /* EventBus 内部已 allSettled，此处兜底 */ });
        }
        res.json(result);
      } catch (err) {
        // 发送异常同样上报外部失败（fallback 为 null 表示无降级方案）
        const failedTo = String((req.body?.to as string) || "unknown");
        const failedSubject = String((req.body?.subject as string) || "");
        this.eventBus.publish("external.failure_detected", {
          service: "email",
          endpoint: failedTo,
          error: String(err),
          context: `邮件发送异常: subject=${failedSubject.slice(0, 120)}`,
          rootCause: err instanceof Error ? err.message : String(err),
          fallback: null,
          source: "email-route",
          severity: "high",
          triggerEvolution: true,
          taskId: `email-failure-${Date.now()}`,
          description: `邮件发送异常: ${failedTo}`,
        }, "protocol-adapter").catch(() => { /* EventBus 内部已 allSettled，此处兜底 */ });
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/email/inbox", async (req: Request, res: Response) => {
      try {
        const emailClient = this.registry.resolveService<{
          listEmails(options: unknown): Promise<unknown[]>;
        }>("emailClient");
        if (!emailClient) {
          res.status(503).json({ error: "EmailClient not available" });
          return;
        }
        const { accountId, limit, unreadOnly, since } = req.query || {};
        if (!accountId) {
          res.status(400).json({ error: "accountId query param is required" });
          return;
        }
        const options: Record<string, unknown> = { accountId };
        if (limit !== undefined) options.limit = Number(limit);
        if (unreadOnly !== undefined) options.unreadOnly = unreadOnly === "true";
        if (since !== undefined) options.since = new Date(String(since));
        const emails = await emailClient.listEmails(options as never);
        res.json({ emails });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/email/emails/:accountId/:uid", async (req: Request, res: Response) => {
      try {
        const emailClient = this.registry.resolveService<{
          getEmail(accountId: string, uid: string): Promise<unknown>;
        }>("emailClient");
        if (!emailClient) {
          res.status(503).json({ error: "EmailClient not available" });
          return;
        }
        const email = await emailClient.getEmail(String(req.params.accountId), String(req.params.uid));
        res.json({ email });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/email/summary/:accountId", async (req: Request, res: Response) => {
      try {
        const emailClient = this.registry.resolveService<{
          getInboxSummary(accountId: string, options?: { since?: Date }): Promise<unknown>;
        }>("emailClient");
        if (!emailClient) {
          res.status(503).json({ error: "EmailClient not available" });
          return;
        }
        const since = req.query.since ? new Date(String(req.query.since)) : undefined;
        const summary = await emailClient.getInboxSummary(String(req.params.accountId), { since });
        res.json({ summary });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/email/health", async (_req: Request, res: Response) => {
      try {
        const emailClient = this.registry.resolveService<{
          healthCheck(): Promise<boolean>;
        }>("emailClient");
        if (!emailClient) {
          res.status(503).json({ error: "EmailClient not available" });
          return;
        }
        const healthy = await emailClient.healthCheck();
        res.json({ healthy });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ─── Intelligence API ───────────────────────────────────────────────
    // 暴露 TaskClassifier 服务的分类能力，供 WebUI 与外部客户端使用

    app.get("/api/intelligence/classify", (req: Request, res: Response) => {
      try {
        const taskClassifier = this.registry.resolveService<{
          classify(task: string): unknown;
        }>("taskClassifier");
        if (!taskClassifier) {
          res.status(503).json({ error: "TaskClassifier not available" });
          return;
        }
        const text = String(req.query.text ?? req.query.q ?? "").trim();
        if (!text) {
          res.status(400).json({ error: "Query parameter 'text' is required" });
          return;
        }
        const result = taskClassifier.classify(text);
        res.json(result);
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ─── Prometheus Metrics Endpoint ────────────────────────────────────
    // 暴露基础运行时指标（服务数、内存使用、运行时长）供 Prometheus/Grafana 抓取。
    // 完整指标由 Observability 服务收集，此处提供最小可用端点。

    app.get("/api/metrics", (_req: Request, res: Response) => {
      try {
        const mem = process.memoryUsage();
        const uptime = process.uptime();
        const services = this.registry.getAllServiceInfos?.() || [];
        const running = services.filter((s: any) => s?.status === "running").length;
        res.set("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
        const lines: string[] = [
          "# HELP evoclaw_services_total Total registered services",
          "# TYPE evoclaw_services_total gauge",
          `evoclaw_services_total ${services.length}`,
          "# HELP evoclaw_services_running Running services count",
          "# TYPE evoclaw_services_running gauge",
          `evoclaw_services_running ${running}`,
          "# HELP evoclaw_process_uptime_seconds Process uptime in seconds",
          "# TYPE evoclaw_process_uptime_seconds gauge",
          `evoclaw_process_uptime_seconds ${uptime.toFixed(2)}`,
          "# HELP evoclaw_process_memory_rss_bytes Resident set size in bytes",
          "# TYPE evoclaw_process_memory_rss_bytes gauge",
          `evoclaw_process_memory_rss_bytes ${mem.rss}`,
          "# HELP evoclaw_process_memory_heap_used_bytes Heap used in bytes",
          "# TYPE evoclaw_process_memory_heap_used_bytes gauge",
          `evoclaw_process_memory_heap_used_bytes ${mem.heapUsed}`,
          "# HELP evoclaw_process_memory_heap_total_bytes Heap total in bytes",
          "# TYPE evoclaw_process_memory_heap_total_bytes gauge",
          `evoclaw_process_memory_heap_total_bytes ${mem.heapTotal}`,
          "",
        ];
        res.send(lines.join("\n"));
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ─── System info endpoints for Dashboard ────────────────────────────

    app.get("/api/system/sessions", (_req: Request, res: Response) => {
      try {
        const sessionMgr = this.registry.resolveService<any>("sessionManager");
        let allSessions: any[] = [];
        if (sessionMgr) {
          const agents: string[] = sessionMgr.listAgents?.() || [];
          for (const agentId of agents) {
            const agentSessions = sessionMgr.listSessions?.(agentId) || [];
            if (Array.isArray(agentSessions)) {
              allSessions = allSessions.concat(agentSessions);
            }
          }
        }
        const result = allSessions.map((s: any) => ({
          id: s.sessionId || s.id,
          messageCount: s.turnCount || s.messageCount || 0,
          lastActive: s.updatedAt || s.lastActivityAt || new Date().toISOString(),
          compactionCount: s.compactionCount || 0,
          tokensUsed: s.tokenEstimate || s.tokensUsed || 0,
        }));
        res.json(result);
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/system/providers", (_req: Request, res: Response) => {
      try {
        const executor = this.registry.resolveService<{
          getProviders(): Array<{ id: string; name: string; provider?: string; model?: string; enabled: boolean; order: number; lastError?: string; lastErrorType?: string; successCount?: number; failureCount?: number }>;
        }>("agentModelExecutor");

        const providers = executor?.getProviders() || this.savedLLMProviders || [];
        const result = providers.map((p: any) => ({
          name: p.name || p.id,
          provider: p.provider || p.id,
          model: p.model || "default",
          status: p.enabled !== false ? "active" as const : "inactive" as const,
          lastError: p.lastError || undefined,
          lastErrorType: p.lastErrorType || undefined,
          successCount: p.successCount || 0,
          failureCount: p.failureCount || 0,
        }));

        res.json(result);
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/system/bootstrap-files", (_req: Request, res: Response) => {
      try {
        // Bootstrap files are loaded from the workspace directory (same as agent-model-executor)
        const workspacePath = path.resolve("data", "workspace");
        const files = ["AGENTS.md", "SOUL.md", "TOOLS.md", "IDENTITY.md"];
        const result = files.map((f) => {
          const filePath = path.join(workspacePath, f);
          const exists = fs.existsSync(filePath);
          return {
            path: f,
            exists,
            size: exists ? fs.statSync(filePath).size : 0,
          };
        });
        res.json(result);
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ============ Docs Routes ============
    // 项目文档（docs/*.md）的只读入口，供 WebUI DocsPage 渲染。
    // 对标 hermes 的 DocsPage（iframe 到 Docusaurus）：EvoClaw 没有独立文档站，
    // 直接把仓库里的 markdown 读出来交给前端 renderMarkdown 渲染。
    const DOCS_DIR = path.resolve("docs");

    app.get("/api/docs", (_req: Request, res: Response) => {
      try {
        if (!fs.existsSync(DOCS_DIR)) {
          res.json({ docs: [] });
          return;
        }
        const entries = fs.readdirSync(DOCS_DIR, { withFileTypes: true });
        const docs = entries
          .filter((e) => e.isFile() && /\.md$/i.test(e.name))
          .map((e) => {
            const full = path.join(DOCS_DIR, e.name);
            const stat = fs.statSync(full);
            return { name: e.name, size: stat.size, modifiedAt: stat.mtimeMs };
          })
          .sort((a, b) => a.name.localeCompare(b.name));
        res.json({ docs });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/docs/:name", (req: Request, res: Response) => {
      try {
        const name = String(req.params.name);
        // 拒绝路径穿越与非 .md 文件
        if (!name || name.includes("..") || name.includes("/") || name.includes("\\") || !/\.md$/i.test(name)) {
          res.status(400).json({ error: "Invalid doc name" });
          return;
        }
        const full = path.join(DOCS_DIR, name);
        if (!full.startsWith(DOCS_DIR) || !fs.existsSync(full)) {
          res.status(404).json({ error: "Document not found" });
          return;
        }
        const content = fs.readFileSync(full, "utf-8");
        res.json({ name, content });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/system/bootstrap-file/:file", (req: Request, res: Response) => {
      try {
        const filename = String(req.params.file);
        if (!["AGENTS.md", "SOUL.md", "TOOLS.md", "IDENTITY.md"].includes(filename)) {
          res.status(404).json({ error: "Unknown bootstrap file" });
          return;
        }
        const workspacePath = path.resolve("data", "workspace");
        const filePath = path.join(workspacePath, filename);
        if (!fs.existsSync(filePath)) {
          res.json({ path: filename, content: "", editable: true, exists: false });
          return;
        }
        const content = fs.readFileSync(filePath, "utf8");
        res.json({ path: filename, content, editable: true, exists: true });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.put("/api/system/bootstrap-file/:file", (req: Request, res: Response) => {
      try {
        const filename = String(req.params.file);
        if (!["AGENTS.md", "SOUL.md", "TOOLS.md", "IDENTITY.md"].includes(filename)) {
          res.status(404).json({ error: "Unknown bootstrap file" });
          return;
        }
        const { content } = req.body || {};
        if (typeof content !== "string") {
          res.status(400).json({ error: "content field (string) is required" });
          return;
        }
        const workspacePath = path.resolve("data", "workspace");
        const filePath = path.join(workspacePath, filename);
        if (!fs.existsSync(path.dirname(filePath))) {
          fs.mkdirSync(path.dirname(filePath), { recursive: true });
        }
        atomicWriteFileSync(filePath, content);
        res.json({ success: true, path: filename, bytes: Buffer.byteLength(content, "utf8") });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/config/llm", (_req: Request, res: Response) => {
      try {
        const executor = this.registry.resolveService<{
          getRegisteredTools(): unknown[];
          getProviders(): { id: string; name: string; enabled: boolean; order: number }[];
        }>("agentModelExecutor");
        // API keys are now ${VAR} references in JSON — safe to return directly
        // Add hasApiKey flag so frontend knows if a key is configured
        // R45（对标 hermes save_gate）：与 .env + JSON 多文件保存互斥，不读半保存态。
        const providers = configSaveGate.runExclusive(() =>
          (this.savedLLMProviders || []).map((p: Record<string, unknown>) => {
            const apiKey = p.apiKey as string | undefined;
            // hasApiKey: true only if there's a real key (not empty, not **** mask, not unresolved reference)
            let hasApiKey = false;
            if (apiKey && !apiKey.includes("****")) {
              if (this.envSecrets.isRef(apiKey)) {
                const resolved = this.envSecrets.resolve(apiKey);
                hasApiKey =
                  !!resolved &&
                  typeof resolved === "string" &&
                  resolved !== apiKey &&
                  !resolved.includes("****");
              } else {
                hasApiKey = true;
              }
            }
            return { ...p, hasApiKey };
          }),
        );
        res.json({
          executorTools: executor?.getRegisteredTools() || [],
          providers,
        });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.put("/api/config/llm", (req: Request, res: Response) => {
      try {
        const { providers } = req.body || {};
        if (Array.isArray(providers)) {
          // R45：.env 密钥与 llm-providers.json 引用在同一次保存栅栏内落盘
          configSaveGate.runExclusive(() => {
            const existingProviders = this.savedLLMProviders || [];
            const processedProviders = providers.map((p: Record<string, unknown>) => {
              const existing = existingProviders.find((e: Record<string, unknown>) => e.id === p.id);
              const result = { ...p };

              // v32 根治：UI 旧默认 60000 是「伪显式值」——会绕过 reasoning floor。
              // 写入时归一：恰好 60000（旧默认签名）→ 300000；用户显式其它值保留。
              if ((result.config as Record<string, unknown> | undefined)?.timeout === 60_000) {
                result.config = { ...(result.config as Record<string, unknown>), timeout: DEFAULT_LLM_REQUEST_TIMEOUT_MS };
              }

              if (typeof result.apiKey === "string") {
                const apiKey = result.apiKey;
                if (apiKey.includes("****")) {
                  // Frontend sent a masked key — keep the existing reference
                  result.apiKey = existing?.apiKey ?? "";
                } else if (apiKey && !this.envSecrets.isRef(apiKey)) {
                  // Frontend sent a new plaintext key — store in .env, save reference
                  const varName = EnvSecretManager.makeLLMKeyVar(result.id as string);
                  this.envSecrets.set(varName, apiKey);
                  result.apiKey = `\${${varName}}`;
                }
                // If it's already a ${VAR} reference, keep as-is
              }

              return result;
            });
            this.savedLLMProviders = processedProviders;
            this.persistLLMProviders(processedProviders);

            // Resolve references before applying
            const resolved = this.resolveLLMProviders(processedProviders);
            this.applyLLMProviders(resolved);
            // 成本计算依赖这些单价：保存后立刻生效并重算统计
            this.syncModelPricingToUsageTracker(processedProviders);
          });
        }
        res.json({ success: true });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/config/image-gen", (_req: Request, res: Response) => {
      try {
        // API keys are ${VAR} references in JSON — safe to return directly
        // Add hasApiKey flag so frontend knows if a key is configured
        const providers = configSaveGate.runExclusive(() =>
          (this.savedImageGenProviders || []).map((p: Record<string, unknown>) => {
            const apiKey = p.apiKey as string | undefined;
            let hasApiKey = false;
            if (apiKey && !apiKey.includes("****")) {
              if (this.envSecrets.isRef(apiKey)) {
                const resolved = this.envSecrets.resolve(apiKey);
                hasApiKey =
                  !!resolved &&
                  typeof resolved === "string" &&
                  resolved !== apiKey &&
                  !resolved.includes("****");
              } else {
                hasApiKey = true;
              }
            }
            return { ...p, hasApiKey };
          }),
        );
        res.json({ providers });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.put("/api/config/image-gen", (req: Request, res: Response) => {
      try {
        const { providers } = req.body || {};
        if (Array.isArray(providers)) {
          configSaveGate.runExclusive(() => {
            const existingProviders = this.savedImageGenProviders || [];
            const processedProviders = providers.map((p: Record<string, unknown>) => {
              const existing = existingProviders.find((e: Record<string, unknown>) => e.id === p.id);
              const result = { ...p };

              if (typeof result.apiKey === "string") {
                const apiKey = result.apiKey;
                if (apiKey.includes("****")) {
                  // Frontend sent a masked key — keep the existing reference
                  result.apiKey = existing?.apiKey ?? "";
                } else if (apiKey && !this.envSecrets.isRef(apiKey)) {
                  // Frontend sent a new plaintext key — store in .env, save reference
                  const varName = EnvSecretManager.makeImageGenKeyVar(result.id as string);
                  this.envSecrets.set(varName, apiKey);
                  result.apiKey = `\${${varName}}`;
                }
                // If it's already a ${VAR} reference, keep as-is
              }

              return result;
            });
            this.savedImageGenProviders = processedProviders;
            this.persistImageGenProviders(processedProviders);
          });
        }
        res.json({ success: true });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/config/video-gen", (_req: Request, res: Response) => {
      try {
        // API keys are ${VAR} references in JSON — safe to return directly
        // Add hasApiKey flag so frontend knows if a key is configured
        const providers = configSaveGate.runExclusive(() =>
          (this.savedVideoGenProviders || []).map((p: Record<string, unknown>) => {
            const apiKey = p.apiKey as string | undefined;
            let hasApiKey = false;
            if (apiKey && !apiKey.includes("****")) {
              if (this.envSecrets.isRef(apiKey)) {
                const resolved = this.envSecrets.resolve(apiKey);
                hasApiKey =
                  !!resolved &&
                  typeof resolved === "string" &&
                  resolved !== apiKey &&
                  !resolved.includes("****");
              } else {
                hasApiKey = true;
              }
            }
            return { ...p, hasApiKey };
          }),
        );
        res.json({ providers });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.put("/api/config/video-gen", (req: Request, res: Response) => {
      try {
        const { providers } = req.body || {};
        if (Array.isArray(providers)) {
          configSaveGate.runExclusive(() => {
            const existingProviders = this.savedVideoGenProviders || [];
            const processedProviders = providers.map((p: Record<string, unknown>) => {
              const existing = existingProviders.find((e: Record<string, unknown>) => e.id === p.id);
              const result = { ...p };

              if (typeof result.apiKey === "string") {
                const apiKey = result.apiKey;
                if (apiKey.includes("****")) {
                  // Frontend sent a masked key — keep the existing reference
                  result.apiKey = existing?.apiKey ?? "";
                } else if (apiKey && !this.envSecrets.isRef(apiKey)) {
                  // Frontend sent a new plaintext key — store in .env, save reference
                  const varName = EnvSecretManager.makeVideoGenKeyVar(result.id as string);
                  this.envSecrets.set(varName, apiKey);
                  result.apiKey = `\${${varName}}`;
                }
                // If it's already a ${VAR} reference, keep as-is
              }

              return result;
            });
            this.savedVideoGenProviders = processedProviders;
            this.persistVideoGenProviders(processedProviders);
          });
        }
        res.json({ success: true });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/config/channels", (_req: Request, res: Response) => {
      // ★ 2026-12-21 审计修复 G1：所有敏感字段一律掩码回传（配置了则返回 "****"），
      // 绝不回传明文或 ${VAR} 引用值；has* 标志供前端判断是否已配置。
      // 前端约定：回传 "****" 时服务端保留原引用，保存闭环不破坏。
      const channels = configSaveGate.runExclusive(() =>
        (this.savedChannels || []).map((ch: Record<string, unknown>) => {
          const result = { ...ch };
          for (const field of CHANNEL_SECRET_FIELDS) {
            const val = ch[field] as string | undefined;
            const hasKey = `has${field.charAt(0).toUpperCase()}${field.slice(1)}`;
            let configured = false;
            if (val && !val.includes("****")) {
              if (this.envSecrets.isRef(val)) {
                const resolved = this.envSecrets.resolve(val);
                // ★ 2026-12-22 审计修复：resolve 对未命中的 ${VAR} 回落为引用本身
                //（见 EnvSecretManager.resolve），此前据此判 configured=true——
                // 引用了但 .env 未设置的字段被报「已配置」且掩码回传 "****"，
                // 前端显示假状态掩盖配置缺失。须确认解析结果确为实际值（与原
                // 引用不同）才算已配置。
                configured =
                  !!resolved &&
                  typeof resolved === "string" &&
                  resolved !== val &&
                  !resolved.includes("****");
              } else {
                configured = true;
              }
            }
            (result as Record<string, unknown>)[hasKey] = configured;
            if (configured) {
              // 掩码回传：不暴露明文，也不暴露 .env 变量名
              (result as Record<string, unknown>)[field] = "****";
            }
          }
          return result;
        }),
      );
      res.json({ channels });
    });

    app.put("/api/config/channels", (req: Request, res: Response) => {
      const { channels } = req.body || {};
      if (Array.isArray(channels)) {
        // R45：多个 .env 密钥与 channels.json 引用在同一栅栏内写完
        configSaveGate.runExclusive(() => {
          const existingChannels = this.savedChannels || [];
          const processedChannels = channels.map((ch: Record<string, unknown>) => {
            const existing = existingChannels.find((e: Record<string, unknown>) => e.id === ch.id || e.type === ch.type);
            const result: Record<string, unknown> = existing ? { ...existing, ...ch } : { ...ch };

            // Preserve settings sub-object if it exists in existing but not in new
            if (existing?.settings && !ch.settings) {
              result.settings = existing.settings;
            }

            // Process sensitive fields: store plaintext in .env, save ${VAR} reference
            for (const field of CHANNEL_SECRET_FIELDS) {
              const val = result[field] as string | undefined;
              if (typeof val === "string") {
                if (val.includes("****")) {
                  // Frontend sent a masked value — keep the existing reference
                  result[field] = existing?.[field] ?? "";
                } else if (val && !this.envSecrets.isRef(val)) {
                  // Frontend sent a new plaintext value — store in .env, save reference
                  const varName = EnvSecretManager.makeChannelVar(ch.id as string, field);
                  this.envSecrets.set(varName, val);
                  result[field] = `\${${varName}}`;
                }
                // If it's already a ${VAR} reference, keep as-is
              }
            }

            return result;
          });
          this.savedChannels = processedChannels;
          this.persistChannels(processedChannels);

          // 在栅栏内解析引用，避免外部 applyChannels 异步边界读到半保存态
          const resolved = this.resolveChannelConfigs(processedChannels);
          void this.applyChannels(resolved).catch((err: unknown) => {
            process.stderr.write(`[ProtocolAdapter] applyChannels (save) failed: ${String(err)}\n`);
          });
        });
      }
      res.json({ success: true });
    });

    app.post("/api/channels/:id/test", async (req: Request, res: Response) => {
      try {
        const channelId = String(req.params.id);
        const channelManager = this.registry.resolveService<{
          getAdapter(type: string): { healthCheck(): Promise<import("./channel-manager.js").ChannelHealthResult> } | undefined;
        }>("channelManager");
        if (!channelManager) {
          res.status(503).json({ status: "error", message: "Channel manager not available" });
          return;
        }
        const adapter = channelManager.getAdapter(channelId);
        if (!adapter) {
          res.status(404).json({ status: "error", message: `No adapter found for channel: ${channelId}. Please save the configuration first and ensure the channel is enabled.` });
          return;
        }
        const result = await adapter.healthCheck();
        res.json({
          status: result.healthy ? "ok" : "error",
          message: result.message,
          details: result.details,
          suggestions: result.suggestions,
        });
      } catch (err) {
        res.status(500).json({ status: "error", message: String(err) });
      }
    });

    app.get("/api/evolution/dashboard", async (_req: Request, res: Response) => {
      try {
        const evolutionEngine = this.registry.resolveService<{
          getCycleHistory(): Promise<unknown[]>;
          getFeedbackHistory(): unknown[];
          getLearningStats(): unknown;
          getLearningEntries(filter?: Record<string, unknown>): unknown[];
          getLearningSessions(): unknown[];
          getActiveProgressReports(): unknown[];
        }>("evolutionEngine");
        if (!evolutionEngine) {
          res.status(503).json({ error: "evolutionEngine not available" });
          return;
        }
        const cycles = await evolutionEngine.getCycleHistory();
        const feedback = evolutionEngine.getFeedbackHistory();
        const learning = evolutionEngine.getLearningStats();
        const cycleList = cycles as Array<Record<string, unknown>>;

        // Get patterns from ExperienceAnalyzer
        const experienceAnalyzer = this.registry.resolveService<{
          getPatterns(): Array<{ id: string; type: string; category: string; description: string; confidence: number; frequency: number }>;
        }>("experienceAnalyzer");
        const rawPatterns = experienceAnalyzer?.getPatterns() || [];
        const patterns = rawPatterns.map((p) => ({
          name: p.category || p.type || p.id,
          count: p.frequency || 0,
          confidence: p.confidence || 0,
        }));

        // Map cycles to frontend-expected format
        const mappedCycles = cycleList.map((c) => {
          const candidatesGeneratedRaw = c.candidatesGenerated;
          const candidatesGenerated = Array.isArray(c.candidates) ? c.candidates.length : (typeof candidatesGeneratedRaw === "number" && Number.isFinite(candidatesGeneratedRaw) ? candidatesGeneratedRaw : 0);
          const candidatesPassedRaw = c.candidatesPassed;
          const candidatesPassed = Array.isArray(c.candidates) ? (c.candidates as unknown[]).filter((x) => (x as Record<string, unknown>)?.passed).length : (typeof candidatesPassedRaw === "number" && Number.isFinite(candidatesPassedRaw) ? candidatesPassedRaw : 0);
          const scoreRaw = (c.evaluation as Record<string, unknown>)?.score;
          const evalScoreRaw = c.evaluationScore;
          const score = typeof scoreRaw === "number" && Number.isFinite(scoreRaw) ? scoreRaw : 0;
          const evalScore = typeof evalScoreRaw === "number" && Number.isFinite(evalScoreRaw) ? evalScoreRaw : 0;
          return {
            id: String(c.id || ""),
            source: String(c.source || c.trigger || ""),
            status: String(c.status || "unknown"),
            startedAt: c.startedAt ? new Date(c.startedAt as string | number).toISOString() : "",
            completedAt: c.completedAt ? new Date(c.completedAt as string | number).toISOString() : null,
            duration: c.startedAt && c.completedAt
              ? new Date(c.completedAt as string | number).getTime() - new Date(c.startedAt as string | number).getTime()
              : 0,
            candidatesGenerated,
            candidatesPassed,
            evaluationScore: score || evalScore,
            // rejected 周期的诊断原因（constraint gate 拦截明细 / 沙箱错误），
            // 让进化页能看到「为什么全被拒」而非清一色 rejected 且零信息
            rejectionReason: String((c.feedback as Record<string, unknown> | null | undefined)?.rejectionReason || ""),
          };
        });

        res.json({
          cycles: mappedCycles,
          feedback,
          patterns,
          learning,
          summary: {
            totalCycles: cycleList.length,
            successRate: cycleList.length > 0
              ? cycleList.filter((c) => c.status === "completed").length / cycleList.length
              : 0,
            avgEvaluationScore: mappedCycles.length > 0
              ? mappedCycles.reduce((sum, c) => sum + c.evaluationScore, 0) / mappedCycles.length
              : 0,
            totalCandidates: mappedCycles.reduce((sum, c) => sum + c.candidatesGenerated, 0),
          },
        });
      } catch (err) {
        res.status(500).json({ cycles: [], feedback: [], patterns: [], learning: null, summary: { totalCycles: 0, successRate: 0, avgEvaluationScore: 0, totalCandidates: 0 } });
      }
    });

    app.get("/api/evolution/learning/stats", async (_req: Request, res: Response) => {
      try {
        const evolutionEngine = this.registry.resolveService<{
          getLearningStats(): unknown;
        }>("evolutionEngine");
        if (!evolutionEngine) {
          res.status(503).json({ error: "evolutionEngine not available" });
          return;
        }
        res.json(evolutionEngine.getLearningStats());
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/evolution/learning/entries", async (req: Request, res: Response) => {
      try {
        const evolutionEngine = this.registry.resolveService<{
          getLearningEntries(filter?: Record<string, unknown>): unknown[];
        }>("evolutionEngine");
        if (!evolutionEngine) { res.status(503).json({ error: "evolutionEngine not available" }); return; }
        const filter: Record<string, unknown> = {};
        if (req.query.trigger) filter.trigger = String(req.query.trigger);
        if (req.query.category) filter.category = String(req.query.category);
        if (req.query.resolved !== undefined) filter.resolved = req.query.resolved === "true";
        if (req.query.severity) filter.severity = String(req.query.severity);
        if (req.query.source) filter.source = String(req.query.source);
        if (req.query.tags) filter.tags = String(req.query.tags).split(",");
        if (req.query.limit) filter.limit = Math.max(1, Math.min(parseInt(String(req.query.limit), 10) || 50, 1000));
        if (req.query.offset) filter.offset = Math.max(0, parseInt(String(req.query.offset), 10) || 0);
        res.json(evolutionEngine.getLearningEntries(filter));
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/evolution/learning/sessions", async (_req: Request, res: Response) => {
      try {
        const evolutionEngine = this.registry.resolveService<{
          getLearningSessions(): unknown[];
        }>("evolutionEngine");
        if (!evolutionEngine) { res.status(503).json({ error: "evolutionEngine not available" }); return; }
        res.json(evolutionEngine.getLearningSessions());
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/evolution/progress/active", async (_req: Request, res: Response) => {
      try {
        const evolutionEngine = this.registry.resolveService<{
          getActiveProgressReports(): unknown[];
        }>("evolutionEngine");
        if (!evolutionEngine) { res.status(503).json({ error: "evolutionEngine not available" }); return; }
        res.json(evolutionEngine.getActiveProgressReports());
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/evolution/learning/correction", async (req: Request, res: Response) => {
      try {
        const { title, context, originalError, correction, preferredApproach, source, tags, triggerEvolution } = req.body || {};
        this.eventBus.publish("user.correction_received", {
          title, context, originalError, correction, preferredApproach,
          source: source || "api", tags, triggerEvolution,
          taskId: `correction-${Date.now()}`,
          description: title || context,
        }, "protocol-adapter").catch(() => { /* EventBus 内部已 allSettled，此处兜底 */ });
        res.status(202).json({ status: "recorded", message: "Correction learning entry created" });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/evolution/learning/gap", async (req: Request, res: Response) => {
      try {
        const { capability, title, context, suggestedSolution, source, tags, triggerEvolution } = req.body || {};
        this.eventBus.publish("capability.gap_detected", {
          capability, title: title || capability, context, suggestedSolution,
          source: source || "api", tags, triggerEvolution,
          taskId: `gap-${Date.now()}`,
          description: context || `缺少能力: ${capability || ""}`,
        }, "protocol-adapter");
        res.status(202).json({ status: "recorded", message: "Capability gap recorded" });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/evolution/learning/failure", async (req: Request, res: Response) => {
      try {
        const { service, endpoint, error: errorMsg, context, rootCause, fallback, fallbackCode, source, severity, tags, triggerEvolution } = req.body || {};
        this.eventBus.publish("external.failure_detected", {
          service, endpoint, error: errorMsg, context, rootCause, fallback, fallbackCode,
          source: source || "api", severity, tags, triggerEvolution,
          taskId: `failure-${Date.now()}`,
          description: context || `外部依赖失败: ${service || endpoint || ""}`,
        }, "protocol-adapter").catch(() => { /* EventBus 内部已 allSettled，此处兜底 */ });
        res.status(202).json({ status: "recorded", message: "External failure recorded" });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/evolution/learning/improvement", async (req: Request, res: Response) => {
      try {
        const { title, description, context, isOutdated, newApproach, recommendedAction, improvedCode, source, tags, triggerEvolution } = req.body || {};
        this.eventBus.publish("knowledge.improvement_found", {
          title, description, context, isOutdated, newApproach, recommendedAction, improvedCode,
          source: source || "api", tags, triggerEvolution,
          taskId: `improvement-${Date.now()}`,
        }, "protocol-adapter").catch(() => { /* EventBus 内部已 allSettled，此处兜底 */ });
        res.status(202).json({ status: "recorded", message: "Knowledge improvement recorded" });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/evolution/trigger", async (req: Request, res: Response) => {
      try {
        const evolutionEngine = this.registry.resolveService<{
          triggerManualEvolution(targetSkill: string | null, description: string, source?: string): Promise<{ id: string; status: string; source: string; startedAt: Date }>;
        }>("evolutionEngine");
        if (!evolutionEngine) {
          res.status(503).json({ error: "Evolution engine not available" });
          return;
        }
        const { targetSkill, description, source } = req.body || {};
        const effectiveDescription = description || `Manual evolution triggered at ${new Date().toISOString()}`;
        const cycle = await evolutionEngine.triggerManualEvolution(
          targetSkill || null,
          effectiveDescription,
          source
        );
        res.json({ success: true, cycle: { id: cycle.id, status: cycle.status, source: cycle.source, startedAt: cycle.startedAt } });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/evolution/trigger-skill", async (req: Request, res: Response) => {
      try {
        const evolutionEngine = this.registry.resolveService<{
          triggerSkillEvolution(skillId: string, skillName: string, errorInfo?: string): Promise<{ id: string; status: string; source: string; startedAt: Date }>;
        }>("evolutionEngine");
        if (!evolutionEngine) {
          res.status(503).json({ error: "Evolution engine not available" });
          return;
        }
        const { skillId, skillName, errorInfo } = req.body || {};
        if (!skillId || !skillName) {
          res.status(400).json({ error: "skillId and skillName are required" });
          return;
        }
        const cycle = await evolutionEngine.triggerSkillEvolution(skillId, skillName, errorInfo);
        res.json({ success: true, cycle: { id: cycle.id, status: cycle.status, source: cycle.source, startedAt: cycle.startedAt } });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/evolution/feedback", async (req: Request, res: Response) => {
      try {
        const evolutionEngine = this.registry.resolveService<{
          submitUserFeedback(cycleId: string, adopted: boolean, comment?: string): Promise<void>;
        }>("evolutionEngine");
        if (!evolutionEngine) {
          res.status(503).json({ error: "Evolution engine not available" });
          return;
        }
        const { cycleId, adopted, comment } = req.body || {};
        if (!cycleId || adopted === undefined) {
          res.status(400).json({ error: "cycleId and adopted are required" });
          return;
        }
        await evolutionEngine.submitUserFeedback(cycleId, adopted, comment);
        res.json({ success: true, message: "Feedback recorded" });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ── A/B 进化闭环观测与手动回收（R39）──
    app.get("/api/evolution/ab", async (_req: Request, res: Response) => {
      try {
        const engine = this.registry.resolveService<{
          getABStatus(): Array<Record<string, unknown>>;
        }>("evolutionEngine");
        if (!engine) {
          res.status(503).json({ error: "Evolution engine not available" });
          return;
        }
        res.json({ tests: engine.getABStatus() });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/evolution/ab/check", async (_req: Request, res: Response) => {
      try {
        const engine = this.registry.resolveService<{
          checkABRollbacks(): Promise<number>;
        }>("evolutionEngine");
        if (!engine) {
          res.status(503).json({ error: "Evolution engine not available" });
          return;
        }
        res.json({ rollbacks: await engine.checkABRollbacks() });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/evolution/stats", async (_req: Request, res: Response) => {
      try {
        const evolutionEngine = this.registry.resolveService<{
          getEvolutionStats(): Record<string, unknown>;
        }>("evolutionEngine");
        if (!evolutionEngine) {
          res.status(503).json({ error: "Evolution engine not available" });
          return;
        }
        res.json(evolutionEngine.getEvolutionStats());
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ── OpenSpace 对齐：技能质量库 + 手动后置分析（2026-11-22）──
    app.get("/api/evolution/quality", async (req: Request, res: Response) => {
      try {
        const store = this.registry.resolveService<{
          getStats(): Record<string, unknown>;
          getAll(): Array<Record<string, unknown>>;
          isLowQuality(name: string): boolean;
        }>("skillQualityStore");
        if (!store) {
          res.status(503).json({ error: "Skill quality store not available" });
          return;
        }
        const coordinator = this.registry.resolveService<{
          getStats(): Record<string, unknown>;
        }>("evolutionCoordinator");
        const limitRaw = Number(req.query.limit ?? 200);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(1000, limitRaw)) : 200;
        const entries = store.getAll().slice(0, limit).map((entry) => ({
          ...entry,
          completionRate:
            Number(entry.totalApplied) > 0
              ? Number(entry.totalCompleted) / Number(entry.totalApplied)
              : 1,
          effectiveRate:
            Number(entry.totalSelections) > 0
              ? Number(entry.totalCompleted) / Number(entry.totalSelections)
              : 0,
          fallbackRate:
            Number(entry.totalApplied) > 0
              ? Number(entry.totalFallbacks) / Number(entry.totalApplied)
              : 0,
          lowQuality: store.isLowQuality(String(entry.key ?? entry.name ?? "")),
        }));
        res.json({
          stats: store.getStats(),
          coordinator: coordinator?.getStats() ?? null,
          skills: entries,
        });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/evolution/analyze", async (req: Request, res: Response) => {
      try {
        const coordinator = this.registry.resolveService<{
          handleRun(input: Record<string, unknown>): Promise<Record<string, unknown> | null>;
        }>("evolutionCoordinator");
        if (!coordinator) {
          res.status(503).json({ error: "Evolution coordinator not available" });
          return;
        }
        const { taskId, sessionId, message, reply, status, durationMs, isSubagent } = req.body || {};
        if (!taskId || typeof taskId !== "string" || !message || typeof message !== "string") {
          res.status(400).json({ error: "taskId and message are required" });
          return;
        }
        const normalizedStatus =
          status === "failed" || status === "cancelled" ? status : "completed";
        const analysis = await coordinator.handleRun({
          taskId,
          sessionId: typeof sessionId === "string" ? sessionId : undefined,
          message,
          reply: typeof reply === "string" ? reply : "",
          status: normalizedStatus,
          durationMs: typeof durationMs === "number" ? durationMs : undefined,
          isSubagent: isSubagent === true,
        });
        res.json({ success: true, analysis });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/system/audit", async (req: Request, res: Response) => {
      try {
        const auditCenter = this.registry.resolveService<{
          query(query: Record<string, unknown>): { records: unknown[]; total: number };
          getStatistics(): unknown;
          getAlerts(acknowledged?: boolean): unknown[];
        }>("auditCenter");
        if (!auditCenter) {
          res.status(503).json({ error: "Audit center not available" });
          return;
        }
        const stats = auditCenter.getStatistics();
        const alerts = auditCenter.getAlerts(false);
        res.json({ stats, alerts });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/persona/greeting", (_req: Request, res: Response) => {
      try {
        const executor = this.registry.resolveService<{
          getGreeting(): string | null;
          getPersona(): { name: string; title: string; masterTerm: string; tone: string };
          hasBeenGreeted(): boolean;
        }>("agentModelExecutor");
        if (!executor) {
          res.json({
            greeting: "您好主人！我是 EvoClaw小助手 您的专属EvoClaw智能助理 🧬\n\n很高兴为您服务！有什么需要，随时吩咐我！",
            name: "EvoClaw小助手",
            masterTerm: "主人",
            isFirstSession: true,
          });
          return;
        }
        const greeting = executor.getGreeting();
        const persona = executor.getPersona();
        res.json({
          greeting: greeting || "",
          name: persona.name,
          masterTerm: persona.masterTerm,
          isFirstSession: greeting !== null,
        });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ─── Persona（多角色管理）路由 ────────────────────────────────────────
    // 对标 hermes Profile 的「身份」子集：多个命名角色 + 切换。
    // EvoClaw 的配置是全局的，因此 persona 只管身份（name/title/masterTerm/tone/introduction），
    // 不承载模型/MCP/技能配置——那些仍走全局 config。
    app.get("/api/personas", (_req: Request, res: Response) => {
      try {
        const pm = this.registry.resolveService<{
          listPersonas(): Array<Record<string, unknown>>;
        }>("personaManager");
        if (!pm) { res.status(503).json({ error: "personaManager not available" }); return; }
        res.json({ personas: pm.listPersonas() });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/personas/active", (_req: Request, res: Response) => {
      try {
        const pm = this.registry.resolveService<{
          getActivePersona(): Record<string, unknown> | null;
        }>("personaManager");
        if (!pm) { res.status(503).json({ error: "personaManager not available" }); return; }
        const active = pm.getActivePersona();
        res.json({ persona: active || null });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/personas", async (req: Request, res: Response) => {
      try {
        const pm = this.registry.resolveService<{
          createPersona(data: Record<string, unknown>): Record<string, unknown>;
        }>("personaManager");
        if (!pm) { res.status(503).json({ error: "personaManager not available" }); return; }
        const body = req.body || {};
        const persona = pm.createPersona({
          name: String(body.name || ""),
          title: body.title != null ? String(body.title) : undefined,
          masterTerm: body.masterTerm != null ? String(body.masterTerm) : undefined,
          tone: body.tone != null ? String(body.tone) : undefined,
          introduction: body.introduction != null ? String(body.introduction) : undefined,
        });
        res.status(201).json({ success: true, persona });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(400).json({ error: msg });
      }
    });

    app.put("/api/personas/:name", async (req: Request, res: Response) => {
      try {
        const pm = this.registry.resolveService<{
          updatePersona(name: string, data: Record<string, unknown>): Record<string, unknown>;
        }>("personaManager");
        if (!pm) { res.status(503).json({ error: "personaManager not available" }); return; }
        const body = req.body || {};
        const persona = pm.updatePersona(String(req.params.name), {
          name: body.name != null ? String(body.name) : undefined,
          title: body.title != null ? String(body.title) : undefined,
          masterTerm: body.masterTerm != null ? String(body.masterTerm) : undefined,
          tone: body.tone != null ? String(body.tone) : undefined,
          introduction: body.introduction != null ? String(body.introduction) : undefined,
        });
        res.json({ success: true, persona });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(400).json({ error: msg });
      }
    });

    app.delete("/api/personas/:name", (req: Request, res: Response) => {
      try {
        const pm = this.registry.resolveService<{
          deletePersona(name: string): boolean;
        }>("personaManager");
        if (!pm) { res.status(503).json({ error: "personaManager not available" }); return; }
        const removed = pm.deletePersona(String(req.params.name));
        if (!removed) { res.status(404).json({ error: "Persona not found" }); return; }
        res.json({ success: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(400).json({ error: msg });
      }
    });

    app.post("/api/personas/:name/activate", (req: Request, res: Response) => {
      try {
        const pm = this.registry.resolveService<{
          setActivePersona(name: string): Record<string, unknown>;
          getActivePersonaConfig(): Record<string, unknown>;
        }>("personaManager");
        if (!pm) { res.status(503).json({ error: "personaManager not available" }); return; }
        const persona = pm.setActivePersona(String(req.params.name));
        // 切换角色后同步到 AgentModelExecutor，使后续对话的 greeting/语气/自称即时生效
        const executor = this.registry.resolveService<{
          configurePersona(persona: Record<string, unknown>): void;
        }>("agentModelExecutor");
        if (executor) {
          try { executor.configurePersona(pm.getActivePersonaConfig()); } catch { /* 同步失败不阻塞切换 */ }
        }
        res.json({ success: true, persona });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(400).json({ error: msg });
      }
    });

    // ─── Env（运行时环境变量管理）路由 ────────────────────────────────────
    // 对标 hermes web/src/pages/EnvPage 的 env var 子集：list / set / delete。
    // EvoClaw 的 SecretsManager 管的是**凭证**（加密 API key），与 env var 是两个概念，
    // 因此 env var 需要独立的运行时管理（原只能在启动前改 .env）。
    app.get("/api/env", (_req: Request, res: Response) => {
      try {
        const em = this.registry.resolveService<{
          list(): Array<Record<string, unknown>>;
        }>("envManager");
        if (!em) { res.status(503).json({ error: "envManager not available" }); return; }
        res.json({ env: em.list() });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/env", (req: Request, res: Response) => {
      try {
        const em = this.registry.resolveService<{
          set(key: string, value: string): Record<string, unknown>;
        }>("envManager");
        if (!em) { res.status(503).json({ error: "envManager not available" }); return; }
        const body = req.body || {};
        const key = String(body.key || "");
        const value = String(body.value ?? "");
        if (!key) { res.status(400).json({ error: "key is required" }); return; }
        const entry = em.set(key, value);
        res.json({ success: true, entry });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(400).json({ error: msg });
      }
    });

    app.delete("/api/env/:key", (req: Request, res: Response) => {
      try {
        const em = this.registry.resolveService<{
          delete(key: string): boolean;
        }>("envManager");
        if (!em) { res.status(503).json({ error: "envManager not available" }); return; }
        const removed = em.delete(String(req.params.key));
        if (!removed) { res.status(404).json({ error: "Env var not found" }); return; }
        res.json({ success: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(400).json({ error: msg });
      }
    });
    // 切换后立即写入运行时策略：文件工具、shell 工具、human-approval 都读同一份。
    app.get("/api/security-level", (_req: Request, res: Response) => {
      try {
        res.json({
          current: getActiveSecurityPolicy(),
          levels: listSecurityPolicies(),
        });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/security-level", async (req: Request, res: Response) => {
      try {
        const raw = (req.body as { level?: unknown } | undefined)?.level;
        if (raw === undefined) {
          res.status(400).json({ error: "level is required (strict | normal | risky)" });
          return;
        }
        const normalized = normalizeSecurityLevel(raw);
        const requested = String(raw).trim().toLowerCase();
        // 拒绝无法识别的取值，别把拼写错误静默降级成默认档
        const known = new Set(["strict", "normal", "risky", "严格", "严格安全", "一定风险", "风险"]);
        if (!known.has(requested)) {
          res.status(400).json({ error: `未知的安全等级 "${String(raw)}"，可选：strict | normal | risky` });
          return;
        }
        const policy = setActiveSecurityLevel(normalized);

        // 运行时已生效（先落内存，让本次会话立刻按新档位走）；
        // 再持久化：内存配置 + config.json 的单个键。
        // 用 persistPath 而不是 saveToFile —— 后者会把整份默认配置
        // （含 auth.jwtSecret 等运行时值）全量写进磁盘。
        const cfg = this.registry.resolveService<{
          set(path: string, value: unknown): Promise<void>;
          persistPath(filePath: string, configPath: string, value: unknown): Promise<void>;
          getFilePath?(): string | undefined;
        }>("config");
        let persisted = false;
        let persistError: string | undefined;
        if (cfg) {
          const target = cfg.getFilePath?.() ?? path.resolve(process.cwd(), "config.json");
          try {
            await cfg.set("security.securityLevel", normalized);
            await cfg.persistPath(target, "security.securityLevel", normalized);
            persisted = true;
          } catch (err) {
            persistError = err instanceof Error ? err.message : String(err);
          }
        } else {
          persistError = "config service unavailable";
        }
        process.stdout.write(
          `[SecurityLevel] switched to "${normalized}" (${policy.label})` +
          `${persisted ? " [persisted]" : ` [NOT persisted: ${persistError}]`}\n`,
        );
        res.json({
          success: true,
          current: policy,
          levels: listSecurityPolicies(),
          persisted,
          persistError,
          // 明确告知重启后是否还是这个档位
          note: persisted
            ? undefined
            : "设置已在本次运行中生效，但未能写入 config.json，重启后会回落到默认值",
        });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/permission/approve", async (req: Request, res: Response) => {
      try {
        const { requestId, whitelist } = req.body || {};
        if (!requestId) {
          res.status(400).json({ error: "requestId is required" });
          return;
        }

        const permMgr = this.registry.resolveService<{
          approveRequest(id: string, addToWhitelist?: boolean): { id: string; operation: string; target: string; status: string } | undefined;
          denyRequest(id: string): { id: string; operation: string; target: string; status: string } | undefined;
          getPendingRequests(): Array<{ id: string; operation: string; target: string; description: string; status: string }>;
          addToWhitelist(operation: string, target: string): unknown;
          removeFromWhitelist(operation: string, target: string): boolean;
          getWhitelist(): Array<{ operation: string; targetPattern: string; createdAt: Date }>;
        }>("permissionManager");

        if (!permMgr) {
          res.status(503).json({ error: "Permission manager not available" });
          return;
        }

        const result = permMgr.approveRequest(String(requestId), whitelist === true);
        if (!result) {
          // ★ P0：HITL 请求（hitl-*）由 HumanApprovalManager 登记，不在
          // PermissionManager 中；WebUI 聊天审批弹窗统一走本路由，必须回退，
          // 否则批准高危操作永远 404。
          const agentExecutor = this.registry.resolveService<{
            approveOperation(approvalId: string, decidedBy: string, trustFuture?: boolean): boolean;
          }>("agentModelExecutor");
          const approved = agentExecutor?.approveOperation(String(requestId), "webui", whitelist === true) ?? false;
          if (!approved) {
            res.status(404).json({ error: "Request not found or already processed" });
            return;
          }
          res.json({ success: true, request: { id: String(requestId), operation: "", target: "", status: "approved" } });
          return;
        }

        // Sync to PermissionRelay so the Permissions page shows the decision
        const permRelay = this.registry.resolveService<{
          approve(id: string, by?: string): unknown;
          deny(id: string, reason?: string, by?: string): unknown;
        }>("permissionRelay");
        if (permRelay) {
          permRelay.approve(String(requestId), "webui");
        }

        res.json({ success: true, request: result });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/permission/deny", async (req: Request, res: Response) => {
      try {
        const { requestId } = req.body || {};
        if (!requestId) {
          res.status(400).json({ error: "requestId is required" });
          return;
        }

        const permMgr = this.registry.resolveService<{
          denyRequest(id: string): { id: string; operation: string; target: string; status: string } | undefined;
          getPendingRequests(): Array<{ id: string; operation: string; target: string; description: string; status: string }>;
        }>("permissionManager");

        if (!permMgr) {
          res.status(503).json({ error: "Permission manager not available" });
          return;
        }

        const result = permMgr.denyRequest(String(requestId));
        if (!result) {
          // ★ P0：HITL 请求回退到 HumanApprovalManager（内部会发布 permission.denied）
          const agentExecutor = this.registry.resolveService<{
            rejectOperation(approvalId: string, decidedBy: string, reason?: string): boolean;
          }>("agentModelExecutor");
          const denied = agentExecutor?.rejectOperation(String(requestId), "webui", "Denied from Web UI") ?? false;
          if (!denied) {
            res.status(404).json({ error: "Request not found or already processed" });
            return;
          }
          res.json({ success: true, request: { id: String(requestId), operation: "", target: "", status: "denied" } });
          return;
        }

        // Sync to PermissionRelay so the Permissions page shows the decision
        const permRelay = this.registry.resolveService<{
          approve(id: string, by?: string): unknown;
          deny(id: string, reason?: string, by?: string): unknown;
        }>("permissionRelay");
        if (permRelay) {
          permRelay.deny(String(requestId), "Denied from Web UI", "webui");
        }

        res.json({ success: true, request: result });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/permission/requests", async (_req: Request, res: Response) => {
      try {
        const permMgr = this.registry.resolveService<{
          getPendingRequests(): Array<{ id: string; operation: string; target: string; description: string; status: string }>;
        }>("permissionManager");

        if (!permMgr) {
          res.status(503).json({ error: "permissionManager not available" });
          return;
        }

        res.json({ requests: permMgr.getPendingRequests() });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/permission/whitelist", async (_req: Request, res: Response) => {
      try {
        const permMgr = this.registry.resolveService<{
          getWhitelist(): Array<{ operation: string; targetPattern: string; createdAt: Date }>;
        }>("permissionManager");

        if (!permMgr) {
          res.status(503).json({ error: "permissionManager not available" });
          return;
        }

        res.json({ whitelist: permMgr.getWhitelist() });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.delete("/api/permission/whitelist", async (req: Request, res: Response) => {
      try {
        const { operation, target } = req.body || {};
        if (!operation || !target) {
          res.status(400).json({ error: "operation and target are required" });
          return;
        }

        const permMgr = this.registry.resolveService<{
          removeFromWhitelist(operation: string, target: string): boolean;
        }>("permissionManager");

        if (!permMgr) {
          res.status(503).json({ error: "Permission manager not available" });
          return;
        }

        const removed = permMgr.removeFromWhitelist(String(operation), String(target));
        res.json({ success: removed });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // 新增白名单条目。支持两种负载：
    //   1. { path, permissions } —— allowlist add 单条（CLI 兼容）
    //   2. { entries: [{ operation, target }] } 或顶层数组 —— 批量导入（policy 文件）
    app.post("/api/permission/whitelist", async (req: Request, res: Response) => {
      try {
        const permMgr = this.registry.resolveService<{
          addToWhitelist(operation: string, target: string): unknown;
        }>("permissionManager");

        if (!permMgr) {
          res.status(503).json({ error: "Permission manager not available" });
          return;
        }

        const body = req.body || {};
        const entries: Array<{ operation: string; target: string }> = [];
        if (typeof body.path === "string" && typeof body.permissions === "string") {
          entries.push({ operation: body.permissions, target: body.path });
        } else if (Array.isArray(body)) {
          for (const e of body) {
            if (e && typeof e.operation === "string" && typeof e.target === "string") {
              entries.push({ operation: e.operation, target: e.target });
            }
          }
        } else if (Array.isArray(body.entries)) {
          for (const e of body.entries) {
            if (e && typeof e.operation === "string" && typeof e.target === "string") {
              entries.push({ operation: e.operation, target: e.target });
            }
          }
        }

        if (entries.length === 0) {
          res.status(400).json({ error: "path and permissions (or entries[]) are required" });
          return;
        }

        let added = 0;
        for (const e of entries) {
          permMgr.addToWhitelist(e.operation, e.target);
          added++;
        }
        res.json({ success: true, added });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/cli/execute", async (req: Request, res: Response) => {
      try {
        const { command } = req.body || {};
        if (!command || typeof command !== "string") {
          res.status(400).json({ error: "Command is required" });
          return;
        }

        const validation = validateCliCommand(command);
        if (!validation.valid) {
          res.status(400).json({ error: validation.reason || "Invalid command" });
          return;
        }

        const startTime = Date.now();
        const result = await executeCliCommand(command);
        const duration = Date.now() - startTime;

        if (result.timedOut) {
          res.json({
            success: false,
            output: result.stdout || result.stderr || "",
            error: result.stderr || "Command timed out after 30 seconds",
            exitCode: -1,
            duration,
            timedOut: true,
          });
          return;
        }

        res.json({
          success: result.exitCode === 0,
          output: result.stdout || result.stderr || "",
          error: result.exitCode !== 0 ? (result.stderr || `Command exited with code ${result.exitCode}`) : null,
          exitCode: result.exitCode,
          duration,
          timedOut: false,
        });
      } catch (err) {
        this.handleError(err, res, "CLI execution failed");
      }
    });

    // ─── Plugin API routes ──────────────────────────────────────────────────

    app.get("/api/plugins", async (_req: Request, res: Response) => {
      try {
        const pluginManager = this.registry.resolveService("pluginManager") as { getPlugins(): Array<{ manifest: { name: string; version: string; description: string; author?: string }; status: string; error?: string; hooks?: Array<{ type: string; priority: string }>; hookCount?: number; registeredAt?: string }> } | undefined;
        const localizationService = this.registry.resolveService<{
          needsChineseTranslation(text: string): boolean;
          translateToChinese(text: string, context?: string): Promise<string>;
        }>("localizationService");

        const plugins = pluginManager?.getPlugins() ?? [];

        const enrichedPlugins = await Promise.all(plugins.map(async (p) => {
          const result: Record<string, unknown> = {
            manifest: p.manifest,
            status: p.status,
            error: p.error,
            // 真实 hooks 摘要与注册时间（PluginManager 提供）
            hooks: p.hooks ?? [],
            hookCount: p.hookCount ?? (p.hooks ?? []).length,
            registeredAt: p.registeredAt,
          };

          if (localizationService && p.manifest.description && localizationService.needsChineseTranslation(p.manifest.description)) {
            try {
              const description_zh = await localizationService.translateToChinese(p.manifest.description, `插件"${p.manifest.name}"的描述`);
              if (description_zh && description_zh !== p.manifest.description) {
                result.i18n = { description_zh, translatedAt: new Date().toISOString() };
              }
            } catch (err) { console.debug("[ProtocolAdapter]", err instanceof Error ? err.message : String(err)); }
          }

          return result;
        }));

        res.json({
          success: true,
          plugins: enrichedPlugins,
        });
      } catch (err) {
        this.handleError(err, res, "Failed to list plugins");
      }
    });

    // ── Cost Tracker 查询端点（★ 2026-11-23 P2 接线）──
    // 此前 getCostSummary/getSessionCost 是零消费死码。挂在 /api/plugins/:name
    // 之前（Express 注册顺序），把成本追踪器接给运维/前端（TokenUsagePage 可复用）。
    app.get("/api/plugins/cost-summary", async (_req: Request, res: Response) => {
      try {
        const { getCostSummary, getSessionCost } = await import("@evoclaw/agent/plugins");
        const summary = getCostSummary();
        res.json({ success: true, summary });
      } catch (err) {
        this.handleError(err, res, "Failed to fetch cost summary");
      }
    });

    app.get("/api/plugins/session-cost/:sessionId", async (req: Request, res: Response) => {
      try {
        const { getSessionCost } = await import("@evoclaw/agent/plugins");
        const sessionId = String(req.params.sessionId);
        res.json({ success: true, sessionCost: getSessionCost(sessionId) });
      } catch (err) {
        this.handleError(err, res, "Failed to fetch session cost");
      }
    });

    app.post("/api/plugins/install", async (req: Request, res: Response) => {
      try {
        let { name, version, source } = req.body;
        if (!name) {
          res.status(400).json({ success: false, error: "Plugin name is required" });
          return;
        }

        // Strip @tag suffix from name if present (e.g. "@scope/pkg@latest" → "@scope/pkg")
        const lastAt = name.lastIndexOf("@");
        if (lastAt > 0 && !name.slice(0, lastAt).endsWith("/")) {
          const possibleTag = name.slice(lastAt + 1);
          if (/^[a-zA-Z0-9._-]+$/.test(possibleTag)) {
            name = name.slice(0, lastAt);
          }
        }

        const pluginManager = this.registry.resolveService("pluginManager") as {
          registerPlugin(plugin: unknown): Promise<void>;
          getPlugins(): Array<{ manifest: { name: string; version: string; description: string }; status: string; error?: string }>;
          runHooks(hook: {
            type: "before_install";
            packageName: string;
            version: string;
            source: string;
            scanFindings?: string[];
          }): Promise<{ blocked: boolean; blockReason?: string }>;
        } | undefined;

        if (!pluginManager) {
          res.status(503).json({ error: "Plugin manager not available" });
          return;
        }

        // P2 安装前准入：走已存在的 before_install hook（此前零调用点）。
        // 钩子异常 fail-closed —— 准入检查本身失败时不能放行安装。
        const guardInstall = async (pkgName: string, pkgVersion: string, pkgSource: string): Promise<string | null> => {
          try {
            const result = await pluginManager.runHooks({
              type: "before_install",
              packageName: pkgName,
              version: pkgVersion,
              source: pkgSource,
              scanFindings: [],
            });
            return result.blocked ? (result.blockReason || "blocked by plugin guard") : null;
          } catch (err) {
            return `plugin install guard failed: ${err instanceof Error ? err.message : String(err)}`;
          }
        };

        // Try to dynamically import built-in plugin
        try {
          const { BUILTIN_PLUGIN_FACTORIES } = await import("@evoclaw/agent/plugins");
          const factory = BUILTIN_PLUGIN_FACTORIES.find((f: () => { manifest: { name: string } }) => {
            try { return f().manifest.name.toLowerCase() === name.toLowerCase(); } catch (err) { console.debug("[ProtocolAdapter]", err instanceof Error ? err.message : String(err)); return false; }
          });
          if (factory) {
            const plugin = factory();
            const blocked = await guardInstall(plugin.manifest.name, plugin.manifest.version, "builtin");
            if (blocked) {
              res.status(403).json({ success: false, error: blocked });
              return;
            }
            await pluginManager.registerPlugin(plugin);
            res.json({ success: true, message: `Plugin "${plugin.manifest.name}" installed`, plugin: { name: plugin.manifest.name, version: plugin.manifest.version } });
            return;
          }
        } catch {
          // Dynamic import may fail if @evoclaw/agent is not built
        }

        // 已安装的插件（含内置）直接返回成功
        const existing = pluginManager.getPlugins().find((p) => p.manifest.name.toLowerCase() === name.toLowerCase());
        if (existing) {
          res.json({ success: true, message: `Plugin "${name}" is already installed`, plugin: { name: existing.manifest.name, version: existing.manifest.version } });
          return;
        }

        // 非内置插件同样先过 before_install 准入（安全门控不因「反正装不上」而跳过）；
        // guardInstall 异常 fail-closed，返回 403。
        const communityBlocked = await guardInstall(name, version || "0.1.0", source || "community");
        if (communityBlocked) {
          res.status(403).json({ success: false, error: communityBlocked });
          return;
        }

        // ★ 不再为非内置名字注册 no-op stub 并返回 success:true。
        //   旧行为让「安装插件 xxx」看似成功（CLI 打 ✅、WebUI 显示安装成功），
        //   实际注册的是 healthCheck=false 的空壳、无工具无 hook、重启即消失。
        //   既然没有真实下载/加载第三方插件代码的能力，就诚实报错并给出可操作路径。
        res.status(404).json({
          success: false,
          stub: true,
          error:
            `Plugin "${name}" is not a built-in plugin and third-party plugin installation is not supported. ` +
            `Available built-ins: GET /api/plugins/available. ` +
            `To add a plugin, place it under packages/agent/src/plugins/ (see docs/plugin-development.md) and rebuild.`,
        });
      } catch (err) {
        this.handleError(err, res, "Failed to install plugin");
      }
    });

    // List available built-in plugins (not yet installed)
    // Derives from BUILTIN_PLUGIN_FACTORIES manifest, excluding already-installed ones.
    app.get("/api/plugins/available", async (_req: Request, res: Response) => {
      try {
        const pluginManager = this.registry.resolveService("pluginManager") as {
          getPlugins(): Array<{ manifest: { name: string; version: string; description: string; author?: string }; status: string; error?: string }>;
        } | undefined;
        const installedNames = new Set(
          (pluginManager?.getPlugins() ?? []).map(p => p.manifest.name.toLowerCase())
        );

        // Load BUILTIN_PLUGIN_FACTORIES dynamically (avoids hard dependency in gateway)
        let available: Array<{ id: string; name: string; version: string; description: string; author: string; installed: boolean }> = [];
        try {
          const mod = await import("@evoclaw/agent/plugins");
          const factories: Array<() => { manifest: { name: string; version: string; description: string; author?: string } }> = mod.BUILTIN_PLUGIN_FACTORIES || [];
          available = factories.map(factory => {
            const plugin = factory();
            const m = plugin.manifest;
            return {
              id: m.name.toLowerCase().replace(/\s+/g, "-"),
              name: m.name,
              version: m.version,
              description: m.description,
              author: m.author || "evoclaw",
              installed: installedNames.has(m.name.toLowerCase()),
            };
          });
        } catch {
          // If agent package not available, return empty list
        }

        res.json({ success: true, available });
      } catch (err) {
        this.handleError(err, res, "Failed to list available plugins");
      }
    });

    app.delete("/api/plugins/:name", async (req: Request, res: Response) => {
      try {
        const name = String(req.params.name);
        const pluginManager = this.registry.resolveService("pluginManager") as { unregisterPlugin(name: string): Promise<void> } | undefined;
        if (pluginManager) {
          await pluginManager.unregisterPlugin(name);
        }
        res.json({ success: true, message: `Plugin "${name}" removed` });
      } catch (err) {
        this.handleError(err, res, "Failed to remove plugin");
      }
    });

    app.post("/api/plugins/:name/toggle", (req: Request, res: Response) => {
      try {
        const name = String(req.params.name);
        const { status } = req.body;
        if (status !== "enabled" && status !== "disabled") {
          res.status(400).json({ error: "Invalid status, must be 'enabled' or 'disabled'" });
          return;
        }
        const pluginManager = this.registry.resolveService("pluginManager") as { setPluginStatus(name: string, status: "active" | "disabled"): void } | undefined;
        if (pluginManager) {
          pluginManager.setPluginStatus(name, status === "enabled" ? "active" : "disabled");
        }
        res.json({ success: true, name, status });
      } catch (err) {
        this.handleError(err, res, "Failed to toggle plugin");
      }
    });

    // ─── Scheduler / Cron API routes ────────────────────────────────────────

    app.get("/api/scheduler/tasks", (_req: Request, res: Response) => {
      try {
        const scheduleManager = this.registry.resolveService("scheduleManager") as {
          listTasks(): Array<Record<string, unknown>>;
          getStats(): Record<string, unknown>;
        } | undefined;
        if (!scheduleManager) {
          res.status(503).json({ error: "scheduleManager not available" });
          return;
        }
        const tasks = scheduleManager.listTasks();
        const stats = scheduleManager.getStats();
        res.json({ success: true, tasks, stats });
      } catch (err) {
        this.handleError(err, res, "Failed to list scheduler tasks");
      }
    });

    app.post("/api/scheduler/tasks", (req: Request, res: Response) => {
      try {
        const scheduleManager = this.registry.resolveService("scheduleManager") as {
          createTask(opts: {
            name: string;
            cronExpression?: string;
            runAt?: string;
            description?: string;
            handlerType: string;
            handlerConfig?: Record<string, unknown>;
            enabled?: boolean;
            timezone?: string;
            catchUp?: boolean;
            graceMinutes?: number;
          }): Record<string, unknown>;
        } | undefined;
        if (!scheduleManager) {
          res.status(503).json({ error: "Scheduler not available" });
          return;
        }

        const { name, cronExpression, runAt, description, handlerType, enabled, handlerConfig, timezone, catchUp, graceMinutes } = req.body || {};
        // ★ 一次性原语：给了 runAt（ISO 时间戳）即可省略 cronExpression
        if (!name || (!cronExpression && !runAt)) {
          res.status(400).json({ error: "name is required; cronExpression (recurring) or runAt (one-shot ISO timestamp) is required" });
          return;
        }
        if (cronExpression && /[;|$`&\n\r]/.test(cronExpression)) {
          res.status(400).json({ error: "cronExpression contains invalid characters" });
          return;
        }
        if (runAt && !Number.isFinite(Date.parse(String(runAt)))) {
          res.status(400).json({ error: "runAt must be a valid ISO timestamp" });
          return;
        }

        // Map Web UI handler types to ScheduleManager handler types
        // ★ 治本：shell/agent_prompt 此前不在映射表 → 静默回落 custom（空 handler），
        //   用户经 REST 建的 shell 任务到点不执行。全量枚举，未知类型才回落 custom。
        const handlerTypeMap: Record<string, string> = {
          system: "system_cleanup",
          skills: "custom",
          memory: "custom",
          chat: "custom",
          email_check: "email_check",
          report_generate: "report_generate",
          browser_action: "browser_action",
          system_cleanup: "system_cleanup",
          custom: "custom",
          shell: "shell",
          agent_prompt: "agent_prompt",
        };
        const mappedHandlerType = handlerTypeMap[handlerType] || "custom";

        // ★ R28（Web UI 快捷模板全类修复）：旧 UI 的 system/skills/memory/chat
        // 四类 handler 在服务端分别映射到 system_cleanup/custom（只 publish
        // 无人消费的事件），到点被记 success:true 却什么也没做。统一降级为
        // agent_prompt：用任务描述（模板已填好）当 prompt，真起独立会话执行。
        // 显式 handlerConfig 优先——高级调用者仍可指定 command/prompt 等原语。
        const noopLegacyTypes = new Set(["system", "skills", "memory", "chat"]);
        const hasConfig = handlerConfig && typeof handlerConfig === "object" && Object.keys(handlerConfig).length > 0;
        let effectiveType = mappedHandlerType;
        let effectiveConfig = hasConfig ? handlerConfig as Record<string, unknown> : undefined;
        if (noopLegacyTypes.has(String(handlerType)) && !hasConfig) {
          effectiveType = "agent_prompt";
          effectiveConfig = { prompt: String(description || name || "").trim() };
        }
        // fail-closed：custom/system_cleanup 没有任何可执行动作时过去的创建
        // 会静默产生「永远绿色但零产出」的任务；显式拒绝并给出替代路径。
        if ((effectiveType === "custom" || effectiveType === "system_cleanup") && !effectiveConfig?.prompt && !effectiveConfig?.command) {
          res.status(400).json({ error: `handlerType "${handlerType}" needs handlerConfig with prompt/command; use agent_prompt with a description for an autonomous task` });
          return;
        }

        const task = scheduleManager.createTask({
          name,
          ...(runAt ? { runAt: String(runAt) } : { cronExpression: String(cronExpression) }),
          description: description || "",
          handlerType: effectiveType as "email_check" | "report_generate" | "browser_action" | "system_cleanup" | "custom" | "shell" | "agent_prompt",
          ...(effectiveConfig ? { handlerConfig: effectiveConfig } : {}),
          enabled: enabled !== false,
          ...(typeof timezone === "string" && timezone.trim() ? { timezone: timezone.trim() } : {}),
          ...(typeof catchUp === "boolean" ? { catchUp } : {}),
          ...(graceMinutes !== undefined && graceMinutes !== null && Number.isFinite(Number(graceMinutes)) ? { graceMinutes: Number(graceMinutes) } : {}),
        });

        res.status(201).json({ success: true, task });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(400).json({ error: message });
      }
    });

    app.put("/api/scheduler/tasks/:taskId", (req: Request, res: Response) => {
      try {
        const scheduleManager = this.registry.resolveService("scheduleManager") as {
          updateTask(taskId: string, updates: Record<string, unknown>): Record<string, unknown> | null;
        } | undefined;
        if (!scheduleManager) {
          res.status(503).json({ error: "Scheduler not available" });
          return;
        }

        const taskId = String(req.params.taskId);
        const updates: Record<string, unknown> = {};
        if (req.body.name !== undefined) updates.name = req.body.name;
        if (req.body.cronExpression !== undefined) updates.cronExpression = req.body.cronExpression;
        if (req.body.runAt !== undefined) updates.runAt = String(req.body.runAt);
        if (req.body.description !== undefined) updates.description = req.body.description;
        if (req.body.enabled !== undefined) updates.enabled = req.body.enabled;
        if (req.body.timezone !== undefined) updates.timezone = String(req.body.timezone);
        if (typeof req.body.catchUp === "boolean") updates.catchUp = req.body.catchUp;
        if (req.body.graceMinutes !== undefined && Number.isFinite(Number(req.body.graceMinutes))) updates.graceMinutes = Number(req.body.graceMinutes);

        const result = scheduleManager.updateTask(taskId, updates);
        if (!result) {
          res.status(404).json({ error: "Task not found" });
          return;
        }
        res.json({ success: true, task: result });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(400).json({ error: message });
      }
    });

    app.delete("/api/scheduler/tasks/:taskId", (req: Request, res: Response) => {
      try {
        const scheduleManager = this.registry.resolveService("scheduleManager") as {
          deleteTask(taskId: string): boolean;
        } | undefined;
        if (!scheduleManager) {
          res.status(503).json({ error: "Scheduler not available" });
          return;
        }

        const taskId = String(req.params.taskId);
        const removed = scheduleManager.deleteTask(taskId);
        if (!removed) {
          res.status(404).json({ error: "Task not found" });
          return;
        }
        res.json({ success: true });
      } catch (err) {
        this.handleError(err, res, "Failed to delete task");
      }
    });

    app.post("/api/scheduler/tasks/:taskId/run", async (req: Request, res: Response) => {
      try {
        const scheduleManager = this.registry.resolveService("scheduleManager") as {
          executeTask(taskId: string): Promise<Record<string, unknown>>;
        } | undefined;
        if (!scheduleManager) {
          res.status(503).json({ error: "Scheduler not available" });
          return;
        }

        const taskId = String(req.params.taskId);
        const result = await scheduleManager.executeTask(taskId);
        res.json({ success: result.success, result });
      } catch (err) {
        this.handleError(err, res, "Failed to execute task");
      }
    });

    app.get("/api/scheduler/history", (req: Request, res: Response) => {
      try {
        const scheduleManager = this.registry.resolveService("scheduleManager") as {
          getRunHistory(taskId?: string, limit?: number): Array<Record<string, unknown>>;
        } | undefined;
        if (!scheduleManager) {
          res.status(503).json({ error: "scheduleManager not available" });
          return;
        }
        const taskId = req.query.taskId as string | undefined;
        const limit = Math.max(1, Math.min(parseInt(String(req.query.limit ?? "20"), 10) || 20, 200));
        const history = scheduleManager.getRunHistory(taskId, limit);
        res.json({ success: true, history });
      } catch (err) {
        this.handleError(err, res, "Failed to get scheduler history");
      }
    });

    // 投递闭环：持久执行台账（SQLite）。跨重启可审计；scheduleManager 未注入
    // executionStore 时回退内存历史，端点仍可用（返回 success + source=memory）。
    app.get("/api/scheduler/executions", (req: Request, res: Response) => {
      try {
        const scheduleManager = this.registry.resolveService("scheduleManager") as {
          getExecutionHistory?: (taskId?: string, limit?: number) => Array<Record<string, unknown>>;
          getExecutionStats?: () => Record<string, unknown>;
        } | undefined;
        if (!scheduleManager || typeof scheduleManager.getExecutionHistory !== "function") {
          res.status(503).json({ error: "persistent execution history not available" });
          return;
        }
        const taskId = req.query.taskId as string | undefined;
        const limit = Math.max(1, Math.min(parseInt(String(req.query.limit ?? "50"), 10) || 50, 500));
        const executions = scheduleManager.getExecutionHistory(taskId, limit);
        const stats = typeof scheduleManager.getExecutionStats === "function"
          ? scheduleManager.getExecutionStats()
          : undefined;
        res.json({ success: true, executions, stats });
      } catch (err) {
        this.handleError(err, res, "Failed to get scheduler executions");
      }
    });

    // ─── Session API routes ─────────────────────────────────────────────────

    app.get("/api/sessions", (_req: Request, res: Response) => {
      try {
        const sessionManager = this.registry.resolveService("sessionManager") as {
          listAgents(): string[];
          listSessions(agentId: string): Array<{ sessionId: string; agentId: string; status: string; turnCount: number; createdAt: string; updatedAt: string; customName?: string; title?: string; titleSource?: string }>;
        } | undefined;

        if (!sessionManager) {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.status(503).json({ error: "sessionManager not available" });
          return;
        }

        const agents = sessionManager.listAgents();
        const allSessions: unknown[] = [];
        for (const agentId of agents) {
          const sessions = sessionManager.listSessions(agentId);
          for (const s of sessions) {
            allSessions.push(s);
          }
        }

        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.json({ success: true, sessions: allSessions });
      } catch (err) {
        this.handleError(err, res, "Failed to list sessions");
      }
    });

    app.get("/api/sessions/:agentId/:sessionId", (req: Request, res: Response) => {
      try {
        const agentId = String(req.params.agentId);
        const sessionId = String(req.params.sessionId);
        const sessionManager = this.registry.resolveService("sessionManager") as {
          loadSession(agentId: string, sessionId: string): { session: Record<string, unknown>; turns: Array<Record<string, unknown>>; predecessorId?: string; successorId?: string } | null;
        } | undefined;

        if (!sessionManager) {
          res.status(404).json({ success: false, error: "Session manager not available" });
          return;
        }

        const result = sessionManager.loadSession(agentId, sessionId);
        if (!result) {
          res.status(404).json({ success: false, error: "Session not found" });
          return;
        }

        res.json({ success: true, ...result });
      } catch (err) {
        this.handleError(err, res, "Failed to load session");
      }
    });

    app.post("/api/sessions", (req: Request, res: Response) => {
      try {
        const { agentId, sessionId } = req.body;
        const sessionManager = this.registry.resolveService("sessionManager") as {
          createSession(agentId: string, options?: { sessionId?: string }): Record<string, unknown>;
        } | undefined;

        if (!sessionManager) {
          res.status(500).json({ success: false, error: "Session manager not available" });
          return;
        }

        const session = sessionManager.createSession(agentId ?? "default", { sessionId });
        res.json({ success: true, session });
      } catch (err) {
        this.handleError(err, res, "Failed to create session");
      }
    });

    // 重命名会话（更新 customName）
    app.patch("/api/sessions/:agentId/:sessionId", async (req: Request, res: Response) => {
      try {
        const agentId = String(req.params.agentId);
        const sessionId = String(req.params.sessionId);
        const sessionManager = this.registry.resolveService("sessionManager") as {
          loadSessionMeta(agentId: string, sessionId: string): import("@evoclaw/agent").SessionInfo | null;
          updateSessionMetaAsync(session: import("@evoclaw/agent").SessionInfo): Promise<void>;
        } | undefined;

        if (!sessionManager) {
          res.status(500).json({ success: false, error: "Session manager not available" });
          return;
        }

        const session = sessionManager.loadSessionMeta(agentId, sessionId);
        if (!session) {
          res.status(404).json({ success: false, error: "Session not found" });
          return;
        }

        const body = req.body as { customName?: string };
        if (body.customName !== undefined) {
          session.customName = body.customName.trim() || undefined;
        }
        // 使用异步版本避免 sleepSync 阻塞事件循环
        await sessionManager.updateSessionMetaAsync(session);
        res.json({ success: true, session });
      } catch (err) {
        this.handleError(err, res, "Failed to rename session");
      }
    });

    app.delete("/api/sessions/:agentId/:sessionId", async (req: Request, res: Response) => {
      try {
        const agentId = String(req.params.agentId);
        const sessionId = String(req.params.sessionId);
        const sessionManager = this.registry.resolveService("sessionManager") as {
          deleteSessionAsync(agentId: string, sessionId: string): Promise<boolean>;
        } | undefined;

        if (!sessionManager) {
          res.status(500).json({ success: false, error: "Session manager not available" });
          return;
        }

        // R19E：live-lease 守卫（hermes mutation-guard 最小切片）——会话有在途
        // chat 时拒绝删除。删目录后在途 turn 的 appendTurn 落 ENOENT / 幽灵
        // 复活目录，且持久化层（JSONL）与会话目录是两棵不同树，删除不干净。
        const busyExecutor = this.registry.resolveService<{ isSessionBusy?(sessionId: string): boolean; clearChatHistory(sessionId?: string): void }>("agentModelExecutor");
        if (busyExecutor?.isSessionBusy?.(sessionId)) {
          res.status(409).json({ success: false, busy: true, error: "Session has an in-flight turn; abort it first (POST /api/chat/cancel)." });
          return;
        }

        // 使用异步版本避免 sleepSync 阻塞事件循环
        const success = await sessionManager.deleteSessionAsync(agentId, sessionId);
        if (success) {
          // 清理 executor 中的会话级缓存（conversationHistory/iterationBudgets 等），防止 Map 无限增长
          const executor = this.registry.resolveService<{ clearChatHistory(sessionId?: string): void }>("agentModelExecutor");
          try { executor?.clearChatHistory(sessionId); } catch { /* ignore */ }
          res.json({ success: true, message: "Session deleted successfully" });
        } else {
          res.status(404).json({ success: false, error: "Session not found" });
        }
      } catch (err) {
        this.handleError(err, res, "Failed to delete session");
      }
    });

    // ─── Queue API routes ──────────────────────────────────────────────────

    app.get("/api/queue/:sessionId", (req: Request, res: Response) => {
      try {
        const sessionId = String(req.params.sessionId);
        const queueManager = this.registry.resolveService("queueManager") as {
          getQueue(sessionId: string): Array<Record<string, unknown>>;
        } | undefined;

        if (!queueManager) {
          res.status(503).json({ success: false, error: "Queue manager not available" });
          return;
        }

        const queue = queueManager.getQueue(sessionId);
        res.json({ success: true, queue });
      } catch (err) {
        this.handleError(err, res, "Failed to get queue");
      }
    });

    app.get("/api/queue", (_req: Request, res: Response) => {
      try {
        const queueManager = this.registry.resolveService("queueManager") as {
          getQueue(sessionId: string): Array<Record<string, unknown>>;
          getAllSessions(): string[];
        } | undefined;

        if (!queueManager) {
          res.status(503).json({ error: "queueManager not available" });
          return;
        }

        const sessionIds = queueManager.getAllSessions();
        const allQueues: Record<string, Array<Record<string, unknown>>> = {};
        for (const sid of sessionIds) {
          allQueues[sid] = queueManager.getQueue(sid);
        }
        res.json({ success: true, sessions: allQueues });
      } catch (err) {
        this.handleError(err, res, "Failed to get all queues");
      }
    });

    app.post("/api/queue/enqueue", (req: Request, res: Response) => {
      try {
        const { sessionId, message, mode } = req.body || {};
        if (!sessionId || !message) {
          res.status(400).json({ success: false, error: "sessionId and message are required" });
          return;
        }

        const queueManager = this.registry.resolveService("queueManager") as {
          enqueue(sessionId: string, message: string, mode?: string): Record<string, unknown>;
          getQueue(sessionId: string): Array<Record<string, unknown>>;
        } | undefined;

        if (!queueManager) {
          res.status(503).json({ success: false, error: "Queue manager not available" });
          return;
        }

        // Check queue size limit (10 max)
        const queue = queueManager.getQueue(sessionId);
        if (queue.length >= 10) {
          res.status(429).json({ success: false, error: "Queue is full (max 10 messages)" });
          return;
        }

        const item = queueManager.enqueue(sessionId, String(message), mode || "followup");
        res.json({ success: true, item });
      } catch (err) {
        this.handleError(err, res, "Failed to enqueue message");
      }
    });

    app.post("/api/queue/dequeue", (req: Request, res: Response) => {
      try {
        const { sessionId } = req.body || {};
        if (!sessionId) {
          res.status(400).json({ success: false, error: "sessionId is required" });
          return;
        }

        const queueManager = this.registry.resolveService("queueManager") as {
          dequeue(sessionId: string): Record<string, unknown> | undefined;
        } | undefined;

        if (!queueManager) {
          res.status(503).json({ success: false, error: "Queue manager not available" });
          return;
        }

        const item = queueManager.dequeue(sessionId);
        if (!item) {
          res.json({ success: true, item: null });
          return;
        }
        res.json({ success: true, item });
      } catch (err) {
        this.handleError(err, res, "Failed to dequeue message");
      }
    });

    app.post("/api/queue/mark-done", (req: Request, res: Response) => {
      try {
        const { itemId, result } = req.body || {};
        if (!itemId) {
          res.status(400).json({ success: false, error: "itemId is required" });
          return;
        }

        const queueManager = this.registry.resolveService("queueManager") as {
          markDone(itemId: string, result?: string): void;
        } | undefined;

        if (!queueManager) {
          res.status(503).json({ success: false, error: "Queue manager not available" });
          return;
        }

        queueManager.markDone(itemId, result);
        res.json({ success: true });
      } catch (err) {
        this.handleError(err, res, "Failed to mark item as done");
      }
    });

    app.delete("/api/queue/:itemId", (req: Request, res: Response) => {
      try {
        const itemId = String(req.params.itemId);
        const queueManager = this.registry.resolveService("queueManager") as {
          removeItem(itemId: string): boolean;
        } | undefined;

        if (!queueManager) {
          res.status(503).json({ success: false, error: "Queue manager not available" });
          return;
        }

        const removed = queueManager.removeItem(itemId);
        if (!removed) {
          res.status(404).json({ success: false, error: "Queue item not found" });
          return;
        }
        res.json({ success: true });
      } catch (err) {
        this.handleError(err, res, "Failed to delete queue item");
      }
    });

    app.put("/api/queue/reorder", (req: Request, res: Response) => {
      try {
        const { sessionId, orderedIds } = req.body || {};
        if (!sessionId || !Array.isArray(orderedIds)) {
          res.status(400).json({ success: false, error: "sessionId and orderedIds (array) are required" });
          return;
        }

        const queueManager = this.registry.resolveService("queueManager") as {
          reorderItems(sessionId: string, orderedIds: string[]): boolean;
        } | undefined;

        if (!queueManager) {
          res.status(503).json({ success: false, error: "Queue manager not available" });
          return;
        }

        const ok = queueManager.reorderItems(sessionId, orderedIds);
        res.json({ success: ok });
      } catch (err) {
        this.handleError(err, res, "Failed to reorder queue");
      }
    });

    app.put("/api/queue/move", (req: Request, res: Response) => {
      try {
        const { sessionId, itemId, direction } = req.body || {};
        if (!sessionId || !itemId || !direction) {
          res.status(400).json({ success: false, error: "sessionId, itemId, and direction are required" });
          return;
        }

        const queueManager = this.registry.resolveService("queueManager") as {
          moveItem(sessionId: string, itemId: string, direction: "up" | "down"): boolean;
        } | undefined;

        if (!queueManager) {
          res.status(503).json({ success: false, error: "Queue manager not available" });
          return;
        }

        const ok = queueManager.moveItem(sessionId, itemId, direction);
        res.json({ success: ok });
      } catch (err) {
        this.handleError(err, res, "Failed to move queue item");
      }
    });

    app.put("/api/queue/:itemId", (req: Request, res: Response) => {
      try {
        const itemId = String(req.params.itemId);
        const { message } = req.body || {};
        if (!message) {
          res.status(400).json({ success: false, error: "message is required" });
          return;
        }

        const queueManager = this.registry.resolveService("queueManager") as {
          updateItem(itemId: string, message: string): Record<string, unknown> | undefined;
        } | undefined;

        if (!queueManager) {
          res.status(503).json({ success: false, error: "Queue manager not available" });
          return;
        }

        const updated = queueManager.updateItem(itemId, String(message));
        if (!updated) {
          res.status(404).json({ success: false, error: "Queue item not found or not editable" });
          return;
        }
        res.json({ success: true, item: updated });
      } catch (err) {
        this.handleError(err, res, "Failed to update queue item");
      }
    });

    app.post("/api/queue/clear", (req: Request, res: Response) => {
      try {
        const { sessionId } = req.body || {};

        const queueManager = this.registry.resolveService("queueManager") as {
          getQueue(sessionId: string): Array<Record<string, unknown>>;
          clearQueue(sessionId: string): void;
          getAllSessions(): string[];
        } | undefined;

        if (!queueManager) {
          res.status(503).json({ success: false, error: "Queue manager not available" });
          return;
        }

        if (!sessionId) {
          // 未指定 sessionId 时清空所有会话（日志页展示的是全部会话，按钮应作用于可见范围）
          const sessionIds = queueManager.getAllSessions();
          let cleared = 0;
          for (const sid of sessionIds) {
            cleared += queueManager.getQueue(sid).length;
            queueManager.clearQueue(sid);
          }
          res.json({ success: true, cleared, allSessions: true });
          return;
        }

        // 清空前先获取数量，用于返回 cleared 计数
        const cleared = queueManager.getQueue(sessionId).length;
        queueManager.clearQueue(sessionId);
        res.json({ success: true, cleared });
      } catch (err) {
        this.handleError(err, res, "Failed to clear queue");
      }
    });

    // ─── Channel API routes ──────────────────────────────────────────────────

    app.get("/api/channels/status", (_req: Request, res: Response) => {
      try {
        const channelManager = this.registry.resolveService("channelManager") as {
          getAllStatuses(): Array<{ type: string; label: string; enabled: boolean; connected: boolean; messageCount: number }>;
        } | undefined;

        res.json({
          success: true,
          channels: channelManager?.getAllStatuses() ?? [],
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get channel status");
      }
    });

    app.get("/api/channels/active", (_req: Request, res: Response) => {
      try {
        const channelManager = this.registry.resolveService("channelManager") as {
          getActiveChannels(): string[];
        } | undefined;

        res.json({
          success: true,
          activeChannels: channelManager?.getActiveChannels() ?? [],
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get active channels");
      }
    });

    app.get("/api/channels/approved", (req: Request, res: Response) => {
      try {
        const channel = req.query.channel as string;
        const channelManager = this.registry.resolveService("channelManager") as {
          getDMPolicy(channel: string): string;
          isPeerApproved?: (channel: string, peerId: string) => boolean;
        } | undefined;

        res.json({
          success: true,
          channel,
          dmPolicy: channelManager?.getDMPolicy(channel ?? "webchat"),
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get approved peers");
      }
    });

    app.post("/api/channels/pairing/approve", (req: Request, res: Response) => {
      try {
        const { code } = req.body;
        const channelManager = this.registry.resolveService("channelManager") as {
          approvePairing(code: string): boolean;
        } | undefined;

        const result = channelManager?.approvePairing(code ?? "") ?? false;
        res.json({ success: result, message: result ? "Pairing approved" : "Invalid pairing code" });
      } catch (err) {
        this.handleError(err, res, "Failed to approve pairing");
      }
    });

    // 拒绝（丢弃）待审批的配对码。路径参数：:channel :code
    app.delete("/api/channels/pairing/:channel/:code", (req: Request, res: Response) => {
      try {
        const { channel, code } = req.params || {};
        if (!channel || !code) {
          res.status(400).json({ error: "channel and code are required" });
          return;
        }
        const channelManager = this.registry.resolveService("channelManager") as {
          rejectPairing(code: string, channel?: string): boolean;
        } | undefined;

        const result = channelManager?.rejectPairing(String(code), String(channel)) ?? false;
        res.json({ success: result, message: result ? "Pairing rejected" : "Invalid or expired pairing code" });
      } catch (err) {
        this.handleError(err, res, "Failed to reject pairing");
      }
    });

    // ─── Commitments (OpenClaw 兼容) ─────────────────────────────────────
    // 由 packages/agent 的 CommitmentManager 支撑，已注册为 "commitmentManager" 服务。
    // 端点：POST /api/commitments, GET /api/commitments, GET /api/commitments/summary,
    //       GET /api/commitments/:id, POST /api/commitments/:id/dismiss
    app.post("/api/commitments", async (req: Request, res: Response) => {
      try {
        const mgr = this.registry.resolveService<{
          create(params: unknown): unknown;
        }>("commitmentManager");
        if (!mgr) {
          res.status(503).json({ error: "commitmentManager not available" });
          return;
        }
        const { description, sessionId, agentId, deadline, metadata, tags } = req.body || {};
        if (!description || typeof description !== "string") {
          res.status(400).json({ error: "description (string) is required" });
          return;
        }
        const commitment = mgr.create({ description, sessionId, agentId, deadline, metadata, tags });
        res.json({ commitment });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/commitments", async (_req: Request, res: Response) => {
      try {
        const mgr = this.registry.resolveService<{
          list(filter?: unknown): unknown[];
        }>("commitmentManager");
        if (!mgr) {
          res.status(503).json({ error: "commitmentManager not available" });
          return;
        }
        res.json({ commitments: mgr.list() });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // summary 必须在 :id 之前注册，避免 "summary" 被当作 id
    app.get("/api/commitments/summary", async (req: Request, res: Response) => {
      try {
        const mgr = this.registry.resolveService<{
          list(filter?: unknown): unknown[];
        }>("commitmentManager");
        if (!mgr) {
          res.status(503).json({ error: "commitmentManager not available" });
          return;
        }
        const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : undefined;
        // CommitmentFilter.status 接受数组；用 any 绕过字面量联合类型限制
        const filter: { status: string[]; sessionId?: string } = { status: ["pending", "in_progress"] };
        if (sessionId) filter.sessionId = sessionId;
        const all = mgr.list(filter) as Array<{ status?: string; deadline?: number }>;
        const pending = all.filter((c) => c.status === "pending").length;
        const inProgress = all.filter((c) => c.status === "in_progress").length;
        const now = Date.now();
        const overdue = all.filter((c) => c.deadline && c.deadline < now).length;
        res.json({ total: all.length, pending, inProgress, overdue });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.get("/api/commitments/:id", async (req: Request, res: Response) => {
      try {
        const mgr = this.registry.resolveService<{
          get(id: string): unknown;
        }>("commitmentManager");
        if (!mgr) {
          res.status(503).json({ error: "Commitment manager not available" });
          return;
        }
        const found = mgr.get(String(req.params.id));
        if (!found) {
          res.status(404).json({ error: "Commitment not found" });
          return;
        }
        res.json({ commitment: found });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/commitments/:id/dismiss", async (req: Request, res: Response) => {
      try {
        const mgr = this.registry.resolveService<{
          cancel(id: string, reason?: string): unknown;
        }>("commitmentManager");
        if (!mgr) {
          res.status(503).json({ error: "Commitment manager not available" });
          return;
        }
        const id = String(req.params.id);
        const reason = typeof req.body?.reason === "string" ? req.body.reason : undefined;
        const result = mgr.cancel(id, reason);
        if (!result) {
          res.json({ success: false, dismissed: [], failed: [{ id, reason: "not found or invalid transition" }] });
          return;
        }
        res.json({ success: true, dismissed: [id], failed: [] });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ─── Feishu Webhook ──────────────────────────────────────────────────

    app.post("/api/channels/feishu/webhook", async (req: Request, res: Response) => {
      try {
        const channelManager = this.registry.resolveService("channelManager") as {
          getAdapter(type: string): { handleWebhookEvent(body: Record<string, unknown>, headers?: Record<string, string>, rawBody?: string): Promise<{ challenge?: string }> } | undefined;
        } | undefined;
        if (!channelManager) {
          res.status(503).json({ error: "Channel manager not available" });
          return;
        }
        const adapter = channelManager.getAdapter("feishu");
        if (!adapter) {
          res.status(404).json({ error: "Feishu adapter not found" });
          return;
        }
        // 校验最小 payload 结构：飞书 webhook 事件至少包含 "event" 或 "type" 或 "challenge" 字段，
        // 空 body 或非对象 body 直接返回 400，避免无效请求被静默接受。
        const body = req.body as Record<string, unknown>;
        if (!body || typeof body !== "object" || Object.keys(body).length === 0) {
          res.status(400).json({ error: "Empty or invalid webhook payload" });
          return;
        }
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(req.headers)) {
          if (typeof value === "string") headers[key] = value;
        }
        // Pass raw body for signature verification
        const rawBody = typeof (req as any).rawBody === "string" ? (req as any).rawBody : undefined;
        const result = await adapter.handleWebhookEvent(body, headers, rawBody);
        res.json(result.challenge ? { challenge: result.challenge } : {});
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ─── DingTalk Webhook ───────────────────────────────────────────────

    app.post("/api/channels/dingtalk/webhook", async (req: Request, res: Response) => {
      try {
        const channelManager = this.registry.resolveService("channelManager") as {
          getAdapter(type: string): { handleWebhookEvent(body: Record<string, unknown>, headers?: Record<string, string>): Promise<{ challenge?: string }> } | undefined;
        } | undefined;
        if (!channelManager) {
          res.status(503).json({ error: "Channel manager not available" });
          return;
        }
        const adapter = channelManager.getAdapter("dingtalk");
        if (!adapter) {
          res.status(404).json({ error: "DingTalk adapter not found" });
          return;
        }
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(req.headers)) {
          if (typeof value === "string") headers[key] = value;
        }
        const result = await adapter.handleWebhookEvent(req.body as Record<string, unknown>, headers);
        res.json(result.challenge ? { challenge: result.challenge } : {});
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ─── WhatsApp Webhook ───────────────────────────────────────────────

    // GET 用于 Meta webhook 验证（hub.challenge）
    app.get("/api/channels/whatsapp/webhook", (req: Request, res: Response) => {
      try {
        const channelManager = this.registry.resolveService("channelManager") as {
          getAdapter(type: string): { verifyWebhook(mode: string, token: string, challenge: string): string | null } | undefined;
        } | undefined;
        const adapter = channelManager?.getAdapter("whatsapp");
        if (!adapter) {
          res.status(404).json({ error: "WhatsApp adapter not found" });
          return;
        }
        const mode = (req.query["hub.mode"] as string) ?? "";
        const token = (req.query["hub.verify_token"] as string) ?? "";
        const challenge = (req.query["hub.challenge"] as string) ?? "";
        const result = adapter.verifyWebhook(mode, token, challenge);
        if (result !== null) {
          res.type("text/plain").send(result);
        } else {
          res.status(403).send("Forbidden");
        }
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/channels/whatsapp/webhook", async (req: Request, res: Response) => {
      try {
        const channelManager = this.registry.resolveService("channelManager") as {
          getAdapter(type: string): { handleWebhook(body: unknown, headers?: Record<string, string>, rawBody?: string): Promise<void> } | undefined;
        } | undefined;
        if (!channelManager) {
          res.status(503).json({ error: "Channel manager not available" });
          return;
        }
        const adapter = channelManager.getAdapter("whatsapp");
        if (!adapter) {
          res.status(404).json({ error: "WhatsApp adapter not found" });
          return;
        }
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(req.headers)) {
          if (typeof value === "string") headers[key] = value;
        }
        const rawBody = typeof (req as any).rawBody === "string" ? (req as any).rawBody : undefined;
        await adapter.handleWebhook(req.body, headers, rawBody);
        res.json({});
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ─── Slack Webhook ──────────────────────────────────────────────────

    app.post("/api/channels/slack/webhook", async (req: Request, res: Response) => {
      try {
        const channelManager = this.registry.resolveService("channelManager") as {
          getAdapter(type: string): { handleEvent(body: Record<string, unknown>, headers?: Record<string, string>, rawBody?: string): Promise<{ challenge?: string }> } | undefined;
        } | undefined;
        if (!channelManager) {
          res.status(503).json({ error: "Channel manager not available" });
          return;
        }
        const adapter = channelManager.getAdapter("slack");
        if (!adapter) {
          res.status(404).json({ error: "Slack adapter not found" });
          return;
        }
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(req.headers)) {
          if (typeof value === "string") headers[key] = value;
        }
        const rawBody = typeof (req as any).rawBody === "string" ? (req as any).rawBody : undefined;
        const result = await adapter.handleEvent(req.body as Record<string, unknown>, headers, rawBody);
        res.json(result.challenge ? { challenge: result.challenge } : {});
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ─── Telegram Webhook ───────────────────────────────────────────────

    app.post("/api/channels/telegram/webhook", async (req: Request, res: Response) => {
      try {
        const channelManager = this.registry.resolveService("channelManager") as {
          getAdapter(type: string): { handleWebhook(body: unknown, headers?: Record<string, string>): Promise<void> } | undefined;
        } | undefined;
        if (!channelManager) {
          res.status(503).json({ error: "Channel manager not available" });
          return;
        }
        const adapter = channelManager.getAdapter("telegram");
        if (!adapter) {
          res.status(404).json({ error: "Telegram adapter not found" });
          return;
        }
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(req.headers)) {
          if (typeof value === "string") headers[key] = value;
        }
        await adapter.handleWebhook(req.body, headers);
        res.json({});
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ─── WeChat Webhook ─────────────────────────────────────────────────

    // GET 用于公众号 URL 验证（返回 echostr）
    app.get("/api/channels/wechat/webhook", (req: Request, res: Response) => {
      try {
        const channelManager = this.registry.resolveService("channelManager") as {
          getAdapter(type: string): { verifySignature(timestamp: string, nonce: string, signature: string): boolean } | undefined;
        } | undefined;
        const adapter = channelManager?.getAdapter("wechat");
        if (!adapter) {
          res.status(404).json({ error: "WeChat adapter not found" });
          return;
        }
        const signature = (req.query.signature as string) ?? "";
        const timestamp = (req.query.timestamp as string) ?? "";
        const nonce = (req.query.nonce as string) ?? "";
        const echostr = (req.query.echostr as string) ?? "";
        if (adapter.verifySignature(timestamp, nonce, signature)) {
          res.type("text/plain").send(echostr);
        } else {
          res.status(403).send("Forbidden");
        }
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    app.post("/api/channels/wechat/webhook", async (req: Request, res: Response) => {
      try {
        const channelManager = this.registry.resolveService("channelManager") as {
          getAdapter(type: string): {
            handleOfficialMessage(xmlBody: string, signatureParams: { timestamp: string; nonce: string; signature: string }): Promise<string>;
            handleWeComWebhook(body: Record<string, unknown>, signatureParams: { timestamp: string; nonce: string; signature: string }): Promise<void>;
          } | undefined;
        } | undefined;
        if (!channelManager) {
          res.status(503).json({ error: "Channel manager not available" });
          return;
        }
        const adapter = channelManager.getAdapter("wechat");
        if (!adapter) {
          res.status(404).json({ error: "WeChat adapter not found" });
          return;
        }
        const signatureParams = {
          timestamp: (req.query.timestamp as string) ?? "",
          nonce: (req.query.nonce as string) ?? "",
          signature: (req.query.signature as string) ?? "",
        };
        // 企业微信 bot webhook 发送 JSON，公众号发送 XML
        if (req.is("application/json")) {
          await adapter.handleWeComWebhook(req.body as Record<string, unknown>, signatureParams);
          res.json({});
        } else {
          const rawBody = typeof (req as any).rawBody === "string" ? (req as any).rawBody : "";
          const result = await adapter.handleOfficialMessage(rawBody, signatureParams);
          res.type("text/plain").send(result);
        }
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    // ─── WeChat iLink API Proxy ──────────────────────────────────────────

    const WEIXIN_API_BASE = "https://ilinkai.weixin.qq.com";
    const DEFAULT_BOT_TYPE = "3";

    // Request a QR code from WeChat iLink server
    app.post("/api/channels/wechat/pair-request", async (_req: Request, res: Response) => {
      try {
        const url = `${WEIXIN_API_BASE}/ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(DEFAULT_BOT_TYPE)}`;
        const apiRes = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "iLink-App-Id": "bot",
            "iLink-App-ClientVersion": "0",
          },
          body: JSON.stringify({ local_token_list: [] }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!apiRes.ok) {
          res.status(502).json({ success: false, error: `WeChat API returned ${apiRes.status}` });
          return;
        }
        const data = await apiRes.json() as { qrcode?: string; qrcode_img_content?: string };
        if (!data.qrcode || !data.qrcode_img_content) {
          res.status(502).json({ success: false, error: "WeChat API did not return QR code" });
          return;
        }
        // Return the QR code URL and the internal qrcode key for polling
        res.json({
          success: true,
          qrcodeKey: data.qrcode,
          pairUrl: data.qrcode_img_content,
        });
      } catch (err) {
        this.handleError(err, res, "Failed to request WeChat QR code");
      }
    });

    // Poll WeChat iLink server for QR scan status
    app.get("/api/channels/wechat/pair-status", async (req: Request, res: Response) => {
      const qrcode = req.query.qrcode as string;
      if (!qrcode) {
        res.status(400).json({ error: "Missing qrcode parameter" });
        return;
      }
      try {
        const url = `${WEIXIN_API_BASE}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
        const apiRes = await fetch(url, {
          method: "GET",
          headers: {
            "iLink-App-Id": "bot",
            "iLink-App-ClientVersion": "0",
          },
          signal: AbortSignal.timeout(15_000),
        });
        if (!apiRes.ok) {
          res.status(502).json({ error: `WeChat API returned ${apiRes.status}` });
          return;
        }
        const data = await apiRes.json() as {
          status?: string;
          bot_token?: string;
          ilink_bot_id?: string;
          baseurl?: string;
          ilink_user_id?: string;
        };

        // If confirmed, save credentials
        if (data.status === "confirmed" && data.bot_token && data.ilink_bot_id) {
          try {
            const fs = await import("fs");
            const path = await import("path");
            const os = await import("os");
            const normalizedId = data.ilink_bot_id.replace(/@/g, "-");
            if (normalizedId.includes("..")) {
              throw new Error("Invalid bot ID: path traversal detected");
            }
            const stateDir = process.env.EVOCLAW_STATE_DIR || path.join(os.homedir(), ".evoclaw");
            const accountsDir = path.join(stateDir, "evoclaw-weixin", "accounts");
            fs.mkdirSync(accountsDir, { recursive: true });
            const accountFile = path.join(accountsDir, `${normalizedId}.json`);
            atomicWriteFileSync(accountFile, JSON.stringify({
              token: data.bot_token,
              baseUrl: data.baseurl || WEIXIN_API_BASE,
              savedAt: new Date().toISOString(),
              ...(data.ilink_user_id ? { userId: data.ilink_user_id } : {}),
            }, null, 2));
            // Update accounts index
            const indexPath = path.join(stateDir, "evoclaw-weixin", "accounts.json");
            let index: string[] = [];
            try { if (fs.existsSync(indexPath)) index = JSON.parse(fs.readFileSync(indexPath, "utf-8")); } catch (err) { console.debug("[ProtocolAdapter]", err instanceof Error ? err.message : String(err)); }
            if (!index.includes(normalizedId)) {
              index.push(normalizedId);
              atomicWriteFileSync(indexPath, JSON.stringify(index, null, 2));
            }
            // Emit event to start Weixin monitor
            this.eventBus?.publish("weixin:start-monitor", {}, "protocol-adapter");
          } catch (saveErr) {
            process.stderr.write("[WeChat] Failed to save credentials:" + " " + saveErr + "\n");
          }
        }

        res.json(data);
      } catch (err) {
        this.handleError(err, res, "Failed to poll WeChat QR status");
      }
    });

    // Manually start Weixin monitor for configured accounts
    app.post("/api/channels/weixin/start-monitor", async (_req: Request, res: Response) => {
      try {
        // We'll emit an event to notify the server to start the Weixin monitor
        // The actual monitor is managed in the main server class
        this.eventBus?.publish("weixin:start-monitor", {}, "protocol-adapter");
        res.json({ success: true, message: "Weixin monitor start requested" });
      } catch (err) {
        this.handleError(err, res, "Failed to start Weixin monitor");
      }
    });

    // Check Weixin connection status
    app.get("/api/channels/weixin/status", async (_req: Request, res: Response) => {
      try {
        const fs = await import("fs");
        const path = await import("path");
        const os = await import("os");
        const stateDir = process.env.EVOCLAW_STATE_DIR || path.join(os.homedir(), ".evoclaw");
        const indexPath = path.join(stateDir, "evoclaw-weixin", "accounts.json");

        let connected = false;
        let accountCount = 0;
        const wxAdapter = this.registry.resolveService("weixinPluginAdapter") as { getStatus?: () => { accountCount: number; connected: boolean; runningMonitors: number; expiredAccounts: string[] } } | null;
        let extra: Record<string, unknown> = {};
        if (wxAdapter?.getStatus) {
          const st = wxAdapter.getStatus();
          connected = st.connected;
          accountCount = st.accountCount;
          extra = { runningMonitors: st.runningMonitors, expiredAccounts: st.expiredAccounts };
        } else {
          try {
            if (fs.existsSync(indexPath)) {
              const index = JSON.parse(fs.readFileSync(indexPath, "utf-8"));
              accountCount = Array.isArray(index) ? index.length : 0;
              connected = accountCount > 0;
            }
          } catch { /* */ }
        }

        res.json({ success: true, connected, accountCount, ...extra });
      } catch (err) {
        this.handleError(err, res, "Failed to check Weixin status");
      }
    });

    // ─── WebSocket / Streaming status ────────────────────────────────────────

    app.get("/api/ws/connections", (_req: Request, res: Response) => {
      try {
        const protocolHandler = this.registry.resolveService("protocolHandler") as {
          getConnectionCount(): number;
          getConnectedClients(): Array<{ id: string; role: string; connectedAt: Date; remoteAddress: string }>;
        } | undefined;

        res.json({
          success: true,
          connectionCount: protocolHandler?.getConnectionCount() ?? 0,
          clients: protocolHandler?.getConnectedClients() ?? [],
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get WS connections");
      }
    });

    // ─── Context Engine ─────────────────────────────────────────────────────

    app.get("/api/context/status", (_req: Request, res: Response) => {
      try {
        const contextEngine = this.registry.resolveService("contextEngine") as {
          getConfig(): Record<string, unknown>;
        } | undefined;

        res.json({
          success: true,
          config: contextEngine?.getConfig() ?? {},
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get context config");
      }
    });

    // ─── Event Ledger (ACP event sourcing) ──────────────────────────────────

    app.get("/api/events", (req: Request, res: Response) => {
      try {
        const eventLedger = this.registry.resolveService("eventLedger") as {
          query(query: { sessionId?: string; agentId?: string; types?: string[]; from?: string; to?: string; limit?: number }): Array<Record<string, unknown>>;
          snapshot(): Record<string, unknown>;
        } | undefined;

        if (!eventLedger) {
          res.status(503).json({ error: "eventLedger not available" });
          return;
        }

        const query: Record<string, unknown> = {};
        if (req.query.sessionId) query.sessionId = String(req.query.sessionId);
        if (req.query.agentId) query.agentId = String(req.query.agentId);
        // EventLedger.query 期望 types (string[]) / from / to (ISO string)，
        // 而非 type (string) / fromTime / toTime (number)。
        if (req.query.type) query.types = [String(req.query.type)];
        // R28：seq 游标（StreamView 轮询）。ledger 按 seq 倒序返回，
        // since=上次最大 seq 只取增量，避免 timestamp 重复/倒序导致整窗重拉。
        if (req.query.since) {
          const since = parseInt(String(req.query.since), 10);
          if (!Number.isFinite(since) || since < 0) {
            res.status(400).json({ error: "Invalid since" });
            return;
          }
          query.since = since;
        }
        if (req.query.fromTime) {
          const ts = parseInt(String(req.query.fromTime), 10);
          if (!Number.isFinite(ts)) {
            res.status(400).json({ error: "Invalid fromTime" });
            return;
          }
          query.from = new Date(ts).toISOString();
        }
        if (req.query.toTime) {
          const ts = parseInt(String(req.query.toTime), 10);
          if (!Number.isFinite(ts)) {
            res.status(400).json({ error: "Invalid toTime" });
            return;
          }
          query.to = new Date(ts).toISOString();
        }
        if (req.query.limit) query.limit = Math.max(1, Math.min(parseInt(String(req.query.limit), 10) || 50, 1000));

        const events = eventLedger.query(query as any);
        res.json({ events, total: events.length });
      } catch (err) {
        this.handleError(err, res, "Failed to query events");
      }
    });

    app.get("/api/events/snapshot", (_req: Request, res: Response) => {
      try {
        const eventLedger = this.registry.resolveService("eventLedger") as {
          snapshot(): Record<string, unknown>;
        } | undefined;

        if (!eventLedger) {
          res.status(503).json({ error: "eventLedger not available" });
          return;
        }

        const snapshot = eventLedger.snapshot() as Record<string, unknown>;
        // 前端 EventsPage 读取 firstSeq/lastSeq/entries，后端 snapshot() 返回 nextSeq/entryCount/types
        // 添加别名字段以兼容前端
        res.json({
          ...snapshot,
          firstSeq: (snapshot as any).firstSeq ?? 0,
          lastSeq: (snapshot as any).lastSeq ?? (snapshot as any).nextSeq ?? 0,
          entries: (snapshot as any).entries ?? (snapshot as any).entryCount ?? 0,
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get event snapshot");
      }
    });

    // GET /api/events/snapshot — 返回事件账本快照（带前端期望的别名字段）
    // 前端 EventsPage 读取 firstSeq/lastSeq/entries，而后端 snapshot() 返回 nextSeq/entryCount/types。
    // 上方端点已添加别名以兼容前端。

    // ─── Permission Relay ──────────────────────────────────────────────────

    app.get("/api/permission-relay/pending", (_req: Request, res: Response) => {
      try {
        const permissionRelay = this.registry.resolveService("permissionRelay") as {
          getPending(): Array<Record<string, unknown>>;
          getHistory(limit?: number): Array<Record<string, unknown>>;
        } | undefined;

        if (!permissionRelay) {
          res.status(503).json({ error: "permissionRelay not available" });
          return;
        }

        res.json({ requests: permissionRelay.getPending() });
      } catch (err) {
        this.handleError(err, res, "Failed to get pending permissions");
      }
    });

    app.get("/api/permission-relay/history", (req: Request, res: Response) => {
      try {
        const permissionRelay = this.registry.resolveService("permissionRelay") as {
          getHistory(limit?: number): Array<Record<string, unknown>>;
        } | undefined;

        if (!permissionRelay) {
          res.status(503).json({ error: "permissionRelay not available" });
          return;
        }

        const limit = Math.max(1, Math.min(parseInt(String(req.query.limit ?? "50"), 10) || 50, 500));
        res.json({ history: permissionRelay.getHistory(limit) });
      } catch (err) {
        this.handleError(err, res, "Failed to get permission history");
      }
    });

    app.post("/api/permission-relay/:id/approve", (req: Request, res: Response) => {
      try {
        const permissionRelay = this.registry.resolveService("permissionRelay") as {
          approve(id: string, by?: string): Record<string, unknown> | null;
        } | undefined;

        if (!permissionRelay) {
          res.status(503).json({ error: "Permission relay not available" });
          return;
        }

        const result = permissionRelay.approve(String(req.params.id), "webui");
        if (!result) {
          res.status(404).json({ error: "Request not found" });
          return;
        }
        res.json({ success: true, request: result });
      } catch (err) {
        this.handleError(err, res, "Failed to approve permission");
      }
    });

    app.post("/api/permission-relay/:id/deny", (req: Request, res: Response) => {
      try {
        const permissionRelay = this.registry.resolveService("permissionRelay") as {
          deny(id: string, reason?: string, by?: string): Record<string, unknown> | null;
        } | undefined;

        if (!permissionRelay) {
          res.status(503).json({ error: "Permission relay not available" });
          return;
        }

        const { reason } = req.body || {};
        const result = permissionRelay.deny(String(req.params.id), reason || "Denied by user", "webui");
        if (!result) {
          res.status(404).json({ error: "Request not found" });
          return;
        }
        res.json({ success: true, request: result });
      } catch (err) {
        this.handleError(err, res, "Failed to deny permission");
      }
    });

    // ─── Crestodian (Operations Manager) ───────────────────────────────────

    app.get("/api/crestodian/health", (_req: Request, res: Response) => {
      try {
        const serviceNames = [
          "eventBus", "sessionManager", "pluginManager", "skillManager",
          "permissionManager", "memoryHub", "evolutionEngine", "agentModelExecutor",
          "channelManager", "securityGovernor", "auditCenter",
        ];
        const services: Record<string, { status: string }> = {};
        for (const name of serviceNames) {
          const svc = this.registry.resolveService(name);
          services[name] = { status: svc ? "running" : "stopped" };
        }
        const os = require("os");
        const cpuUsage = process.cpuUsage();
        const memUsage = process.memoryUsage();
        res.json({
          status: "ok",
          services,
          uptimeMs: Math.floor(process.uptime() * 1000),
          os: {
            hostname: os.hostname(),
            platform: os.platform(),
            arch: os.arch(),
            cpus: os.cpus().length,
            totalMem: os.totalmem(),
            freeMem: os.freemem(),
            loadAvg: os.loadavg ? os.loadavg() : [],
          },
          process: {
            pid: process.pid,
            memoryRss: memUsage.rss,
            memoryHeapUsed: memUsage.heapUsed,
            cpuUser: cpuUsage.user,
            cpuSystem: cpuUsage.system,
          },
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get health");
      }
    });

    app.get("/api/crestodian/overview", (_req: Request, res: Response) => {
      try {
        const crestodian = this.registry.resolveService("crestodian") as {
          getOverview(): Record<string, unknown>;
          renderOverview(): string;
        } | undefined;

        if (!crestodian) {
          res.json({ status: "unavailable", services: [] });
          return;
        }

        res.json(crestodian.getOverview());
      } catch (err) {
        this.handleError(err, res, "Failed to get overview");
      }
    });

    app.get("/api/crestodian/diagnostics", (_req: Request, res: Response) => {
      try {
        const os = require("os");
        const memUsage = process.memoryUsage();
        const cpuUsage = process.cpuUsage();
        res.json({
          status: "ok",
          collectedAt: Date.now(),
          os: {
            hostname: os.hostname(),
            platform: os.platform(),
            arch: os.arch(),
            cpus: os.cpus().length,
            totalMem: Math.round(os.totalmem() / 1024 / 1024),
            freeMem: Math.round(os.freemem() / 1024 / 1024),
            loadAvg: os.loadavg ? os.loadavg() : [],
            uptime: Math.floor(os.uptime()),
          },
          process: {
            pid: process.pid,
            rss: Math.round(memUsage.rss / 1024 / 1024),
            heapUsed: Math.round(memUsage.heapUsed / 1024 / 1024),
            heapTotal: Math.round(memUsage.heapTotal / 1024 / 1024),
            cpuUser: cpuUsage.user,
            cpuSystem: cpuUsage.system,
            uptime: Math.floor(process.uptime()),
            nodeVersion: process.version,
          },
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get diagnostics");
      }
    });

    // ─── Incoming Webhook API routes ────────────────────────────────────────

    app.post("/api/webhooks", (req: Request, res: Response) => {
      try {
        const { id, path: hookPath, method, authToken, action, description, enabled } = req.body || {};
        if (!id || !hookPath || !method || !action) {
          res.status(400).json({ error: "id, path, method, and action are required" });
          return;
        }
        if (method !== "POST" && method !== "GET") {
          res.status(400).json({ error: "method must be POST or GET" });
          return;
        }

        const endpoint = this.incomingWebhookManager.register({
          id,
          path: hookPath,
          method,
          authToken,
          action,
          description,
          enabled: enabled !== false,
        });

        res.status(201).json({ success: true, endpoint });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("already exists")) {
          res.status(409).json({ error: message });
          return;
        }
        this.handleError(err, res, "Failed to create webhook");
      }
    });

    app.get("/api/webhooks", (_req: Request, res: Response) => {
      try {
        const endpoints = this.incomingWebhookManager.list();
        res.json({ success: true, endpoints });
      } catch (err) {
        this.handleError(err, res, "Failed to list webhooks");
      }
    });

    // GET /api/webhooks/events — 事件日志（WebUI WebhooksPage 契约）
    // 必须注册在 "/api/webhooks/:id" 之前，否则 "events" 会被当作 :id 吞掉
    app.get("/api/webhooks/events", (req: Request, res: Response) => {
      try {
        const endpointId = req.query.endpointId != null ? String(req.query.endpointId) : undefined;
        const limit = req.query.limit != null ? parseInt(String(req.query.limit), 10) : undefined;
        const logs = this.incomingWebhookManager.getEventLogs(endpointId, limit);
        res.json({ success: true, logs });
      } catch (err) {
        this.handleError(err, res, "Failed to list webhook events");
      }
    });

    app.get("/api/webhooks/:id", (req: Request, res: Response) => {
      try {
        const endpoint = this.incomingWebhookManager.get(String(req.params.id));
        if (!endpoint) {
          res.status(404).json({ error: "Webhook not found" });
          return;
        }
        res.json({ success: true, endpoint });
      } catch (err) {
        this.handleError(err, res, "Failed to get webhook");
      }
    });

    app.delete("/api/webhooks/:id", (req: Request, res: Response) => {
      try {
        const removed = this.incomingWebhookManager.delete(String(req.params.id));
        if (!removed) {
          res.status(404).json({ error: "Webhook not found" });
          return;
        }
        res.json({ success: true });
      } catch (err) {
        this.handleError(err, res, "Failed to delete webhook");
      }
    });

    app.put("/api/webhooks/:id", (req: Request, res: Response) => {
      try {
        const { path: hookPath, method, authToken, action, description, enabled } = req.body || {};
        const updates: Partial<Omit<WebhookEndpoint, "id" | "createdAt">> = {};
        if (hookPath !== undefined) updates.path = hookPath;
        if (method !== undefined) {
          if (method !== "POST" && method !== "GET") {
            res.status(400).json({ error: "method must be POST or GET" });
            return;
          }
          updates.method = method;
        }
        if (authToken !== undefined) updates.authToken = authToken;
        if (action !== undefined) updates.action = action;
        if (description !== undefined) updates.description = description;
        if (enabled !== undefined) updates.enabled = enabled;

        const endpoint = this.incomingWebhookManager.update(String(req.params.id), updates);
        if (!endpoint) {
          res.status(404).json({ error: "Webhook not found" });
          return;
        }
        res.json({ success: true, endpoint });
      } catch (err) {
        this.handleError(err, res, "Failed to update webhook");
      }
    });

    app.post("/api/webhooks/:id/test", async (req: Request, res: Response) => {
      try {
        const endpoint = this.incomingWebhookManager.get(String(req.params.id));
        if (!endpoint) {
          res.status(404).json({ error: "Webhook not found" });
          return;
        }

        const testHeaders: Record<string, string> = { "content-type": "application/json" };
        if (endpoint.authToken) {
          testHeaders["x-webhook-token"] = endpoint.authToken;
        }

        const testBody = req.body?.testPayload ?? { test: true, timestamp: new Date().toISOString() };
        const result = await this.incomingWebhookManager.trigger(
          endpoint.id,
          endpoint.path,
          endpoint.method,
          testHeaders,
          testBody
        );

        res.json({
          success: result.statusCode >= 200 && result.statusCode < 300,
          statusCode: result.statusCode,
          response: result.response,
          eventLog: result.eventLog,
        });
      } catch (err) {
        this.handleError(err, res, "Failed to test webhook");
      }
    });

    app.all("/hooks/*", async (req: Request, res: Response) => {
      try {
        const requestPath = "/" + req.params[0];
        const requestMethod = req.method.toUpperCase();

        const endpoint = this.incomingWebhookManager.matchEndpoint(requestPath, requestMethod);
        if (!endpoint) {
          res.status(404).json({ error: "No matching webhook endpoint found" });
          return;
        }

        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(req.headers)) {
          if (typeof value === "string") {
            headers[key] = value;
          } else if (Array.isArray(value)) {
            headers[key] = value.join(", ");
          }
        }

        const body = req.body ?? {};
        const result = await this.incomingWebhookManager.trigger(
          endpoint.id,
          requestPath,
          requestMethod,
          headers,
          body
        );

        res.status(result.statusCode).json(result.response ?? { received: true });
      } catch (err) {
        this.handleError(err, res, "Webhook processing failed");
      }
    });

    // ─── Sandbox API routes ──────────────────────────────────────────────

    app.get("/api/sandbox/backends", async (_req: Request, res: Response) => {
      try {
        const sandboxManager = this.registry.resolveService<{
          listBackends(): Promise<Array<{ type: string; available: boolean }>>;
        }>("sandboxManager");

        if (!sandboxManager) {
          res.status(503).json({ error: "sandboxManager not available" });
          return;
        }

        const backends = await sandboxManager.listBackends();
        res.json({ backends });
      } catch (err) {
        this.handleError(err, res, "Failed to list sandbox backends");
      }
    });

    app.post("/api/sandbox/sessions", async (req: Request, res: Response) => {
      try {
        const { backend, docker, ssh } = req.body || {};
        if (!backend || !["docker", "ssh", "process"].includes(backend)) {
          res.status(400).json({ error: "backend must be one of: docker, ssh, process" });
          return;
        }

        const sandboxManager = this.registry.resolveService<{
          createSession(config: { backend: string; docker?: unknown; ssh?: unknown }): Promise<unknown>;
        }>("sandboxManager");

        if (!sandboxManager) {
          res.status(503).json({ error: "Sandbox service not available" });
          return;
        }

        const session = await sandboxManager.createSession({ backend, docker, ssh });
        res.status(201).json({ success: true, session });
      } catch (err) {
        this.handleError(err, res, "Failed to create sandbox session");
      }
    });

    app.get("/api/sandbox/sessions", (_req: Request, res: Response) => {
      try {
        const sandboxManager = this.registry.resolveService<{
          listSessions(): Array<{ id: string; backend: string; status: string; executeCount: number }>;
        }>("sandboxManager");

        if (!sandboxManager) {
          res.status(503).json({ error: "sandboxManager not available" });
          return;
        }

        res.json({ sessions: sandboxManager.listSessions() });
      } catch (err) {
        this.handleError(err, res, "Failed to list sandbox sessions");
      }
    });

    app.post("/api/sandbox/sessions/:id/exec", async (req: Request, res: Response) => {
      try {
        const { command, interpreter, timeoutMs, env, workdir } = req.body || {};
        const sessionId = String(req.params.id);

        const sandboxManager = this.registry.resolveService<{
          execute(sessionId: string, command: string[], options?: unknown): Promise<unknown>;
          executeScript(sessionId: string, script: string, options?: unknown): Promise<unknown>;
        }>("sandboxManager");

        if (!sandboxManager) {
          res.status(503).json({ error: "Sandbox service not available" });
          return;
        }

        let result;
        if (interpreter && typeof command === "string") {
          result = await sandboxManager.executeScript(sessionId, command, { interpreter, timeoutMs });
        } else if (Array.isArray(command)) {
          result = await sandboxManager.execute(sessionId, command, { timeoutMs, env, workdir });
        } else {
          res.status(400).json({ error: "command is required (string for script, array for exec)" });
          return;
        }

        res.json({ success: true, result });
      } catch (err) {
        this.handleError(err, res, "Failed to execute in sandbox");
      }
    });

    app.delete("/api/sandbox/sessions/:id", async (req: Request, res: Response) => {
      try {
        const sandboxManager = this.registry.resolveService<{
          destroySession(sessionId: string): Promise<void>;
        }>("sandboxManager");

        if (!sandboxManager) {
          res.status(503).json({ error: "Sandbox service not available" });
          return;
        }

        await sandboxManager.destroySession(String(req.params.id));
        res.json({ success: true });
      } catch (err) {
        this.handleError(err, res, "Failed to destroy sandbox session");
      }
    });

    // ─── Device Pairing API routes ──────────────────────────────────────────

    app.post("/api/pairing/init", (req: Request, res: Response) => {
      try {
        const { deviceType, deviceName } = req.body || {};
        if (!deviceType || !["web", "mobile", "desktop", "cli"].includes(deviceType)) {
          res.status(400).json({ error: "deviceType must be one of: web, mobile, desktop, cli" });
          return;
        }

        const devicePairingManager = this.registry.resolveService<{
          initiatePairing(deviceType: string, deviceName: string): { pairingCode: string; challenge: string; expiresAt: Date };
        }>("devicePairingManager");

        if (!devicePairingManager) {
          res.status(503).json({ error: "Device pairing service not available" });
          return;
        }

        const result = devicePairingManager.initiatePairing(deviceType, deviceName || "Unknown");
        res.json({ success: true, ...result });
      } catch (err) {
        this.handleError(err, res, "Failed to initiate pairing");
      }
    });

    app.post("/api/pairing/verify", async (req: Request, res: Response) => {
      try {
        const { pairingCode, publicKey, signature, deviceName } = req.body || {};
        if (!pairingCode || !publicKey || !signature) {
          res.status(400).json({ error: "pairingCode, publicKey, and signature are required" });
          return;
        }

        const devicePairingManager = this.registry.resolveService<{
          completePairing(params: { pairingCode: string; publicKey: string; signature: string; deviceName?: string }): unknown;
        }>("devicePairingManager");

        if (!devicePairingManager) {
          res.status(503).json({ error: "Device pairing service not available" });
          return;
        }

        const device = await devicePairingManager.completePairing({
          pairingCode,
          publicKey,
          signature,
          deviceName,
        });

        if (!device) {
          res.status(401).json({ error: "Pairing verification failed" });
          return;
        }

        res.json({ success: true, device });
      } catch (err) {
        this.handleError(err, res, "Failed to verify pairing");
      }
    });

    app.get("/api/pairing/devices", (_req: Request, res: Response) => {
      try {
        const devicePairingManager = this.registry.resolveService<{
          listTrustedDevices(): unknown[];
        }>("devicePairingManager");

        if (!devicePairingManager) {
          res.status(503).json({ error: "devicePairingManager not available" });
          return;
        }

        res.json({ devices: devicePairingManager.listTrustedDevices() });
      } catch (err) {
        this.handleError(err, res, "Failed to list devices");
      }
    });

    app.delete("/api/pairing/devices/:id", (req: Request, res: Response) => {
      try {
        const devicePairingManager = this.registry.resolveService<{
          removeDevice(deviceId: string): boolean;
          revokeDevice(deviceId: string): boolean;
        }>("devicePairingManager");

        if (!devicePairingManager) {
          res.status(503).json({ error: "Device pairing service not available" });
          return;
        }

        const deviceId = String(req.params.id);
        devicePairingManager.revokeDevice(deviceId);
        const removed = devicePairingManager.removeDevice(deviceId);

        res.json({ success: removed });
      } catch (err) {
        this.handleError(err, res, "Failed to remove device");
      }
    });

    app.post("/api/pairing/challenge", (_req: Request, res: Response) => {
      try {
        const devicePairingManager = this.registry.resolveService<{
          generateChallenge(): string;
        }>("devicePairingManager");

        if (!devicePairingManager) {
          res.status(503).json({ error: "Device pairing service not available" });
          return;
        }

        const challenge = devicePairingManager.generateChallenge();
        res.json({ challenge });
      } catch (err) {
        this.handleError(err, res, "Failed to generate challenge");
      }
    });

    // ─── Failover API routes ──────────────────────────────────────────────

    app.get("/api/system/failover/status", (_req: Request, res: Response) => {
      try {
        const failoverManager = this.registry.resolveService("failoverManager") as ModelFailoverManager | undefined;

        if (!failoverManager) {
          // 之前 fail-open 返回 200+{status:"unavailable"}，前端无法区分
          // "服务正常但无数据"与"服务未注册"。改为 503 让前端 api-client
          // 的 getSafe() 走 fallback 分支，仍能得到 {status:"unavailable"}。
          res.status(503).json({ error: "failoverManager not registered" });
          return;
        }

        // R11 P0 接线语义：manager 是「记账镜像」（executor 每次 provider 成功/
        // 失败转发），真正门控请求路径的是 llm-caller 的 ProviderHealthTracker
        // （30s 冷却）。这里把活 tripped 态合并进 provider 视图——OpsPage 看到
        // 的熔断状态是真实生效的那个（键 = provider.name，与活门控同键域）。
        const summary = failoverManager.getSummary();
        const providers = failoverManager.getAllHealth().map((h) => {
          const live = getLiveProviderHealthSnapshot(h.providerId);
          return {
            ...h,
            liveTripped: live?.tripped ?? false,
            liveConsecutiveFailures: live?.consecutiveFailures ?? 0,
            liveAverageResponseMs: live?.averageResponseMs ?? 0,
            // 展示态：活熔断优先（生效中），否则显示 manager 熔断（统计口径）
            circuitState: live?.tripped ? "open" : h.circuitState,
          };
        });
        const liveTrippedCount = providers.filter((p) => p.liveTripped).length;
        res.json({
          status: "active",
          summary: {
            ...summary,
            liveTrippedProviders: liveTrippedCount,
            openCircuits: liveTrippedCount > 0 ? liveTrippedCount : summary.openCircuits,
          },
          providers,
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get failover status");
      }
    });

    app.post("/api/system/failover/reset", (req: Request, res: Response) => {
      try {
        const failoverManager = this.registry.resolveService("failoverManager") as ModelFailoverManager | undefined;

        if (!failoverManager) {
          res.status(503).json({ error: "failoverManager not registered" });
          return;
        }

        const { providerId } = req.body as { providerId?: string };

        // R11 P0：真重置——同时清 manager 熔断（统计面）与活 ProviderHealthTracker
        // tripped 态（请求路径门控）。只重置 manager 而活熔断继续拒请求 = 按钮是摆设。
        let liveReset = 0;
        if (providerId) {
          failoverManager.resetCircuit(providerId);
          liveReset = resetLiveProviderCircuit(providerId);
          res.json({ status: "ok", message: `Circuit reset for provider "${providerId}"${liveReset ? " (live breaker cleared)" : " (no live breaker record)"}` });
        } else {
          failoverManager.resetAllCircuits();
          liveReset = resetLiveProviderCircuit();
          res.json({ status: "ok", message: `All circuits reset (live breakers cleared: ${liveReset})` });
        }
      } catch (err) {
        this.handleError(err, res, "Failed to reset circuit breaker");
      }
    });

    app.get("/api/files/download/*", (req: Request, res: Response) => {
      try {
        let filePath = req.params[0] as string;
        if (!filePath || filePath.includes("..")) {
          res.status(400).json({ error: "Invalid file path" });
          return;
        }

        const workspacePath = path.resolve(process.env.EvoClaw_WORKSPACE || path.join(process.cwd(), "data", "workspace"));

        // If the path starts with "data/workspace", strip it — it's an absolute-style path
        // that should be relative to the workspace root
        const workspacePrefix = "data/workspace/";
        if (filePath.startsWith(workspacePrefix) || filePath.startsWith(workspacePrefix.replace(/\//g, "\\"))) {
          filePath = filePath.slice(workspacePrefix.length);
        }

        // Also handle URL-decoded paths that may contain backslashes
        filePath = filePath.replace(/\\/g, "/");

        const fullPath = path.resolve(workspacePath, filePath);

        if (!fullPath.startsWith(path.resolve(workspacePath))) {
          res.status(403).json({ error: "Access denied: path traversal detected" });
          return;
        }

        if (!fs.existsSync(fullPath)) {
          res.status(404).json({ error: "File not found" });
          return;
        }

        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
          res.status(400).json({ error: "Path is a directory, not a file" });
          return;
        }

        const filename = path.basename(fullPath);
        const ext = path.extname(fullPath).toLowerCase();

        // 图片文件内联显示，其他文件以附件方式下载
        const imageMimeTypes: Record<string, string> = {
          ".png": "image/png",
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".gif": "image/gif",
          ".webp": "image/webp",
          ".svg": "image/svg+xml",
          ".bmp": "image/bmp",
          ".ico": "image/x-icon",
        };

        if (imageMimeTypes[ext]) {
          res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(filename)}"`);
          res.setHeader("Content-Type", imageMimeTypes[ext]);
        } else {
          res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(filename)}"`);
          res.setHeader("Content-Type", "application/octet-stream");
        }
        res.setHeader("Content-Length", stat.size);
        const stream = fs.createReadStream(fullPath);
        stream.on("error", (err) => {
          if (!res.headersSent) {
            res.status(500).json({ error: "Failed to read file" });
          } else {
            // Headers already sent — destroy the response to abort download
            res.destroy(err);
          }
          process.stderr.write("[ProtocolAdapter] createReadStream error for" + " " + fullPath + ":" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
        });
        // 客户端中途断开时销毁读取流，防止文件描述符泄漏
        res.on("close", () => { if (!stream.destroyed) stream.destroy(); });
        stream.pipe(res);
      } catch (err) {
        this.handleError(err, res, "Failed to download file");
      }
    });

    app.get("/api/files/list", (req: Request, res: Response) => {
      try {
        const dirPath = (req.query.path as string) || ".";
        // 拒绝包含 ".." 的相对路径穿越尝试；后续通过 workspace 边界校验确保安全。
        // 注意：之前 `path.resolve(dirPath) !== path.normalize(dirPath)` 对所有相对路径恒为 true
        // （resolve 返回绝对路径，normalize 保留相对形式），导致合法相对路径（如 "packages"、"."）
        // 被误拒。已移除该错误检查，仅保留 ".." 检查 + workspace startsWith 边界校验。
        if (dirPath.includes("..")) {
          res.status(400).json({ error: "Invalid path" });
          return;
        }

        const workspacePath = process.env.EvoClaw_WORKSPACE || path.resolve(process.cwd(), "data", "workspace");
        const fullPath = path.resolve(workspacePath, dirPath);

        if (!fullPath.startsWith(path.resolve(workspacePath))) {
          res.status(403).json({ error: "Access denied" });
          return;
        }

        if (!fs.existsSync(fullPath)) {
          res.status(404).json({ error: "Directory not found" });
          return;
        }

        const entries = fs.readdirSync(fullPath, { withFileTypes: true });
        const files = entries.map((entry) => {
          const entryPath = path.join(fullPath, entry.name);
          let size = 0;
          try { size = fs.statSync(entryPath).size; } catch { /* size defaults to 0 */ }
          return {
            name: entry.name,
            path: path.relative(workspacePath, entryPath).replace(/\\/g, "/"),
            isDirectory: entry.isDirectory(),
            size,
            downloadUrl: entry.isFile() ? `/api/files/download/${path.relative(workspacePath, entryPath).replace(/\\/g, "/")}` : undefined,
          };
        });

        res.json({ path: dirPath, files });
      } catch (err) {
        this.handleError(err, res, "Failed to list files");
      }
    });

    // ─── Dead Letter Queue API routes ──────────────────────────────────────

    app.get("/api/dlq", (req: Request, res: Response) => {
      try {
        const dlq = this.getDeadLetterQueue();
        const query: Record<string, unknown> = {};
        if (req.query.channel) query.channel = String(req.query.channel);
        if (req.query.type) query.failureType = String(req.query.type);
        // Frontend sends: "pending" (unreplayed), "dead" (replayed), "retrying" (replayed with retries)
        const statusParam = String(req.query.status || "").toLowerCase();
        if (statusParam === "pending") query.unreplayed = true;
        if (req.query.limit) query.limit = Math.max(1, Math.min(parseInt(String(req.query.limit), 10) || 50, 1000));
        const messages = dlq.query(query as any);
        const stats = dlq.getStats();
        // Map backend DeadLetter to frontend-compatible format
        let mapped = messages.map((m: any) => ({
          id: m.id,
          type: m.channel,
          payload: m.content,
          reason: m.error,
          attempts: m.retryCount,
          maxAttempts: 3,
          enqueuedAt: m.deadLetteredAt,
          lastAttemptAt: m.deadLetteredAt,
          status: m.replayed ? "dead" : "pending",
          // Extra fields for detail view
          channel: m.channel,
          target: m.target,
          contentType: m.contentType,
          failureType: m.failureType,
          originalSentAt: m.originalSentAt,
          metadata: m.metadata,
        }));
        // Client-side status filtering for "dead" (replayed) entries
        if (statusParam === "dead") {
          mapped = mapped.filter((m: any) => m.status === "dead");
        }
        res.json({ success: true, messages: mapped, total: stats.total, stats });
      } catch (err) {
        this.handleError(err, res, "Failed to query dead letter queue");
      }
    });

    app.post("/api/dlq/:id/retry", async (req: Request, res: Response) => {
      try {
        const result = await retryDeadLetter(this.registry, String(req.params.id));
        if (!result) {
          res.status(404).json({ error: "Dead letter not found" });
          return;
        }
        if (result.statusCode && result.statusCode !== 200) {
          res.status(result.statusCode).json(result);
          return;
        }
        res.json(result);
      } catch (err) {
        this.handleError(err, res, "Failed to retry dead letter");
      }
    });

    app.post("/api/dlq/retry-all", async (_req: Request, res: Response) => {
      try {
        const result = await retryAllDeadLetters(this.registry);
        res.json(result);
      } catch (err) {
        this.handleError(err, res, "Failed to retry all dead letters");
      }
    });

    app.delete("/api/dlq/purge", (_req: Request, res: Response) => {
      try {
        const dlq = this.getDeadLetterQueue();
        // Purge all: delete all DLQ entries
        const channels = dlq.listChannels();
        let deleted = 0;
        for (const ch of channels) {
          const entries = dlq.query({ channel: ch });
          for (const entry of entries) {
            if (dlq.delete(entry.id)) deleted++;
          }
        }
        res.json({ success: true, deleted });
      } catch (err) {
        this.handleError(err, res, "Failed to purge dead letter queue");
      }
    });

    app.delete("/api/dlq/:id", (req: Request, res: Response) => {
      try {
        const dlq = this.getDeadLetterQueue();
        const id = String(req.params.id);
        const ok = dlq.delete(id);
        if (!ok) {
          res.status(404).json({ error: "Dead letter not found" });
          return;
        }
        res.json({ success: true, id });
      } catch (err) {
        this.handleError(err, res, "Failed to delete dead letter");
      }
    });

    // ─── Health Aggregator API routes ──────────────────────────────────────

    app.get("/api/health/full", async (_req: Request, res: Response) => {
      try {
        const ha = this.getHealthAggregator();
        const report = await ha.checkAll();
        const statusMap: Record<string, string> = { ok: "healthy", down: "unhealthy", degraded: "degraded", unknown: "unknown" };
        const components = report.components.map((c: any) => ({
          name: c.name,
          status: statusMap[c.status] || c.status,
          latencyMs: c.responseTimeMs ?? -1,
          lastCheck: c.lastCheckedAt ? new Date(c.lastCheckedAt).toISOString() : "",
          message: c.error || undefined,
          details: c.metadata || undefined,
        }));
        res.json({ overall: statusMap[report.overall] || report.overall, components, timestamp: new Date(report.computedAt).toISOString() });
      } catch (err) {
        this.handleError(err, res, "Failed to get full health report");
      }
    });

    app.get("/api/health/component/:name", (req: Request, res: Response) => {
      try {
        const ha = this.getHealthAggregator();
        const name = String(req.params.name);
        const component = ha.getComponent(name);
        if (!component) {
          res.status(404).json({ error: "Component not found" });
          return;
        }
        const statusMap: Record<string, string> = { ok: "healthy", down: "unhealthy", degraded: "degraded", unknown: "unknown" };
        res.json({
          name: component.name,
          status: statusMap[component.status] || component.status,
          latencyMs: component.responseTimeMs ?? -1,
          lastCheck: component.lastCheckedAt ? new Date(component.lastCheckedAt).toISOString() : "",
          message: component.error || undefined,
          details: component.metadata || undefined,
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get component health");
      }
    });

    app.post("/api/health/component/:name/check", async (req: Request, res: Response) => {
      try {
        const ha = this.getHealthAggregator();
        const name = String(req.params.name);
        const result = await ha.checkComponent(name);
        if (!result) {
          res.status(404).json({ error: "Component not found" });
          return;
        }
        const statusMap: Record<string, string> = { ok: "healthy", down: "unhealthy", degraded: "degraded", unknown: "unknown" };
        res.json({
          name: result.name,
          status: statusMap[result.status] || result.status,
          latencyMs: result.responseTimeMs ?? -1,
          lastCheck: result.lastCheckedAt ? new Date(result.lastCheckedAt).toISOString() : "",
          message: result.error || undefined,
          details: result.metadata || undefined,
        });
      } catch (err) {
        this.handleError(err, res, "Failed to check component health");
      }
    });

    // ─── Reply Reference API routes ────────────────────────────────────────

    app.get("/api/reply-refs", (req: Request, res: Response) => {
      try {
        const rm = this.getReplyReferenceManager();
        const channelId = req.query.channelId as string | undefined;
        const rootId = req.query.rootId as string | undefined;
        const stats = {
          totalRefs: rm.countRefs(),
          totalChains: rm.countChains(),
        };

        if (rootId) {
          const tree = rm.getReplyTree(rootId);
          const nodesObj: Record<string, unknown> = {};
          for (const [key, value] of tree.nodes) {
            nodesObj[key] = value;
          }
          res.json({ success: true, stats, refs: [], tree: { ...tree, nodes: nodesObj } });
          return;
        }

        // Return all reply refs for the listing page
        const refs: Array<Record<string, unknown>> = [];
        // Iterate chains to build flat ref list
        for (const ref of (rm as any).refs.values() as Iterable<import("./reply-reference").ReplyRef>) {
          const entry: Record<string, unknown> = {
            id: ref.childId,
            parentId: ref.parentId,
            rootId: ref.chainId,
            author: ref.peer || "agent",
            content: `[reply] ${ref.parentId.slice(0, 8)}... → ${ref.childId.slice(0, 8)}...`,
            timestamp: new Date(ref.timestamp).toISOString(),
            channelId: ref.channel,
            depth: ref.depth,
            crossChannel: ref.crossChannel,
          };
          // Filter by channelId if specified
          if (channelId && ref.channel !== channelId) continue;
          refs.push(entry);
        }

        res.json({ success: true, stats, refs, channelId: channelId || null });
      } catch (err) {
        this.handleError(err, res, "Failed to list reply references");
      }
    });

    app.get("/api/reply-refs/:rootId/tree", (req: Request, res: Response) => {
      try {
        const rm = this.getReplyReferenceManager();
        const rootId = String(req.params.rootId);
        const tree = rm.getReplyTree(rootId);
        const nodesObj: Record<string, unknown> = {};
        for (const [key, value] of tree.nodes) {
          nodesObj[key] = value;
        }
        res.json({ success: true, tree: { ...tree, nodes: nodesObj } });
      } catch (err) {
        this.handleError(err, res, "Failed to get reply tree");
      }
    });

    app.get("/api/reply-refs/:rootId/chain", (req: Request, res: Response) => {
      try {
        const rm = this.getReplyReferenceManager();
        const rootId = String(req.params.rootId);
        const ctx = rm.getChainContext(rootId);
        // ★ 审计 2026-12-24：WebUI 契约是扁平 ReplyRef 列表（id/author/content/
        // timestamp/channelId）。旧实现原样回传 ReplyChainContext{rootId,chain,
        // maxDepth,...}（chain 是对象）→ 前端 `chainData.map` 抛 not a function。
        // 这里按列表投影映射（reply-ref 记录无作者/正文，按协议层定义留空）。
        const chain = ctx.chain.map((ref) => ({
          id: ref.childId,
          parentId: ref.parentId,
          rootId: ctx.rootId,
          author: "",
          content: "",
          timestamp: new Date(ref.timestamp).toISOString(),
          channelId: ref.channel,
        }));
        res.json({ success: true, chain });
      } catch (err) {
        this.handleError(err, res, "Failed to get reply chain");
      }
    });

    app.post("/api/reply-refs", (req: Request, res: Response) => {
      try {
        const rm = this.getReplyReferenceManager();
        const { parentId, childId, channel } = req.body || {};
        if (!parentId || !childId) {
          res.status(400).json({ error: "parentId and childId are required" });
          return;
        }
        rm.record(parentId, childId, { channel: channel || "unknown" });
        res.json({ success: true });
      } catch (err) {
        this.handleError(err, res, "Failed to record reply reference");
      }
    });

    // ─── Message Template API routes ───────────────────────────────────────

    app.get("/api/message-templates", (_req: Request, res: Response) => {
      try {
        const engine = this.getMessageTemplateEngine();
        const names = engine.listTemplates();
        const templates = names.map((name) => {
          const content = engine.getTemplate(name) || "";
          const meta = this.templateMetadata.get(name);
          return {
            id: name,
            name: meta?.name ?? name,
            description: meta?.description ?? "",
            template: content,
            variables: meta?.variables ?? [],
            category: meta?.category ?? "general",
            createdAt: meta?.createdAt ?? new Date().toISOString(),
            updatedAt: meta?.updatedAt ?? new Date().toISOString(),
          };
        });
        res.json({ success: true, templates });
      } catch (err) {
        this.handleError(err, res, "Failed to list message templates");
      }
    });

    app.get("/api/message-templates/:id", (req: Request, res: Response) => {
      try {
        const engine = this.getMessageTemplateEngine();
        const id = String(req.params.id);
        const content = engine.getTemplate(id);
        if (content === null) {
          res.status(404).json({ error: "Template not found" });
          return;
        }
        const meta = this.templateMetadata.get(id);
        res.json({
          success: true, id,
          name: meta?.name ?? id,
          description: meta?.description ?? "",
          template: content,
          variables: meta?.variables ?? [],
          category: meta?.category ?? "general",
          createdAt: meta?.createdAt ?? new Date().toISOString(),
          updatedAt: meta?.updatedAt ?? new Date().toISOString(),
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get message template");
      }
    });

    app.post("/api/message-templates", (req: Request, res: Response) => {
      try {
        const engine = this.getMessageTemplateEngine();
        const body = req.body || {};
        // 兼容前端 {name, description, category, template, variables}
        // 与原后端 {id, content} 两种形状
        const id = String(body.id ?? body.name ?? "");
        const content = String(body.content ?? body.template ?? "");
        if (!id || !content) {
          res.status(400).json({ error: "id (or name) and content (or template) are required" });
          return;
        }
        engine.register(id, content);
        const now = new Date().toISOString();
        const existing = this.templateMetadata.get(id);
        this.templateMetadata.set(id, {
          name: String(body.name ?? id),
          description: String(body.description ?? ""),
          category: String(body.category ?? "general"),
          variables: Array.isArray(body.variables) ? body.variables.map(String) : [],
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        });
        res.status(201).json({
          success: true, id,
          name: String(body.name ?? id),
          description: String(body.description ?? ""),
          template: content,
          variables: Array.isArray(body.variables) ? body.variables : [],
          category: String(body.category ?? "general"),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        });
      } catch (err) {
        this.handleError(err, res, "Failed to create message template");
      }
    });

    app.put("/api/message-templates/:id", (req: Request, res: Response) => {
      try {
        const engine = this.getMessageTemplateEngine();
        const id = String(req.params.id);
        const body = req.body || {};
        const content = String(body.content ?? body.template ?? "");
        if (!content) {
          res.status(400).json({ error: "content (or template) is required" });
          return;
        }
        engine.register(id, content);
        const existing = this.templateMetadata.get(id);
        const now = new Date().toISOString();
        this.templateMetadata.set(id, {
          name: String(body.name ?? existing?.name ?? id),
          description: String(body.description ?? existing?.description ?? ""),
          category: String(body.category ?? existing?.category ?? "general"),
          variables: Array.isArray(body.variables) ? body.variables.map(String) : (existing?.variables ?? []),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        });
        res.json({ success: true, id });
      } catch (err) {
        this.handleError(err, res, "Failed to update message template");
      }
    });

    app.delete("/api/message-templates/:id", (req: Request, res: Response) => {
      try {
        const engine = this.getMessageTemplateEngine();
        const id = String(req.params.id);
        const removed = engine.unregister(id);
        if (!removed) {
          res.status(404).json({ error: "Template not found" });
          return;
        }
        res.json({ success: true, id });
      } catch (err) {
        this.handleError(err, res, "Failed to delete message template");
      }
    });

    app.post("/api/message-templates/:id/render", (req: Request, res: Response) => {
      try {
        const engine = this.getMessageTemplateEngine();
        const id = String(req.params.id);
        const { variables, format } = req.body || {};
        const rendered = engine.renderNamed(id, variables || {}, format);
        res.json({ success: true, id, rendered });
      } catch (err) {
        this.handleError(err, res, "Failed to render message template");
      }
    });

    // ─── Secrets Manager API routes ──────────────────────────────────────

    app.get("/api/secrets", (_req: Request, res: Response) => {
      try {
        const secrets = Array.from(this.secretsStore.values()).map((s: any) => ({
          name: s.name,
          source: s.source,
          createdAt: s.createdAt,
          expiresAt: s.expiresAt,
          revoked: s.revoked,
          rotationVersion: s.rotationVersion,
          lastRotatedAt: s.lastRotatedAt,
        }));
        res.json({ secrets });
      } catch (err) {
        this.handleError(err, res, "Failed to list secrets");
      }
    });

    app.post("/api/secrets", (req: Request, res: Response) => {
      try {
        const { name, value, ttlMs } = req.body || {};
        if (!name || !value) {
          res.status(400).json({ error: "name and value are required" });
          return;
        }
        const now = new Date().toISOString();
        const entry: any = {
          name,
          value,
          source: "registered",
          createdAt: now,
          expiresAt: ttlMs ? new Date(Date.now() + ttlMs).toISOString() : undefined,
          revoked: false,
          rotationVersion: 0,
          lastRotatedAt: undefined,
        };
        this.secretsStore.set(name, entry);
        this.addSecretsAuditEntry({
          secretName: name,
          operation: "register",
          accessedBy: "api",
          timestamp: now,
          success: true,
        });
        this.persistSecrets();
        res.status(201).json({
          name: entry.name,
          source: entry.source,
          createdAt: entry.createdAt,
          expiresAt: entry.expiresAt,
          revoked: entry.revoked,
          rotationVersion: entry.rotationVersion,
          lastRotatedAt: entry.lastRotatedAt,
        });
      } catch (err) {
        this.handleError(err, res, "Failed to register secret");
      }
    });

    app.get("/api/secrets/audit", (req: Request, res: Response) => {
      try {
        const name = req.query.name as string | undefined;
        const logs = name
          ? this.secretsAuditLog.filter((l: any) => l.secretName === name)
          : this.secretsAuditLog;
        res.json({ logs });
      } catch (err) {
        this.handleError(err, res, "Failed to get audit logs");
      }
    });

    app.post("/api/secrets/generate-apikey", (req: Request, res: Response) => {
      try {
        const { prefix } = req.body || {};
        const key = `${prefix || "evc"}_${Date.now().toString(36)}_${crypto.randomBytes(8).toString("hex")}`;
        const name = `apikey_${prefix || "default"}_${Date.now()}`;
        const now = new Date().toISOString();
        this.secretsStore.set(name, {
          name,
          value: key,
          source: "registered",
          createdAt: now,
          revoked: false,
          rotationVersion: 0,
        });
        this.addSecretsAuditEntry({
          secretName: name,
          operation: "generate-apikey",
          accessedBy: "api",
          timestamp: now,
          success: true,
        });
        this.persistSecrets();
        res.json({ apiKey: key, name });
      } catch (err) {
        this.handleError(err, res, "Failed to generate API key");
      }
    });

    app.post("/api/secrets/:name/get", (req: Request, res: Response) => {
      try {
        const name = String(req.params.name);
        const { requester } = req.body || {};
        const entry = this.secretsStore.get(name);
        if (!entry) {
          res.status(404).json({ error: "Secret not found" });
          return;
        }
        if (entry.revoked) {
          res.status(403).json({ error: "Secret has been revoked" });
          return;
        }
        this.addSecretsAuditEntry({
          secretName: name,
          operation: "get",
          accessedBy: requester || "api",
          timestamp: new Date().toISOString(),
          success: true,
        });
        const maskedValue = entry.value && entry.value.length > 8
          ? entry.value.slice(0, 4) + "****" + entry.value.slice(-4)
          : "****";
        res.json({ value: maskedValue, masked: true });
      } catch (err) {
        this.handleError(err, res, "Failed to get secret");
      }
    });

    app.post("/api/secrets/:name/rotate", async (req: Request, res: Response) => {
      try {
        const name = String(req.params.name);
        const entry = this.secretsStore.get(name);
        if (!entry) {
          res.status(404).json({ error: "Secret not found" });
          return;
        }
        const now = new Date().toISOString();
        // 先生成新值（同步操作），再原子地修改 entry 字段，避免在
        // rotationVersion 自增和 value 赋值之间被并发请求插入导致状态不一致。
        const newValue = crypto.randomBytes(32).toString("hex");
        entry.rotationVersion += 1;
        entry.lastRotatedAt = now;
        entry.value = newValue;
        this.addSecretsAuditEntry({
          secretName: name,
          operation: "rotate",
          accessedBy: "api",
          timestamp: now,
          success: true,
        });
        this.persistSecrets();
        res.json({
          name: entry.name,
          source: entry.source,
          createdAt: entry.createdAt,
          expiresAt: entry.expiresAt,
          revoked: entry.revoked,
          rotationVersion: entry.rotationVersion,
          lastRotatedAt: entry.lastRotatedAt,
        });
      } catch (err) {
        this.handleError(err, res, "Failed to rotate secret");
      }
    });

    app.post("/api/secrets/:name/revoke", (req: Request, res: Response) => {
      try {
        const name = String(req.params.name);
        const entry = this.secretsStore.get(name);
        if (!entry) {
          res.status(404).json({ error: "Secret not found" });
          return;
        }
        entry.revoked = true;
        this.addSecretsAuditEntry({
          secretName: name,
          operation: "revoke",
          accessedBy: "api",
          timestamp: new Date().toISOString(),
          success: true,
        });
        this.persistSecrets();
        res.status(204).end();
      } catch (err) {
        this.handleError(err, res, "Failed to revoke secret");
      }
    });

    app.delete("/api/secrets/:name", (req: Request, res: Response) => {
      try {
        const name = String(req.params.name);
        const deleted = this.secretsStore.delete(name);
        if (!deleted) {
          res.status(404).json({ error: "Secret not found" });
          return;
        }
        this.addSecretsAuditEntry({
          secretName: name,
          operation: "delete",
          accessedBy: "api",
          timestamp: new Date().toISOString(),
          success: true,
        });
        this.persistSecrets();
        res.status(204).end();
      } catch (err) {
        this.handleError(err, res, "Failed to delete secret");
      }
    });

    // ─── Config RPC API routes ──────────────────────────────────────────

    app.get("/api/config-rpc", (req: Request, res: Response) => {
      try {
        this.ensureConfigRpcInitialized();
        const prefix = req.query.prefix as string | undefined;
        const configManager = this.registry.resolveService<{
          list(prefix?: string): Array<{ path: string; value: unknown; source: string }>;
        }>("config");
        if (configManager) {
          const entries = configManager.list(prefix);
          res.json({ entries });
          return;
        }
        let entries = Array.from(this.configRpcStore.entries()).map(([p, v]) => ({
          path: p,
          value: v,
          source: "memory",
        }));
        if (prefix) {
          entries = entries.filter((e) => e.path.startsWith(prefix));
        }
        res.json({ entries });
      } catch (err) {
        this.handleError(err, res, "Failed to list config entries");
      }
    });

    app.post("/api/config-rpc/batch", (req: Request, res: Response) => {
      try {
        const { paths } = req.body || {};
        if (!Array.isArray(paths)) {
          res.status(400).json({ error: "paths must be an array" });
          return;
        }
        const configManager = this.registry.resolveService<{
          batchGet(paths: string[]): Array<{ path: string; value: unknown }>;
        }>("config");
        if (configManager) {
          const results = configManager.batchGet(paths);
          res.json({ results });
          return;
        }
        const results = paths.map((p: string) => ({
          path: p,
          value: this.configRpcStore.has(p) ? this.configRpcStore.get(p) : null,
        }));
        res.json({ results });
      } catch (err) {
        this.handleError(err, res, "Failed to batch read config");
      }
    });

    app.get("/api/config-rpc/:path", async (req: Request, res: Response) => {
      try {
        this.ensureConfigRpcInitialized();
        const dotPath = String(req.params.path);
        const configManager = this.registry.resolveService<{
          getValueAt(path: string): { path: string; value: unknown } | null;
        }>("config");
        if (configManager) {
          const result = configManager.getValueAt(dotPath);
          if (!result) {
            res.status(404).json({ error: "Config path not found" });
            return;
          }
          res.json(result);
          return;
        }
        if (!this.configRpcStore.has(dotPath)) {
          res.status(404).json({ error: "Config path not found" });
          return;
        }
        res.json({ path: dotPath, value: this.configRpcStore.get(dotPath) });
      } catch (err) {
        this.handleError(err, res, "Failed to read config");
      }
    });

    app.post("/api/config-rpc/:path", async (req: Request, res: Response) => {
      try {
        const dotPath = String(req.params.path);
        const { value } = req.body || {};
        const configManager = this.registry.resolveService<{
          set(path: string, value: unknown): Promise<void>;
          getFilePath?(): string | undefined;
          persistPath(filePath: string, configPath: string, value: unknown): Promise<void>;
        }>("config");
        if (configManager) {
          await configManager.set(dotPath, value);
          // 配置文件已绑定时把单路径写回文件（与 security 页 persistPath 语义一致）
          const filePath = configManager.getFilePath?.();
          if (filePath && configManager.persistPath) {
            try {
              await configManager.persistPath(filePath, dotPath, value);
            } catch (persistErr) {
              // 写回失败不阻断内存写入（可能 degraded 拒绝写回）
              process.stderr.write(`[ConfigRpc] persistPath failed for ${dotPath}: ${persistErr instanceof Error ? persistErr.message : String(persistErr)}\n`);
            }
          }
          res.json({ path: dotPath, value });
          return;
        }
        this.configRpcStore.set(dotPath, value);
        res.json({ path: dotPath, value });
      } catch (err) {
        this.handleError(err, res, "Failed to write config");
      }
    });

    app.post("/api/config-rpc/:path/watch", (req: Request, res: Response) => {
      try {
        const dotPath = String(req.params.path);
        const subscriptionId = `sub_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
        if (!this.configRpcWatchers.has(dotPath)) {
          this.configRpcWatchers.set(dotPath, []);
        }
        const list = this.configRpcWatchers.get(dotPath)!;
        // 防止 Map 无限增长：每路径最多保留 100 个订阅，超出时淘汰最旧的
        const MAX_WATCHERS_PER_PATH = 100;
        if (list.length >= MAX_WATCHERS_PER_PATH) {
          list.splice(0, list.length - MAX_WATCHERS_PER_PATH + 1);
        }
        list.push({ subscriptionId });
        res.json({ subscriptionId });
      } catch (err) {
        this.handleError(err, res, "Failed to watch config path");
      }
    });

    // 取消订阅，清理 watcher
    app.delete("/api/config-rpc/:path/watch/:subscriptionId", (req: Request, res: Response) => {
      try {
        const dotPath = String(req.params.path);
        const subscriptionId = String(req.params.subscriptionId);
        const list = this.configRpcWatchers.get(dotPath);
        if (list) {
          const idx = list.findIndex((w) => w.subscriptionId === subscriptionId);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.configRpcWatchers.delete(dotPath);
        }
        res.json({ success: true });
      } catch (err) {
        this.handleError(err, res, "Failed to unwatch config path");
      }
    });

    // ─── Model Switcher API routes ──────────────────────────────────────

    app.get("/api/models", (_req: Request, res: Response) => {
      try {
        const modelSwitcher = this.registry.resolveService<{
          listModels(): Array<{
            id: string; name: string; provider: string;
            model: string; capabilities: string[];
            maxTokens: number; costPer1k: { input: number; output: number };
            status: string;
          }>;
        }>("modelSwitcher");
        if (modelSwitcher) {
          const models = modelSwitcher.listModels();
          res.json({ models });
          return;
        }
        const models = Array.from(this.modelsStore.values());
        res.json({ models });
      } catch (err) {
        this.handleError(err, res, "Failed to list models");
      }
    });

    app.get("/api/models/current", (_req: Request, res: Response) => {
      try {
        const modelSwitcher = this.registry.resolveService<{
          getCurrentModel(): {
            id: string; name: string; provider: string;
            model: string; capabilities: string[];
            maxTokens: number; costPer1k: { input: number; output: number };
            status: string;
          };
        }>("modelSwitcher");
        if (modelSwitcher) {
          const model = modelSwitcher.getCurrentModel();
          res.json({ model });
          return;
        }
        const model = this.currentModelId
          ? this.findProviderForModel(this.currentModelId)
            ? {
                id: this.currentModelId,
                name: this.currentModelId,
                provider: (this.findProviderForModel(this.currentModelId) as Record<string, unknown>).name,
                model: this.currentModelId,
                status: "active",
              }
            : null
          : null;
        if (!model) {
          // Fallback: return the first active provider from saved LLM providers
          const providers = this.savedLLMProviders;
          if (providers && providers.length > 0) {
            const activeProvider = providers.find((p: any) => p.enabled !== false) || providers[0];
            res.json({
              model: {
                id: (activeProvider as any).id || (activeProvider as any).name,
                name: (activeProvider as any).name || (activeProvider as any).id,
                provider: (activeProvider as any).provider || (activeProvider as any).name,
                model: (activeProvider as any).model || (activeProvider as any).defaultModel || "",
                status: "active",
              },
            });
            return;
          }
          res.status(404).json({ error: "No current model configured" });
          return;
        }
        res.json({ model });
      } catch (err) {
        this.handleError(err, res, "Failed to get current model");
      }
    });

    app.post("/api/models/switch", (req: Request, res: Response) => {
      try {
        const { modelId } = (req.body || {}) as { modelId?: string };
        if (!modelId) {
          res.status(400).json({ error: "modelId is required" });
          return;
        }
        // ★ M2（2026-12-21 审计）：切换逻辑抽为 switchModel()，与
        // capability-upgrader 的 model_switch 升级动作（事件请求路径）共用，
        // 保证两条路径行为一致。
        const result = this.switchModel(modelId);
        if (!result) {
          res.status(404).json({
            error: `未找到包含模型 "${modelId}" 的已保存提供商配置；请先在 LLM 配置页保存该模型所属提供商后再切换`,
          });
          return;
        }
        res.json(result);
      } catch (err) {
        this.handleError(err, res, "Failed to switch model");
      }
    });

    app.post("/api/models/test", async (req: Request, res: Response) => {
      try {
        const { modelId } = (req.body || {}) as { modelId?: string };
        if (!modelId) {
          res.status(400).json({ error: "modelId is required" });
          return;
        }
        // 解析 ${VAR} 引用后的真实提供商配置（API Key 从 .env 还原）
        const resolved = this.resolveLLMProviders(this.savedLLMProviders || []);
        const provider = resolved.find(
          (p) =>
            (Array.isArray(p.models) && (p.models as string[]).includes(modelId)) ||
            p.selectedModel === modelId ||
            (p as Record<string, unknown>).model === modelId,
        );
        if (!provider) {
          res.json({
            success: false,
            error: `未找到包含模型 "${modelId}" 的已保存提供商配置；请先在 LLM 配置页保存该模型所属提供商后再测试`,
          });
          return;
        }
        const apiKey = (provider.apiKey as string) || "";
        if (!apiKey || apiKey.includes("****")) {
          res.json({ success: false, error: "该提供商未配置有效的 API Key（请先在 LLM 配置页保存真实 API Key）" });
          return;
        }
        const baseURL = (provider.baseURL as string) || "";
        if (!baseURL) {
          res.json({ success: false, error: "该提供商未配置 Base URL" });
          return;
        }
        const url = normalizeChatEndpoint(baseURL);
        const timeoutMs =
          ((provider.config as Record<string, unknown> | undefined)?.timeout as number) || 15000;

        // ─────────────────────────────────────────────────────────────
        // 两段式测速（2026-10-09）：原来只发一次 max_tokens:5 的**非流式**
        // 聊天请求，实测慢的 provider 要8.7 秒（用户反馈"都在5 秒以上"）。
        //
        // 根因：`stream:false` 要等模型**生成完**才返回，而 max_tokens:5
        // 并不能减少排队+预填充（prefill）时间 —— 绝大多数耗时在服务端
        // 准备阶段，不在生成阶段。
        //
        // 改为：
        //   第 1 段 GET /models —— 只验 Base URL + API Key，不触发推理。
        //          实测 34~1014ms，比聊天快一个数量级。
        //   第 2 段仅当第 1 段不可用时（404/405/部分代理不实现该接口）
        //          才回落到 **流式** 聊天：读首个 SSE 分片即返回并取消，
        //          慢的 provider 也能从 8708ms 降到 3219ms。
        // ─────────────────────────────────────────────────────────────
        const start = Date.now();
        const base = baseURL.replace(/\/$/, "");
        const modelsUrl = `${base}/models`;

        const probeTimeout = Math.min(timeoutMs, 5000);
        const probeController = new AbortController();
        const probeTimer = setTimeout(() => probeController.abort(), probeTimeout);
        let modelsProbe: { ok: boolean; status: number; body: string } | null = null;
        try {
          const r = await fetch(modelsUrl, {
            method: "GET",
            headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
            signal: probeController.signal,
          });
          clearTimeout(probeTimer);
          let b = "";
          try {
            b = (await r.text()).slice(0, 300);
          } catch {
            /* ignore */
          }
          modelsProbe = { ok: r.ok, status: r.status, body: b };
        } catch {
          clearTimeout(probeTimer);
        }

        // /models 可用 → 直接判定，无需推理
        if (modelsProbe && (modelsProbe.ok || (modelsProbe.status !== 404 && modelsProbe.status !== 405))) {
          const latencyMs = Date.now() - start;
          if (modelsProbe.ok) {
            res.json({ success: true, latencyMs, probe: "models" });
          } else {
            res.json({
              success: false,
              latencyMs,
              probe: "models",
              error: `HTTP ${modelsProbe.status}: ${modelsProbe.body}`,
            });
          }
          return;
        }

        // 回落：流式聊天，读到首个分片即返回
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const resp = await fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`,
              Accept: "text/event-stream",
            },
            body: JSON.stringify({
              model: modelId,
              messages: [{ role: "user", content: "ping" }],
              max_tokens: 1,
              stream: true,
            }),
            signal: controller.signal,
          });
          // ★ 立刻取消：拿到响应头就说明鉴权与模型名都通过了
          resp.body?.cancel().catch(() => undefined);
          clearTimeout(timer);
          const latencyMs = Date.now() - start;
          if (resp.ok) {
            res.json({ success: true, latencyMs, probe: "stream" });
          } else {
            let detail = "";
            try {
              detail = (await resp.text()).slice(0, 300);
            } catch {
              /* ignore */
            }
            res.json({ success: false, latencyMs, probe: "stream", error: `HTTP ${resp.status}: ${detail}` });
          }
        } catch (e) {
          clearTimeout(timer);
          const latencyMs = Date.now() - start;
          const msg = e instanceof Error ? e.message : String(e);
          res.json({
            success: false,
            latencyMs,
            probe: "stream",
            error: msg.includes("abort")
              ? `请求超时（>${timeoutMs}ms，请检查 Base URL 或网络连通性）`
              : msg,
          });
        }
      } catch (err) {
        this.handleError(err, res, "Failed to test model");
      }
    });

    // ─── Retention API routes ───────────────────────────────────────────

    app.get("/api/retention/policy", (_req: Request, res: Response) => {
      try {
        res.json({ policy: this.retentionPolicy });
      } catch (err) {
        this.handleError(err, res, "Failed to get retention policy");
      }
    });

    app.put("/api/retention/policy", (req: Request, res: Response) => {
      try {
        const { policy } = req.body || {};
        if (!policy) {
          res.status(400).json({ error: "policy is required" });
          return;
        }
        // 过滤危险键防止原型污染
        const safePolicy = { ...policy };
        delete (safePolicy as any).__proto__;
        delete (safePolicy as any).constructor;
        delete (safePolicy as any).prototype;
        Object.assign(this.retentionPolicy, safePolicy);
        this.persistRetention();
        res.json({ policy: this.retentionPolicy });
      } catch (err) {
        this.handleError(err, res, "Failed to update retention policy");
      }
    });

    app.get("/api/retention/stats", async (_req: Request, res: Response) => {
      try {
        const sessionManager = this.registry.resolveService<any>("sessionManager");
        let allSessions: any[] = [];
        if (sessionManager) {
          const agents: string[] = sessionManager.listAgents?.() || [];
          for (const agentId of agents) {
            const agentSessions = sessionManager.listSessions?.(agentId) || [];
            if (Array.isArray(agentSessions)) {
              allSessions = allSessions.concat(agentSessions);
            }
          }
        }
        const totalSessions = allSessions.length;
        const now = Date.now();
        let expiredSessions = 0;
        for (const s of allSessions) {
          if (isSessionExpiredForRetention(s, now, this.retentionPolicy)) expiredSessions++;
        }
        res.json({
          totalSessions,
          expiredSessions,
          cleanedUp: this.retentionStats.cleanedUp || 0,
          lastRun: this.retentionStats.lastRun || "",
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get retention stats");
      }
    });

    /**
     * ★ R18E：retention 清理遍（hermes session_retention 自动 run 对位）。
     * 供 /api/retention/run 与自动定时器共用同一实现（F1 单一真相）：
     * 策略禁用时只更新统计不动数据；删除走 SessionManager 真实签名。
     */
    const runRetentionPass = async (): Promise<{ cleaned: number }> => {
      const sessionManager = this.registry.resolveService<any>("sessionManager");
      let cleaned = 0;
      if (sessionManager) {
        const now = Date.now();
        const executor = this.registry.resolveService<{ isSessionBusy?(sessionId: string): boolean; clearChatHistory(sessionId?: string): void }>("agentModelExecutor");
        const agents: string[] = sessionManager.listAgents?.() || [];
        for (const agentId of agents) {
          const agentSessions: any[] = sessionManager.listSessions?.(agentId) || [];
          for (const s of agentSessions) {
            // ★ R29（A6）：stats/run 共用判据（AND：创建够老 且 最近不活跃）。
            // 旧 OR 会把每天都在用的老会话删掉；与 stats 双份漂移也已消除。
            const stale = isSessionExpiredForRetention(s, now, this.retentionPolicy);
            if (!stale || this.retentionPolicy.enabled === false) continue;
            const sid = s.sessionId || s.id;
            // R19E：live-lease 守卫（同 DELETE 路由）——在途会话本轮跳过，
            // 等 turn 结束下轮再清（retention 是周期任务，错过无害）。
            if (sid && executor?.isSessionBusy?.(sid)) continue;
            let deleted = false;
            // SessionManager 的真实签名是 deleteSessionAsync(agentId, sessionId)——
            // 旧实现单参调用会让 agentId 位拿到 sessionId、sessionId 位 undefined → 空操作。
            if (sid && agentId && typeof sessionManager.deleteSessionAsync === "function") {
              deleted = await sessionManager.deleteSessionAsync(agentId, sid);
            } else if (sid && sessionManager.removeSession?.(sid)) deleted = true;
            else if (sid && sessionManager.destroySession?.(sid)) deleted = true;
            if (deleted) {
              try { executor?.clearChatHistory(sid); } catch { /* ignore */ }
              cleaned++;
            }
          }
        }
      }
      this.retentionStats.cleanedUp = (this.retentionStats.cleanedUp || 0) + cleaned;
      this.retentionStats.lastRun = new Date().toISOString();
      this.persistRetention();
      return { cleaned };
    };

    app.post("/api/retention/run", async (_req: Request, res: Response) => {
      try {
        res.json(await runRetentionPass());
      } catch (err) {
        this.handleError(err, res, "Failed to run retention cleanup");
      }
    });

    // ★ R18E：自动运行（hermes run_auto_prune_and_vacuum 定时器对位）——
    // 旧状态：/api/retention/run 无任何调用方（无定时器、无 cron 任务）→
    // 策略形同虚设。每日 + 启动时各跑一遍；异常静默（清理失败不得拖垮服务）。
    const runRetentionAuto = async () => {
      try {
        const r = await runRetentionPass();
        if (r.cleaned > 0) {
          process.stdout.write(`[Retention] 自动清理 ${r.cleaned} 个过期会话\n`);
        }
      } catch (err) {
        process.stderr.write(`[Retention] 自动清理失败: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    };
    void runRetentionAuto();
    const retentionTimer = setInterval(() => { void runRetentionAuto(); }, 24 * 3600 * 1000);
    retentionTimer.unref?.();

    // ─── Feature Flags API routes ───────────────────────────────────────

    const getFlagStore = (): FeatureFlagStore | null => {
      try {
        return this.registry.resolveService<FeatureFlagStore>("featureFlagStore") ?? null;
      } catch (err) { console.debug("[ProtocolAdapter]", err instanceof Error ? err.message : String(err)); return null; }
    };

    app.get("/api/feature-flags", (_req: Request, res: Response) => {
      try {
        const store = getFlagStore();
        const flags = store ? store.listFlags().map(f => ({
          key: f.key,
          name: f.key,
          description: f.description,
          enabled: f.enabled,
          defaultValue: f.enabled,
          rolloutPercent: f.rolloutPercent,
          environments: f.environments,
          owner: f.owner,
          updatedAt: new Date(f.updatedAt).toISOString(),
        })) : [];
        res.json({ flags });
      } catch (err) {
        this.handleError(err, res, "Failed to list feature flags");
      }
    });

    app.get("/api/feature-flags/:key", (req: Request, res: Response) => {
      try {
        const key = String(req.params.key);
        const store = getFlagStore();
        if (!store) {
          res.status(404).json({ error: "Feature flag store not available" });
          return;
        }
        const flag = store.getFlag(key);
        if (!flag) {
          res.status(404).json({ error: "Feature flag not found" });
          return;
        }
        res.json({
          key: flag.key,
          name: flag.key,
          description: flag.description,
          enabled: flag.enabled,
          defaultValue: flag.enabled,
          rolloutPercent: flag.rolloutPercent,
          environments: flag.environments,
          owner: flag.owner,
          updatedAt: new Date(flag.updatedAt).toISOString(),
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get feature flag");
      }
    });

    app.post("/api/feature-flags/:key", (req: Request, res: Response) => {
      try {
        const key = String(req.params.key);
        const { enabled } = req.body || {};
        if (typeof enabled !== "boolean") {
          res.status(400).json({ error: "enabled must be a boolean" });
          return;
        }
        const store = getFlagStore();
        if (!store) {
          res.status(503).json({ error: "Feature flag store not available" });
          return;
        }
        const existing = store.getFlag(key);
        if (existing) {
          if (enabled) {
            store.enable(key);
          } else {
            store.disable(key);
          }
        } else {
          // Register a new flag on-the-fly
          store.register({
            key,
            description: "",
            enabled,
            updatedAt: Date.now(),
          });
        }
        const updated = store.getFlag(key)!;
        res.json({
          key: updated.key,
          name: updated.key,
          description: updated.description,
          enabled: updated.enabled,
          defaultValue: updated.enabled,
          rolloutPercent: updated.rolloutPercent,
          owner: updated.owner,
          updatedAt: new Date(updated.updatedAt).toISOString(),
        });
      } catch (err) {
        this.handleError(err, res, "Failed to set feature flag");
      }
    });

    app.post("/api/feature-flags/:key/evaluate", (req: Request, res: Response) => {
      try {
        const key = String(req.params.key);
        const { context } = req.body || {};
        const store = getFlagStore();
        if (!store) {
          res.status(503).json({ error: "Feature flag store not available" });
          return;
        }
        const flag = store.getFlag(key);
        if (!flag) {
          res.status(404).json({ error: "Feature flag not found" });
          return;
        }
        const userId = context?.userId as string | undefined;
        const channel = context?.channel as string | undefined;
        const result = store.evaluate(key, { userId, channel, context });
        const reason = result ? "flag_enabled" : "flag_disabled";
        res.json({ enabled: result, reason });
      } catch (err) {
        this.handleError(err, res, "Failed to evaluate feature flag");
      }
    });

    // ─── Config Migration API routes ────────────────────────────────────

    app.get("/api/config/migrations", (_req: Request, res: Response) => {
      const migrations = Array.from(this.migrationsStore.values());
      res.json({ migrations });
    });

    app.post("/api/config/migrations/:id/run", async (req: Request, res: Response) => {
      try {
        const id = String(req.params.id);
        const now = new Date().toISOString();
        const config = this.registry.resolveService<any>("config");
        const currentConfig = config?.get ? (config.get("") || {}) : {};
        const snapshotId = `pre-migration-${id}`;
        this.configSnapshots.set(snapshotId, { config: JSON.parse(JSON.stringify(currentConfig)), timestamp: now });
        // 上限保护：保留最近 50 条快照，避免无界增长
        while (this.configSnapshots.size > 50) {
          const oldest = this.configSnapshots.keys().next().value;
          if (oldest) this.configSnapshots.delete(oldest);
          else break;
        }
        const migration = {
          id,
          fromVersion: String(this.migrationVersion),
          toVersion: String(this.migrationVersion + 1),
          status: "completed",
          startedAt: now,
          completedAt: now,
          changes: [{ action: "snapshot", path: "*", description: "配置快照已保存", from: null, to: snapshotId }],
          snapshotId,
        };
        this.migrationVersion++;
        this.migrationsStore.set(id, migration);
        this.persistMigrations();
        res.json(migration);
      } catch (err) {
        this.handleError(err, res, "Failed to run migration");
      }
    });

    app.post("/api/config/migrations/:id/rollback", async (req: Request, res: Response) => {
      try {
        const id = String(req.params.id);
        const migration = this.migrationsStore.get(id);
        if (!migration) {
          res.status(404).json({ error: "Migration not found" });
          return;
        }
        const snapshot = this.configSnapshots.get(migration.snapshotId);
        const failedKeys: string[] = [];
        if (snapshot) {
          const config = this.registry.resolveService<any>("config");
          if (config?.set) {
            for (const [key, value] of Object.entries(snapshot.config)) {
              try { config.set(key, value); } catch (err) { process.stderr.write(`[ProtocolAdapter] Config rollback failed for key "${key}":` + " " + err + "\n"); failedKeys.push(key); }
            }
          }
        }
        migration.status = "rolled_back";
        migration.completedAt = new Date().toISOString();
        this.migrationVersion = Math.max(0, this.migrationVersion - 1);
        this.persistMigrations();
        res.json({ ...migration, rollbackFailures: failedKeys.length > 0 ? failedKeys : undefined });
      } catch (err) {
        this.handleError(err, res, "Failed to rollback migration");
      }
    });

    app.get("/api/config/migration-status", (_req: Request, res: Response) => {
      const migrations = Array.from(this.migrationsStore.values());
      const lastMigration = migrations.length > 0 ? migrations[migrations.length - 1] : undefined;
      const pendingCount = migrations.filter((m: any) => m.status === "pending").length;
      res.json({
        currentVersion: String(this.migrationVersion),
        pendingCount,
        lastMigration,
      });
    });

    // ─── Config Doctor API routes ───────────────────────────────────────

    app.get("/api/config/doctor", (_req: Request, res: Response) => {
      try {
        const issues = this.runConfigDiagnostics();
        const healthy = issues.filter((i: any) => i.severity === "error").length === 0;
        res.json({ issues, healthy });
      } catch (err) {
        this.handleError(err, res, "Failed to run diagnostics");
      }
    });

    app.post("/api/config/doctor/fix", (req: Request, res: Response) => {
      try {
        const { path, value } = req.body || {};
        const config = this.registry.resolveService<any>("config");
        if (config?.set) {
          config.set(path, value);
          res.json({ fixed: true });
        } else if (this.configRpcStore) {
          this.configRpcStore.set(path, value);
          res.json({ fixed: true });
        } else {
          res.json({ fixed: false });
        }
      } catch (err) {
        this.handleError(err, res, "Failed to fix issue");
      }
    });

    app.post("/api/config/doctor/fix-all", (_req: Request, res: Response) => {
      try {
        const issues = this.runConfigDiagnostics();
        let fixed = 0;
        for (const issue of issues) {
          if (issue.suggestion !== undefined && issue.severity !== "error") {
            const config = this.registry.resolveService<any>("config");
            if (config?.set) { config.set(issue.path, issue.suggestion); fixed++; }
            else if (this.configRpcStore) { this.configRpcStore.set(issue.path, issue.suggestion); fixed++; }
          }
        }
        res.json({ fixed, remaining: issues.length - fixed });
      } catch (err) {
        this.handleError(err, res, "Failed to fix all issues");
      }
    });

    // ─── Canvas API routes ────────────────────────────────────────────

    // List all canvas projects
    app.get("/api/canvas/projects", (_req: Request, res: Response) => {
      try {
        const projects = this.canvasHost.listProjects();
        res.json({ projects, total: projects.length });
      } catch (err) {
        this.handleError(err, res, "Failed to list canvas projects");
      }
    });

    // Create a new canvas project
    app.post("/api/canvas/projects", (req: Request, res: Response) => {
      try {
        const { name, html } = req.body || {};
        if (!name || typeof name !== "string") {
          res.status(400).json({ error: "Project name is required" });
          return;
        }
        const project = this.canvasHost.createProject(name, html);
        res.status(201).json(project);
      } catch (err) {
        this.handleError(err, res, "Failed to create canvas project");
      }
    });

    // Get a canvas project
    app.get("/api/canvas/projects/:id", (req: Request, res: Response) => {
      try {
        const project = this.canvasHost.getProject(String(req.params.id));
        if (!project) {
          res.status(404).json({ error: "Project not found" });
          return;
        }
        res.json(project);
      } catch (err) {
        this.handleError(err, res, "Failed to get canvas project");
      }
    });

    // Delete a canvas project
    app.delete("/api/canvas/projects/:id", (req: Request, res: Response) => {
      try {
        const ok = this.canvasHost.deleteProject(String(req.params.id));
        if (!ok) {
          res.status(404).json({ error: "Project not found" });
          return;
        }
        res.json({ deleted: true });
      } catch (err) {
        this.handleError(err, res, "Failed to delete canvas project");
      }
    });

    // Read a file from a canvas project
    app.get("/api/canvas/projects/:id/files/:filename", (req: Request, res: Response) => {
      try {
        const content = this.canvasHost.readFile(String(req.params.id), String(req.params.filename));
        if (content === null) {
          res.status(404).json({ error: "File not found" });
          return;
        }
        res.type("text/plain").send(content);
      } catch (err) {
        this.handleError(err, res, "Failed to read canvas file");
      }
    });

    // Write a file to a canvas project
    app.put("/api/canvas/projects/:id/files/:filename", (req: Request, res: Response) => {
      try {
        const { content } = req.body || {};
        if (typeof content !== "string") {
          res.status(400).json({ error: "File content is required" });
          return;
        }
        const ok = this.canvasHost.writeFile(String(req.params.id), String(req.params.filename), content);
        if (!ok) {
          res.status(404).json({ error: "Project not found or invalid filename" });
          return;
        }
        res.json({ written: true });
      } catch (err) {
        this.handleError(err, res, "Failed to write canvas file");
      }
    });

    // Eval script in canvas context
    app.post("/api/canvas/projects/:id/eval", (req: Request, res: Response) => {
      try {
        const { script } = req.body || {};
        if (!script || typeof script !== "string") {
          res.status(400).json({ error: "Script is required" });
          return;
        }
        const result = this.canvasHost.evalScript(String(req.params.id), script);
        res.json(result);
      } catch (err) {
        this.handleError(err, res, "Failed to eval canvas script");
      }
    });

    // Get project snapshot
    app.get("/api/canvas/projects/:id/snapshot", (req: Request, res: Response) => {
      try {
        const snapshot = this.canvasHost.snapshot(String(req.params.id));
        if (!snapshot) {
          res.status(404).json({ error: "Project not found" });
          return;
        }
        res.json(snapshot);
      } catch (err) {
        this.handleError(err, res, "Failed to get canvas snapshot");
      }
    });

    // A2UI push — receive JSONL data and broadcast to frontend
    app.post("/api/canvas/a2ui-push", (req: Request, res: Response) => {
      try {
        const { projectId, data } = req.body || {};
        if (!projectId || typeof projectId !== "string") {
          res.status(400).json({ error: "projectId is required" });
          return;
        }
        if (!data) {
          res.status(400).json({ error: "data is required" });
          return;
        }
        this.canvasHost.emit("a2ui-push", { projectId, data, timestamp: Date.now() });
        res.json({ received: true });
      } catch (err) {
        this.handleError(err, res, "Failed to process A2UI push");
      }
    });

    // SSE event stream for real-time canvas updates
    app.get("/api/canvas/events", (req: Request, res: Response) => {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write("data: {\"type\":\"connected\"}\n\n");

      // 与 chat SSE 一致，每条 write 包 try/catch：客户端断连后 res.write
      // 会抛 ERR_STREAM_WRITE_AFTER_END，若不捕获会变成未处理异常。
      const onFileChanged = (evt: { projectId: string; filename: string }) => {
        try { res.write(`data: ${JSON.stringify({ type: "file-changed", ...evt })}\n\n`); } catch { /* client gone */ }
      };
      const onProjectCreated = (project: any) => {
        try { res.write(`data: ${JSON.stringify({ type: "project-created", projectId: project.id })}\n\n`); } catch { /* client gone */ }
      };
      const onProjectDeleted = (id: string) => {
        try { res.write(`data: ${JSON.stringify({ type: "project-deleted", projectId: id })}\n\n`); } catch { /* client gone */ }
      };
      const onA2uiPush = (evt: { projectId: string; data: any; timestamp: number }) => {
        try { res.write(`data: ${JSON.stringify({ type: "a2ui-push", ...evt })}\n\n`); } catch { /* client gone */ }
      };

      this.canvasHost.on("file-changed", onFileChanged);
      this.canvasHost.on("project-created", onProjectCreated);
      this.canvasHost.on("project-deleted", onProjectDeleted);
      this.canvasHost.on("a2ui-push", onA2uiPush);

      req.on("close", () => {
        this.canvasHost.off("file-changed", onFileChanged);
        this.canvasHost.off("project-created", onProjectCreated);
        this.canvasHost.off("project-deleted", onProjectDeleted);
        this.canvasHost.off("a2ui-push", onA2uiPush);
      });
    });

    // ── 符号画布（SymbolicMemoryCanvas）路由 ──
    // 借鉴 Infinite-Canvas 的可视化节点图思路，暴露 Agent 执行过程中累积的
    // 任务状态节点图（工具调用 → 节点，节点间自动连线）。

    // GET /api/canvas-graph/snapshot — 返回当前画布的完整节点+边数据
    app.get("/api/canvas-graph/snapshot", (_req: Request, res: Response) => {
      try {
        const hub = this.registry.resolveService<{
          getCanvasSnapshot(): { nodes: unknown[]; edges: unknown[]; sessionKey: string; createdAt: number } | null;
        }>("memoryHub");
        if (!hub) {
          res.status(503).json({ error: "MemoryHub not available" });
          return;
        }
        const snapshot = hub.getCanvasSnapshot();
        if (!snapshot) {
          res.json({ active: false, nodes: [], edges: [], sessionKey: "", createdAt: 0 });
          return;
        }
        res.json({ active: true, ...snapshot });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/canvas-graph/mermaid — 返回当前画布的 Mermaid 文本
    app.get("/api/canvas-graph/mermaid", (_req: Request, res: Response) => {
      try {
        const hub = this.registry.resolveService<{ getCanvasMermaid(): string }>("memoryHub");
        if (!hub) {
          res.status(503).json({ error: "MemoryHub not available" });
          return;
        }
        const mermaid = hub.getCanvasMermaid();
        res.type("text/plain").send(mermaid || "");
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // POST /api/canvas-graph/apply-ops — 应用 CanvasAgentOp 数组到画布
    // 借鉴 Infinite-Canvas 的 canvas_apply_ops：前端/Agent 通过 ops 修改画布
    app.post("/api/canvas-graph/apply-ops", (req: Request, res: Response) => {
      try {
        const hub = this.registry.resolveService<{
          applyCanvasOps(ops: unknown[]): { nodes: unknown[]; edges: unknown[] } | null;
        }>("memoryHub");
        if (!hub) {
          res.status(503).json({ error: "MemoryHub not available" });
          return;
        }
        const ops = Array.isArray(req.body?.ops) ? req.body.ops : [];
        if (ops.length === 0) {
          res.status(400).json({ error: "Missing 'ops' array in body" });
          return;
        }
        const result = hub.applyCanvasOps(ops);
        if (!result) {
          res.json({ active: false, nodes: [], edges: [] });
          return;
        }
        res.json({ active: true, ...result });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // ── 分层记忆 Stats API ──
    // 暴露 L0/L1/L2/L3 各层状态指标，供 WebUI MemoryHubPage 展示。

    app.get("/api/memory/layered-stats", (_req: Request, res: Response) => {
      try {
        const hub = this.registry.resolveService<{ getLayeredStats(): unknown }>("memoryHub");
        if (!hub) {
          res.status(503).json({ error: "MemoryHub not available" });
          return;
        }
        const stats = hub.getLayeredStats();
        if (!stats) {
          res.json({ active: false, turnCount: 0, l0: { sessionCount: 0, totalMessages: 0, sessions: [] }, l1: { totalMemories: 0, pendingCount: 0, dedupSkippedTotal: 0, byType: {}, byPriority: {} }, l2: { sceneCount: 0, lastTrigger: null }, l3: { personaEntries: 0, lastUpdatedAt: null }, canvas: { nodeCount: 0, edgeCount: 0, active: false, sessionKey: null }, config: {} });
          return;
        }
        res.json({ active: true, ...stats });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/memory/dreaming — 记忆做梦（Memory Dreaming）累积日记
    // 暴露 MemoryHub.getDreamDiary() 供 WebUI MemoryHubPage 展示做梦历史与提取的事实。
    app.get("/api/memory/dreaming", (_req: Request, res: Response) => {
      try {
        const hub = this.registry.resolveService<{
          getDreamDiary?: () => unknown;
        }>("memoryHub");
        if (!hub) {
          res.status(503).json({ error: "memoryHub not available" });
          return;
        }
        if (typeof hub.getDreamDiary !== "function") {
          // MemoryHub 可用但未启用 dreaming — 返回空日记而非 503，前端据此显示"未启用"
          res.json({ enabled: false, sessions: [], totalFactsExtracted: 0 });
          return;
        }
        const diary = hub.getDreamDiary() as
          | { sessions: unknown[]; totalFactsExtracted: number; lastDreamAt?: number }
          | null;
        if (!diary) {
          res.json({ enabled: false, sessions: [], totalFactsExtracted: 0 });
          return;
        }
        res.json({ enabled: true, ...diary });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // POST /api/memory/dreaming/trigger — 手动触发一次做梦会话
    // body: { phase?: "light" | "deep" | "rem" }（默认 "light"）
    app.post("/api/memory/dreaming/trigger", async (req: Request, res: Response) => {
      try {
        const hub = this.registry.resolveService<{
          dream?(phase?: string): Promise<unknown>;
        }>("memoryHub");
        if (!hub || typeof hub.dream !== "function") {
          res.status(503).json({ error: "Memory dreaming not available" });
          return;
        }
        const rawPhase = req.body?.phase;
        const phase = rawPhase === "deep" || rawPhase === "rem" ? rawPhase : "light";
        const session = await hub.dream(phase);
        res.json({ success: true, session });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/memory/status — 已移至 gateway-server.ts 统一注册。
    // 此处曾重复注册同一路由，但返回的字段名（embeddingLoadError / vectorAvailable）
    // 与前端 MemoryHubPage 期望的 MemoryStatus 契约（ready / model / loadError）不匹配。
    // Express 按注册顺序匹配，protocol-adapter 在 gateway-server 之前 mountREST，
    // 导致此版本覆盖了正确版本，前端永远看到 ready=undefined（"未就绪"）。
    // 删除此重复路由后，gateway-server.ts 的版本将正确生效。

    // GET /api/memory/search?q=... — 关键词记忆检索（recall）
    // 与 /api/memory/semantic-search 不同，此端点使用 MemoryHub.recall() 进行
    // 基于 FTS5 + 关键词的检索（不依赖向量嵌入），适合短关键词查询。
    app.get("/api/memory/search", async (req: Request, res: Response) => {
      try {
        const hub = this.registry.resolveService<{
          recall(query: { query: string; limit?: number }): Promise<Array<{
            entry: { id: string; content: string; type?: string; createdAt?: string; importance?: number };
            score: number;
            matchedFields: string[];
          }>>;
        }>("memoryHub");
        if (!hub) {
          res.status(503).json({ error: "MemoryHub not available" });
          return;
        }
        const q = typeof req.query.q === "string" ? req.query.q : "";
        if (!q.trim()) {
          res.json({ query: q, results: [] });
          return;
        }
        const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit ?? "20"), 10) || 20));
        const raw = await hub.recall({ query: q, limit });
        // 投影为前端期望的 { id, score, text, metadata } 形状
        const results = raw.map((r) => ({
          id: r.entry?.id ?? "",
          score: r.score,
          text: r.entry?.content ?? "",
          metadata: {
            type: r.entry?.type,
            createdAt: r.entry?.createdAt,
            importance: r.entry?.importance,
            matchedFields: r.matchedFields,
          },
        }));
        res.json({ query: q, results });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/memory/dialectic — Honcho dialectic 用户建模（Hermes 对标 P2）：
    // 返回跨会话辩证 claims + 综合信念 + 可注入画像文本（管理/诊断面）
    app.get("/api/memory/dialectic", async (_req: Request, res: Response) => {
      try {
        const hub = this.registry.resolveService<{
          getDialecticContext(): string;
          getDialectic(): {
            getClaims(): unknown[];
            getBeliefs(): unknown[];
            export(): unknown;
          } | null;
        }>("memoryHub");
        if (!hub) {
          res.status(503).json({ error: "MemoryHub not available" });
          return;
        }
        const dialectic = hub.getDialectic();
        if (!dialectic) {
          res.json({ available: false, claims: [], beliefs: [], rendered: "" });
          return;
        }
        res.json({
          available: true,
          claims: dialectic.getClaims(),
          beliefs: dialectic.getBeliefs(),
          rendered: hub.getDialecticContext(),
          model: dialectic.export(),
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    app.get("/api/memory/semantic-search", async (req: Request, res: Response) => {
      try {
        const hub = this.registry.resolveService<{ semanticSearch(q: string, limit?: number): Promise<unknown[]> }>("memoryHub");
        if (!hub) {
          res.status(503).json({ error: "MemoryHub not available" });
          return;
        }
        const q = typeof req.query.q === "string" ? req.query.q : "";
        const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit ?? "10"), 10) || 10));
        const results = await hub.semanticSearch(q, limit);
        res.json({ query: q, results });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // ── Execution Checkpoint Stats API ──
    // 暴露 ExecutionCheckpointStore 的检查点统计，供 WebUI EnhancementHubPage 展示。

    app.get("/api/execution/checkpoints", (req: Request, res: Response) => {
      try {
        const store = this.registry.resolveService<{
          getRecent(options?: { limit?: number }): Array<{
            sessionId: string;
            originalMessage: string;
            startTime: number;
            lastCheckpointTime: number;
            status: string;
            snapshots: unknown[];
            finalResult?: string;
            error?: string;
          }>;
          getResumableExecutions(): unknown[];
        }>("executionCheckpointStore");
        if (!store) {
          res.status(503).json({ error: "executionCheckpointStore not available" });
          return;
        }
        // 用 ?? 保留 0，再用三元替换 || 20 以避免 0 被误转 20
        const parsedLimit = parseInt(String(req.query.limit ?? "20"), 10);
        const limit = Math.min(100, Math.max(1, Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 20));
        const recent = store.getRecent({ limit });
        const byStatus: Record<string, number> = {};
        for (const exec of recent) {
          const s = exec.status || "unknown";
          byStatus[s] = (byStatus[s] ?? 0) + 1;
        }
        let resumableCount = 0;
        try {
          resumableCount = store.getResumableExecutions().length;
        } catch { /* best-effort */ }
        res.json({
          enabled: true,
          totalExecutions: recent.length,
          resumableCount,
          byStatus,
          recent: recent.map((e) => ({
            sessionId: e.sessionId,
            originalMessage: e.originalMessage,
            startTime: e.startTime,
            lastCheckpointTime: e.lastCheckpointTime,
            status: e.status,
            snapshotCount: Array.isArray(e.snapshots) ? e.snapshots.length : 0,
            hasFinalResult: !!e.finalResult,
            error: e.error ?? null,
          })),
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // ── Agent 工具缓存 / Token 预算 Stats API ──
    // 暴露 AgentModelExecutor 的 ToolResultCache 与 TokenBudgetOptimizer 状态。

    app.get("/api/agent/tool-cache-stats", (_req: Request, res: Response) => {
      try {
        const executor = this.registry.resolveService<{ getToolResultCacheStats(): unknown }>("agentModelExecutor");
        if (!executor) {
          res.status(503).json({ error: "agentModelExecutor not available" });
          return;
        }
        const stats = executor.getToolResultCacheStats();
        res.json({ enabled: !!stats, ...(stats as object || {}) });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    app.get("/api/agent/token-budget-report", (_req: Request, res: Response) => {
      try {
        const executor = this.registry.resolveService<{ getTokenBudgetReport(): unknown }>("agentModelExecutor");
        if (!executor) {
          res.status(503).json({ error: "agentModelExecutor not available" });
          return;
        }
        const report = executor.getTokenBudgetReport();
        res.json({ enabled: !!report, report });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // ── v0.70 借鉴 OpenSpace 闭环演化引擎：工具质量/录制/演化触发器/血缘 DAG ──

    // GET /api/agent/tool-quality-stats — 工具质量统计（惩罚因子/成功率/问题工具）
    app.get("/api/agent/tool-quality-stats", (_req: Request, res: Response) => {
      try {
        const executor = this.registry.resolveService<{ getToolQualityReport?: () => unknown }>("agentModelExecutor");
        if (!executor) {
          res.status(503).json({ error: "agentModelExecutor not available" });
          return;
        }
        if (!executor.getToolQualityReport) {
          res.json({ enabled: false, summary: { totalTools: 0, problematicTools: 0 }, byTool: [], problematicTools: [], recommendations: [] });
          return;
        }
        const report = executor.getToolQualityReport();
        res.json({ enabled: true, ...(report as object || {}) });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/recording-stats — 任务录制统计
    app.get("/api/agent/recording-stats", (_req: Request, res: Response) => {
      try {
        const executor = this.registry.resolveService<{ getRecordingStats?: () => unknown }>("agentModelExecutor");
        if (!executor) {
          res.status(503).json({ error: "agentModelExecutor not available" });
          return;
        }
        if (!executor.getRecordingStats) {
          res.json({ enabled: false, recordings: [] });
          return;
        }
        const stats = executor.getRecordingStats();
        res.json({
          enabled: true,
          registered: true,
          wired: true,
          note: "recording started/ended in AgentModelExecutor.tryCallLLM around every chat run",
          stats,
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/evolution-trigger-stats — 三触发器演化统计
    app.get("/api/agent/evolution-trigger-stats", (_req: Request, res: Response) => {
      try {
        const executor = this.registry.resolveService<{ getEvolutionTriggerStats?: () => unknown }>("agentModelExecutor");
        if (!executor) {
          res.status(503).json({ error: "agentModelExecutor not available" });
          return;
        }
        if (!executor.getEvolutionTriggerStats) {
          res.json({ enabled: false });
          return;
        }
        const stats = executor.getEvolutionTriggerStats();
        res.json({
          enabled: true,
          registered: true,
          wired: true,
          note: "EvolutionTriggers monitor runs in apps/server every 10 min; confirmed suggestions enter the evolution cycle",
          stats,
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // ── v0.70 一线 AI Agent 能力对齐模块 stats 端点 ──
    // 7 类新工具（git/code-intel/apply-patch/vision/batch/workflow/checkpoint-dlq）
    // 模块本身无内置 stats 计数器，端点返回服务注册状态 + 占位 stats，供 WebUI 卡片确认服务可达。

    // GET /api/agent/git-stats — GitOperations 调用统计
    app.get("/api/agent/git-stats", (_req: Request, res: Response) => {
      try {
        const gitOps = this.registry.resolveService<unknown>("gitOperations");
        const available = !!gitOps;
        res.json({
          available,
          serviceName: "GitOperations",
          version: "v0.70",
          registered: available,
          note: available ? "stats counters not yet instrumented" : "service not registered",
          stats: {
            successCount: 0,
            failureCount: 0,
            lastInvokedAt: null,
          },
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/code-intel-stats — CodeIntelligence 调用统计
    app.get("/api/agent/code-intel-stats", (_req: Request, res: Response) => {
      try {
        const codeIntel = this.registry.resolveService<unknown>("codeIntelligence");
        const available = !!codeIntel;
        res.json({
          available,
          serviceName: "CodeIntelligence",
          version: "v0.70",
          registered: available,
          note: available ? "stats counters not yet instrumented" : "service not registered",
          stats: {
            parseSymbols: 0,
            findReferences: 0,
            planRename: 0,
            applyRename: 0,
            cacheHitRate: 0,
          },
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/apply-patch-stats — applyPatch 调用统计
    app.get("/api/agent/apply-patch-stats", (_req: Request, res: Response) => {
      try {
        // applyPatch 通过工具注册，无独立 service 实例
        const executor = this.registry.resolveService<{ getRegisteredTools?: () => Array<{ name: string }> }>("agentModelExecutor");
        const registered = !!executor?.getRegisteredTools?.().some((t) => t.name === "apply_patch");
        res.json({
          available: registered,
          serviceName: "ApplyPatch",
          version: "v0.70",
          registered,
          note: registered ? "tool registered via agentModelExecutor; stats counters not yet instrumented" : "tool not registered",
          stats: {
            successCount: 0,
            failureCount: 0,
            averageHunks: 0,
          },
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/vision-stats — VisionAnalyzer 调用统计
    app.get("/api/agent/vision-stats", (_req: Request, res: Response) => {
      try {
        const vision = this.registry.resolveService<unknown>("visionAnalyzer");
        const available = !!vision;
        res.json({
          available,
          serviceName: "VisionAnalyzer",
          version: "v0.70",
          registered: available,
          note: available ? "stats counters not yet instrumented" : "service not registered",
          stats: {
            analyze: 0,
            describeScreen: 0,
            findElements: 0,
            detectUIIssues: 0,
            compareImages: 0,
            cacheHitRate: 0,
            inFlightHitRate: 0,
          },
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/batch-stats — BatchExecutor 调用统计
    app.get("/api/agent/batch-stats", (_req: Request, res: Response) => {
      try {
        // BatchExecutor 通过 vision-batch-tools 按需实例化，无独立 service 注册
        const executor = this.registry.resolveService<{ getRegisteredTools?: () => Array<{ name: string }> }>("agentModelExecutor");
        const registered = !!executor?.getRegisteredTools?.().some((t) => t.name === "workflow");
        res.json({
          available: registered,
          serviceName: "BatchExecutor",
          version: "v0.70",
          registered,
          note: registered ? "tool registered via agentModelExecutor; stats counters not yet instrumented" : "tool not registered",
          stats: {
            executeParallel: 0,
            executeSequential: 0,
            executeDAG: 0,
            averageConcurrency: 0,
            timeoutCount: 0,
            retryCount: 0,
          },
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/workflow-stats — WorkflowEngine 调用统计
    app.get("/api/agent/workflow-stats", (_req: Request, res: Response) => {
      try {
        // WorkflowEngine 通过 vision-batch-tools 按需实例化，无独立 service 注册
        const executor = this.registry.resolveService<{ getRegisteredTools?: () => Array<{ name: string }> }>("agentModelExecutor");
        const registered = !!executor?.getRegisteredTools?.().some((t) => t.name === "workflow");
        res.json({
          available: registered,
          serviceName: "WorkflowEngine",
          version: "v0.70",
          registered,
          note: registered ? "tool registered via agentModelExecutor; stats counters not yet instrumented" : "tool not registered",
          stats: {
            execute: 0,
            resume: 0,
            nodeSuccessRate: 0,
            averageExecutionMs: 0,
          },
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/checkpoint-stats — SessionCheckpointManager + DLQBatchRetry 统计
    app.get("/api/agent/checkpoint-stats", (_req: Request, res: Response) => {
      try {
        // SessionCheckpointManager / DLQBatchRetry 通过 vision-batch-tools 按需实例化，无独立 service 注册
        const executor = this.registry.resolveService<{ getRegisteredTools?: () => Array<{ name: string }> }>("agentModelExecutor");
        const dlq = this.registry.resolveService<unknown>("deadLetterQueue");
        const registered = !!executor?.getRegisteredTools?.().some((t) => t.name === "checkpoint");
        res.json({
          available: registered,
          serviceName: "SessionCheckpointManager+DLQBatchRetry",
          version: "v0.70",
          registered,
          dlqAvailable: !!dlq,
          note: registered ? "tool registered via agentModelExecutor; stats counters not yet instrumented" : "tool not registered",
          stats: {
            save: 0,
            load: 0,
            delete: 0,
            diff: 0,
            dlqRetrySuccessRate: 0,
          },
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // ── v0.56/v0.57 能力模块 stats 端点 ──
    // 这些模块以单例/纯函数形式存在于 @evoclaw/agent，未注册为 Service，
    // 端点返回模块可用性 + 占位 stats，供 WebUI EnhancementHubPage 卡片确认服务可达。

    // GET /api/agent/pruner-stats — ToolOutputPruner 3-pass 裁剪统计
    app.get("/api/agent/pruner-stats", (_req: Request, res: Response) => {
      try {
        res.json({
          available: true,
          serviceName: "ToolOutputPruner",
          version: "v0.56",
          registered: false,
          wired: true,
          note: "module available; stats counters not yet instrumented",
          stats: {
            deduplicated: 0,
            summarized: 0,
            argsTruncated: 0,
            originalChars: 0,
            prunedChars: 0,
          },
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/error-recovery-stats — ErrorRecoveryExecutor 统计
    app.get("/api/agent/error-recovery-stats", (_req: Request, res: Response) => {
      try {
        res.json({
          available: true,
          serviceName: "ErrorRecoveryExecutor",
          version: "v0.56",
          registered: false,
          wired: true,
          note: "module available; stats counters not yet instrumented",
          stats: {
            recovered: 0,
            failovered: 0,
            retried: 0,
            byAction: {},
          },
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/concurrent-stats — ConcurrentToolExecutor 统计
    app.get("/api/agent/concurrent-stats", async (_req: Request, res: Response) => {
      try {
        // 已接线：llm-caller 的并行安全批次通过 ConcurrentToolExecutor.execute。
        const { getConcurrentToolExecutor } = await import("@evoclaw/agent");
        res.json({
          available: true,
          serviceName: "ConcurrentToolExecutor",
          version: "v0.56",
          registered: true,
          wired: true,
          note: "wired into llm-caller parallel-safe tool batch",
          stats: getConcurrentToolExecutor().getStats(),
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/iteration-budget — IterationBudget 统计
    app.get("/api/agent/iteration-budget", (_req: Request, res: Response) => {
      try {
        res.json({
          available: true,
          serviceName: "IterationBudget",
          version: "v0.56",
          registered: false,
          wired: true,
          note: "module available; stats counters not yet instrumented",
          stats: {
            used: 0,
            remaining: 0,
            max: 90,
            exhausted: false,
            executeCodeRefunds: 0,
            runtimeErrorRefunds: 0,
            compactionRefunds: 0,
          },
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/persistence-stats — ToolResultPersistenceManager 统计
    app.get("/api/agent/persistence-stats", async (_req: Request, res: Response) => {
      try {
        const { getToolResultPersistenceManager } = await import("@evoclaw/agent");
        res.json({
          available: true,
          serviceName: "ToolResultPersistenceManager",
          version: "v0.57",
          registered: true,
          wired: true,
          note: "wired into llm-caller after tool result transforms, before truncation",
          stats: getToolResultPersistenceManager().getStats(),
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/schema-sanitizer-stats — SchemaSanitizer 统计
    app.get("/api/agent/schema-sanitizer-stats", async (_req: Request, res: Response) => {
      try {
        const { getSchemaSanitizerStats } = await import("@evoclaw/agent");
        res.json({
          available: true,
          serviceName: "SchemaSanitizer",
          version: "v0.57",
          registered: true,
          wired: true,
          note: "wired after buildOpenAITools; reactive sanitize on grammar/combinator errors",
          stats: getSchemaSanitizerStats(),
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/coercer-stats — ToolArgumentCoercer 统计
    app.get("/api/agent/coercer-stats", async (_req: Request, res: Response) => {
      try {
        // 已接线：llm-caller 在每次工具调用前执行参数强制转换并累计统计。
        const { getToolArgumentCoercionStats } = await import("@evoclaw/agent");
        const stats = getToolArgumentCoercionStats();
        res.json({
          available: true,
          serviceName: "ToolArgumentCoercer",
          version: "v0.57",
          registered: false,
          wired: true,
          note: "wired into llm-caller tool execution path",
          stats: {
            calls: stats.calls,
            coerced: stats.coerced,
            byType: stats.byType,
            failed: stats.failed,
          },
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/rate-guard-stats — CrossSessionRateGuard 统计
    app.get("/api/agent/rate-guard-stats", async (_req: Request, res: Response) => {
      try {
        const { getCrossSessionRateGuard } = await import("@evoclaw/agent");
        res.json({
          available: true,
          serviceName: "CrossSessionRateGuard",
          version: "v0.57",
          registered: true,
          wired: true,
          note: "wired before provider call (skip genuine cooldown) and on RATE_LIMIT classification",
          stats: getCrossSessionRateGuard().getStats(),
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/iteration-policy-stats — IterationContextPolicy 统计
    app.get("/api/agent/iteration-policy-stats", async (_req: Request, res: Response) => {
      try {
        const { getIterationContextPolicy } = await import("@evoclaw/agent");
        res.json({
          available: true,
          serviceName: "IterationContextPolicy",
          version: "v0.75",
          registered: true,
          wired: true,
          note: "wired before each LLM call on a request-local message copy; system messages preserved; tool pairing repaired after truncation",
          stats: getIterationContextPolicy().getStats(),
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/streaming-recovery-stats — StreamingRecoveryManager 统计
    app.get("/api/agent/streaming-recovery-stats", (_req: Request, res: Response) => {
      try {
        res.json({
          available: true,
          serviceName: "StreamingRecoveryManager",
          version: "v0.57",
          registered: false,
          wired: true,
          note: "module available; stats counters not yet instrumented",
          stats: {
            recovered: 0,
            byStrategy: {
              partialStreamRecovery: 0,
              truncatedToolCallRetries: 0,
              lengthContinueRetries: 0,
              thinkingPrefillRetries: 0,
              postToolEmptyRetried: 0,
              housekeepingFallback: 0,
            },
            usedPartialContent: 0,
          },
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // GET /api/agent/middleware-stats — ToolResultMiddleware 统计
    app.get("/api/agent/middleware-stats", (_req: Request, res: Response) => {
      try {
        const mw = getToolResultMiddleware();
        const stats = mw.getStats();
        const config = mw.getConfig();
        res.json({
          available: true,
          serviceName: "ToolResultMiddleware",
          version: "v0.75",
          registered: true,
          wired: true,
          note: "transformResult() applied to every non-error tool result in llm-caller before persistence and truncation",
          stats,
          config,
        });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // ── Heartbeat API ──

    // GET /api/agent/heartbeat-status — Returns current heartbeat state
    app.get("/api/agent/heartbeat-status", (_req: Request, res: Response) => {
      try {
        const agentExecutor = this.registry.resolveService<{
          getHeartbeatStatus(): {
            enabled: boolean;
            active: boolean;
            intervalMs: number;
            lastFireTime: Date | null;
            nextFireTime: Date | null;
            isIdle: boolean;
            activeConversations: number;
          };
        }>("agentModelExecutor");
        if (!agentExecutor) {
          res.status(503).json({ error: "Agent executor not available" });
          return;
        }
        const status = agentExecutor.getHeartbeatStatus();
        res.json({
          enabled: status.enabled,
          active: status.active,
          state: status.isIdle ? "idle" : "busy",
          intervalMs: status.intervalMs,
          lastFireTime: status.lastFireTime?.toISOString() ?? null,
          nextFireTime: status.nextFireTime?.toISOString() ?? null,
          activeConversations: status.activeConversations,
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get heartbeat status");
      }
    });

    // POST /api/agent/heartbeat/config — Update heartbeat config
    app.post("/api/agent/heartbeat/config", (req: Request, res: Response) => {
      try {
        const agentExecutor = this.registry.resolveService<{
          configureHeartbeat(config: { intervalMs?: number; enabled?: boolean }): void;
          startHeartbeat(): void;
          stopHeartbeat(): void;
          getHeartbeatStatus(): {
            enabled: boolean;
            active: boolean;
            intervalMs: number;
            lastFireTime: Date | null;
            nextFireTime: Date | null;
            isIdle: boolean;
            activeConversations: number;
          };
        }>("agentModelExecutor");
        if (!agentExecutor) {
          res.status(503).json({ error: "Agent executor not available" });
          return;
        }

        const { intervalMs, enabled } = req.body as { intervalMs?: number; enabled?: boolean };

        if (intervalMs !== undefined && (typeof intervalMs !== "number" || intervalMs < 60000)) {
          res.status(400).json({ error: "intervalMs must be a number >= 60000 (1 minute)" });
          return;
        }
        if (enabled !== undefined && typeof enabled !== "boolean") {
          res.status(400).json({ error: "enabled must be a boolean" });
          return;
        }

        agentExecutor.configureHeartbeat({ intervalMs, enabled });

        // Auto-start heartbeat if enabled and not already running
        if (enabled === true) {
          agentExecutor.startHeartbeat();
        } else if (enabled === false) {
          agentExecutor.stopHeartbeat();
        }

        const status = agentExecutor.getHeartbeatStatus();
        res.json({
          success: true,
          enabled: status.enabled,
          active: status.active,
          intervalMs: status.intervalMs,
          nextFireTime: status.nextFireTime?.toISOString() ?? null,
        });
      } catch (err) {
        this.handleError(err, res, "Failed to configure heartbeat");
      }
    });

    // ── MoA (Mixture-of-Agents) 推理引擎 ──────────────────

    // GET /api/moa/status — 获取 MoA 配置与统计
    app.get("/api/moa/status", (_req: Request, res: Response) => {
      try {
        const moa = this.registry.resolveService<{
          getConfig(): unknown;
          getStats(): {
            totalRuns: number; successfulRuns: number; failedRuns: number;
            totalLatencyMs: number; totalTokens: number; totalCost: number;
            averageLatencyMs: number;
          };
        }>("moaEngine");
        if (!moa) {
          res.json({
            config: null,
            stats: {
              totalRuns: 0, successfulRuns: 0, failedRuns: 0,
              totalLatencyMs: 0, totalTokens: 0, totalCost: 0, averageLatencyMs: 0,
            },
            available: false,
          });
          return;
        }
        res.json({
          config: moa.getConfig(),
          stats: moa.getStats(),
          available: true,
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get MoA status");
      }
    });

    // POST /api/moa/run — 执行 MoA 推理流水线
    app.post("/api/moa/run", async (req: Request, res: Response) => {
      try {
        const moa = this.registry.resolveService<{
          execute(prompt: string, context?: unknown): Promise<{
            finalAnswer: string;
            proposals: Array<{ model: string; content: string; latency: number }>;
            aggregation: { strategy: string; aggregatedContent: string };
            verification?: { passed: boolean; conflicts: unknown[] };
            totalLatency: number;
            totalTokens: number;
            totalCost: number;
          }>;
        }>("moaEngine");
        if (!moa) {
          res.status(503).json({ error: "MoA engine not available" });
          return;
        }
        const { prompt, context } = req.body as { prompt?: string; context?: unknown };
        if (!prompt || typeof prompt !== "string" || prompt.trim().length === 0) {
          res.status(400).json({ error: "prompt is required and must be a non-empty string" });
          return;
        }
        const result = await moa.execute(prompt, context);
        res.json({
          prompt,
          proposals: result.proposals.map((p) => ({
            model: p.model, content: p.content, latency: p.latency,
            tokens: 0, success: true,
          })),
          aggregation: result.aggregation,
          ...(result.verification ? { verification: result.verification } : {}),
          finalAnswer: result.finalAnswer,
          stats: {
            totalLatencyMs: result.totalLatency,
            totalTokens: result.totalTokens,
            totalCost: result.totalCost,
          },
        });
      } catch (err) {
        this.handleError(err, res, "Failed to run MoA inference");
      }
    });

    // GET /api/moa/history — 获取 MoA 执行历史（服务未追踪时返回空）
    app.get("/api/moa/history", (_req: Request, res: Response) => {
      try {
        const moa = this.registry.resolveService<{
          getHistory?: () => unknown;
        }>("moaEngine");
        if (!moa || typeof moa.getHistory !== "function") {
          res.json({ history: [], total: 0 });
          return;
        }
        const history = moa.getHistory();
        const arr = Array.isArray(history) ? history : [];
        res.json({ history: arr, total: arr.length });
      } catch (err) {
        this.handleError(err, res, "Failed to get MoA history");
      }
    });

    // ── Kanban 多 Agent 工作队列 ──────────────────────────

    // GET /api/kanban/boards — 列出所有看板
    app.get("/api/kanban/boards", (_req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          listBoards(): Array<{ boardId: string; tenant: string | null; createdAt: string }>;
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        const boards = kanban.listBoards();
        res.json({ boards });
      } catch (err) {
        this.handleError(err, res, "Failed to list kanban boards");
      }
    });

    // POST /api/kanban/boards — 创建看板
    app.post("/api/kanban/boards", async (req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          createBoard(boardId: string, options?: { tenant?: string }): Promise<void>;
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        const { boardId, tenant } = req.body as { boardId?: string; tenant?: string };
        if (!boardId || typeof boardId !== "string" || boardId.trim().length === 0) {
          res.status(400).json({ error: "boardId is required" });
          return;
        }
        await kanban.createBoard(boardId, tenant ? { tenant } : undefined);
        res.json({ success: true, boardId });
      } catch (err) {
        this.handleError(err, res, "Failed to create kanban board");
      }
    });

    // GET /api/kanban/boards/:id/tasks — 列出看板任务
    app.get("/api/kanban/boards/:id/tasks", (req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          listTasks(boardId: string, status?: string, tenant?: string | null): unknown[];
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        const boardId = String(req.params.id);
        const status = typeof req.query.status === "string" ? req.query.status : undefined;
        const tenant = typeof req.query.tenant === "string" ? req.query.tenant : undefined;
        const tasks = kanban.listTasks(
          boardId,
          status,
          tenant === undefined ? undefined : tenant === "" ? null : tenant,
        );
        res.json({ tasks });
      } catch (err) {
        this.handleError(err, res, "Failed to list kanban tasks");
      }
    });

    // POST /api/kanban/boards/:id/tasks — 添加任务到看板
    app.post("/api/kanban/boards/:id/tasks", async (req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          addTask(boardId: string, task: {
            title: string; description?: string; priority?: string;
            dependencies?: string[]; tenant?: string;
          }): Promise<unknown>;
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        const boardId = String(req.params.id);
        const body = req.body as {
          title?: string; description?: string; priority?: string;
          dependencies?: string[]; tenant?: string;
        };
        if (!body.title || typeof body.title !== "string" || body.title.trim().length === 0) {
          res.status(400).json({ error: "title is required" });
          return;
        }
        const task = await kanban.addTask(boardId, {
          title: body.title,
          description: body.description ?? "",
          ...(body.priority ? { priority: body.priority } : {}),
          ...(Array.isArray(body.dependencies) ? { dependencies: body.dependencies } : {}),
          ...(body.tenant ? { tenant: body.tenant } : {}),
        });
        res.json(task);
      } catch (err) {
        this.handleError(err, res, "Failed to add kanban task");
      }
    });

    // POST /api/kanban/tasks/:id/claim — 领取任务
    app.post("/api/kanban/tasks/:id/claim", async (req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          claimTask(agentId: string, taskId: string): Promise<unknown>;
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        const taskId = String(req.params.id);
        const { agentId } = req.body as { agentId?: string };
        if (!agentId || typeof agentId !== "string" || agentId.trim().length === 0) {
          res.status(400).json({ error: "agentId is required" });
          return;
        }
        const task = await kanban.claimTask(agentId, taskId);
        res.json(task);
      } catch (err) {
        this.handleError(err, res, "Failed to claim kanban task");
      }
    });

    // POST /api/kanban/tasks/:id/complete — 完成任务
    app.post("/api/kanban/tasks/:id/complete", async (req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          completeTask(taskId: string, result: unknown): Promise<unknown>;
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        const taskId = String(req.params.id);
        const { result } = req.body as { result?: unknown };
        const task = await kanban.completeTask(taskId, result);
        res.json(task);
      } catch (err) {
        this.handleError(err, res, "Failed to complete kanban task");
      }
    });

    // GET /api/kanban/boards/:id/stats — 获取看板统计
    app.get("/api/kanban/boards/:id/stats", (req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          getStats(boardId: string): {
            total: number;
            byStatus: Record<string, number>;
            byPriority: { high: number; medium: number; low: number };
          };
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        const boardId = String(req.params.id);
        const stats = kanban.getStats(boardId);
        res.json(stats);
      } catch (err) {
        this.handleError(err, res, "Failed to get kanban board stats");
      }
    });

    // ── 看板任务协作（评审/阻塞/重开/心跳/评论/附件）────────────
    // 与 kanban 工具的扩展 action 共用 KanbanBoard 同一套状态机。

    // POST /api/kanban/tasks/:id/review — 提交评审（claimed/in_progress → review）
    app.post("/api/kanban/tasks/:id/review", async (req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          requestReview(taskId: string): Promise<unknown>;
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        res.json(await kanban.requestReview(String(req.params.id)));
      } catch (err) {
        this.handleError(err, res, "Failed to submit kanban task for review");
      }
    });

    // POST /api/kanban/tasks/:id/request-changes — 评审打回（review → in_progress）
    app.post("/api/kanban/tasks/:id/request-changes", async (req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          requestChanges(taskId: string, assignTo?: string, reason?: string): Promise<unknown>;
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        const body = req.body as { assignTo?: unknown; reason?: unknown };
        const assignTo = typeof body.assignTo === "string" ? body.assignTo : undefined;
        const reason = typeof body.reason === "string" ? body.reason : undefined;
        res.json(await kanban.requestChanges(String(req.params.id), assignTo, reason));
      } catch (err) {
        this.handleError(err, res, "Failed to request changes on kanban task");
      }
    });

    // POST /api/kanban/tasks/:id/block — 阻塞任务
    app.post("/api/kanban/tasks/:id/block", async (req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          blockTask(taskId: string, reason: string): Promise<unknown>;
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        const body = req.body as { reason?: unknown };
        const reason = typeof body.reason === "string" && body.reason ? body.reason : "blocked";
        res.json(await kanban.blockTask(String(req.params.id), reason));
      } catch (err) {
        this.handleError(err, res, "Failed to block kanban task");
      }
    });

    // POST /api/kanban/tasks/:id/unblock — 解除阻塞
    app.post("/api/kanban/tasks/:id/unblock", async (req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          unblockTask(taskId: string): Promise<unknown>;
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        res.json(await kanban.unblockTask(String(req.params.id)));
      } catch (err) {
        this.handleError(err, res, "Failed to unblock kanban task");
      }
    });

    // POST /api/kanban/tasks/:id/reopen — 重开（done/failed → pending）
    app.post("/api/kanban/tasks/:id/reopen", async (req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          transitionTask(taskId: string, to: string): Promise<unknown>;
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        res.json(await kanban.transitionTask(String(req.params.id), "pending"));
      } catch (err) {
        this.handleError(err, res, "Failed to reopen kanban task");
      }
    });

    // POST /api/kanban/tasks/:id/heartbeat — 刷新领取租约
    app.post("/api/kanban/tasks/:id/heartbeat", async (req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          heartbeat(agentId: string, taskId: string): Promise<void>;
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        const body = req.body as { agentId?: unknown };
        if (typeof body.agentId !== "string" || !body.agentId) {
          res.status(400).json({ error: "agentId is required" });
          return;
        }
        await kanban.heartbeat(body.agentId, String(req.params.id));
        res.json({ success: true });
      } catch (err) {
        this.handleError(err, res, "Failed to heartbeat kanban task");
      }
    });

    // GET /api/kanban/tasks/:id/comments — 列出评论
    app.get("/api/kanban/tasks/:id/comments", (req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          listComments(taskId: string): unknown[];
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        const comments = kanban.listComments(String(req.params.id));
        res.json({ comments });
      } catch (err) {
        this.handleError(err, res, "Failed to list kanban comments");
      }
    });

    // POST /api/kanban/tasks/:id/comments — 添加评论
    app.post("/api/kanban/tasks/:id/comments", async (req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          addComment(taskId: string, author: string, body: string): Promise<unknown>;
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        const body = req.body as { body?: unknown; author?: unknown };
        if (typeof body.body !== "string" || !body.body) {
          res.status(400).json({ error: "body is required" });
          return;
        }
        const author = typeof body.author === "string" && body.author ? body.author : "webui";
        res.json(await kanban.addComment(String(req.params.id), author, body.body));
      } catch (err) {
        this.handleError(err, res, "Failed to add kanban comment");
      }
    });

    // GET /api/kanban/tasks/:id/attachments — 列出附件
    app.get("/api/kanban/tasks/:id/attachments", (req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          listAttachments(taskId: string): unknown[];
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        const attachments = kanban.listAttachments(String(req.params.id));
        res.json({ attachments });
      } catch (err) {
        this.handleError(err, res, "Failed to list kanban attachments");
      }
    });

    // POST /api/kanban/tasks/:id/attachments — 添加附件（URL 引用）
    app.post("/api/kanban/tasks/:id/attachments", async (req: Request, res: Response) => {
      try {
        const kanban = this.registry.resolveService<{
          addAttachment(taskId: string, name: string, url: string): Promise<unknown>;
        }>("kanbanBoard");
        if (!kanban) {
          res.status(503).json({ error: "Kanban board service not available" });
          return;
        }
        const body = req.body as { name?: unknown; url?: unknown };
        if (typeof body.url !== "string" || !body.url) {
          res.status(400).json({ error: "url is required" });
          return;
        }
        const name = typeof body.name === "string" && body.name ? body.name : body.url;
        res.json(await kanban.addAttachment(String(req.params.id), name, body.url));
      } catch (err) {
        this.handleError(err, res, "Failed to add kanban attachment");
      }
    });

    // ── Computer Use 桌面控制 ─────────────────────────────

    // GET /api/computer-use/status — 获取后端可用性与屏幕尺寸
    app.get("/api/computer-use/status", async (_req: Request, res: Response) => {
      try {
        const backend = this.registry.resolveService<{
          readonly name: string;
          isAvailable(): boolean;
          getScreenSize(): Promise<{ width: number; height: number }>;
          capabilities?(): {
            screenshot: boolean; input: boolean; windowList: boolean; windowFocus: boolean;
          };
        }>("computerBackend");
        if (!backend) {
          res.json({ isAvailable: false });
          return;
        }
        let isAvailable = false;
        let screenSize: { width: number; height: number } | undefined;
        try {
          isAvailable = backend.isAvailable();
          if (isAvailable) {
            screenSize = await backend.getScreenSize();
          }
        } catch {
          isAvailable = false;
        }
        // R30：附 doctor 报告（ready 为唯一结论 + 逐项能力 + 可操作提示）。
        let doctor: ReturnType<typeof computerUseDoctor> | undefined;
        const doctorSvc = this.registry.resolveService<{
          report(): ReturnType<typeof computerUseDoctor>;
        }>("computerUseDoctor");
        if (doctorSvc) {
          try { doctor = doctorSvc.report(); } catch { /* 诊断失败不影响主状态 */ }
        }
        res.json({
          isAvailable,
          ...(backend.name ? { backend: backend.name } : {}),
          ...(screenSize ? { screenSize } : {}),
          ...(backend.capabilities ? { capabilities: backend.capabilities() } : {}),
          ...(doctor ? { doctor } : {}),
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get computer-use status");
      }
    });

    // POST /api/computer-use/screenshot — 截取屏幕
    app.post("/api/computer-use/screenshot", async (_req: Request, res: Response) => {
      try {
        const backend = this.registry.resolveService<{
          screenshot(): Promise<Buffer>;
          getScreenSize(): Promise<{ width: number; height: number }>;
          isAvailable(): boolean;
        }>("computerBackend");
        if (!backend || !backend.isAvailable()) {
          res.status(503).json({ error: "Computer backend not available" });
          return;
        }
        const buf = await backend.screenshot();
        const size = await backend.getScreenSize();
        res.json({
          image: buf.toString("base64"),
          width: size.width,
          height: size.height,
          takenAt: new Date().toISOString(),
        });
      } catch (err) {
        this.handleError(err, res, "Failed to take screenshot");
      }
    });

    // POST /api/computer-use/mouse-click — 鼠标点击
    app.post("/api/computer-use/mouse-click", async (req: Request, res: Response) => {
      try {
        const backend = this.registry.resolveService<{
          mouseClick(x: number, y: number, button: string, doubleClick: boolean): Promise<void>;
          getScreenSize(): Promise<{ width: number; height: number }>;
          isAvailable(): boolean;
        }>("computerBackend");
        if (!backend || !backend.isAvailable()) {
          res.status(503).json({ error: "Computer backend not available" });
          return;
        }
        const { x, y, button, doubleClick } = req.body as {
          x?: number; y?: number; button?: string; doubleClick?: boolean;
        };
        if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
          res.status(400).json({ error: "x and y must be finite numbers" });
          return;
        }
        // R30：REST 与工具层共用坐标判定，杜绝绕过工具护栏的遥控器。
        // 取屏幕尺寸做边界校验；取不到时拒绝而非默默放行（fail-closed）。
        let screenSize: { width: number; height: number };
        try {
          screenSize = await (backend as typeof backend & {
            getScreenSize(): Promise<{ width: number; height: number }>;
          }).getScreenSize();
        } catch {
          res.status(503).json({ error: "无法获取屏幕尺寸，已拒绝越界风险点击" });
          return;
        }
        const coordCheck = validateCoords(x, y, screenSize);
        if (!coordCheck.ok) {
          res.status(400).json({ error: coordCheck.error });
          return;
        }
        const btn = button === "right" ? "right" : button === "middle" ? "middle" : "left";
        await backend.mouseClick(x, y, btn, doubleClick === true);
        res.json({
          success: true,
          timestamp: new Date().toISOString(),
        });
      } catch (err) {
        this.handleError(err, res, "Failed to perform mouse click");
      }
    });

    // POST /api/computer-use/key-type — 输入文本
    app.post("/api/computer-use/key-type", async (req: Request, res: Response) => {
      try {
        const backend = this.registry.resolveService<{
          keyType(text: string): Promise<void>;
          isAvailable(): boolean;
        }>("computerBackend");
        if (!backend || !backend.isAvailable()) {
          res.status(503).json({ error: "Computer backend not available" });
          return;
        }
        const { text } = req.body as { text?: string };
        if (typeof text !== "string") {
          res.status(400).json({ error: "text must be a string" });
          return;
        }
        // R31：与工具层同判——空文本无意义（xdotool type -- "" 之类空调用），
        // 工具层有 this check 而 REST 没有，属 R30「REST 护栏未对齐工具层」残留。
        if (!text) {
          res.status(400).json({ error: "text 不能为空" });
          return;
        }
        // R30：与工具层同一文本长度上限，避免 REST 面成为无限制输入通道。
        if (text.length > MAX_COMPUTER_TEXT_LEN) {
          res.status(400).json({ error: `文本过长（${text.length} > ${MAX_COMPUTER_TEXT_LEN}），请分段输入` });
          return;
        }
        await backend.keyType(text);
        res.json({
          success: true,
          timestamp: new Date().toISOString(),
        });
      } catch (err) {
        this.handleError(err, res, "Failed to type text");
      }
    });

    // POST /api/computer-use/key-press — 按组合键
    app.post("/api/computer-use/key-press", async (req: Request, res: Response) => {
      try {
        const backend = this.registry.resolveService<{
          keyPress(keys: string[]): Promise<void>;
          isAvailable(): boolean;
        }>("computerBackend");
        if (!backend || !backend.isAvailable()) {
          res.status(503).json({ error: "Computer backend not available" });
          return;
        }
        const { keys } = req.body as { keys?: string[] };
        if (!Array.isArray(keys) || keys.length === 0) {
          res.status(400).json({ error: "keys must be a non-empty array of strings" });
          return;
        }
        // R30：与工具层共用按键白名单/危险组合黑名单。
        const keyCheck = validateKeySequence(keys.map(String));
        if (!keyCheck.ok) {
          res.status(400).json({ error: keyCheck.error });
          return;
        }
        await backend.keyPress(keys);
        res.json({
          success: true,
          timestamp: new Date().toISOString(),
        });
      } catch (err) {
        this.handleError(err, res, "Failed to press keys");
      }
    });

    // ── Tool Search 工具搜索 ──────────────────────────────

    // GET /api/tool-search/stats — 获取搜索引擎统计
    app.get("/api/tool-search/stats", (_req: Request, res: Response) => {
      try {
        const engine = this.registry.resolveService<{
          isActivated(): boolean;
          getVisibleTools(): Array<{ name: string; alwaysVisible?: boolean }>;
        }>("toolSearchEngine");
        if (!engine) {
          res.json({
            totalTools: 0, activated: false, mode: "auto",
            visibleTools: 0, deferrableTools: 0,
          });
          return;
        }
        // 服务若暴露 tools/config 则使用；否则从 getVisibleTools 估算
        const svc = engine as unknown as {
          isActivated(): boolean;
          tools?: Array<{ name: string; alwaysVisible?: boolean }>;
          config?: { mode: string };
          getVisibleTools(): Array<{ name: string; alwaysVisible?: boolean }>;
        };
        const allTools = Array.isArray(svc.tools) ? svc.tools : svc.getVisibleTools();
        const visible = allTools.filter((t) => t.alwaysVisible);
        const deferrable = allTools.filter((t) => !t.alwaysVisible);
        res.json({
          totalTools: allTools.length,
          activated: svc.isActivated(),
          mode: svc.config?.mode ?? "auto",
          visibleTools: visible.length,
          deferrableTools: deferrable.length,
        });
      } catch (err) {
        this.handleError(err, res, "Failed to get tool-search stats");
      }
    });

    // POST /api/tool-search/search — 搜索工具
    app.post("/api/tool-search/search", (req: Request, res: Response) => {
      try {
        const engine = this.registry.resolveService<{
          search(query: string, maxResults?: number): Array<{
            name: string; score: number; matchedTerms: string[]; reason: string;
          }>;
        }>("toolSearchEngine");
        if (!engine) {
          res.json({ results: [] });
          return;
        }
        const { query, maxResults } = req.body as { query?: string; maxResults?: number };
        if (!query || typeof query !== "string" || query.trim().length === 0) {
          res.status(400).json({ error: "query is required and must be a non-empty string" });
          return;
        }
        const limit = typeof maxResults === "number" && maxResults > 0 ? maxResults : undefined;
        const results = engine.search(query, limit);
        res.json({ results });
      } catch (err) {
        this.handleError(err, res, "Failed to search tools");
      }
    });

    // GET /api/tool-search/tools — 列出已索引工具
    app.get("/api/tool-search/tools", (_req: Request, res: Response) => {
      try {
        const engine = this.registry.resolveService<{
          getVisibleTools(): Array<{ name: string; description: string; category?: string; alwaysVisible?: boolean }>;
          isActivated(): boolean;
        }>("toolSearchEngine");
        if (!engine) {
          res.json({ tools: [] });
          return;
        }
        // 当引擎未激活时 getVisibleTools 返回全部；激活时返回 always-visible + 桥接工具
        const svc = engine as unknown as {
          tools?: Array<{ name: string; description: string; category?: string; alwaysVisible?: boolean }>;
          getVisibleTools(): Array<{ name: string; description: string; category?: string; alwaysVisible?: boolean }>;
          isActivated(): boolean;
        };
        // 优先使用 tools 数组（含全部已注册工具）
        const tools = Array.isArray(svc.tools) ? svc.tools : svc.getVisibleTools();
        res.json({ tools });
      } catch (err) {
        this.handleError(err, res, "Failed to list indexed tools");
      }
    });
  }
}