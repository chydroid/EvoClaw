/**
 * 看板任务协作 REST 路由 — 契约测试。
 *
 * 覆盖：review / request-changes / block / unblock / reopen / heartbeat /
 *       comments / attachments。路由与 kanban 工具共用 KanbanBoard。
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { KanbanBoard } from "@evoclaw/agent";
import { GatewayServer } from "./gateway-server";

function hasSqlite(): boolean {
  try {
    const Ctor = require("better-sqlite3") as { new (path: string): unknown };
    const probe = new Ctor(":memory:");
    (probe as { close?: () => void }).close?.();
    return true;
  } catch {
    return false;
  }
}

const itOrSkip = hasSqlite() ? it : it.skip;

describe("看板协作路由", () => {
  let registry: ServiceRegistry;
  let gateway: GatewayServer;
  let board: KanbanBoard;
  let base: string;
  let headers: Record<string, string>;
  let tmpDir: string;

  beforeEach(async () => {
    registry = new ServiceRegistry();
    board = new KanbanBoard(registry, new EventBus(), ":memory:");
    await board.init();
    await board.createBoard("b1");
    gateway = new GatewayServer(registry, new EventBus());
    gateway.configure({ port: 0, host: "127.0.0.1", enableWS: false, shutdownTimeoutMs: 2000 });
    await gateway.start();
    const address = (gateway as unknown as { server: { address(): { port: number } } }).server.address();
    base = `http://127.0.0.1:${address.port}`;
    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin" }),
    });
    const { token } = await login.json() as { token: string };
    headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  });

  afterEach(async () => {
    await gateway.stop();
    board.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  async function addReadyTask(title: string): Promise<string> {
    const task = await board.addTask("b1", { title, description: "" });
    await board.runDispatchCycle({ staleTimeoutMs: 60_000 });
    return task.id;
  }

  itOrSkip("review → request-changes → block → unblock → reopen 全链路", async () => {
    const id = await addReadyTask("rest-flow");
    await board.claimTask("a1", id);

    let res = await fetch(`${base}/api/kanban/tasks/${id}/review`, { method: "POST", headers });
    expect(res.status).toBe(200);
    expect((await res.json() as { status: string }).status).toBe("review");

    res = await fetch(`${base}/api/kanban/tasks/${id}/request-changes`, {
      method: "POST", headers,
      body: JSON.stringify({ assignTo: "a2", reason: "add tests" }),
    });
    expect(res.status).toBe(200);
    expect((await res.json() as { status: string; assignedAgent: string }).assignedAgent).toBe("a2");

    res = await fetch(`${base}/api/kanban/tasks/${id}/block`, {
      method: "POST", headers, body: JSON.stringify({ reason: "no creds" }),
    });
    expect((await res.json() as { status: string }).status).toBe("blocked");

    res = await fetch(`${base}/api/kanban/tasks/${id}/unblock`, { method: "POST", headers });
    expect((await res.json() as { status: string }).status).toBe("ready");

    await board.claimTask("a1", id);
    await board.completeTask(id, { ok: true });
    res = await fetch(`${base}/api/kanban/tasks/${id}/reopen`, { method: "POST", headers });
    expect(["pending", "ready"]).toContain((await res.json() as { status: string }).status);
  });

  itOrSkip("heartbeat 路由校验 agentId 并刷新租约", async () => {
    const id = await addReadyTask("hb");
    await board.claimTask("a1", id);
    let res = await fetch(`${base}/api/kanban/tasks/${id}/heartbeat`, {
      method: "POST", headers, body: JSON.stringify({ agentId: "a1" }),
    });
    expect(res.status).toBe(200);
    res = await fetch(`${base}/api/kanban/tasks/${id}/heartbeat`, {
      method: "POST", headers, body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  itOrSkip("评论与附件 REST 往返", async () => {
    const id = await addReadyTask("collab");
    let res = await fetch(`${base}/api/kanban/tasks/${id}/comments`, {
      method: "POST", headers, body: JSON.stringify({ body: "hello", author: "a1" }),
    });
    expect(res.status).toBe(200);
    res = await fetch(`${base}/api/kanban/tasks/${id}/comments`, { headers });
    const comments = await res.json() as { comments: Array<{ body: string }> };
    expect(comments.comments.map((c) => c.body)).toEqual(["hello"]);

    res = await fetch(`${base}/api/kanban/tasks/${id}/attachments`, {
      method: "POST", headers, body: JSON.stringify({ name: "log", url: "https://x/y" }),
    });
    expect(res.status).toBe(200);
    res = await fetch(`${base}/api/kanban/tasks/${id}/attachments`, { headers });
    const atts = await res.json() as { attachments: Array<{ url: string }> };
    expect(atts.attachments.map((a) => a.url)).toEqual(["https://x/y"]);
  });

  itOrSkip("非法流转返回错误而不是静默成功", async () => {
    const id = await addReadyTask("illegal");
    // ready 状态不能直接 review
    const res = await fetch(`${base}/api/kanban/tasks/${id}/review`, { method: "POST", headers });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});
