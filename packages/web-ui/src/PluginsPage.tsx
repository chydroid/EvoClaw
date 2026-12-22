/**
 * PluginsPage — Plugin management interface.
 *
 * Shows registered plugins, their hooks, status, and allows
 * install / uninstall / enable / disable operations.
 */

import React, { useState, useEffect, useCallback, useRef } from "react";
import type { CSSProperties } from "react";
import { useTranslation } from "./i18n";

// ─── Types ────────────────────────────────────────────────────────────────────

interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  author?: string;
  status: "active" | "disabled" | "error";
  error?: string;
  hookCount: number;
  hooks: Array<{ type: string; priority: string }>;
  installedAt: string;
  i18n?: {
    description_zh?: string;
    translatedAt?: string;
  };
}

interface AvailablePlugin {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  installed: boolean;
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const containerStyle: CSSProperties = {
  padding: "20px",
  color: "var(--text-primary, #c9d1d9)",
};

const headerStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  marginBottom: "20px",
};

const titleStyle: CSSProperties = {
  fontSize: "20px",
  fontWeight: 700,
  color: "var(--text-primary, #c9d1d9)",
};

const searchInputStyle: CSSProperties = {
  padding: "8px 14px",
  borderRadius: "6px",
  border: "1px solid var(--border, #30363d)",
  background: "var(--bg-secondary, #161b22)",
  color: "var(--text-primary, #c9d1d9)",
  fontSize: "13px",
  width: "240px",
  outline: "none",
};

const tabBarStyle: CSSProperties = {
  display: "flex",
  gap: "2px",
  marginBottom: "20px",
  borderBottom: "1px solid var(--border, #30363d)",
};

const tabStyle = (active: boolean): CSSProperties => ({
  padding: "8px 16px",
  border: "none",
  borderBottom: active ? "2px solid var(--accent, #58a6ff)" : "2px solid transparent",
  background: "none",
  color: active ? "var(--accent, #58a6ff)" : "var(--text-secondary, #8b949e)",
  cursor: "pointer",
  fontSize: "13px",
  fontWeight: active ? 600 : 400,
});

const cardGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(340px, 1fr))",
  gap: "12px",
};

const pluginCardStyle: CSSProperties = {
  padding: "16px",
  borderRadius: "8px",
  border: "1px solid var(--border, #30363d)",
  background: "var(--bg-secondary, #161b22)",
};

const pluginHeaderStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "flex-start",
};

const statusBadgeStyle = (status: string): CSSProperties => ({
  display: "inline-flex",
  alignItems: "center",
  gap: "4px",
  padding: "2px 8px",
  borderRadius: "10px",
  fontSize: "11px",
  fontWeight: 600,
  background: status === "active" ? "rgba(46,160,67,0.15)" : status === "error" ? "rgba(248,81,73,0.15)" : "rgba(139,148,158,0.15)",
  color: status === "active" ? "#3fb950" : status === "error" ? "#f85149" : "#8b949e",
});

const hookChipStyle: CSSProperties = {
  display: "inline-block",
  padding: "2px 8px",
  borderRadius: "4px",
  fontSize: "11px",
  background: "rgba(88,166,255,0.1)",
  color: "var(--accent, #58a6ff)",
  marginRight: "4px",
  marginBottom: "4px",
  fontFamily: "monospace",
};

const actionBtnStyle = (variant: "primary" | "danger" | "default"): CSSProperties => ({
  padding: "4px 12px",
  borderRadius: "4px",
  border: "1px solid",
  borderColor: variant === "danger" ? "#f85149" : variant === "primary" ? "var(--accent, #58a6ff)" : "var(--border, #30363d)",
  background: variant === "danger" ? "rgba(248,81,73,0.1)" : variant === "primary" ? "var(--accent, #58a6ff)" : "transparent",
  color: variant === "primary" ? "#fff" : "var(--text-primary, #c9d1d9)",
  cursor: "pointer",
  fontSize: "12px",
  fontWeight: 500,
});

