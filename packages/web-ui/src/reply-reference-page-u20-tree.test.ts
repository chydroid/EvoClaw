/**
 * U20（2026-12-21 审计）：ReplyReferencePage 根消息引用链列表恒空。
 *
 * 根因：服务端 /api/reply-refs/:rootId/tree（protocol-adapter.ts:8317-8329）
 * 返回 { rootId, nodes: Record<messageId, ReplyNode>, depth, size }
 *（reply-reference.ts:313-340），节点自带 parentId/children，**没有 edges**，
 * 节点也不是扁平列表的 ReplyRef 形状。原前端按 { nodes, edges } 消费：
 * edges 恒 undefined（buildChildrenMap 迭代即异常），节点 author/id/content
 * 字段全错位 → 根消息引用链列表恒空。
 * 修复：新增 ReplyTreeNode/ReplyTreeData 类型对齐服务端真实结构；
 * children 直接取节点自带 children；根节点优先取 tree.rootId；渲染改用
 * messageId/peer/channel/timestamp。
 * 本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

describe("ReplyReferencePage 引用链树结构（U20 回归）", () => {
  it("树数据类型对齐服务端真实结构（rootId/nodes/depth/size，无 edges）", () => {
    const src = readSrc("ReplyReferencePage.tsx");
    const start = src.indexOf("interface ReplyTreeData");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("}", start) + 1;
    const block = src.slice(start, end);
    expect(block).toContain("rootId: string;");
    expect(block).toContain("nodes: Record<string, ReplyTreeNode>;");
    expect(block).toContain("depth: number;");
    expect(block).toContain("size: number;");
    // 服务端从不返回 edges——类型里不得残留
    expect(block).not.toContain("edges");
  });

  it("ReplyTreeNode 对齐服务端 ReplyNode 字段（messageId/parentId/children/channel/peer/timestamp）", () => {
    const src = readSrc("ReplyReferencePage.tsx");
    const start = src.indexOf("interface ReplyTreeNode");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("}", start) + 1;
    const block = src.slice(start, end);
    for (const f of ["messageId: string;", "parentId: string | null;", "children: string[];", "depth: number;", "channel: string;", "peer?: string;", "timestamp: number;"]) {
      expect(block, `ReplyTreeNode 缺字段 ${f}`).toContain(f);
    }
  });

  it("buildChildrenMap 从节点自带 children 构建子关系（不再消费 edges）", () => {
    const src = readSrc("ReplyReferencePage.tsx");
    const start = src.indexOf("★ U20：子节点关系直接取服务端节点自带的 children");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("}", src.indexOf("return map;", start)) + 1;
    const block = src.slice(start, end);
    expect(block).toContain("node.children");
    // 函数体不得再迭代 edges（注释中的「无 edges 字段」字样除外）
    expect(block).not.toContain("for (const e of edges)");
    expect(block).not.toContain("e.from");
    expect(block).not.toContain("e.to");
    expect(block).toContain("★ U20");
  });

  it("findRootNodes 按 rootId/parentId 定位根节点（不再依赖 edges）", () => {
    const src = readSrc("ReplyReferencePage.tsx");
    const start = src.indexOf("function findRootNodes");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("}", src.indexOf("return nodeIds.filter", start)) + 1;
    const block = src.slice(start, end);
    expect(block).toContain("rootId");
    expect(block).toContain("parentId === null");
    expect(block).not.toContain("edges");
  });

  it("树渲染使用节点真实字段（messageId/peer/channel/timestamp）", () => {
    const src = readSrc("ReplyReferencePage.tsx");
    const start = src.indexOf("function renderTreeNodes");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("// ─── Render", start);
    const block = src.slice(start, end);
    expect(block).toContain("node.messageId.slice(0, 8)");
    expect(block).toContain("node.peer");
    expect(block).toContain("node.channel");
    expect(block).toContain("node.timestamp");
    // 旧的错位字段不得残留
    expect(block).not.toContain("node.author");
    expect(block).not.toContain("node.content");
  });

  it("弹窗渲染消费真实树结构（无 treeData.edges，根节点走 findRootNodes）", () => {
    const src = readSrc("ReplyReferencePage.tsx");
    const treeModalStart = src.indexOf("conversation_tree");
    expect(treeModalStart).toBeGreaterThan(-1);
    const region = src.slice(treeModalStart, src.indexOf("</Modal>", treeModalStart));
    expect(region).toContain("buildChildrenMap(treeData.nodes)");
    expect(region).toContain("findRootNodes(treeData.nodes, treeData.rootId)");
    expect(region).toContain("renderTreeNodes(roots, treeData.nodes, childrenMap, 0, locale)");
    // 服务端无 edges——渲染区不得再引用
    expect(region).not.toContain("treeData.edges");
    expect(region).not.toContain("findRootEdges");
  });

  it("getTree 响应按服务端真实结构保存（含 U20 审计标记）", () => {
    const src = readSrc("ReplyReferencePage.tsx");
    const start = src.indexOf("replyRefApi.getTree(rootId)");
    expect(start).toBeGreaterThan(-1);
    const block = src.slice(start, src.indexOf("setTreeLoading(false);", start));
    expect(block).toContain("setTreeData(data.tree as unknown as ReplyTreeData)");
    expect(block).toContain("★ U20");
  });
});
