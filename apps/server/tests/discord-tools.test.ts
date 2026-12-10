/** A4：Discord 管理工具的 token 门控、snowflake 校验与 REST action 面。 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { executeDiscordAction, checkDiscordRequirements } from "../src/tools/discord-tools";

describe("discord 工具", () => {
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.DISCORD_BOT_TOKEN;

  beforeEach(() => {
    process.env.DISCORD_BOT_TOKEN = "test-bot-token";
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      status: 200, headers: { "content-type": "application/json" },
    })) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = originalToken;
  });

  it("checkFn：有 token 才暴露", () => {
    expect(checkDiscordRequirements()).toBe(true);
    delete process.env.DISCORD_BOT_TOKEN;
    expect(checkDiscordRequirements()).toBe(false);
  });

  it("无 token 时 handler 自检失败", async () => {
    delete process.env.DISCORD_BOT_TOKEN;
    const out = await executeDiscordAction("", "list_guilds", {});
    expect(out.success).toBe(false);
    expect(String(out.error)).toContain("token 未配置");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("list_guilds 走正确 REST 路径与 Bot 头", async () => {
    const out = await executeDiscordAction("tok", "list_guilds", {});
    expect(out.success).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://discord.com/api/v10/users/@me/guilds",
      expect.objectContaining({ method: "GET", headers: expect.objectContaining({ Authorization: "Bot tok" }) }),
    );
  });

  it("snowflake 严格校验：斜杠 / 全角 / 字母 / 超长都拒绝", async () => {
    for (const bad of ["../evil", "１２３", "abc", "1".repeat(21), "123\n"]) {
      const out = await executeDiscordAction("tok", "channel_info", { channel_id: bad });
      expect(out.success).toBe(false);
      expect(String(out.error)).toContain("snowflake");
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("add_role 路径按 guild/user/role 三段拼接", async () => {
    const out = await executeDiscordAction("tok", "add_role", {
      guild_id: "1", user_id: "2", role_id: "3",
    });
    expect(out.success).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://discord.com/api/v10/guilds/1/members/2/roles/3",
      expect.objectContaining({ method: "PUT" }),
    );
  });

  it("403 附带权限/intent 提示", async () => {
    globalThis.fetch = vi.fn(async () => new Response("Forbidden", { status: 403 })) as typeof fetch;
    const out = await executeDiscordAction("tok", "list_roles", { guild_id: "1" });
    expect(out.success).toBe(false);
    expect(String(out.error)).toContain("intent");
  });

  it("未知 action 明确报错", async () => {
    const out = await executeDiscordAction("tok", "drop_database", {});
    expect(out.success).toBe(false);
    expect(String(out.error)).toContain("Unknown discord action");
  });
});
