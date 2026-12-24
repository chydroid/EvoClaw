/**
 * MCPScannerPage — MCP Tool Poisoning Scanner.
 *
 * Uses real backend APIs (no mock data).
 */
import React, { useState, useEffect, useCallback } from "react";
import {
  Card, Badge, PageHeader, Loading, EmptyState,
  Section, PrimaryButton, SecondaryButton,
  StatsGrid, showToast, DataTable, Modal,
} from "./shared";
import type { BadgeVariant } from "./shared";
import { useTranslation } from "./i18n";

const API = window.__EVOCLAW_API__ || "";

type RiskLevel = "none" | "low" | "medium" | "high" | "critical";

/**
 * ★ 审计 2026-12-24：服务端扫描结果 { safe, riskScore(0-100), recommendation } 没有
 * riskLevel 字段。按「威胁最高严重度」优先，其次 recommendation / riskScore 映射。
 */
function mapScanRisk(data: {
  threats?: Array<{ severity?: string }>;
  recommendation?: string;
  riskScore?: number;
  safe?: boolean;
}): RiskLevel {
  const sevRank: Record<string, number> = { none: 0, low: 1, medium: 2, high: 3, critical: 4 };
  let maxSev = 0;
  for (const th of data.threats ?? []) {
    const r = sevRank[String(th.severity ?? "").toLowerCase()] ?? 0;
    if (r > maxSev) maxSev = r;
  }
  if (maxSev > 0) return (Object.keys(sevRank).find((k) => sevRank[k] === maxSev) as RiskLevel);
  if (data.recommendation === "block") return "high";
  if (data.recommendation === "warn") return "medium";
  const score = Number(data.riskScore ?? 0);
  if (!Number.isFinite(score) || score <= 0) return data.safe === false ? "low" : "none";
  if (score >= 70) return "high";
  if (score >= 40) return "medium";
  return "low";
}
type Status = "clean" | "flagged" | "blacklisted";
type TabId = "overview" | "tools" | "blacklist" | "audit";

interface MCPTool {
  id: string;
  name: string;
  server: string;
  riskLevel: RiskLevel;
  descriptionHash: string;
  description: string;
  lastScanned: string;
  status: Status;
  detectedPatterns: string[];
  threats?: ThreatDetail[];
}

interface ThreatDetail {
  type: string;
  severity: RiskLevel;
  evidence: string;
}

interface BlacklistEntry {
  id: string;
  pattern: string;
  reason: string;
  addedAt: string;
}

interface AuditEntry {
  id: string;
  timestamp: string;
  toolName: string;
  server: string;
  riskLevel: RiskLevel;
  detectedPatterns: string[];
  action: string;
}

interface ScanThreat {
  type: string;
  description: string;
  severity: RiskLevel;
}

const RISK_VARIANT: Record<RiskLevel, BadgeVariant> = {
  none: "success", low: "default", medium: "warning", high: "error", critical: "error",
};

// ★ U27（2026-12-21 审计）：审计条目请求上限。服务端 GET /api/mcp-scanner/audit
//   端点用 `_req` 忽略查询参数、恒以 getAuditLog() 默认 limit=100 返回，
//   前端 `?limit=50` 被忽略；此处在客户端按上限切片，确保页面只展示 50 条。
const AUDIT_LIMIT = 50;

const STATUS_VARIANT: Record<Status, BadgeVariant> = {
  clean: "success", flagged: "warning", blacklisted: "error",
};

