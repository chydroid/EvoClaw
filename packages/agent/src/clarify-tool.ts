/**
 * Clarify tool — interactive clarifying questions.
 *
 * Allows the agent to present structured multiple-choice questions or
 * open-ended prompts to the user. In CLI mode, choices are navigable with
 * arrow keys. On messaging platforms, choices are rendered as a numbered
 * list. TypeScript port of hermes-agent/tools/clarify_tool.py +
 * clarify_gateway.py.
 *
 * The actual user-interaction logic lives in the platform layer (CLI / gateway
 * / TUI). This module defines:
 *   1. The OpenAI function-calling schema (CLARIFY_SCHEMA).
 *   2. Validation + the `_flattenChoice` helper that coerces dict-shaped
 *      choices LLMs sometimes emit into bare strings.
 *   3. A thin dispatcher (`clarifyTool`) that delegates to a platform-
 *      provided callback.
 *   4. The gateway-side blocking primitive (`ClarifyGateway`) — a thread-safe
 *      (well, async-safe) registry that lets a worker agent await a user
 *      response that arrives later via the event loop.
 */

// ── Constants ─────────────────────────────────────────────────────────
import * as crypto from "crypto";

/** Maximum number of predefined choices the agent can offer per question. */
export const MAX_CHOICES = 4;

/** Hermes `MAX_QUESTIONS`：一次调用可独立提出 1–5 个问题。 */
export const MAX_QUESTIONS = 5;

/**
 * Hermes `MAX_CHOICE_CHARS`：选项过长时各渲染端会静默丢弃该选项，
 * 但 `choices_offered` 又声称已展示，模型据此误判。源端直接拒绝。
 */
export const MAX_CHOICE_CHARS = 8000;

/**
 * Hermes `RECOMMENDED_LABEL`：第一个选项（schema 约定最优优先）统一加标记，
 * 在单一入口完成，所有端渲染一致。
 */
export const RECOMMENDED_LABEL = "(Recommended)";

/** 去掉展示层标记，保证 `user_response` 永不把 presentation 泄漏给模型。 */
export function stripRecommended(text: string): string {
  const trimmed = String(text ?? "").trim();
  return trimmed.toLowerCase().endsWith(RECOMMENDED_LABEL.toLowerCase())
    ? trimmed.slice(0, -RECOMMENDED_LABEL.length).trim()
    : trimmed;
}

/** 给第一个选项打推荐标记；幂等，单个选项无需比较则不标记。 */
export function markRecommended(choices: string[]): string[] {
  if (choices.length < 2) return choices;
  const first = choices[0].trim();
  if (!first || first !== stripRecommended(first)) return choices;
  return [`${first} ${RECOMMENDED_LABEL}`, ...choices.slice(1)];
}

// ── _flatten_choice ───────────────────────────────────────────────────
/**
 * Coerce a single choice into its user-facing display string.
 *
 * The schema declares choices as bare strings, but LLMs sometimes emit
 * dict-shaped choices like `[{"description": "..."}]`. A naive `String(c)`
 * turns the whole object into its JSON repr — which then leaks onto every
 * surface that renders the choice (CLI panel, gateway buttons, numbered list)
 * AND is returned verbatim as the user's answer. Normalising here, at the one
 * platform-agnostic entry point, fixes the whole class in one place.
 *
 * Dict unwrap order is the canonical LLM tool-call user-facing keys:
 * `label` → `description` → `text` → `title`. `name` and `value` are
 * deliberately excluded — they're component-shaped fields that could carry
 * raw enum values or short identifiers, not human-readable labels. An object
 * with none of the canonical keys is dropped (returns ""), since a garbage
 * label is worse than no choice at all.
 */
