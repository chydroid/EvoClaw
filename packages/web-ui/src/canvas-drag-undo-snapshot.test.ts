/**
 * U2（2026-12-21 审计）：Canvas 拖拽结束永远不记撤销快照。
 *
 * 根因：handleMouseUp 是 [] 依赖的 stale closure，调用的 pushUndoSnapshot
 * 捕获的是首渲染的 snapshot（异步拉取前为 null）→ `if (!snapshot) return`
 * 静默 no-op，拖拽的基线永远不入撤销栈，撤销跳回更早的状态。
 * 修复：拖拽开始时把拖拽前基线捕获进 dragStartEntryRef，拖拽结束时经
 * 稳定的 commitUndoEntry 入栈。本测试以源码级断言钉住该协议，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("CanvasGraphPage 拖拽撤销快照（U2 回归）", () => {
  it("拖拽开始时捕获拖拽前基线到 dragStartEntryRef", () => {
    const src = readSrc("CanvasGraphPage.tsx");
    expect(src).toContain("dragStartEntryRef.current = {");
    expect(src).toContain("positions: new Map(nodePositions),");
    // 基线捕获发生在 handleNodeMouseDown（拖拽开始）
    const mouseDownIdx = src.indexOf("const handleNodeMouseDown");
    const captureIdx = src.indexOf("dragStartEntryRef.current = {");
    expect(captureIdx).toBeGreaterThan(mouseDownIdx);
  });

  it("拖拽结束时经 commitUndoEntry 入栈捕获的基线，而非 stale pushUndoSnapshot", () => {
    const src = readSrc("CanvasGraphPage.tsx");
    // mouseup 的拖拽分支消费基线入栈
    expect(src).toContain("const entry = dragStartEntryRef.current;");
    expect(src).toContain("commitUndoEntry(entry);");
    // 入栈后清空 ref，避免重复消费
    expect(src).toContain("dragStartEntryRef.current = null;");
    // mouseup 拖拽分支内不得再直接调用 pushUndoSnapshot（stale no-op 根源）
    const mouseUpStart = src.indexOf("const handleMouseUp");
    const dragBranchEnd = src.indexOf("if (dragFrameRef.current)", mouseUpStart);
    const mouseUpDragBranch = src.slice(mouseUpStart, dragBranchEnd + 200);
    expect(mouseUpDragBranch).not.toContain("pushUndoSnapshot()");
  });

  it("commitUndoEntry 为空依赖稳定引用，栈账务与其分离", () => {
    const src = readSrc("CanvasGraphPage.tsx");
    // 按花括号配对截取 useCallback 完整块（回调体内含 `)`，不能用 [^)]* 正则）
    const start = src.indexOf("const commitUndoEntry = useCallback(");
    expect(start).toBeGreaterThan(-1);
    const open = src.indexOf("{", start);
    let depth = 0;
    let end = -1;
    for (let i = open; i < src.length; i++) {
      if (src[i] === "{") depth++;
      else if (src[i] === "}") {
        depth--;
        if (depth === 0) { end = i; break; }
      }
    }
    expect(end).toBeGreaterThan(open);
    const block = src.slice(start, end + 1);
    // 末尾紧接空依赖数组 → 稳定引用
    expect(src.slice(end + 1, end + 7)).toBe(", []);");
    expect(block).toContain("undoStackRef.current.push(entry)");
    expect(block).toContain("setUndoCount(undoStackRef.current.length)");
    expect(block).toContain("redoStackRef.current = []");
    expect(block).toContain("setRedoCount(0)");
    // pushUndoSnapshot 复用 commitUndoEntry 做账务
    expect(src).toContain("commitUndoEntry({");
  });
});
