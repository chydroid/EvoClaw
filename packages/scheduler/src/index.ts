export { ScheduleManager } from "./schedule-manager";
export type {
  ScheduledTask,
  TaskRunResult,
  ScheduleStats,
} from "./schedule-manager";

// Cron store health（Hermes cron/store_health.py 对齐）：不可写磁盘降级 + 节流重探测
export {
  degradedStatus,
  dispatchBlocked,
  isUnwritableError,
  noteUnwritable,
  noteWritable,
  resetStoreHealth,
  STORE_PROBE_INTERVAL_MS,
} from "./cron-store-health";
export type { StoreDegradedRecord } from "./cron-store-health";

// R25（对标 hermes cron/jobs.py parse_schedule）：自然语言 schedule 串 → cron/interval/once/timestamp
export {
  parseNlSchedule,
  intervalMinutesToCron,
  parseClockTime,
  naturalDayTimeToCron,
} from "./schedule-parser";
export type {
  ParsedNlSchedule,
  NlParseResult,
  NlParseOk,
  NlParseError,
} from "./schedule-parser";

// CronSuggestionManager — 建议式定时任务系统（对标 hermes cron/suggestions.py）
// consent-first：系统建议自动化任务，用户主动接受后才创建
export { CronSuggestionManager } from "./cron-suggestions";
export type {
  CronSuggestion,
  CronSuggestionConfig,
  SuggestionSource,
  SuggestionStatus,
} from "./cron-suggestions";

// BlueprintCatalog — 参数化自动化蓝图（对标 hermes cron/blueprint_catalog.py）
// Blueprint = 可参数化的模板，用户填 slot 后创建为 cron job
export {
  listBlueprints,
  getBlueprint,
  fillBlueprint,
  blueprintFormSchema,
  blueprintDeepLink,
  BlueprintFillError,
} from "./blueprint-catalog";
export type {
  AutomationBlueprint,
  BlueprintSlot,
  BlueprintSlotType,
  BlueprintFillResult,
} from "./blueprint-catalog";

export { CronScheduler } from "./cron-scheduler";
export type {
  CronJob,
  CronJobConfig,
  CronJobStatus,
  CronExecutionRecord,
} from "./cron-scheduler";

export { CronRunLogger } from "./run-log";
export type { RunLogEntry, RunLogQuery, RunLogConfig, RunLogStats } from "./run-log";

// CredentialGuard — cron 任务配置凭据泄露检测
// 对标 Hermes v0.18.0 "cron base_url 凭据泄露阻断"
export { CredentialGuard } from "./credential-guard";
export type { CredentialRisk, CredentialRiskLevel, CredentialScanResult } from "./credential-guard";

// 第 5 轮提升：cron 子系统能力扩展
export {
  StaggerCoordinator,
  isTopOfHourCronExpr,
  normalizeCronStaggerMs,
  resolveDefaultCronStaggerMs,
  DEFAULT_TOP_OF_HOUR_STAGGER_MS,
} from "./stagger";
export type { StaggerEntry, StaggerDecision, StaggerCoordinatorOptions } from "./stagger";

export { SessionReaper, isZombieSession } from "./session-reaper";
export type {
  ReaperSession,
  ReaperDecision,
  ReaperHandlers,
  SessionReaperOptions,
} from "./session-reaper";

export { RunLogStore, asSqliteDatabase } from "./run-log-store";
export type {
  RunLogEntry as SqliteRunLogEntry,
  RunLogQuery as SqliteRunLogQuery,
  RunLogStats as SqliteRunLogStats,
  SqliteDatabaseLike,
} from "./run-log-store";

// cron monitor hash 抑制门（对标 hermes cron/monitor.py，R20）
// 带 monitorScript/monitorUrl 源的 agent_prompt 任务：源先跑、精确字节 SHA-256
// 与上次触发 agent 的 tick 比对，不变 → 抑制 agent run（silent no_change 台账）
export {
  evaluateMonitorChange,
  checkMonitorChange,
  hashMonitorOutput,
  buildMonitorDiff,
  monitorSourceError,
  hasMonitorSource,
  MONITOR_MAX_DIFF_CHARS,
  MONITOR_MAX_OUTPUT_CHARS,
} from "./cron-monitor";
export type {
  MonitorState,
  MonitorTaskView,
  MonitorOutcome,
} from "./cron-monitor";

// SchedulerExecutionStore — ScheduleManager（生产主力）的 SQLite 执行台账（投递闭环）
//   对标 hermes cron/executions.py：给「任务跑过没有、结果如何」一个跨重启可审计答案
//   ScheduleManager.getExecutionHistory 优先读它；未注入时回退内存历史
export { SchedulerExecutionStore } from "./execution-log-store";
export type {
  SchedulerExecutionRecord,
  SchedulerExecutionQuery,
  SchedulerExecutionStats,
} from "./execution-log-store";

export {
  validateCronProtocol,
  checkCronExpression,
  isValidIanaTimezone,
  nextRunHint,
  hasErrors,
  findingsByRule,
  MAX_NAME_LENGTH,
  MAX_TIMEOUT_MS,
  MAX_RETRIES,
} from "./cron-protocol-conformance";
export type { CronJobSpec, ConformanceFinding } from "./cron-protocol-conformance";

// BlueprintSkillBridge — 技能前端标记桥接（对标 hermes-agent tools/blueprints.py）
//   parseBlueprintFromSkillMd / blueprintToJobSpec / createBlueprintJob
//   registerBlueprintSuggestion / exportBlueprintToSkillMd / listSkillBlueprints
export {
  parseBlueprintFromSkillMd,
  blueprintToJobSpec,
  createBlueprintJob,
  registerBlueprintSuggestion,
  exportBlueprintToSkillMd,
  listSkillBlueprints,
  parseBlueprintFromFile,
  BlueprintParseError,
} from "./blueprint-skill-bridge";
export type { BlueprintSpec, BlueprintJobSpec } from "./blueprint-skill-bridge";

// BlueprintPlugins — 插件蓝图注册（对标 hermes-agent cron/blueprint_plugins.py）
//   buildPluginBlueprint / buildPluginBlueprints / listPluginBlueprints
//   mergeBlueprints / validateBlueprintSlots / createPluginBlueprintRegistry
export {
  buildPluginBlueprint,
  buildPluginBlueprints,
  listPluginBlueprints,
  mergeBlueprints,
  validateBlueprintSlots,
  createPluginBlueprintRegistry,
  addBlueprintToRegistry,
  PluginBlueprintError,
} from "./blueprint-plugins";
export type { PluginBlueprintRegistry, PluginManagerLike } from "./blueprint-plugins";