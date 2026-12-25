/**
 * DelegateEngine — delegate_task 子代理执行引擎
 *
 * 对标 Hermes Agent `tools/delegate_tool.py`（891 行 + 9 个兄弟模块）的核心语义，
 * 用 EvoClaw 既有原语实现：
 *   - 独立子会话（`subsession_` 前缀 → 子预算 50，agent-model-executor 自动识别）
 *   - 批量并行派发（并发上限 max_concurrent_children，默认 10）
 *   - 后台派发（depth 0 顶层；结果在父会话下一个消息边界回投，between-turns 语义）
 *   - 深度限制（max_spawn_depth，默认 1 = flat；role 由深度派生，orchestrator/leaf）
 *   - output_schema 校验（先告知子代理契约，父侧校验，一次有界纠正重试）
 *   - action=list/steer/stop 实时控制（steer 经 SubagentRegistry.steerChannel 软转向）
 *
 * 与 Hermes 的差异（v1 明确取舍）：
 *   - steer 语义为「turn 间注入」而非「追加进下一轮 tool result」（chat() 是完整
 *     对话循环，无 tool-result 注入点；steer 消息作为新 turn 注入子会话）。
 *   - 子代理工具集按会话过滤（★ R27）：llm-caller 对 subsession_ 会话剔除
 *     SUBAGENT_BLOCKED_TOOLS（同 hermes DELEGATE_BLOCKED_TOOLS），SubagentRegistry
 *     登记的 toolPolicy 与之同表（F1 反双份表）。
 *   - 子代理继承父模型（Hermes delegation.provider/model 路由不实现）。
 *   - 后台结果回投依赖父会话消息边界（takePendingResults），无消息即无回投。
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
import type { EventBus } from "@evoclaw/core";
import type {
  SubagentRegistry,
  SubagentSteerChannel,
  SubagentConfig,
} from "./subagent-registry";

// ─── 类型 ─────────────────────────────────────────────────────────────────────

/**
 * ★ R27（Hermes DELEGATE_BLOCKED_TOOLS 对齐，tools/delegate_tool_toolsets.py）：
 * 子代理（subsession_* 会话）一律拿不到的工具。
 *   - delegate_task：深度门禁（canDelegate）只是最后防线，工具定义（含描述与
 *     action=list/steer/stop 控制面）此前对子代理可见——模型会「相信」自己还能
 *     再派生/接管兄弟子代理。
 *   - clarify：人工确认通道，子代理不直接面对用户。
 *   - memory：防止子代理把临时结论写进共享长期记忆库。
 *   - scheduler / kanban：子代理创建的定时任务/看板卡片无人对其负责（Hermes
 *     cronjob_manage 同类语义）。
 *   - process_manage：后台进程是父会话的资源面，子代理不该接管。
 *
 * 唯一真相表：llm-caller 的按会话工具过滤（subsession_ 前缀）与 SubagentRegistry
 * 登记的 toolPolicy 元数据都引用本集合（F1 反双份表）。
 */
export const SUBAGENT_BLOCKED_TOOLS: ReadonlySet<string> = new Set([
  "delegate_task",
  "clarify",
  "memory",
  "scheduler",
  "kanban",
  "process_manage",
]);

/** 单个委派任务（对应 Hermes tasks[] 一项） */
export interface DelegateTaskItem {
  /** 子代理要完成的目标（必填，自包含） */
  goal: string;
  /** 该子代理需要的背景（文件路径、报错、约束；各子代理只见自己的 context） */
  context?: string;
  /** 子代理最终回答必须满足的 JSON Schema（可选） */
  output_schema?: Record<string, unknown>;
  /** 子代理首轮必须看到的图片（本地路径 / http(s) / data: URL；单任务上限 8） */
  images?: string[];
  /** 后台结果投递桶：同组任务全部完成后一起回投；未分组任务各自独立回投 */
  group?: string;
}

/** 深度派生角色：orchestrator 可继续委派，leaf 不可 */
export type DelegateRole = "orchestrator" | "leaf";

/** 运行终态（对齐 Hermes exit_reason 的子集） */
export type DelegateRunStatus = "running" | "completed" | "error" | "interrupted";

/** 单个子代理运行结果 */
export interface DelegateRunResult {
  /** 运行 ID（= SubagentRegistry 的 subagent ID） */
  id: string;
  goal: string;
  role: DelegateRole;
  status: DelegateRunStatus;
  /** 子代理最终总结（自述，未经父代理核实） */
  summary: string;
  /** output_schema 校验结果（未提供 schema 时为 undefined） */
  schema_valid?: boolean;
  schema_errors?: string[];
  durationMs: number;
  tokensUsed: number;
  error?: string;
  /** 子会话 ID（subsession_ 前缀） */
  sessionId: string;
  /** 后台结果所属投递桶（group 相同的一起回投；未分组时按 run 独立） */
  group?: string;
  /** ★ hermes 对齐 R10（async_delegation_recovery_hints 语义）：异常死亡时
   *  的取证提示——子代理 transcript 尾部 + 父 workspace git 状态一行。
   *  父代理无需开文件侦查即可决定续跑还是重派。 */
  failureHints?: {
    /** 子代理 transcript 最后若干行（bounded，防撑爆结果消息） */
    transcriptTail: string;
    /** git 状态一行（branch@sha + 未提交数；不可用时为占位说明） */
    gitStatus: string;
  };
}

