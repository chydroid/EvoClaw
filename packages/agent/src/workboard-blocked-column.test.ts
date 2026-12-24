/**
 * ★ 审计 2026-12-24：看板 blocked 列 + updateTask 改状态。
 *
 * - blockTask() 把任务置为 "blocked"，旧 DEFAULT_COLUMNS 无该状态 → 阻塞任务
 *   从看板所有列消失（getBoardView 只按 taskStatuses 归列）。
 * - 网关改状态路由曾调用不存在的 updateTaskStatus（可选链吞错恒 404）；
 *   真实入口是 updateTask(id, { status })。
 */
import { describe, it, expect } from "vitest";
import { Workboard, DEFAULT_COLUMNS } from "./workboard";

function makeTask(board: Workboard, title: string) {
  return board.createTask({
    title,
    description: "",
    status: "todo",
    priority: "normal",
    tags: [],
    dependencies: [],
    assignee: undefined,
  } as Parameters<Workboard["createTask"]>[0]);
}

describe("Workboard 默认列覆盖全部任务状态", () => {
  it("DEFAULT_COLUMNS 承接 BoardTask 的每个状态（含 blocked）", () => {
    const statuses = new Set(DEFAULT_COLUMNS.flatMap((c) => c.taskStatuses));
    for (const s of ["backlog", "todo", "in_progress", "review", "done", "blocked"]) {
      expect(statuses.has(s as never)).toBe(true);
    }
  });

  it("blockTask 后任务仍出现在看板（Blocked 列），不会消失", () => {
    const board = new Workboard();
    const t = makeTask(board, "dep-blocked");
    board.blockTask(t.id, "waiting upstream");
    const view = board.getBoardView();
    const all = Object.values(view).flat();
    expect(all.some((x) => x.id === t.id)).toBe(true);
    expect(view.blocked.some((x) => x.id === t.id)).toBe(true);
    expect(view.todo.some((x) => x.id === t.id)).toBe(false);
  });

  it("updateTask(id, { status }) 改状态（网关路由的真实入口）", () => {
    const board = new Workboard();
    const t = makeTask(board, "move");
    const updated = board.updateTask(t.id, { status: "in_progress" });
    expect(updated?.status).toBe("in_progress");
    expect(board.getBoardView().in_progress.some((x) => x.id === t.id)).toBe(true);
    expect(board.updateTask("nope", { status: "done" })).toBeNull();
  });
});
