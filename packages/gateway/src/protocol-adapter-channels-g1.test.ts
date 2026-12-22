/**
 * G1 回归测试：GET /api/config/channels 敏感字段掩码 + 端点鉴权（2026-12-21 审计修复）。
 *
 * 根因背景：CHANNEL_SECRET_FIELDS 此前仅覆盖 4 个字段，各适配器实际密钥字段
 * （telegram/discord/slack botToken、telegram secretToken、wechat corpSecret/botKey、
 * dingtalk aesKey、matrix password 等）明文回传，且端点在免鉴权白名单中 →
 * 任何能访问服务端口者无需凭据即可读取全部通道明文密钥。
 *
 * 修复：敏感字段清单扩展至全部适配器密钥字段，GET 一律掩码回传（配置了返回
 * "****"），端点移出免鉴权白名单（前端同源请求自动携带 web_ui_token cookie）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import type { Server } from "http";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ProtocolAdapter } from "./protocol-adapter";
import { AuthProvider } from "./auth-provider";
import type { Request, Response, NextFunction } from "express";

/** 启动挂载了 mountREST 的 express 服务，返回 base URL 与关闭句柄 */
async function startAdapterApp(adapter: ProtocolAdapter): Promise<{ base: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  adapter.mountREST(app);
  const server: Server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("G1 — /api/config/channels 敏感字段掩码（2026-12-21 审计修复）", () => {
  let adapter: ProtocolAdapter;
  let base: string;
  let close: () => Promise<void>;

  beforeEach(async () => {
    const registry = new ServiceRegistry();
    const eventBus = new EventBus();
    adapter = new ProtocolAdapter(registry, eventBus);
    // 注入测试通道数据：含白名单字段与各适配器密钥字段，值均为 ${VAR} 引用形态
    (adapter as unknown as { savedChannels: Record<string, unknown>[] }).savedChannels = [
      {
        id: "telegram",
        type: "telegram",
        enabled: true,
        appId: "${CHANNEL_TELEGRAM_APPID}",
        appSecret: "${CHANNEL_TELEGRAM_APPSECRET}",
        botToken: "${CHANNEL_TELEGRAM_BOTTOKEN}",
        secretToken: "${CHANNEL_TELEGRAM_SECRETTOKEN}",
      },
      {
        id: "wecom",
        type: "wecom",
        enabled: false,
        appId: "${CHANNEL_WECOM_APPID}",
        appSecret: "${CHANNEL_WECOM_APPSECRET}",
        corpSecret: "${CHANNEL_WECOM_CORPSECRET}",
        botKey: "${CHANNEL_WECOM_BOTKEY}",
      },
    ];
    // ★ 2026-12-22 审计修复：has* 判定改为「解析结果确为实际值才算已配置」——
    // 引用了但 .env 未设置的字段不再是「已配置」。测试须设置 .env 变量，
    // 否则引用无法解析、字段不被掩码。
    const envSecrets = (adapter as unknown as { envSecrets: { set(k: string, v: string): void } }).envSecrets;
    for (const v of [
      "CHANNEL_TELEGRAM_APPID", "CHANNEL_TELEGRAM_APPSECRET",
      "CHANNEL_TELEGRAM_BOTTOKEN", "CHANNEL_TELEGRAM_SECRETTOKEN",
      "CHANNEL_WECOM_APPID", "CHANNEL_WECOM_APPSECRET",
      "CHANNEL_WECOM_CORPSECRET", "CHANNEL_WECOM_BOTKEY",
    ]) {
      envSecrets.set(v, `secret-${v}`);
    }
    ({ base, close } = await startAdapterApp(adapter));
  });

  afterEach(async () => {
    await close();
  });

  it("GET 响应中所有敏感字段一律掩码，不回传明文/引用值", async () => {
    const res = await fetch(`${base}/api/config/channels`);
    expect(res.status).toBe(200);
    const data = await res.json() as { channels: Record<string, unknown>[] };
    const telegram = data.channels.find((c) => c.id === "telegram")!;
    // 白名单字段与扩展字段都必须掩码
    expect(telegram.appId).toBe("****");
    expect(telegram.appSecret).toBe("****");
    expect(telegram.botToken).toBe("****");
    expect(telegram.secretToken).toBe("****");
    const wecom = data.channels.find((c) => c.id === "wecom")!;
    expect(wecom.corpSecret).toBe("****");
    expect(wecom.botKey).toBe("****");
    // 响应体中不得出现任何 ${VAR} 引用或明文痕迹
    const raw = JSON.stringify(data);
    expect(raw).not.toContain("${CHANNEL_");
  });

  it("has* 标志正确反映字段已配置", async () => {
    const res = await fetch(`${base}/api/config/channels`);
    const data = await res.json() as { channels: Record<string, unknown>[] };
    const telegram = data.channels.find((c) => c.id === "telegram")!;
    expect(telegram.hasBotToken).toBe(true);
    expect(telegram.hasSecretToken).toBe(true);
    const wecom = data.channels.find((c) => c.id === "wecom")!;
    expect(wecom.hasCorpSecret).toBe(true);
    expect(wecom.hasBotKey).toBe(true);
  });

  it("未配置的敏感字段保持原值（空串），不误标掩码", async () => {
    (adapter as unknown as { savedChannels: Record<string, unknown>[] }).savedChannels = [
      { id: "slack", type: "slack", enabled: false, botToken: "" },
    ];
    const res = await fetch(`${base}/api/config/channels`);
    const data = await res.json() as { channels: Record<string, unknown>[] };
    const slack = data.channels.find((c) => c.id === "slack")!;
    expect(slack.botToken).toBe("");
    expect(slack.hasBotToken).toBe(false);
  });

  it("引用了但环境变量未设置的字段不报「已配置」（2026-12-22 审计修复）", async () => {
    (adapter as unknown as { savedChannels: Record<string, unknown>[] }).savedChannels = [
      { id: "telegram", type: "telegram", enabled: true, botToken: "${CHANNEL_TELEGRAM_UNSETTOKEN}" },
    ];
    // 不设置 CHANNEL_TELEGRAM_UNSETTOKEN：resolve 回落为引用本身，不得判已配置
    const res = await fetch(`${base}/api/config/channels`);
    const data = await res.json() as { channels: Record<string, unknown>[] };
    const telegram = data.channels.find((c) => c.id === "telegram")!;
    expect(telegram.hasBotToken).toBe(false);
    expect(telegram.botToken).toBe("${CHANNEL_TELEGRAM_UNSETTOKEN}");
  });
});

describe("G1 — /api/config/channels 移出免鉴权白名单（2026-12-21 审计修复）", () => {
  const jwtSecret = "test-jwt-secret-for-testing";
  const webUiToken = "test-web-ui-token-0123456789";

  function mockResponse(): Response {
    const res: Partial<Response> = {};
    res.status = vi.fn().mockReturnValue(res);
    res.json = vi.fn().mockReturnValue(res);
    return res as Response;
  }

  it("无凭据请求 /api/config/channels 被鉴权中间件拒绝（401）", async () => {
    vi.stubEnv("WEB_UI_TOKEN", webUiToken);
    const registry = new ServiceRegistry();
    const auth = new AuthProvider(jwtSecret, registry);
    const req = { path: "/api/config/channels", headers: {}, query: {} } as Request;
    const res = mockResponse();
    const next = vi.fn() as unknown as NextFunction;

    await auth.authenticate(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    vi.unstubAllEnvs();
  });

  it("带有效 web_ui_token cookie 的请求放行", async () => {
    vi.stubEnv("WEB_UI_TOKEN", webUiToken);
    const registry = new ServiceRegistry();
    const auth = new AuthProvider(jwtSecret, registry);
    const req = {
      path: "/api/config/channels",
      headers: { cookie: `web_ui_token=${webUiToken}` },
      query: {},
    } as Request;
    const res = mockResponse();
    const next = vi.fn() as unknown as NextFunction;

    await auth.authenticate(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(401);
    vi.unstubAllEnvs();
  });
});
