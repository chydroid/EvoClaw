/** CLI 会话 API：创建 / 列出 / 加载。与 Gateway /api/sessions* 对齐（零新增依赖）。 */
import { apiRequest } from "./api";

export interface SessionSummary {
  sessionId: string;
  agentId: string;
  turnCount: number;
  status: string;
  createdAt?: string;
  updatedAt?: string;
  title?: string;
}

export interface SessionTurnView {
  turnIndex: number;
  role: string;
  content: string | null;
  timestamp: string;
}

export interface SessionDetail {
  session: Record<string, unknown>;
  turns: SessionTurnView[];
}

export async function createSession(agentId = "default", token?: string): Promise<string> {
  const r = await apiRequest<{ success?: boolean; session?: { sessionId?: string }; sessionId?: string }>(
    "POST", "/api/sessions", { agentId }, { token },
  );
  const sid = r.data.session?.sessionId || r.data.sessionId;
  if (!sid) throw new Error("创建会话失败：响应缺少 sessionId");
  return sid;
}

export async function listSessions(token?: string): Promise<SessionSummary[]> {
  const r = await apiRequest<{ sessions?: SessionSummary[] } | SessionSummary[]>("GET", "/api/sessions", undefined, { token });
  const raw = r.data;
  return Array.isArray(raw) ? raw : (raw?.sessions || []);
}

/** 加载会话详情：Gateway 返回 turns，兼容旧字段 messages/history。 */
export async function loadSession(
  agentId: string, sessionId: string, token?: string,
): Promise<SessionDetail> {
  const r = await apiRequest<Record<string, unknown>>(
    "GET", `/api/sessions/${encodeURIComponent(agentId)}/${encodeURIComponent(sessionId)}`, undefined, { token },
  );
  const data = r.data as Record<string, unknown>;
  const turns = (data.turns || data.messages || data.history || []) as SessionTurnView[];
  return {
    session: (data.session || {}) as Record<string, unknown>,
    turns,
  };
}

/** 删除会话（live-lease 守卫由网关负责：在途任务返回 409 busy）。 */
export async function deleteSession(
  agentId: string, sessionId: string, token?: string,
): Promise<{ busy?: boolean; error?: string }> {
  const r = await apiRequest<{ success?: boolean; busy?: boolean; error?: string }>(
    "DELETE", `/api/sessions/${encodeURIComponent(agentId)}/${encodeURIComponent(sessionId)}`, undefined, { token },
  );
  if (r.data?.busy) return { busy: true, error: r.data.error };
  return {};
}

/** 兼容旧 CLI：从任意会话详情对象里取文本轮次。 */
export function turnsToMessages(detail: SessionDetail): Array<{ role: string; content: string }> {
  return detail.turns.map((t) => ({ role: t.role, content: t.content ?? "" }));
}