/** 派发响应中的运行摘要 */
export interface DelegateRunSummary {
  id: string;
  goal: string;
  role: DelegateRole;
  status: DelegateRunStatus;
}

/** spawn 的返回值：前台带 results，后台返回 dispatch 句柄 */
export interface DelegateDispatchResult {
  status: "dispatched" | "completed";
  runs: DelegateRunSummary[];
  /** 前台模式才有：完整运行结果 */
  results?: DelegateRunResult[];
  /** 后台模式提示 */
  note?: string;
}

/** 引擎配置（默认值对齐 Hermes delegate_tool_config.py） */
export interface DelegateEngineConfig {
  /** 单用户并发子代理上限（Hermes delegation.max_concurrent_children，默认 10） */
  maxConcurrentChildren?: number;
  /** 委派深度上限（Hermes delegation.max_spawn_depth，默认 1 = flat） */
  maxSpawnDepth?: number;
  /** orchestrator 角色是否可用（Hermes delegation.orchestrator_enabled，默认 true） */
  orchestratorEnabled?: boolean;
}

/** 引擎依赖（executor 用最小接口，便于测试注入） */
export interface DelegateEngineDeps {
  /** AgentModelExecutor 的最小执行面：chat + abortSession */
  executor: DelegateExecutorLike;
  eventBus: EventBus;
  subagentRegistry: SubagentRegistry;
  config?: DelegateEngineConfig;
  /** 子代理工作目录（默认 process.cwd()） */
  workspace?: string;
  /** ★ hermes 对齐 R10：会话根目录（transcript 取证用，形如 data/sessions） */
  sessionsDir?: string;
}

/** AgentModelExecutor 的最小执行面 */
export interface DelegateExecutorLike {
  chat(
    message: string,
    context?: Record<string, unknown>,
  ): Promise<{ reply: string; tokensUsed: number }>;
  abortSession(sessionId: string): void;
}

/** 后台结果回投回调（服务器接线：日志/监控；消息边界回投走 takePendingResults） */
export type DelegateResultDeliver = (
  parentSessionId: string | undefined,
  results: DelegateRunResult[],
) => void | Promise<void>;

// ─── ALS 会话上下文 ──────────────────────────────────────────────────────────

interface DelegateCtx {
  sessionId: string;
  /** 当前会话的委派深度（顶层会话由 withSession 注入 0；子会话 = 父深度 + 1） */
  depth: number;
}

// ─── 运行记录（引擎内部） ────────────────────────────────────────────────────

interface DelegateRunRecord {
  id: string;
  goal: string;
  role: DelegateRole;
  status: DelegateRunStatus;
  sessionId: string;
  parentSessionId: string | undefined;
  startedAt: number;
  /** stop 请求标记（stopRun 设置；executeChild 在 catch/收尾处检查以区分 interrupted） */
  stopRequested: boolean;
  /**
   * ★ R27：本 run 是否以 background 模式派发（spawn 时定死）。
   * 后台结果回投（pendingResults 队列）只服务 background 派发——前台 run 的
   * 结果已经通过工具返回值同步交还给模型，若再进队列，父会话下一条消息的
   * takePendingResults 会把同一结果**二次前置**并打上「后台子代理结果」标签
   *（v1 实测缺陷：前台/后台双投递 + 错误来源标注 + token 浪费）。
   */
  backgroundDispatch: boolean;
  /** A6 分组回投桶名（未分组为 undefined） */
  group?: string;
  result?: DelegateRunResult;
}

/** prepareRun 产出的预建运行（spawn 同步返回句柄用，executeChild 消费） */
interface PreparedRun {
  record: DelegateRunRecord;
  childSessionId: string;
  role: DelegateRole;
  depth: number;
  steerQueue: string[];
  steerChannel: SubagentSteerChannel;
}

// ─── 输出契约校验（精简 JSON Schema 子集，与 structured-output.validateValue 同语义） ──

interface SchemaValidationOutcome {
  valid: boolean;
  errors: string[];
  parsed?: unknown;
}

function checkJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number";
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "object": return typeof value === "object" && value !== null && !Array.isArray(value);
    case "array": return Array.isArray(value);
    case "null": return value === null;
    default: return true;
  }
}

