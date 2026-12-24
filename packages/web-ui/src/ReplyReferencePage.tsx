/**
 * ReplyReferencePage — Reply reference chain visualization.
 *
 * Browse message reply references, view reply chains as vertical timelines,
 * and explore conversation trees with hierarchical indentation.
 */

import React, { useState, useEffect, useCallback } from "react";
import {
  Card, Badge, PageHeader, Loading, ErrorBanner, EmptyState, Section,
  DataTable, TextInput, PrimaryButton, SecondaryButton, GhostButton, Modal, showToast,
} from "./shared";
import { replyRefApi, normalizeReplyChain } from "./api-client";
import type { ReplyRef } from "./api-client";
import { useTranslation } from "./i18n";

// ─── Styles ───────────────────────────────────────────────────────────────────

const s: Record<string, React.CSSProperties> = {
  container: { padding: "20px", height: "100%", overflow: "auto", background: "var(--bg-secondary)", width: "100%", boxSizing: "border-box" },
  filterBar: {
    display: "flex", gap: "10px", alignItems: "flex-end", flexWrap: "wrap",
    marginBottom: "16px", padding: "12px 16px", background: "var(--bg-card)",
    borderRadius: "8px", border: "1px solid var(--border)",
  },
  filterGroup: { display: "flex", flexDirection: "column", gap: "4px", flex: "1", minWidth: "160px" },
  filterLabel: { fontSize: "11px", fontWeight: 600, color: "var(--text-muted)", textTransform: "uppercase" as const },
  filterActions: { display: "flex", gap: "6px", alignItems: "flex-end" },
  timelineContainer: { padding: "16px 0" },
  timelineItem: { display: "flex", gap: "16px", position: "relative" as const, paddingBottom: "24px" },
  timelineLine: {
    position: "absolute" as const, left: "12px", top: "30px", bottom: 0,
    width: "2px", background: "var(--border)",
  },
  timelineDot: {
    width: "26px", height: "26px", borderRadius: "50%", flexShrink: 0,
    background: "var(--accent-bg)", border: "2px solid var(--accent)",
    display: "flex", alignItems: "center", justifyContent: "center",
    fontSize: "11px", fontWeight: 700, color: "var(--accent)", zIndex: 1,
  },
  timelineContent: {
    flex: 1, minWidth: 0, background: "var(--bg-card)", border: "1px solid var(--border)",
    borderRadius: "8px", padding: "14px 16px",
  },
  timelineAuthor: { fontSize: "13px", fontWeight: 600, color: "var(--text-primary)" },
  timelineText: { fontSize: "13px", color: "var(--text-secondary)", marginTop: "6px", lineHeight: 1.5, whiteSpace: "pre-wrap", wordBreak: "break-word" },
  timelineMeta: { fontSize: "11px", color: "var(--text-muted)", marginTop: "6px", display: "flex", gap: "12px" },
  treeContainer: { padding: "8px 0", fontFamily: "monospace" },
  treeNode: { padding: "6px 0" },
  treeLabel: { fontSize: "12px", color: "var(--text-secondary)" },
  treeId: { fontSize: "11px", color: "var(--text-muted)", marginLeft: "8px", fontFamily: "monospace" },
  treeAuthor: { fontWeight: 600, color: "var(--accent)" },
  treeContent: { color: "var(--text-primary)" },
  footer: { color: "var(--text-muted)", fontSize: "10px", textAlign: "center", marginTop: "16px" },
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

// ★ U20（2026-12-21 审计）：服务端 /api/reply-refs/:rootId/tree 返回
// { rootId, nodes: Record<messageId, ReplyNode>, depth, size }（gateway
// reply-reference.ts:313-340），节点自带 parentId/children，没有 edges，
// 节点也不是扁平列表的 ReplyRef 形状。原前端按 { nodes, edges } 消费，
// edges 恒 undefined 且节点字段全错位，根消息引用链列表恒空。
interface ReplyTreeNode {
  messageId: string;
  parentId: string | null;
  children: string[];
  depth: number;
  channel: string;
  peer?: string;
  timestamp: number;
}

interface ReplyTreeData {
  rootId: string;
  nodes: Record<string, ReplyTreeNode>;
  depth: number;
  size: number;
}

function truncate(text: string, maxLen = 80): string {
  if (!text) return "-";
  return text.length > maxLen ? text.slice(0, maxLen) + "..." : text;
}

function formatTs(ts: string, locale: string): string {
  if (!ts) return "-";
  return new Date(ts).toLocaleString(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit", month: "short", day: "numeric" });
}

// ─── Component ────────────────────────────────────────────────────────────────

export default function ReplyReferencePage() {
  const { t, lang } = useTranslation();
  const locale = lang === "zh" ? "zh-CN" : "en-US";
  const [refs, setRefs] = useState<ReplyRef[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>("");

  const [filterChannelId, setFilterChannelId] = useState("");
  const [filterRootId, setFilterRootId] = useState("");

  const [chainModal, setChainModal] = useState(false);
  const [chainData, setChainData] = useState<ReplyRef[]>([]);
  const [chainLoading, setChainLoading] = useState(false);

  const [treeModal, setTreeModal] = useState(false);
  // ★ U20：按服务端真实树结构（rootId/nodes/depth/size）保存
  const [treeData, setTreeData] = useState<ReplyTreeData | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);

  // ─── Data loading ─────────────────────────────────────────────────────────

  const loadRefs = useCallback(async () => {
    try {
      const data = await replyRefApi.list({
        channelId: filterChannelId || undefined,
        rootId: filterRootId || undefined,
      });
      setRefs(data.refs || []);
      setError("");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("reply_refs.load_fail"));
    } finally {
      setLoading(false);
    }
  }, [filterChannelId, filterRootId]);

  useEffect(() => {
    loadRefs();
    const interval = setInterval(loadRefs, 15000);
    return () => clearInterval(interval);
  }, [loadRefs]);

  // ─── Actions ──────────────────────────────────────────────────────────────

  const handleViewChain = useCallback(async (rootId: string) => {
    setChainModal(true);
    setChainLoading(true);
    setChainData([]);
    try {
      const data = await replyRefApi.getChain(rootId);
      setChainData(normalizeReplyChain(data.chain));
    } catch {
      showToast(t("reply_refs.load_chain_fail"), "error");
    } finally {
      setChainLoading(false);
    }
  }, []);

  const handleViewTree = useCallback(async (rootId: string) => {
    setTreeModal(true);
    setTreeLoading(true);
    setTreeData(null);
    try {
      const data = await replyRefApi.getTree(rootId);
      // ★ U20：api-client 的 getTree 返回类型仍按旧结构声明，实际响应为
      // 服务端真实树结构（见上方 ReplyTreeData 注释），此处按真实结构消费。
      setTreeData(data.tree as unknown as ReplyTreeData);
    } catch {
      showToast(t("reply_refs.load_tree_fail"), "error");
    } finally {
      setTreeLoading(false);
    }
  }, []);

  const handleFilter = useCallback(() => {
    setLoading(true);
    loadRefs();
  }, [loadRefs]);

  // ─── Tree rendering ──────────────────────────────────────────────────────

  // ★ U20：子节点关系直接取服务端节点自带的 children（无 edges 字段）
  function buildChildrenMap(nodes: Record<string, ReplyTreeNode>): Record<string, string[]> {
    const map: Record<string, string[]> = {};
    for (const [id, node] of Object.entries(nodes)) {
      if (node.children && node.children.length > 0) map[id] = node.children;
    }
    return map;
  }

  // ★ U20：根节点优先用服务端返回的 rootId，否则取无父节点的节点
  function findRootNodes(nodes: Record<string, ReplyTreeNode>, rootId?: string): string[] {
    const nodeIds = Object.keys(nodes);
    if (rootId && nodeIds.includes(rootId)) return [rootId];
    const childSet = new Set<string>();
    for (const node of Object.values(nodes)) {
      for (const child of node.children) childSet.add(child);
    }
    return nodeIds.filter((id) => nodes[id].parentId === null || !childSet.has(id));
  }

  function renderTreeNodes(
    nodeIds: string[],
    nodes: Record<string, ReplyTreeNode>,
    childrenMap: Record<string, string[]>,
    depth: number,
    locale: string,
  ): React.ReactNode[] {
    const results: React.ReactNode[] = [];
    for (const id of nodeIds) {
      const node = nodes[id];
      if (!node) continue;
      results.push(
        <div key={id} style={{ ...s.treeNode, paddingLeft: `${depth * 20}px` }}>
          <span style={s.treeLabel}>
            <span style={s.treeAuthor}>{node.peer || "-"}</span>
            <span style={s.treeId}>{node.messageId.slice(0, 8)}</span>
          </span>
          <div style={{ ...s.treeContent, marginTop: "2px" }}>
            [{node.channel}] {formatTs(node.timestamp ? new Date(node.timestamp).toISOString() : "", locale)}
          </div>
        </div>,
      );
      const children = childrenMap[id];
      if (children && children.length > 0) {
        results.push(...renderTreeNodes(children, nodes, childrenMap, depth + 1, locale));
      }
    }
    return results;
  }

  // ─── Render ───────────────────────────────────────────────────────────────

  if (loading && refs.length === 0) return <div style={s.container}><Loading text={t("app.loading")} /></div>;
  if (error && refs.length === 0) return <div style={s.container}><ErrorBanner message={error} onRetry={loadRefs} /></div>;

  return (
    <div style={s.container}>
      <PageHeader title={t("reply_refs.title")} subtitle={t("reply_refs.subtitle")} />

      <div style={s.filterBar}>
        <div style={s.filterGroup}>
          <span style={s.filterLabel}>{t("reply_refs.channel")}</span>
          <TextInput
            value={filterChannelId}
            onChange={setFilterChannelId}
            placeholder={t("reply_refs.filter_channel")}
          />
        </div>
        <div style={s.filterGroup}>
          <span style={s.filterLabel}>{t("reply_refs.root_id")}</span>
          <TextInput
            value={filterRootId}
            onChange={setFilterRootId}
            placeholder={t("reply_refs.root_id_placeholder")}
          />
        </div>
        <div style={s.filterActions}>
          <PrimaryButton small onClick={handleFilter}>{t("reply_refs.apply")}</PrimaryButton>
          <GhostButton small onClick={() => { setFilterChannelId(""); setFilterRootId(""); }}>{t("reply_refs.clear")}</GhostButton>
        </div>
      </div>

      <Card>
        {refs.length === 0 ? (
          <EmptyState title={t("reply_refs.no_refs")} description={t("reply_refs.no_match")} />
        ) : (
          <DataTable
            columns={[
              { key: "id", label: t("reply_refs.id"), width: "90px", render: (r: ReplyRef) => (
                <span style={{ fontFamily: "monospace", fontSize: "11px", color: "var(--text-muted)" }}>
                  {r.id.slice(0, 8)}...
                </span>
              )},
              { key: "author", label: t("reply_refs.author"), render: (r: ReplyRef) => (
                <span style={{ fontWeight: 500 }}>{r.author || "-"}</span>
              )},
              { key: "content", label: t("reply_refs.content"), render: (r: ReplyRef) => (
                <span style={{ fontSize: "12px", color: "var(--text-secondary)", maxWidth: "300px", display: "inline-block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {truncate(r.content, 60)}
                </span>
              )},
              { key: "channelId", label: t("reply_refs.channel"), render: (r: ReplyRef) => (
                <span style={{ fontFamily: "monospace", fontSize: "11px" }}>{r.channelId || "-"}</span>
              )},
              { key: "timestamp", label: t("reply_refs.timestamp"), render: (r: ReplyRef) => (
                <span style={{ fontSize: "12px" }}>{formatTs(r.timestamp, locale)}</span>
              )},
              {
                key: "actions", label: t("reply_refs.actions"), render: (r: ReplyRef) => (
                  <div style={{ display: "flex", gap: "4px" }}>
                    <GhostButton small onClick={() => handleViewChain(r.rootId)}>
                      {t("reply_refs.chain_view")}
                    </GhostButton>
                    <GhostButton small onClick={() => handleViewTree(r.rootId)}>
                      {t("reply_refs.tree_view")}
                    </GhostButton>
                  </div>
                ),
              },
            ]}
            data={refs}
            keyFn={(r, i) => r.id || String(i)}
            emptyText={t("reply_refs.no_refs")}
          />
        )}
      </Card>

      {chainModal && (
        <Modal
          title={t("reply_refs.reply_chain")}
          onClose={() => setChainModal(false)}
          width={680}
        >
          {chainLoading ? (
            <Loading text={t("app.loading")} />
          ) : chainData.length === 0 ? (
            <EmptyState title={t("reply_refs.empty_chain")} description={t("reply_refs.empty_chain_desc")} />
          ) : (
            <div style={s.timelineContainer}>
              {chainData.map((ref, idx) => (
                <div key={ref.id} style={s.timelineItem}>
                  {idx < chainData.length - 1 && <div style={s.timelineLine} />}
                  <div style={s.timelineDot}>{idx + 1}</div>
                  <div style={s.timelineContent}>
                    <div style={s.timelineAuthor}>{ref.author || t("reply_refs.unknown")}</div>
                    <div style={s.timelineText}>{ref.content}</div>
                    <div style={s.timelineMeta}>
                      <span>ID: {(ref.id || "").slice(0, 12) || "—"}...</span>
                      <span>{formatTs(ref.timestamp, locale)}</span>
                      {ref.channelId && <span>{t("reply_refs.channel_label")} {ref.channelId}</span>}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Modal>
      )}

      {treeModal && (
        <Modal
          title={t("reply_refs.conversation_tree")}
          onClose={() => setTreeModal(false)}
          width={720}
        >
          {treeLoading ? (
            <Loading text={t("app.loading")} />
          ) : !treeData || Object.keys(treeData.nodes).length === 0 ? (
            <EmptyState title={t("reply_refs.empty_tree")} description={t("reply_refs.empty_tree_desc")} />
          ) : (
            <div style={s.treeContainer}>
              {(() => {
                // ★ U20：按服务端真实树结构消费——children 来自节点自身，
                // 根节点优先取 tree.rootId
                const childrenMap = buildChildrenMap(treeData.nodes);
                const roots = findRootNodes(treeData.nodes, treeData.rootId);
                const allIds = Object.keys(treeData.nodes);
                if (roots.length === 0 && allIds.length > 0) {
                  return renderTreeNodes(allIds, treeData.nodes, childrenMap, 0, locale);
                }
                return renderTreeNodes(roots, treeData.nodes, childrenMap, 0, locale);
              })()}
            </div>
          )}
        </Modal>
      )}

      <div style={s.footer}>
        {t("reply_refs.auto_refresh")} &middot; {t("reply_refs.ref_count").replace("{0}", String(refs.length))}
      </div>
    </div>
  );
}
