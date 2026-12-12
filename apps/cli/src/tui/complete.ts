/**
 * TUI Tab 补全（hermes commands_completion 对齐的可用子集）：
 * 1) 斜杠命令名与别名；
 * 2) `/model <前缀>` 匹配服务端模型 id；
 * 3) `@路径` 补全工作区内的文件（模糊匹配，限制候选数）。
 */
import * as fs from "fs";
import * as path from "path";

const MAX_FILE_CANDIDATES = 20;
const MAX_MODEL_CANDIDATES = 20;

export interface CompleteContext {
  commands: string[];
  modelIds?: string[];
  workspaceDir?: string;
}

/** 命令名补全：返回以 "/" 开头且匹配前缀的候选。 */
export function completeCommands(line: string, commands: string[]): string[] {
  const word = line.slice(1).toLowerCase();
  return [...new Set(commands)].filter((name) => name.startsWith(word)).map((name) => "/" + name);
}

/** 模型 id 补全：按前缀匹配（大小写不敏感）。 */
export function completeModels(prefix: string, modelIds: string[]): string[] {
  const p = prefix.toLowerCase();
  return modelIds.filter((id) => id.toLowerCase().startsWith(p)).slice(0, MAX_MODEL_CANDIDATES);
}

/** 从行中取出 @ 之后正在补全的路径片段（无 @ 返回 null）。 */
export function atPathFragment(line: string): { fragment: string; start: number } | null {
  const at = line.lastIndexOf("@");
  if (at < 0) return null;
  const fragment = line.slice(at + 1);
  if (/\s/.test(fragment)) return null;
  return { fragment, start: at + 1 };
}

/** 工作区内文件模糊补全：优先同目录前缀匹配，其次任意路径后缀匹配。 */
export function completeFiles(fragment: string, workspaceDir: string): string[] {
  let dir = workspaceDir;
  let base = fragment;
  const slash = fragment.lastIndexOf("/");
  if (slash >= 0) {
    dir = path.resolve(workspaceDir, fragment.slice(0, slash) || ".");
    base = fragment.slice(slash + 1);
    if (!isInside(workspaceDir, dir)) return [];
  }
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return []; }
  const matches = entries
    .filter((e) => e.name.startsWith(base))
    .filter((e) => !e.name.startsWith("."))
    .slice(0, MAX_FILE_CANDIDATES)
    .map((e) => (e.isDirectory() ? e.name + "/" : e.name));
  return matches;
}

export function isInside(root: string, target: string): boolean {
  const r = path.resolve(root);
  const t = path.resolve(target);
  return t === r || t.startsWith(r + path.sep);
}
