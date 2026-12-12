/**
 * TUI 输入历史：持久化到 ~/.evoclaw/tui/history.json（尊重 EVOCLAW_STATE_DIR）。
 * 原子写（@evoclaw/core），损坏 JSON 容错，疑似密钥行不入盘。
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { atomicWriteFileSync } from "@evoclaw/core";

export interface HistoryEntry { text: string; at: number }

export function historyFilePath(): string {
  const base = process.env.EVOCLAW_STATE_DIR || path.join(os.homedir(), ".evoclaw");
  return path.join(base, "tui", "history.json");
}

export function loadHistory(file: string, limit = 200): HistoryEntry[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((e): e is HistoryEntry => !!e && typeof e === "object" &&
        typeof (e as HistoryEntry).text === "string" && typeof (e as HistoryEntry).at === "number")
      .slice(0, limit);
  } catch { return []; }
}

/** 疑似凭证的行不入盘（token / 密码赋值 / Bearer 头）。 */
function isSensitive(text: string): boolean {
  return /(?:token|password|secret|api[_-]?key)\s*[:=]\s*\S+/i.test(text) || /Bearer\s+\S+/i.test(text);
}

export function pushHistory(entries: HistoryEntry[], text: string, limit = 200): HistoryEntry[] {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith("/") || isSensitive(trimmed)) return entries.slice(0, limit);
  return [{ text: trimmed, at: Date.now() }, ...entries.filter((e) => e.text !== trimmed)].slice(0, limit);
}

export function saveHistory(file: string, entries: HistoryEntry[]): void {
  atomicWriteFileSync(file, JSON.stringify(entries.slice(0, 200), null, 2) + "\n");
}
