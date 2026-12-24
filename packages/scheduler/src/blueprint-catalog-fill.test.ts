/**
 * ★ 审计 Q10（2026-12-24）：内置蓝图的时间槽位必须生成**合法** cron。
 *
 * 旧缺陷：模板写 "0 ${time:HH:MM} * * *"，fillBlueprint 把 time slot 展开成
 * "HH MM"，拼出 "0 09 00 * * *"（6 字段非法 cron）；/blueprint 却仍回复
 * 「已创建定时任务」。ScheduleManager.createTask 会抛 Invalid cron，
 * 用户拿到的要么是永远建不起来的任务，要么是配置与回复自相矛盾。
 */
import { describe, it, expect } from "vitest";
import * as cron from "node-cron";
import { listBlueprints, getBlueprint, fillBlueprint, BlueprintFillError } from "./blueprint-catalog";

describe("blueprint fillBlueprint（Q10：合法 cron + 槽位校验）", () => {
  it("所有内置蓝图按默认槽位填充后，cron 表达式均通过校验", () => {
    for (const bp of listBlueprints()) {
      const values: Record<string, string> = {};
      // 为没有默认值且必填的槽位补一个合法值
      for (const slot of bp.slots) {
        if (slot.default) continue;
        if (slot.type === "time") values[slot.name] = "09:30";
        else if (slot.type === "enum" && slot.options?.length) values[slot.name] = slot.options[0];
        else if (slot.type === "weekdays") values[slot.name] = "1-5";
        else values[slot.name] = "示例";
      }
      let filled;
      try {
        filled = fillBlueprint(bp, values);
      } catch (err) {
        // 可选槽位缺失导致的错误属配置问题，这里只关心 cron 合法性
        throw new Error(`蓝图 "${bp.key}" 填充失败: ${(err as Error).message}`);
      }
      expect(cron.validate(filled.cronExpression), `蓝图 "${bp.key}" 产出非法 cron: "${filled.cronExpression}"`).toBe(true);
      expect(filled.cronExpression.split(/\s+/)).toHaveLength(5);
    }
  });

  it("晨间简报：09:00 → 分钟位在前、小时位在后（0 9 * * *）", () => {
    const bp = getBlueprint("morning-brief")!;
    const filled = fillBlueprint(bp, { time: "09:00" });
    expect(filled.cronExpression).toBe("00 09 * * *");
  });

  it("时间越界（25:00 / 09:61）被拒绝", () => {
    const bp = getBlueprint("morning-brief")!;
    expect(() => fillBlueprint(bp, { time: "25:00" })).toThrow(BlueprintFillError);
    expect(() => fillBlueprint(bp, { time: "09:61" })).toThrow(BlueprintFillError);
    expect(() => fillBlueprint(bp, { time: "9:5" })).not.toThrow(); // 1 位分钟位归一
  });

  it("optional 槽位缺失不阻断填充", () => {
    const bp = {
      key: "t-optional",
      title: "可选槽位",
      description: "d",
      category: "custom" as const,
      scheduleTemplate: "${time:MM} ${time:HH} * * *",
      promptTemplate: "内容: ${content}",
      slots: [
        { name: "time", type: "time" as const, label: "时间", default: "09:00" },
        { name: "content", type: "text" as const, label: "内容", optional: true },
      ],
      deliverDefault: "notify" as const,
      tags: [],
    };
    const filled = fillBlueprint(bp, {});
    expect(filled.cronExpression).toBe("00 09 * * *");
    expect(filled.handlerType).toBe("custom");
  });
});
