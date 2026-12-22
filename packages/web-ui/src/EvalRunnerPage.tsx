/**
 * EvalRunnerPage — 评测运行器
 *
 * 展示评测用例列表、运行评测、查看运行历史与运行详情。
 */
import React, { useState, useEffect, useCallback } from "react";
import type { CSSProperties } from "react";
import {
  Card, Badge, PageHeader, Loading, ErrorBanner, EmptyState,
  Section, PrimaryButton, SecondaryButton, DataTable,
  Modal, showToast,
} from "./shared";
import { useTranslation } from "./i18n";

// ── API 响应类型 ──────────────────────────────────────────────
// ★ U11（2026-12-21 审计）：原类型按「每次运行=单个用例」自造结构，与服务端
// EvalRunSummary（一次运行=多个用例的聚合结果）完全不符，导致表格全部
// 空列、详情无数据。以下类型与 packages/agent/src/evals/types.ts 服务端
// 真实结构对齐：EvalCase / EvalResult / EvalRunSummary。

interface EvalCase {
  id: string;
  name: string;
  input: string;
  expectedBehavior: string;
  expectedOutputPattern?: string;
  category: string;
  difficulty: "easy" | "medium" | "hard";
  tags?: string[];
}

interface EvalResult {
  caseId: string;
  caseName: string;
  actualOutput: string;
  taskCompleted: boolean;
  score: number;
  toolsCalled: string[];
  tokensUsed: number;
  durationMs: number;
  details: string;
  patternMatched: boolean;
  hallucinationDetected: boolean;
  error?: string;
}

/** 运行历史条目 = 服务端 EvalRunSummary（一次运行聚合多个用例） */
interface EvalRun {
  id: string;
  name: string;
  timestamp: number;
  totalCases: number;
  passed: number;
  failed: number;
  averageScore: number;
  averageDurationMs: number;
  averageTokensUsed: number;
  toolAccuracy: number;
  hallucinationRate: number;
  results?: EvalResult[];
  categoryBreakdown?: Record<string, { total: number; passed: number; averageScore: number }>;
}

/** 运行详情 = 完整 EvalRunSummary（含逐用例 results[]） */
interface RunDetail extends EvalRun {
  /** 运行级错误信息（服务端未跑成功时的说明） */
  error?: string;
}

// ── 样式 ──────────────────────────────────────────────────────

