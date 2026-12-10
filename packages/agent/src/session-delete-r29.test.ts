/**
 * R29 A7 回归：删除会话时扁平 <sid>.jsonl 必须同步清理，防历史复活。
 */

import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { SessionManager } from "./session-manager";
import { sessionFilePath, loadSessionHistory } from "./session-persistence";

describe("R29 A7：删除会话清理扁平 transcript", () => {
  it("deleteSession 同步版 / 异步版都清掉同 sessionId 的扁平 JSONL", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sess-r29-flat-"));
    try {
      const sm = new SessionManager({ sessionsDir: dir, writeLockTimeoutMs: 5000 });
      const deps = { sessionDataDir: dir, sessionPersistenceEnabled: true } as never;
      for (const id of ["sync-sess", "async-sess"]) {
        sm.createSession("default", { sessionId: id });
        fs.writeFileSync(sessionFilePath(deps as never, id), JSON.stringify({ role: "user", content: `old ${id}` }) + "\n");
      }
      expect(sm.deleteSession("default", "sync-sess")).toBe(true);
      expect(loadSessionHistory(deps as never, "sync-sess")).toEqual([]);
      expect(sm.deleteSessionAsync ? await sm.deleteSessionAsync("default", "async-sess") : false).toBe(true);
      expect(loadSessionHistory(deps as never, "async-sess")).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
