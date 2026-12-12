/**
 * TUI 草稿暂存栈（hermes prompt_stash 对齐）：Ctrl+S 停放当前草稿，
 * 再按 Ctrl+S 取回最近一条（栈顶最新）；/stash 浏览全部。
 */
export interface StashEntry { text: string; at: number }

const MAX_ITEMS = 20;

export function stashPreview(text: string, width = 60): string {
  const flat = text.replace(/\r\n|\r/g, "\n").replace(/\n/g, " ⏎ ").replace(/\t/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > width ? flat.slice(0, width - 1) + "…" : flat;
}

export function stashPush(entries: StashEntry[], text: string, at = Date.now()): StashEntry[] {
  if (!text.trim()) return entries;
  return [{ text, at }, ...entries.filter((e) => e.text !== text)].slice(0, MAX_ITEMS);
}

/** 取回栈顶：返回新栈与取回的文本（栈空时文本为 undefined）。 */
export function stashPop(entries: StashEntry[]): { entries: StashEntry[]; text?: string } {
  if (!entries.length) return { entries };
  const [top, ...rest] = entries;
  return { entries: rest, text: top.text };
}