const installFormStyle: CSSProperties = {
  display: "flex",
  gap: "8px",
  marginBottom: "16px",
  alignItems: "center",
};

const installInputStyle: CSSProperties = {
  flex: 1,
  padding: "8px 14px",
  borderRadius: "6px",
  border: "1px solid var(--border, #30363d)",
  background: "var(--bg-secondary, #161b22)",
  color: "var(--text-primary, #c9d1d9)",
  fontSize: "13px",
  outline: "none",
};

const statsRowStyle: CSSProperties = {
  display: "flex",
  gap: "16px",
  marginBottom: "20px",
};

const statCardStyle: CSSProperties = {
  flex: 1,
  padding: "16px",
  borderRadius: "8px",
  border: "1px solid var(--border, #30363d)",
  background: "var(--bg-secondary, #161b22)",
  textAlign: "center",
};

// ─── Available Plugins are fetched from /api/plugins/available ─────────────

// ─── Component ────────────────────────────────────────────────────────────────

export function PluginsPage() {
  const { t, lang } = useTranslation();
  const [activeTab, setActiveTab] = useState<"installed" | "available">("installed");
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [availablePlugins, setAvailablePlugins] = useState<AvailablePlugin[]>([]);
  const [search, setSearch] = useState("");
  const [installId, setInstallId] = useState("");
  const [showInstall, setShowInstall] = useState(false);
  const [message, setMessage] = useState("");
  const [messageKind, setMessageKind] = useState<"success" | "error">("success");
  const messageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showMessage = (text: string, kind: "success" | "error" = "success") => {
    setMessage(text);
    setMessageKind(kind);
  };
  const scheduleClearMessage = () => {
    if (messageTimerRef.current) clearTimeout(messageTimerRef.current);
    messageTimerRef.current = setTimeout(() => { setMessage(""); }, 3000);
  };
  useEffect(() => { return () => { if (messageTimerRef.current) clearTimeout(messageTimerRef.current); }; }, []);

  const loadPlugins = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await fetch("/api/plugins", { signal });
      if (signal?.aborted) return;
      if (res.ok) {
        const data = await res.json();
        const apiPlugins = (data.plugins || []).map((p: any) => ({
          id: p.manifest?.name?.toLowerCase().replace(/\s+/g, "-") || "unknown",
          name: p.manifest?.name || "Unknown",
          version: p.manifest?.version || "0.0.0",
          description: p.manifest?.description || "",
          author: p.manifest?.author,
          status: p.status || "active",
          error: p.error,
          // 后端 PluginManager 提供的真实 hooks 摘要与注册时间
          hookCount: p.hookCount ?? (p.hooks || []).length,
          hooks: p.hooks || [],
          installedAt: p.registeredAt ? String(p.registeredAt).split("T")[0] : "",
          i18n: {
            // ★ U19（2026-12-21 审计）：服务端中文描述在插件对象顶层的 i18n 字段
            //（protocol-adapter.ts:5791 `result.i18n = { description_zh, translatedAt }`），
            // 不在 manifest 内——原取 `p.manifest.description_zh` 恒 undefined，中文描述永不渲染。
            description_zh: p.i18n?.description_zh ?? p.manifest?.description_zh ?? undefined,
          },
        }));
        setPlugins(apiPlugins);
      }
    } catch {
      // API not available
    }
  }, []);

  const loadAvailablePlugins = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await fetch("/api/plugins/available", { signal });
      if (signal?.aborted) return;
      if (res.ok) {
        const data = await res.json();
        setAvailablePlugins(data.available || []);
      }
    } catch {
      // API not available — available list stays empty
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    loadPlugins(controller.signal);
    loadAvailablePlugins(controller.signal);
    const interval = setInterval(() => {
      loadPlugins(controller.signal);
      loadAvailablePlugins(controller.signal);
    }, 15000);
    return () => {
      clearInterval(interval);
      controller.abort();
    };
  }, [loadPlugins, loadAvailablePlugins]);

  const togglePlugin = async (id: string) => {
    const plugin = plugins.find((p) => p.id === id);
    if (!plugin) return;
    const newStatus = plugin.status === "active" ? "disabled" : "active";
    // ★ U12（2026-12-21 审计）：POST /api/plugins/:name/toggle 的 wire 格式
    // 仅接受 "enabled"/"disabled"（protocol-adapter.ts:5909 硬校验，发
    // "active" 恒 400）。UI 内部状态用 active/disabled/error，发送前必须
    // 映射到 wire 格式；服务端再转回 active/disabled 落库。
    const wireStatus = newStatus === "active" ? "enabled" : "disabled";
    try {
      const res = await fetch(`/api/plugins/${encodeURIComponent(plugin.name)}/toggle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: wireStatus }),
      });
      const data = await res.json().catch(() => ({ success: false }));
      if (!res.ok || !data.success) {
        showMessage(data.error || t("plugins.toggle_fail"), "error");
        scheduleClearMessage();
        return;
      }
      loadPlugins();
    } catch {
      showMessage(t("plugins.toggle_fail"), "error");
      scheduleClearMessage();
    }
  };

  const uninstallPlugin = async (id: string) => {
    const plugin = plugins.find((p) => p.id === id);
    if (!plugin) return;
    try {
      const res = await fetch(`/api/plugins/${encodeURIComponent(plugin.name)}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({ success: false }));
      if (!res.ok || !data.success) {
        showMessage(data.error || t("plugins.remove_fail"), "error");
        scheduleClearMessage();
        return;
      }
      loadPlugins();
    } catch {
      showMessage(t("plugins.remove_fail"), "error");
      scheduleClearMessage();
    }
  };

  const handleInstall = async () => {
    if (!installId.trim()) return;
    try {
      const res = await fetch("/api/plugins/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: installId }),
      });
      const data = await res.json();
      if (data.success) {
        showMessage(data.message || t("plugins.install_ok"));
      } else {
        showMessage(data.error || t("plugins.install_fail"), "error");
      }
    } catch {
      showMessage(t("plugins.install_fail"), "error");
    }
    setInstallId("");
    setShowInstall(false);
    loadPlugins();
    scheduleClearMessage();
  };

  const installAvailablePlugin = async (id: string) => {
    const plugin = availablePlugins.find((p) => p.id === id);
    if (!plugin) return;
    try {
      const res = await fetch("/api/plugins/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: plugin.name }),
      });
      const data = await res.json();
      if (data.success) {
        showMessage(data.message || t("plugins.install_ok"));
      } else {
        showMessage(data.error || t("plugins.install_fail"), "error");
      }
    } catch {
      showMessage(t("plugins.install_fail"), "error");
    }
    loadPlugins();
    loadAvailablePlugins();
    scheduleClearMessage();
  };

  const filteredPlugins = plugins.filter(
    (p) =>
      p.name.toLowerCase().includes(search.toLowerCase()) ||
      p.description.toLowerCase().includes(search.toLowerCase()),
  );

  const filteredAvailable = availablePlugins.filter(
    (p) =>
      !p.installed &&
      (p.name.toLowerCase().includes(search.toLowerCase()) ||
      p.description.toLowerCase().includes(search.toLowerCase())),
  );

  const activeCount = plugins.filter((p) => p.status === "active").length;
  const errorCount = plugins.filter((p) => p.status === "error").length;

  return (
    <div style={containerStyle}>
      {/* Message banner */}
      {message && (
        <div style={{
          padding: "8px 14px", borderRadius: "6px", marginBottom: "12px",
          background: messageKind === "error" ? "rgba(248,81,73,0.15)" : "var(--success-bg)",
          color: messageKind === "error" ? "#f85149" : "var(--success)",
          fontSize: "12px",
        }}>
          {message}
        </div>
      )}

      {/* Stats Row */}
      <div style={statsRowStyle}>
        <div style={statCardStyle}>
          <div style={{ fontSize: "24px", fontWeight: 700, color: "var(--accent, #58a6ff)" }}>{plugins.length}</div>
          <div style={{ fontSize: "12px", color: "var(--text-secondary, #8b949e)", marginTop: "4px" }}>{t("plugins.installed")}</div>
        </div>
        <div style={statCardStyle}>
          <div style={{ fontSize: "24px", fontWeight: 700, color: "#3fb950" }}>{activeCount}</div>
          <div style={{ fontSize: "12px", color: "var(--text-secondary, #8b949e)", marginTop: "4px" }}>{t("plugins.active_count")}</div>
        </div>
        <div style={statCardStyle}>
          <div style={{ fontSize: "24px", fontWeight: 700, color: errorCount > 0 ? "#f85149" : "var(--text-secondary)" }}>{errorCount}</div>
          <div style={{ fontSize: "12px", color: "var(--text-secondary, #8b949e)", marginTop: "4px" }}>{t("plugins.error_count")}</div>
        </div>
        <div style={statCardStyle}>
          <div style={{ fontSize: "24px", fontWeight: 700, color: "var(--text-secondary)" }}>
            {filteredAvailable.length}
          </div>
          <div style={{ fontSize: "12px", color: "var(--text-secondary, #8b949e)", marginTop: "4px" }}>{t("plugins.available")}</div>
        </div>
      </div>

      {/* Header */}
      <div style={headerStyle}>
        <div style={titleStyle}>{t("plugins.management", "插件管理")}</div>
        <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
          <input
            style={searchInputStyle}
            placeholder={t("plugins.search", "搜索插件...")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {activeTab === "installed" && (
            <button style={actionBtnStyle("primary")} onClick={() => setShowInstall(!showInstall)}>
              {t("plugins.install_short", "+ 安装")}
            </button>
          )}
        </div>
      </div>

      {/* Install Form */}
      {showInstall && (
        <div style={installFormStyle}>
          <input
            style={installInputStyle}
            placeholder={t("plugins.install_id_placeholder", "输入插件 ID 或名称...")}
            value={installId}
            onChange={(e) => setInstallId(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleInstall()}
          />
          <button style={actionBtnStyle("primary")} onClick={handleInstall}>{t("plugins.install", "安装")}</button>
          <button style={actionBtnStyle("default")} onClick={() => setShowInstall(false)}>{t("app.cancel", "取消")}</button>
        </div>
      )}

      {/* Tabs */}
      <div style={tabBarStyle}>
        <button style={tabStyle(activeTab === "installed")} onClick={() => setActiveTab("installed")}>
          {t("plugins.installed")} ({plugins.length})
        </button>
        <button style={tabStyle(activeTab === "available")} onClick={() => setActiveTab("available")}>
          {t("plugins.available")} ({filteredAvailable.length})
        </button>
      </div>

      {/* Plugin Cards */}
      {activeTab === "installed" && (
        <div style={cardGridStyle}>
          {filteredPlugins.map((plugin) => (
            <div key={plugin.id} style={pluginCardStyle}>
              <div style={pluginHeaderStyle}>
                <div>
                  <div style={{ fontWeight: 600, fontSize: "15px", marginBottom: "2px" }}>{plugin.name}</div>
                  <div style={{ fontSize: "12px", color: "var(--text-secondary, #8b949e)" }}>
                    v{plugin.version} by {plugin.author}
                  </div>
                </div>
                <div style={statusBadgeStyle(plugin.status)}>
                  <span style={{
                    width: "6px",
                    height: "6px",
                    borderRadius: "50%",
                    background: plugin.status === "active" ? "#3fb950" : plugin.status === "error" ? "#f85149" : "#8b949e",
                    display: "inline-block",
                  }} />
                  {plugin.status}
                </div>
              </div>

              <div style={{ fontSize: "13px", color: "var(--text-secondary, #8b949e)", margin: "10px 0" }}>
                {lang === "zh" && plugin.i18n?.description_zh ? plugin.i18n.description_zh : plugin.description}
                {lang !== "zh" && plugin.i18n?.description_zh && plugin.i18n.description_zh !== plugin.description && (
                  <div style={{ color: "var(--accent, #58a6ff)", marginTop: "4px", fontSize: "12px", borderLeft: "2px solid var(--accent, #58a6ff)", paddingLeft: "6px" }}>
                    {plugin.i18n.description_zh}
                  </div>
                )}
              </div>

              {plugin.error && (
                <div style={{
                  padding: "6px 10px",
                  borderRadius: "4px",
                  background: "rgba(248,81,73,0.1)",
                  border: "1px solid rgba(248,81,73,0.2)",
                  color: "#f85149",
                  fontSize: "12px",
                  marginBottom: "8px",
                }}>
                  {plugin.error}
                </div>
              )}

              {/* Hooks */}
              <div style={{ marginBottom: "10px" }}>
                <div style={{ fontSize: "11px", fontWeight: 600, color: "var(--text-secondary, #8b949e)", marginBottom: "4px" }}>
                  {t("plugins.hooks")} ({plugin.hookCount})
                </div>
                {plugin.hooks.map((h, i) => (
                  <span key={i} style={hookChipStyle}>
                    {h.type}
                    <span style={{ opacity: 0.6, marginLeft: "4px" }}>{h.priority}</span>
                  </span>
                ))}
              </div>

              <div style={{ display: "flex", gap: "8px", justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ fontSize: "11px", color: "var(--text-secondary, #8b949e)" }}>
                  {t("plugins.installed_at", "注册于")}: {plugin.installedAt || t("plugins.registered_at_fallback", "未知")}
                </span>
                <div style={{ display: "flex", gap: "6px" }}>
                  <button
                    style={actionBtnStyle(plugin.status === "active" ? "default" : "primary")}
                    onClick={() => togglePlugin(plugin.id)}
                  >
                    {plugin.status === "active" ? t("plugins.disable") : t("plugins.enable")}
                  </button>
                  <button
                    style={actionBtnStyle("danger")}
                    onClick={() => uninstallPlugin(plugin.id)}
                  >
                    {t("plugins.remove", "移除")}
                  </button>
                </div>
              </div>
            </div>
          ))}
          {filteredPlugins.length === 0 && (
            <div style={{ gridColumn: "1 / -1", textAlign: "center", padding: "40px", color: "var(--text-secondary, #8b949e)" }}>
              {t("plugins.no_match", '未找到匹配 "{0}" 的插件').replace("{0}", search)}
            </div>
          )}
        </div>
      )}

      {/* Available Plugins */}
      {activeTab === "available" && (
        <div style={cardGridStyle}>
          {filteredAvailable.map((plugin) => {
            const isInstalled = plugin.installed || plugins.some((p) => p.id === plugin.id);
            return (
            <div key={plugin.id} style={pluginCardStyle}>
              <div style={pluginHeaderStyle}>
                <div>
                  <div style={{ fontWeight: 600, fontSize: "15px", marginBottom: "2px" }}>{plugin.name}</div>
                  <div style={{ fontSize: "12px", color: "var(--text-secondary, #8b949e)" }}>
                    v{plugin.version} by {plugin.author}
                  </div>
                </div>
              </div>
              <div style={{ fontSize: "13px", color: "var(--text-secondary, #8b949e)", margin: "10px 0" }}>
                {plugin.description}
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center" }}>
                <button
                  style={{
                    ...actionBtnStyle("primary"),
                    ...(isInstalled ? { opacity: 0.5, cursor: "not-allowed" } : {}),
                  }}
                  onClick={() => installAvailablePlugin(plugin.id)}
                  disabled={isInstalled}
                >
                  {isInstalled ? t("plugins.installed") : t("plugins.install")}
                </button>
              </div>
            </div>
          );
          })}
          {filteredAvailable.length === 0 && (
            <div style={{ gridColumn: "1 / -1", textAlign: "center", padding: "40px", color: "var(--text-secondary, #8b949e)" }}>
              {t("plugins.no_available_match", '未找到匹配 "{0}" 的可用插件').replace("{0}", search)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}