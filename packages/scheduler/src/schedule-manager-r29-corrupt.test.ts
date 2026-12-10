/**
 * R29 A10 回归：tasks.json 损坏时不得清空所有定时任务。
 */

import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ScheduleManager } from "./schedule-manager";

describe("R29 A10：损坏 tasks.json 的 fail-closed", () => {
  it("损坏文件隔离为 .bak；initialize 后任务为空且 saveTasks 不覆盖备份", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-r29-corrupt-"));
    try {
      const tasksFile = path.join(dir, "tasks.json");
      const original = "[{ broken JSON";
      fs.writeFileSync(tasksFile, original);
      const m = new ScheduleManager(new ServiceRegistry(), new EventBus(), { dataDir: dir, failureNudgeThreshold: 0 });
      await m.initialize();
      expect(m.listTasks()).toEqual([]);
      // 原路径让出，备份保留原字节
      const backups = fs.readdirSync(dir).filter((f) => f.includes(".corrupt-") && f.endsWith(".bak"));
      expect(backups.length).toBe(1);
      expect(fs.readFileSync(path.join(dir, backups[0]), "utf-8")).toBe(original);
      // 后续保存被 fail-closed 拒绝（不会写回 []）
      m.createTask({
        name: "new",
        cronExpression: "0 0 * * *",
        handlerType: "custom",
        handlerConfig: {},
      } as never);
      expect(fs.existsSync(tasksFile)).toBe(false);
      await m.stop();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
