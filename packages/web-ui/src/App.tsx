import React, { useState, useEffect, useCallback, Component, Suspense, type ReactNode } from "react";
import type { CSSProperties } from "react";

// 路由级懒加载 + 预加载：保留动态 import 的 thunk 引用，
// 认证后在浏览器空闲时主动触发高频页面（chat/dashboard/status）的 chunk 加载，
// 抵消用户首次点击时的 Suspense loading 闪烁。
type PreloadableComponent = React.LazyExoticComponent<React.ComponentType<any>> & { preload: () => Promise<unknown> };
function lazyWithPreload(factory: () => Promise<{ default: React.ComponentType<any> }>): PreloadableComponent {
  const Component = React.lazy(factory) as PreloadableComponent;
  Component.preload = factory;
  return Component;
}

const EvolutionDashboard = React.lazy(() => import("./EvolutionDashboard"));
const LLMConfig = React.lazy(() => import("./LLMConfig"));
const ChannelConfigPage = React.lazy(() => import("./ChannelConfig"));
const SkillsConfig = React.lazy(() => import("./SkillsConfig"));
const CLITerminal = React.lazy(() => import("./CLITerminal").then(m => ({ default: m.CLITerminal })));
const Dashboard = lazyWithPreload(() => import("./Dashboard"));
const BootstrapConfig = React.lazy(() => import("./BootstrapConfig").then(m => ({ default: m.BootstrapConfig })));
const StatusPage = lazyWithPreload(() => import("./StatusPage").then(m => ({ default: m.StatusPage })));
const LogsPage = React.lazy(() => import("./LogsPage").then(m => ({ default: m.LogsPage })));
const CronPage = React.lazy(() => import("./CronPage").then(m => ({ default: m.CronPage })));
const CanvasPage = React.lazy(() => import("./CanvasPage").then(m => ({ default: m.CanvasPage })));
const CanvasGraphPage = React.lazy(() => import("./CanvasGraphPage").then(m => ({ default: m.CanvasGraphPage })));
const WebChatPage = lazyWithPreload(() => import("./WebChatPage").then(m => ({ default: m.WebChatPage })));
const PluginsPage = React.lazy(() => import("./PluginsPage").then(m => ({ default: m.PluginsPage })));
const EventsPage = React.lazy(() => import("./EventsPage").then(m => ({ default: m.EventsPage })));
const PermissionsPage = React.lazy(() => import("./PermissionsPage").then(m => ({ default: m.PermissionsPage })));
const OpsPage = React.lazy(() => import("./OpsPage").then(m => ({ default: m.OpsPage })));
import { THEMES, getStoredThemeId, storeThemeId, getThemeById, applyThemeToDocument, type ThemeDefinition } from "./theme";
import { ToastContainer, showToast } from "./shared";
import { useApiCall } from "./useApiCall";
import { sessionsApi } from "./api-client";
import { sessionDisplayName } from "./session-display-name";
import { ICON_MAP, IconNewChat, IconChevronDown, IconChevronRight, IconChevronLeft, IconMenu, IconSearch, IconTranslate, IconPlus } from "./icons";
import { useTranslation, type Lang } from "./i18n";
import { onConnectivityChange } from "./pwa.ts";
import { useAppState } from "./AppStateContext.tsx";
import type { TabId, ConnectionStatus } from "./app-state.ts";

// Page components are loaded on demand (route-level code splitting) so the main
// bundle stays small. Each is a React.lazy dynamic import; the <Suspense> wrapping
// {renderPage()} shows a fallback while the chunk loads, and the per-page
// <ErrorBoundary> catches chunk load failures.
const SecretsManagerPage = React.lazy(() => import("./SecretsManagerPage"));
const DeadLetterQueuePage = React.lazy(() => import("./DeadLetterQueuePage"));
const ConfigRPCPage = React.lazy(() => import("./ConfigRPCPage"));
const SessionManagementPage = React.lazy(() => import("./SessionManagementPage"));
const SessionRetentionPage = React.lazy(() => import("./SessionRetentionPage"));
const FeatureFlagsPage = React.lazy(() => import("./FeatureFlagsPage"));
const ConfigMigrationPage = React.lazy(() => import("./ConfigMigrationPage"));
const ConfigDoctorPage = React.lazy(() => import("./ConfigDoctorPage"));
const HealthAggregatorPage = React.lazy(() => import("./HealthAggregatorPage"));
const MessageTemplatesPage = React.lazy(() => import("./MessageTemplatesPage"));
const ReplyReferencePage = React.lazy(() => import("./ReplyReferencePage"));
const QueueManagerPage = React.lazy(() => import("./QueueManagerPage"));
const FilesPage = React.lazy(() => import("./FilesPage").then(m => ({ default: m.FilesPage })));
const EnvPage = React.lazy(() => import("./EnvPage").then(m => ({ default: m.EnvPage })));
const ProfilesPage = React.lazy(() => import("./ProfilesPage").then(m => ({ default: m.ProfilesPage })));
const DocsPage = React.lazy(() => import("./DocsPage").then(m => ({ default: m.DocsPage })));
const AnalyticsPage = React.lazy(() => import("./AnalyticsPage").then(m => ({ default: m.AnalyticsPage })));
const PairingPage = React.lazy(() => import("./PairingPage").then(m => ({ default: m.PairingPage })));
const ChannelMessagesPage = React.lazy(() => import("./ChannelMessagesPage"));
const ObservabilityPage = React.lazy(() => import("./ObservabilityPage"));
const GuardrailsPage = React.lazy(() => import("./GuardrailsPage"));
const OverallSecurityPage = React.lazy(() => import("./OverallSecurityPage"));
const WorkboardPage = React.lazy(() => import("./WorkboardPage"));
const SteerPage = React.lazy(() => import("./SteerPage"));
const WorkspacePage = React.lazy(() => import("./WorkspacePage"));

const StreamViewPage = React.lazy(() => import("./StreamViewPage").then(m => ({ default: m.StreamViewPage })));
const TokenUsagePage = React.lazy(() => import("./TokenUsagePage"));
const InstallPolicyPage = React.lazy(() => import("./InstallPolicyPage"));
const TranscriptRedactorPage = React.lazy(() => import("./TranscriptRedactorPage"));
const ApprovalCenterPage = React.lazy(() => import("./ApprovalCenterPage"));
const MCPScannerPage = React.lazy(() => import("./MCPScannerPage"));
const MCPExternalPage = React.lazy(() => import("./MCPExternalPage"));
const VoiceConfigPage = React.lazy(() => import("./VoiceConfigPage").then(m => ({ default: m.VoiceConfigPage })));
const EnhancementHubPage = React.lazy(() => import("./EnhancementHubPage"));
const MemoryHubPage = React.lazy(() => import("./MemoryHubPage"));
const WebhooksPage = React.lazy(() => import("./WebhooksPage").then(m => ({ default: m.WebhooksPage })));
const SandboxManagerPage = React.lazy(() => import("./SandboxManagerPage"));
const EvalRunnerPage = React.lazy(() => import("./EvalRunnerPage"));
const SkillWorkshopPage = React.lazy(() => import("./SkillWorkshopPage"));
const MoaDashboardPage = React.lazy(() => import("./MoaDashboardPage"));
const A2APage = React.lazy(() => import("./A2APage"));
const ACPPage = React.lazy(() => import("./ACPPage"));
const KanbanBoardPage = React.lazy(() => import("./KanbanBoardPage"));
const ComputerUsePage = React.lazy(() => import("./ComputerUsePage"));
const ToolSearchPage = React.lazy(() => import("./ToolSearchPage"));
const EmailPage = React.lazy(() => import("./EmailPage").then(m => ({ default: m.EmailPage })));
const ReportingPage = React.lazy(() => import("./ReportingPage").then(m => ({ default: m.ReportingPage })));
const CommitmentsPage = React.lazy(() => import("./CommitmentsPage").then(m => ({ default: m.CommitmentsPage })));

interface NavGroup {
  id: string;
  i18nKey: string;
  iconId: string;
  items: NavItem[];
}

interface NavItem {
  id: TabId;
  i18nKey: string;
  iconId?: string;
}

