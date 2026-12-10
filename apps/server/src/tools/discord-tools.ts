/**
 * Discord 管理工具（A4，对齐 hermes discord_tool.py）。
 *
 * 只暴露一个复合工具 `discord`：13 个 action 与 hermes 同名。无 token 时
 * checkFn=false（工具不出现在工具表）；即便会话工具集绕过 checkFn，handler
 * 仍自检 token，避免空壳调用。路径参数一律 snowflake 严格校验，防止
 * 路径穿越到 Discord 其他 API。
 *
 * 不移植（本地无等价基建）：per-profile secret scope、按 intents 动态收窄
 * schema、Discord 来源平台工具集限制。
 */

import type { AgentModelExecutor } from "@evoclaw/agent";
import type { ServiceRegistry } from "@evoclaw/core";
import * as fs from "fs";
import * as path from "path";

const API_BASE = "https://discord.com/api/v10";
const MAX_BODY_CHARS = 4 * 1024 * 1024;

/** 仅 ASCII 数字、长度 1–20（Discord snowflake）；拒绝全角/字母/斜杠/换行 */
function isSnowflake(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]{1,20}$/.test(value);
}

/** token 解析：channel 配置的 botToken 优先，env 兜底 */
export function resolveDiscordToken(registry?: ServiceRegistry): string {
  const fromEnv = process.env.DISCORD_BOT_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    // 与 gateway protocol-adapter 相同的 channels.json 路径；环境变量引用已在
    // 加载时由 gateway 解析，这里只读最终明文。
    const configPath = path.resolve(process.cwd(), "data", "config", "channels.json");
    if (!fs.existsSync(configPath)) return "";
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8")) as Record<string, unknown>;
    const discord = (config.channels as Record<string, unknown> | undefined)?.discord as Record<string, unknown> | undefined;
    const token = (discord?.settings as Record<string, unknown> | undefined)?.botToken;
    return typeof token === "string" && token.trim() ? token.trim() : "";
  } catch {
    return "";
  }
}

const ACTIONS = [
  "list_guilds", "server_info", "list_channels", "channel_info", "list_roles",
  "fetch_messages", "list_pins", "pin_message", "unpin_message", "delete_message",
  "create_thread", "add_role", "remove_role",
] as const;

type Action = (typeof ACTIONS)[number];

interface Spec {
  method: string;
  path: (p: Record<string, string>) => string;
  snowflakes: string[];
  body?: (p: Record<string, unknown>) => Record<string, unknown>;
  query?: (p: Record<string, unknown>) => string;
}

const SPECS: Record<Action, Spec> = {
  list_guilds: { method: "GET", path: () => "/users/@me/guilds", snowflakes: [] },
  server_info: { method: "GET", path: (p) => `/guilds/${p.guild_id}`, snowflakes: ["guild_id"] },
  list_channels: { method: "GET", path: (p) => `/guilds/${p.guild_id}/channels`, snowflakes: ["guild_id"] },
  channel_info: { method: "GET", path: (p) => `/channels/${p.channel_id}`, snowflakes: ["channel_id"] },
  list_roles: { method: "GET", path: (p) => `/guilds/${p.guild_id}/roles`, snowflakes: ["guild_id"] },
  fetch_messages: {
    method: "GET",
    path: (p) => `/channels/${p.channel_id}/messages`,
    snowflakes: ["channel_id"],
    query: (p) => {
      const q = new URLSearchParams();
      if (p.limit !== undefined) q.set("limit", String(Math.max(1, Math.min(100, Number(p.limit) || 50))));
      if (p.before) q.set("before", String(p.before));
      if (p.after) q.set("after", String(p.after));
      const s = q.toString();
      return s ? `?${s}` : "";
    },
  },
  list_pins: { method: "GET", path: (p) => `/channels/${p.channel_id}/pins`, snowflakes: ["channel_id"] },
  pin_message: { method: "PUT", path: (p) => `/channels/${p.channel_id}/pins/${p.message_id}`, snowflakes: ["channel_id", "message_id"] },
  unpin_message: { method: "DELETE", path: (p) => `/channels/${p.channel_id}/pins/${p.message_id}`, snowflakes: ["channel_id", "message_id"] },
  delete_message: { method: "DELETE", path: (p) => `/channels/${p.channel_id}/messages/${p.message_id}`, snowflakes: ["channel_id", "message_id"] },
  create_thread: {
    method: "POST",
    path: (p) => `/channels/${p.channel_id}/threads`,
    snowflakes: ["channel_id"],
    body: (p) => ({ name: String(p.name || ""), type: Number(p.type) || 11 }),
  },
  add_role: {
    method: "PUT",
    path: (p) => `/guilds/${p.guild_id}/members/${p.user_id}/roles/${p.role_id}`,
    snowflakes: ["guild_id", "user_id", "role_id"],
  },
  remove_role: {
    method: "DELETE",
    path: (p) => `/guilds/${p.guild_id}/members/${p.user_id}/roles/${p.role_id}`,
    snowflakes: ["guild_id", "user_id", "role_id"],
  },
};