export function flattenChoice(c: unknown): string {
  if (c === null || c === undefined) return "";
  if (typeof c === "string") return c.trim();
  if (typeof c === "object") {
    if (Array.isArray(c)) {
      return c.map((x) => flattenChoice(x)).join(" ").trim();
    }
    const obj = c as Record<string, unknown>;
    for (const key of ["label", "description", "text", "title"]) {
      const v = obj[key];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  }
  return String(c).trim();
}

// ── OpenAI Function-Calling Schema ────────────────────────────────────
export const CLARIFY_SCHEMA = {
  name: "clarify",
  description:
    "Ask the user one or more questions when you need clarification, feedback, or a " +
    "decision before proceeding. Pass INDEPENDENT questions together in `questions` " +
    "(1–5 entries) so the user answers them in one round; a single question may use " +
    "the legacy `question`/`choices` fields. Modes:\n\n" +
    "1. **Multiple choice** — provide up to 4 choices per question (best first; the " +
    "first is automatically marked '(Recommended)'). The user picks one " +
    "(or several with multi_select=true) or types their own answer via 'Other'.\n" +
    "2. **Open-ended** — omit choices entirely. The user types a free-form " +
    "response.\n\n" +
    "CRITICAL: when you are offering options, put each option ONLY in the " +
    "`choices` array — NEVER enumerate the options inside the `question` " +
    "text. The UI renders `choices` as selectable rows; options written " +
    "into the question string render as dead prose the user can't pick. " +
    "Right: question='Which deployment target?', choices=['staging', " +
    "'prod']. Wrong: question='Which target? 1) staging 2) prod', choices=[].\n\n" +
    "Use this tool when:\n" +
    "- The task is ambiguous and you need the user to choose an approach\n" +
    "- You want post-task feedback ('How did that work out?')\n" +
    "- You want to offer to save a skill or update memory\n" +
    "- A decision has meaningful trade-offs the user should weigh in on\n\n" +
    "Do NOT use this tool for simple yes/no confirmation of dangerous " +
    "commands (the terminal tool handles that). Prefer making a reasonable " +
    "default choice yourself when the decision is low-stakes.",
  parameters: {
    type: "object",
    properties: {
      questions: {
        type: "array",
        maxItems: MAX_QUESTIONS,
        description:
          "Preferred: 1–5 independent questions in one call. Each entry is " +
          "{question, choices?, multi_select?}; choices is an array of 1–4 " +
          "strings. Put each option ONLY in choices, never in the question text.",
        items: {
          type: "object",
          properties: {
            question: { type: "string" },
            choices: { type: "array", items: { type: "string" }, maxItems: MAX_CHOICES },
            multi_select: { type: "boolean", description: "Allow picking several choices (only with choices)." },
          },
          required: ["question"],
        },
      },
      question: {
        type: "string",
        description:
          "The question itself, and ONLY the question (e.g. 'Which " +
          "deployment target?'). Do NOT embed the answer options here " +
          "— pass them as separate elements in `choices`.",
      },
      choices: {
        type: "array",
        items: { type: "string" },
        maxItems: MAX_CHOICES,
        description:
          "REQUIRED whenever you are presenting selectable options: " +
          "each distinct option is its own array element (up to 4). " +
          "The UI renders these as pickable rows and auto-appends an " +
          "'Other (type your answer)' option. Omit this parameter " +
          "entirely ONLY for a genuinely open-ended free-text question.",
      },
    },
    required: ["question"],
  },
} as const;

// ── ClarifyCallback ───────────────────────────────────────────────────
/**
 * Platform-provided function that handles the actual UI interaction.
 * Signature: (question, choices) → response string.
 * Injected by the agent runner (CLI / gateway).
 */
export type ClarifyCallback = (
  question: string,
  choices: string[] | null,
) => string | Promise<string>;

/** 批量模式回调：收到规范化问题列表，返回按 qid 索引的答案（或纯文本/取消）。 */
export type ClarifyBatchCallback = (
  questions: NormalizedQuestion[],
) => { answers?: Record<string, unknown>; outcome?: string; notice?: string } | string | Promise<{ answers?: Record<string, unknown>; outcome?: string; notice?: string } | string>;

// ── Tool result shape ─────────────────────────────────────────────────
/** 多问一答的单题答复（Hermes `_result` 对齐）。 */
export interface ClarifyQuestionResponse {
  question: string;
  choices_offered: string[] | null;
  status: "answered" | "skipped" | "unanswered";
  user_response: string | string[] | null;
}

export interface ClarifyResult {
  question?: string;
  choices_offered?: string[] | null;
  /** 展示给用户的选项（可能含 `(Recommended)` 标记），仅用于 UI 回显。 */
  choices_shown?: string[] | null;
  user_response?: string;
  /** 批量问题（questions 参数）：每题一条响应。 */
  responses?: ClarifyQuestionResponse[];
  /** 等待结束方式（callback 提供的 outcome）。 */
  outcome?: string;
  notice?: string;
  error?: string;
}

/** 批量问题的单题输入。 */
export interface ClarifyQuestionInput {
  question: string;
  choices?: unknown[] | null;
  multi_select?: boolean;
}

/** normalized 单题（qid 稳定线路 id；choices 已打推荐标记）。 */
interface NormalizedQuestionBase {
  qid: string;
  question: string;
  choices: string[] | null;
  choicesShown: string[] | null;
  multiSelect: boolean;
}
export type NormalizedQuestion = NormalizedQuestionBase;

/**
 * 规范化批量问题（Hermes `_normalize_questions` 对齐）：
 * 校验数量/文本/选项，生成稳定 qid（q0…），标注推荐选项与 multi_select。
 */
export function normalizeQuestions(questions: unknown): { normalized: NormalizedQuestion[]; error?: string } {
  if (!Array.isArray(questions) || questions.length === 0) {
    return { normalized: [], error: `questions must be a non-empty array (1–${MAX_QUESTIONS}).` };
  }
  if (questions.length > MAX_QUESTIONS) {
    return { normalized: [], error: `questions supports at most ${MAX_QUESTIONS} items.` };
  }
  const normalized: NormalizedQuestion[] = [];
  for (let index = 0; index < questions.length; index++) {
    const item = questions[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { normalized: [], error: `questions[${index}] must be an object.` };
    }
    const q = item as Record<string, unknown>;
    const text = String(q.question ?? "").trim();
    if (!text) return { normalized: [], error: `questions[${index}].question must be non-empty text.` };

    let choices: string[] | null = null;
    if (q.choices !== null && q.choices !== undefined) {
      if (!Array.isArray(q.choices)) {
        return { normalized: [], error: `questions[${index}].choices must be a list.` };
      }
      const flattened = q.choices.map((c) => flattenChoice(c)).filter((s) => s.length > 0);
      const tooLong = flattened.find((c) => c.length > MAX_CHOICE_CHARS);
      if (tooLong) {
        return { normalized: [], error: `questions[${index}].choices contains a ${tooLong.length}-character choice; limit is ${MAX_CHOICE_CHARS}.` };
      }
      if (flattened.length > 0) choices = flattened.slice(0, MAX_CHOICES);
      else if (q.choices.length > 0) {
        return { normalized: [], error: `questions[${index}].choices entries are all blank.` };
      }
    }
    normalized.push({
      qid: `q${index}`,
      question: text,
      choices,
      choicesShown: choices ? markRecommended([...choices]) : null,
      multiSelect: Boolean(q.multi_select) && Boolean(choices),
    });
  }
  return { normalized };
}

/** 把每题的回答按 qid 汇总为批量结果（Hermes `_result` 对齐）。 */
export function buildBatchResult(
  normalized: NormalizedQuestion[],
  answers: Record<string, unknown> | null | undefined,
  outcome: string,
  notice?: string,
): ClarifyResult {
  const reply = answers ?? {};
  const responses: ClarifyQuestionResponse[] = normalized.map((entry) => {
    const raw = reply[entry.qid];
    const hasKey = Object.prototype.hasOwnProperty.call(reply, entry.qid);
    const isEmpty = raw === null || raw === undefined || raw === "";
    let value: string | string[] | null = null;
    if (!isEmpty) {
      // 把展示副本（含推荐标记）映射回原始选项；按位置对齐而非按字符串相等。
      const backMap = new Map<string, string>();
      (entry.choicesShown ?? []).forEach((shown, i) => {
        if (entry.choices?.[i] !== undefined) backMap.set(shown, entry.choices[i]);
      });
      const mapOne = (v: unknown): string => {
        const text = String(v ?? "").trim();
        return backMap.get(text) ?? stripRecommended(text);
      };
      // 多选（Hermes `_clean_answer` 对齐）：数组/JSON 数组字符串按元素回映射，
      // 普通字符串作为一条自由文本整体保留——含逗号的自定义答案不得被切碎。
      let multiRaw: unknown[] | null = null;
      if (entry.multiSelect) {
        if (Array.isArray(raw)) {
          multiRaw = raw;
        } else if (typeof raw === "string") {
          try {
            const parsed: unknown = JSON.parse(raw);
            if (Array.isArray(parsed)) multiRaw = parsed;
          } catch {
            // 非 JSON → 作为一条普通文本，见下方回退
          }
        }
      }
      value = multiRaw
        ? multiRaw.map(mapOne)
        : entry.multiSelect
          ? [mapOne(raw)]
          : mapOne(raw);
    }
    return {
      question: entry.question,
      choices_offered: entry.choices,
      status: value ? "answered" : hasKey ? "skipped" : "unanswered",
      user_response: value || null,
    };
  });
  return {
    responses,
    outcome,
    ...(notice ? { notice: String(notice) } : {}),
  };
}

export function clarifyError(message: string): ClarifyResult {
  return { error: message };
}

export function clarifySuccess(
  question: string,
  choices: string[] | null,
  userResponse: string,
  choicesShown?: string[] | null,
): ClarifyResult {
  // 把展示标记映射回原始选项：用户点了「staging (Recommended)」，
  // 模型应看到 `staging` 而不是带标记的展示文案。
  let answer = userResponse.trim();
  const shown = choicesShown ?? choices;
  if (shown && choices) {
    const idx = shown.findIndex((c) => c.trim() === answer);
    if (idx >= 0 && idx < choices.length) answer = choices[idx];
  }
  return {
    question,
    choices_offered: choices,
    ...(choicesShown && choicesShown !== choices ? { choices_shown: choicesShown } : {}),
    user_response: stripRecommended(answer),
  };
}

/**
 * Ask the user a question, optionally with multiple-choice options.
 *
 * Returns a ClarifyResult (object). Callers that need a JSON string can
 * `JSON.stringify` the result. The Python original returned a JSON string
 * because tools on the Python side universally speak JSON; in TypeScript we
 * prefer structured returns and let the caller choose the serialization.
 */
export async function clarifyTool(opts: {
  question?: string;
  choices?: unknown[] | null;
  questions?: unknown;
  callback?: ClarifyCallback | null;
  batchCallback?: ClarifyBatchCallback | null;
}): Promise<ClarifyResult> {
  const { callback, batchCallback } = opts;

  // ── 批量问题（Hermes questions 数组；一次问 1–5 题）──
  if (opts.questions !== undefined && opts.questions !== null) {
    const { normalized, error } = normalizeQuestions(opts.questions);
    if (error) return clarifyError(error);
    if (!batchCallback && !callback) {
      return clarifyError("Clarify tool is not available in this execution context.");
    }
    try {
      if (batchCallback) {
        const reply = await batchCallback(normalized);
        if (typeof reply === "string") {
          return { ...buildBatchResult(normalized, {}, "answered"), notice: reply };
        }
        return buildBatchResult(normalized, reply.answers, reply.outcome ?? "answered", reply.notice);
      }
      // 没有批量回调时（老平台），逐题走单题回调，答案按 qid 汇总。
      const answers: Record<string, unknown> = {};
      for (const entry of normalized) {
        const shown = entry.choicesShown;
        const text = await callback!(entry.question, shown);
        answers[entry.qid] = text === "(用户未响应，已超时)" ? "" : text;
      }
      return buildBatchResult(normalized, answers, "answered");
    } catch (exc) {
      const msg = exc instanceof Error ? exc.message : String(exc);
      return clarifyError(`Failed to get user input: ${msg}`);
    }
  }

  const question = (opts.question ?? "").trim();
  if (!question) return clarifyError("Question text is required.");

  // Validate and trim choices
  let choices: string[] | null = null;
  if (opts.choices !== null && opts.choices !== undefined) {
    if (!Array.isArray(opts.choices)) {
      return clarifyError("choices must be a list of strings.");
    }
    // LLMs sometimes emit dict-shaped choices — flattenChoice unwraps them
    // to their user-facing text here, the single platform-agnostic entry
    // point, so the CLI panel, gateway buttons, and numbered list all
    // render clean text and the resolved answer is never a raw object repr.
    const flattened = opts.choices
      .map((c) => flattenChoice(c))
      .filter((s) => s.length > 0);
    const tooLong = flattened.find((c) => c.length > MAX_CHOICE_CHARS);
    if (tooLong) {
      return clarifyError(
        `Choice is ${tooLong.length} characters; the limit is ${MAX_CHOICE_CHARS}. ` +
          `Move detail into the question text and resend.`,
      );
    }
    if (flattened.length > MAX_CHOICES) {
      choices = flattened.slice(0, MAX_CHOICES);
    } else if (flattened.length > 0) {
      choices = flattened;
    }
    // Empty list → null (open-ended)
  }

  if (!callback) {
    return clarifyError("Clarify tool is not available in this execution context.");
  }

  // 展示副本才带推荐标记；raw choices 保持原样作为回映射真相。
  const choicesShown = choices ? markRecommended([...choices]) : null;
  let userResponse: string;
  try {
    userResponse = await callback(question, choicesShown);
  } catch (exc) {
    const msg = exc instanceof Error ? exc.message : String(exc);
    return clarifyError(`Failed to get user input: ${msg}`);
  }

  return clarifySuccess(question, choices, userResponse, choicesShown);
}

/** Clarify tool has no external requirements — always available. */
export function checkClarifyRequirements(): boolean {
  return true;
}

// =========================================================================
// Gateway-side clarify primitive (blocking event-based queue)
// =========================================================================
//
// The `clarify` tool needs to ask the user a question and block the agent
// thread until they respond. In CLI mode this is trivial — `input()` is
// synchronous. In gateway mode the agent runs on a worker thread (or async
// task) while the event loop handles the user's reply, so we need a
// primitive that:
//   * stores a pending clarify request (with a generated `clarifyId`),
//   * blocks the agent via a Promise that resolves on `resolveGatewayClarify`,
//   * supports timeouts so a user who never responds does NOT hang the agent
//     forever (which would also pin the gateway's running-agent guard).
//
// Two delivery paths from the adapter:
//   1. **Button UI** — adapters override `sendClarify` to render inline
//      buttons. The button callback resolves with the chosen string. A
//      final "Other (type answer)" button enters text-capture mode.
//   2. **Text fallback** — adapters without rich UI render a numbered list.
//      The user replies with a number ("2") or with free text; the gateway's
//      message handler intercepts the reply and resolves directly.

export interface ClarifyEntry {
  clarifyId: string;
  sessionKey: string;
  question: string;
  choices: string[] | null;
  /** Set when user picked "Other" or clarify is open-ended. */
  awaitingText: boolean;
  /** Resolves when the user responds, or rejects on timeout. */
  resolve: (response: string | null) => void;
  /** Optional reject hook for cleanup paths. */
  reject: (err: unknown) => void;
  /** Deadline (Date.now() + timeoutMs) for timeout enforcement. */
  deadline: number;
  /**
   * Promise that resolves with the user response (or null on timeout/cancel).
   * Stored on the entry so `waitForResponse` can race it directly without
   * wrapping `entry.resolve` (the wrapping approach loses responses when
   * `resolveGatewayClarify` fires before `waitForResponse` installs the
   * wrapper — see F9.1 race condition fix).
   */
  responsePromise: Promise<string | null>;
}

/**
 * Default response timeout (ms). Long enough that a user who steps away
 * (meeting, AFK, slow to read) still finds a live entry when they tap the
 * button, short enough that a genuinely abandoned prompt eventually unblocks
 * the agent thread instead of pinning the running-agent guard forever.
 */
export const DEFAULT_CLARIFY_TIMEOUT_MS = 3_600_000; // 1 hour

function randomClarifyId(): string {
  // Cryptographically-irrelevant unique id; `crypto.randomUUID` is available
  // in Node ≥ 14.17 and modern browsers. Fall back to a Math.random concat
  // for older runtimes.
  const g = globalThis as { crypto?: { randomUUID?: () => string } };
  if (g.crypto?.randomUUID) {
    return `clr_${g.crypto.randomUUID()}`;
  }
  return `clr_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}

/**
 * In-process registry of pending clarify requests. Mirrors the module-level
 * state in `tools.clarify_gateway` — module-level so platform adapters can
 * call `resolveGatewayClarify` without holding a back-reference to the
 * gateway instance.
 *
 * For multi-process deployments, replace this with a Redis-backed registry.
 */
export class ClarifyGateway {
  private readonly entries = new Map<string, ClarifyEntry>();
  /** sessionKey → list[clarifyId] (FIFO; for text-fallback intercept + cleanup). */
  private readonly sessionIndex = new Map<string, string[]>();
  /** Per-session notify callback used by the agent-thread side. */
  private readonly notifyCbs = new Map<string, (entry: ClarifyEntry) => void>();
  /** Active timeout handles for cleanup. */
  private readonly timeouts = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly timeoutMs: number = DEFAULT_CLARIFY_TIMEOUT_MS) {}

  /**
   * Register a pending clarify request and return the entry plus a promise
   * that resolves when the user responds (or null on timeout).
   *
   * The caller (gateway clarify_callback) will send the prompt to the user
   * and `await` on the returned promise.
   */
  register(opts: {
    sessionKey: string;
    question: string;
    choices?: string[] | null;
    clarifyId?: string;
    timeoutMs?: number;
  }): { entry: ClarifyEntry; response: Promise<string | null> } {
    const clarifyId = opts.clarifyId ?? randomClarifyId();
    const choices = opts.choices ? [...opts.choices] : null;
    const timeout = opts.timeoutMs ?? this.timeoutMs;

    let resolveFn!: (response: string | null) => void;
    let rejectFn!: (err: unknown) => void;
    const response = new Promise<string | null>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const entry: ClarifyEntry = {
      clarifyId,
      sessionKey: opts.sessionKey,
      question: opts.question,
      choices,
      // Open-ended (no choices) → next message IS the response, no buttons.
      awaitingText: choices === null,
      resolve: resolveFn,
      reject: rejectFn,
      deadline: Date.now() + timeout,
      responsePromise: response,
    };

    this.entries.set(clarifyId, entry);
    const list = this.sessionIndex.get(opts.sessionKey) ?? [];
    list.push(clarifyId);
    this.sessionIndex.set(opts.sessionKey, list);

    // Schedule timeout. Polls in 1-second slices in the Python original so
    // the agent's inactivity heartbeat keeps firing; here we just sleep the
    // full timeout since the agent awaits the promise directly.
    const handle = setTimeout(() => {
      const e = this.entries.get(clarifyId);
      if (!e) return;
      this.remove(clarifyId);
      e.resolve(null);
    }, timeout);
    // The handle should not pin the event loop if the process is shutting
    // down — unref it. In non-Node runtimes `unref` is missing; guard.
    if (typeof handle === "object" && handle && "unref" in handle) {
      (handle as { unref?: () => void }).unref?.();
    }
    this.timeouts.set(clarifyId, handle);

    return { entry, response };
  }

  /**
   * Block on the entry's event until resolved or timeout fires. Convenience
   * wrapper around the promise returned by `register`.
   *
   * NOTE: `timeoutMs` is in **milliseconds** (consistent with `register`'s
   * `timeoutMs` and `DEFAULT_CLARIFY_TIMEOUT_MS`). Earlier versions accepted
   * seconds and multiplied by 1000 — that was a unit-mismatch footgun.
   *
   * Race-safe: uses the `responsePromise` stored on the entry (created in
   * `register`) rather than wrapping `entry.resolve`. The wrapping approach
   * could lose responses when `resolveGatewayClarify` fired before this
   * method installed the wrapper.
   */
  async waitForResponse(clarifyId: string, timeoutMs: number): Promise<string | null> {
    const entry = this.entries.get(clarifyId);
    if (!entry) return null;
    // The entry's own deadline already incorporates the original timeout;
    // honour a shorter caller timeout if provided.
    const remaining = Math.max(0, entry.deadline - Date.now());
    const effective = Math.min(timeoutMs, remaining);
    return Promise.race([
      entry.responsePromise,
      timeoutPromise<string | null>(effective, null),
    ]);
  }

  /**
   * Unblock the agent thread waiting on `clarifyId`.
   * Returns true if an entry was found and resolved, false otherwise
   * (already resolved, expired, or never existed).
   */
  resolveGatewayClarify(clarifyId: string, response: string): boolean {
    const entry = this.entries.get(clarifyId);
    if (!entry) return false;
    this.remove(clarifyId);
    entry.resolve(response ?? "");
    return true;
  }

  /**
   * Return the oldest pending clarify entry for a session, or null.
   *
   * By default this only returns entries awaiting free-form text (open-ended
   * clarifies, or a multi-choice clarify after the user picked `Other`).
   * Gateways may pass `includeChoicePrompts=true` when the user has typed
   * directly in response to an active multi-choice prompt; in that case the
   * oldest unresolved clarify is returned so the text can resolve it instead
   * of being queued as an unrelated follow-up turn.
   */
  getPendingForSession(
    sessionKey: string,
    opts: { includeChoicePrompts?: boolean } = {},
  ): ClarifyEntry | null {
    const ids = this.sessionIndex.get(sessionKey) ?? [];
    for (const cid of ids) {
      const entry = this.entries.get(cid);
      if (!entry) continue;
      if (opts.includeChoicePrompts || entry.awaitingText) return entry;
    }
    return null;
  }

  /** Map typed choice replies to canonical choice text, otherwise keep custom text. */
  private coerceTextResponse(entry: ClarifyEntry, response: string): string {
    const text = (response ?? "").trim();
    if (!entry.choices) return text;
    const idx = parseInt(text, 10) - 1;
    if (Number.isInteger(idx) && idx >= 0 && idx < entry.choices.length) {
      return entry.choices[idx];
    }
    for (const choice of entry.choices) {
      if (text.toLowerCase() === choice.trim().toLowerCase()) {
        return choice.trim();
      }
    }
    return text;
  }

  /** Resolve the oldest pending clarify in `sessionKey` from typed text. */
  resolveTextResponseForSession(sessionKey: string, response: string): boolean {
    const entry = this.getPendingForSession(sessionKey, { includeChoicePrompts: true });
    if (!entry) return false;
    return this.resolveGatewayClarify(
      entry.clarifyId,
      this.coerceTextResponse(entry, response),
    );
  }

  /**
   * Flip an entry into text-capture mode (user picked the 'Other' button).
   * Returns true if the entry exists and was flipped, false otherwise.
   */
  markAwaitingText(clarifyId: string): boolean {
    const entry = this.entries.get(clarifyId);
    if (!entry) return false;
    entry.awaitingText = true;
    return true;
  }

  /** Return true when this session has at least one pending clarify entry. */
  hasPending(sessionKey: string): boolean {
    const ids = this.sessionIndex.get(sessionKey) ?? [];
    return ids.some((cid) => this.entries.has(cid));
  }

  /**
   * Resolve and drop every pending clarify for a session.
   * Used by session-boundary cleanup (e.g. /new, gateway shutdown, cached-
   * agent eviction) so blocked agent threads don't hang past the end of
   * their session. Returns the number of entries cancelled.
   */
  clearSession(sessionKey: string): number {
    const ids = this.sessionIndex.get(sessionKey) ?? [];
    if (ids.length === 0) return 0;
    this.sessionIndex.delete(sessionKey);
    let cancelled = 0;
    for (const cid of ids) {
      const entry = this.entries.get(cid);
      if (!entry) continue;
      this.remove(cid);
      // Empty string sentinel — agent code can distinguish from a real
      // response by inspecting the wait_for_response return value alongside
      // its own timeout deadline. Most callers treat any falsy result as
      // "user did not respond".
      entry.resolve("");
      cancelled++;
    }
    return cancelled;
  }

  /** Register a per-session notify callback used by `clarifyCallback`. */
  registerNotify(sessionKey: string, cb: (entry: ClarifyEntry) => void): void {
    this.notifyCbs.set(sessionKey, cb);
  }

  /** Drop the per-session notify callback and cancel any pending clarify entries. */
  unregisterNotify(sessionKey: string): void {
    this.notifyCbs.delete(sessionKey);
    // Cancel any pending entries so blocked async tasks unwind when the run
    // ends (interrupt, completion, gateway shutdown).
    this.clearSession(sessionKey);
  }

  getNotify(sessionKey: string): ((entry: ClarifyEntry) => void) | undefined {
    return this.notifyCbs.get(sessionKey);
  }

  /** Internal: remove an entry from both indices and clear its timeout. */
  private remove(clarifyId: string): void {
    const entry = this.entries.get(clarifyId);
    this.entries.delete(clarifyId);
    const handle = this.timeouts.get(clarifyId);
    if (handle) {
      clearTimeout(handle);
      this.timeouts.delete(clarifyId);
    }
    if (entry) {
      const ids = this.sessionIndex.get(entry.sessionKey);
      if (ids) {
        const idx = ids.indexOf(clarifyId);
        if (idx >= 0) ids.splice(idx, 1);
        if (ids.length === 0) this.sessionIndex.delete(entry.sessionKey);
      }
    }
  }

  /**
   * Cancel every pending clarify across all sessions and clear all timers.
   * Used by `_resetClarifyGatewayForTests` to prevent leaks across test
   * cases (the prior implementation only cleared a synthetic `__test_reset__`
   * session, leaving real test sessions' entries + setTimeout handles leaked).
   * Returns the number of entries cancelled.
   */
  clearAll(): number {
    let n = 0;
    for (const sessionKey of [...this.sessionIndex.keys()]) {
      n += this.clearSession(sessionKey);
    }
    return n;
  }
}

function timeoutPromise<T>(ms: number, value: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const handle = setTimeout(() => resolve(value), ms);
    if (typeof handle === "object" && handle && "unref" in handle) {
      (handle as { unref?: () => void }).unref?.();
    }
  });
}

// ── Singleton accessor ────────────────────────────────────────────────
// Module-level singleton mirrors the Python module-level state. Callers that
// need isolated state per test should construct their own `ClarifyGateway`
// instance instead of using this singleton.
let _singleton: ClarifyGateway | null = null;

export function getClarifyGateway(): ClarifyGateway {
  if (!_singleton) _singleton = new ClarifyGateway();
  return _singleton;
}

/** Test-only: reset the module-level singleton. Clears ALL pending entries
 * (across every session) and their timeouts to prevent leaks between tests. */
export function _resetClarifyGatewayForTests(): void {
  if (_singleton) {
    _singleton.clearAll();
  }
  _singleton = null;
}
