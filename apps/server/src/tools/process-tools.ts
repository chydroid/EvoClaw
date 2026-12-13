/**
 * Process Manage Tool — 后台进程观测/控制（对标 hermes-agent tools/process_registry.py）。
 *
 * 与 shell_exec(background=true) 配对：spawn 时登记到 ProcessRegistry，
 * 本工具提供 list / poll / log / wait / write / submit / close / kill。
 *
 * 设计要点：
 *   - session_id 支持唯一前缀（Hermes 语义："4dae" → proc_4dae...）
 *   - 有会话上下文时只允许操作本会话登记的进程（防跨会话控制）
 *   - poll 返回"自上次 poll 以来的新增输出"，log 按行分页
 *   - wait 超时返回部分输出；退出后消费完成通知，避免重复回投
 */

import type { AgentModelExecutor } from "@evoclaw/agent";
import { getCurrentToolCallContext } from "@evoclaw/agent";
import {
  processRegistry,
  type ProcessRegistry,
  type ProcessSession,
} from "@evoclaw/infrastructure";

export interface ProcessToolDeps {
  executor: AgentModelExecutor;
  registry?: ProcessRegistry;
  getSessionId?: () => string;
}

type ToolResult = Record<string, unknown>;

interface ResolvedSession {
  session?: ProcessSession;
  id?: string;
  error?: string;
}

const MAX_LOG_LINES = 2000;
const DEFAULT_LOG_LINES = 200;

function serializeSession(session: ProcessSession, outputTailChars = 2000): ToolResult {
  const now = Date.now();
  const end = session.finishedAt ?? now;
  return {
    sessionId: session.id,
    command: session.command,
    pid: session.pid,
    cwd: session.cwd,
    status: session.exited ? "exited" : "running",
    exitCode: session.exitCode,
    completionReason: session.completionReason,
    startedAt: session.startedAt,
    finishedAt: session.finishedAt,
    runtimeSeconds: Math.max(0, Math.round((end - session.startedAt) / 1000)),
    totalOutputChars: session.totalOutputChars,
    ...(outputTailChars > 0 ? { outputTail: session.outputBuffer.slice(-outputTailChars) } : {}),
    ...(session.stopNote ? { stopNote: session.stopNote } : {}),
  };
}

function resolveSessionId(registry: ProcessRegistry, raw: string): ResolvedSession {
  const exact = registry.get(raw);
  if (exact) return { session: exact, id: exact.id };
  const matches = [...registry.listRunning(), ...registry.listFinished()].filter((s) =>
    s.id.startsWith(raw),
  );
  if (matches.length === 1) return { session: matches[0], id: matches[0].id };
  if (matches.length > 1) {
    return { error: `session_id prefix "${raw}" is ambiguous (${matches.length} matches); use a longer prefix.` };
  }
  return {
    error:
      `No background process with session_id "${raw}". ` +
      `Use process_manage action=list to see live/finished sessions.`,
  };
}

/** 只允许操作本会话登记的进程；无会话上下文或进程无归属时放行（测试/运维场景）。 */
function ownershipError(session: ProcessSession, callerSessionKey: string): string | null {
  if (!callerSessionKey || !session.sessionKey) return null;
  if (session.sessionKey === callerSessionKey) return null;
  return `session "${session.id}" belongs to another conversation; it cannot be controlled from this session.`;
}