const NAV_GROUPS: NavGroup[] = [
  {
    id: "main",
    i18nKey: "nav.main",
    iconId: "dashboard",
    items: [
      { id: "chat", i18nKey: "nav.chat", iconId: "chat" },
      { id: "status", i18nKey: "nav.status", iconId: "status" },
      { id: "dashboard", i18nKey: "nav.dashboard", iconId: "dashboard" },
    ],
  },
  {
    id: "system",
    i18nKey: "nav.system",
    iconId: "system",
    items: [
      { id: "events", i18nKey: "nav.events", iconId: "events" },
      { id: "skills", i18nKey: "nav.skills", iconId: "skills" },
      { id: "bootstrap", i18nKey: "nav.bootstrap", iconId: "bootstrap" },
      { id: "files", i18nKey: "nav.files", iconId: "files" },
      { id: "workspace", i18nKey: "nav.workspace", iconId: "files" },
      { id: "canvas", i18nKey: "nav.canvas", iconId: "canvas" },
      { id: "canvas-graph", i18nKey: "nav.canvas_graph", iconId: "canvas" },
      { id: "monitoring", i18nKey: "nav.monitoring", iconId: "monitoring" },
      { id: "observability" as TabId, i18nKey: "nav.observability", iconId: "observability" },
      { id: "analytics" as TabId, i18nKey: "nav.analytics", iconId: "analytics" },
      { id: "token-usage" as TabId, i18nKey: "nav.token_usage", iconId: "monitoring" },

      { id: "stream-view" as TabId, i18nKey: "nav.stream_view", iconId: "stream-view" },
      { id: "enhancement-hub" as TabId, i18nKey: "nav.enhancement_hub", iconId: "enhancement" },
      { id: "memory-hub" as TabId, i18nKey: "nav.memory_hub", iconId: "monitoring" },
      { id: "skill-workshop" as TabId, i18nKey: "nav.skill_workshop", iconId: "skills" },
      { id: "eval-runner", i18nKey: "nav.eval_runner", iconId: "monitoring" },
      { id: "acp" as TabId, i18nKey: "nav.acp", iconId: "plugins" },
      { id: "kanban-board" as TabId, i18nKey: "nav.kanban_board", iconId: "workboard" },
      { id: "tool-search" as TabId, i18nKey: "nav.tool_search", iconId: "monitoring" },
    ],
  },
  {
    id: "config",
    i18nKey: "nav.config",
    iconId: "settings",
    items: [
      { id: "plugins", i18nKey: "nav.plugins", iconId: "plugins" },
      { id: "permissions", i18nKey: "nav.permissions", iconId: "permissions" },
      { id: "cron", i18nKey: "nav.cron", iconId: "cron" },
      { id: "llm", i18nKey: "nav.llm", iconId: "llm" },
      { id: "channels", i18nKey: "nav.channels", iconId: "channels" },
      { id: "evolution", i18nKey: "nav.evolution", iconId: "evolution" },
      { id: "profiles" as TabId, i18nKey: "nav.profiles", iconId: "profiles" },
      { id: "workboard" as TabId, i18nKey: "nav.workboard", iconId: "workboard" },
      { id: "steer" as TabId, i18nKey: "nav.steer", iconId: "steer" },
      { id: "moa-dashboard" as TabId, i18nKey: "nav.moa_dashboard", iconId: "llm" },
      { id: "a2a" as TabId, i18nKey: "nav.a2a", iconId: "channels" },
    ],
  },
  {
    id: "security",
    i18nKey: "nav.security",
    iconId: "security",
    items: [
      { id: "overall-security" as TabId, i18nKey: "nav.overall_security", iconId: "security" },
      { id: "pairing" as TabId, i18nKey: "nav.pairing", iconId: "pairing" },
      { id: "secrets", i18nKey: "nav.secrets", iconId: "secrets" },
      { id: "dlq", i18nKey: "nav.dlq", iconId: "dlq" },
      { id: "feature-flags", i18nKey: "nav.feature_flags", iconId: "feature-flags" },
      { id: "guardrails" as TabId, i18nKey: "nav.guardrails", iconId: "guardrails" },
      { id: "install-policy" as TabId, i18nKey: "nav.install_policy", iconId: "permissions" },
      { id: "transcript-redactor" as TabId, i18nKey: "nav.transcript_redactor", iconId: "secrets" },
      { id: "approval-center" as TabId, i18nKey: "nav.approval_center", iconId: "permissions" },
      { id: "mcp-scanner" as TabId, i18nKey: "nav.mcp_scanner", iconId: "plugins" },
      { id: "mcp-external" as TabId, i18nKey: "nav.mcp_external", iconId: "plugins" },
      { id: "voice-settings" as TabId, i18nKey: "nav.voice_settings", iconId: "voice" },
    ],
  },
  {
    id: "admin",
    i18nKey: "nav.admin",
    iconId: "admin",
    items: [
      { id: "config-rpc", i18nKey: "nav.config_rpc", iconId: "config-rpc" },
      { id: "session-mgmt", i18nKey: "nav.session_mgmt", iconId: "retention" },
      { id: "session-retention" as TabId, i18nKey: "nav.session_retention", iconId: "retention" },
      { id: "config-migration", i18nKey: "nav.config_migration", iconId: "config-migration" },
      { id: "env", i18nKey: "nav.env", iconId: "env" },
      { id: "config-doctor", i18nKey: "nav.config_doctor", iconId: "config-doctor" },
      { id: "docs", i18nKey: "nav.docs", iconId: "docs" },
      { id: "sandbox-manager", i18nKey: "nav.sandbox_manager", iconId: "monitoring" },
    ],
  },
  {
    id: "health",
    i18nKey: "nav.health",
    iconId: "health",
    items: [
      { id: "health-aggregator", i18nKey: "nav.health_aggregator", iconId: "health-aggregator" },
      { id: "reply-refs", i18nKey: "nav.reply_refs", iconId: "reply-refs" },
      { id: "message-templates", i18nKey: "nav.templates", iconId: "message-templates" },
      { id: "message-queue", i18nKey: "nav.message_queue", iconId: "message-queue" },
      { id: "channel-messages", i18nKey: "nav.channel_messages", iconId: "channels" },
      { id: "webhooks" as TabId, i18nKey: "nav.webhooks", iconId: "channels" },
    ],
  },
  {
    id: "ops-group",
    i18nKey: "nav.ops",
    iconId: "ops",
    items: [
      { id: "ops", i18nKey: "nav.ops_page", iconId: "ops" },
      { id: "cli", i18nKey: "nav.cli", iconId: "cli" },
      { id: "computer-use" as TabId, i18nKey: "nav.computer_use", iconId: "ops" },
    ],
  },
  {
    id: "integrations",
    i18nKey: "nav.integrations",
    iconId: "channels",
    items: [
      { id: "email" as TabId, i18nKey: "nav.email", iconId: "email" },
      { id: "reporting" as TabId, i18nKey: "nav.reporting", iconId: "reporting" },
      { id: "commitments" as TabId, i18nKey: "nav.commitments", iconId: "commitments" },
    ],
  },
];

// ─── Session types ────────────────────────────────────────────

interface SessionSummary {
  sessionId: string;
  agentId?: string;
  updatedAt?: number;
  createdAt?: string;
  messageCount?: number;
  status?: string;
  preview?: string;
  customName?: string;
  title?: string;
  titleSource?: string;
  tokenEstimate?: number;
}

const SESSIONS_PAGE_SIZE = 10;
const SESSIONS_DEFAULT_SHOW = 3;

function normalizeSpaces(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function relativeTime(timestamp: number | undefined, t: (key: string, fallback?: string) => string): string {
  if (!timestamp) return "";
  const now = Date.now();
  const diff = now - new Date(timestamp).getTime();
  if (diff < 0) return "";
  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return t("sessions.just_now");
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t("sessions.minutes_ago").replace("{0}", String(minutes));
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("sessions.hours_ago").replace("{0}", String(hours));
  const days = Math.floor(hours / 24);
  return t("sessions.days_ago").replace("{0}", String(days));
}

function estimateTokens(text: string | undefined, messageCount: number | undefined): number {
  const charCount = (text || "").length;
  const msgCount = messageCount || 0;
  return Math.round((charCount / 4 + msgCount * 30) * 1.1);
}

function formatTokenCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1000000) return (n / 1000).toFixed(1) + "k";
  return (n / 1000000).toFixed(1) + "M";
}

// ─── Avatar types ─────────────────────────────────────────────

interface AvatarInfo {
  user: string;
  bot: string;
  userNickname: string;
  botNickname: string;
}

const DEFAULT_AVATARS: AvatarInfo = {
  user: "assets/images/user.png",
  bot: "assets/images/favicon-32x32.png",
  userNickname: "Me",
  botNickname: "EvoClaw",
};

// ─── Error Boundary ────────────────────────────────────────────

interface EBState { hasError: boolean; error: string }
class ErrorBoundary extends Component<{ children: ReactNode }, EBState> {
  state: EBState = { hasError: false, error: "" };
  static getDerivedStateFromError(e: Error) { return { hasError: true, error: e.message }; }
  render() {
    if (this.state.hasError) {
      return <div style={{ padding: 32, color: "#f85149", fontSize: 14, fontFamily: "monospace" }}>
        <h3>Render Error</h3><p>{this.state.error}</p>
        <button onClick={() => this.setState({ hasError: false, error: "" })} style={{ padding: "6px 16px", cursor: "pointer" }}>Retry</button>
      </div>;
    }
    return this.props.children;
  }
}

// ─── App Component ────────────────────────────────────────────