function validateSchemaValue(value: unknown, schema: Record<string, unknown>, path: string, errors: string[]): void {
  const schemaType = schema["type"] as string | undefined;
  if (schemaType && !checkJsonType(value, schemaType)) {
    errors.push(`At ${path}: expected type "${schemaType}", got "${typeof value}"`);
    return;
  }
  const enumValues = schema["enum"] as unknown[] | undefined;
  if (enumValues && !enumValues.includes(value)) {
    errors.push(`At ${path}: value ${JSON.stringify(value)} not in enum`);
    return;
  }
  if (typeof value === "number") {
    const minimum = schema["minimum"] as number | undefined;
    const maximum = schema["maximum"] as number | undefined;
    if (minimum !== undefined && value < minimum) errors.push(`At ${path}: ${value} < minimum ${minimum}`);
    if (maximum !== undefined && value > maximum) errors.push(`At ${path}: ${value} > maximum ${maximum}`);
  }
  if (typeof value === "string") {
    const minLength = schema["minLength"] as number | undefined;
    const maxLength = schema["maxLength"] as number | undefined;
    if (minLength !== undefined && value.length < minLength) errors.push(`At ${path}: length < minLength ${minLength}`);
    if (maxLength !== undefined && value.length > maxLength) errors.push(`At ${path}: length > maxLength ${maxLength}`);
  }
  if (schemaType === "object" && typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const properties = schema["properties"] as Record<string, Record<string, unknown>> | undefined;
    const required = schema["required"] as string[] | undefined;
    if (required) {
      for (const reqField of required) {
        if (!(reqField in obj)) errors.push(`At ${path}: missing required field "${reqField}"`);
      }
    }
    if (properties) {
      for (const [propName, propSchema] of Object.entries(properties)) {
        if (propName in obj) validateSchemaValue(obj[propName], propSchema, `${path}.${propName}`, errors);
      }
    }
  }
  if (schemaType === "array" && Array.isArray(value)) {
    const items = schema["items"] as Record<string, unknown> | undefined;
    if (items) {
      value.forEach((v, i) => validateSchemaValue(v, items, `${path}[${i}]`, errors));
    }
  }
}

