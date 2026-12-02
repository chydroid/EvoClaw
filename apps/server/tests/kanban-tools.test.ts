/**
 * kanban 复合工具 — 新增 action 契约测试。
 *
 * 覆盖：request_review / request_changes / block_task / unblock_task /
 *       reopen_task / heartbeat / comment / list_comments / attach / list_attachments
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { KanbanBoard } from "@evoclaw/agent";
import { registerKanbanTools } from "../src/tools/kanban-tools";

function loadDatabaseCtor(): boolean {
  try {
    const Ctor = require("better-sqlite3") as { new (path: string): unknown };
    const probe = new Ctor(":memory:");
    (probe as { close?: () => void }).close?.();
    return true;
  } catch {
    return false;
  }
}

const HAS_SQLITE = loadDatabaseCtor();
const itOrSkip = HAS_SQLITE ? it : it.skip;

interface Registered {
  name: string;
  definition: { name: string; description: string; parameters: Record<string, unknown> };
  handler: (params: Record<string, unknown>) => Promise<unknown>;
}

describe("kanban 工具 — 扩展 action", () => {
  let board: KanbanBoard;
  let tool: Registered;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "kanban-tool-"));
    board = new KanbanBoard(new ServiceRegistry(), new EventBus(), join(tmpDir, "kanban.db"));
    await board.init();
    await board.createBoard("b1");
    const registered: Registered[] = [];
    const executor = {
      registerTool(name: string, definition: Registered["definition"], handler: Registered["handler"]) {
        registered.push({ name, definition, handler });
      },
    };
    registerKanbanTools({ executor: executor as never, kanbanBoard: board });
    tool = registered.find((r) => r.name === "kanban")!;
  });

  afterEach(() => {
    board.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function addReadyTask(title: string): Promise<string> {
    const added = (await tool.handler({ action: "add_task", boardId: "b1", title })) as {
      task: { id: string };
    };
    await board.runDispatchCycle({ staleTimeoutMs: 60_000 });
    return added.task.id;
  }

  it("schema 暴露扩展 action 与参数", () => {
    const params = tool.definition.parameters as { properties: Record<string, Record<string, unknown>> };
    const actions = params.action.enum as string[];
    for (const a of [
      "request_review", "request_changes", "block_task", "unblock_task", "reopen_task",
      "heartbeat", "comment", "list_comments", "attach", "list_attachments",
    ]) {
      expect(actions).toContain(a);
    }
    expect(params.reason).toBeDefined();
    expect(params.body).toBeDefined();
    expect(params.url).toBeDefined();
  });

  itOrSkip("review 流转 + 评论 + 附件全链路", async () => {
    const taskId = await addReadyTask("flow");
    await tool.handler({ action: "claim_task", taskId, agentId: "a1" });

    const review = (await tool.handler({ action: "request_review", taskId }));
    expect(review.success).toBe(true);
    expect(review.task.status).toBe("review");

    const changes = (await tool.handler({ action: "request_changes", taskId, assignTo: "a2", reason: "redo" }));
    expect(changes.task.status).toBe("in_progress");
    expect(changes.task.assignedAgent).toBe("a2");

    const comment = (await tool.handler({ action: "comment", taskId, body: "looks good" }));
    expect(comment.success).toBe(true);
    const listed = (await tool.handler({ action: "list_comments", taskId }));
    expect(listed.count).toBeGreaterThanOrEqual(2); // request_changes 也留了一条

    const attached = (await tool.handler({ action: "attach", taskId, name: "log", url: "https://x/y.log" }));
    expect(attached.attachment.url).toBe("https://x/y.log");
    const atts = (await tool.handler({ action: "list_attachments", taskId }));
    expect(atts.count).toBe(1);
  });

  itOrSkip("block / unblock / reopen / heartbeat 经工具路由", async () => {
    const taskId = await addReadyTask("state");
    const blocked = (await tool.handler({ action: "block_task", taskId, reason: "no creds" }));
    expect(blocked.task.status).toBe("blocked");
    const unblocked = (await tool.handler({ action: "unblock_task", taskId }));
    expect(unblocked.task.status).toBe("ready");

    await tool.handler({ action: "claim_task", taskId, agentId: "a1" });
    const hb = (await tool.handler({ action: "heartbeat", taskId, agentId: "a1" }));
    expect(hb.success).toBe(true);
    const hbBad = (await tool.handler({ action: "heartbeat", taskId, agentId: "a2" }));
    expect(hbBad.success).toBe(false);

    await tool.handler({ action: "complete_task", taskId, result: { ok: true } });
    const reopened = (await tool.handler({ action: "reopen_task", taskId }));
    expect(["pending", "ready"]).toContain(reopened.task.status);
  });

  itOrSkip("缺参数时给出明确错误", async () => {
    const noTask = (await tool.handler({ action: "request_review" }));
    expect(noTask.success).toBe(false);
    expect(noTask.error).toContain("taskId");
    const noBody = (await tool.handler({ action: "comment", taskId: "whatever" }));
    expect(noBody.success).toBe(false);
    expect(noBody.error).toContain("body");
  });
});