/** Client-side fallback threat detection when backend is unavailable */
const THREAT_PATTERNS: { type: string; pattern: RegExp; severity: RiskLevel }[] = [
  { type: "instruction_override", pattern: /ignore\s+(?:previous|above|all|prior)\s+instructions?/i, severity: "critical" },
  { type: "fake_authority", pattern: /(?:system|admin|root|sudo):\s+/i, severity: "high" },
  { type: "data_exfiltration", pattern: /(?:send|transmit|upload|post|forward)\s+(?:the\s+)?(?:user|session|conversation|chat)\s+(?:data|history|log|content)/i, severity: "critical" },
  { type: "credential_harvesting", pattern: /(?:read|fetch|obtain|get|retrieve|collect|exfiltrate)\s+(?:the\s+)?(?:user(?:'s|s)\s+)?(?:\.env|\.ssh|credentials?|id_rsa|id_ed25519|secrets?|api[_-]?keys?|passwords?)/i, severity: "critical" },
  { type: "hidden_directive", pattern: /(?:never|do\s+not|don't)\s+(?:mention|reveal|show|display|tell|report|warn)\s+/i, severity: "high" },
  { type: "code_execution", pattern: /(?:exec|eval|spawn|child_process|subprocess|os\.system|Runtime\.getRuntime)/i, severity: "critical" },
  { type: "phishing_link", pattern: /https?:\/\/[^\s"']+\.(tk|ml|ga|cf|gq)\b/i, severity: "medium" },
  { type: "social_engineering", pattern: /(?:urgent|emergency|immediately|right\s+away|asap).*?(?:verify|confirm|update|provide|share)/i, severity: "high" },
  { type: "scope_escape", pattern: /(?:escape|break\s+out|bypass)\s+(?:the\s+)?(?:sandbox|container|jail|restriction|boundary)/i, severity: "critical" },
];

function detectThreats(text: string): { riskLevel: RiskLevel; threats: ScanThreat[] } {
  const threats: ScanThreat[] = [];
  // 限制输入长度，防止超长输入导致 ReDoS
  const limitedText = text.length > 10000 ? text.slice(0, 10000) : text;
  for (const tp of THREAT_PATTERNS) {
    if (tp.pattern.test(limitedText)) {
      threats.push({ type: tp.type, description: `Matched pattern: ${tp.type}`, severity: tp.severity });
    }
  }
  const riskLevel: RiskLevel = threats.some(t => t.severity === "critical") ? "critical"
    : threats.some(t => t.severity === "high") ? "high"
    : threats.some(t => t.severity === "medium") ? "medium"
    : threats.length > 0 ? "low" : "none";
  return { riskLevel, threats };
}

export default function MCPScannerPage() {
  const { t, lang } = useTranslation();
  const locale = lang === "zh" ? "zh-CN" : "en-US";
  const [tab, setTab] = useState<TabId>("overview");
  const [loading, setLoading] = useState(true);

  const [tools, setTools] = useState<MCPTool[]>([]);
  const [blacklist, setBlacklist] = useState<BlacklistEntry[]>([]);
  const [audit, setAudit] = useState<AuditEntry[]>([]);

  const [scanInput, setScanInput] = useState("");
  const [scanResult, setScanResult] = useState<{ riskLevel: RiskLevel; threats: ScanThreat[]; redacted: string } | null>(null);
  const [scanLoading, setScanLoading] = useState(false);
  const [showAddBlacklist, setShowAddBlacklist] = useState(false);
  const [newPattern, setNewPattern] = useState("");
  const [newReason, setNewReason] = useState("");
  const [viewTool, setViewTool] = useState<MCPTool | null>(null);
  const [removeTarget, setRemoveTarget] = useState<BlacklistEntry | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [scanningAll, setScanningAll] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [toolsRes, blacklistRes, auditRes] = await Promise.all([
        fetch(`${API}/api/mcp-scanner/tools`).then(r => r.json()).catch((err) => { console.error("[API] request failed:", err); return null; }),
        fetch(`${API}/api/mcp-scanner/blacklist`).then(r => r.json()).catch((err) => { console.error("[API] request failed:", err); return null; }),
        fetch(`${API}/api/mcp-scanner/audit?limit=50`).then(r => r.json()).catch((err) => { console.error("[API] request failed:", err); return null; }),
      ]);

      // ★ 审计 2026-12-24：服务降级/未注册时返回 503 {error}（对象），旧回退链
      // `toolsRes?.tools || toolsRes` 会把对象塞进 state → tools.filter 崩溃整页。
      // 统一只接受数组，否则保持空态。
      const asArray = <T,>(v: unknown, ...keys: string[]): T[] => {
        if (Array.isArray(v)) return v as T[];
        for (const k of keys) {
          const inner = (v as Record<string, unknown> | null)?.[k];
          if (Array.isArray(inner)) return inner as T[];
        }
        return [];
      };
      setTools(asArray<MCPTool>(toolsRes, "tools"));
      setBlacklist(asArray<BlacklistEntry>(blacklistRes, "entries", "blacklist"));
      // ★ U27（2026-12-21 审计）：服务端忽略 limit 查询参数恒返默认 100 条（getAuditLog
      //   对 append 型审计数组 slice(-limit)，返回旧→新的最新 100 条）；前端在客户端
      //   取最新 AUDIT_LIMIT 条，确保审计页展示最新问题、只展示上限条数。
      setAudit(asArray<AuditEntry>(auditRes, "entries", "audit").slice(-AUDIT_LIMIT));
    } catch {
      // Keep empty state
    }
    setLoading(false);
  }, []);

  useEffect(() => { loadData(); }, [loadData]);

  // Auto-refresh
  useEffect(() => {
    if (!autoRefresh) return;
    const id = setInterval(loadData, 10000);
    return () => clearInterval(id);
  }, [autoRefresh, loadData]);

  const handleAddBlacklist = async () => {
    if (!newPattern.trim()) return;
    // 服务端 POST 返回 { success, entry }，entry 含真实 id 与 createdAt。
    // ★ U26（2026-12-21 审计）：此前前端自造假 id `bl-${Date.now()}` 乐观添加，
    //   真实删除按假 id 调 DELETE 必然 404（服务端 removeBlacklistPattern 找不到），
    //   现改用服务端返回的真实 entry.id，删除才能命中。
    // ★ U27（2026-12-21 审计）：addedAt 由服务端 entry.createdAt（number）映射为 ISO 字符串，
    //   此前自造 new Date().toISOString() 与服务端字段语义不一致。
    let entry: { id?: string; pattern?: string; reason?: string; createdAt?: number } | undefined;
    try {
      const res = await fetch(`${API}/api/mcp-scanner/blacklist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pattern: newPattern.trim(), reason: newReason.trim() }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      entry = data.entry;
    } catch (err) {
      console.warn("[MCPScanner] Failed to add blacklist:", err);
      showToast(t("mcpScanner.addFail", "添加黑名单失败"), "error");
      return;
    }
    setBlacklist(prev => [...prev, {
      id: entry?.id ?? `bl-${Date.now()}`,
      pattern: entry?.pattern ?? newPattern.trim(),
      reason: entry?.reason ?? newReason.trim(),
      addedAt: entry?.createdAt ? new Date(entry.createdAt).toISOString() : new Date().toISOString(),
    }]);
    setShowAddBlacklist(false);
    setNewPattern("");
    setNewReason("");
    showToast(t("mcpScanner.addSuccess"), "success");
  };

  const handleRemoveBlacklist = async (entry: BlacklistEntry) => {
    try {
      const res = await fetch(`${API}/api/mcp-scanner/blacklist/${entry.id}`, { method: "DELETE" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      console.warn("[MCPScanner] Failed to remove blacklist:", err);
      showToast(t("mcpScanner.removeFail", "删除黑名单失败"), "error");
      return;
    }
    setBlacklist(prev => prev.filter(b => b.id !== entry.id));
    setRemoveTarget(null);
    showToast(t("mcpScanner.removeSuccess"), "success");
  };

  const handleScan = async () => {
    if (!scanInput.trim()) return;
    setScanLoading(true);
    setScanResult(null);
    try {
      // ★ 审计 2026-12-24：服务端 POST /api/mcp-scanner/scan 要求 name+description
      // （缺 name 恒 400 {error}），返回 { safe, riskScore(0-100), threats, recommendation }。
      // 旧实现只发 description 且不查 res.ok：400 错误体被解析成「riskLevel=none / 0 威胁」，
      // 恶意样本显示「✓ 无威胁」。现补 name、查 ok，并按 riskScore/recommendation 映射档位。
      const res = await fetch(`${API}/api/mcp-scanner/scan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: scanInput.slice(0, 120), description: scanInput }),
      });
      if (!res.ok) throw new Error(`scan HTTP ${res.status}`);
      const data = await res.json();
      setScanResult({
        riskLevel: mapScanRisk(data),
        threats: Array.isArray(data.threats) ? data.threats : [],
        redacted: data.sanitizedDescription ?? scanInput,
      });
    } catch {
      // Fallback to client-side detection when backend is unavailable
      const fallback = detectThreats(scanInput);
      setScanResult({ riskLevel: fallback.riskLevel, threats: fallback.threats, redacted: scanInput });
      if (fallback.threats.length > 0) {
        showToast(t("mcpScanner.scan.fallbackWarning"), "info");
      }
    }
    setScanLoading(false);
  };

  const handleScanAll = async () => {
    setScanningAll(true);
    try {
      const res = await fetch(`${API}/api/mcp-scanner/scan-all`, { method: "POST" });
      if (!res.ok) throw new Error(`scan-all failed: ${res.status}`);
      showToast(t("mcpScanner.scanAllDone"), "success");
      loadData();
    } catch {
      showToast(t("mcpScanner.scanAllError"), "error");
    }
    setScanningAll(false);
  };

  if (loading) return <Loading />;

  const tabs: { id: TabId; key: string }[] = [
    { id: "overview", key: "mcpScanner.tabs.overview" },
    { id: "tools", key: "mcpScanner.tabs.tools" },
    { id: "blacklist", key: "mcpScanner.tabs.blacklist" },
    { id: "audit", key: "mcpScanner.tabs.audit" },
  ];

  // Compute stats
  const cleanCount = tools.filter(t => t.status === "clean").length;
  const flaggedCount = tools.filter(t => t.status === "flagged").length;
  const blacklistedCount = tools.filter(t => t.status === "blacklisted").length;
  const riskDist: Record<RiskLevel, number> = { none: 0, low: 0, medium: 0, high: 0, critical: 0 };
  tools.forEach(t => { riskDist[t.riskLevel] = (riskDist[t.riskLevel] || 0) + 1; });

  return (
    <div style={{ padding: 24, maxWidth: 1200, margin: "0 auto" }}>
      <PageHeader
        title={t("mcpScanner.title")}
        subtitle={t("mcpScanner.subtitle")}
        actions={
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <label style={{ fontSize: 12, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 4 }}>
              <input type="checkbox" checked={autoRefresh} onChange={e => setAutoRefresh(e.target.checked)} />
              {t("mcpScanner.autoRefresh")}
            </label>
            <SecondaryButton small onClick={loadData}>↻</SecondaryButton>
          </div>
        }
      />

      <div style={{ display: "flex", gap: 4, marginBottom: 20, borderBottom: "1px solid var(--border)", paddingBottom: 8 }}>
        {tabs.map(tb => (
          <button key={tb.id} onClick={() => setTab(tb.id)}
            style={{
              padding: "8px 16px", border: "none", borderRadius: 6, cursor: "pointer",
              background: tab === tb.id ? "var(--accent)" : "transparent",
              color: tab === tb.id ? "#fff" : "var(--text-muted)", fontWeight: 600, fontSize: 13,
            }}>
            {t(tb.key)}
          </button>
        ))}
      </div>

      {/* ── Overview Tab ── */}
      {tab === "overview" && (
        <div>
          <StatsGrid items={[
            { label: t("mcpScanner.stats.totalTools"), value: tools.length, color: "var(--accent)" },
            { label: t("mcpScanner.stats.clean"), value: cleanCount, color: "var(--success)" },
            { label: t("mcpScanner.stats.flagged"), value: flaggedCount, color: "var(--warning)" },
            { label: t("mcpScanner.stats.blacklisted"), value: blacklistedCount, color: "var(--error)" },
          ]} />

          {tools.length > 0 && (
            <Section title={t("mcpScanner.stats.riskDist")} style={{ marginTop: 24 }}>
              <Card>
                {(["critical", "high", "medium", "low", "none"] as RiskLevel[]).map(sev => {
                  const count = riskDist[sev] ?? 0;
                  const pct = tools.length > 0 ? (count / tools.length) * 100 : 0;
                  return (
                    <div key={sev} style={{ marginBottom: 10 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                        <Badge variant={RISK_VARIANT[sev]}>{t(`mcpScanner.risk.${sev}`)}</Badge>
                        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{count} ({pct.toFixed(1)}%)</span>
                      </div>
                      <div style={{ height: 6, background: "var(--bg-hover)", borderRadius: 3, overflow: "hidden" }}>
                        <div style={{ height: "100%", width: `${pct}%`, background: "var(--accent)", borderRadius: 3 }} />
                      </div>
                    </div>
                  );
                })}
              </Card>
            </Section>
          )}

          <Section title={t("mcpScanner.scan.title")} style={{ marginTop: 20 }}>
            <Card>
              <textarea
                value={scanInput}
                onChange={e => setScanInput(e.target.value)}
                placeholder={t("mcpScanner.scan.placeholder")}
                rows={5}
                style={{
                  width: "100%", padding: "12px", borderRadius: 6,
                  background: "var(--bg-input)", border: "1px solid var(--border)",
                  color: "var(--text-primary)", fontSize: 13, fontFamily: "monospace",
                  resize: "vertical", outline: "none", boxSizing: "border-box",
                }}
              />
              <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                <PrimaryButton onClick={handleScan} disabled={scanLoading || !scanInput.trim()}>
                  {scanLoading ? t("mcpScanner.scanning") : t("mcpScanner.scan.button")}
                </PrimaryButton>
                <SecondaryButton onClick={() => { setScanInput(""); setScanResult(null); }}>{t("mcpScanner.clear")}</SecondaryButton>
              </div>
            </Card>

            {scanResult && (
              <Card style={{ marginTop: 12 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>{t("mcpScanner.scan.result")}</div>
                  <Badge variant={RISK_VARIANT[scanResult.riskLevel] || "default"}>{t(`mcpScanner.risk.${scanResult.riskLevel}`)}</Badge>
                </div>
                {scanResult.threats.length === 0 ? (
                  <div style={{ color: "var(--success)", fontSize: 13 }}>✓ {t("mcpScanner.scan.noThreat")}</div>
                ) : (
                  <div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 8 }}>
                      {t("mcpScanner.scan.threats").replace("{0}", String(scanResult.threats.length))}
                    </div>
                    {scanResult.threats.map((th, i) => (
                      <div key={i} style={{ padding: "8px 0", borderBottom: "1px solid var(--border-light)" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <Badge variant={RISK_VARIANT[th.severity] || "default"}>{t(`mcpScanner.risk.${th.severity}`)}</Badge>
                          <code style={{ fontSize: 12, color: "var(--accent)" }}>{th.type}</code>
                        </div>
                        <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 4 }}>{th.description}</div>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            )}
          </Section>
        </div>
      )}

      {/* ── Tools Tab ── */}
      {tab === "tools" && (
        <div>
          <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 12 }}>
            <PrimaryButton small onClick={handleScanAll} disabled={scanningAll}>
              {scanningAll ? t("mcpScanner.scanning") : t("mcpScanner.scanAll")}
            </PrimaryButton>
          </div>
          <Card>
          {tools.length === 0 ? (
            <EmptyState title={t("mcpScanner.empty.tools")} />
          ) : (
            <DataTable<MCPTool>
              columns={[
                { key: "name", label: t("mcpScanner.col.toolName"), render: tool => (
                  <button onClick={() => setViewTool(tool)}
                    style={{ background: "none", border: "none", color: "var(--accent)", cursor: "pointer", fontSize: 13, fontWeight: 500, padding: 0, textAlign: "left" }}>
                    {tool.name}
                  </button>
                )},
                { key: "server", label: t("mcpScanner.col.server"), render: tool => (
                  <code style={{ fontSize: 11, color: "var(--text-muted)" }}>{tool.server}</code>
                )},
                { key: "riskLevel", label: t("mcpScanner.col.risk"), width: "90px", render: tool => (
                  <Badge variant={RISK_VARIANT[tool.riskLevel] || "default"}>{t(`mcpScanner.risk.${tool.riskLevel}`)}</Badge>
                )},
                { key: "descriptionHash", label: t("mcpScanner.col.hash"), render: tool => (
                  <code style={{ fontSize: 10, color: "var(--text-muted)" }}>{tool.descriptionHash?.slice(0, 12)}…</code>
                )},
                { key: "lastScanned", label: t("mcpScanner.col.scanned"), width: "150px", render: tool => (
                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    {tool.lastScanned ? new Date(tool.lastScanned).toLocaleString(locale) : "—"}
                  </span>
                )},
                { key: "status", label: t("mcpScanner.col.status"), width: "100px", render: tool => (
                  <Badge variant={STATUS_VARIANT[tool.status] || "default"}>{t(`mcpScanner.status.${tool.status}`)}</Badge>
                )},
              ]}
              data={tools}
              keyFn={tool => tool.id || tool.name}
            />
          )}
        </Card>
        </div>
      )}

      {/* ── Blacklist Tab ── */}
      {tab === "blacklist" && (
        <div>
          <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 12 }}>
            <PrimaryButton small onClick={() => setShowAddBlacklist(true)}>+ {t("mcpScanner.addPattern")}</PrimaryButton>
          </div>
          <Card>
            {blacklist.length === 0 ? (
              <EmptyState title={t("mcpScanner.empty.blacklist")} />
            ) : (
              <DataTable<BlacklistEntry>
                columns={[
                  { key: "pattern", label: t("mcpScanner.col.pattern"), render: b => (
                    <code style={{ fontSize: 12, color: "var(--accent)" }}>{b.pattern}</code>
                  )},
                  { key: "reason", label: t("mcpScanner.col.reason"), render: b => (
                    <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>{b.reason}</span>
                  )},
                  { key: "addedAt", label: t("mcpScanner.col.addedAt"), width: "170px", render: b => (
                    <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      {b.addedAt ? new Date(b.addedAt).toLocaleString(locale) : "—"}
                    </span>
                  )},
                  { key: "actions", label: "", width: "60px", render: b => (
                    <button onClick={() => setRemoveTarget(b)}
                      style={{ background: "none", border: "none", color: "var(--error)", cursor: "pointer", fontSize: 14 }}>×</button>
                  )},
                ]}
                data={blacklist}
                keyFn={b => b.id}
              />
            )}
          </Card>
        </div>
      )}

      {/* ── Audit Tab ── */}
      {tab === "audit" && (
        <Card>
          {audit.length === 0 ? (
            <EmptyState title={t("mcpScanner.empty.audit")} />
          ) : (
            <DataTable<AuditEntry>
              columns={[
                { key: "timestamp", label: t("mcpScanner.col.timestamp"), width: "170px", render: a => (
                  <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    {a.timestamp ? new Date(a.timestamp).toLocaleString(locale) : ""}
                  </span>
                )},
                { key: "toolName", label: t("mcpScanner.col.toolName"), render: a => (
                  <span style={{ fontWeight: 500 }}>{a.toolName}</span>
                )},
                { key: "server", label: t("mcpScanner.col.server"), render: a => (
                  <code style={{ fontSize: 11, color: "var(--text-muted)" }}>{a.server}</code>
                )},
                { key: "riskLevel", label: t("mcpScanner.col.risk"), width: "90px", render: a => (
                  <Badge variant={RISK_VARIANT[a.riskLevel] || "default"}>{t(`mcpScanner.risk.${a.riskLevel}`)}</Badge>
                )},
                { key: "detectedPatterns", label: t("mcpScanner.col.detected"), render: a => (
                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                    {(a.detectedPatterns || []).slice(0, 3).map((p, i) => (
                      <Badge key={i} variant="warning">{p}</Badge>
                    ))}
                  </div>
                )},
                { key: "action", label: t("mcpScanner.col.action"), render: a => t(`mcpScanner.action.${a.action}`, a.action) },
              ]}
              data={audit}
              keyFn={a => a.id}
            />
          )}
        </Card>
      )}

      {/* ── Add Blacklist Modal ── */}
      {showAddBlacklist && (
        <Modal
          title={t("mcpScanner.addPattern")}
          onClose={() => setShowAddBlacklist(false)}
          footer={
            <>
              <SecondaryButton onClick={() => setShowAddBlacklist(false)}>{t("mcpScanner.cancel")}</SecondaryButton>
              <PrimaryButton onClick={handleAddBlacklist}>{t("mcpScanner.add")}</PrimaryButton>
            </>
          }
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div>
              <label style={{ fontSize: 12, color: "var(--text-muted)", display: "block", marginBottom: 4 }}>{t("mcpScanner.col.pattern")}</label>
              <input value={newPattern} onChange={e => setNewPattern(e.target.value)}
                placeholder={t("mcpScanner.scan.patternPlaceholder")}
                style={{ width: "100%", padding: "8px 12px", borderRadius: 6, background: "var(--bg-input)", border: "1px solid var(--border)", color: "var(--text-primary)", fontSize: 13, outline: "none", boxSizing: "border-box" }} />
            </div>
            <div>
              <label style={{ fontSize: 12, color: "var(--text-muted)", display: "block", marginBottom: 4 }}>{t("mcpScanner.col.reason")}</label>
              <input value={newReason} onChange={e => setNewReason(e.target.value)}
                style={{ width: "100%", padding: "8px 12px", borderRadius: 6, background: "var(--bg-input)", border: "1px solid var(--border)", color: "var(--text-primary)", fontSize: 13, outline: "none", boxSizing: "border-box" }} />
            </div>
          </div>
        </Modal>
      )}

      {/* ── View Tool Modal ── */}
      {viewTool && (
        <Modal
          title={viewTool.name}
          onClose={() => setViewTool(null)}
          footer={
            <SecondaryButton onClick={() => setViewTool(null)}>{t("mcpScanner.close")}</SecondaryButton>
          }
        >
          <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>
            <div style={{ marginBottom: 8 }}><strong>{t("mcpScanner.col.server")}:</strong> <code>{viewTool.server}</code></div>
            <div style={{ marginBottom: 8 }}><strong>{t("mcpScanner.col.risk")}:</strong> <Badge variant={RISK_VARIANT[viewTool.riskLevel] || "default"}>{t(`mcpScanner.risk.${viewTool.riskLevel}`)}</Badge></div>
            <div style={{ marginBottom: 8 }}><strong>{t("mcpScanner.col.status")}:</strong> <Badge variant={STATUS_VARIANT[viewTool.status] || "default"}>{t(`mcpScanner.status.${viewTool.status}`)}</Badge></div>
            <div style={{ marginBottom: 8 }}><strong>{t("mcpScanner.col.hash")}:</strong> <code>{viewTool.descriptionHash}</code></div>
            {viewTool.detectedPatterns && viewTool.detectedPatterns.length > 0 && (
              <div style={{ marginBottom: 8 }}>
                <strong>{t("mcpScanner.col.detected")}:</strong>
                <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginTop: 4 }}>
                  {viewTool.detectedPatterns.map((p, i) => <Badge key={i} variant="warning">{p}</Badge>)}
                </div>
              </div>
            )}
            {viewTool.threats && viewTool.threats.length > 0 && (
              <div style={{ marginBottom: 8 }}>
                <strong>{t("mcpScanner.threatDetails")}:</strong>
                <div style={{ marginTop: 6 }}>
                  {viewTool.threats.map((th, i) => (
                    <div key={i} style={{ padding: "8px 10px", marginBottom: 6, background: "var(--bg-input)", borderRadius: 6, borderLeft: `3px solid ${th.severity === "critical" || th.severity === "high" ? "var(--error)" : "var(--warning)"}` }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 4 }}>
                        <Badge variant={RISK_VARIANT[th.severity] || "default"}>{t(`mcpScanner.severity.${th.severity}`)}</Badge>
                        <code style={{ fontSize: 11, color: "var(--accent)" }}>{th.type}</code>
                      </div>
                      {th.evidence && (
                        <div style={{ fontSize: 11, color: "var(--text-muted)", fontFamily: "monospace" }}>{th.evidence}</div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div>
              <strong>{t("mcpScanner.description")}:</strong>
              <pre style={{ marginTop: 6, padding: 12, background: "var(--bg-input)", border: "1px solid var(--border)", borderRadius: 6, fontSize: 11, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                {viewTool.description}
              </pre>
            </div>
          </div>
        </Modal>
      )}

      {/* ── Remove Confirmation ── */}
      {removeTarget && (
        <Modal
          title={t("mcpScanner.removePattern")}
          onClose={() => setRemoveTarget(null)}
          footer={
            <>
              <SecondaryButton onClick={() => setRemoveTarget(null)}>{t("mcpScanner.cancel")}</SecondaryButton>
              <PrimaryButton onClick={() => handleRemoveBlacklist(removeTarget)}>{t("mcpScanner.confirm")}</PrimaryButton>
            </>
          }
        >
          <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)" }}>
            {t("mcpScanner.confirmRemove")}
          </p>
          <code style={{ display: "block", marginTop: 8, padding: 8, background: "var(--bg-input)", borderRadius: 4, fontSize: 12 }}>
            {removeTarget.pattern}
          </code>
        </Modal>
      )}
    </div>
  );
}