const s: Record<string, CSSProperties> = {
  container: { padding: "20px", overflow: "auto", height: "100%" },
  formRow: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" as const },
  select: {
    padding: "8px 12px", borderRadius: "8px",
    border: "1px solid var(--input-border)", background: "var(--bg-input)",
    color: "var(--text-primary)", fontSize: "13px", outline: "none",
    minWidth: "200px",
  },
  input: {
    padding: "8px 12px", borderRadius: "8px",
    border: "1px solid var(--input-border)", background: "var(--bg-input)",
    color: "var(--text-primary)", fontSize: "13px", outline: "none",
    width: "200px", boxSizing: "border-box" as const,
  },
  monoText: { fontFamily: "monospace", fontSize: "12px", color: "var(--text-primary)" },
  detailBlock: {
    background: "var(--bg-input)", border: "1px solid var(--border)", borderRadius: "8px",
    padding: "12px", marginTop: "10px",
    fontFamily: "'Cascadia Code', 'Fira Code', 'JetBrains Mono', Consolas, monospace",
    fontSize: "12px", color: "var(--text-primary)",
    whiteSpace: "pre-wrap" as const, wordBreak: "break-word" as const,
    maxHeight: "260px", overflow: "auto",
  },
  detailRow: { display: "flex", gap: "12px", fontSize: "12px", marginTop: "8px", flexWrap: "wrap" as const },
  detailLabel: { color: "var(--text-muted)", minWidth: "90px" },
  detailValue: { color: "var(--text-primary)", fontWeight: 600 },
  sectionTitle: { fontSize: "12px", fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase" as const, letterSpacing: "0.5px", marginTop: "14px", marginBottom: "6px" },
};

function statusVariant(status: string): "success" | "error" | "warning" | "info" | "default" {
  switch (status) {
    case "completed":
    case "passed":
    case "success": return "success";
    case "failed":
    case "error": return "error";
    case "running":
    case "pending": return "warning";
    // ★ U11：运行历史按通过/失败数推导状态，部分通过归为 warning
    case "partial": return "warning";
    default: return "default";
  }
}

/** ★ U11：服务端运行历史无 status 字段，按通过/失败数推导 */
function deriveRunStatus(run: EvalRun): string {
  if (run.totalCases > 0 && run.passed === run.totalCases) return "completed";
  if (run.totalCases > 0 && run.passed === 0) return "failed";
  return "partial";
}

function scoreColor(score: number | undefined): string {
  if (score == null) return "var(--text-muted)";
  if (score >= 0.8) return "var(--success)";
  if (score >= 0.5) return "var(--warning)";
  return "var(--error)";
}

function formatScore(score: number | undefined): string {
  if (score == null) return "-";
  return `${(score * 100).toFixed(1)}%`;
}

function formatTime(iso: string | number | undefined, locale: string): string {
  // ★ U11：服务端 timestamp 为毫秒数字（非 ISO 字符串），两形态都接受
  if (iso == null) return "-";
  return new Date(typeof iso === "number" ? iso : iso).toLocaleString(locale);
}

function formatMs(ms: number | undefined): string {
  if (ms == null) return "-";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export default function EvalRunnerPage() {
  const { t, lang } = useTranslation();
  const locale = lang === "zh" ? "zh-CN" : "en-US";

  const [cases, setCases] = useState<EvalCase[]>([]);
  const [runs, setRuns] = useState<EvalRun[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Run eval form
  const [runCaseId, setRunCaseId] = useState("");
  const [runModel, setRunModel] = useState("");
  const [running, setRunning] = useState(false);

  // Run detail modal
  const [detailRunId, setDetailRunId] = useState<string | null>(null);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const fetchData = useCallback(async () => {
    try {
      const [casesRes, runsRes] = await Promise.all([
        fetch("/api/evals/cases"),
        fetch("/api/evals/runs"),
      ]);
      if (!casesRes.ok) throw new Error(`Failed to load eval cases: ${casesRes.status}`);
      if (!runsRes.ok) throw new Error(`Failed to load eval runs: ${runsRes.status}`);
      const casesData = await casesRes.json();
      const runsData = await runsRes.json();
      const casesList: EvalCase[] = casesData.cases || casesData || [];
      const runsList: EvalRun[] = runsData.runs || runsData || [];
      setCases(casesList);
      setRuns(runsList);
      if (casesList.length > 0) {
        setRunCaseId(prev => prev || casesList[0].id);
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("eval.load_failed", "加载失败"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    fetchData();
    const interval = setInterval(fetchData, 20000);
    return () => clearInterval(interval);
  }, [fetchData]);

  const handleRun = useCallback(async () => {
    setRunning(true);
    try {
      const body: Record<string, unknown> = {};
      if (runCaseId) body.caseId = runCaseId;
      if (runModel.trim()) body.model = runModel.trim();
      const res = await fetch("/api/evals/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || t("eval.run_failed", "运行评测失败"));
      }
      showToast(t("eval.run_started", "评测已启动"), "success");
      await fetchData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : t("eval.run_failed", "运行评测失败"), "error");
    } finally {
      setRunning(false);
    }
  }, [runCaseId, runModel, fetchData, t]);

  const handleViewDetail = useCallback(async (runId: string) => {
    setDetailRunId(runId);
    setDetail(null);
    setDetailLoading(true);
    try {
      const res = await fetch(`/api/evals/runs/${encodeURIComponent(runId)}`);
      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || t("eval.load_failed", "加载失败"));
      }
      setDetail(data.run || data);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t("eval.load_failed", "加载失败"), "error");
      setDetailRunId(null);
    } finally {
      setDetailLoading(false);
    }
  }, [t]);

  if (loading) return <Loading text={t("app.loading", "正在加载...")} />;

  return (
    <div style={s.container}>
      <PageHeader
        title={t("eval.title", "评测运行器")}
        subtitle={t("eval.subtitle", "运行评测用例并查看历史结果")}
        actions={<SecondaryButton onClick={fetchData} small>{t("eval.refresh", "刷新")}</SecondaryButton>}
      />

      {error && <ErrorBanner message={error} onRetry={fetchData} />}

      <Section title={t("eval.run_eval", "运行评测")} style={{ marginTop: "20px" }}>
        <Card>
          <div style={s.formRow}>
            <label style={{ fontSize: "12px", color: "var(--text-muted)" }}>{t("eval.select_case", "选择用例")}</label>
            <select style={s.select} value={runCaseId} onChange={(e) => setRunCaseId(e.target.value)}>
              <option value="">{t("eval.all_cases", "全部用例")}</option>
              {cases.map((c) => (
                <option key={c.id} value={c.id}>{c.name || c.id}</option>
              ))}
            </select>
            <label style={{ fontSize: "12px", color: "var(--text-muted)" }}>{t("eval.model", "模型")}</label>
            <input style={s.input} value={runModel} onChange={(e) => setRunModel(e.target.value)} placeholder={t("eval.model_placeholder", "可选，留空使用默认模型")} />
            <PrimaryButton onClick={handleRun} disabled={running}>
              {running ? t("eval.running", "运行中...") : t("eval.run", "运行")}
            </PrimaryButton>
          </div>
        </Card>
      </Section>

      <Section title={t("eval.cases_title", "评测用例")} style={{ marginTop: "20px" }}>
        <Card>
          {cases.length === 0 ? (
            <EmptyState icon="" title={t("eval.no_cases", "暂无评测用例")} />
          ) : (
            <DataTable
              columns={[
                { key: "id", label: t("eval.case_id", "用例 ID"), width: "18%", render: (c: EvalCase) => <span style={s.monoText}>{c.id}</span> },
                { key: "name", label: t("eval.case_name", "名称"), width: "18%", render: (c: EvalCase) => <strong style={{ color: "var(--text-primary)" }}>{c.name}</strong> },
                { key: "category", label: t("eval.case_category", "类别"), width: "12%", render: (c: EvalCase) => c.category ? <Badge variant="info">{c.category}</Badge> : "-" },
                // ★ U11：服务端 EvalCase 无 description，预期行为在 expectedBehavior；
                // 展示用截断，完整文本在详情/运行结果中。
                { key: "expectedBehavior", label: t("eval.case_description", "描述"), width: "40%", render: (c: EvalCase) => <span style={{ color: "var(--text-secondary)", fontSize: "12px" }}>{c.expectedBehavior || c.input || "-"}</span> },
                { key: "difficulty", label: t("eval.difficulty", "难度"), width: "12%", render: (c: EvalCase) => c.difficulty ? <Badge variant={c.difficulty === "hard" ? "error" : c.difficulty === "medium" ? "warning" : "success"}>{c.difficulty}</Badge> : "-" },
              ]}
              data={cases}
              keyFn={(c) => c.id}
            />
          )}
        </Card>
      </Section>

      <Section title={t("eval.runs_title", "运行历史")} style={{ marginTop: "20px" }}>
        <Card>
          {runs.length === 0 ? (
            <EmptyState icon="" title={t("eval.no_runs", "暂无运行记录")} />
          ) : (
            <DataTable
              columns={[
                { key: "id", label: t("eval.run_id", "运行 ID"), width: "14%", render: (r: EvalRun) => <span style={s.monoText}>{r.id.slice(0, 12)}...</span> },
                { key: "name", label: t("eval.run_name", "名称"), width: "16%", render: (r: EvalRun) => <strong style={{ color: "var(--text-primary)" }}>{r.name || r.id}</strong> },
                {
                  // ★ U11：运行历史无 status 字段，按通过/失败数推导
                  key: "status", label: t("eval.status", "状态"), width: "12%",
                  render: (r: EvalRun) => <Badge variant={statusVariant(deriveRunStatus(r))}>{deriveRunStatus(r)}</Badge>,
                },
                {
                  key: "cases", label: t("eval.cases", "用例"), width: "12%",
                  render: (r: EvalRun) => <span style={s.monoText}>{r.totalCases}（{r.passed}/{r.failed}）</span>,
                },
                {
                  // ★ U11：服务端聚合为 averageScore（非单用例 score）
                  key: "score", label: t("eval.score", "平均得分"), width: "12%",
                  render: (r: EvalRun) => <strong style={{ color: scoreColor(r.averageScore) }}>{formatScore(r.averageScore)}</strong>,
                },
                {
                  key: "duration", label: t("eval.avg_duration", "平均耗时"), width: "12%",
                  render: (r: EvalRun) => formatMs(r.averageDurationMs),
                },
                { key: "timestamp", label: t("eval.created_at", "时间"), width: "14%", render: (r: EvalRun) => formatTime(r.timestamp, locale) },
                {
                  key: "actions", label: "", width: "10%",
                  render: (r: EvalRun) => (
                    <PrimaryButton small onClick={() => handleViewDetail(r.id)}>
                      {t("eval.view_details", "详情")}
                    </PrimaryButton>
                  ),
                },
              ]}
              data={runs}
              keyFn={(r) => r.id}
            />
          )}
        </Card>
      </Section>

      {detailRunId && (
        <Modal
          title={t("eval.run_details", "运行详情")}
          onClose={() => { setDetailRunId(null); setDetail(null); }}
          width={860}
          footer={<SecondaryButton onClick={() => { setDetailRunId(null); setDetail(null); }}>{t("eval.close", "关闭")}</SecondaryButton>}
        >
          {detailLoading ? (
            <div style={{ textAlign: "center", padding: "30px", color: "var(--text-muted)", fontSize: "13px" }}>{t("app.loading", "正在加载...")}</div>
          ) : detail ? (
            <div>
              {/* ★ U11：详情 = 运行级聚合统计（EvalRunSummary），非单用例字段 */}
              <div style={s.detailRow}>
                <div><span style={s.detailLabel}>{t("eval.run_id", "运行 ID")}:</span> <span style={s.detailValue}>{detail.id.slice(0, 16)}...</span></div>
                <div><span style={s.detailLabel}>{t("eval.run_name", "名称")}:</span> <span style={s.detailValue}>{detail.name || "-"}</span></div>
                <div><span style={s.detailLabel}>{t("eval.status", "状态")}:</span> <Badge variant={statusVariant(deriveRunStatus(detail))}>{deriveRunStatus(detail)}</Badge></div>
              </div>
              <div style={s.detailRow}>
                <div><span style={s.detailLabel}>{t("eval.cases", "用例")}:</span> <span style={s.detailValue}>{detail.totalCases}（通过 {detail.passed} / 失败 {detail.failed}）</span></div>
                <div><span style={s.detailLabel}>{t("eval.score", "平均得分")}:</span> <strong style={{ color: scoreColor(detail.averageScore) }}>{formatScore(detail.averageScore)}</strong></div>
                <div><span style={s.detailLabel}>{t("eval.avg_duration", "平均耗时")}:</span> <span style={s.detailValue}>{formatMs(detail.averageDurationMs)}</span></div>
                <div><span style={s.detailLabel}>{t("eval.tokens", "平均 Tokens")}:</span> <span style={s.detailValue}>{detail.averageTokensUsed}</span></div>
              </div>
              <div style={s.detailRow}>
                <div><span style={s.detailLabel}>{t("eval.tool_accuracy", "工具准确率")}:</span> <span style={s.detailValue}>{formatScore(detail.toolAccuracy)}</span></div>
                <div><span style={s.detailLabel}>{t("eval.hallucination_rate", "幻觉率")}:</span> <span style={s.detailValue}>{formatScore(detail.hallucinationRate)}</span></div>
                <div><span style={s.detailLabel}>{t("eval.created_at", "时间")}:</span> <span style={s.detailValue}>{formatTime(detail.timestamp, locale)}</span></div>
              </div>

              {detail.error && (
                <>
                  <div style={s.sectionTitle}>{t("eval.error", "错误")}</div>
                  <div style={{ ...s.detailBlock, color: "var(--error)" }}>{detail.error}</div>
                </>
              )}

              {detail.categoryBreakdown && Object.keys(detail.categoryBreakdown).length > 0 && (
                <>
                  <div style={s.sectionTitle}>{t("eval.category_breakdown", "分类统计")}</div>
                  <DataTable
                    columns={[
                      { key: "category", label: t("eval.case_category", "类别"), render: (row: { category: string; total: number; passed: number; averageScore: number }) => row.category },
                    ]}
                    data={Object.entries(detail.categoryBreakdown).map(([category, v]) => ({ category, ...v }))}
                    keyFn={(row) => row.category}
                  />
                </>
              )}

              {/* ★ U11：逐用例结果在 results[]（EvalResult），非平铺字段 */}
              {detail.results && detail.results.length > 0 ? (
                <>
                  <div style={s.sectionTitle}>{t("eval.results", "用例结果")}</div>
                  <DataTable
                    columns={[
                      { key: "caseName", label: t("eval.case_name", "用例"), render: (r: EvalResult) => <strong style={{ color: "var(--text-primary)" }}>{r.caseName || r.caseId}</strong> },
                      {
                        key: "taskCompleted", label: t("eval.task_completed", "完成"),
                        render: (r: EvalResult) => <Badge variant={r.taskCompleted ? "success" : "error"}>{r.taskCompleted ? t("eval.yes", "是") : t("eval.no", "否")}</Badge>,
                      },
                      { key: "score", label: t("eval.score", "得分"), render: (r: EvalResult) => <strong style={{ color: scoreColor(r.score) }}>{formatScore(r.score)}</strong> },
                      { key: "duration", label: t("eval.duration", "耗时"), render: (r: EvalResult) => formatMs(r.durationMs) },
                      { key: "tokens", label: t("eval.tokens", "Tokens"), render: (r: EvalResult) => <span style={s.monoText}>{r.tokensUsed}</span> },
                      { key: "error", label: t("eval.error", "错误"), render: (r: EvalResult) => r.error ? <span style={{ color: "var(--error)", fontSize: "12px" }}>{r.error}</span> : "-" },
                    ]}
                    data={detail.results}
                    keyFn={(r) => r.caseId}
                  />
                </>
              ) : (
                <div style={{ marginTop: "10px", color: "var(--text-muted)", fontSize: "12px" }}>{t("eval.no_results", "该运行无逐用例结果数据")}</div>
              )}
            </div>
          ) : (
            <div style={{ textAlign: "center", padding: "30px", color: "var(--text-muted)", fontSize: "13px" }}>{t("eval.no_details", "无详情数据")}</div>
          )}
        </Modal>
      )}
    </div>
  );
}