export function checkDiscordRequirements(registry?: ServiceRegistry): boolean {
  try { return !!resolveDiscordToken(registry); } catch { return false; }
}

/** 暴露给单元测试：执行单个 Discord REST action */
export async function executeDiscordAction(
  token: string,
  action: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!token) return { success: false, error: "Discord bot token 未配置（DISCORD_BOT_TOKEN 或 channels.json）" };
  const spec = SPECS[action as Action];
  if (!spec) return { success: false, error: `Unknown discord action: ${action}. Valid: ${ACTIONS.join(", ")}` };
  const values: Record<string, string> = {};
  for (const key of spec.snowflakes) {
    const value = params[key];
    if (!isSnowflake(value)) {
      return { success: false, error: `${key} must be a Discord snowflake (1–20 ASCII digits)` };
    }
    values[key] = value;
  }
  if (action === "create_thread" && !String(params.name || "").trim()) {
    return { success: false, error: "name is required for create_thread" };
  }
  const url = `${API_BASE}${spec.path(values)}${spec.query?.(params) ?? ""}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: spec.method,
      headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
      body: spec.body ? JSON.stringify(spec.body(params)) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    return { success: false, error: `Discord API 请求失败: ${err instanceof Error ? err.message : String(err)}` };
  }
  const raw = await response.text().catch(() => "");
  if (!response.ok) {
    const hint = response.status === 403
      ? "（Bot 缺少对应权限或 intent；4/5 月后 Member 相关接口需 GUILD_MEMBERS intent）"
      : "";
    return { success: false, error: `Discord API HTTP ${response.status}: ${raw.slice(0, 500)}${hint}` };
  }
  if (raw.length > MAX_BODY_CHARS) {
    return { success: false, error: `Discord API 响应过大（${raw.length} chars > ${MAX_BODY_CHARS}）` };
  }
  try {
    return { success: true, action, data: JSON.parse(raw) };
  } catch {
    return { success: true, action, data: raw.slice(0, 20000) };
  }
}

export function registerDiscordTools(
  executor: AgentModelExecutor,
  registry?: ServiceRegistry,
): void {
  const definition = {
    name: "discord",
    description:
      "Discord bot management (token-gated). Actions: list_guilds, server_info, list_channels, channel_info, list_roles, fetch_messages, list_pins, pin_message, unpin_message, delete_message, create_thread, add_role, remove_role. " +
      "IDs must be Discord snowflakes. Mutating actions require the bot to have the corresponding guild permissions.",
    parameters: {
      action: { type: "string", enum: [...ACTIONS], required: true, description: "Discord operation to perform." },
      guild_id: { type: "string", required: false, description: "Guild snowflake." },
      channel_id: { type: "string", required: false, description: "Channel snowflake." },
      message_id: { type: "string", required: false, description: "Message snowflake." },
      user_id: { type: "string", required: false, description: "User snowflake (add_role/remove_role)." },
      role_id: { type: "string", required: false, description: "Role snowflake (add_role/remove_role)." },
      limit: { type: "number", required: false, description: "fetch_messages limit (1–100, default 50)." },
      before: { type: "string", required: false, description: "fetch_messages: messages before this snowflake." },
      after: { type: "string", required: false, description: "fetch_messages: messages after this snowflake." },
      name: { type: "string", required: false, description: "Thread name (create_thread)." },
      type: { type: "number", required: false, description: "Thread type (create_thread, default 11 public thread)." },
    },
  };
  executor.registerTool(
    "discord",
    definition,
    async (params) => executeDiscordAction(resolveDiscordToken(registry), String(params.action || ""), params),
    () => checkDiscordRequirements(registry),
  );
}