/** 从子代理回答中容错提取 JSON（直接解析 → 首个平衡 {...} 子串） */
function extractJson(text: string): unknown | undefined {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // 继续尝试平衡括号子串
  }
  const start = trimmed.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(trimmed.slice(start, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/** 用 JSON Schema 校验子代理回答（Hermes _validate_child_output_schema 的精简版） */
export function validateAgainstSchema(text: string, schema: Record<string, unknown>): SchemaValidationOutcome {
  const parsed = extractJson(text);
  if (parsed === undefined) {
    return { valid: false, errors: ["输出不是可解析的 JSON"] };
  }
  const errors: string[] = [];
  validateSchemaValue(parsed, schema, "$", errors);
  return { valid: errors.length === 0, errors, parsed };
}

// ─── 子代理 prompt / 图片首轮构建 ─────────────────────────────────────────────

/**
 * 图片转 data URL：本地路径读文件（限制 workspace 下，避免任意文件读取），
 * http(s)/data: URL 原样透传。返回 null 表示读不到/格式不支持——降级为文字提示，
 * 对齐 Hermes「图片转发失败绝不阻断 spawn」。
 */
export function imageToDataUrl(source: string, workspace: string): string | null {
  const trimmed = source.trim();
  if (trimmed.startsWith("data:image/")) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.includes("\0")) return null;
  try {
    const resolved = path.resolve(workspace, trimmed);
    const root = path.resolve(workspace);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
    if (!existsSync(resolved) || !statSync(resolved).isFile()) return null;
    const ext = path.extname(resolved).toLowerCase();
    const mime = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg"
      : ext === ".webp" ? "image/webp"
      : ext === ".gif" ? "image/gif"
      : "image/png";
    const data = readFileSync(resolved).toString("base64");
    return `data:${mime};base64,${data}`;
  } catch {
    return null;
  }
}

/**
 * 子代理首轮消息：图片走 executor.attachments（llm-caller 把它组装成 image_url
 * content parts，走真实 vision 通道）；读不到的路径 / 非图片 data: URL 降级为
 * 文字提示，提示子代理用 vision_analyze 工具查看。
 */
export function buildChildFirstTurn(
  item: DelegateTaskItem,
  role: DelegateRole,
  workspace: string,
): { prompt: string; attachments: Array<{ name: string; type: string; size: number; data: string }> } {
  const prompt = buildChildPrompt(item, role);
  const attachments: Array<{ name: string; type: string; size: number; data: string }> = [];
  const hints: string[] = [];
  for (const image of item.images ?? []) {
    const trimmed = image.trim();
    const dataUrl = /^data:/i.test(trimmed) && !trimmed.startsWith("data:image/")
      ? null
      : imageToDataUrl(trimmed, workspace);
    if (dataUrl) {
      attachments.push({
        name: `delegate-image-${attachments.length + 1}`,
        type: dataUrl.slice(5, dataUrl.indexOf(";")),
        size: Math.floor((dataUrl.split(",")[1]?.length ?? 0) * 0.75),
        data: dataUrl,
      });
    } else {
      hints.push(`[Image attached: ${trimmed}]`);
    }
  }
  const text = hints.length > 0
    ? `${prompt}\n\n${hints.join("\n")}\n请用 vision_analyze 查看这些图片。`
    : prompt;
  return { prompt: text, attachments };
}

function buildChildPrompt(item: DelegateTaskItem, role: DelegateRole): string {
  const lines: string[] = [
    "你是 EvoClaw 的子代理（由 delegate_task 派生），拥有独立会话与工具集。",
    "- 只返回最终总结，不要复述本指令；你无法与用户直接交互，遇到歧义按最合理假设推进。",
  ];
  if (role === "orchestrator") {
    lines.push("- 你可以继续调用 delegate_task 把更小的子任务委派出去（深度预算内）。");
  } else {
    lines.push("- 你不得调用 delegate_task 继续委派。");
  }
  lines.push("");
  lines.push("【目标】");
  lines.push(item.goal);
  if (item.context && item.context.trim()) {
    lines.push("");
    lines.push("【背景上下文】");
    lines.push(item.context);
  }
  if (item.output_schema) {
    lines.push("");
    lines.push("【输出契约】");
    lines.push("你的最终回答必须是符合以下 JSON Schema 的 JSON 对象，直接输出该 JSON，不要额外文字：");
    lines.push(JSON.stringify(item.output_schema));
  }
  return lines.join("\n");
}

// ─── DelegateEngine ────────────────────────────────────────────────────────────

export class DelegateEngine {
  private config: Required<DelegateEngineConfig>;
  private readonly als = new AsyncLocalStorage<DelegateCtx>();
  private seq = 0;
  private runs = new Map<string, DelegateRunRecord>();
  /** 父会话 → 投递桶（group）→ 结果 + 期望数（hermes 分组回投语义） */
  private pendingResults = new Map<string, Map<string, { results: DelegateRunResult[]; expected: number }>>();
  private resultDeliver: DelegateResultDeliver | undefined;
  private readonly workspace: string;

  constructor(private deps: DelegateEngineDeps) {
    this.config = {
      maxConcurrentChildren: deps.config?.maxConcurrentChildren ?? 10,
      maxSpawnDepth: deps.config?.maxSpawnDepth ?? 1,
      orchestratorEnabled: deps.config?.orchestratorEnabled ?? true,
    };
    this.workspace = deps.workspace ?? process.cwd();
  }

  // ─── 会话上下文（ALS） ──────────────────────────────────────────────────────

  /**
   * 把主会话 chat() 调用包进 ALS 上下文，使工具处理器（含 delegate_task）
   * 能读到真实 sessionId 与委派深度。服务器在 channel/web/a2a/room 消息入口接线。
   */
  withSession<T>(sessionId: string, fn: () => T | Promise<T>): T | Promise<T> {
    return this.als.run({ sessionId, depth: 0 }, fn);
  }

  /** 当前异步调用链的委派上下文（顶层无 ALS store 时返回 undefined） */
  getCurrentContext(): { sessionId?: string; depth: number } | undefined {
    return this.als.getStore();
  }

  /** 当前会话是否允许委派（深度门禁 + orchestrator 开关） */
  canDelegate(): boolean {
    const depth = this.als.getStore()?.depth ?? 0;
    return this.config.orchestratorEnabled && depth < this.config.maxSpawnDepth;
  }

  /** 当前深度（无上下文视为 0） */
  currentDepth(): number {
    return this.als.getStore()?.depth ?? 0;
  }

  /** 委派深度上限（工具描述动态注入用） */
  get maxSpawnDepth(): number {
    return this.config.maxSpawnDepth;
  }

  /** 并发子代理上限（工具描述动态注入用） */
  get maxConcurrentChildren(): number {
    return this.config.maxConcurrentChildren;
  }

  /** orchestrator 开关（工具描述动态注入用） */
  get orchestratorEnabled(): boolean {
    return this.config.orchestratorEnabled;
  }

  // ─── 派发 ───────────────────────────────────────────────────────────────────

  /**
   * 派发子代理：单 goal 或批量 tasks。
   * - 前台：并行执行并等待全部完成，返回完整 results。
   * - 后台（仅 depth 0 顶层）：立即返回 dispatch 句柄，结果在父会话下一个
   *   消息边界回投（Hermes between-turns 语义的 EvoClaw 实现）。
   * orchestrator 子代理（depth > 0）强制前台执行——它需要在本 turn 内拿到结果。
   */
  async spawn(items: DelegateTaskItem[], opts?: { background?: boolean; parentSessionId?: string }): Promise<DelegateDispatchResult> {
    const normalized = items.map((item, i) => {
      if (!item.goal || typeof item.goal !== "string" || !item.goal.trim()) {
        throw new Error(`tasks[${i}].goal is required and must be a non-empty string`);
      }
      return {
        goal: item.goal,
        context: typeof item.context === "string" ? item.context : undefined,
        output_schema: item.output_schema && typeof item.output_schema === "object" ? item.output_schema : undefined,
        images: Array.isArray(item.images) && item.images.length > 0
          ? item.images.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, 8)
          : undefined,
        group: typeof item.group === "string" && item.group.trim() ? item.group.trim() : undefined,
      };
    });
    if (normalized.length === 0) {
      throw new Error("delegate_task requires at least one task");
    }

    const depth = this.currentDepth();
    if (!this.canDelegate()) {
      throw new Error(
        `Delegation depth limit reached (depth=${depth}, max_spawn_depth=${this.config.maxSpawnDepth}). ` +
          "Children at the depth floor cannot spawn further subagents.",
      );
    }

    const parentSessionId = this.als.getStore()?.sessionId ?? opts?.parentSessionId;
    // background 只对顶层（depth 0）生效；orchestrator 子代理强制前台（对齐
    // Hermes _model_background_value：depth > 0 的子代理需要在本 turn 内拿到结果）
    const background = opts?.background === true && depth === 0;

    if (background) {
      const summaries: DelegateRunSummary[] = [];
      // 同一 group 的任务共用一个投递桶；未分组任务各自一桶（独立回投）
      const groupCounts = new Map<string, number>();
      for (const item of normalized) {
        if (item.group) groupCounts.set(item.group, (groupCounts.get(item.group) ?? 0) + 1);
      }
      // ★ R41（hermes a570d546a4 / 7cb130ebb5 同源）：先**全部** prepare 再启动
      //   任何一个。旧实现边 prepare 边启动——第 k 项 spawn 抛错（并发满）时
      //   前 k-1 个子代理已在跑，但父模型收到「派发失败」，而投递桶 expected
      //   仍按全部登记，结果永远凑不齐桶、永久滞留。prepare 失败时对已
      //   prepare 的记录整体回滚（kill + 停止），零子代理遗留。
      const preparedItems = this.prepareAllOrRollback(normalized, depth, parentSessionId, true);
      for (let i = 0; i < preparedItems.length; i++) {
        const item = normalized[i];
        const prepared = preparedItems[i];
        const groupKey = item.group ? `group:${item.group}` : `run:${prepared.record.id}`;
        prepared.record.group = item.group;
        this.registerPendingBucket(parentSessionId ?? "", groupKey, item.group ? (groupCounts.get(item.group) ?? 1) : 1);
        summaries.push(this.toSummary(prepared.record));
      }
      for (let i = 0; i < preparedItems.length; i++) {
        const prepared = preparedItems[i];
        const item = normalized[i];
        // 后台执行：不 await；executeChild 内部捕获全部异常，此处仅防御性挂载
        void this.executeChild(prepared, item).catch((err) => {
          process.stderr.write(
            `[DelegateEngine] background child failed unexpectedly: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        });
      }
      return {
        status: "dispatched",
        runs: summaries,
        note:
          "Children are running in the background. Results will re-enter as a new message when they finish; " +
          "use action=list to check status, action=steer/stop to control them. Do not poll transcripts or artifacts.",
      };
    }

    // ★ R41：前台同样两阶段——先全部 prepare（含 registry spawn），任一失败
    //   整体回滚，不启动任何子代理；然后有界并发执行已准备好的 run。
    const preparedRuns = this.prepareAllOrRollback(normalized, depth, parentSessionId, false);
    const results = await this.mapWithConcurrency(preparedRuns, this.config.maxConcurrentChildren, async (p, idx) =>
      this.executeChild(p, normalized[idx]),
    );
    return {
      status: "completed",
      runs: results.map((r) => ({ id: r.id, goal: r.goal, role: r.role, status: r.status })),
      results,
    };
  }

  /**
   * 两阶段 prepare：全部成功才返回；第 i 项失败时回滚已 prepare 的 0..i-1 项
   * （停止会话 + kill registry 记录 + 标记 error 并 emit），不启动任何执行。
   */
  private prepareAllOrRollback(
    items: DelegateTaskItem[],
    depth: number,
    parentSessionId: string | undefined,
    background: boolean,
  ): PreparedRun[] {
    const out: PreparedRun[] = [];
    try {
      for (const item of items) {
        out.push(this.prepareRun(item, depth, parentSessionId, background));
      }
      return out;
    } catch (err) {
      for (const p of out) {
        p.record.stopRequested = true;
        try { this.deps.executor.abortSession(p.record.sessionId); } catch { /* ignore */ }
        try { this.deps.subagentRegistry.kill(p.record.id); } catch { /* ignore */ }
        p.record.status = "error";
        p.record.result = {
          id: p.record.id,
          goal: p.record.goal,
          role: p.role,
          status: "error",
          summary: "",
          durationMs: Date.now() - p.record.startedAt,
          tokensUsed: 0,
          error: "Sibling preparation failed; rolled back before start",
          sessionId: p.childSessionId,
        };
        this.emit("error", { event: "error", run: p.record, timestamp: new Date().toISOString() });
      }
      throw err;
    }
  }

  /** 预建运行记录 + registry spawn + steerChannel（spawn 句柄与 executeChild 的单一事实源） */
  private prepareRun(item: DelegateTaskItem, depth: number, parentSessionId: string | undefined, backgroundDispatch: boolean = false): PreparedRun {
    const childSessionId = `subsession_delegate-${Date.now()}-${++this.seq}`;
    const role: DelegateRole = depth + 1 < this.config.maxSpawnDepth ? "orchestrator" : "leaf";
    const steerQueue: string[] = [];
    const prepared: PreparedRun = {
      record: undefined as unknown as DelegateRunRecord,
      childSessionId,
      role,
      depth,
      steerQueue,
      steerChannel: undefined as unknown as SubagentSteerChannel,
    };
    prepared.steerChannel = {
      push: (instruction: string) => {
        steerQueue.push(instruction);
      },
      abort: () => {
        prepared.record.stopRequested = true;
      },
    };
    const info = this.deps.subagentRegistry.spawn({
      parentAgentId: parentSessionId ?? "delegate-parent",
      sessionId: childSessionId,
      workspace: this.workspace,
      // ★ R27：登记真实拒绝名单（与 llm-caller 的 subsession_ 过滤同表 SUBAGENT_BLOCKED_TOOLS，
      // F1 反双份表）。此前 tools: [] 空名单 + 「仅登记为元数据」注释——注册面与执行面
      // 各说各话，模型拿到的工具面里仍有 delegate_task/clarify/memory/scheduler/kanban/
      // process_manage 的完整定义。
      toolPolicy: { mode: "denylist", tools: [...SUBAGENT_BLOCKED_TOOLS] },
      label: item.goal.slice(0, 80),
      steerChannel: prepared.steerChannel,
    });
    prepared.record = {
      id: info.id,
      goal: item.goal,
      role,
      status: "running",
      sessionId: childSessionId,
      parentSessionId,
      startedAt: Date.now(),
      stopRequested: false,
      backgroundDispatch,
    };
    this.runs.set(prepared.record.id, prepared.record);
    this.emit("spawn", { event: "spawn", run: prepared.record, timestamp: new Date().toISOString() });
    return prepared;
  }

  /**
   * 执行单个子代理：
   *   1. ALS 包裹 executor.chat()（子会话隔离 + 深度上下文）
   *   2. steer 队列 drain（turn 间注入，v1 语义）
   *   3. output_schema 校验 + 一次有界纠正重试
   *   4. markDone / markError / kill + 事件 + 后台结果回投
   */

  // ── ★ hermes 对齐 R10（async_delegation_recovery_hints 语义）：死亡取证 ──

  /** recovery hints: transcript 尾部最大字符数（hermes bounded 2000 同值） */
  static readonly FAILURE_HINT_MAX_CHARS = 2000;
  /** recovery hints: transcript 尾部最大行数（hermes last 20 lines 同值） */
  static readonly FAILURE_HINT_MAX_LINES = 20;

  /**
   * 读取子会话 transcript 尾部（最后 N 行，bounded 字符数）。
   * transcript 布局：sessionsDir/<agentId>/<sessionId>/transcript.jsonl。
   * agentId 未知时全局扫（子会话 ID 全局唯一前缀 subsession_）。
   */
  private readTranscriptTail(sessionId: string): string {
    try {
      const sessionsDir = this.deps.sessionsDir;
      if (!sessionsDir || !existsSync(sessionsDir)) return "(transcript 不可读: sessionsDir 缺失)";
      let transcriptPath: string | null = null;
      // 优先按唯一 sessionId 直接找（避免全量遍历）
      for (const agentDir of readdirSync(sessionsDir)) {
        const candidate = path.join(sessionsDir, agentDir, sessionId, "transcript.jsonl");
        if (existsSync(candidate)) { transcriptPath = candidate; break; }
      }
      if (!transcriptPath) return "(transcript 不存在)";
      const raw = readFileSync(transcriptPath, "utf-8");
      const lines = raw.split("\n").filter((l) => l.trim());
      const tail = lines.slice(-DelegateEngine.FAILURE_HINT_MAX_LINES);
      let text = tail.join("\n");
      if (text.length > DelegateEngine.FAILURE_HINT_MAX_CHARS) {
        text = "…" + text.slice(-DelegateEngine.FAILURE_HINT_MAX_CHARS);
      }
      return text || "(transcript 为空)";
    } catch (e) {
      return `(transcript 读取失败: ${e instanceof Error ? e.message : String(e)})`;
    }
  }

  /**
   * git 状态一行（branch@sha + 未提交文件数），hermes 语义。
   * 非 git 目录 / git 不可用时返回占位说明。
   */
  private gitStatusLine(): string {
    try {
      const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
      const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
      const dirty = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8", timeout: 5000 });
      const dirtyCount = dirty.split("\n").filter((l) => l.trim()).length;
      return `${branch}@${sha} (${dirtyCount} uncommitted)`;
    } catch {
      return "(非 git 目录或 git 不可用)";
    }
  }

  private async executeChild(prepared: PreparedRun, item: DelegateTaskItem): Promise<DelegateRunResult> {
    const { record } = prepared;
    // ★ R41（子代理审计 P2-2）：registry 按 lastActive 清理 10 分钟未动的
    //   running 记录，而 touch 从未被调用——长跑子代理会在 10 分钟后被当
    //   stale 删掉、槽位释放导致并发超额、stop/steer 失效。执行期间每 30s
    //   touch 一次，收尾清定时器。
    const heartbeat = setInterval(() => {
      try { this.deps.subagentRegistry.touch(record.id); } catch { /* best-effort */ }
    }, 30_000);
    heartbeat.unref?.();
    try {
      return await this.executeChildInner(prepared, item);
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async executeChildInner(prepared: PreparedRun, item: DelegateTaskItem): Promise<DelegateRunResult> {
    const { record, childSessionId, role, steerQueue } = prepared;

    let reply = "";
    let tokensUsed = 0;
    let status: DelegateRunStatus = "completed";
    let error: string | undefined;
    let failureHints: DelegateRunResult["failureHints"] | undefined;
    let schemaValid: boolean | undefined;
    let schemaErrors: string[] | undefined;
    const start = Date.now();
    const childCtx: DelegateCtx = { sessionId: childSessionId, depth: prepared.depth + 1 };

    try {
      const firstTurn = buildChildFirstTurn(item, role, this.workspace);
      const res = await this.als.run(childCtx, () =>
        this.deps.executor.chat(firstTurn.prompt, {
          sessionId: childSessionId,
          channel: "delegate",
          peerId: "parent",
          attachments: firstTurn.attachments,
        }),
      );
      reply = res.reply ?? "";
      tokensUsed += res.tokensUsed ?? 0;

      // ── steer 队列 drain：steer 消息作为新 turn 注入（turn 间语义，v1）──
      let steerGuard = 0;
      while (steerQueue.length > 0 && !record.stopRequested && steerGuard++ < 5) {
        const instruction = steerQueue.splice(0).join("\n\n");
        const steered = await this.als.run(childCtx, () =>
          this.deps.executor.chat(
            `【实时指令（steer）】${instruction}\n\n请在此基础上继续完成原始目标，并更新你的最终输出。`,
            { sessionId: childSessionId, channel: "delegate", peerId: "parent" },
          ),
        );
        reply = steered.reply ?? reply;
        tokensUsed += steered.tokensUsed ?? 0;
      }

      // ── output_schema 校验 + 一次有界纠正重试（Hermes parent-validates-with-one-retry）──
      if (item.output_schema) {
        let outcome = validateAgainstSchema(reply, item.output_schema);
        if (!outcome.valid && !record.stopRequested) {
          const fixed = await this.als.run(childCtx, () =>
            this.deps.executor.chat(
              `你上一轮的输出不符合输出契约：\n- ${outcome.errors.join("\n- ")}\n\n请只输出严格符合契约的 JSON 对象，不要额外文字。`,
              { sessionId: childSessionId, channel: "delegate", peerId: "parent" },
            ),
          );
          reply = fixed.reply ?? reply;
          tokensUsed += fixed.tokensUsed ?? 0;
          outcome = validateAgainstSchema(reply, item.output_schema);
        }
        schemaValid = outcome.valid;
        schemaErrors = outcome.valid ? undefined : outcome.errors;
      }
    } catch (err) {
      if (record.stopRequested) {
        status = "interrupted";
      } else {
        status = "error";
        error = err instanceof Error ? err.message : String(err);
        // ★ hermes 对齐 R10（async_delegation_recovery_hints 语义）：异常死亡
        // 附取证 hints——父代理据此自决定续跑/重派，无需开文件侦查。
        try {
          failureHints = {
            transcriptTail: this.readTranscriptTail(childSessionId),
            gitStatus: this.gitStatusLine(),
          };
        } catch { /* 取证是 best-effort，失败不掩盖原错误 */ }
      }
    }

    if (record.stopRequested && status === "completed") {
      status = "interrupted";
    }

    const result: DelegateRunResult = {
      id: record.id,
      goal: item.goal,
      role,
      status,
      summary: reply,
      schema_valid: schemaValid,
      schema_errors: schemaErrors,
      durationMs: Date.now() - start,
      tokensUsed,
      error,
      sessionId: childSessionId,
      ...(failureHints ? { failureHints } : {}),
    };
    record.status = status;
    record.result = result;

    if (status === "completed") {
      this.deps.subagentRegistry.markDone(record.id);
    } else if (status === "error") {
      this.deps.subagentRegistry.markError(record.id, error ?? "unknown error");
    } else {
      this.deps.subagentRegistry.kill(record.id);
    }

    this.emit(status === "completed" ? "complete" : status === "error" ? "error" : "stop", {
      event: status,
      run: record,
      timestamp: new Date().toISOString(),
    });

    // ── 后台结果回投：暂存待父会话消息边界取用（takePendingResults）──
    // ★ R27：只回投 background 派发的 run。前台 run 的结果已随工具返回值同步
    // 交还模型，再进队列会在父会话下一条消息被二次前置（错误来源标注 + 浪费）。
    if (record.backgroundDispatch && record.parentSessionId) {
      const groupKey = record.group ? `group:${record.group}` : `run:${record.id}`;
      this.pushPendingResult(record.parentSessionId, groupKey, result);
    }

    return result;
  }

  // ─── 控制动作（action=list/steer/stop） ────────────────────────────────────

  /** 列出运行（可按父会话过滤），新到旧排序 */
  listRuns(filter?: { parentSessionId?: string }): DelegateRunSummary[] {
    const filtered =
      filter?.parentSessionId !== undefined
        ? Array.from(this.runs.values()).filter((r) => r.parentSessionId === filter.parentSessionId)
        : Array.from(this.runs.values());
    return filtered
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((r) => this.toSummary(r));
  }

  /** 完整运行结果（供 list 详情用） */
  getRun(id: string): DelegateRunResult | undefined {
    return this.runs.get(id)?.result;
  }

  /** stop：中止子代理当前 turn（部分输出仍返回）；返回是否命中运行中的子代理 */
  stopRun(id: string): boolean {
    const record = this.runs.get(id);
    if (!record || record.status !== "running") return false;
    record.stopRequested = true;
    this.deps.executor.abortSession(record.sessionId);
    this.emit("stop", { event: "stop", run: record, timestamp: new Date().toISOString() });
    return true;
  }

  /**
   * 用户按 Stop：中止某父会话派生的**全部**运行中子代理（含后台派发），
   * 返回实际中止的数量（对齐 hermes `interrupt_for_session` / `/stop` 的
   * `interrupt_all`——旧实现只 abort 父会话在途 turn，父会话空闲时直接返回
   * false，后台子代理继续烧 token 并产出无人消费的结果）。
   *
   * 只挂在显式「人的停止」（cancelSessionByUser）上；浏览器断连/暂停续跑
   * 走 abortSession，不中断子代理（对齐 hermes：restart/disconnect 不是人的停止）。
   */
  stopByParentSession(parentSessionId: string): number {
    let stopped = 0;
    for (const record of this.runs.values()) {
      if (record.parentSessionId === parentSessionId && record.status === "running") {
        if (this.stopRun(record.id)) stopped++;
      }
    }
    return stopped;
  }

  /** steer：向运行中的子代理软注入实时指令（不中止当前 turn，turn 间生效） */
  steerRun(id: string, message: string): boolean {
    const record = this.runs.get(id);
    if (!record || record.status !== "running") return false;
    return this.deps.subagentRegistry.steer(id, message);
  }

  // ─── 后台结果回投接口（服务器接线） ─────────────────────────────────────────

  /** 注册后台结果回投回调（可选；服务器用于日志/监控） */
  setResultDeliver(deliver: DelegateResultDeliver | undefined): void {
    this.resultDeliver = deliver;
  }

  /** 清空某父会话的待回投结果（/new、/reset 后旧会话结果不应注入新对话）。 */
  clearPendingResults(parentSessionId: string): void {
    this.pendingResults.delete(parentSessionId);
  }

  /**
   * 取走指定父会话的待回投结果（服务器在消息边界调用：channel/web/room handler
   * 在拼装 chat 输入前 prepend 结果文本）。返回空数组表示无积压。
   * 同 group 的结果必须全部完成后才一次性交付；未分组任务各自独立交付。
   */
  takePendingResults(parentSessionId: string): DelegateRunResult[] {
    const buckets = this.pendingResults.get(parentSessionId);
    if (!buckets) return [];
    const ready: DelegateRunResult[] = [];
    for (const [key, bucket] of buckets) {
      if (bucket.results.length < bucket.expected) continue;
      ready.push(...bucket.results);
      buckets.delete(key);
    }
    if (buckets.size === 0) this.pendingResults.delete(parentSessionId);
    return ready;
  }

  /**
   * ★ R42（peek/ack）：查看满员（就绪）的后台结果，不出队。与 takePendingResults
   * 的就绪判定同口径；由 take/ack 在 chat 成功后才出队——chat 失败时结果保留重投。
   */
  peekPendingResults(parentSessionId: string): DelegateRunResult[] {
    const buckets = this.pendingResults.get(parentSessionId);
    if (!buckets) return [];
    const ready: DelegateRunResult[] = [];
    for (const bucket of buckets.values()) {
      if (bucket.results.length < bucket.expected) continue;
      ready.push(...bucket.results);
    }
    return ready;
  }

  /** ★ R42：确认已投递（与 peekPendingResults 配套）——出队全部就绪组。 */
  ackPendingResults(parentSessionId: string): DelegateRunResult[] {
    return this.takePendingResults(parentSessionId);
  }

  /** 登记投递桶（spawn 时同步预建，保证并发子代理按同组join） */
  private registerPendingBucket(parentSessionId: string, key: string, expected: number): void {
    let buckets = this.pendingResults.get(parentSessionId);
    if (!buckets) {
      buckets = new Map();
      this.pendingResults.set(parentSessionId, buckets);
    }
    const existing = buckets.get(key);
    if (existing) existing.expected = Math.max(existing.expected, expected);
    else buckets.set(key, { results: [], expected });
  }

  /** 结果入桶（满员后由 takePendingResults 在下一消息边界取走） */
  private pushPendingResult(parentSessionId: string, key: string, result: DelegateRunResult): void {
    this.registerPendingBucket(parentSessionId, key, 1);
    const bucket = this.pendingResults.get(parentSessionId)!.get(key)!;
    bucket.results.push(result);
  }

  // ─── 并发工具 ──────────────────────────────────────────────────────────────

  /** 有界并发 map（滑动窗口语义：最多 limit 个 fn 同时在飞） */
  private async mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let cursor = 0;
    const workerCount = Math.max(1, Math.min(limit, items.length));
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const i = cursor++;
        results[i] = await fn(items[i], i);
      }
    });
    await Promise.all(workers);
    return results;
  }

  // ─── 内部 ──────────────────────────────────────────────────────────────────

  private toSummary(record: DelegateRunRecord): DelegateRunSummary {
    return {
      id: record.id,
      goal: record.goal,
      role: record.role,
      status: record.status,
    };
  }

  private emit(event: "spawn" | "complete" | "error" | "stop", payload: Record<string, unknown>): void {
    void this.deps.eventBus
      .publish(`delegate.${event}`, payload, "delegate-engine")
      .catch((err) => {
        process.stderr.write(
          `[DelegateEngine] EventBus publish failed for "${event}": ${err instanceof Error ? err.message : String(err)}\n`,
        );
      });
  }
}
