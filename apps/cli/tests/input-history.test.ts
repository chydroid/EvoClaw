/** TUI 输入历史：持久化往返、去重/上限/敏感行过滤、损坏 JSON 容错、原子写。 */
import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { historyFilePath, loadHistory, pushHistory, saveHistory } from "../src/tui/input-history";

let tmpDir: string | undefined;
afterEach(() => {
  if (tmpDir) { fs.rmSync(tmpDir, { recursive: true, force: true }); tmpDir = undefined; }
});
const makeDir = (): string => (tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-tui-history-")));

describe("TUI 输入历史", () => {
  it("保存/加载往返（自动建目录）", () => {
    const file = path.join(makeDir(), "nested", "history.json");
    let entries = pushHistory([], "第一条");
    entries = pushHistory(entries, "第二条");
    saveHistory(file, entries);
    expect(loadHistory(file).map((e) => e.text)).toEqual(["第二条", "第一条"]);
  });

  it("去重（最新置顶）+ 上限裁剪", () => {
    let entries: ReturnType<typeof pushHistory> = [];
    for (let i = 0; i < 5; i++) entries = pushHistory(entries, `msg-${i}`, 3);
    expect(entries.map((e) => e.text)).toEqual(["msg-4", "msg-3", "msg-2"]);
    entries = pushHistory(entries, "msg-0", 3);
    expect(entries.map((e) => e.text)).toEqual(["msg-0", "msg-4", "msg-3"]);
  });

  it("空行、斜杠命令与疑似凭证不入历史", () => {
    let entries: ReturnType<typeof pushHistory> = [];
    entries = pushHistory(entries, "   ", 200);
    entries = pushHistory(entries, "/help", 200);
    entries = pushHistory(entries, "export API_KEY=abc123", 200);
    entries = pushHistory(entries, " Authorization: Bearer xyz", 200);
    entries = pushHistory(entries, "正常问题", 200);
    expect(entries.map((e) => e.text)).toEqual(["正常问题"]);
  });

  it("损坏 JSON 容错返回空", () => {
    const dir = makeDir();
    const file = path.join(dir, "bad.json");
    fs.writeFileSync(file, "{ not valid json", "utf-8");
    expect(loadHistory(file)).toEqual([]);
  });

  it("historyFilePath 尊重 EVOCLAW_STATE_DIR", () => {
    const previous = process.env.EVOCLAW_STATE_DIR;
    try {
      process.env.EVOCLAW_STATE_DIR = makeDir();
      expect(historyFilePath()).toBe(path.join(process.env.EVOCLAW_STATE_DIR!, "tui", "history.json"));
    } finally {
      if (previous === undefined) delete process.env.EVOCLAW_STATE_DIR;
      else process.env.EVOCLAW_STATE_DIR = previous;
    }
  });

  it("saveHistory 写入是原子的（无临时文件残留）", () => {
    const dir = makeDir();
    const file = path.join(dir, "history.json");
    saveHistory(file, [{ text: "hello", at: 1 }]);
    expect(fs.readdirSync(dir)).toEqual(["history.json"]);
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual([{ text: "hello", at: 1 }]);
  });
});
