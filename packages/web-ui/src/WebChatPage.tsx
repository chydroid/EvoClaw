/**
 * WebChatPage — OpenClaw-style WebChat interface.
 *
 * A standalone, full-featured chat interface with:
 * - Real-time streaming display
 * - Code block highlighting
 * - Message actions (copy, retry)
 * - Session switching
 * - Thinking/reasoning display
 */

import React, { useState, useEffect, useRef, useCallback } from "react";
import type { CSSProperties } from "react";
import { renderMarkdown, sanitizeHtml } from "./markdown-renderer";
import { useTranslation } from "./i18n";
import { useVoice, isSpeechRecognitionSupported, type VoiceState } from "./useVoice";
import { voiceApi, type VoiceApiResponse } from "./api-client";
import { showToast } from "./shared";
import { mapSessionTurnsToMessages } from "./thinking-trace-mapping";
import { buildInlineCompletionLine } from "./final-summary";
import { applyRoundContent } from "./message-bubbles";
import { mergeLiveReasoning, isNoiseProgressStep, tailText, pickThinkingSummary } from "./live-reasoning";
import { isPinnedToBottom, shouldFollowOutput } from "./chat-scroll";
import { positiveTokenCount } from "./context-usage";

const estimateTokens = (text: string): number => {
  const cjkChars = (text.match(/[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/g) || []).length;
  const otherChars = text.length - cjkChars;
  return Math.ceil(cjkChars * 1.5 + otherChars / 4);
};

// Add CSS animations
const styleSheet = document.createElement("style");
styleSheet.textContent = `
  @keyframes dotPulse {
    0%, 80%, 100% {
      transform: scale(0.6);
      opacity: 0.5;
    }
    40% {
      transform: scale(1);
      opacity: 1;
    }
  }
  
  @keyframes blink {
    0%, 50% { opacity: 1; }
    51%, 100% { opacity: 0; }
  }

  @keyframes fadeIn {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  @keyframes scaleIn {
    from { transform: scale(0.9); opacity: 0; }
    to { transform: scale(1); opacity: 1; }
  }

  @keyframes uploadProgressStripe {
    0% { background-position: 0 0; }
    100% { background-position: 20px 0; }
  }

  @keyframes slideDown {
    from { opacity: 0; max-height: 0; transform: translateY(-8px); }
    to { opacity: 1; max-height: 120px; transform: translateY(0); }
  }

  @keyframes slideUp {
    from { opacity: 1; max-height: 120px; transform: translateY(0); }
    to { opacity: 0; max-height: 0; transform: translateY(-8px); }
  }
`;
document.head.appendChild(styleSheet);

function renderMessageHtml(text: string): string {
  return sanitizeHtml(renderMarkdown(text));
}

// Convert a streaming progress step into a single human-readable log line.
// Used to persist the live streaming trace into a collapsible, non-disappearing
// section after the final summary is produced.
function stepToLine(step: { type: string; detail?: string; toolName?: string; toolError?: boolean }): string {
  const detail = step.detail || "";
  switch (step.type) {
    case "understanding": return `📋 ${detail}`;
    case "progress_summary": return detail;
    case "working": return `⚙️ ${detail}`;
    case "tool_call": return `🔧 ${step.toolName || ""}: ${detail}`;
    case "tool_progress": return `⏳ ${step.toolName || ""}: ${detail}`;
    case "tool_result": return `${step.toolError ? "❌" : "✅"} ${step.toolName || ""}: ${detail}`;
    case "llm_call": return `🧠 ${detail}`;
    case "final": return `✅ ${detail}`;
    case "error": return `❌ ${detail}`;
    default: return detail;
  }
}

function secureRandom(): number {
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    return crypto.getRandomValues(new Uint32Array(1))[0] / 0x100000000;
  }
  // 避免使用 Math.random() 作为安全敏感回退
  return (Date.now() % 0x100000000) / 0x100000000;
}

function generateFileId(): string {
  const suffix = typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID().slice(0, 8)
    : generateCryptoFallback();
  return `file-${Date.now()}-${suffix}`;
}

function generateCryptoFallback(): string {
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    const arr = new Uint32Array(2);
    crypto.getRandomValues(arr);
    return Array.from(arr, (n) => n.toString(36)).join("").slice(0, 8);
  }
  return Date.now().toString(36).slice(-8) + Math.floor(performance.now()).toString(36).slice(-2);
}

interface AvatarInfo {
  user: string;
  bot: string;
  userNickname: string;
  botNickname: string;
}

interface WebChatMessage {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  timestamp: string;
  thinking?: string;
  toolCalls?: Array<{ name: string; args: string; result?: string; status: "running" | "done" | "error" }>;
  actions?: Array<{ label: string; type: string }>;
  permissionRequests?: Array<{ id: string; operation: string; description: string; target: string }>;
  attachments?: AttachedFileInfo[];
  files?: Array<{ path: string; size: number; downloadUrl: string }>;
  intermediateOutput?: string;
  streamLog?: string[];
  /**
   * 完整思考轨迹（可折叠时间线）。
   * 用户诉求（2026-10-08）：任务完成后思考过程要完整保留、可展开查看。
   */
  thinkingTrace?: ThinkingStep[];
  /** 折叠态一行摘要（后端算好，默认 30 字） */
  thinkingSummary?: string;
  /**
   * 实时推理原文（2026-10-08）。
   * 流式期间模型正在吐的思考全文，直接显示在气泡里；结束后清空
   * （内容已并入 thinkingTrace 的 reasoning 条目，刷新后依然在）。
   */
  liveReasoning?: string;
  /**
   * 是否为任务收尾气泡（2026-10-08）。
   * 用户要求：最后一个气泡放任务完成/失败总结，且提示要明显。
   */
  isFinalSummary?: boolean;
  /**
   * 是否为断点续跑注入的消息（系统生成，非用户输入）。
   * 后端在 context.resume=true 的 chat() 里把 buildContinuePrompt 的续跑指令
   * 连同用户原文一起落盘为 user 角色——用户本人只发过一遍，聊天记录里
   * 却像发过两遍（第二遍还包了一层外壳、更长）。标记后前端把它渲染成
   * 系统消息（「系统（自动续跑）」），不再冒充用户气泡。
   */
  checkpointResume?: boolean;
}

/** 思考轨迹条目（与后端 packages/agent/src/thinking-trace.ts 对齐） */
interface ThinkingStep {
  kind: "reasoning" | "decision" | "tool_result" | "error" | "system";
  title: string;
  detail?: string;
  toolName?: string;
  round?: number;
  ok?: boolean;
  truncated?: boolean;
  offsetMs?: number;
}

interface AttachedFileInfo {
  id: string;
  name: string;
  size: number;
  type: string;
  previewUrl?: string;
  data?: string;  // base64 data URL for images, text content for text files
  status: "pending" | "uploading" | "done" | "error";
  progress: number;
  error?: string;
  cancelToken?: { cancelled: boolean };
}

interface PermissionRequest {
  id: string;
  operation: string;
  description: string;
  target: string;
  messageId: string;
}

interface WebChatSession {
  id: string;
  label: string;
  lastActivity: string;
  messageCount: number;
  status: "active" | "idle";
}

// ─── Styles (extracted as functions to avoid Record typing issues) ──────────

const chatContainerStyle: CSSProperties = {
  display: "flex",
  height: "100%",
  background: "var(--bg-primary, #0d1117)",
  borderRadius: "8px",
  border: "1px solid var(--border, #30363d)",
  overflow: "hidden",
  position: "relative",
};

const sessionSidebarStyle: CSSProperties = {
  width: "240px",
  borderRight: "1px solid var(--border, #30363d)",
  background: "var(--bg-secondary, #161b22)",
  display: "flex",
  flexDirection: "column",
  overflow: "hidden",
};

const sessionListStyle: CSSProperties = {
  flex: 1,
  overflowY: "auto",
  padding: "8px",
};

const sessionItemStyle = (active: boolean): CSSProperties => ({
  padding: "10px 12px",
  borderRadius: "6px",
  cursor: "pointer",
  marginBottom: "4px",
  background: active ? "var(--accent-bg, rgba(88,166,255,0.12))" : "transparent",
  border: active ? "1px solid var(--accent, #58a6ff)" : "1px solid transparent",
  color: "var(--text-primary, #c9d1d9)",
  fontSize: "13px",
  transition: "all 0.15s",
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
});

const deleteBtnStyle: CSSProperties = {
  width: "24px",
  height: "24px",
  borderRadius: "4px",
  border: "none",
  background: "transparent",
  color: "var(--text-secondary, #8b949e)",
  cursor: "pointer",
  fontSize: "14px",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  opacity: 0,
  transition: "opacity 0.15s",
};

const newSessionBtnStyle: CSSProperties = {
  margin: "8px",
  padding: "8px 12px",
  borderRadius: "6px",
  border: "1px solid var(--border, #30363d)",
  background: "var(--bg-tertiary, #21262d)",
  color: "var(--text-primary, #c9d1d9)",
  cursor: "pointer",
  fontSize: "13px",
  width: "calc(100% - 16px)",
};

const chatAreaStyle: CSSProperties = {
  flex: 1,
  display: "flex",
  flexDirection: "column",
  overflow: "hidden",
  position: "relative",
};

const messagesContainerStyle: CSSProperties = {
  flex: 1,
  overflowY: "auto",
  padding: "16px 20px",
  position: "relative",
};

/** 「跳到最新」浮层按钮：仅在用户上滚离开底部时出现（右下角）。 */
const jumpToLatestStyle: CSSProperties = {
  position: "absolute",
  right: "20px",
  bottom: "76px", // 输入框上方，避免在滚动区内被内容带走
  zIndex: 5,
  padding: "6px 14px",
  borderRadius: "16px",
  border: "1px solid var(--border, #30363d)",
  background: "var(--bg-tertiary, #21262d)",
  color: "var(--accent, #58a6ff)",
  cursor: "pointer",
  fontSize: "12px",
  boxShadow: "0 2px 10px rgba(0,0,0,0.35)",
};

const messageRowStyle = (role: string): CSSProperties => ({
  display: "flex",
  marginBottom: "16px",
  justifyContent: role === "user" ? "flex-end" : "flex-start",
});