export default function App() {
  const { state, dispatch } = useAppState();

  // Global state wrappers (keeps the rest of the component code unchanged)
  const activeTab = state.activeTab;
  const setActiveTab = (tab: TabId) => dispatch({ type: "setActiveTab", tab });
  const activeSessionId = state.activeSessionId;
  const setActiveSessionId = (id: string | null) => dispatch({ type: "setActiveSession", sessionId: id });
  const setActiveSession = (id: string | null) => {
    setActiveSessionId(id);
    try {
      if (id) {
        localStorage.setItem("evoclaw_active_session", id);
      } else {
        localStorage.removeItem("evoclaw_active_session");
      }
    } catch { /* ignore */ }
  };
  const [newChatCounter, setNewChatCounter] = useState(0);
  const status = state.connectionStatus;
  const setStatus = (s: ConnectionStatus) => dispatch({ type: "setConnectionStatus", status: s });
  const authenticated = state.authenticated;
  const setAuthenticated = (v: boolean) => dispatch({ type: "setAuthenticated", authenticated: v });
  const [tokenInput, setTokenInput] = useState("");
  // ★ M3：错误令牌登录必须给出明确提示（此前只把 status 设回 online，页面毫无反馈）
  const [authError, setAuthError] = useState(false);

  // Global 401 interceptor: redirect to login when any API call returns 401
  useEffect(() => {
    const originalFetch = window.fetch;
    window.fetch = function (...args: Parameters<typeof fetch>) {
      return originalFetch.apply(this, args).then((response) => {
        if (response.status === 401) {
          // Clear cookie and auth state
          document.cookie = "web_ui_token=; path=/; max-age=0";
          setAuthenticated(false);
        }
        return response;
      });
    };
    return () => { window.fetch = originalFetch; };
  }, []);
  // PWA 离线信号：浏览器网络断开时（服务端可能正常），立即提示离线；
  // 恢复在线时置为 connecting，并立即重跑健康探测确认后恢复 online。
  useEffect(() => {
    const off = onConnectivityChange((online) => {
      if (online) { setStatus("connecting"); void checkAuth(); }
      else setStatus("offline");
    });
    return off;
  }, [setStatus]);
  const authChecked = state.authChecked;
  const setAuthChecked = (v: boolean) => dispatch({ type: "setAuthChecked", checked: v });
  const [avatars, setAvatars] = useState<AvatarInfo>(DEFAULT_AVATARS);
  const [showAvatarEditor, setShowAvatarEditor] = useState(false);
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [currentTheme, setCurrentTheme] = useState<ThemeDefinition>(() => getThemeById(getStoredThemeId()));
  const [showThemePicker, setShowThemePicker] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [sidebarSearch, setSidebarSearch] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Session list state
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [sessionsVisible, setSessionsVisible] = useState(SESSIONS_DEFAULT_SHOW);
  const [hoveredSessionId, setHoveredSessionId] = useState<string | null>(null);
  const [sessionSearch, setSessionSearch] = useState("");
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const renameInputRef = React.useRef<HTMLInputElement>(null);
  const { call: callApi } = useApiCall();

  const { lang, setLang, t } = useTranslation();

  useEffect(() => { checkAuth(); }, []);
  // 认证后空闲预加载高频页面 chunk，抵消首屏点击的 Suspense loading 闪烁
  useEffect(() => {
    if (!authenticated) return;
    const preload = () => {
      Dashboard.preload();
      WebChatPage.preload();
      StatusPage.preload();
    };
    const w = window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof w.requestIdleCallback === "function") {
      const id = w.requestIdleCallback(preload, { timeout: 2000 });
      return () => w.cancelIdleCallback?.(id);
    }
    const timer = setTimeout(preload, 800);
    return () => clearTimeout(timer);
  }, [authenticated]);
  useEffect(() => { applyThemeToDocument(currentTheme); }, [currentTheme]);

  // Global styles — injected once
  useEffect(() => {
    const styleId = "EvoClaw-global-styles";
    if (document.getElementById(styleId)) return;
    const style = document.createElement("style");
    style.id = styleId;
    style.textContent = GLOBAL_CSS;
    document.head.appendChild(style);
  }, []);

  // Load sessions
  useEffect(() => {
    if (!authenticated) return;
    fetchSessions();
  }, [authenticated]);

  async function fetchSessions() {
    const result = await callApi(
      () => sessionsApi.list(),
      { errorMessage: t("sessions.load_failed", "加载会话列表失败"), silent: true },
    );
    if (result && result.success) {
      const raw = result.sessions || [];
      const list: SessionSummary[] = raw.map((s) => ({
        sessionId: s.sessionId || "",
        agentId: s.agentId,
        updatedAt: s.updatedAt ? new Date(s.updatedAt).getTime() : undefined,
        createdAt: s.createdAt,
        messageCount: s.turnCount || 0,
        status: s.status,
        preview: s.preview || "",
        customName: s.customName || "",
        title: s.title || "",
        titleSource: s.titleSource || "",
        tokenEstimate: estimateTokens(s.preview || "", s.turnCount || 0),
      }));
      list.sort((a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime());
      setSessions(list);
      if (activeSessionId && !list.some(s => s.sessionId === activeSessionId)) {
        if (list.length > 0) {
          setActiveSession(list[0].sessionId);
        } else {
          setActiveSession(null);
        }
      } else if (!activeSessionId && list.length > 0) {
        setActiveSession(list[0].sessionId);
      }
    }
    setSessionsLoaded(true);
  }

  async function createSession() {
    const result = await callApi(
      () => sessionsApi.create("default"),
      { errorMessage: t("sessions.create_failed", "创建会话失败") },
    );
    if (result && (result.success || result.sessionId)) {
      const s = result.session;
      const entry: SessionSummary = {
        sessionId: s?.sessionId || result.sessionId || "",
        preview: "",
        messageCount: 0,
        status: "active",
        createdAt: new Date().toISOString(),
      };
      setSessions(prev => [entry, ...prev]);
      setActiveSession(entry.sessionId);
      setNewChatCounter(prev => prev + 1);
      setActiveTab("chat");
      setMobileMenuOpen(false);
    }
  }

  async function deleteSession(sessionId: string) {
    await callApi(
      () => sessionsApi.delete("default", sessionId),
      {
        errorMessage: t("sessions.delete_failed", "删除会话失败"),
        successMessage: t("sessions.deleted", "已删除"),
      },
    );
    setSessions(prev => {
      const remaining = prev.filter(s => s.sessionId !== sessionId);
      if (activeSessionId === sessionId) {
        setActiveSession(remaining.length > 0 ? remaining[0].sessionId : null);
      }
      if (remaining.length === 0) {
        setNewChatCounter(prev => prev + 1);
      }
      return remaining;
    });
    setDeleteConfirmId(null);
  }

  function startRename(sessionId: string, currentName: string) {
    setRenamingSessionId(sessionId);
    setRenameValue(currentName);
    setTimeout(() => renameInputRef.current?.focus(), 0);
  }

  function commitRename() {
    if (!renamingSessionId || !renameValue.trim()) {
      setRenamingSessionId(null);
      return;
    }
    const newName = renameValue.trim();
    const sessionId = renamingSessionId;
    callApi(
      () => sessionsApi.rename("default", sessionId, newName),
      {
        errorMessage: t("sessions.rename_failed", "重命名失败"),
        optimistic: () => setSessions(prev => prev.map(s =>
          s.sessionId === sessionId ? { ...s, customName: newName } : s
        )),
        rollback: () => setSessions(prev => prev.map(s =>
          s.sessionId === sessionId ? { ...s, customName: undefined } : s
        )),
      },
    );
    setRenamingSessionId(null);
  }

  function cancelRename() {
    setRenamingSessionId(null);
    setRenameValue("");
  }

  function handleLoadMoreSessions() {
    setSessionsVisible(prev => Math.min(prev + SESSIONS_PAGE_SIZE, sessions.length));
  }

  function handleNewSession() {
    createSession();
  }

  function handleSessionClick(sessionId: string) {
    setActiveSession(sessionId);
    setActiveTab("chat");
    setMobileMenuOpen(false);
  }

  function switchTheme(themeId: string) {
    const theme = getThemeById(themeId);
    setCurrentTheme(theme);
    storeThemeId(themeId);
    setShowThemePicker(false);
  }

  function switchLang(l: Lang) {
    setLang(l);
  }

  async function checkAuth() {
    try {
      const res = await fetch("/api/auth/check");
      if (res.ok) { setStatus("online"); setAuthenticated(true); }
      else { setAuthenticated(false); setStatus("online"); }
    } catch { setStatus("offline"); setAuthenticated(false); }
    setAuthChecked(true);
  }

  async function submitToken() {
    if (!tokenInput.trim()) return;
    try {
      const secureFlag = typeof window !== "undefined" && window.location.protocol === "https:" ? "; Secure" : "";
      document.cookie = `web_ui_token=${encodeURIComponent(tokenInput.trim())}; path=/; max-age=86400; SameSite=Lax${secureFlag}`;
      const res = await fetch("/api/auth/check");
      if (res.ok) {
        setAuthenticated(true); setStatus("online"); setTokenInput(""); setAuthError(false);
      } else {
        document.cookie = "web_ui_token=; path=/; max-age=0";
        setStatus("online");
        setAuthError(true);
      }
    } catch { setStatus("offline"); setAuthError(false); }
  }

  async function loadAvatars() {
    try {
      const res = await fetch("/api/config/avatars");
      if (res.ok) {
        const data = await res.json();
        if (data.avatars) setAvatars({ ...DEFAULT_AVATARS, ...data.avatars });
      }
    } catch { /* use defaults */ }
  }

  useEffect(() => { if (authenticated) loadAvatars(); }, [authenticated]);

  async function saveAvatars(updated: AvatarInfo) {
    // Revoke old blob URLs to prevent memory leaks
    for (const key of ["user", "bot"] as const) {
      const oldUrl = avatars[key];
      const newUrl = updated[key];
      if (oldUrl !== newUrl && oldUrl.startsWith("blob:")) {
        try { URL.revokeObjectURL(oldUrl); } catch {}
      }
    }
    try {
      await fetch("/api/config/avatars", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ avatars: updated }) });
    } catch { /* save locally */ }
    setAvatars(updated);
  }

  function handleAvatarUpload(target: "user" | "bot") {
    fileInputRef.current?.setAttribute("data-target", target);
    fileInputRef.current?.click();
  }

  function onFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setAvatarFile(file);
    setShowAvatarEditor(true);
  }

  function applyAvatar() {
    if (!avatarFile) return;
    const url = URL.createObjectURL(avatarFile);
    const target = fileInputRef.current?.getAttribute("data-target") as "user" | "bot" || "user";
    saveAvatars({ ...avatars, [target]: url });
    setShowAvatarEditor(false);
    setAvatarFile(null);
  }

  function toggleGroup(groupId: string) {
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId); else next.add(groupId);
      return next;
    });
  }

  const filteredGroups = NAV_GROUPS.map(group => ({
    ...group,
    items: sidebarSearch
      ? group.items.filter(item => t(item.i18nKey).toLowerCase().includes(sidebarSearch.toLowerCase()))
      : group.items,
  })).filter(group => group.items.length > 0);

  // ─── Auth screens ────────────────────────────

  if (!authChecked) {
    return (
      <div style={css.loadingScreen}>
        <img src="/assets/images/favicon-48x48.png" alt="EvoClaw" style={{ height: "36px", marginBottom: "12px" }} />
        <SpinnerPulse />
      </div>
    );
  }

  if (!authenticated) {
    return (
      <div style={css.authScreen}>
        <div style={css.authCard}>
          <img src="/assets/images/favicon-48x48.png" alt="EvoClaw" style={{ height: "32px", marginBottom: "8px" }} />
          <p style={{ color: "var(--text-muted)", fontSize: "13px", marginBottom: "20px" }}>
            {t("app.auth.desc")}
          </p>
          <input
            type="password"
            style={css.authInput}
            value={tokenInput}
            onChange={e => setTokenInput(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") submitToken(); }}
            placeholder={t("app.auth.placeholder")}
            autoFocus
          />
          <button style={css.authBtn} onClick={submitToken}>{t("app.auth.btn")}</button>
          {authError && (
            <p role="alert" style={{ color: "var(--error)", fontSize: "12px", marginTop: "14px" }}>
              {t("app.auth.error")}
            </p>
          )}
          {status === "offline" && (
            <p style={{ color: "var(--error)", fontSize: "12px", marginTop: "14px" }}>
              {t("app.auth.error")}
            </p>
          )}
        </div>
      </div>
    );
  }

  // ─── Main layout ─────────────────────────────

  const sidebarW = sidebarCollapsed ? 56 : 240;
  const showMobileSidebar = mobileMenuOpen && !sidebarCollapsed;

  function renderPage() {
    // Pass sessionId to WebChatPage with unique key for remount
    if (activeTab === "chat") {
      const chatKey = "webchat-main";
      return <ErrorBoundary>{React.createElement(WebChatPage as any, {
        key: chatKey,
        sessionId: activeSessionId,
        avatars,
        onSessionCreated: (sid: string) => { setActiveSession(sid); fetchSessions(); },
        onSessionUpdated: () => { fetchSessions(); },
      })}</ErrorBoundary>;
    }
    switch (activeTab) {
      case "status": return <ErrorBoundary><StatusPage /></ErrorBoundary>;
      case "dashboard": return <ErrorBoundary><Dashboard /></ErrorBoundary>;
      case "events": return <ErrorBoundary><EventsPage /></ErrorBoundary>;
      case "skills": return <ErrorBoundary><SkillsConfig /></ErrorBoundary>;
      case "bootstrap": return <ErrorBoundary><BootstrapConfig /></ErrorBoundary>;
      case "canvas": return <ErrorBoundary><CanvasPage /></ErrorBoundary>;
      case "files": return <ErrorBoundary><FilesPage /></ErrorBoundary>;
      case "workspace": return <ErrorBoundary><WorkspacePage /></ErrorBoundary>;
      case "canvas-graph": return <ErrorBoundary><CanvasGraphPage /></ErrorBoundary>;
      case "monitoring": return <ErrorBoundary><LogsPage /></ErrorBoundary>;
      case "plugins": return <ErrorBoundary><PluginsPage /></ErrorBoundary>;
      case "permissions": return <ErrorBoundary><PermissionsPage /></ErrorBoundary>;
      case "cron": return <ErrorBoundary><CronPage /></ErrorBoundary>;
      case "llm": return <ErrorBoundary><LLMConfig /></ErrorBoundary>;
      case "channels": return <ErrorBoundary><ChannelConfigPage /></ErrorBoundary>;
      case "evolution": return <ErrorBoundary><EvolutionDashboard /></ErrorBoundary>;
      case "profiles": return <ErrorBoundary><ProfilesPage /></ErrorBoundary>;
      case "ops": return <ErrorBoundary><OpsPage /></ErrorBoundary>;
      case "cli": return <ErrorBoundary><CLITerminal /></ErrorBoundary>;
      case "secrets": return <ErrorBoundary><SecretsManagerPage /></ErrorBoundary>;
      case "dlq": return <ErrorBoundary><DeadLetterQueuePage /></ErrorBoundary>;
      case "config-rpc": return <ErrorBoundary><ConfigRPCPage /></ErrorBoundary>;
      case "session-mgmt": return <ErrorBoundary><SessionManagementPage /></ErrorBoundary>;
      case "session-retention": return <ErrorBoundary><SessionRetentionPage /></ErrorBoundary>;
      case "feature-flags": return <ErrorBoundary><FeatureFlagsPage /></ErrorBoundary>;
      case "config-migration": return <ErrorBoundary><ConfigMigrationPage /></ErrorBoundary>;
      case "env": return <ErrorBoundary><EnvPage /></ErrorBoundary>;
      case "config-doctor": return <ErrorBoundary><ConfigDoctorPage /></ErrorBoundary>;
      case "docs": return <ErrorBoundary><DocsPage /></ErrorBoundary>;
      case "health-aggregator": return <ErrorBoundary><HealthAggregatorPage /></ErrorBoundary>;
      case "message-templates": return <ErrorBoundary><MessageTemplatesPage /></ErrorBoundary>;
      case "reply-refs": return <ErrorBoundary><ReplyReferencePage /></ErrorBoundary>;
      case "message-queue": return <ErrorBoundary><QueueManagerPage /></ErrorBoundary>;
      case "channel-messages": return <ErrorBoundary><ChannelMessagesPage /></ErrorBoundary>;
      case "observability": return <ErrorBoundary><ObservabilityPage /></ErrorBoundary>;
      case "analytics": return <ErrorBoundary><AnalyticsPage /></ErrorBoundary>;
      case "guardrails": return <ErrorBoundary><GuardrailsPage /></ErrorBoundary>;
      case "overall-security": return <ErrorBoundary><OverallSecurityPage /></ErrorBoundary>;
      case "pairing": return <ErrorBoundary><PairingPage /></ErrorBoundary>;
      case "workboard": return <ErrorBoundary><WorkboardPage /></ErrorBoundary>;
      case "steer": return <ErrorBoundary><SteerPage /></ErrorBoundary>;

      case "stream-view": return <ErrorBoundary><StreamViewPage /></ErrorBoundary>;
      case "token-usage": return <ErrorBoundary><TokenUsagePage /></ErrorBoundary>;
      case "install-policy": return <ErrorBoundary><InstallPolicyPage /></ErrorBoundary>;
      case "transcript-redactor": return <ErrorBoundary><TranscriptRedactorPage /></ErrorBoundary>;
      case "approval-center": return <ErrorBoundary><ApprovalCenterPage /></ErrorBoundary>;
      case "mcp-scanner": return <ErrorBoundary><MCPScannerPage /></ErrorBoundary>;
      case "mcp-external": return <ErrorBoundary><MCPExternalPage /></ErrorBoundary>;
      case "voice-settings": return <ErrorBoundary><VoiceConfigPage /></ErrorBoundary>;
      case "enhancement-hub": return <ErrorBoundary><EnhancementHubPage /></ErrorBoundary>;
      case "memory-hub": return <ErrorBoundary><MemoryHubPage /></ErrorBoundary>;
      case "skill-workshop": return <ErrorBoundary><SkillWorkshopPage /></ErrorBoundary>;
      case "webhooks": return <ErrorBoundary><WebhooksPage /></ErrorBoundary>;
      case "sandbox-manager": return <ErrorBoundary><SandboxManagerPage /></ErrorBoundary>;
      case "eval-runner": return <ErrorBoundary><EvalRunnerPage /></ErrorBoundary>;
      case "moa-dashboard": return <ErrorBoundary><MoaDashboardPage /></ErrorBoundary>;
      case "a2a": return <ErrorBoundary><A2APage /></ErrorBoundary>;
      case "acp": return <ErrorBoundary><ACPPage /></ErrorBoundary>;
      case "kanban-board": return <ErrorBoundary><KanbanBoardPage /></ErrorBoundary>;
      case "computer-use": return <ErrorBoundary><ComputerUsePage /></ErrorBoundary>;
      case "tool-search": return <ErrorBoundary><ToolSearchPage /></ErrorBoundary>;
      case "email": return <ErrorBoundary><EmailPage /></ErrorBoundary>;
      case "reporting": return <ErrorBoundary><ReportingPage /></ErrorBoundary>;
      case "commitments": return <ErrorBoundary><CommitmentsPage /></ErrorBoundary>;
      default: return <ErrorBoundary><WebChatPage /></ErrorBoundary>;
    }
  }

  function handleNavClick(id: TabId) {
    if (id === "chat" && activeTab === "chat") return; // stay
    setActiveTab(id);
    // Don't clear activeSession when navigating away — preserve it so returning to chat restores the session
    setMobileMenuOpen(false);
  }

  // resolve icon for nav item
  function navIcon(iconId: string) {
    const C = ICON_MAP[iconId];
    return C ? <C size={16} /> : <span style={css.navItemDot} />;
  }

  return (
    <div style={css.layoutContainer}>
      <ToastContainer />

      {/* Delete session inline confirmation is handled within session list */}

      {/* Mobile overlay */}
      {showMobileSidebar && (
        <div style={css.mobileOverlay} onClick={() => setMobileMenuOpen(false)} />
      )}

      {/* Header */}
      <header style={css.header}>
        <div style={css.headerLeft}>
          <button className="EvoClaw-menu-btn" style={css.menuBtn} onClick={() => { if (sidebarCollapsed) setSidebarCollapsed(false); setMobileMenuOpen(!mobileMenuOpen); }} title={t("sidebar.toggle_menu")}>
            <IconMenu size={18} />
          </button>
          <img src="/assets/images/favicon-48x48.png" alt="EvoClaw" style={css.headerLogo} />
          <span className="EvoClaw-header-title" style={css.headerTitle}><span style={{ color: "#f0f0f0" }}>Evo</span>Claw</span>
        </div>
        <div style={css.headerRight}>
          {/* Language switcher */}
          <button
            style={{ ...css.headerBtn, display: "flex", alignItems: "center", gap: 4 }}
            onClick={() => switchLang(lang === "zh" ? "en" : "zh")}
            title={t("lang.label")}
          >
            <IconTranslate size={14} />
            <span className="nav-label-text">{t("lang.switch")}</span>
          </button>

          {/* Theme picker */}
          <div style={{ position: "relative" }}>
            <button style={css.headerBtn} onClick={() => setShowThemePicker(!showThemePicker)} title={t("theme.change")}>
              <span style={{ display: "inline-block", width: 10, height: 10, borderRadius: "50%", background: currentTheme.colors.accent, marginRight: 5 }} />
              <span className="nav-label-text">{currentTheme.name}</span>
            </button>
            {showThemePicker && (
              <div style={css.themeDropdown}>
                {THEMES.map(tt => (
                  <button
                    key={tt.id}
                    style={{
                      ...css.themeOption,
                      background: currentTheme.id === tt.id ? "var(--accent-bg)" : "transparent",
                      color: currentTheme.id === tt.id ? "var(--accent)" : "var(--text-secondary)",
                    }}
                    onClick={() => switchTheme(tt.id)}
                  >
                    <span style={{ display: "inline-block", width: 10, height: 10, borderRadius: "50%", background: tt.colors.accent, marginRight: 6 }} />
                    {t("theme." + tt.id as any)}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Status badge */}
          <div style={statusBadge(status)}>
            {status === "online" ? t("app.online") : status === "connecting" ? t("app.connecting") : t("app.offline")}
          </div>

          {/* Profile */}
          <button style={css.headerBtn} onClick={() => setShowAvatarEditor(!showAvatarEditor)} title={t("profile.edit")}>
            <span style={{ fontSize: 14 }}>&#9881;</span>
          </button>
        </div>
      </header>

      {/* Avatar Editor */}
      {showAvatarEditor && (
        <div style={css.avatarEditor}>
          <div style={css.avatarRow}>
            <span style={css.avatarLabel}>{t("profile.your_avatar")}:</span>
            <img src={avatars.user} style={css.avatarPreview} alt="user" />
            <button style={css.avatarActionBtn} onClick={() => handleAvatarUpload("user")}>{t("profile.change")}</button>
            <input style={css.nickInput} value={avatars.userNickname} onChange={e => saveAvatars({ ...avatars, userNickname: e.target.value })} placeholder={t("profile.nickname")} />
          </div>
          <div style={css.avatarRow}>
            <span style={css.avatarLabel}>{t("profile.bot_avatar")}:</span>
            <img src={avatars.bot} style={css.avatarPreview} alt="bot" />
            <button style={css.avatarActionBtn} onClick={() => handleAvatarUpload("bot")}>{t("profile.change")}</button>
            <input style={css.nickInput} value={avatars.botNickname} onChange={e => saveAvatars({ ...avatars, botNickname: e.target.value })} placeholder={t("profile.nickname")} />
          </div>
          <input ref={fileInputRef} type="file" accept="image/*" style={{ display: "none" }} onChange={onFileSelected} />
          {avatarFile && (
            <div style={{ marginTop: 6, display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{t("profile.selected")}: {avatarFile.name}</span>
              <button style={css.avatarActionBtn} onClick={applyAvatar}>{t("profile.apply")}</button>
            </div>
          )}
          <button style={{ ...css.avatarActionBtn, marginTop: 4 }} onClick={() => setShowAvatarEditor(false)}>{t("profile.close")}</button>
        </div>
      )}

      {/* Body: Sidebar + Content */}
      <div style={css.body}>
        <aside
          style={{
            ...css.sidebar,
            width: sidebarCollapsed ? 56 : 240,
            minWidth: sidebarCollapsed ? 56 : 240,
          }}
          className={`EvoClaw-sidebar${showMobileSidebar ? " sidebar-mobile-open" : ""}`}
        >
          {!sidebarCollapsed && (
            <div style={css.sidebarInner}>
              {/* Search */}
              <div style={css.sidebarSearchWrap}>
                <IconSearch size={14} style={{ position: "absolute", left: 20, top: 16, color: "var(--text-muted)", pointerEvents: "none" as const }} />
                <input
                  id="evoclaw-sidebar-search"
                  name="sidebar_search"
                  type="search"
                  style={css.sidebarSearch}
                  value={sidebarSearch}
                  onChange={e => setSidebarSearch(e.target.value)}
                  placeholder={t("sidebar.search")}
                  autoComplete="off"
                  data-lpignore="true"
                  data-1p-ignore
                  data-form-type="other"
                />
              </div>

              <nav className="sidebar-scroll" style={css.sidebarNav}>
                {/* ── Sessions above MAIN ── */}
                {sessionsLoaded && sessions.length > 0 && (
                  <div style={css.sessionSection}>
                    <div style={css.sessionSectionHeader} onClick={() => toggleGroup("sessions")}>
                      {(() => { const ChatIcon = ICON_MAP["chat"]; return ChatIcon ? <ChatIcon size={14} style={{ opacity: 0.8 }} /> : null; })()}
                      <span style={css.navGroupLabel}>{t("sessions.title")}</span>
                      <span style={{ ...css.navChevron, marginLeft: "auto" }} dangerouslySetInnerHTML={{ __html: collapsedGroups.has("sessions") ? "&#9660;" : "&#9654;" }} />
                    </div>

                    {!collapsedGroups.has("sessions") && (
                      <>
                        {/* Session search box */}
                        <div style={css.sessionSearchWrap}>
                          <IconSearch size={12} style={{ position: "absolute", left: 8, top: 9, color: "var(--text-muted)", pointerEvents: "none" as const }} />
                          <input
                            style={css.sessionSearchInput}
                            type="search"
                            value={sessionSearch}
                            onChange={e => setSessionSearch(e.target.value)}
                            placeholder={t("sessions.search")}
                            autoComplete="off"
                            data-lpignore="true"
                            data-1p-ignore
                            data-form-type="other"
                          />
                        </div>

                        {/* New Chat button */}
                        <div style={css.sessionActionsRow}>
                          <button
                            style={{ ...css.sessionActionBtn, color: "var(--accent)" }}
                            onClick={createSession}
                          >
                            <IconNewChat size={14} />
                            {t("nav.new_chat")}
                          </button>
                        </div>

                        {sessions
                          .filter(sess => {
                            if (!sessionSearch.trim()) return true;
                            const q = sessionSearch.toLowerCase();
                            const name = (sess.customName || sess.title || sess.preview || sess.sessionId).toLowerCase();
                            return name.includes(q);
                          })
                          .slice(0, sessionsVisible)
                          .map(sess => {
                          const isActive = activeSessionId === sess.sessionId && activeTab === "chat";
                          const isRenaming = renamingSessionId === sess.sessionId;
                          const isConfirmingDelete = deleteConfirmId === sess.sessionId;
                          const displayName = sessionDisplayName(sess, normalizeSpaces);
                          const timeStr = relativeTime(sess.updatedAt, t);
                          const tokenStr = formatTokenCount(sess.tokenEstimate || estimateTokens(sess.preview, sess.messageCount));

                          return (
                            <div
                              key={sess.sessionId}
                              style={sessionItemContainerStyle(isActive)}
                              onMouseEnter={() => setHoveredSessionId(sess.sessionId)}
                              onMouseLeave={() => { setHoveredSessionId(null); if (deleteConfirmId === sess.sessionId) setDeleteConfirmId(null); }}
                            >
                              {isConfirmingDelete ? (
                                <div style={css.inlineDeleteConfirm}>
                                  <span style={{ fontSize: 10, color: "var(--error, #da3633)", flex: 1 }}>{t("sessions.confirm_delete_inline")}</span>
                                  <button style={css.inlineYesBtn} onClick={() => deleteSession(sess.sessionId)}>{t("sessions.yes")}</button>
                                  <button style={css.inlineNoBtn} onClick={() => setDeleteConfirmId(null)}>{t("sessions.no")}</button>
                                </div>
                              ) : (
                                <>
                                  <span
                                    style={sessionItemClickStyle}
                                    onClick={() => handleSessionClick(sess.sessionId)}
                                    onDoubleClick={() => startRename(sess.sessionId, sess.customName || displayName)}
                                    title={sess.customName || sess.title || sess.preview || sess.sessionId}
                                  >
                                    {(() => { const ChatIcon = ICON_MAP["chat"]; return ChatIcon ? <ChatIcon size={13} style={{ opacity: isActive ? 1 : 0.5, flexShrink: 0 }} /> : null; })()}
                                    <div style={css.sessionInfoWrap}>
                                      {isRenaming ? (
                                        <input
                                          ref={renameInputRef}
                                          style={css.renameInput}
                                          value={renameValue}
                                          onChange={e => setRenameValue(e.target.value)}
                                          onKeyDown={e => {
                                            if (e.key === "Enter") commitRename();
                                            if (e.key === "Escape") cancelRename();
                                          }}
                                          onBlur={commitRename}
                                          placeholder={t("sessions.rename_placeholder")}
                                          onClick={e => e.stopPropagation()}
                                        />
                                      ) : (
                                        <span style={sessionLabelStyle}>{displayName}</span>
                                      )}
                                      <div style={css.sessionMetaRow}>
                                        {sess.messageCount != null && sess.messageCount > 0 && (
                                          <span style={css.sessionMetaTag}>{sess.messageCount} {t("sessions.messages")}</span>
                                        )}
                                        {timeStr && (
                                          <span style={css.sessionMetaTag}>{timeStr}</span>
                                        )}
                                        <span style={css.sessionMetaTag}>~{tokenStr} {t("sessions.tokens")}</span>
                                      </div>
                                    </div>
                                  </span>
                                  <button
                                    style={sessionDeleteBtnStyle(hoveredSessionId === sess.sessionId)}
                                    onClick={(e) => { e.stopPropagation(); setDeleteConfirmId(sess.sessionId); }}
                                    title={t("sessions.delete_session")}
                                  >
                                    &#10005;
                                  </button>
                                </>
                              )}
                            </div>
                          );
                        })}
                        {sessionsVisible < sessions.length && (
                          <button style={css.loadMoreBtn} onClick={handleLoadMoreSessions}>
                            <IconPlus size={12} />
                            {t("sessions.load_more")} ({sessions.length - sessionsVisible} {t("sessions.remaining")})
                          </button>
                        )}
                        {sessionsVisible > SESSIONS_DEFAULT_SHOW && (
                          <button style={css.loadMoreBtn} onClick={() => setSessionsVisible(SESSIONS_DEFAULT_SHOW)}>
                            &#9650; {t("sessions.collapse_show_3")}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}

                {/* New Chat when no sessions */}
                {sessionsLoaded && sessions.length === 0 && (
                  <button
                    style={{ ...navItemStyle(false), color: "var(--accent)", fontWeight: 600, margin: "4px 0" }}
                    onClick={createSession}
                  >
                    <IconNewChat size={15} />
                    {t("nav.new_chat")}
                  </button>
                )}

                {/* ── MAIN group ── */}
                <div style={css.navGroup}>
                  <div style={css.navGroupHeaderStatic} onClick={() => toggleGroup("main")}>
                    {navIcon("dashboard")}
                    <span style={css.navGroupLabel}>{t("nav.main")}</span>
                    <span style={{ ...css.navChevron, marginLeft: "auto" }} dangerouslySetInnerHTML={{ __html: collapsedGroups.has("main") ? "&#9660;" : "&#9654;" }} />
                  </div>

                  {!collapsedGroups.has("main") && (
                    <>
                      {filteredGroups.find(g => g.id === "main")?.items
                        .filter(item => item.id !== "chat")
                        .map(item => (
                          <button
                            key={item.id}
                            style={navItemStyle(item.id === activeTab)}
                            onClick={() => handleNavClick(item.id)}
                          >
                            {navIcon(item.id)}
                            <span className="nav-label-text">{t(item.i18nKey)}</span>
                          </button>
                        ))}
                    </>
                  )}
                </div>

                {/* ── Other nav groups ── */}
                {filteredGroups.filter(g => g.id !== "main").map(group => {
                  const isCollapsed = collapsedGroups.has(group.id);
                  return (
                    <div key={group.id} style={css.navGroup}>
                      <button
                        style={css.navGroupHeader}
                        onClick={() => toggleGroup(group.id)}
                        title={t(group.i18nKey)}
                      >
                        {navIcon(group.iconId)}
                        <span style={css.navGroupLabel}>{t(group.i18nKey)}</span>
                        <span style={{ ...css.navChevron, marginLeft: "auto" }} dangerouslySetInnerHTML={{ __html: isCollapsed ? "&#9660;" : "&#9654;" }} />
                      </button>
                      {!isCollapsed && group.items.map(item => {
                        const ItemIcon = item.iconId ? ICON_MAP[item.iconId] : null;
                        return (
                          <button
                            key={item.id}
                            style={navItemStyle(item.id === activeTab)}
                            onClick={() => handleNavClick(item.id)}
                          >
                            {ItemIcon ? <ItemIcon size={15} style={{ opacity: item.id === activeTab ? 1 : 0.6 }} /> : <span style={navDotStyle(item.id === activeTab)} />}
                            <span className="nav-label-text">{t(item.i18nKey)}</span>
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </nav>
            </div>
          )}

          {/* Collapse toggle at bottom */}
          <button
            style={css.sidebarToggle}
            onClick={() => { setSidebarCollapsed(!sidebarCollapsed); setCollapsedGroups(new Set()); }}
            title={sidebarCollapsed ? t("sidebar.expand") : t("sidebar.collapse")}
          >
            <span style={{ fontSize: 14, transform: sidebarCollapsed ? "rotate(180deg)" : "none", display: "inline-block", transition: "transform 0.2s" }}>
              &#9654;&#9654;
            </span>
          </button>
        </aside>

        {/* Main Content */}
        <main style={css.mainContent}>
          <GlobalBanner status={status} error={state.globalError} onClearError={() => dispatch({ type: "clearGlobalError" })} t={t} />
          <Suspense fallback={<PageLoading />}>{renderPage()}</Suspense>
        </main>
      </div>
    </div>
  );
}

// ─── Page loading fallback (route-level lazy chunks) ────────

function PageLoading() {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "60vh", color: "var(--text-muted, #888)" }}>
      <span style={{ fontSize: 14 }}>Loading…</span>
    </div>
  );
}

// ─── Shared Components ────────────────────────────────────

function GlobalBanner({ status, error, onClearError, t }: {
  status: ConnectionStatus;
  error: string | null;
  onClearError: () => void;
  t: (key: string, fallback?: string) => string;
}) {
  if (error) {
    return (
      <div style={{ background: "var(--error-bg)", color: "var(--error)", padding: "10px 16px", fontSize: 13, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <span>{error}</span>
        <button onClick={onClearError} style={{ background: "transparent", border: "none", color: "var(--error)", cursor: "pointer", fontSize: 16, lineHeight: 1 }}>×</button>
      </div>
    );
  }
  if (status === "offline") {
    return (
      <div style={{ background: "var(--error-bg)", color: "var(--error)", padding: "10px 16px", fontSize: 13 }}>
        {t("app.offline_banner", "与服务器的连接已断开，部分功能可能不可用。")}
      </div>
    );
  }
  if (status === "connecting") {
    return (
      <div style={{ background: "var(--warning-bg)", color: "var(--warning)", padding: "10px 16px", fontSize: 13 }}>
        {t("app.connecting_banner", "正在连接服务器...")}
      </div>
    );
  }
  return null;
}

function SpinnerPulse() {
  return (
    <div style={{ display: "flex", gap: 6 }}>
      {[0, 0.15, 0.3].map((delay, i) => (
        <div key={i} style={{
          width: 8, height: 8, borderRadius: "50%",
          background: "var(--accent)", opacity: 0.5,
          animation: `EvoClaw-typing-bounce 1.2s ${delay}s infinite ease-in-out`,
        }} />
      ))}
    </div>
  );
}

// ─── Styles ───────────────────────────────────────────────

const css: Record<string, CSSProperties> = {
  layoutContainer: { display: "flex", flexDirection: "column", height: "100vh", fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif", background: "var(--bg-primary)", color: "var(--text-primary)" },
  loadingScreen: { display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100vh", background: "var(--bg-primary)", gap: 12 },
  authScreen: { display: "flex", alignItems: "center", justifyContent: "center", height: "100vh", background: "var(--bg-primary)" },
  authCard: { background: "var(--bg-card)", borderRadius: 12, padding: "36px 40px", border: "1px solid var(--border)", textAlign: "center", maxWidth: 380, width: "90%" },
  authInput: { width: "100%", padding: "10px 14px", borderRadius: 8, border: "1px solid var(--input-border)", background: "var(--bg-input)", color: "var(--text-primary)", fontSize: 14, marginBottom: 12, boxSizing: "border-box", outline: "none" },
  authBtn: { width: "100%", padding: "11px", borderRadius: 8, border: "none", background: "var(--accent)", color: "#fff", cursor: "pointer", fontWeight: 700, fontSize: 14 },

  // Header
  header: { display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 14px", borderBottom: "1px solid var(--border)", background: "var(--header-bg)", zIndex: 50, flexShrink: 0 },
  headerLeft: { display: "flex", alignItems: "center", gap: 10 },
  headerRight: { display: "flex", alignItems: "center", gap: 6 },
  headerLogo: { width: 26, height: 26 },
  headerTitle: { fontSize: 18, fontWeight: 700, color: "var(--accent)", letterSpacing: "-0.3px" },
  menuBtn: { width: 32, height: 32, borderRadius: 6, border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text-secondary)", cursor: "pointer", display: "none", alignItems: "center", justifyContent: "center", padding: 0 },
  headerBtn: { padding: "4px 8px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--bg-card)", color: "var(--text-primary)", cursor: "pointer", fontSize: 12, whiteSpace: "nowrap", display: "flex", alignItems: "center" },
  themeDropdown: { position: "absolute", top: "100%", right: 0, marginTop: 4, background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 8, padding: 4, zIndex: 100, minWidth: 140, boxShadow: "0 8px 24px rgba(0,0,0,0.3)" },
  themeOption: { display: "block", width: "100%", padding: "6px 10px", border: "none", borderRadius: 4, cursor: "pointer", fontSize: 12, textAlign: "left", background: "transparent" },

  // Avatar editor
  avatarEditor: { padding: "10px 16px", background: "var(--bg-card)", borderBottom: "1px solid var(--border)", display: "flex", flexDirection: "column", gap: 6 },
  avatarRow: { display: "flex", alignItems: "center", gap: 8 },
  avatarLabel: { fontSize: 11, color: "var(--text-muted)", minWidth: 80 },
  avatarPreview: { width: 28, height: 28, borderRadius: "50%" },
  avatarActionBtn: { padding: "4px 10px", borderRadius: 4, border: "1px solid var(--accent)", background: "transparent", color: "var(--accent)", cursor: "pointer", fontSize: 11 },
  nickInput: { padding: "4px 8px", borderRadius: 4, border: "1px solid var(--input-border)", background: "var(--bg-input)", color: "var(--text-primary)", fontSize: 11, width: 140 },

  // Body
  body: { display: "flex", flex: 1, minHeight: 0, overflow: "hidden" },

  // Sidebar
  sidebar: { background: "var(--bg-sidebar)", borderRight: "1px solid var(--border)", display: "flex", flexDirection: "column", transition: "width 0.2s, min-width 0.2s", overflow: "hidden", flexShrink: 0 },
  sidebarInner: { display: "flex", flexDirection: "column", flex: 1, overflow: "hidden" },
  sidebarSearchWrap: { padding: "10px 12px", position: "relative" as const },
  sidebarSearch: { width: "100%", padding: "6px 10px 6px 28px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--bg-input)", color: "var(--text-primary)", fontSize: 12, outline: "none", boxSizing: "border-box" },
  sidebarNav: { flex: 1, overflowY: "auto" as const, overflowX: "hidden", padding: "0 8px 8px" },
  sidebarToggle: { padding: "10px", border: "none", borderTop: "1px solid var(--border)", background: "transparent", color: "var(--text-muted)", cursor: "pointer", fontSize: 12, display: "flex", justifyContent: "center", alignItems: "center", flexShrink: 0, transition: "color 0.15s" },

  // Nav groups
  navGroup: { marginBottom: 2 },
  navGroupHeader: { display: "flex", alignItems: "center", gap: 6, width: "100%", padding: "6px 8px", border: "none", background: "transparent", color: "var(--text-primary)", cursor: "pointer", fontSize: 14, fontWeight: 700, textTransform: "uppercase" as const, letterSpacing: "0.8px" },
  navGroupHeaderStatic: { display: "flex", alignItems: "center", gap: 6, padding: "6px 8px", cursor: "pointer", fontSize: 14, fontWeight: 700, textTransform: "uppercase" as const, letterSpacing: "0.8px", color: "var(--text-primary)" },
  navChevron: { fontSize: 8, width: 12, display: "inline-flex", justifyContent: "center" },
  navGroupLabel: { flex: 1, textAlign: "left" as const },
  navItemDot: { display: "inline-block", width: 16, height: 16, flexShrink: 0 },

  // Session list
  sessionSection: { marginBottom: 4 },
  sessionSectionHeader: { display: "flex", alignItems: "center", gap: 6, padding: "6px 8px", cursor: "pointer", fontSize: 14, fontWeight: 700, textTransform: "uppercase" as const, letterSpacing: "0.8px", color: "var(--text-primary)" },
  sessionListHeader: { fontSize: 10, fontWeight: 600, textTransform: "uppercase" as const, letterSpacing: "0.5px", color: "var(--text-muted)", padding: "6px 30px 4px" },
  sessionEmpty: { fontSize: 11, color: "var(--text-muted)", padding: "4px 30px 8px", fontStyle: "italic" },
  sessionSearchWrap: { position: "relative" as const, padding: "2px 8px 4px" },
  sessionSearchInput: { width: "100%", padding: "4px 8px 4px 24px", borderRadius: 5, border: "1px solid var(--border)", background: "var(--bg-input)", color: "var(--text-primary)", fontSize: 11, outline: "none", boxSizing: "border-box" },
  sessionActionsRow: { display: "flex", alignItems: "center", gap: 4, padding: "2px 8px 4px" },
  sessionActionBtn: { display: "flex", alignItems: "center", justifyContent: "center", gap: 4, padding: "5px 8px", borderRadius: 5, border: "1px solid var(--border)", background: "transparent", cursor: "pointer", fontSize: 11, fontWeight: 600, whiteSpace: "nowrap" as const, width: "100%" },
  sessionInfoWrap: { display: "flex", flexDirection: "column" as const, minWidth: 0, flex: 1 },
  sessionMetaRow: { display: "flex", gap: 6, marginTop: 1, flexWrap: "wrap" as const },
  sessionMetaTag: { fontSize: 9, color: "var(--text-muted)", background: "var(--bg-hover)", padding: "0 4px", borderRadius: 3, whiteSpace: "nowrap" as const, lineHeight: "14px" },
  renameInput: { width: "100%", padding: "1px 4px", borderRadius: 3, border: "1px solid var(--accent)", background: "var(--bg-input)", color: "var(--text-primary)", fontSize: 12, outline: "none", boxSizing: "border-box" },
  inlineDeleteConfirm: { display: "flex", alignItems: "center", gap: 4, padding: "2px 4px", width: "100%" },
  inlineYesBtn: { padding: "1px 6px", borderRadius: 3, border: "none", background: "var(--error, #da3633)", color: "#fff", cursor: "pointer", fontSize: 10, fontWeight: 600 },
  inlineNoBtn: { padding: "1px 6px", borderRadius: 3, border: "1px solid var(--border)", background: "transparent", color: "var(--text-secondary)", cursor: "pointer", fontSize: 10 },
  clearAllConfirmRow: { display: "flex", alignItems: "center", gap: 4, flex: 1 },
  clearAllYesBtn: { padding: "1px 6px", borderRadius: 3, border: "none", background: "var(--error, #da3633)", color: "#fff", cursor: "pointer", fontSize: 10, fontWeight: 600 },
  clearAllNoBtn: { padding: "1px 6px", borderRadius: 3, border: "1px solid var(--border)", background: "transparent", color: "var(--text-secondary)", cursor: "pointer", fontSize: 10 },
  loadMoreBtn: {
    display: "flex", alignItems: "center", gap: 4,
    width: "100%", padding: "5px 30px",
    border: "none", borderRadius: 6,
    background: "transparent", color: "var(--text-muted)",
    cursor: "pointer", fontSize: 11,
    transition: "color 0.15s",
  },

  // Main content
  mainContent: { flex: 1, minWidth: 0, overflow: "auto", display: "flex", flexDirection: "column", background: "var(--bg-secondary)" },

  // Mobile
  mobileOverlay: { display: "none" },
};

function navItemStyle(active: boolean): CSSProperties {
  return {
    display: "flex", alignItems: "center", gap: 8,
    width: "100%", padding: "6px 10px 6px 30px",
    border: "none", borderRadius: 6,
    background: active ? "var(--accent-bg)" : "transparent",
    color: active ? "var(--accent)" : "var(--text-secondary)",
    cursor: "pointer", fontSize: 13,
    fontWeight: active ? 600 : 400,
    textAlign: "left" as const,
    transition: "all 0.12s",
  };
}

function navDotStyle(active: boolean): CSSProperties {
  return {
    display: "inline-block", width: 6, height: 6, borderRadius: "50%",
    background: active ? "var(--accent)" : "transparent",
    flexShrink: 0, transition: "background 0.15s",
  };
}

// Session item styles
function sessionItemContainerStyle(active: boolean): CSSProperties {
  return {
    display: "flex", alignItems: "center",
    padding: "4px 8px 4px 28px",
    borderRadius: 6,
    marginBottom: 1,
    background: active ? "var(--accent-bg)" : "transparent",
    border: active ? "1px solid var(--accent)" : "1px solid transparent",
    cursor: "pointer",
    transition: "all 0.12s",
  };
}

const sessionItemClickStyle: CSSProperties = {
  display: "flex", alignItems: "center", gap: 8,
  flex: 1, minWidth: 0,
  overflow: "hidden",
};

const sessionLabelStyle: CSSProperties = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  fontSize: 12,
  color: "var(--text-secondary)",
  lineHeight: "1.4",
};

function sessionDeleteBtnStyle(visible: boolean): CSSProperties {
  return {
    width: 20, height: 20, borderRadius: 4,
    border: "none", background: "transparent",
    color: "var(--text-muted)", cursor: "pointer",
    fontSize: 12, display: "flex", alignItems: "center", justifyContent: "center",
    flexShrink: 0,
    opacity: visible ? 1 : 0,
    transition: "opacity 0.15s, color 0.15s",
  };
}

function statusBadge(status: string): CSSProperties {
  const bg = status === "online" ? "var(--success-bg)" : status === "connecting" ? "var(--warning-bg)" : "var(--error-bg)";
  const fg = status === "online" ? "var(--success)" : status === "connecting" ? "var(--warning)" : "var(--error)";
  return {
    padding: "3px 10px", borderRadius: 12, fontSize: 11, fontWeight: 600,
    background: bg, color: fg,
  };
}

// ─── Global CSS (injected once) ────────────────────────────

const GLOBAL_CSS = `
  @keyframes spin { to { transform: rotate(360deg); } }
  @keyframes EvoClaw-fade-in { from { opacity: 0; } to { opacity: 1; } }
  @keyframes EvoClaw-scale-in { from { transform: scale(0.95); opacity: 0; } to { transform: scale(1); opacity: 1; } }
  @keyframes EvoClaw-slide-in { from { transform: translateX(20px); opacity: 0; } to { transform: translateX(0); opacity: 1; } }
  @keyframes EvoClaw-slide-up { from { transform: translateY(10px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
  @keyframes EvoClaw-typing-bounce {
    0%, 60%, 100% { transform: translateY(0); opacity: 0.4; }
    30% { transform: translateY(-6px); opacity: 1; }
  }
  @keyframes EvoClaw-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
  
  * { box-sizing: border-box; }

  /* ── Prevent browser autofill from breaking dark theme ── */
  input:-webkit-autofill,
  input:-webkit-autofill:hover,
  input:-webkit-autofill:focus,
  input:-webkit-autofill:active {
    -webkit-box-shadow: 0 0 0 1000px var(--bg-input, #1a1a2e) inset !important;
    -webkit-text-fill-color: var(--text-primary, #c9d1d9) !important;
    transition: background-color 5000s ease-in-out 0s;
  }
  /* Firefox autofill */
  input:-moz-autofill, input:-moz-autofill-preview {
    filter: none;
  }

  /* ── Custom sidebar scrollbar ── */
  .sidebar-scroll::-webkit-scrollbar { width: 4px; }
  .sidebar-scroll::-webkit-scrollbar-track { background: transparent; }
  .sidebar-scroll::-webkit-scrollbar-thumb { background: transparent; border-radius: 2px; transition: background 0.3s; }
  .sidebar-scroll:hover::-webkit-scrollbar-thumb { background: var(--border); }
  .sidebar-scroll::-webkit-scrollbar-thumb:hover { background: var(--text-muted); }
  /* Firefox */
  .sidebar-scroll { scrollbar-width: thin; scrollbar-color: transparent transparent; }
  .sidebar-scroll:hover { scrollbar-color: var(--border) transparent; }

  /* ── Global scrollbar (minimal) ── */
  ::-webkit-scrollbar { width: 6px; height: 6px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
  ::-webkit-scrollbar-thumb:hover { background: var(--text-muted); }
  /* Firefox */
  html { scrollbar-width: thin; scrollbar-color: var(--border) transparent; }

  .sidebar-item:hover .sidebar-item-actions { opacity: 1; }

  /* ── Code block styles ── */
  .code-block-wrapper {
    margin: 12px 0; border-radius: 8px; overflow: hidden;
    border: 1px solid var(--border); background: #0d1117;
    font-family: 'Cascadia Code', 'Fira Code', 'JetBrains Mono', Consolas, monospace;
  }
  .code-block-header {
    display: flex; justify-content: space-between; align-items: center;
    padding: 6px 14px; background: #161b22; border-bottom: 1px solid #30363d;
  }
  .code-lang-label { font-size: 11px; color: #8b949e; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; }
  .code-copy-btn { padding: 3px 10px; border-radius: 4px; border: 1px solid #30363d; background: #21262d; color: #c9d1d9; cursor: pointer; font-size: 11px; font-family: inherit; transition: all 0.15s; }
  .code-copy-btn:hover { background: #30363d; border-color: #8b949e; }
  .code-block-pre { margin: 0; padding: 14px; overflow-x: auto; background: #0d1117; font-size: 13px; line-height: 1.55; white-space: pre; word-wrap: normal; }
  .code-block-pre code { font-family: 'Cascadia Code', 'Fira Code', 'JetBrains Mono', Consolas, monospace; font-size: 13px; background: transparent; padding: 0; border: none; color: #c9d1d9; }

  /* ── Load more button hover ── */
  .sidebar-scroll button:hover { background: var(--bg-hover) !important; }

  /* ── RESPONSIVE DESIGN ─────────────────────────────────── */

  /* Tablet (768px - 1024px) */
  @media (max-width: 1024px) {
    .EvoClaw-sidebar { width: 200px !important; min-width: 200px !important; }
    .nav-label-text { display: none; }
  }

  /* Mobile (< 768px) */
  @media (max-width: 768px) {
    .EvoClaw-menu-btn {
      display: flex !important;
    }
    .EvoClaw-sidebar {
      position: fixed !important;
      left: 0; top: 50px; bottom: 0;
      z-index: 200;
      transform: translateX(-100%);
      transition: transform 0.25s ease;
      width: 260px !important; min-width: 260px !important;
    }
    .sidebar-mobile-open {
      transform: translateX(0) !important;
      box-shadow: 4px 0 24px rgba(0,0,0,0.4);
    }
    /* show mobile overlay */
    [style*="mobileOverlay"] {
      display: block !important;
    }
    .nav-label-text { display: inline; }
    /* Compact header on mobile */
    .EvoClaw-header-title { font-size: 15px !important; }
  }

  /* Small mobile (< 480px) */
  @media (max-width: 480px) {
    .EvoClaw-sidebar { width: 100% !important; min-width: 100% !important; }
    .nav-label-text { display: inline; }
  }

  /* Textarea focus ring */
  .EvoClaw-chat-textarea:focus {
    border-color: var(--accent, #58a6ff) !important;
    box-shadow: 0 0 0 2px rgba(124, 58, 237, 0.2) !important;
  }
`;