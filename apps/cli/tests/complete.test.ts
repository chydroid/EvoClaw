/** TUI 补全：斜杠命令、模型 id、@文件路径（限定工作区）。 */
import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { atPathFragment, completeCommands, completeFiles, completeModels, isInside } from "../src/tui/complete";

describe("TUI 补全", () => {
  it("斜杠命令名与别名", () => {
    expect(completeCommands("/se", ["help", "sessions", "switch"])).toEqual(["/sessions"]);
    expect(completeCommands("/s", ["help", "sessions", "switch"])).toEqual(["/sessions", "/switch"]);
    expect(completeCommands("/h", ["help", "h"])).toEqual(["/help", "/h"]);
  });

  it("模型 id 按前缀（大小写不敏感）", () => {
    expect(completeModels("gpt", ["gpt-4o", "GPT-4.1", "claude"])).toEqual(["gpt-4o", "GPT-4.1"]);
  });

  it("@ 路径片段提取（空白后不算）", () => {
    expect(atPathFragment("看这个 @src/")).toEqual({ fragment: "src/", start: 5 });
    expect(atPathFragment("@foo bar")).toBeNull();
    expect(atPathFragment("plain")).toBeNull();
  });

  it("文件补全限定工作区，目录带斜杠", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-complete-"));
    try {
      fs.mkdirSync(path.join(dir, "src"));
      fs.writeFileSync(path.join(dir, "src", "index.ts"), "");
      fs.writeFileSync(path.join(dir, "README.md"), "");
      expect(completeFiles("RE", dir)).toEqual(["README.md"]);
      expect(completeFiles("s", dir)).toEqual(["src/"]);
      expect(completeFiles("src/i", dir)).toEqual(["index.ts"]);
      expect(isInside(dir, path.join(dir, "..", "outside"))).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