export function registerProcessTools(deps: ProcessToolDeps): void {
  const { executor } = deps;
  const registry = deps.registry ?? processRegistry;
  const getCallerSessionKey = (): string =>
    getCurrentToolCallContext()?.sessionId ?? deps.getSessionId?.() ?? "";
  /** per-session 上次 poll 的累计输出游标（用于返回新增输出） */
  const pollCursor = new Map<string, number>();

  executor.registerTool(
    "process_manage",
    {
      name: "process_manage",
      description:
        "Observe and control processes started by shell_exec(background=true). " +
        "Actions: list (live + recently finished sessions for this conversation); " +
        "poll (status + output since your previous poll); " +
        "log (output, paged by offset/limit lines); " +
        "wait (block until exit or timeout; partial output on timeout); " +
        "write (raw stdin bytes, no newline); submit (stdin + Enter — use it to answer prompts); " +
        "close (EOF stdin); kill (terminate the process tree, with survivor verification). " +
        "session_id accepts any unique prefix (e.g. \"4dae\" for \"proc_4dae...\"). " +
        "Do NOT re-run a command that returned a background session_id.",
      parameters: {
        action: {
          type: "string",
          enum: ["list", "poll", "log", "wait", "kill", "write", "submit", "close"],
          required: true,
          description: "Operation to perform.",
        },
        session_id: {
          type: "string",
          required: false,
          description: "From the background spawn result; required for every action except list.",
        },
        data: {
          type: "string",
          required: false,
          description: "Stdin text for write/submit.",
        },
        timeout: {
          type: "number",
          required: false,
          description: "Max seconds for wait (default 5, max 300).",
        },
        offset: {
          type: "number",
          required: false,
          description: "Log line offset (0-based; default: the last 200 lines).",
        },
        limit: {
          type: "number",
          required: false,
          description: "Max log lines (default 200, max 2000).",
        },
        acknowledge: {
          type: "boolean",
          required: false,
          description: "poll on an exited process: mark its completion notification consumed.",
        },
      },
    },
    async (params: Record<string, unknown>): Promise<ToolResult> => {
      const action = String(params.action ?? "").trim();
      const callerKey = getCallerSessionKey();

      if (action === "list") {
        const sessions = [...registry.listRunning(), ...registry.listFinished()]
          .filter((s) => !callerKey || !s.sessionKey || s.sessionKey === callerKey)
          .sort((a, b) => b.startedAt - a.startedAt)
          .map((s) => serializeSession(s, 500));
        return {
          success: true,
          running: sessions.filter((s) => s.status === "running").length,
          finished: sessions.filter((s) => s.status === "exited").length,
          processes: sessions,
        };
      }

      const rawSid = String(params.session_id ?? "").trim();
      if (!["poll", "log", "wait", "kill", "write", "submit", "close"].includes(action)) {
        return {
          success: false,
          error: `Unknown process_manage action "${action}". Use: list, poll, log, wait, kill, write, submit, close.`,
        };
      }
      if (!rawSid) return { success: false, error: `session_id is required for action=${action}` };
      const resolved = resolveSessionId(registry, rawSid);
      if (!resolved.session || !resolved.id) return { success: false, error: resolved.error };
      const session = resolved.session;
      const sid = resolved.id;
      const denied = ownershipError(session, callerKey);
      if (denied) return { success: false, error: denied };

      if (action === "poll") {
        const observed = registry.poll(sid) ?? session;
        // outputBuffer 是滚动窗口：bufferStart 用于把累计游标映射回缓冲区下标。
        const bufferStart = Math.max(0, observed.totalOutputChars - observed.outputBuffer.length);
        const previous = Math.max(bufferStart, pollCursor.get(sid) ?? bufferStart);
        const delta = observed.outputBuffer.slice(previous - bufferStart);
        pollCursor.set(sid, observed.totalOutputChars);
        if (params.acknowledge === true && observed.exited) registry.markConsumed(sid);
        return {
          success: true,
          ...serializeSession(observed, 0),
          newOutput: delta,
          ...(observed.exited && params.acknowledge !== true
            ? { note: "Process exited. Set acknowledge=true on poll (or read via wait/log) to skip its completion notification." }
            : {}),
        };
      }

      if (action === "log") {
        const buffer = registry.readLog(sid);
        const lines = buffer.split(/\r?\n/);
        const requestedOffset = Number(params.offset);
        const requestedLimit = Number(params.limit);
        const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
          ? Math.min(Math.floor(requestedLimit), MAX_LOG_LINES)
          : DEFAULT_LOG_LINES;
        const offset = Number.isFinite(requestedOffset) && requestedOffset >= 0
          ? Math.min(Math.floor(requestedOffset), Math.max(0, lines.length - 1))
          : Math.max(0, lines.length - limit);
        return {
          success: true,
          sessionId: sid,
          totalLines: lines.length,
          offset,
          limit,
          bufferTruncated: session.totalOutputChars > session.outputBuffer.length,
          lines: lines.slice(offset, offset + limit),
        };
      }

      if (action === "wait") {
        const requested = Number(params.timeout);
        const timeoutSec = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 300) : 5;
        const waitStarted = Date.now();
        const observed = await registry.wait(sid, timeoutSec * 1000);
        if (!observed) return { success: false, error: `No background process with session_id "${sid}".` };
        if (observed.exited) registry.markConsumed(sid);
        // R32（对齐 hermes 83345f8d79e）：上报实测等待秒数，不是请求秒数。
        // 进程提前退出时 wait 会提前返回，此前仍报满额 timeout 属虚假观测。
        const waitedMs = registry.lastWaitMs ?? (Date.now() - waitStarted);
        return {
          success: true,
          ...serializeSession(observed),
          waitedSeconds: Math.round(waitedMs / 100) / 10,
          requestedTimeoutSeconds: timeoutSec,
          ...(observed.exited
            ? { note: "Process exited; completion notification consumed." }
            : { note: "Still running after timeout; partial output returned. Poll again, wait with a larger timeout, or do other work." }),
        };
      }

      if (action === "kill") {
        const killed = await registry.kill(sid);
        const after = registry.get(sid) ?? session;
        return {
          success: killed,
          sessionId: sid,
          killed,
          ...(killed
            ? { status: "killed", exitCode: after.exitCode }
            : {
                error:
                  after.exited
                    ? "Process already exited."
                    : "Kill could not verify the whole process tree terminated; the session is still tracked as running.",
                ...serializeSession(after, 1000),
              }),
        };
      }

      if (action === "write" || action === "submit" || action === "close") {
        const data = String(params.data ?? "");
        let ok = false;
        if (action === "write") ok = registry.writeStdin(sid, data);
        else if (action === "submit") ok = registry.submitStdin(sid, data);
        else ok = registry.closeStdin(sid);
        return ok
          ? { success: true, sessionId: sid, action }
          : {
              success: false,
              error:
                `Cannot ${action} stdin for "${sid}": process exited or was started without a stdin pipe ` +
                `(only shell_exec background=true attaches stdin).`,
            };
      }

      return {
        success: false,
        error: `Unknown process_manage action "${action}". Use: list, poll, log, wait, kill, write, submit, close.`,
      };    },
  );
}