// Estimate the display width budget for assistant messages. Short replies
// look better in a narrower bubble, but tables and other wide content need
// a larger minimum width to render fully without squashing.
const assistantMinWidth = (content: unknown): string => {
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((c) => (typeof c === "object" && c && "text" in c ? String((c as { text?: unknown }).text || "") : "")).join("")
      : "";
  // Strip markdown noise so the length reflects actual rendered text.
  const stripped = text
    .replace(/```[\s\S]*?```/g, "") // fenced code blocks
    .replace(/`[^`]*`/g, "")        // inline code
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "") // images
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // links
    .replace(/[#>*_~|-]+/g, " ")   // md punctuation
    .replace(/\|/g, "")             // table separators
    .replace(/\s+/g, "");
  return stripped.length > 300 ? "580px" : "460px";
};

const messageBubbleStyle = (role: string, content?: unknown): CSSProperties => ({
  maxWidth: role === "assistant" ? "min(85%, 1100px)" : "75%",
  minWidth: role === "assistant"
    ? assistantMinWidth(content)
    : role === "user" ? "60px" : "0",
  padding: "10px 16px",
  borderRadius: role === "user" ? "18px 18px 4px 18px" : "18px 18px 18px 4px",
  background: role === "user"
    ? "var(--user-bubble-bg, var(--accent, #58a6ff))"
    : "var(--bot-bubble-bg, var(--bg-tertiary, #21262d))",
  color: role === "user" ? "#fff" : "var(--text-primary, #c9d1d9)",
  // 用户气泡边框**常驻** 1px 淡青细线：宽度恒定，hover 只换颜色，避免
  // 边框 0→1px 改变内容盒宽度导致文字重排（2026-11-26 用户诉求）。
  border: role === "user"
    ? "1px solid var(--user-bubble-border, rgba(125, 211, 252, 0.45))"
    : "1px solid var(--bot-bubble-border, var(--border, #30363d))",
  fontSize: "14px",
  lineHeight: "1.6",
  wordBreak: "break-word",
  position: "relative",
  boxShadow: "0 1px 3px rgba(0,0,0,0.15)",
});

/**
 * 助手消息在任务序列中的位置（2026-10-31 用户诉求）。
 * - "first"  —— 任务的第一条输出（base botMsgId，无后缀）
 * - "middle" —— 中间轮次（${botMsgId}-r${n}）
 * - "final"  —— 任务总结（${botMsgId}-summary, isFinalSummary: true）
 *
 * 仅 first / final 显示头像 + EvoClaw 字样；middle 只显示时间。
 */
function getAssistantMsgPosition(msg: { id: string; isFinalSummary?: boolean }): "first" | "middle" | "final" {
  if (msg.isFinalSummary) return "final";
  if (/-r\d+$/.test(msg.id)) return "middle";
  return "first";
}

/**
 * 消息容器样式（2026-10-31 用户诉求：助手消息不用气泡，直接显示）。
 * - 助手：无背景/边框/圆角/阴影/内边距，仅保留排版属性
 * - 用户：保留原气泡样式
 */
function getMessageContainerStyle(msg: { role: string; content: string }, hovered: boolean): CSSProperties {
  if (msg.role === "assistant") {
    // 助手消息默认不用气泡，直接显示（2026-10-31 用户诉求）；
    // 鼠标悬停时用 outline（offset 3px，向外扩一圈）画框 + 辉光，
    // outline 不参与布局，避免 border/padding 变化导致重排。
    return {
      maxWidth: "min(85%, 1100px)",
      color: "var(--text-primary, #c9d1d9)",
      fontSize: "14px",
      lineHeight: "1.6",
      wordBreak: "break-word",
      position: "relative",
      border: "none",
      outline: hovered ? "1px solid var(--accent, #58a6ff)" : "none",
      outlineOffset: "5px",
      boxShadow: hovered
        ? "0 0 12px rgba(88, 166, 255, 0.2)"
        : "none",
      borderRadius: "8px",
      padding: "4px 0",
      transition: "box-shadow 0.15s",
    };
  }
  const base = messageBubbleStyle(msg.role, msg.content);
  const isUser = msg.role === "user";
  return {
    ...base,
    // 边框宽度恒为 1px（base 已给出），hover 仅换 borderColor → 不参与布局、不重排。
    // 用户气泡：常驻淡青细线，悬停变亮青；其余角色：悬停变主题色。
    borderColor: hovered
      ? (isUser ? "var(--user-bubble-border-hover, rgba(125, 211, 252, 0.95))" : "var(--accent, #58a6ff)")
      : (isUser ? "var(--user-bubble-border, rgba(125, 211, 252, 0.45))" : "var(--bot-bubble-border, var(--border, #30363d))"),
    boxShadow: hovered
      ? "0 0 12px rgba(88, 166, 255, 0.2)"
      : "none",
    transition: "border-color 0.15s, box-shadow 0.15s",
    position: "relative",
    paddingTop: "32px",
  };
}

/** 各类轨迹条目的展示元数据 */
const THINKING_KIND_META: Record<string, { icon: string; label: string; color: string }> = {
  reasoning: { icon: "\u{1F9E0}", label: "推理", color: "var(--accent, #58a6ff)" },
  decision: { icon: "\u{1F4CC}", label: "决策", color: "var(--text-primary, #c9d1d9)" },
  tool_result: { icon: "\u{2705}", label: "结果", color: "var(--success, #3fb950)" },
  error: { icon: "\u274C", label: "失败", color: "var(--error, #f85149)" },
  system: { icon: "\u2699", label: "系统", color: "var(--warning, #d29922)" },
};

/** 单步展开状态 key */
const stepKey = (msgId: string, idx: number) => `${msgId}:${idx}`;

/** 折叠态摘要：优先用后端算好的，否则退回旧 thinking 字段 */
function truncateThinkingPreview(msg: { thinking?: string; thinkingSummary?: string }): string {
  const base = msg.thinkingSummary || msg.thinking || "";
  const flat = base.replace(/\s+/g, " ").trim();
  return flat.length <= THINKING_PREVIEW_CHARS ? flat : `${flat.slice(0, THINKING_PREVIEW_CHARS)}…`;
}

const thinkingPanelStyle: CSSProperties = {
  marginBottom: "10px",
  padding: "8px 10px",
  border: "1px solid var(--border-light, #21262d)",
  borderRadius: "6px",
  background: "var(--bg-sidebar)",
  maxHeight: "420px",
  overflowY: "auto",
};

const thinkingStatsStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "6px",
  marginBottom: "8px",
  paddingBottom: "6px",
  borderBottom: "1px solid var(--border-light, #21262d)",
};

const thinkingStatChipStyle = (color: string): CSSProperties => ({
  fontSize: "10px",
  padding: "1px 6px",
  borderRadius: "8px",
  border: `1px solid ${color}`,
  color,
});

const thinkingStepStyle: CSSProperties = { marginBottom: "4px" };

const thinkingStepHeadStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "6px",
  padding: "3px 4px",
  borderRadius: "4px",
  cursor: "pointer",
  fontSize: "12px",
};

const thinkingDetailStyle: CSSProperties = {
  margin: "2px 0 6px 0",
  padding: "6px 8px",
  background: "var(--bg-tertiary, #21262d)",
  borderRadius: "4px",
  fontSize: "11px",
  lineHeight: 1.6,
  color: "var(--text-secondary, #8b949e)",
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
  maxHeight: "260px",
  overflowY: "auto",
  fontFamily: "var(--font-mono, monospace)",
};

/** 思考过程折叠时默认露出的字符数 */
const THINKING_PREVIEW_CHARS = 30;

const thinkingBadgeStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "6px",
  padding: "4px 10px",
  borderRadius: "12px",
  background: "var(--bg-secondary, #161b22)",
  border: "1px solid var(--border, #30363d)",
  fontSize: "12px",
  color: "var(--text-secondary, #8b949e)",
  marginBottom: "8px",
  cursor: "pointer",
};

// ★ 2026-12-18 用户诉求：执行过程状态由左中右三列改为上中下三行。
//   第一行=原中间列的步骤列表；第二行=原右侧列的动态圆点（居中）；
//   第三行=原左侧列的「思考中/执行中」文案（居中）。
//   保留 inline-flex 的收缩宽度行为，气泡不撑满整行。
const loadingIndicatorStyle: CSSProperties = {
  display: "inline-flex",
  flexDirection: "column",
  alignItems: "center",
  gap: "8px",
  padding: "12px 16px",
  borderRadius: "18px 18px 18px 4px",
  background: "var(--bg-tertiary, #21262d)",
  color: "var(--text-secondary, #8b949e)",
  fontSize: "14px",
  // 上限 700px：步骤行过长时在气泡内换行，不撑满整行聊天区。
  maxWidth: "min(700px, 100%)",
};

// 第一行：步骤列表，占满气泡宽度，文字左对齐便于逐行阅读。
const loadingStepsStyle: CSSProperties = {
  width: "100%",
  maxHeight: "240px",
  overflowY: "auto",
  textAlign: "left",
};

const dotsStyle: CSSProperties = {
  display: "flex",
  gap: "3px",
};

const dotStyle: CSSProperties = {
  width: "6px",
  height: "6px",
  borderRadius: "50%",
  background: "var(--accent, #58a6ff)",
  animation: "dotPulse 1.4s infinite ease-in-out",
};

const loadingMessages = [
  "chat.loading.analyzing",
  "chat.loading.searching",
  "chat.loading.processing",
  "chat.loading.generating",
  "chat.loading.almost_done",
];

const toolCallStyle: CSSProperties = {
  padding: "8px 12px",
  borderRadius: "6px",
  background: "var(--bg-secondary, #161b22)",
  border: "1px solid var(--border, #30363d)",
  marginTop: "8px",
  fontSize: "12px",
  fontFamily: "monospace",
};

const inputContainerStyle: CSSProperties = {
  padding: "8px 16px",
  borderTop: "1px solid var(--border, #30363d)",
  background: "var(--bg-secondary, #161b22)",
};

const contextBarStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "12px",
  padding: "6px 0",
  fontSize: "12px",
  color: "var(--text-secondary, #8b949e)",
};

const contextProgressStyle: CSSProperties = {
  width: "120px",
  height: "6px",
  borderRadius: "3px",
  background: "var(--bg-tertiary, #21262d)",
  overflow: "hidden",
};

const contextProgressFillStyle: (percent: number) => CSSProperties = (percent) => ({
  height: "100%",
  borderRadius: "3px",
  background: percent > 80 ? "#f87171" : percent > 60 ? "#fbbf24" : "var(--accent, #58a6ff)",
  transition: "width 0.3s ease",
  width: `${Math.min(percent, 100)}%`,
});

const inputToolbarStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "4px",
};

const inputBtnStyle: CSSProperties = {
  width: "32px",
  height: "32px",
  borderRadius: "8px",
  border: "none",
  background: "transparent",
  color: "var(--text-secondary, #8b949e)",
  cursor: "pointer",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  fontSize: "14px",
  transition: "all 0.15s",
};

const textAreaStyle: CSSProperties = {
  flex: 1,
  padding: "10px 14px",
  borderRadius: "12px",
  border: "1px solid var(--border, #30363d)",
  background: "var(--bg-tertiary, #21262d)",
  color: "var(--text-primary, #c9d1d9)",
  fontSize: "14px",
  resize: "none",
  minHeight: "48px",
  maxHeight: "120px",
  fontFamily: "inherit",
  outline: "none",
  transition: "border-color 0.2s, box-shadow 0.2s",
};

const sendBtnStyle: CSSProperties = {
  width: "40px",
  height: "40px",
  borderRadius: "50%",
  border: "none",
  background: "var(--accent, #58a6ff)",
  color: "#fff",
  cursor: "pointer",
  fontSize: "18px",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  flexShrink: 0,
};

const emptyStateStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  height: "100%",
  color: "var(--text-secondary, #8b949e)",
  textAlign: "center",
  padding: "40px 20px",
  gap: "16px",
};

interface SlashCommand {
  name: string;
  description: string;
  usage?: string;
  category: string;
}

interface ProgressStep {
  type: "status" | "tool_call" | "tool_progress" | "tool_result" | "llm_call" | "final" | "error" | "understanding" | "progress_summary";
  detail: string;
  progress?: number;
  toolName?: string;
  toolResult?: string;
  toolError?: boolean;
  round?: number;
  timestamp: number;
  summaryType?: string;
  summaryCount?: number;
}

const SLASH_COMMANDS: SlashCommand[] = [
  { name: "/help", description: "chat.cmd.help_desc", category: "chat.cat.general" },
  { name: "/new", description: "chat.cmd.new_desc", usage: "chat.cmd.new_usage", category: "chat.cat.session" },
  { name: "/reset", description: "chat.cmd.reset_desc", category: "chat.cat.session" },
  { name: "/clear", description: "chat.cmd.clear_desc", category: "chat.cat.session" },
  { name: "/compact", description: "chat.cmd.compact_desc", category: "chat.cat.session" },
  { name: "/status", description: "chat.cmd.status_desc", category: "chat.cat.system" },
  { name: "/health", description: "chat.cmd.health_desc", category: "chat.cat.system" },
  { name: "/model", description: "chat.cmd.model_desc", usage: "chat.cmd.model_usage", category: "chat.cat.model" },
  { name: "/skills", description: "chat.cmd.skills_desc", category: "chat.cat.skills" },
  { name: "/memory", description: "chat.cmd.memory_desc", usage: "chat.cmd.memory_usage", category: "chat.cat.memory" },
  { name: "/thinking", description: "chat.cmd.thinking_desc", usage: "/thinking off|low|medium|high", category: "chat.cat.settings" },
  { name: "/verbose", description: "chat.cmd.verbose_desc", usage: "/verbose on|off", category: "chat.cat.settings" },
  { name: "/usage", description: "chat.cmd.usage_desc", usage: "/usage off|tokens|full", category: "chat.cat.settings" },
  { name: "/cron", description: "chat.cmd.cron_desc", usage: "/cron list", category: "chat.cat.tasks" },
  { name: "/plugin", description: "chat.cmd.plugin_desc", usage: "/plugin list", category: "chat.cat.plugins" },
  { name: "/focus", description: "chat.cmd.focus_desc", usage: "/focus <type> <id>", category: "chat.cat.advanced" },
  { name: "/unfocus", description: "chat.cmd.unfocus_desc", category: "chat.cat.advanced" },
  { name: "/agents", description: "chat.cmd.agents_desc", category: "chat.cat.advanced" },
];

const actionBtnStyle: CSSProperties = {
  padding: "2px 8px",
  borderRadius: "4px",
  border: "1px solid var(--border, #30363d)",
  background: "rgba(255,255,255,0.05)",
  color: "var(--text-secondary, #8b949e)",
  cursor: "pointer",
  fontSize: "11px",
  marginLeft: "6px",
};

// Permission Whitelist - stored in localStorage
const getWhitelist = (): string[] => {
  try {
    const raw = localStorage.getItem("evoclaw_permission_whitelist") || "[]";
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error("[WebChat] Failed to parse permission whitelist:", err);
    return [];
  }
};

const addToWhitelist = (operation: string): void => {
  const list = getWhitelist();
  if (!list.includes(operation)) {
    list.push(operation);
    try {
      localStorage.setItem("evoclaw_permission_whitelist", JSON.stringify(list));
    } catch {
      // 私密浏览模式或配额超限时忽略
    }
  }
};

const isWhitelisted = (operation: string): boolean => {
  return getWhitelist().includes(operation);
};

const permissionModalStyle: CSSProperties = {
  position: "fixed",
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  background: "rgba(0,0,0,0.7)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  zIndex: 1000,
};

const permissionCardStyle: CSSProperties = {
  background: "var(--bg-secondary, #161b22)",
  border: "1px solid var(--border, #30363d)",
  borderRadius: "12px",
  padding: "24px",
  width: "480px",
  maxWidth: "90%",
  boxShadow: "0 20px 40px rgba(0,0,0,0.4)",
};

const permissionTitleStyle: CSSProperties = {
  fontSize: "18px",
  fontWeight: 600,
  color: "var(--text-primary, #c9d1d9)",
  marginBottom: "8px",
};

const permissionDescStyle: CSSProperties = {
  fontSize: "14px",
  color: "var(--text-secondary, #8b949e)",
  marginBottom: "20px",
};

const permissionItemStyle: CSSProperties = {
  background: "var(--bg-tertiary, #21262d)",
  borderRadius: "8px",
  padding: "12px 14px",
  marginBottom: "10px",
};

const permissionOpStyle: CSSProperties = {
  display: "inline-block",
  padding: "2px 8px",
  borderRadius: "4px",
  background: "var(--accent-bg, rgba(88,166,255,0.15))",
  color: "var(--accent, #58a6ff)",
  fontSize: "12px",
  fontWeight: 600,
  textTransform: "uppercase",
  marginRight: "8px",
};

const permissionTargetStyle: CSSProperties = {
  fontSize: "13px",
  color: "var(--text-primary, #c9d1d9)",
  fontFamily: "monospace",
  marginTop: "4px",
};

const permissionActionsStyle: CSSProperties = {
  display: "flex",
  gap: "10px",
  marginTop: "20px",
  justifyContent: "flex-end",
};

const permissionBtnStyle = (primary: boolean, destructive?: boolean): CSSProperties => ({
  padding: "10px 20px",
  borderRadius: "8px",
  border: primary ? "none" : "1px solid var(--border, #30363d)",
  background: primary
    ? (destructive ? "var(--error, #f87171)" : "var(--accent, #58a6ff)")
    : "var(--bg-tertiary, #21262d)",
  color: primary ? "#fff" : "var(--text-primary, #c9d1d9)",
  cursor: "pointer",
  fontSize: "14px",
  fontWeight: 500,
  transition: "all 0.15s",
});

/**
 * 压缩图片：将大图片缩放到指定尺寸并转为 JPEG base64。
 * 减少 base64 内联上传时的 JSON 负载（典型压缩比 5-10x）。
 */
async function compressImage(file: File, maxDim: number, quality: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width > height) {
            height = Math.round(height * (maxDim / width));
            width = maxDim;
          } else {
            width = Math.round(width * (maxDim / height));
            height = maxDim;
          }
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) { reject(new Error("Canvas context unavailable")); return; }
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      img.onerror = () => reject(new Error("Image load failed"));
      img.src = reader.result as string;
    };
    reader.onerror = () => reject(new Error("File read failed"));
    reader.readAsDataURL(file);
  });
}

export function WebChatPage({ sessionId: initialSessionId, avatars, onSessionCreated, onSessionUpdated }: { sessionId?: string | null; avatars?: AvatarInfo; onSessionCreated?: (sessionId: string) => void; onSessionUpdated?: (sessionId: string) => void }) {
  const { t, lang } = useTranslation();
  const [messages, setMessages] = useState<WebChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const isStreamingRef = useRef(false);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [showThinking, setShowThinking] = useState<Record<string, boolean>>({});
  // 轨迹中每一步的展开状态（按 消息id:步序号 记录）
  const [showStep, setShowStep] = useState<Record<string, boolean>>({});
  const [loadingMessageIndex, setLoadingMessageIndex] = useState(0);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [currentProgress, setCurrentProgress] = useState(0);
  const [progressSteps, setProgressSteps] = useState<ProgressStep[]>([]);
  const [hoveredMsgId, setHoveredMsgId] = useState<string | null>(null);
  const [msgViewModes, setMsgViewModes] = useState<Record<string, "preview" | "raw">>({});
  const [contextUsed, setContextUsed] = useState(0);
  // Denominator: do NOT hardcode 128k. Start at 0 = "unknown", and fill it from the
  // backend `contextLimit` (resolved against the actually-used model, or the user's
  // own override) on the first response. 0 renders as "?" rather than a fake number.
  const [contextLimit, setContextLimit] = useState(0);
  // True when the numerator is a local estimate rather than provider-reported usage.
  const [contextEstimated, setContextEstimated] = useState(false);
  const [attachedFiles, setAttachedFiles] = useState<AttachedFileInfo[]>([]);
  const [textAreaExpandLevel, setTextAreaExpandLevel] = useState(0); // 0=2行, 1=5行, 2=10行
  const [isTextareaHovered, setIsTextareaHovered] = useState(false);
  const [messageQueue, setMessageQueue] = useState<Array<{ id: string; message: string }>>([]);
  const messageQueueRef = useRef<Array<{ id: string; message: string }>>([]);
  messageQueueRef.current = messageQueue;
  const [showQueuePanel, setShowQueuePanel] = useState(false);
  const [showCommandPanel, setShowCommandPanel] = useState(false);
  const [commandFilter, setCommandFilter] = useState("");
  const [selectedCommandIndex, setSelectedCommandIndex] = useState(0);
  const [inputHistoryEnabled, setInputHistoryEnabled] = useState(true);
  const [inputHistoryMax, setInputHistoryMax] = useState(256);
  const [historyPositionHint, setHistoryPositionHint] = useState<string | null>(null);

  // Voice input state
  const [voiceEnabledBackend, setVoiceEnabledBackend] = useState(false);
  const [voiceConfig, setVoiceConfig] = useState<VoiceApiResponse["config"] | null>(null);
  const [voiceInterim, setVoiceInterim] = useState("");
  const [voiceToast, setVoiceToast] = useState<string | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const statusAbortControllerRef = useRef<AbortController | null>(null);
  const voiceAbortControllerRef = useRef<AbortController | null>(null);
  /**
   * Durable 后台续跑任务轮询句柄（任务 ID → 定时器）。
   * SSE done / 非流式响应带 durableTaskId（⏳ 检查点回复）时，
   * 后台续跑完成事件没有 WebSocket 投递路径（web-ui 不连 WS，
   * 也没有 durable 完成推送端点），前端必须自己轮询
   * /api/durable-tasks/:id 直到终态，否则用户永远看不到后台完成的结果。
   */
  const durablePollingRef = useRef<{ timer: ReturnType<typeof setInterval>; taskId: string } | null>(null);
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const intervalsRef = useRef<ReturnType<typeof setInterval>[]>([]);
  const dequeueTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => { return () => { if (dequeueTimerRef.current) clearTimeout(dequeueTimerRef.current); }; }, []);
  const userAbortedRef = useRef(false);
  const inputHistoryRef = useRef<string[]>([]);
  // Load persisted input history from localStorage
  if (inputHistoryRef.current.length === 0) {
    try {
      const saved = localStorage.getItem("evoclaw_input_history");
      if (saved) {
        const parsed = JSON.parse(saved);
        inputHistoryRef.current = Array.isArray(parsed) ? parsed : [];
      }
    } catch (err) {
      console.error("[WebChat] Failed to parse input history:", err);
      inputHistoryRef.current = [];
    }
  }
  const historyIndexRef = useRef(-1);
  const savedInputRef = useRef("");
  const lastArrowKeyTimeRef = useRef(0);
  const effectiveSessionIdRef = useRef<string | null>(null);
  const hasLocalMessagesRef = useRef(false);
  const sessionMessagesCache = useRef<Map<string, WebChatMessage[]>>(new Map());
  const currentMessagesRef = useRef<WebChatMessage[]>([]);
  const attachedFilesRef = useRef<AttachedFileInfo[]>([]);
  // 最新收到的思考轨迹快照（后端每次关键事件都会带全量）
  const thinkingTraceRef = useRef<ThinkingStep[]>([]);
  /**
   * 当前正在写入的气泡 id（2026-10-08）。
   * 多轮回复时，第一个气泡被封存后，后续事件要写到新气泡上，
   * 否则会出现"新内容写进旧气泡"的错位。
   */
  const activeBubbleIdRef = useRef<string | null>(null);
  // Persisted streaming trace for the current assistant message (survives after
  // the live progressSteps state is cleared, so it can be shown collapsed).
  const streamLogRef = useRef<string[]>([]);
  // ── 实时推理（2026-10-08）──
  // 模型流式吐出的思考原文：推理 chunk 间隔只有几十毫秒，
  // 因此先写 ref，再按 ~100ms 节流刷新 UI，避免每字一次 setState。
  const liveReasoningRef = useRef("");
  const lastReasoningRenderAtRef = useRef(0);
  const reasoningTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Permission state
  const [pendingPermissions, setPendingPermissions] = useState<PermissionRequest[]>([]);
  const [showPermissionModal, setShowPermissionModal] = useState(false);
  
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  /** 跟随旗标：用户上滚离开底部时释放，回到最新时恢复（Hermes stick-to-bottom 口径）。 */
  const stickyBottomRef = useRef(true);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const isComposingRef = useRef(false);

  const handleStop = useCallback(() => {
    userAbortedRef.current = true;
    // 通知后端取消正在执行的任务，避免服务端继续跑完。
    // ★ 2026-12-24 压测实证：原先先 abort SSE 再发 cancel，服务端 res.close 处理器
    //   会先把断连解释成「浏览器关闭→后台 durable 续跑」，导致任务点停止后仍在后台跑完。
    //   先发出显式取消请求（keepalive 确保页面卸载/流关闭时也送达），再断开本地流。
    const sid = effectiveSessionIdRef.current;
    if (sid) {
      fetch("/api/chat/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: sid }),
        keepalive: true,
      }).catch(() => {
        // 后端取消失败不阻断前端中断流程
      });
    }
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setIsStreaming(false);
    isStreamingRef.current = false;
    setStatusMessage(null);
  }, []);

  const pushInputHistory = useCallback((text: string) => {
    if (!inputHistoryEnabled || !text.trim()) return;
    const hist = inputHistoryRef.current;
    const idx = hist.indexOf(text);
    if (idx !== -1) hist.splice(idx, 1);
    hist.unshift(text);
    if (hist.length > inputHistoryMax) hist.length = inputHistoryMax;
    try { localStorage.setItem("evoclaw_input_history", JSON.stringify(hist)); } catch { /* quota exceeded */ }
  }, [inputHistoryEnabled, inputHistoryMax]);

  const showHistoryHint = useCallback((index: number) => {
    const hist = inputHistoryRef.current;
    if (hist.length === 0) return;
    const pos = index === -1 ? hist.length + 1 : index + 1;
    setHistoryPositionHint(`${pos}/${hist.length}`);
    setTimeout(() => setHistoryPositionHint(null), 1500);
  }, []);

  const handleEnqueue = useCallback(() => {
    const text = input.trim();
    if (!text) return;
    if (messageQueue.length >= 10) {
      setStatusMessage(t("chat.queue_full"));
      setTimeout(() => setStatusMessage(null), 2000);
      return;
    }
    // 乐观更新：先加入本地队列，再同步到后端；后端返回真实 item.id 用于删除
    const localId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setMessageQueue(prev => [...prev, { id: localId, message: text }]);
    setInput("");
    // Also sync to backend QueueManager
    const sid = effectiveSessionIdRef.current;
    if (sid) {
      (async () => {
        try {
          const res = await fetch("/api/queue/enqueue", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionId: sid, message: text, mode: "followup" }),
          });
          if (!res.ok) return;
          const data = await res.json().catch(() => null);
          const backendId = data && data.item && typeof data.item.id === "string" ? data.item.id : null;
          if (backendId && backendId !== localId) {
            setMessageQueue(prev => prev.map((q) => q.id === localId ? { id: backendId, message: text } : q));
          }
        } catch { /* 后端同步失败不影响本地队列展示 */ }
      })();
    }
  }, [input, messageQueue.length]);

  const handleDequeue = useCallback((index: number) => {
    setMessageQueue(prev => {
      const item = prev[index];
      const newQueue = prev.filter((_, i) => i !== index);
      // Also sync to backend：用后端 item.id 删除（不再用消息文本，避免 404）
      const sid = effectiveSessionIdRef.current;
      if (sid && item) {
        fetch(`/api/queue/${encodeURIComponent(item.id)}`, { method: "DELETE" }).catch(() => {});
      }
      return newQueue;
    });
  }, []);

  // ── Load messages when sessionId prop changes ──
  useEffect(() => {
    const prevSessionId = effectiveSessionIdRef.current;
    effectiveSessionIdRef.current = initialSessionId || null;

    // Save current messages to cache for the previous session
    if (prevSessionId && currentMessagesRef.current.length > 0) {
      sessionMessagesCache.current.set(prevSessionId, [...currentMessagesRef.current]);
    }

    setContextUsed(0);
    setMessageQueue([]);
    setShowQueuePanel(false);

    if (!initialSessionId) {
      setMessages([]);
      hasLocalMessagesRef.current = false;
      return;
    }

    // Check cache first
    const cached = sessionMessagesCache.current.get(initialSessionId);
    if (cached && cached.length > 0) {
      setMessages(cached);
      hasLocalMessagesRef.current = true;
      const allText = cached.map(t => t.content || "").join("");
      setContextUsed(estimateTokens(allText));
      return;
    }

    // No cache — load from server
    hasLocalMessagesRef.current = false;
    (async () => {
      setIsLoadingHistory(true);
      try {
        const res = await fetch(`/api/sessions/default/${initialSessionId}`);
        if (!res.ok) { setMessages([]); return; }
        const data = await res.json();
        const turns = mapSessionTurnsToMessages(
          (data.turns || []) as Array<Record<string, unknown>>,
          initialSessionId
        );

        if (turns.length > 0) {
          setMessages(turns);
          sessionMessagesCache.current.set(initialSessionId, turns);
          hasLocalMessagesRef.current = true;
          const allText = turns.map(t => t.content || "").join("");
          setContextUsed(estimateTokens(allText));
        } else {
          setMessages([]);
        }
      } catch {
        setMessages([]);
      } finally {
        setIsLoadingHistory(false);
      }
    })();
  }, [initialSessionId]);

  /** 用户手动滚到最新：恢复跟随并立刻贴底。 */
  const jumpToLatest = useCallback(() => {
    stickyBottomRef.current = true;
    setShowJumpToLatest(false);
    const end = messagesEndRef.current;
    if (!end) return;
    const container = messagesContainerRef.current;
    if (container) container.scrollTop = container.scrollHeight;
    else end.scrollIntoView({ behavior: "instant" });
    inputRef.current?.focus();
  }, []);

  /** 用户上滚即释放跟随旗标；新内容到达时不再抢滚动条（Hermes #59591 同款）。 */
  const handleMessagesScroll = useCallback(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    const pinned = isPinnedToBottom(el);
    stickyBottomRef.current = pinned;
    setShowJumpToLatest(!pinned);
  }, []);

  useEffect(() => {
    // 只有仍贴在底部（或首次加载）时才跟随输出；用户上滚看历史时不打断。
    if (shouldFollowOutput(stickyBottomRef.current)) {
      messagesEndRef.current?.scrollIntoView({ behavior: "instant" });
    }
  }, [messages]);

  // 切换会话时总是从最新消息开始，重置跟随状态。
  useEffect(() => {
    stickyBottomRef.current = true;
    setShowJumpToLatest(false);
    messagesEndRef.current?.scrollIntoView({ behavior: "instant" });
  }, [initialSessionId]);

  // 全局快捷键 Ctrl+End / ⌘↓：无论焦点在消息区还是输入框都能跳到最新。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "End" && (e.ctrlKey || e.metaKey) && stickyBottomRef.current === false) {
        e.preventDefault();
        jumpToLatest();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [jumpToLatest]);

  useEffect(() => {
    currentMessagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    attachedFilesRef.current = attachedFiles;
  }, [attachedFiles]);

  useEffect(() => {
    const sid = effectiveSessionIdRef.current;
    if (sid && messages.length > 0) {
      sessionMessagesCache.current.set(sid, [...messages]);
    }
  }, [messages]);

  // Voice setup
  const onVoiceResult = useCallback((text: string, isFinal: boolean) => {
    if (!isFinal) {
      setVoiceInterim(text);
      return;
    }
    setVoiceInterim("");
    setInput((prev) => {
      const combined = (prev.trim() + " " + text).trim();
      return combined;
    });
    if (voiceConfig?.autoSubmit && text.trim()) {
      setTimeout(() => handleSendRef.current(text.trim()), 100);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voiceConfig?.autoSubmit]);

  const onVoiceError = useCallback((error: string) => {
    setVoiceToast(`${t("chat.voice_not_supported")}: ${error}`);
    setTimeout(() => setVoiceToast(null), 4000);
  }, [t]);

  const onVoiceStateChange = useCallback((state: VoiceState) => {
    if (state === "listening") {
      setVoiceToast(t("chat.voice_listening"));
    } else if (state === "error") {
      setVoiceToast(t("chat.voice_not_supported"));
      setTimeout(() => setVoiceToast(null), 4000);
    } else {
      setVoiceToast(null);
    }
  }, [t]);

  const voice = useVoice({
    language: voiceConfig?.language || "zh-CN",
    continuous: voiceConfig?.continuous ?? true,
    interimResults: voiceConfig?.interimResults ?? true,
    autoSubmit: false,
    onResult: onVoiceResult,
    onError: onVoiceError,
    onStateChange: onVoiceStateChange,
  });

  const refreshVoiceConfig = useCallback(() => {
    voiceAbortControllerRef.current?.abort();
    voiceAbortControllerRef.current = new AbortController();
    voiceApi.get(voiceAbortControllerRef.current.signal).then((data) => {
      setVoiceConfig(data.config);
      setVoiceEnabledBackend(data.config.enabled && data.status.available);
    }).catch(() => {
      setVoiceEnabledBackend(false);
    });
  }, []);

  useEffect(() => {
    refreshVoiceConfig();
    const interval = setInterval(refreshVoiceConfig, 60000);
    const onVisible = () => { if (!document.hidden) refreshVoiceConfig(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      voiceAbortControllerRef.current?.abort();
      voiceAbortControllerRef.current = null;
    };
  }, [refreshVoiceConfig]);

  // Cleanup: revoke blob URLs and clear intervals/timers on unmount
  useEffect(() => {
    return () => {
      // 使用 ref 获取最新的 attachedFiles，避免空依赖闭包捕获初始值导致 blob URL 泄漏
      attachedFilesRef.current.forEach(f => {
        if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
      });
      intervalsRef.current.forEach(id => clearInterval(id));
      intervalsRef.current = [];
      if (durablePollingRef.current) {
        clearInterval(durablePollingRef.current.timer);
        durablePollingRef.current = null;
      }
      timersRef.current.forEach(id => clearTimeout(id));
      timersRef.current = [];
      statusAbortControllerRef.current?.abort();
      statusAbortControllerRef.current = null;
      voiceAbortControllerRef.current?.abort();
      voiceAbortControllerRef.current = null;
      voice.stopListening();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSendRef = useRef<(queuedText?: string) => void>(() => {});
  useEffect(() => {
    handleSendRef.current = handleSend;
  });
  const handleSend = async (queuedText?: string) => {
    voice.stopListening();
    userAbortedRef.current = false;
    // 用户主动发送（或重试）意味着要回到对话前沿：恢复跟随，避免新消息发在屏幕外。
    stickyBottomRef.current = true;
    setShowJumpToLatest(false);
    const text = (queuedText || input).trim();
    const readyFiles = queuedText ? [] : attachedFiles.filter(f => f.status === "done");
    const hasContent = text.length > 0 || readyFiles.length > 0;
    if (!hasContent || isStreamingRef.current) return;

    let sessionId = effectiveSessionIdRef.current;
    if (!sessionId) {
      try {
        const res = await fetch("/api/sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agentId: "default" }),
        });
        if (res.ok) {
          const data = await res.json();
          sessionId = data.session?.sessionId || data.sessionId;
          if (sessionId) {
            effectiveSessionIdRef.current = sessionId;
            onSessionCreated?.(sessionId);
          }
        }
        if (!sessionId) {
          showToast(t("chat.session_create_failed", "创建会话失败，请重试"), "error");
          return;
        }
      } catch (err) {
        console.warn("[Chat] Session creation failed:", err);
        showToast(t("chat.session_create_failed", "创建会话失败，请重试"), "error");
        return;
      }
    }

    const attachmentsForMsg = readyFiles.length > 0 ? readyFiles.map(f => ({...f})) : undefined;

    const userMsg: WebChatMessage = {
      id: `user-${Date.now()}`,
      role: "user",
      content: text || (readyFiles.length > 0 ? t("chat.files_sent").replace("{0}", String(readyFiles.length)) : ""),
      timestamp: new Date().toISOString(),
      attachments: attachmentsForMsg,
    };

    setMessages((prev) => [...prev, userMsg]);
    hasLocalMessagesRef.current = true;
    pushInputHistory(text);
    if (!queuedText) {
      setInput("");
      if (readyFiles.length > 0) {
        setAttachedFiles(prev => {
        const done = prev.filter(f => f.status === "done");
        done.forEach(f => { if (f.previewUrl) URL.revokeObjectURL(f.previewUrl); });
        return prev.filter(f => f.status !== "done");
      });
      }
    }
    setIsStreaming(true);
    isStreamingRef.current = true;
    setLoadingMessageIndex(0);
    setCurrentProgress(0);

    const botMsgId = `bot-${Date.now()}`;
    const botMsg: WebChatMessage = {
      id: botMsgId,
      role: "assistant",
      content: "",
      timestamp: new Date().toISOString(),
    };

    setMessages((prev) => [...prev, botMsg]);
    activeBubbleIdRef.current = botMsgId;

    let msgIndex = 1;
    setLoadingMessageIndex(1);
    
    const progressInterval = setInterval(() => {
      setCurrentProgress((prev) => Math.min(prev + secureRandom() * 10 + 3, 85));
      msgIndex = (msgIndex % (loadingMessages.length - 1)) + 1;
      setLoadingMessageIndex(msgIndex);
    }, 3000);
    intervalsRef.current.push(progressInterval);

    const statusInterval = setInterval(async () => {
      try {
        statusAbortControllerRef.current?.abort();
        statusAbortControllerRef.current = new AbortController();
        const res = await fetch(`/api/chat/status?sessionId=${sessionId}`, { signal: statusAbortControllerRef.current.signal });
        if (res.ok) {
          const status = await res.json();
          if (status && status.phase && status.phase !== "idle") {
            const phaseLabels: Record<string, string> = {
              thinking: t("chat.phase.thinking"),
              tool_calling: t("chat.phase.tool_calling"),
              generating: t("chat.phase.generating"),
              done: t("chat.phase.done"),
              error: t("chat.phase.error"),
              splitting: t("chat.phase.splitting"),
              subtask_executing: t("chat.phase.subtask_executing"),
              resuming: t("chat.phase.resuming"),
              working: t("chat.phase.working"),
            };
            const label = phaseLabels[status.phase] || status.phase;
            const subtaskInfo = status.subtaskIndex !== undefined && status.subtaskTotal !== undefined
              ? ` (${status.subtaskIndex + 1}/${status.subtaskTotal})`
              : "";
            setStatusMessage(`${label}${subtaskInfo}: ${status.detail}`);
            setCurrentProgress(prev => Math.max(prev, status.progress || 0));
          }
        }
      } catch { /* ignore polling errors */ }
    }, 3000);
    intervalsRef.current.push(statusInterval);

    try {
      const attachmentPayload = readyFiles.length > 0 ? readyFiles.map(f => ({
        name: f.name,
        type: f.type,
        size: f.size,
        data: f.data || null,
      })) : undefined;

      // ── Durable 后台续跑轮询 ─────────────────────────────────────────
      // 当本轮以 ⏳ 检查点回复结束（done / 非流式响应带 durableTaskId）时，
      // 启动对 /api/durable-tasks/:id 的轮询（10s 一次），直到任务进入
      // 终态（completed / failed / cancelled）。完成后把 finalReply 追加
      // 为新的助手气泡，让"任务后台完成 → 用户看到结果"的链路闭环。
      // 用户切会话/卸载时清理（durablePollingRef 随组件卸载清空）。
      const startDurablePolling = (durableTaskId: string) => {
        if (durablePollingRef.current?.taskId === durableTaskId) return;
        if (durablePollingRef.current) clearInterval(durablePollingRef.current.timer);
        const MAX_POLLS = 60; // ~10 分钟上限，超时后保留 ⏳ 状态由用户 /resume
        let polls = 0;
        const timer = setInterval(async () => {
          polls += 1;
          try {
            const res = await fetch(`/api/durable-tasks/${encodeURIComponent(durableTaskId)}`);
            if (!res.ok) {
              if (res.status === 404) {
                // 任务已不存在（被取消/清理）→ 停止轮询
                if (durablePollingRef.current?.timer === timer) clearInterval(timer);
                durablePollingRef.current = null;
                return;
              }
              return; // 5xx 等瞬时错误：下一轮再试
            }
            const task = await res.json() as {
              status: string;
              progress: string[];
              finalReply?: string;
              error?: string;
            };
            if (task.status === "running") {
              // 进行中：展示最新进度行（复用 statusMessage，与前台任务一致）
              const last = task.progress[task.progress.length - 1];
              if (last) setStatusMessage(`🔄 后台续跑中：${last}`);
              if (polls >= MAX_POLLS && durablePollingRef.current?.timer === timer) {
                clearInterval(timer);
                durablePollingRef.current = null;
                setStatusMessage(`🔄 后台任务 ${durableTaskId} 仍在运行，可随时输入 /resume 继续`);
              }
              return;
            }
            // 终态 → 停止轮询并落地结果
            if (durablePollingRef.current?.timer === timer) clearInterval(timer);
            durablePollingRef.current = null;
            setStatusMessage(null);
            const resultId = `${botMsgId}-durable-${durableTaskId}`;
            if (task.status === "completed") {
              const body = task.finalReply || "✅ 后台任务已完成。";
              setMessages((prev) =>
                prev.some((m) => m.id === resultId)
                  ? prev.map((m) => (m.id === resultId ? { ...m, content: body } : m))
                  : [...prev, {
                      id: resultId,
                      role: "assistant" as const,
                      content: `✅ 后台任务已完成，结果如下：\n\n${body}`,
                      timestamp: new Date().toISOString(),
                      isFinalSummary: true,
                    }],
              );
            } else if (task.status === "failed") {
              setMessages((prev) =>
                prev.some((m) => m.id === resultId)
                  ? prev.map((m) => (m.id === resultId ? { ...m, content: `❌ 后台任务失败：${task.error || "未知错误"}` } : m))
                  : [...prev, {
                      id: resultId,
                      role: "assistant" as const,
                      content: `❌ 后台任务失败：${task.error || "未知错误"}\n可输入 /resume 重试。`,
                      timestamp: new Date().toISOString(),
                      isFinalSummary: true,
                    }],
              );
            } else {
              // cancelled / paused
              setMessages((prev) =>
                prev.some((m) => m.id === resultId)
                  ? prev
                  : [...prev, {
                      id: resultId,
                      role: "assistant" as const,
                      content: `⏸️ 后台任务已${task.status === "cancelled" ? "取消" : "暂停"}，可输入 /resume 继续。`,
                      timestamp: new Date().toISOString(),
                    }],
              );
            }
          } catch { /* 网络错误：下一轮再试 */ }
        }, 10_000);
        durablePollingRef.current = { timer, taskId: durableTaskId };
      };

      const FETCH_TIMEOUT = 1_200_000;
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT);

      setProgressSteps([]);
      streamLogRef.current = [];
    thinkingTraceRef.current = [];
      liveReasoningRef.current = "";
      if (reasoningTimerRef.current) {
        clearTimeout(reasoningTimerRef.current);
        reasoningTimerRef.current = null;
      }

      /**
       * 把思考轨迹挂到当前活跃气泡上（实时可见 + 结束后保留）。
       * liveReasoning 非空时一并写入，供气泡里直接显示"模型正在想什么"。
       */
      const applyThinkingSteps = (steps: ThinkingStep[], liveReasoning?: string) => {
        thinkingTraceRef.current = steps;
        setMessages((prev) =>
          prev.map((m) =>
            m.id === (activeBubbleIdRef.current ?? botMsgId)
              ? {
                  ...m,
                  thinkingTrace: steps,
                  thinkingSummary: pickThinkingSummary(steps),
                  ...(liveReasoning !== undefined ? { liveReasoning } : {}),
                }
              : m,
          ),
        );
      };

      let res: Response;
      try {
        res = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ 
            message: text, 
            sessionId: sessionId,
            attachments: attachmentPayload,
            stream: true,
          }),
          signal: controller.signal,
        });
      } catch (fetchErr) {
        clearTimeout(timeoutId);
        abortControllerRef.current = null;
        if (fetchErr instanceof DOMException && fetchErr.name === "AbortError") {
          // ★ 2026-12-22 审计修复：标志**不在此复位**——与 SSE 阶段 catch
          // 同口径。此处 return 仍会执行外层 finally 的自动出队；若先复位
          // 标志，finally 读到的 aborted 恒为 false，用户中止后 300ms 下一条
          // 仍被静默自动发送。复位统一收口到 finally（读后即复位）。
          const wasUserAbort = userAbortedRef.current;
          const abortMsg = wasUserAbort
            ? t("chat.stopped")
            : t("chat.timeout");
          setMessages((prev) =>
            prev.map((m) =>
              m.id === (activeBubbleIdRef.current ?? botMsgId)
                ? { ...m, content: m.content ? m.content + "\n\n---\n⚠️ " + abortMsg : "⚠️ " + abortMsg }
                : m,
            ),
          );
        } else {
          const netErrMsg = t("chat.network_error", "Network error — cannot reach server");
          setMessages((prev) =>
            prev.map((m) =>
              m.id === (activeBubbleIdRef.current ?? botMsgId)
                ? { ...m, content: m.content ? m.content + "\n\n---\n⚠️ " + netErrMsg : "⚠️ " + netErrMsg }
                : m,
            ),
          );
        }
        return;
      } finally {
        clearTimeout(timeoutId);
      }

      const contentType = res.headers.get("content-type") || "";

      if (contentType.includes("text/event-stream") && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let finalData: Record<string, unknown> | null = null;
        // ★ SSE 事件名状态必须**跨 chunk 保持**（2026-11-06 修复）：
        //   原实现在 `while (true)` 循环内声明 `let currentEvent = ""`，
        //   每个 TCP 分片到达时重置。Gateway 的 `event: done\ndata: {...}\n\n`
        //   单帧可达数十 KB（大回复 + thinkingSteps 轨迹），一旦发送端分片的
        //   切割点落在 `event:` 行与 `data:` 行之间，data 行就带着
        //   `currentEvent === ""` 落到下一 chunk 的解析循环里——
        //   被 `&& currentEvent` 条件**静默丢弃**。现象：终结 done（携带
        //   contextTokens/contextLimit）被丢 → 上下文用量分子永远停在旧值，
        //   进度条不动 →「分线和分子不能正确及时显示」的直接根因之一。
        //   提升到循环外后，帧中先到的 event 名保留到随附的 data 行。
        let currentEvent = "";

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";

            for (const line of lines) {
              if (line.startsWith("event: ")) {
                currentEvent = line.slice(7).trim();
              } else if (line.startsWith("data: ") && currentEvent) {
                try {
                  const eventData = JSON.parse(line.slice(6));

                  if (currentEvent === "done") {
                    // ★ 一轮可能先后到达两个 done：agent 侧「任务完成」done
                    //   （早到，携 thinkingSteps）与网关权威终 done（最晚，
                    //   携 contextTokens/contextLimit）。必须合并而非覆盖：
                    //   覆盖会让分母永远停在「？」、分子冻结在末次 usage 值
                    //   （2026-12-03 用户报告 "?30.3k / ?词元" 的根因）。
                    if (finalData) {
                      Object.assign(finalData, eventData);
                    } else {
                      finalData = eventData;
                    }
                    // ★ 后台续跑闭环：done 带 durableTaskId（⏳ 检查点回复）时，
                    //   后台完成事件无 WS 投递路径，前端轮询直至终态。
                    const dtId = eventData.durableTaskId as string | undefined;
                    if (dtId) startDurablePolling(dtId);
                    // ★ done 也带完整轨迹快照：任务结束时必须落地一次，
                    //   否则"完成后展开思考过程"就只剩空面板（2026-10-08）。
                    if (Array.isArray(eventData.thinkingSteps) && eventData.thinkingSteps.length > 0) {
                      applyThinkingSteps(eventData.thinkingSteps as ThinkingStep[]);
                    }
                  } else if (currentEvent === "usage") {
                    // ★ 上下文用量实时刷新（2026-11-06）：agent 每次 LLM
                    //   调用结束即下发 usage 事件（promptTokens = 本次实际
                    //   发送的上下文词元数），分子/进度条随调用轮次即时更新。
                    //   原实现只在流终结 done 里算一次 —— 长任务跑十几分钟，
                    //   数值全程停留在上一轮的旧值（不实时）；且巨型 done 帧
                    //   跨 chunk 被丢弃时（见上方 currentEvent 修复）还会被
                    //   错判为"数字从此消失"（不正确）。
                    //   流尾 done 仍是权威源：末值与实时值不一致时以 done 收口。
                    const promptTokens = positiveTokenCount(eventData.promptTokens);
                    if (promptTokens !== undefined) {
                      setContextUsed(promptTokens);
                      // 该通道上报的是 provider usage 真实值，非本地估算
                      setContextEstimated(false);
                    }
                    // ★ 2026-12-18 用户反馈：分母「?词元」在执行过程中长期不更新。
                    //   agent 现在随 usage 事件提前下发 contextLimit（与终态
                    //   done 同 resolver），前端收到即写入，不再只依赖流尾 done。
                    const usageLimit = positiveTokenCount(eventData.contextLimit);
                    if (usageLimit !== undefined) {
                      setContextLimit(usageLimit);
                    }
                  } else if (currentEvent === "reasoning") {
                    // ── 模型推理原文（流式）──
                    // 用户诉求（2026-10-08 小米模型）：展开后要看到大模型的
                    // 思考与分析过程，而不是一堆「正在生成回复...」。
                    const delta = (eventData.reasoningDelta as string) || "";
                    const full = (eventData.reasoningText as string) || (liveReasoningRef.current + delta);
                    const rIdx = typeof eventData.roundIndex === "number" ? eventData.roundIndex : undefined;
                    liveReasoningRef.current = full;
                    // 节流刷新：推理 chunk 每几十毫秒一个，不能每字 setState
                    if (!reasoningTimerRef.current) {
                      const wait = Math.max(0, 100 - (Date.now() - lastReasoningRenderAtRef.current));
                      reasoningTimerRef.current = setTimeout(() => {
                        reasoningTimerRef.current = null;
                        lastReasoningRenderAtRef.current = Date.now();
                        const text = liveReasoningRef.current;
                        applyThinkingSteps(mergeLiveReasoning(thinkingTraceRef.current, text, rIdx) as ThinkingStep[], text);
                      }, wait);
                    }
                  } else if (currentEvent === "error") {
                    // ★ agent 侧产生的 error 事件把文案放在 `detail`（如
                    //   "⚠️ 检测到破坏性命令…"、"工具循环中断"），只有 gateway
                    //   的终结错误用 `message`。原实现只读 `message`，于是 agent
                    //   的告警文案全部被丢弃、只剩一句笼统的"处理出错"。
                    const errMsg = eventData.message || eventData.detail || t("chat.process_error");
                    setMessages((prev) =>
                      prev.map((m) =>
                        m.id === (activeBubbleIdRef.current ?? botMsgId)
                          ? { ...m, content: m.content ? m.content + "\n\n---\n⚠️ " + errMsg : "⚠️ " + errMsg }
                          : m,
                      ),
                    );
                  } else if (currentEvent === "understanding") {
                    const step: ProgressStep = {
                      type: "understanding",
                      detail: eventData.text || "",
                      timestamp: Date.now(),
                    };
                    setProgressSteps((prev) => [...prev, step]);
                    streamLogRef.current.push(`📋 ${step.detail}`);
                    setStatusMessage(`📋 ${eventData.text || t("chat.processing")}`);
} else if (currentEvent === "working") {
                      const detail = (eventData.detail as string) || t("chat.working");
                      setStatusMessage(`${t("chat.phase.working_emoji")} ${detail}`);
                      // ★ 同样写入 streamLog：此前 working 阶段只更新状态文字，
                      // 流式结束后就消失了 —— 用户要求「所有流式输出都要保留」。
                      streamLogRef.current.push(`⚙️ ${detail}`);
                    } else if (currentEvent === "progress_summary") {
                    const summaryType = eventData.type as string;
                    const summaryCount = eventData.count as number;
                    const detail = eventData.detail as string || "";
                    let label = "";
                    if (summaryType === "search_progress") {
                      label = t("chat.search_progress").replace("{0}", String(summaryCount));
                    } else if (summaryType === "fetch_progress") {
                      label = t("chat.fetch_progress").replace("{0}", String(summaryCount));
                    } else if (summaryType === "search_done") {
                      label = t("chat.search_done").replace("{0}", String(summaryCount));
                    } else if (summaryType === "fetch_done") {
                      label = t("chat.fetch_done").replace("{0}", String(summaryCount));
                    }
                    const step: ProgressStep = {
                      type: "progress_summary",
                      detail: label,
                      timestamp: Date.now(),
                      summaryType,
                      summaryCount,
                    };
                    setProgressSteps((prev) => {
                      const filtered = prev.filter(s =>
                        !(s.type === "progress_summary" && s.summaryType === summaryType && s.summaryCount === summaryCount)
                      );
                      return [...filtered, step];
                    });
                    if (label) {
                      streamLogRef.current.push(label);
                      setStatusMessage(label);
                    }
                  } else {
                    const step: ProgressStep = {
                      type: eventData.type || currentEvent,
                      detail: eventData.detail || "",
                      progress: eventData.progress,
                      toolName: eventData.toolName,
                      toolResult: eventData.toolResult,
                      toolError: eventData.toolError,
                      round: eventData.round,
                      timestamp: Date.now(),
                    };
                    // MCP notifications/progress（tool_progress）：同一工具的进度
                    // 就地更新，避免 500ms 一条把执行过程刷满；百分比进状态栏。
                    if (step.type === "tool_progress") {
                      setProgressSteps((prev) => {
                        const last = prev[prev.length - 1];
                        if (last && last.type === "tool_progress" && last.toolName === step.toolName) {
                          return [...prev.slice(0, -1), step];
                        }
                        return [...prev, step];
                      });
                      if (typeof step.progress === "number") {
                        setStatusMessage(`⏳ ${step.toolName || ""} ${step.progress}%`);
                      }
                    }
                    const isSearchOrFetchResult = step.type === "tool_result" && (step.toolName === "web_search" || step.toolName === "fetch_node_page");
                    // ★ 刷屏噪声过滤（2026-10-08）：`token` 每片段一条、
                    //   `status`+generating 每 50ms 一条，detail 恒为
                    //   「正在生成回复...」。用户原话：展开看到的是"大量的
                    //   正在生成回复"，而模型真正在想什么一个字都没有。
                    //   正文已经在气泡里逐字渲染，这里再记一份纯属重复。
                    const isNoise = isNoiseProgressStep({
                      type: step.type,
                      phase: eventData.phase as string | undefined,
                      detail: step.detail,
                    });
                    if (step.type === "tool_progress") {
                      // 上面已就地更新，不再走通用追加分支。
                    } else if (!isSearchOrFetchResult && !isNoise) {
                      setProgressSteps((prev) => {
                        const lastStep = prev[prev.length - 1];
                        if (lastStep && lastStep.type === step.type && lastStep.toolName === step.toolName && lastStep.detail === step.detail) {
                          return prev;
                        }
                        return [...prev, step];
                      });
                      streamLogRef.current.push(stepToLine(step));
                    }

                    // ── 正文渲染：全量替换（reply）与增量追加（delta）双路径 ──
                    // P0 欠账修复（2026-10-12）：后端 token 事件默认只带 delta
                    // 增量（不再塞全量累积 reply，省掉 3MB 长任务下占 95% 体积的
                    // 平方增长冗余）。前端按字段存在与否自动分流：
                    //   - reply 存在（旧客户端/旧后端）→ 全量替换
                    //   - delta 存在（新客户端/新后端）→ 追加到当前气泡
                    // done 事件仍是权威全量来源，增量路径若与全量冲突以 done 为准。
                    const hasReply = !!eventData.reply;
                    const hasDelta = !!eventData.delta;
                    if (eventData.phase === "generating" && (hasReply || hasDelta)) {
                      const roundIdx = typeof eventData.roundIndex === "number" ? eventData.roundIndex : null;

                      if (hasReply) {
                        const newReply = eventData.reply as string;
                        if (roundIdx !== null && roundIdx > 1) {
                          // ★ 后端显式声明这是第 N 轮 → 新建一个气泡。
                          // 用户诉求（2026-10-08）：「下一条内容不要显示在上一条内容的气泡里，
                          // 而是要新建一个气泡。」旧实现靠"长度 < 一半"猜测换轮，
                          // 换轮时把旧内容塞进同一个气泡的折叠区 → 看起来就是被冲掉。
                          //
                          // ★ 自检修正（23:3x）：原实现给上一轮改名
                          //（`sealedId = ${botMsgId}-r${roundIdx-1}`）有两个问题——
                          //   a) 首轮气泡 id 是**裸 botMsgId**（不是 -r1），命名不一致；
                          //   b) 改名会打断 showThinking 等**按 id 索引**的展开状态。
                          // 改为「只追加、不改名」，id 由 roundIndex 唯一确定。
                          const newBubbleId = `${botMsgId}-r${roundIdx}`;
                          setMessages((prev) => {
                            const next = applyRoundContent(prev, {
                              botMsgId,
                              activeBubbleId: activeBubbleIdRef.current ?? botMsgId,
                              roundIndex: roundIdx,
                              reply: newReply,
                            });
                            activeBubbleIdRef.current = next.activeBubbleId;
                            return next.messages.map((m) => {
                              const hit = prev.find((o) => o.id === m.id);
                              return hit ? { ...hit, ...m } : { ...m, timestamp: new Date().toISOString() };
                            });
                          });
                        } else {
                          setMessages((prev) =>
                            prev.map((m) => (m.id === (activeBubbleIdRef.current ?? botMsgId) ? { ...m, content: newReply } : m)),
                          );
                        }
                      } else {
                        // 增量路径：把 delta 追加到当前活动气泡。
                        // 首轮气泡 id 是裸 botMsgId；第 N 轮气泡 id 是 `${botMsgId}-r${N}`。
                        // 后端在每轮首个 token 上带 roundIndex，前端据此新建气泡。
                        const deltaText = eventData.delta as string;
                        setMessages((prev) => {
                          let targetId: string;
                          if (roundIdx !== null && roundIdx > 1) {
                            targetId = `${botMsgId}-r${roundIdx}`;
                          } else {
                            targetId = activeBubbleIdRef.current ?? botMsgId;
                          }
                          activeBubbleIdRef.current = targetId;
                          const existing = prev.find((m) => m.id === targetId);
                          if (existing) {
                            return prev.map((m) =>
                              m.id === targetId ? { ...m, content: m.content + deltaText } : m,
                            );
                          }
                          // 该轮首个 delta 到达（气泡尚未创建）→ 新建
                          const created: WebChatMessage = {
                            id: targetId,
                            role: "assistant",
                            content: deltaText,
                            timestamp: new Date().toISOString(),
                          };
                          return [...prev, created];
                        });
                      }
                    }

                    // ── 思考轨迹（实时）──
                    // 后端在关键节点（工具决策/结果/失败/自动续跑）带上完整快照，
                    // 这里直接挂到消息上，执行过程中就能看到，结束后也不会消失。
                    if (Array.isArray(eventData.thinkingSteps) && eventData.thinkingSteps.length > 0) {
                      applyThinkingSteps(eventData.thinkingSteps as ThinkingStep[]);
                    }

                    if (eventData.phase) {
                      const phaseLabels: Record<string, string> = {
                        thinking: t("chat.phase.thinking_emoji"),
                        tool_calling: t("chat.phase.tool_calling_emoji"),
                        generating: t("chat.phase.generating_emoji"),
                        done: t("chat.phase.done_emoji"),
                        error: t("chat.phase.error_emoji"),
                        splitting: t("chat.phase.splitting_emoji"),
                        subtask_executing: t("chat.phase.subtask_executing_emoji"),
                        resuming: t("chat.phase.resuming_emoji"),
                        working: t("chat.phase.working_emoji"),
                      };
                      const label = phaseLabels[eventData.phase] || eventData.phase;
                      const subtaskInfo = eventData.subtaskIndex !== undefined && eventData.subtaskTotal !== undefined
                        ? ` (${eventData.subtaskIndex + 1}/${eventData.subtaskTotal})`
                        : "";
                      setStatusMessage(`${label}${subtaskInfo}: ${eventData.detail}`);
                    }
                    if (typeof eventData.progress === "number") {
                      setCurrentProgress(eventData.progress);
                    }
                  }
                } catch (err) {
                  console.error("[WebChat] Failed to parse SSE event data:", err);
                }
                currentEvent = "";
              } else if (line.trim() === "") {
                currentEvent = "";
              }
            }
          }
        } catch (readErr) {
          if (readErr instanceof DOMException && readErr.name === "AbortError") {
            // ★ U4（2026-12-21 审计）：标志**不在此复位**——return 仍会执行
            // finally 的自动出队；此处复位会让 finally 看不到中止。
            // 复位统一收口到 finally（读后即复位，见 auto-dequeue 前）。
            const wasUserAbort = userAbortedRef.current;
            const abortMsg = wasUserAbort ? t("chat.stopped") : t("chat.timeout_short");
            setMessages((prev) =>
              prev.map((m) =>
                m.id === (activeBubbleIdRef.current ?? botMsgId)
                  ? { ...m, content: m.content ? m.content + "\n\n---\n⚠️ " + abortMsg : "⚠️ " + abortMsg }
                  : m,
              ),
            );
            return;
          }
        }

        if (finalData) {
          if (finalData.permissionRequests && (finalData.permissionRequests as Array<unknown>).length > 0) {
            const reqs: PermissionRequest[] = (finalData.permissionRequests as Array<Record<string, unknown>>).map((p) => ({
              id: (p.id as string) || "",
              operation: (p.operation as string) || "",
              description: (p.description as string) || "",
              target: (p.target as string) || "",
              messageId: botMsgId,
            }));
            const nonWhitelisted = reqs.filter((r) => !isWhitelisted(r.operation));
            if (nonWhitelisted.length > 0) {
              setPendingPermissions(nonWhitelisted);
              setShowPermissionModal(true);
              return;
            } else {
              await autoApprovePermissions(reqs);
            }
          }

          setMessages((prev) => {
            const activeId = activeBubbleIdRef.current ?? botMsgId;
            const finalReply = (finalData!.reply as string) || "";
            // ★ 2026-12-17 用户诉求：最后总结不再单独出一个气泡，直接在
            //   上一任务会话的最后一句里加一句「本回合共调用…次工具，任务最终完成」。
            //   统计口径仍来自真实执行记录（thinkingTrace），但不再造第二个
            //   assistant 气泡，也不再渲染「✅/❌ 任务完成」横幅。
            const trace = thinkingTraceRef.current;
            const toolCalls = trace.filter((s) => s.kind === "decision").length;
            const summaryLine = `\n\n${buildInlineCompletionLine(toolCalls)}`;
            return prev.map((m) => {
              if (m.id !== activeId) return m;
              const base = finalReply || m.content || t("chat.empty_response", "(empty response from server)");
              const content = base.endsWith(summaryLine.trim()) ? base : base + summaryLine;
              return {
                ...m,
                content,
                files: (finalData!.files as Array<{ path: string; size: number; downloadUrl: string }>) || [],
              };
            });
          });

          // Context usage numerator: prefer contextTokens (prompt_tokens reported by the
          // last LLM call). Only fall back to tokensUsed / local estimation when the
          // backend could not report it at all.
          const finalContextTokens = positiveTokenCount(finalData.contextTokens);
          const finalTokensUsed = positiveTokenCount(finalData.tokensUsed);
          if (finalContextTokens !== undefined) {
            setContextUsed(finalContextTokens);
            // Whether the numerator itself is an estimate (provider did not report usage)
            setContextEstimated(finalData.contextTokensEstimated === true);
          } else if (finalTokensUsed !== undefined) {
            setContextUsed(finalTokensUsed);
            setContextEstimated(true);
          } else {
            const allText = (currentMessagesRef.current || messages).map(m => m.content).join("") + text + ((finalData.reply as string) || "");
            setContextUsed(estimateTokens(allText));
          }
          const finalContextLimit = positiveTokenCount(finalData.contextLimit);
          if (finalContextLimit !== undefined) {
            setContextLimit(finalContextLimit);
          }
        }
      } else if (res.ok) {
        const data = await res.json();
        
        if (data.permissionRequests && data.permissionRequests.length > 0) {
          const reqs: PermissionRequest[] = data.permissionRequests.map((p: Record<string, unknown>) => ({
            id: (p.id as string) || "",
            operation: (p.operation as string) || "",
            description: (p.description as string) || "",
            target: (p.target as string) || "",
            messageId: botMsgId,
          }));
          const nonWhitelisted = reqs.filter((r) => !isWhitelisted(r.operation));
          if (nonWhitelisted.length > 0) {
            setPendingPermissions(nonWhitelisted);
            setShowPermissionModal(true);
            return;
          } else {
            await autoApprovePermissions(reqs);
          }
        }
        
        setMessages((prev) =>
          prev.map((m) => {
            if (m.id !== botMsgId) return m;
            const nonStreamReply = data.reply || "";
            const nonStreamContent = nonStreamReply || m.content || t("chat.empty_response", "(empty response from server)");
            return {
              ...m,
              content: nonStreamContent,
              files: (data.files as Array<{ path: string; size: number; downloadUrl: string }>) || [],
            };
          }),
        );

        // 非流式路径同样可能带 durableTaskId（⏳ 检查点回复）→ 启动后台轮询
        if (typeof data.durableTaskId === "string" && data.durableTaskId) {
          startDurablePolling(data.durableTaskId);
        }

        const nonStreamTokens = positiveTokenCount(data.tokensUsed);
        if (nonStreamTokens !== undefined) {
          setContextUsed(nonStreamTokens);
        } else {
          const allText = (currentMessagesRef.current || messages).map(m => m.content).join("") + text + (data.reply || "");
          setContextUsed(estimateTokens(allText));
        }
        const nonStreamLimit = positiveTokenCount(data.contextLimit);
        if (nonStreamLimit !== undefined) {
          setContextLimit(nonStreamLimit);
        }
      } else {
        const errText = await res.text().catch(() => "");
        const srvErrMsg = `Server error: ${errText.slice(0, 200)}`;
        setMessages((prev) =>
          prev.map((m) =>
            m.id === (activeBubbleIdRef.current ?? botMsgId)
              ? { ...m, content: m.content ? m.content + "\n\n---\n⚠️ " + srvErrMsg : "⚠️ " + srvErrMsg }
              : m,
          ),
        );
      }
    } catch {
      const unexpErrMsg = t("chat.unexpected_error", "Unexpected error — please retry");
      setMessages((prev) =>
        prev.map((m) =>
          m.id === (activeBubbleIdRef.current ?? botMsgId)
            ? { ...m, content: m.content ? m.content + "\n\n---\n⚠️ " + unexpErrMsg : "⚠️ " + unexpErrMsg }
            : m,
        ),
      );
    } finally {
      clearInterval(progressInterval);
      clearInterval(statusInterval);
      intervalsRef.current = intervalsRef.current.filter(id => id !== progressInterval && id !== statusInterval);
      statusAbortControllerRef.current?.abort();
      statusAbortControllerRef.current = null;
      setStatusMessage(null);
      setIsStreaming(false);
      isStreamingRef.current = false;
      // 会话标题在首条用户消息落盘时派生；一轮结束后刷新列表，侧边栏立即可见。
      if (sessionId) onSessionUpdated?.(sessionId);
      setCurrentProgress(100);
      setProgressSteps([]);
      abortControllerRef.current = null;

      // Persist the streaming trace onto the message so it does not vanish
      // after the final summary — it is rendered as a collapsible section.
      const trace = streamLogRef.current;
      if (trace.length > 0) {
        setMessages((prev) => prev.map((m) =>
          m.id === (activeBubbleIdRef.current ?? botMsgId) ? { ...m, streamLog: trace } : m
        ));
      }
      // 收尾：停掉推理节流定时器（防止流已结束还补一次渲染）
      if (reasoningTimerRef.current) {
        clearTimeout(reasoningTimerRef.current);
        reasoningTimerRef.current = null;
      }
      // 兜底：若后端从未下发过轨迹快照，但确实收到过推理原文，
      // 这里补一条 reasoning 条目 —— 否则用户"看到了思考流，结束后却没了"。
      if (thinkingTraceRef.current.length === 0 && liveReasoningRef.current.trim()) {
        const text = liveReasoningRef.current;
        thinkingTraceRef.current = [
          { kind: "reasoning", title: text.slice(0, 120), detail: text },
        ];
      }
      // 思考轨迹同样落盘到消息对象 —— 否则刷新页面就没了。
      // 这一条是用户诉求「完成后完整保留」的关键：只渲染不保存等于没做。
      const finalTrace = thinkingTraceRef.current;
      if (finalTrace.length > 0) {
        setMessages((prev) => prev.map((m) =>
          m.id === (activeBubbleIdRef.current ?? botMsgId)
            ? {
                ...m,
                thinkingTrace: finalTrace,
                thinkingSummary: pickThinkingSummary(finalTrace),
                // 流式预览到此为止：内容已并入 thinkingTrace，
                // 留着会和展开后的 reasoning 条目重复显示。
                liveReasoning: undefined,
              }
            : m
        ));
      } else {
        // 没有任何轨迹时也要把残留的流式预览清掉
        setMessages((prev) => prev.map((m) => (m.liveReasoning ? { ...m, liveReasoning: undefined } : m)));
      }
      liveReasoningRef.current = "";

      // ★ U4（2026-12-21 审计）：用户中止后不得自动出队下一条。
      // 中止路径的 catch 以 return 退出，仍会执行本 finally；旧实现无条件
      // 出队且 catch 已先行复位标志，中止后 300ms 下一条仍自动发出（静默
      // 覆盖用户中止）。此处先读并复位标志，为 true 时只清空队列不自动发送。
      const aborted = userAbortedRef.current;
      userAbortedRef.current = false;

      // Auto-dequeue next message if queue has items
      // ★ M5：不在 setMessageQueue updater 内做 fetch/setTimeout 副作用
      // （StrictMode 双调用会重复删后端队列项并派发两条消息）。
      setMessageQueue((prev) => {
        if (aborted) return [];
        if (prev.length > 0 && sessionId) {
          // ★ M5：副作用留在 updater 外（见下方）；此处仅返回剩余队列
          return prev.slice(1);
        }
        return prev;
      });
      if (!aborted) {
        const nextMsg = messageQueueRef.current[0];
        if (nextMsg && sessionId) {
          // 从后端队列中删除已出队的项（按 item id，而非消息文本）
          fetch(`/api/queue/${encodeURIComponent(nextMsg.id)}`, { method: "DELETE" }).catch(() => {});
          dequeueTimerRef.current = setTimeout(() => handleSend(nextMsg.message), 300);
        }
      }
    }

  };

  // ── Permission handling ──
  const autoApprovePermissions = async (reqs: PermissionRequest[]) => {
    try {
      const responses = await Promise.all(
        reqs.map((r) =>
          fetch("/api/permission/approve", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ requestId: r.id, whitelist: isWhitelisted(r.operation) }),
          }),
        ),
      );
      // ★ P0：审批可能已过期/已被处理（404）。不再静默吞掉失败——
      //   否则下一次消息会带着没被批准的调用继续循环。
      const failed = responses.filter((res) => !res.ok);
      if (failed.length > 0) {
        console.warn(`[Chat] Auto-approve failed for ${failed.length}/${responses.length} requests (HTTP ${failed.map((r) => r.status).join(",")})`);
      }
    } catch (err) {
      console.warn("[Chat] Auto-approve permissions failed:", err);
    }
  };

  const handlePermissionAction = async (action: "approve" | "approveAndWhitelist" | "deny") => {
    // Capture pending permissions and target message id before clearing modal state
    const reqs = pendingPermissions;
    const targetMessageId = reqs[0]?.messageId;

    // Immediately close modal for better UX
    setShowPermissionModal(false);
    setPendingPermissions([]);

    try {
      if (action === "approve" || action === "approveAndWhitelist") {
        // Approve all pending permissions
        let allApproved = true;
        let expiredCount = 0;
        for (const perm of reqs) {
          const res = await fetch("/api/permission/approve", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ requestId: perm.id, whitelist: action === "approveAndWhitelist" }),
          });
          if (!res.ok) {
            allApproved = false;
            if (res.status === 404) expiredCount++;
            console.warn(`[Chat] Approve request ${perm.id} failed: HTTP ${res.status}`);
            continue;
          }
          // Add to whitelist if requested
          if (action === "approveAndWhitelist") {
            addToWhitelist(perm.operation);
          }
        }
        if (!allApproved) {
          // ★ P0：只要有请求已过期/已处理，就不再盲目重发消息——
          //   旧逻辑 404 后照样 handleSend，于是模型再次触发同一个孤儿审批，
          //   形成无限弹窗循环。这里给出明确提示，让用户重新发起请求。
          setMessages((prev) =>
            prev.map((m) =>
              m.id === targetMessageId
                ? {
                    ...m,
                    content: `${m.content}\n\n---\n${t("chat.permission_expired")}` +
                      (expiredCount !== reqs.length ? `（${reqs.length - expiredCount}/${reqs.length} 项已批准）` : ""),
                  }
                : m,
            ),
          );
          setIsStreaming(false);
          isStreamingRef.current = false;
          return;
        }
        // Retry the most recent user message after approval — 复用已有流式逻辑，由 handleSend 自行管理 isStreaming 状态
        const lastUserMsg = [...messages].reverse().find((m) => m.role === "user");
        if (lastUserMsg && effectiveSessionIdRef.current) {
          handleSendRef.current(lastUserMsg.content);
          return;
        }
      } else {
        // Deny all pending permissions
        for (const perm of reqs) {
          const res = await fetch("/api/permission/deny", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ requestId: perm.id }),
          });
          if (!res.ok) {
            console.warn(`[Chat] Deny request ${perm.id} failed: HTTP ${res.status}`);
          }
        }
        // Update message to show denial
        setMessages((prev) =>
          prev.map((m) =>
            m.id === targetMessageId
              ? { ...m, content: m.content ? m.content + "\n\n---\n⚠️ " + t("chat.permission_denied") : "⚠️ " + t("chat.permission_denied") }
              : m,
          ),
        );
      }
    } catch (err) {
      console.warn("[Chat] Permission action failed:", err);
    }
    
    setIsStreaming(false);
    isStreamingRef.current = false;
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (isComposingRef.current || e.nativeEvent.isComposing) return;

    // Ctrl+End（macOS ⌘↓）：跳到最新并恢复输出跟随；仅在上滚离开底部时生效。

    if (showCommandPanel) {
      const filtered = SLASH_COMMANDS.filter(cmd =>
        cmd.name.toLowerCase().includes("/" + commandFilter) ||
        cmd.description.toLowerCase().includes(commandFilter)
      );
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedCommandIndex(prev => Math.min(prev + 1, filtered.length - 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedCommandIndex(prev => Math.max(prev - 1, 0));
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        if (filtered.length > 0) {
          const cmd = filtered[selectedCommandIndex];
          setInput(cmd.name + " ");
          setShowCommandPanel(false);
          setCommandFilter("");
          inputRef.current?.focus();
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setShowCommandPanel(false);
        setCommandFilter("");
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        if (filtered.length > 0) {
          const cmd = filtered[selectedCommandIndex];
          setInput(cmd.name + " ");
          setShowCommandPanel(false);
          setCommandFilter("");
        }
        return;
      }
    }

    // ── Input history navigation with Up/Down arrows ──
    if (inputHistoryEnabled && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      const textarea = inputRef.current;
      const hist = inputHistoryRef.current;

      if (textarea && hist.length > 0 && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const now = Date.now();
        if (now - lastArrowKeyTimeRef.current < 60) {
          e.preventDefault();
          return;
        }
        lastArrowKeyTimeRef.current = now;

        if (e.key === "ArrowUp") {
          const cursorAtStart = textarea.selectionStart === 0 && textarea.selectionEnd === 0;
          if (cursorAtStart || historyIndexRef.current >= 0) {
            e.preventDefault();
            if (historyIndexRef.current === -1) {
              savedInputRef.current = input;
              historyIndexRef.current = 0;
            } else {
              historyIndexRef.current = (historyIndexRef.current + 1) % hist.length;
            }
            setInput(hist[historyIndexRef.current]);
            showHistoryHint(historyIndexRef.current);
            return;
          }
        }

        if (e.key === "ArrowDown") {
          if (historyIndexRef.current >= 0) {
            e.preventDefault();
            const cursorAtEnd = textarea.selectionStart === input.length && textarea.selectionEnd === input.length;
            if (cursorAtEnd || historyIndexRef.current >= 0) {
              if (historyIndexRef.current === 0) {
                setInput(savedInputRef.current);
                historyIndexRef.current = -1;
                showHistoryHint(-1);
              } else {
                historyIndexRef.current = (historyIndexRef.current - 1 + hist.length) % hist.length;
                setInput(hist[historyIndexRef.current]);
                showHistoryHint(historyIndexRef.current);
              }
            }
            return;
          }
        }
      }
    }

    // Reset history navigation on any other key
    if (historyIndexRef.current !== -1 && e.key !== "ArrowUp" && e.key !== "ArrowDown") {
      historyIndexRef.current = -1;
      savedInputRef.current = "";
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  /**
   * 展开/折叠某一步。
   *
   * ★ 默认态（2026-10-08）：`reasoning` 默认**展开** —— 用户最想看的就是
   *   模型的思考原文，点开"思考过程"却还要再点一次才能看到文字，体验很差；
   *   而工具参数/原始输出体积大、信息密度低，保持默认折叠。
   */
  const isStepExpanded = (msgId: string, idx: number, kind: ThinkingStep["kind"]): boolean => {
    const v = showStep[stepKey(msgId, idx)];
    return v === undefined ? kind === "reasoning" : v;
  };

  const toggleStep = (msgId: string, idx: number, kind?: ThinkingStep["kind"]) => {
    const k = stepKey(msgId, idx);
    setShowStep((prev) => ({ ...prev, [k]: !(prev[k] ?? (kind === "reasoning")) }));
  };

  const toggleThinking = (id: string) => {
    setShowThinking((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const copyMessage = (text: string) => {
    navigator.clipboard.writeText(text).catch(() => {});
  };

  const handleInputChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    setInput(val);
    if (val.startsWith("/")) {
      setCommandFilter(val.slice(1).toLowerCase());
      setShowCommandPanel(true);
      setSelectedCommandIndex(0);
    } else {
      setShowCommandPanel(false);
      setCommandFilter("");
    }
  }, []);

  const formatTime = (ts: string) => {
    const d = new Date(ts);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    const hour = String(d.getHours()).padStart(2, "0");
    const min = String(d.getMinutes()).padStart(2, "0");
    const sec = String(d.getSeconds()).padStart(2, "0");
    return t("chat.date_format")
      .replace("{0}", String(year))
      .replace("{1}", month)
      .replace("{2}", day)
      .replace("{3}", hour)
      .replace("{4}", min)
      .replace("{5}", sec);
  };

  const getNickname = (role: string) => {
    if (role === "user") return avatars?.userNickname || "Me";
    if (role === "assistant") return avatars?.botNickname || "EvoClaw";
    return null;
  };

  const renderMessageContent = (msg: WebChatMessage) => {
    if (!msg.content) return null;
    const viewMode = msgViewModes[msg.id] || "preview";
    if (viewMode === "raw") {
      return <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", margin: 0, fontFamily: "monospace", fontSize: "13px", lineHeight: "1.6" }}>{msg.content}</pre>;
    }
    const html = renderMessageHtml(msg.content);
    return <div dangerouslySetInnerHTML={{ __html: html }} />;
  };

  // Copy message as markdown
  const copyAsMarkdown = async (msg: WebChatMessage) => {
    const text = msg.content || "";
    // 用户消息只复制原始输入，不加用户名/时间
    if (msg.role === "user") {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      return;
    }
    // 助手消息保留 nick + time + content
    const nick = getNickname(msg.role);
    const time = msg.timestamp ? formatTime(msg.timestamp) : "";
    const md = `**${nick}** (${time})\n\n${text}`;
    try {
      await navigator.clipboard.writeText(md);
    } catch {
      // fallback
      const ta = document.createElement("textarea");
      ta.value = md;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
  };

  // Export conversation as markdown
  const exportConversation = () => {
    const lines: string[] = [`# ${t("chat.export_title")} - ${new Date().toLocaleString(lang === "en" ? "en-US" : "zh-CN")}\n`];
    for (const msg of messages) {
      const nick = msg.role === "user" && msg.checkpointResume
        ? "系统（自动续跑）"
        : getNickname(msg.role);
      const time = msg.timestamp ? formatTime(msg.timestamp) : "";
      const content = msg.content || "";
      lines.push(`**${nick}** (${time})`);
      lines.push("");
      lines.push(content);
      lines.push("");
      lines.push("---");
      lines.push("");
    }
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `evoclaw-chat-${Date.now()}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  // ─── File upload constants ───
  const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
  const ALLOWED_TYPES: Record<string, string[]> = {
    "image/": [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp"],
    "text/": [".txt", ".csv", ".log", ".md", ".json", ".xml", ".yaml", ".yml"],
    "application/pdf": [".pdf"],
    "application/msword": [".doc"],
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
    "application/zip": [".zip"],
    "application/x-tar": [".tar"],
    "application/gzip": [".gz"],
  };
  const ALLOWED_EXTENSIONS = Object.values(ALLOWED_TYPES).flat();
  const UPLOAD_SIM_DURATION_MS = 1500; // simulated upload duration

  const formatFileSize = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const getFileTypeIcon = (fileName: string, mimeType: string): React.ReactNode => {
    const ext = fileName.split(".").pop()?.toLowerCase() || "";
    const iconColor = "var(--text-muted, #6e7681)";
    // Image preview handled separately via previewUrl
    if (mimeType.startsWith("image/")) return null;
    if (ext === "pdf" || mimeType === "application/pdf") {
      return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={iconColor} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>
        </svg>
      );
    }
    if (["zip", "tar", "gz", "rar", "7z"].includes(ext)) {
      return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={iconColor} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
        </svg>
      );
    }
    if (["doc", "docx"].includes(ext)) {
      return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={iconColor} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><line x1="8" y1="7" x2="16" y2="7"/><line x1="8" y1="11" x2="14" y2="11"/>
        </svg>
      );
    }
    // Generic file icon
    return (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={iconColor} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>
      </svg>
    );
  };

  // Simulate upload with progress
  const simulateUpload = (fileInfo: AttachedFileInfo): void => {
    const token = fileInfo.cancelToken;
    const startTime = Date.now();

    const tick = () => {
      if (token?.cancelled) {
        setAttachedFiles(prev => prev.map(f => f.id === fileInfo.id ? { ...f, status: "error" as const, error: t("chat.upload_cancelled") } : f));
        return;
      }
      const elapsed = Date.now() - startTime;
      const rawProgress = Math.min((elapsed / UPLOAD_SIM_DURATION_MS) * 100, 100);
      // Simulate occasional network jitter
      const jittered = rawProgress + (rawProgress < 90 ? Math.sin(elapsed / 200) * 5 : 0);
      const progress = Math.min(Math.max(jittered, rawProgress * 0.8), 100);

      setAttachedFiles(prev =>
        prev.map(f => f.id === fileInfo.id ? { ...f, progress: Math.round(progress) } : f)
      );

      if (progress < 100) {
        const tid = setTimeout(tick, 80 + secureRandom() * 60);
        timersRef.current.push(tid);
      } else {
        setAttachedFiles(prev =>
          prev.map(f =>
            f.id === fileInfo.id ? { ...f, status: "done" as const, progress: 100 } : f
          )
        );
      }
    };

    setAttachedFiles(prev =>
      prev.map(f => f.id === fileInfo.id ? { ...f, status: "uploading" as const, progress: 0 } : f)
    );
    // ★ M4：首次 tick 也必须纳入 timersRef，否则卸载后仍触发 setState
    timersRef.current.push(setTimeout(tick, 100));
  };

  // Attach file — validates, generates preview, starts upload
  const handleFileAttach = useCallback(() => {
    const inputEl = document.createElement("input");
    inputEl.type = "file";
    inputEl.multiple = true;
    inputEl.accept = ALLOWED_EXTENSIONS.join(",");
    inputEl.onchange = () => {
      const files = inputEl.files;
      if (!files || files.length === 0) return;

      const newFiles: AttachedFileInfo[] = [];
      const errors: string[] = [];

      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const ext = "." + (file.name.split(".").pop()?.toLowerCase() || "");
        
        // Duplicate check
        const isDuplicate = attachedFiles.some(f => f.name === file.name && f.size === file.size);
        if (isDuplicate) { errors.push(t("chat.file_already_added").replace("{0}", file.name)); continue; }

        // Size check
        if (file.size > MAX_FILE_SIZE) {
          errors.push(t("chat.file_too_large").replace("{0}", file.name));
          continue;
        }

        // Type check
        const isAllowedType = Object.entries(ALLOWED_TYPES).some(([mimePrefix, exts]) => {
          if (mimePrefix.endsWith("/")) return file.type.startsWith(mimePrefix);
          return file.type === mimePrefix;
        });
        const extAllowed = ALLOWED_EXTENSIONS.includes(ext);
        if (!isAllowedType && !extAllowed) {
          errors.push(t("chat.file_type_unsupported").replace("{0}", file.name).replace("{1}", ext));
          continue;
        }

        const id = generateFileId();
        const cancelToken = { cancelled: false };

        const info: AttachedFileInfo = {
          id, name: file.name, size: file.size, type: file.type,
          status: "pending", progress: 0, cancelToken,
        };

        // Generate preview URL for images
        if (file.type.startsWith("image/")) {
          info.previewUrl = URL.createObjectURL(file);
        }

        newFiles.push(info);
      }

      if (errors.length > 0) {
        setMessages(prev => [...prev, {
          id: `file-err-${Date.now()}`,
          role: "system",
          content: errors.join("\n"),
          timestamp: new Date().toISOString(),
        }]);
      }

      if (newFiles.length > 0) {
        setAttachedFiles(prev => {
          const updated = [...prev, ...newFiles];
          return updated;
        });
        // Start upload simulation for each new file
        newFiles.forEach(f => simulateUpload(f));
        // Pre-read file content for sending to backend
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const info = newFiles.find(f => f.name === file.name && f.size === file.size);
          if (!info || info.cancelToken?.cancelled) continue;

          const reader = new FileReader();
          reader.onload = () => {
            const result = reader.result as string;
            setAttachedFiles(prev =>
              prev.map(f => f.id === info.id ? { ...f, data: result } : f)
            );
          };
          reader.onerror = () => {
            console.warn(`[FileRead] Failed to read file: ${file.name}`);
          };

          if (file.type.startsWith("image/")) {
            // 大图片先压缩再 base64，减少 JSON 负载
            if (file.size > 500 * 1024) {
              compressImage(file, 1920, 0.85).then(compressed => {
                setAttachedFiles(prev =>
                  prev.map(f => f.id === info.id ? { ...f, data: compressed, size: Math.floor(compressed.length * 0.75) } : f)
                );
              }).catch(() => {
                // 压缩失败时回退到原始 base64
                reader.readAsDataURL(file);
              });
            } else {
              reader.readAsDataURL(file);
            }
          } else if (file.type.startsWith("text/") || file.type === "application/json") {
            reader.readAsText(file);
          } else {
            // 二进制文件（PDF, docx, zip 等）也以 base64 读取，确保内容发送到服务端
            reader.readAsDataURL(file);
          }
        }
      }
    };
    inputEl.click();
  }, [attachedFiles]);

  // Cancel upload
  const cancelUpload = useCallback((fileId: string) => {
    setAttachedFiles(prev => {
      const target = prev.find(f => f.id === fileId);
      if (target?.cancelToken) target.cancelToken.cancelled = true;
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter(f => f.id !== fileId);
    });
  }, []);

  // Remove attached file (for done/error files)
  const removeAttachedFile = useCallback((index: number) => {
    setAttachedFiles(prev => {
      const file = prev[index];
      if (file?.previewUrl) URL.revokeObjectURL(file.previewUrl);
      if (file?.cancelToken) file.cancelToken.cancelled = true;
      return prev.filter((_, i) => i !== index);
    });
  }, []);

  // Context usage percentage.
  // contextLimit === 0 means the backend has not told us the window yet
  // (first render, or a failed request) — show "?" instead of a fabricated 0%.
  const contextKnown = contextLimit > 0;
  const contextPercent = contextKnown ? Math.round((contextUsed / contextLimit) * 100) : 0;
  const formatTokens = (n: number): string =>
    n >= 1000000 ? `${(n / 1000000).toFixed(1)}M` : n > 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
  const contextUsedDisplay = formatTokens(contextUsed);
  const contextLimitDisplay = contextKnown ? formatTokens(contextLimit) : "?";
  // Keep the bar honest: never show a full bar for an unknown denominator.
  const contextBarPercent = contextKnown ? Math.min(100, Math.max(0, contextPercent)) : 0;
  const contextTitle =
    `上下文已用 ${contextUsedDisplay} / ${contextLimitDisplay}` +
    (contextKnown ? `（${contextPercent}%）` : "（窗口未知）") +
    (contextEstimated ? " · 数值为本地估算" : " · 数值由模型实时上报");

  return (
    <div style={chatContainerStyle}>
      {voiceToast && (
        <div style={{
          position: "absolute" as const,
          top: 12,
          left: "50%",
          transform: "translateX(-50%)",
          zIndex: 100,
          background: "var(--bg-sidebar, #161b22)",
          border: "1px solid var(--border, #30363d)",
          borderRadius: "20px",
          padding: "8px 16px",
          fontSize: "13px",
          color: voice.isListening ? "#ef4444" : "var(--text-primary, #c9d1d9)",
          boxShadow: "0 4px 12px rgba(0,0,0,0.3)",
          display: "flex",
          alignItems: "center",
          gap: "8px",
        }}>
          {voice.isListening ? "🎙" : "🎤"} {voiceToast}
        </div>
      )}
      {/* Chat Area */}
      <div style={chatAreaStyle}>
        <div
          ref={messagesContainerRef}
          style={messagesContainerStyle}
          onScroll={handleMessagesScroll}
          data-testid="chat-messages"
        >
          {messages.length === 0 && (
            <div style={emptyStateStyle}>
              <img src="/assets/images/evoclaw-400-100.png" alt="EvoClaw" style={{ height: "48px", marginBottom: "12px" }} />
              <div style={{ fontSize: "18px", fontWeight: 600, marginBottom: "6px" }}>{t("chat.ready_to_chat")}</div>
              <div style={{ fontSize: "14px", maxWidth: "400px" }}>
                {t("chat.empty_state_desc")}
              </div>
            </div>
          )}

          {messages.map((msg) => {
            // 断点续跑注入消息按「系统」视觉呈现：行居中（而非用户右对齐），
            // 头部标「系统（自动续跑）」——气泡本体仍用用户气泡样式，
            // 不再冒充「用户又发了一遍」。
            const asSystem = msg.role === "user" && !!msg.checkpointResume;
            return (
            <div key={msg.id} style={asSystem ? { display: "flex", marginBottom: "16px", justifyContent: "center" } : messageRowStyle(msg.role)}>
              <div
                style={{
                  display: "inline-flex",
                  flexDirection: "column",
                  maxWidth: msg.role === "assistant" ? "78%" : "75%",
                  alignItems: msg.role === "user" ? "flex-end" : "flex-start",
                  position: "relative",
                }}
                onMouseEnter={() => setHoveredMsgId(msg.id)}
                onMouseLeave={() => setHoveredMsgId(null)}
              >
                {/* Nickname + timestamp + avatar above bubble */}
                {(() => {
                  const isSystemResume = !!(msg.role === "user" && msg.checkpointResume);
                  const nick = isSystemResume ? null : getNickname(msg.role);
                  if (!msg.timestamp && !isSystemResume) return null;
                  const isUser = msg.role === "user" && !msg.checkpointResume;
                  const avatarSrc = isUser ? avatars?.user : avatars?.bot;
                  const avatarSize = 28;
                  // 助手消息：仅首条/总结显示头像+昵称，中间轮次只显示时间
                  const pos = msg.role === "assistant" ? getAssistantMsgPosition(msg) : "first";
                  const showFullHeader = isUser || pos === "first" || pos === "final";
                  return (
                    <div style={{
                      fontSize: "12px",
                      color: "var(--text-muted, #6e7681)",
                      marginBottom: "4px",
                      display: "flex",
                      alignItems: "center",
                      gap: "6px",
                      paddingLeft: isUser ? "0" : "4px",
                      paddingRight: isUser ? "4px" : "0",
                      justifyContent: isUser ? "flex-end" : "flex-start",
                    }}>
                      {isSystemResume ? (
                        // 断点续跑注入消息：既不是用户输入，也不挂在 EvoClaw 名下——
                        // 中立居中显示「系统（自动续跑）」，让用户清楚这一条是
                        // 系统自动发的（内容里含原始请求全文），而非用户又发了一遍。
                        <>
                          <span style={{ fontSize: "11px", color: "var(--text-muted, #6e7681)", fontFamily: "monospace" }}>
                            {formatTime(msg.timestamp)}
                          </span>
                          <span style={{ fontWeight: 500, color: "var(--text-muted, #6e7681)" }}>
                            系统（自动续跑）
                          </span>
                        </>
                      ) : isUser ? (
                        <>
                          <span style={{ fontSize: "11px", color: "var(--text-muted, #6e7681)", fontFamily: "monospace" }}>
                            {formatTime(msg.timestamp)}
                          </span>
                          <span style={{ fontWeight: 500, color: "var(--text-secondary, #8b949e)" }}>{nick || "Me"}</span>
                          {avatarSrc && (
                            <img
                              src={avatarSrc}
                              style={{ width: avatarSize, height: avatarSize, borderRadius: "50%", objectFit: "cover", border: "1px solid var(--border, #30363d)" }}
                              alt={nick || "Me"}
                            />
                          )}
                        </>
                      ) : showFullHeader ? (
                        <>
                          {avatarSrc && (
                            <img
                              src={avatarSrc}
                              style={{ width: avatarSize, height: avatarSize, borderRadius: "50%", objectFit: "cover", border: "1px solid var(--border, #30363d)" }}
                              alt={nick || "EvoClaw"}
                            />
                          )}
                          <span style={{ fontWeight: 500, color: "var(--text-secondary, #8b949e)" }}>{nick || "EvoClaw"}</span>
                          <span style={{ fontSize: "11px", color: "var(--text-muted, #6e7681)", fontFamily: "monospace" }}>
                            {formatTime(msg.timestamp)}
                          </span>
                        </>
                      ) : (
                        <span style={{ fontSize: "11px", color: "var(--text-muted, #6e7681)", fontFamily: "monospace" }}>
                          {formatTime(msg.timestamp)}
                        </span>
                      )}
                    </div>
                  );
                })()}
              <div
                style={getMessageContainerStyle(msg, hoveredMsgId === msg.id)}
              >
                {/* 左侧复制按钮：用户消息常显，助手消息悬停时显示 */}
                {(hoveredMsgId === msg.id || msg.role === "user") && (
                  <button
                    style={{
                      position: "absolute",
                      left: "-30px",
                      top: 0,
                      background: "transparent",
                      border: "none",
                      borderRadius: "4px",
                      padding: "4px",
                      color: "var(--text-muted, #6e7681)",
                      cursor: "pointer",
                      zIndex: 10,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      opacity: msg.role === "user" ? 0.5 : 0.5,
                      transition: "opacity 0.15s, color 0.15s, background 0.15s",
                    }}
                    title={t("chat.copy_message")}
                    onClick={(e) => {
                      e.stopPropagation();
                      copyAsMarkdown(msg);
                      e.currentTarget.style.color = "var(--accent, #58a6ff)";
                      e.currentTarget.style.opacity = "1";
                      setTimeout(() => {
                        e.currentTarget.style.color = "var(--text-muted, #6e7681)";
                        e.currentTarget.style.opacity = "0.5";
                      }, 600);
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.opacity = "1";
                      e.currentTarget.style.background = "var(--bg-tertiary, #21262d)";
                      e.currentTarget.style.color = "var(--text-primary, #c9d1d9)";
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.opacity = "0.5";
                      e.currentTarget.style.background = "transparent";
                      e.currentTarget.style.color = "var(--text-muted, #6e7681)";
                    }}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                    </svg>
                  </button>
                )}
                {hoveredMsgId === msg.id && msg.role === "assistant" && (
                  <>
                    <button
                      style={{
                        position: "absolute",
                        top: "5px",
                        right: "32px",
                        background: "transparent",
                        border: "none",
                        borderRadius: "4px",
                        padding: "3px",
                        color: "var(--text-muted, #6e7681)",
                        cursor: "pointer",
                        zIndex: 10,
                        display: "flex",
                        alignItems: "center",
                        transition: "color 0.15s, background 0.15s",
                      }}
                      title={msgViewModes[msg.id] === "raw" ? t("chat.show_preview") : t("chat.show_raw")}
                      onClick={(e) => {
                        e.stopPropagation();
                        setMsgViewModes((prev) => ({
                          ...prev,
                          [msg.id]: prev[msg.id] === "raw" ? "preview" : "raw",
                        }));
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.background = "var(--bg-tertiary, #21262d)";
                        e.currentTarget.style.color = "var(--text-primary, #c9d1d9)";
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.background = "transparent";
                        e.currentTarget.style.color = "var(--text-muted, #6e7681)";
                      }}
                    >
                      {msgViewModes[msg.id] === "raw" ? (
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                      ) : (
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/><line x1="14" y1="4" x2="10" y2="20"/></svg>
                      )}
                    </button>
                    <button
                      style={{
                        position: "absolute",
                        top: "5px",
                        right: "8px",
                        background: "transparent",
                        border: "none",
                        borderRadius: "4px",
                        padding: "3px",
                        color: "var(--text-muted, #6e7681)",
                        cursor: "pointer",
                        zIndex: 10,
                        display: "flex",
                        alignItems: "center",
                        transition: "color 0.15s",
                      }}
                      title={t("chat.copy_as_markdown")}
                      onClick={(e) => {
                        e.stopPropagation();
                        copyAsMarkdown(msg);
                        e.currentTarget.style.color = "var(--accent, #58a6ff)";
                        setTimeout(() => {
                          e.currentTarget.style.color = "var(--text-muted, #6e7681)";
                        }, 500);
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.background = "var(--bg-tertiary, #21262d)";
                        e.currentTarget.style.color = "var(--text-primary, #c9d1d9)";
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.background = "transparent";
                        e.currentTarget.style.color = "var(--text-muted, #6e7681)";
                      }}
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                      </svg>
                    </button>
                  </>
                )}
                {/* ══════════════════════════════════════════════════════════
                    实时思考：模型正在吐的推理原文，流式逐字增长。
                    （2026-10-08 用户诉求：执行过程中就要能看到大模型在想什么，
                      而不是等结束、也不是看一堆「正在生成回复...」）
                    ══════════════════════════════════════════════════════ */}
                {msg.liveReasoning && msg.liveReasoning.trim() && (
                  <div
                    style={{
                      marginBottom: "8px",
                      padding: "8px 10px",
                      border: "1px dashed var(--border-light, #21262d)",
                      borderRadius: "6px",
                      background: "var(--bg-main, #0d1117)",
                      maxHeight: "240px",
                      overflowY: "auto",
                    }}
                  >
                    <div style={{ fontSize: "11px", color: "var(--accent)", marginBottom: "4px" }}>
                      💭 模型思考中…
                    </div>
                    <div
                      style={{
                        fontSize: "12px",
                        lineHeight: 1.7,
                        color: "var(--text-secondary, #8b949e)",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                      }}
                    >
                      {tailText(msg.liveReasoning, 3000)}
                    </div>
                  </div>
                )}
                {/* ══════════════════════════════════════════════════════════
                    思考轨迹：折叠态只露 30 字摘要 + 步数，点击展开完整时间线。
                    数据来自后端 thinkingTrace（已落盘，刷新后仍在）。
                    ══════════════════════════════════════════════════════ */}
                {(msg.thinkingTrace && msg.thinkingTrace.length > 0) || msg.thinking ? (
                  <>
                    <div
                      style={{ ...thinkingBadgeStyle, cursor: "pointer" }}
                      onClick={() => toggleThinking(msg.id)}
                      title={showThinking[msg.id] ? t("chat.collapse_thinking", "点击折叠") : t("chat.expand_thinking", "点击展开")}
                    >
                      <span>{showThinking[msg.id] ? "💭" : "🧠"}</span>
                      <span>{t("chat.thinking")}</span>
                      {msg.thinkingTrace && msg.thinkingTrace.length > 0 && (
                        <span style={{ fontSize: "10px", opacity: 0.7 }}>
                          {msg.thinkingTrace.length} 步
                        </span>
                      )}
                      {!showThinking[msg.id] && (
                        <span
                          style={{
                            fontStyle: "italic",
                            color: "var(--text-secondary, #8b949e)",
                            maxWidth: "340px",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {truncateThinkingPreview(msg) || "（无摘要）"}
                        </span>
                      )}
                      <span style={{ fontSize: "10px", transform: showThinking[msg.id] ? "rotate(90deg)" : "rotate(0deg)" }}>▶</span>
                    </div>

                    {showThinking[msg.id] && (
                      <div style={thinkingPanelStyle}>
                        {/* 分组统计：一眼看出"想了几步 / 调了几次工具 / 失败几次" */}
                        {msg.thinkingTrace && msg.thinkingTrace.length > 0 && (
                          <div style={thinkingStatsStyle}>
                            {(["reasoning", "decision", "tool_result", "error", "system"] as const).map((k) => {
                              const n = msg.thinkingTrace!.filter((x) => x.kind === k).length;
                              if (n === 0) return null;
                              return (
                                <span key={k} style={thinkingStatChipStyle(THINKING_KIND_META[k].color)}>
                                  {THINKING_KIND_META[k].label} {n}
                                </span>
                              );
                            })}
                          </div>
                        )}

                        {msg.thinkingTrace && msg.thinkingTrace.length > 0 ? (
                          msg.thinkingTrace.map((step, i) => (
                            <div key={i} style={thinkingStepStyle}>
                              <div style={thinkingStepHeadStyle} onClick={() => toggleStep(msg.id, i, step.kind)}>
                                <span style={{ color: THINKING_KIND_META[step.kind].color, fontSize: "11px" }}>
                                  {THINKING_KIND_META[step.kind].icon}
                                </span>
                                <span style={{ flex: 1, color: "var(--text-primary, #c9d1d9)" }}>{step.title}</span>
                                {step.offsetMs !== undefined && (
                                  <span style={{ fontSize: "10px", color: "var(--text-muted, #6e7681)" }}>
                                    +{(step.offsetMs / 1000).toFixed(1)}s
                                  </span>
                                )}
                                {step.detail && (
                                  <span style={{ fontSize: "10px", color: "var(--text-muted, #6e7681)", transform: isStepExpanded(msg.id, i, step.kind) ? "rotate(90deg)" : "none" }}>
                                    ▶
                                  </span>
                                )}
                              </div>
                              {step.detail && isStepExpanded(msg.id, i, step.kind) && (
                                <pre style={{ ...thinkingDetailStyle, ...(step.kind === "reasoning" ? { fontFamily: "inherit", fontSize: "12px", color: "var(--text-primary, #c9d1d9)" } : {}) }}>{step.detail}</pre>
                              )}
                            </div>
                          ))
                        ) : (
                          <div style={thinkingDetailStyle}>{msg.thinking}</div>
                        )}

                        {/* 当一条 reasoning 都没有时，明确说明原因。
                            实测（2026-10-08）：很多 provider（含 deepseek-v4.1-flash）
                            根本不返回 <think> / reasoning_content，用户看不到"模型思考"
                            就以为功能没修好。必须把这件事说清楚，而不是让人猜。 */}
                        {msg.thinkingTrace &&
                          msg.thinkingTrace.length > 0 &&
                          !msg.thinkingTrace.some((x) => x.kind === "reasoning") && (
                            <div
                              style={{
                                marginTop: "8px",
                                padding: "6px 8px",
                                fontSize: "11px",
                                lineHeight: 1.6,
                                color: "var(--text-muted, #6e7681)",
                                background: "var(--bg-main, #0d1117)",
                                border: "1px dashed var(--border-light, #21262d)",
                                borderRadius: "4px",
                              }}
                            >
                              ⓘ 上面是<b>行为轨迹</b>（决定调什么工具、拿到什么结果、哪里失败）。
                              本次模型<b>未返回推理原文</b>（无 reasoning_content / &lt;think&gt;），
                              因此没有"模型心里想什么"那部分文字 —— 这是当前 provider
                              的能力限制，切换到支持推理的模型（如 mimo-v2.6-flash）后即可看到。
                            </div>
                          )}
                      </div>
                    )}
                  </>
                ) : null}

                {/* Permission requests badge —— 同时作为审批弹窗的兜底入口：
                    自动弹窗若因时序/白名单等原因没出现，用户仍可点此打开审批。 */}
                {msg.permissionRequests && msg.permissionRequests.length > 0 && (
                  <div
                    style={{ ...thinkingBadgeStyle, background: "rgba(248,113,113,0.15)", borderColor: "var(--error, #f87171)", marginBottom: "8px", cursor: "pointer" }}
                    onClick={() => {
                      setPendingPermissions(
                        msg.permissionRequests!.map((p) => ({ ...p, messageId: msg.id })),
                      );
                      setShowPermissionModal(true);
                    }}
                    title={t("chat.permission_title")}
                  >
                    <span>🔐</span>
                    <span>{t("chat.permission_requests_count").replace("{0}", String(msg.permissionRequests.length))}</span>
                    <span style={{ fontSize: "10px" }}>▶</span>
                  </div>
                )}

                {/* File download links */}
                {msg.files && msg.files.length > 0 && (
                  <div style={{ marginBottom: "8px", display: "flex", flexWrap: "wrap", gap: "6px" }}>
                    {msg.files.map((f, i) => (
                      <a
                        key={i}
                        href={f.downloadUrl}
                        download
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{
                          display: "inline-flex", alignItems: "center", gap: "6px",
                          padding: "6px 12px", borderRadius: "8px",
                          background: "var(--bg-card, rgba(124,58,237,0.1))",
                          border: "1px solid var(--border, rgba(124,58,237,0.3))",
                          color: "var(--accent, #7c3aed)", textDecoration: "none",
                          fontSize: "13px", fontWeight: 500,
                          transition: "background 0.2s, transform 0.1s",
                        }}
                        onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "var(--bg-hover, rgba(124,58,237,0.2))"; }}
                        onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "var(--bg-card, rgba(124,58,237,0.1))"; }}
                      >
                        <span>📄</span>
                        <span>{f.path.split("/").pop() || f.path}</span>
                        <span style={{ fontSize: "11px", color: "var(--text-secondary)" }}>
                          ({f.size > 1024 ? `${(f.size / 1024).toFixed(1)}KB` : `${f.size}B`})
                        </span>
                      </a>
                    ))}
                  </div>
                )}

                {/* Tool calls */}
                {msg.toolCalls && msg.toolCalls.length > 0 && (
                  <div style={{ marginBottom: "8px" }}>
                    {msg.toolCalls.map((tc, i) => (
                      <div key={i} style={{ ...toolCallStyle, display: "flex", alignItems: "center", gap: "6px", marginBottom: "4px" }}>
                        <span>{tc.status === "running" ? "⏳" : tc.status === "error" ? "❌" : "✅"}</span>
                        <span style={{ fontWeight: 600 }}>{tc.name}</span>
                        <span style={{ color: "var(--text-secondary)", fontSize: "11px" }}>{tc.args}</span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Content */}
                {msg.role === "user" ? (
                  <div>
                    {/* Attached files display in user message */}
                    {msg.attachments && msg.attachments.length > 0 && (
                      <div style={{
                        display: "flex", flexWrap: "wrap", gap: "6px",
                        marginBottom: msg.content ? "8px" : "0",
                      }}>
                        {msg.attachments.map((att) => {
                          const isImage = att.type.startsWith("image/");
                          const shortName = att.name.length > 28
                            ? att.name.slice(0, 24) + "..." + att.name.slice(-4)
                            : att.name;

                          return (
                            <div key={att.id} style={{
                              display: "flex", alignItems: "center", gap: "6px",
                              padding: "3px 8px", borderRadius: "6px",
                              background: "rgba(255,255,255,0.15)",
                              fontSize: "11px",
                              maxWidth: "220px",
                            }}>
                              {isImage && att.previewUrl ? (
                                <img src={att.previewUrl} alt="" style={{
                                  width: "24px", height: "24px", borderRadius: "3px",
                                  objectFit: "cover", flexShrink: 0,
                                }} />
                              ) : (
                                <span style={{ flexShrink: 0, opacity: 0.8 }}>
                                  {getFileTypeIcon(att.name, att.type)}
                                </span>
                              )}
                              <span style={{
                                whiteSpace: "nowrap", overflow: "hidden",
                                textOverflow: "ellipsis", opacity: 0.9,
                              }} title={att.name}>
                                {shortName}
                              </span>
                              <span style={{ opacity: 0.6, flexShrink: 0 }}>
                                {formatFileSize(att.size)}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {msg.content && <span>{msg.content}</span>}
                  </div>
                ) : (
                  <div>
                    {msg.intermediateOutput && (
                      <details style={{ marginBottom: "8px" }}>
                        <summary style={{ fontSize: "11px", color: "var(--text-muted)", cursor: "pointer", userSelect: "none" }}>
                          {t("chat.intermediate_output", "中间过程")}
                        </summary>
                        <div style={{ fontSize: "12px", color: "var(--text-muted)", opacity: 0.8, maxHeight: "200px", overflowY: "auto", marginTop: "4px" }}>
                          <div dangerouslySetInnerHTML={{ __html: renderMessageHtml(msg.intermediateOutput) }} />
                        </div>
                      </details>
                    )}
                    {msg.streamLog && msg.streamLog.length > 0 && (
                      <details style={{ marginBottom: "8px" }}>
                        <summary style={{ fontSize: "11px", color: "var(--text-muted)", cursor: "pointer", userSelect: "none" }}>
                          {t("chat.stream_log", "执行过程")} ({msg.streamLog.length})
                        </summary>
                        <div style={{ fontSize: "12px", color: "var(--text-muted)", opacity: 0.85, maxHeight: "240px", overflowY: "auto", marginTop: "4px", lineHeight: "1.5" }}>
                          {msg.streamLog.map((line, i) => (
                            <div key={i} style={{ padding: "1px 0" }}>{line}</div>
                          ))}
                        </div>
                      </details>
                    )}
                    {msg.isFinalSummary && (
                      (() => {
                        // 收尾横幅判「末态成败」而非「过程中有没有出过错」：
                        // 结构化字段优先（durable 后台任务完成气泡自带 ✅/❌ 前缀），
                        // 无字段时以 ❌ 为唯一失败嗅探 —— 旧实现同时嗅探「❌」和
                        // 「任务失败」，正文里引用过工具报错/失败概念的正常收尾
                        // 会被误打成红框「❌ 任务失败」（2026-12-03 用户报告）。
                        const content = msg.content || "";
                        const failed =
                          content.startsWith("❌") ||
                          content.startsWith("## ❌ 任务未完成") ||
                          content.startsWith("## ❌ 任务失败");
                        const aborted = content.startsWith("⏹") || content.startsWith("## ⏹️ 任务已中止");
                        // ★ 2026-12-18 用户诉求：绿色的「✅ 任务完成」横幅不再显示
                        //   （正文本身已是收尾结论，横幅纯属冗余）。失败/中止的
                        //   红/黄横幅保留——它们携带末态信号，不能一并抹掉。
                        if (!failed && !aborted) return null;
                        const tone = failed
                          ? "var(--error, #f85149)"
                          : "var(--warning, #d29922)";
                        const bg = failed
                          ? "rgba(248,81,73,0.12)"
                          : "rgba(210,153,34,0.12)";
                        const label = failed ? "❌ 任务失败" : "⏹️ 任务已中止";
                        return (
                          <div
                            style={{
                              marginBottom: "10px",
                              padding: "8px 12px",
                              borderRadius: "6px",
                              fontSize: "13px",
                              fontWeight: 600,
                              letterSpacing: "0.3px",
                              border: `1px solid ${tone}`,
                              background: bg,
                              color: tone,
                            }}
                          >
                            {label}
                          </div>
                        );
                      })()
                    )}
                    {msg.content !== "" ? (
                      renderMessageContent(msg)
                    ) : isStreaming ? (
                      <div style={loadingIndicatorStyle}>
                        {/* 第一行：原中间列——步骤列表 */}
                        {progressSteps.length > 0 && (
                          <div style={loadingStepsStyle}>
                            {progressSteps.slice(-12).map((step, i) => {
                              const totalSteps = Math.min(progressSteps.length, 12);
                              const baseOpacity = 0.4 + (i / totalSteps) * 0.6;
                              if (step.type === "understanding") {
                                return (
                                  <div key={i} style={{
                                    fontSize: "12px", padding: "4px 0",
                                    color: "var(--accent)", opacity: baseOpacity,
                                    borderBottom: "1px solid var(--border, #30363d)",
                                    marginBottom: "4px",
                                  }}>
                                    📋 {step.detail}
                                  </div>
                                );
                              }
                              if (step.type === "progress_summary") {
                                return (
                                  <div key={i} style={{
                                    fontSize: "12px", padding: "3px 0",
                                    color: "var(--text-primary)", opacity: baseOpacity,
                                    fontWeight: 500,
                                  }}>
                                    {step.detail}
                                  </div>
                                );
                              }
                              let icon = "📡";
                              if (step.type === "tool_call") icon = step.toolName === "web_search" ? "🔍" : step.toolName === "fetch_node_page" ? "📄" : "🔧";
                              else if (step.type === "tool_progress") icon = "⏳";
                              else if (step.type === "tool_result") icon = step.toolError ? "❌" : "✅";
                              else if (step.type === "llm_call") icon = "🧠";
                              return (
                                <div key={i} style={{
                                  fontSize: "12px",
                                  color: "var(--text-secondary)",
                                  padding: "2px 0",
                                  display: "flex",
                                  alignItems: "center",
                                  gap: "6px",
                                  opacity: baseOpacity,
                                }}>
                                  {icon}
                                  <span>{step.detail}</span>
                                </div>
                              );
                            })}
                          </div>
                        )}
                        {/* 第二行：原右侧列——动态圆点进度指示器（居中） */}
                        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                          <div style={dotsStyle}>
                            <span style={{ ...dotStyle, animationDelay: "0s" }} />
                            <span style={{ ...dotStyle, animationDelay: "0.2s" }} />
                            <span style={{ ...dotStyle, animationDelay: "0.4s" }} />
                          </div>
                          {currentProgress > 0 && (
                            <div style={{
                              width: "60px",
                              height: "4px",
                              background: "var(--bg-secondary)",
                              borderRadius: "2px",
                              overflow: "hidden"
                            }}>
                              <div style={{
                                width: `${currentProgress}%`,
                                height: "100%",
                                background: "var(--accent)",
                                borderRadius: "2px",
                                transition: "width 0.5s ease"
                              }} />
                            </div>
                          )}
                        </div>
                        {/* 第三行：原左侧列——「思考中/执行中」文案（居中） */}
                        <span style={{ textAlign: "center" }}>{statusMessage || t(loadingMessages[loadingMessageIndex])}</span>
                      </div>
                    ) : (
                      <span />
                    )}
                  </div>
                )}
              </div>
              </div>
            </div>
            );
          })}
          <div ref={messagesEndRef} />
        </div>
        {showJumpToLatest && (
          <button type="button" style={jumpToLatestStyle} onClick={jumpToLatest}
            title={t("chat.jump_to_latest_hint", "Ctrl+End / ⌘↓")}
            data-testid="jump-to-latest">
            ↓ {t("chat.jump_to_latest", "跳到最新")} <span style={{ opacity: 0.65, marginLeft: 4, fontSize: 11 }}>Ctrl+End</span>
          </button>
        )}

        {/* Input */}
        <div style={{ padding: "8px 16px", borderTop: "1px solid var(--border, #30363d)", background: "var(--bg-secondary, #161b22)" }}>
          {/* Command panel */}
          {showCommandPanel && (() => {
            const filtered = SLASH_COMMANDS.filter(cmd =>
              cmd.name.toLowerCase().includes("/" + commandFilter) ||
              t(cmd.description).toLowerCase().includes(commandFilter)
            );
            if (filtered.length === 0) return null;
            const categories = [...new Set(filtered.map(c => c.category))];
            return (
              <div style={{
                marginBottom: "8px",
                borderRadius: "10px",
                border: "1px solid var(--border, #30363d)",
                background: "var(--bg-primary, #0d1117)",
                maxHeight: "280px",
                overflowY: "auto",
                animation: "slideDown 0.15s ease-out",
              }}>
                <div style={{ padding: "8px 12px 4px", fontSize: "11px", fontWeight: 600, color: "var(--text-muted, #6e7681)", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                  {t("chat.command_hints")}
                </div>
                {categories.map(cat => (
                  <div key={cat}>
                    <div style={{ padding: "4px 12px", fontSize: "10px", fontWeight: 600, color: "var(--text-muted, #6e7681)", textTransform: "uppercase", letterSpacing: "0.3px", borderTop: cat === categories[0] ? "none" : "1px solid var(--border, #30363d)" }}>
                      {t(cat)}
                    </div>
                    {filtered.filter(c => c.category === cat).map((cmd) => {
                      const globalIdx = filtered.indexOf(cmd);
                      const isSelected = globalIdx === selectedCommandIndex;
                      return (
                        <div
                          key={cmd.name}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            padding: "6px 12px",
                            cursor: "pointer",
                            background: isSelected ? "var(--accent-bg, rgba(88,166,255,0.12))" : "transparent",
                            borderLeft: isSelected ? "2px solid var(--accent, #58a6ff)" : "2px solid transparent",
                            transition: "background 0.1s, border-color 0.1s",
                          }}
                          onClick={() => {
                            setInput(cmd.name + " ");
                            setShowCommandPanel(false);
                            setCommandFilter("");
                            inputRef.current?.focus();
                          }}
                          onMouseEnter={() => setSelectedCommandIndex(globalIdx)}
                        >
                          <span style={{ fontFamily: "monospace", fontSize: "13px", fontWeight: 600, color: isSelected ? "var(--accent, #58a6ff)" : "var(--text-primary, #c9d1d9)", minWidth: "90px", flexShrink: 0 }}>
                            {cmd.name}
                          </span>
                          <span style={{ fontSize: "12px", color: "var(--text-secondary, #8b949e)", flex: 1 }}>
                            {t(cmd.description)}
                          </span>
                          {cmd.usage && (
                            <span style={{ fontSize: "10px", color: "var(--text-muted, #6e7681)", fontFamily: "monospace", marginLeft: "8px", flexShrink: 0 }}>
                              {t(cmd.usage)}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}
                <div style={{ padding: "4px 12px 6px", fontSize: "10px", color: "var(--text-muted, #6e7681)", borderTop: "1px solid var(--border, #30363d)", display: "flex", gap: "12px" }}>
                  <span>{t("chat.nav_hint")}</span>
                  <span>{t("chat.select_hint")}</span>
                  <span>{t("chat.tab_hint")}</span>
                  <span>{t("chat.esc_hint")}</span>
                </div>
              </div>
            );
          })()}
          {/* Text input row */}
          <div
            style={{ position: "relative" }}
            onMouseEnter={() => setIsTextareaHovered(true)}
            onMouseLeave={() => setIsTextareaHovered(false)}
          >
            <textarea
              ref={inputRef}
              id="evoclaw-chat-input"
              name="chat_message"
              className="EvoClaw-chat-textarea"
              style={{
                ...textAreaStyle,
                width: "100%",
                minHeight: textAreaExpandLevel === 0 ? "84px" : textAreaExpandLevel === 1 ? "130px" : "260px",
                maxHeight: textAreaExpandLevel === 0 ? "160px" : textAreaExpandLevel === 1 ? "300px" : "500px",
                transition: "min-height 0.2s ease",
                paddingRight: "32px",
              }}
              value={input}
              onChange={handleInputChange}
              onKeyDown={handleKeyDown}
              onCompositionStart={() => { isComposingRef.current = true; }}
              onCompositionEnd={() => { isComposingRef.current = false; }}
              onBlur={() => { setTimeout(() => { setShowCommandPanel(false); }, 200); }}
              placeholder={t("chat.input_placeholder").replace("{0}", getNickname("assistant") || "EvoClaw")}
              rows={3}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
            />
            {/* Expand/collapse toggle icon — visible on hover over textarea area */}
            <div
              style={{
                position: "absolute",
                top: "6px",
                right: "6px",
                opacity: isTextareaHovered ? 1 : 0,
                cursor: "pointer",
                fontSize: "12px",
                color: "var(--text-muted, #6e7681)",
                padding: "2px 4px",
                borderRadius: "4px",
                transition: "opacity 0.15s, background 0.15s",
                zIndex: 5,
              }}
              onClick={() => setTextAreaExpandLevel(v => (v + 1) % 3)}
              title={textAreaExpandLevel === 0 ? t("chat.expand_input") : textAreaExpandLevel === 1 ? t("chat.expand_input_10") : t("chat.collapse_input")}
              onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-tertiary, #21262d)"; e.currentTarget.style.color = "var(--text-primary, #c9d1d9)"; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.color = "var(--text-muted, #6e7681)"; }}
            >
              {textAreaExpandLevel === 2 ? "⤒" : "⤓"}
            </div>
            {/* History position hint */}
            {historyPositionHint && (
              <div style={{
                position: "absolute",
                top: "6px",
                right: "28px",
                fontSize: "10px",
                color: "var(--accent, #58a6ff)",
                background: "var(--bg-primary, #0d1117)",
                border: "1px solid var(--border, #30363d)",
                borderRadius: "4px",
                padding: "1px 6px",
                opacity: 0.9,
                zIndex: 5,
                pointerEvents: "none",
                fontFamily: "monospace",
                animation: "fadeIn 0.15s ease-out",
              }}>
                {historyPositionHint}
              </div>
            )}
          </div>

          {/* File preview bar — shows attached files with upload progress */}
          {attachedFiles.length > 0 && (
            <div style={{
              display: "flex", flexWrap: "wrap", gap: "8px", padding: "6px 0 0 0",
              animation: "slideDown 0.25s ease",
            }}>
              {attachedFiles.map((file, idx) => {
                const isImage = file.type.startsWith("image/");
                const isUploading = file.status === "pending" || file.status === "uploading";
                const isError = file.status === "error";
                const displayName = file.name.length > 24 
                  ? file.name.slice(0, 20) + "..." + file.name.slice(-4) 
                  : file.name;

                return (
                  <div key={file.id} style={{
                    display: "flex", alignItems: "center", gap: "6px",
                    padding: "4px 8px", borderRadius: "8px",
                    background: "var(--bg-tertiary, #21262d)",
                    border: isError ? "1px solid var(--error, #f87171)" : "1px solid var(--border, #30363d)",
                    fontSize: "12px", color: "var(--text-primary, #c9d1d9)",
                    maxWidth: "280px", position: "relative",
                    transition: "border 0.15s",
                  }}>
                    {/* Thumbnail or file type icon */}
                    <div style={{
                      width: "32px", height: "32px", borderRadius: "4px",
                      overflow: "hidden", flexShrink: 0,
                      display: "flex", alignItems: "center", justifyContent: "center",
                      background: "var(--bg-secondary, #161b22)",
                    }}>
                      {isImage && file.previewUrl ? (
                        <img src={file.previewUrl} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                      ) : (
                        getFileTypeIcon(file.name, file.type)
                      )}
                    </div>

                    {/* File info + progress */}
                    <div style={{ flex: 1, minWidth: 0, overflow: "hidden" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                        <span style={{ 
                          whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
                          fontWeight: 500,
                        }} title={file.name}>
                          {displayName}
                        </span>
                        {isError && (
                          <span style={{ fontSize: "10px", color: "var(--error, #f87171)", flexShrink: 0 }}>
                            {file.error || t("chat.error")}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: "10px", color: "var(--text-muted, #6e7681)" }}>
                        {formatFileSize(file.size)}
                      </div>
                      {isUploading && (
                        <div style={{
                          width: "100%", height: "3px", borderRadius: "2px",
                          background: "var(--bg-secondary, #161b22)",
                          marginTop: "3px", overflow: "hidden",
                        }}>
                          <div style={{
                            height: "100%", borderRadius: "2px",
                            width: `${file.progress}%`,
                            background: `repeating-linear-gradient(90deg, var(--accent, #58a6ff) 0, var(--accent, #58a6ff) 6px, rgba(88,166,255,0.4) 6px, rgba(88,166,255,0.4) 12px)`,
                            backgroundSize: "12px 100%",
                            animation: "uploadProgressStripe 0.5s linear infinite",
                            transition: "width 0.15s ease",
                          }} />
                        </div>
                      )}
                    </div>

                    {/* Cancel / Remove button */}
                    <button
                      style={{
                        width: "18px", height: "18px", borderRadius: "50%",
                        border: "none", background: "transparent",
                        color: "var(--text-muted, #6e7681)", cursor: "pointer",
                        fontSize: "11px", display: "flex", alignItems: "center",
                        justifyContent: "center", flexShrink: 0,
                        transition: "color 0.15s",
                      }}
                      title={isUploading ? t("chat.cancel_upload") : t("chat.remove")}
                      onClick={() => isUploading ? cancelUpload(file.id) : removeAttachedFile(idx)}
                      onMouseEnter={(e) => { e.currentTarget.style.color = "var(--error, #f87171)"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-muted, #6e7681)"; }}
                    >
                      ✕
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {/* Toolbar row below textarea — left: tools, center: context bar, right: send */}
          <div style={{ display: "flex", alignItems: "center", marginTop: "6px" }}>
            {/* Left tools */}
            <div style={{ display: "flex", alignItems: "center", gap: "2px", flexShrink: 0 }}>
              <button
                style={inputBtnStyle}
                title={t("chat.attach_file")}
                onClick={handleFileAttach}
                onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-tertiary, #21262d)"; e.currentTarget.style.color = "var(--text-primary, #c9d1d9)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.color = "var(--text-secondary, #8b949e)"; }}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
              </button>
              {voiceEnabledBackend && (
                <button
                  style={{
                    ...inputBtnStyle,
                    color: voice.isListening ? "#ef4444" : "var(--text-secondary, #8b949e)",
                    animation: voice.isListening ? "pulse 1s infinite" : undefined,
                  }}
                  title={voice.isListening ? t("chat.voice_listening") : t("chat.voice_input")}
                  onClick={() => {
                    if (!isSpeechRecognitionSupported()) {
                      setVoiceToast(t("chat.voice_not_supported"));
                      setTimeout(() => setVoiceToast(null), 4000);
                      return;
                    }
                    voice.toggleListening();
                  }}
                  onMouseEnter={(e) => { if (!voice.isListening) { e.currentTarget.style.background = "var(--bg-tertiary, #21262d)"; e.currentTarget.style.color = "var(--text-primary, #c9d1d9)"; } }}
                  onMouseLeave={(e) => { if (!voice.isListening) { e.currentTarget.style.background = "transparent"; e.currentTarget.style.color = "var(--text-secondary, #8b949e)"; } }}
                >
                  {voice.isListening ? "🎙" : "🎤"}
                </button>
              )}
              {voiceInterim && (
                <span style={{ fontSize: "11px", color: "var(--accent, #58a6ff)", marginLeft: "4px" }}>
                  {voiceInterim}
                </span>
              )}
              <button
                style={{ ...inputBtnStyle, display: "none" }}
                title={t("chat.open_settings")}
                onClick={() => { window.dispatchEvent(new CustomEvent("evoclaw-open-settings")); }}
                onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-tertiary, #21262d)"; e.currentTarget.style.color = "var(--text-primary, #c9d1d9)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.color = "var(--text-secondary, #8b949e)"; }}
              >
                ⚙
              </button>
            </div>

            {/* Centered context usage bar */}
            <div
              style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", gap: "10px", fontSize: "12px", color: "var(--text-secondary, #8b949e)" }}
              title={contextTitle}
            >
              <div style={contextProgressStyle}>
                <div style={contextProgressFillStyle(contextBarPercent)} />
              </div>
              <span>{contextKnown ? `${contextPercent}%` : "?"}</span>
              <span style={{ color: "var(--text-muted, #6e7681)" }}>
                {contextUsedDisplay} / {contextLimitDisplay} {t("sessions.tokens")}
                {contextEstimated ? " ≈" : ""}
              </span>
              {messageQueue.length > 0 && (
                <span style={{ color: "var(--accent, #58a6ff)", fontSize: "11px" }}>{t("chat.queue_label").replace("{0}", String(messageQueue.length))}</span>
              )}
              <button
                style={{ background: "none", border: "none", cursor: "pointer", fontSize: "11px", color: inputHistoryEnabled ? "var(--accent, #58a6ff)" : "var(--text-muted, #6e7681)", padding: "0 4px", transition: "color 0.15s" }}
                title={inputHistoryEnabled ? t("chat.history_enabled").replace("{0}", String(inputHistoryMax)) : t("chat.history_disabled")}
                onClick={() => setInputHistoryEnabled(v => !v)}
              >
                {inputHistoryEnabled ? "⏎" : "⏎̶"}
              </button>
            </div>

            {/* Right tools */}
            <div style={{ display: "flex", alignItems: "center", gap: "16px", flexShrink: 0 }}>
              <button
                style={inputBtnStyle}
                title={t("chat.export_conversation")}
                onClick={exportConversation}
                onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-tertiary, #21262d)"; e.currentTarget.style.color = "var(--text-primary, #c9d1d9)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.color = "var(--text-secondary, #8b949e)"; }}
              >
                📥
              </button>
              {/* Queue button: visible when streaming (send→stop), add to queue */}
              {isStreaming && (
                <button
                  style={{ ...inputBtnStyle, position: "relative", color: "var(--accent, #58a6ff)" }}
                  title={messageQueue.length >= 10 ? t("chat.queue_full_title") : t("chat.add_to_queue") + (messageQueue.length > 0 ? ` (${messageQueue.length})` : "")}
                  onClick={handleEnqueue}
                  disabled={!input.trim() || messageQueue.length >= 10}
                  onMouseEnter={(e) => { if (input.trim()) { e.currentTarget.style.background = "var(--bg-tertiary, #21262d)"; e.currentTarget.style.color = "var(--text-primary, #c9d1d9)"; } }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.color = input.trim() && messageQueue.length < 10 ? "var(--accent, #58a6ff)" : "var(--text-secondary, #8b949e)"; }}
                >
                  📋
                  {messageQueue.length > 0 && (
                    <span style={{ position: "absolute", top: -4, right: -4, background: "var(--accent, #58a6ff)", color: "#fff", borderRadius: "50%", width: 14, height: 14, fontSize: 9, display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 700 }}>{messageQueue.length}</span>
                  )}
                </button>
              )}
              {isStreaming ? (
                <button
                  style={{ ...sendBtnStyle, width: "36px", height: "36px", fontSize: "16px", background: "#ef4444" }}
                  onClick={handleStop}
                  title={t("chat.stop_execution")}
                  onMouseEnter={(e) => { e.currentTarget.style.background = "#dc2626"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = "#ef4444"; }}
                >
                  ■
                </button>
              ) : (
                <>
                  <button
                    style={{ ...sendBtnStyle, width: "36px", height: "36px", fontSize: "16px" }}
                    onClick={() => handleSend()}
                    disabled={!input.trim() && attachedFiles.filter(f => f.status === "done").length === 0}
                    title={t("chat.send_message")}
                  >
                    ➤
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Queue panel */}
          {showQueuePanel && messageQueue.length > 0 && (
            <div style={{ marginTop: "6px", padding: "8px 10px", borderRadius: "8px", background: "var(--bg-tertiary, #21262d)", border: "1px solid var(--border, #30363d)", maxHeight: "120px", overflowY: "auto" }}>
              <div style={{ fontSize: "11px", color: "var(--text-secondary, #8b949e)", marginBottom: "6px", fontWeight: 600 }}>{t("chat.message_queue_count").replace("{0}", String(messageQueue.length))}</div>
              {messageQueue.map((item, idx) => (
                <div key={item.id} style={{ display: "flex", alignItems: "center", gap: "6px", padding: "4px 0", borderBottom: idx < messageQueue.length - 1 ? "1px solid var(--border, #30363d)" : "none" }}>
                  <span style={{ fontSize: "10px", color: "var(--text-muted, #6e7681)", flexShrink: 0 }}>#{idx + 1}</span>
                  <span style={{ fontSize: "12px", color: "var(--text-primary, #c9d1d9)", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.message}</span>
                  <button
                    style={{ width: 18, height: 18, borderRadius: 3, border: "none", background: "transparent", color: "var(--text-muted, #6e7681)", cursor: "pointer", fontSize: 10, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
                    title={t("chat.remove")}
                    onClick={() => handleDequeue(idx)}
                    onMouseEnter={(e) => { e.currentTarget.style.color = "var(--error, #f87171)"; }}
                    onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-muted, #6e7681)"; }}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Permission Modal */}
      {showPermissionModal && (
        <div style={permissionModalStyle} onClick={() => {}}>
          <div style={permissionCardStyle} onClick={(e) => e.stopPropagation()}>
            <div style={permissionTitleStyle}>{t("chat.permission_title")}</div>
            <div style={permissionDescStyle}>
              {t("chat.permission_desc")}
            </div>
            
            {pendingPermissions.map((perm) => (
              <div key={perm.id} style={permissionItemStyle}>
                <div>
                  <span style={permissionOpStyle}>{perm.operation}</span>
                  <span style={{ color: "var(--text-secondary, #8b949e)", fontSize: "13px" }}>
                    {perm.description}
                  </span>
                </div>
                {perm.target && (
                  <div style={permissionTargetStyle}>
                    {t("chat.permission_target").replace("{0}", perm.target)}
                  </div>
                )}
              </div>
            ))}
            
            <div style={permissionActionsStyle}>
              <button
                style={permissionBtnStyle(false)}
                onClick={() => handlePermissionAction("approve")}
              >
                {t("chat.approve_once")}
              </button>
              <button
                style={permissionBtnStyle(true)}
                onClick={() => handlePermissionAction("approveAndWhitelist")}
              >
                {t("chat.add_to_whitelist")}
              </button>
              <button
                style={permissionBtnStyle(true, true)}
                onClick={() => handlePermissionAction("deny")}
              >
                {t("chat.deny")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}