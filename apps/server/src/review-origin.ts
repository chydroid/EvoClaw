/**
 * 后台复盘写入来源标记（Hermes R38 对齐）。
 *
 * Hermes 用 write-origin provenance 区分 foreground / background_review，
 * 让无人值守的 review fork 只能做追加型写入。这里用 AsyncLocalStorage
 * 沿着工具调用链传递来源，避免把信任标记放进模型可控的参数对象。
 */

import { AsyncLocalStorage } from "node:async_hooks";

export type WriteOrigin = "foreground" | "background_review";

const storage = new AsyncLocalStorage<WriteOrigin>();

/** 在指定来源下执行工具 handler（仅由可信的 server 内部调用） */
export function withReviewOrigin<T>(origin: WriteOrigin, fn: () => Promise<T>): Promise<T> {
  return storage.run(origin, fn);
}

/** 读取当前工具调用的来源；缺席即前台 */
export function getReviewOrigin(): WriteOrigin {
  return storage.getStore() ?? "foreground";
}

/** 后台 review 禁止的技能操作：会新建/安装/卸载/编排技能，属于无人值守写入 */
const REVIEW_BLOCKED_SKILL_ACTIONS = new Set([
  "create", "install", "uninstall", "find_and_install", "orchestrate",
]);

/**
 * 技能工具的动作闸门。返回 null 表示放行；返回字符串表示拒绝原因。
 * 前台调用恒放行，不改变现有用户触发的技能管理语义。
 */
export function guardReviewSkillAction(action: string): string | null {
  if (getReviewOrigin() !== "background_review") return null;
  if (!REVIEW_BLOCKED_SKILL_ACTIONS.has(action)) return null;
  return `background review 不允许 skill_manage ${action}（禁止无人值守的技能创建/安装/卸载/编排）`;
}
