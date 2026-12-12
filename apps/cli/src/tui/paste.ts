/**
 * TUI 大段粘贴折叠（hermes bracketed-paste 对齐）：
 * 终端一次粘贴多行时，readline 会逐行当命令提交；这里把超过阈值的粘贴
 * 落盘为文件引用占位符，既保住原文，又避免误发多条消息。
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export const PASTE_LINE_THRESHOLD = 5;
export const PASTE_CHAR_THRESHOLD = 2000;

/** 去掉终端泄漏的 bracketed-paste 包裹与 CPR/鼠标报告序列。 */
export function sanitizePastedText(raw: string): string {
  let text = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  text = text.replace(/\x1b\[200~|\x1b\[201~/g, "");
  // CPR 响应（\x1b[<rows>;<cols>R）与焦点报告不应进入输入缓冲。
  text = text.replace(/\x1b\[\d+;\d+R/g, "").replace(/\x1b\[[IO]/g, "");
  // 代理字符（Word/Google Docs 粘贴）归一。
  return text.replace(/\uD800-\uDBFF(?![\uDC00-\uDFFF])/g, "�");
}

export function shouldCollapsePaste(text: string): boolean {
  return text.split("\n").length - 1 >= PASTE_LINE_THRESHOLD || text.length >= PASTE_CHAR_THRESHOLD;
}

export function pasteDir(): string {
  const base = process.env.EVOCLAW_STATE_DIR || path.join(os.homedir(), ".evoclaw");
  return path.join(base, "pastes");
}

/** 落盘原文，返回插入输入缓冲的占位符。 */
export function collapsePaste(text: string, index: number, at = new Date()): { placeholder: string; file: string } {
  const dir = pasteDir();
  fs.mkdirSync(dir, { recursive: true });
  const stamp = `${at.getFullYear()}${String(at.getMonth() + 1).padStart(2, "0")}${String(at.getDate()).padStart(2, "0")}_${String(at.getHours()).padStart(2, "0")}${String(at.getMinutes()).padStart(2, "0")}${String(at.getSeconds()).padStart(2, "0")}`;
  const file = path.join(dir, `paste_${index}_${stamp}.txt`);
  fs.writeFileSync(file, text, "utf-8");
  const lines = text.split("\n").length;
  return { placeholder: `[粘贴 #${index}: ${lines} 行 ${text.length} 字符 → ${file}]`, file };
}
