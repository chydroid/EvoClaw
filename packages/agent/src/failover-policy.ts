/**
 * Failover Policy — 借鉴 openclaw 的 failover 策略。
 *
 * 核心改进（相比原 EvoClaw 的简单 retryable 布尔值）：
 *  1. transient vs non-transient 失败分类
 *  2. cooldown 探测：允许在冷却期探测瞬时故障
 *  3. probe 预算保护：non-transient 失败不消耗 transient probe 预算
 *  4. 精确的 reason 分类：rate_limit/overloaded/billing/timeout/auth 等
 *
 * 参考：openclaw-main/src/agents/failover-policy.ts
 *
 * 设计哲学（来自 openclaw AGENTS.md）：
 * "Fallback is a product decision, not an implementation convenience"
 * fallback 不是无脑重试，而是基于失败语义的精确决策。
 */

// ── Failover Reason ───────────────────────────────────────

/**
 * 失败原因分类。
 * 区分 transient（可重试）和 non-transient（不可重试）。
 *
 * 借鉴 hermes-agent agent/error_classifier.py FailoverReason 枚举（21 种）。
 * EvoClaw 在原 15 种基础上补充以下 6 种以对齐 hermes-agent 的分类粒度：
 *   - provider_policy_blocked   聚合器（如 OpenRouter）因账户数据/隐私策略阻止
 *   - content_policy_blocked    Provider 安全过滤器拒绝（确定性，不可重试）
 *   - invalid_encrypted_content Responses API replay blob 被拒（剥离后重试）
 *   - multimodal_tool_content_unsupported  Provider 拒绝 tool 消息中的列表内容
 *   - thinking_signature        Anthropic thinking 块签名无效
 *   - long_context_tier         Anthropic "extra usage" 长上下文层级门控
 *   - payload_too_large         413 请求体过大
 *   - image_too_large           图片超过 provider 单图限制
 *   - server_error              500/502 内部服务器错误
 *   - format_error              400 请求格式错误（重命名为 format_error 对齐 hermes-agent）
 */
/**
 * 失败原因的**唯一取值域**（运行时常量 + 类型同源）。
 *
 * 单一真相：类型 `FailoverReason` 由本数组派生，任何「必须覆盖全部 reason」
 * 的表/测试都直接迭代本数组，不再手抄一份清单。此前手抄清单已漂移 3 项
 * （output_cap / aborted / upstream_blocked 均无 gloss、无覆盖断言），
 * 新增 reason 时静默漏表——这正是本数组要根除的整类缺陷。
 */
export const FAILOVER_REASONS = [
  "rate_limit",        // 429 限流（transient）
  "overloaded",        // 529 过载（transient）
  "billing",           // 402 计费问题（non-transient）
  "unknown",           // 未知错误（transient，保守重试）
  "empty_response",    // 空响应（transient）
  "no_error_details",  // 无错误详情（transient）
  "unclassified",      // 未分类（transient）
  "timeout",           // 超时（transient）
  "model_not_found",   // 模型不存在（non-transient）
  "format",            // 格式错误（non-transient，旧名，保留向后兼容）
  "format_error",      // 格式错误（non-transient，对齐 hermes-agent 命名）
  "auth",              // 认证失败（non-transient）
  "auth_permanent",    // 永久认证失败（non-transient）
  "session_expired",   // 会话过期（non-transient）
  "context_overflow",  // 上下文溢出（需压缩后重试）
  "network",           // 网络错误（transient）
  // ── 以下为对齐 hermes-agent 新增的原因 ──
  "server_error",      // 500/502 内部服务器错误（transient）
  "payload_too_large", // 413 请求体过大（transient，需压缩）
  "image_too_large",   // 图片超过 provider 单图限制（transient，需缩小）
  "provider_policy_blocked",   // 聚合器账户策略阻止（non-transient）
  "content_policy_blocked",    // Provider 安全过滤拒绝（non-transient，需 fallback）
  "invalid_encrypted_content", // Responses API replay blob 无效（transient，剥离后重试）
  "multimodal_tool_content_unsupported", // Provider 拒绝 tool 消息列表内容（transient，降级为文本）
  "thinking_signature",        // Anthropic thinking 块签名无效（transient，剥离后重试）
  "long_context_tier",         // Anthropic 长上下文层级门控（transient，需压缩）
  "output_cap",                // ★ hermes 对齐 R10：max_tokens 超过 provider 输出上限（transient，clamp 后原地重试；误分类为 context_overflow 会导致压缩死循环——压缩改不了 max_tokens）
  "aborted",                   // ★ 2026-10-30：用户/系统主动取消（非 provider 错误，non-transient）
  "upstream_blocked",          // ★ v36：403 来自 provider 前方的 WAF/CDN/代理（key 健康，换人但不熔断）
  "reasoning_configuration",  // ★ R18C（hermes f37ddd7f826）：workspace 拒绝所请求的 reasoning effort——换凭据/重试都不改结果，需要改配置（non-transient，不轮换、不 skip 熔断，直接终结给配置指引）
] as const;

export type FailoverReason = (typeof FAILOVER_REASONS)[number];

// ── Transient Classification ──────────────────────────────

/**
 * 判断失败原因是否为 transient（瞬时，可重试）。
 *
 * transient 失败包括：限流、过载、超时、网络错误、未知错误等。
 * 这些失败通常会在一段时间后自行恢复，适合重试。
 *
 * 新增的 hermes-agent 对齐原因中，以下为 transient：
 *   - server_error              服务器内部错误，可重试
 *   - payload_too_large         请求体过大，压缩后可重试
 *   - image_too_large           图片过大，缩小后可重试
 *   - invalid_encrypted_content replay blob 无效，剥离后可重试
 *   - multimodal_tool_content_unsupported  降级为文本后可重试
 *   - thinking_signature        剥离 thinking 块后可重试
 *   - long_context_tier         压缩上下文后可重试
 */
export function isTransientReason(reason: FailoverReason | null | undefined): boolean {
  return (
    reason === "rate_limit" ||
    reason === "overloaded" ||
    reason === "unknown" ||
    reason === "empty_response" ||
    reason === "no_error_details" ||
    reason === "unclassified" ||
    reason === "timeout" ||
    reason === "network" ||
    reason === "server_error" ||
    reason === "payload_too_large" ||
    reason === "image_too_large" ||
    reason === "invalid_encrypted_content" ||
    reason === "multimodal_tool_content_unsupported" ||
    reason === "thinking_signature" ||
    reason === "long_context_tier" ||
    reason === "output_cap"
  );
}

/**
 * 判断失败原因是否为 non-transient（非瞬时，不可重试）。
 *
 * non-transient 失败包括：模型不存在、格式错误、认证失败、会话过期等。
 * 这些失败不会自行恢复，重试无意义，应直接 failover 到下一个 provider。
 *
 * 新增的 hermes-agent 对齐原因中，以下为 non-transient：
 *   - provider_policy_blocked   账户策略阻止，重试无意义
 *   - content_policy_blocked    安全过滤确定性拒绝，重试同样结果
 */
export function isNonTransientReason(reason: FailoverReason | null | undefined): boolean {
  return (
    reason === "model_not_found" ||
    reason === "format" ||
    reason === "format_error" ||
    reason === "auth" ||
    reason === "auth_permanent" ||
    reason === "session_expired" ||
    reason === "billing" ||
    reason === "provider_policy_blocked" ||
    reason === "content_policy_blocked" ||
    reason === "upstream_blocked" ||
    reason === "reasoning_configuration"
  );
}

// ── Cooldown Probe Policy ─────────────────────────────────

/**
 * 判断失败的模型是否允许在冷却期进行探测。
 *
 * 只有 transient 失败才允许探测——因为它们可能已经恢复。
 * non-transient 失败（如认证错误）不会因为等待而恢复，探测无意义。
 *
 * 注意：billing 虽为 non-transient，但 hermes-agent 允许其探测
 * （可能是用户在等待期间充值了）——这是唯一例外。
 *
 * ★ v36：本函数与 `shouldUseTransientCooldownProbeSlot` 此前各自手抄一份
 *   reason 清单（与 transient 判定三份并行维护），新增 reason 时必漂移
 *   （upstream_blocked 就漏了两份）。现在两者都由 `isTransientReason`
 *   派生，只剩 billing 这一条显式例外。
 *
 * 参考：openclaw shouldAllowCooldownProbeForReason
 */
export function shouldAllowCooldownProbeForReason(
  reason: FailoverReason | null | undefined,
): boolean {
  if (reason === "billing") return true;
  return isTransientReason(reason);
}

/**
 * 判断 transient 失败是否应消耗 transient probe 预算。
 *
 * 所有 transient 失败都应消耗预算，确保探测有上限。
 *
 * 参考：openclaw shouldUseTransientCooldownProbeSlot
 */
export function shouldUseTransientCooldownProbeSlot(
  reason: FailoverReason | null | undefined,
): boolean {
  return isTransientReason(reason);
}

/**
 * 判断 non-transient 失败是否应保留 transient probe 预算。
 *
 * non-transient 失败不应消耗为 transient 失败预留的 probe 预算。
 * 这是对传统熔断器的精细化改进——
 * 传统熔断器只有开/关两态，而这里区分了"为什么开"，
 * 避免因为配置错误（non-transient）耗尽了为临时故障（transient）预留的恢复预算。
 *
 * billing 除外：它是唯一允许探测的 non-transient 原因，探测本身就要花预算。
 *
 * ★ v36：与上两个谓词同源派生（此前手抄清单漏了 upstream_blocked）。
 *
 * 参考：openclaw shouldPreserveTransientCooldownProbeSlot
 */
export function shouldPreserveTransientCooldownProbeSlot(
  reason: FailoverReason | null | undefined,
): boolean {
  if (reason === "billing") return false;
  return isNonTransientReason(reason);
}

// ── Reason Resolution ─────────────────────────────────────

/**
 * Provider 安全过滤器拒绝的**唯一**措辞表（单一真相）。
 *
 * 对标 hermes-agent `agent/error_classifier.py:_CONTENT_POLICY_BLOCKED_PATTERNS`
 * ——hermes 只维护一份，且在状态码分类**之前**判定（safety refusal beats
 * status code），因此 400/403/无状态码的安全拒绝都不会被降级成
 * format_error/auth。
 *
 * ★ 2026-11-26（v34 实证）：EvoClaw 此前在两个模块各维护一份（本文件用
 *   子串、error-classifier.ts 用正则），已经漂移——`our safety system` 只在
 *   前者缺席、后者是本次才补上，于是 HTTP 403 + "rejected as a result of our
 *   safety system" 落到 403→AUTH：provider 被 skip 300s，换个 provider 重发
 *   同一提示词，必然再被拒（实测 13 次）。现在由本表统一派生两处匹配。
 *
 * 纪律：每条都是**某个 provider 的逐字措辞**，绝不使用泛化词（如 "policy"），
 * 否则会与 billing/auth 撞车。
 */
export const CONTENT_POLICY_BLOCKED_PATTERNS: readonly string[] = [
  // Codex cyber flags / OpenAI moderation / Anthropic safety
  "flagged for possible cybersecurity risk",
  "trusted access for cyber",
  "violates our usage policies",
  "violates openai's usage policies",
  "your request was flagged by",
  "prompt was flagged by our safety",
  "responses cannot be generated due to safety",
  // ★ v34 实证：DOTS3 网关把安全拒绝表述成「our safety system」。
  //   只收整句拒绝措辞——裸 `"our safety system"` 会把
  //   「our safety system is temporarily unavailable, retry」这类**瞬时**
  //   故障判成确定性拒绝（→ 跳过 provider 300s），与本次要修的漂移同类。
  //   hermes 同样只用逐字整句，从不收泛化短语。
  "rejected as a result of our safety system",
  // Azure token / MiniMax / CommandCode gateway moderation
  "content_filter",
  "responsibleaipolicyviolation",
  "new_sensitive",
  // Alibaba Model Studio guardrail（输入/输出两侧）
  "content exists risk",
  "data may contain inappropriate content",
  "data_inspection_failed",
];

/** 文本是否命中安全过滤器拒绝措辞（大小写不敏感）。 */
export function isContentPolicyText(text: string | undefined | null): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return CONTENT_POLICY_BLOCKED_PATTERNS.some((p) => lower.includes(p));
}

/**
 * 聚合器（如 OpenRouter）账户数据/隐私策略阻止的措辞表（单一真相）。
 *
 * ★ 2026-11-29（v33–v36 归族复盘 F1 治本）：此前 `resolveFailoverReason`
 *   内联三条子串、`error-classifier.ts:PROVIDER_POLICY_PATTERNS` 又维护一份
 *   正则——第三张「双份表」。实测 `"data policy not allowed"` 在 classifier
 *   命中（provider_policy）、在 policy 却落 unclassified（可重试）→ 两条路径
 *   判不一致。现在由本表统一派生。
 *
 * 纪律：只收「聚合器策略阻断」的逐字措辞；裸 `"policy"` 会与 content/billing
 * 撞车（同 CONTENT_POLICY 的教训）。
 */
export const PROVIDER_POLICY_BLOCKED_PATTERNS: readonly string[] = [
  "no endpoints available matching your guardrail",
  "no endpoints available matching your data policy",
  "no endpoints found matching your data policy",
  "data policy not allowed",
  "guardrail not allowed",
  "provider policy",
  "account data policy",
  "privacy policy restrict",
];

/** 文本是否命中聚合器账户/隐私策略阻断措辞（大小写不敏感）。 */
export function isProviderPolicyText(text: string | undefined | null): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return PROVIDER_POLICY_BLOCKED_PATTERNS.some((p) => lower.includes(p));
}

/**
 * 403 来自 provider **前方**的 WAF/CDN/代理的措辞表（单一真相）。
 *
 * 对标 hermes-agent `agent/error_classifier.py:_UPSTREAM_BLOCKED_PATTERNS` 与
 * `_status_403`：这类 403 是 Cloudflare/网关挑战页直接答的，**凭证根本没到达
 * provider**，所以「key 失效」的判断和凭证轮换都是错的，更不该把健康 provider
 * 熔断（hermes 注释 #53099/#70566）。
 *
 * 纪律（与 hermes 同）：只收逐字挑战页措辞。裸 `"access denied"` / `"forbidden"`
 * 一律**不**收——provider 描述真实权限错误时也用这两个词。
 */
export const UPSTREAM_BLOCKED_PATTERNS: readonly string[] = [
  "your request was blocked",
  "request blocked",
  "sorry, you have been blocked",
  "enable javascript and cookies to continue",
  "cdn-cgi/challenge-platform",
  "cf-browser-verification",
  "challenge-error-text",
  "__cf_chl",
  "cf-error-details",
  "attention required! | cloudflare",
];

/** 文本是否命中「请求被 provider 前方网关拦截」措辞（大小写不敏感）。 */
export function isUpstreamBlockedText(text: string | undefined | null): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return UPSTREAM_BLOCKED_PATTERNS.some((p) => lower.includes(p));
}

/**
 * 「账户/额度墙」措辞表（403 上的额度耗尽，**不是**凭证问题）。
 *
 * 对标 hermes-agent `_ACCOUNT_WALL_PATTERNS` / `_QUOTA_WINDOW_PATTERNS` /
 * `_RESOURCE_EXHAUSTED_PATTERNS`（合称 `_403_404_WALL_PATTERNS`）：OpenRouter
 * 把组织月度上限表述成 403 `"Budget limit exceeded (monthly limit)"`，xAI 的
 * 额度耗尽也是 403。这类 403 的下一步是充值/换额度，而不是「检查 API Key」。
 *
 * 纪律（与 hermes 同）：裸 `"billing"` / `"quota"` **不**入表——它们会与
 * 「限流窗口未到」这类瞬时故障撞车。
 */
export const ACCOUNT_WALL_PATTERNS: readonly string[] = [
  // 额度/余额耗尽
  "insufficient credits",
  "insufficient_quota",
  "insufficient balance",
  "credit balance",
  "credits exhausted",
  "credits have been exhausted",
  "requires available credits",
  "account balance is too low",
  "no usable credits",
  "top up your credits",
  "payment required",
  "exceeded your current quota",
  "account is deactivated",
  "out of funds",
  "run out of funds",
  "balance_depleted",
  "insufficient funds",
  // 计划/上限（OpenRouter 403 月度上限、LiteLLM hard limit）
  "budget limit exceeded",
  "budget limit",
  "spending limit",
  "key limit exceeded",
  "billing hard limit",
  "requires a subscription",
  "upgrade for access",
  "upgrade for higher limits",
  "plan does not include",
  // 配额窗口
  "quota exceeded",
  "quota_exceeded",
  "tokens per day",
  "daily limit",
  "daily quota",
  "weekly usage limit",
  "weekly limit",
  "reached your session usage limit",
  // 资源耗尽（Google 系）
  "resource exhausted",
  "resource_exhausted",
  "resource-exhausted",
  "resourceexhausted",
  // 免费层拒绝
  "model_not_supported_on_free_tier",
  "not available on the free tier",
  "isn't available on the free tier",
];

/** 文本是否命中账户/额度墙措辞（大小写不敏感）。 */
export function isAccountWallText(text: string | undefined | null): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return ACCOUNT_WALL_PATTERNS.some((p) => lower.includes(p));
}

/**
 * 400 上的**无效 key** 措辞表（单一真相）。
 *
 * 对标 hermes-agent `agent/error_classifier.py:_400_AUTH_PATTERNS`
 * （`5a501e5eeb2`，2026-12）：部分 provider 把无效 key 报成 HTTP 400 而非
 * 401/403——xAI 的 `invalid-argument`（"Incorrect API key provided"）、
 * Google `INVALID_ARGUMENT` + `API_KEY_INVALID`（"API key not valid"，含
 * 机器可读 ErrorInfo reason）、LiteLLM 无数据库代理（查不到的 virtual key
 * "No connected db." / 没带 key "No api key passed in."）。
 *
 * 这些措辞在 400 上必须判 `auth`（轮换凭证 + 换人），而不是 4xx 泛化兜底
 * `format_error`（abort 且 key 原地不动）——key 坏了换请求形态没有救。
 *
 * 纪律（与 hermes 同）：只收 provider 逐字措辞，不收泛化词
 * （裸 "400"/"bad request"/"invalid" 一律不入表）。
 */
export const AUTH_400_PATTERNS: readonly string[] = [
  "incorrect api key provided", // xAI 400 invalid-argument
  "api key not valid", // Google INVALID_ARGUMENT
  "api_key_invalid", // Google ErrorInfo reason / code
  "no connected db", // LiteLLM 无数据库代理（virtual key 查不到）
  "no api key passed in", // LiteLLM（请求根本没带 key）
];

/** 文本是否命中 400 无效 key 措辞（大小写不敏感）。 */
export function isAuth400Text(text: string | undefined | null): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return AUTH_400_PATTERNS.some((p) => lower.includes(p));
}

/**
 * 输入/上下文溢出的**逐 provider 措辞**（单一真相）。
 *
 * 对标 hermes-agent `_CONTEXT_OVERFLOW_PATTERNS` 2026-12 扩充（`5a501e5eeb2`）：
 * DeepInfra "requested input length N exceeds maximum input length M"、
 * HF TGI/TEI "`inputs` tokens + `max_new_tokens` must be <= N" /
 * "`inputs` must have less than N tokens"（TGI 路由把校验错答成 422）、
 * DashScope "Range of input length should be [1, N]"（`max_tokens` 的 range
 * 错共享 "Range of … should be" 句式，故模式点名 input length——
 * "Range of top_p should be" 保持 format_error）、
 * SiliconFlow 20015 "length of prompt_tokens (N) must be less than max_seq_len (M)"。
 *
 * 此前 EvoClaw 两侧措辞表全缺 → 这些 400/422 落 4xx 泛化兜底 format_error
 * 跳过 provider：单 provider 场景丢失唯一的压缩恢复路径。
 * 注意：每条都是 provider 逐字措辞；裸 "max tokens"/"too long" 不在此表
 * （由 classifier 的 CONTEXT_OVERFLOW_PATTERNS 泛化正则 + output-cap 门兜底）。
 */
export const INPUT_OVERFLOW_PROVIDER_PATTERNS: readonly string[] = [
  "maximum allowed input length", // Together/Fireworks: "Input length N exceeds the maximum allowed input length of M tokens"
  "exceeds maximum input length", // DeepInfra
  "`inputs` tokens + `max_new_tokens`", // HF TGI/TEI
  "`inputs` must have less than", // HF TGI/TEI
  "range of input length", // DashScope / Model Studio（点名 input length，避开 top_p range 错）
  "must be less than max_seq_len", // SiliconFlow 20015
];

/** 文本是否命中输入溢出的逐 provider 措辞（大小写不敏感）。 */
export function isInputOverflowText(text: string | undefined | null): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return INPUT_OVERFLOW_PROVIDER_PATTERNS.some((p) => lower.includes(p));
}

/**
 * ★ R18C（hermes f37ddd7f826 `is_workspace_reasoning_rejection` 对位）：
 * workspace 拒绝**所请求的** reasoning effort 的措辞（单一真相）。
 *
 * 语义：这不是 key 问题、也不是瞬态——换凭据/重试/冷却都不改结果，
 * 只有改配置（换模型或去掉 reasoning_effort 注入）才有救。hermes 归
 * `reasoning_configuration`（retryable=False, should_fallback=False）；
 * EvoClaw 是 reasoning_effort 的**主动注入方**（reasoning-toggle.ts
 * 对 OpenAI/Anthropic 兼容系无条件注入 "high"），触发路径真实可达。
 *
 * 措辞与 hermes 逐字对位（另加一条泛化的 "reasoning level isn't available"
 * 兜住措辞小幅变体）。
 */
export const WORKSPACE_REASONING_REJECTION_PATTERNS: readonly string[] = [
  "reasoning_effort_not_allowed",
  "reasoning level isn't available for the selected model in your workspace",
  "reasoning level isn't available",
];

/** 文本是否命中 workspace reasoning 拒绝措辞（大小写不敏感）。 */
export function isWorkspaceReasoningRejectionText(text: string | undefined | null): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return WORKSPACE_REASONING_REJECTION_PATTERNS.some((p) => lower.includes(p));
}

/**
 * 模型不存在 / 路由已死的**唯一**措辞表（单一真相）。
 *
 * 对标 hermes-agent `agent/error_classifier.py:_MODEL_NOT_FOUND_PATTERNS`
 * （含 `"is no longer free"` 这类「provider 下线了该 slug」的措辞）。
 *
 * ★ 2026-11-26（v34 实证，与 content-policy 同一类漂移）：此前本文件与
 *   `error-classifier.ts:MODEL_NOT_FOUND_PATTERNS` 各维护一份，且**语义还
 *   互相矛盾**——`resolveFailoverReason(404, "…is no longer available on
 *   OpenRouter: no provider serves this model anymore…")` 返回
 *   `model_not_found`（non-transient），而 `classifyLLMError` 同一文本匹配不到
 *   模式 → 返回 `PROVIDER_ERROR, retryable: true`。于是一个**已下线的模型 slug**
 *   被过载阶梯反复重试（实测 27 次 404 + 熔断），白烧 6s/11s/27s 的等待。
 *   现在两边由本表派生，且「下线/退役」措辞与「不存在」措辞同处一表。
 *
 * 纪律：每条都是**某个 provider 的逐字措辞**，不使用泛化词 "404"/"not found"。
 */
export const MODEL_NOT_FOUND_PATTERNS: readonly string[] = [
  "is not a valid model",
  "invalid model",
  "model not found",
  "model_not_found",
  "does not exist",
  "no such model",
  "unknown model",
  "unsupported model",
  "is not a valid model id",
  "model is deprecated",
  "model has been deprecated",
  "is not supported when using codex with a chatgpt account",
  // OpenRouter：无 endpoint 支持 tool use（hermes #58446）—— 重试无用，换 provider
  "no endpoints found that support tool use",
  // ★ v34 实证：OpenRouter 下线 :free 路由 / 无 provider 再服务该 slug
  //   （hermes #123180 的 "is no longer free" 同族，本网关措辞更长）
  "is no longer free",
  "is no longer available",
  "no provider serves this model",
  "no providers are currently available for this model",
  // 讯飞 MaaS 404 "no Route matched with those values"（既有修复，勿删）
  "no route matched",
  "route not found",
];

/** 文本是否命中模型不存在/路由已死措辞（大小写不敏感）。 */
export function isModelNotFoundText(text: string | undefined | null): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return MODEL_NOT_FOUND_PATTERNS.some((p) => lower.includes(p));
}

/**
 * 额度/限额措辞（需与「重置/退避信号」联合判读才能区分计费墙与周期配额）。
 * 对标 hermes-agent `agent/error_classifier.py:_USAGE_LIMIT_PATTERNS`（78fc1601b66）。
 */
const USAGE_LIMIT_PATTERNS: readonly string[] = [
  "usage limit", "quota", "limit exceeded", "key limit exceeded",
];

/** 重置/退避信号：出现即说明限额是周期性配额（等待可恢复），而非永久计费墙。 */
const USAGE_LIMIT_TRANSIENT_SIGNALS: readonly string[] = [
  "try again", "retry", "resets at", "reset at", "resets until", "rests until",
  "reset in", "resets in", "reset after", "available in", "wait",
  "requests remaining", "periodic", "window", "per minute", "per second",
];

/** 结构化重置字段（错误体顶层或 error 对象内）与响应头。 */
const RESET_FIELDS: readonly string[] = [
  "resets_in_seconds", "resets_at", "reset_at", "retry_after",
];
const RESET_HEADERS: readonly string[] = [
  "retry-after", "x-ratelimit-reset",
];

/** 限额响应是否带可恢复的重置窗口（文本 / 错误体字段 / 响应头）。
 *  契约：文本须先含 usage-limit 措辞——否则 "please try again" 这类与限额无关的
 *  文本也会被报 true（hermes `_has_usage_limit_transient_signal` 是裸信号检查、
 *  调用方另判措辞；EvoClaw 把前置条件收进函数，导出即准确）。 */
export function hasUsageLimitTransientSignal(
  errorText?: string,
  responseBody?: unknown,
  responseHeaders?: Record<string, string> | Headers,
): boolean {
  const lower = (errorText ?? "").toLowerCase();
  const mentionsUsageLimit = USAGE_LIMIT_PATTERNS.some((p) => lower.includes(p));
  if (!mentionsUsageLimit) return false;
  if (USAGE_LIMIT_TRANSIENT_SIGNALS.some((p) => lower.includes(p))) return true;
  if (responseBody && typeof responseBody === "object") {
    const holders = [
      responseBody as Record<string, unknown>,
      (responseBody as Record<string, unknown>).error,
    ];
    for (const holder of holders) {
      if (!holder || typeof holder !== "object") continue;
      for (const field of RESET_FIELDS) {
        const value = (holder as Record<string, unknown>)[field];
        if (value !== undefined && value !== null && value !== "") return true;
      }
    }
  }
  if (responseHeaders) {
    const get = (name: string): string | null | undefined =>
      responseHeaders instanceof Headers
        ? responseHeaders.get(name)
        : Object.entries(responseHeaders).find(([k]) => k.toLowerCase() === name)?.[1];
    for (const header of RESET_HEADERS) {
      const value = get(header);
      if (value !== undefined && value !== null && value !== "") return true;
    }
  }
  return false;
}

/**
 * 请求形态校验措辞（hermes `_400_VALIDATION_PATTERNS` + `_400_VALIDATION_CODES`，
 * 去掉 `invalid_request_error`：OpenAI 给真实溢出 400 也盖这个戳）。
 * hermes `_classify_400` 把校验错误判 format_error 排在 usage-limit 拆分**之前**：
 * 参数名写错不是配额问题，带 Retry-After 也不该退避重试。
 */
const REQUEST_VALIDATION_PATTERNS: readonly string[] = [
  "unknown parameter", "unsupported parameter", "unrecognized request argument",
  "unknown_parameter", "unsupported_parameter",
];

/** 400 文本是否命中请求形态校验措辞（大小写不敏感）。 */
export function isRequestValidationText(text: string | undefined | null): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return REQUEST_VALIDATION_PATTERNS.some((p) => lower.includes(p));
}

/** 400/402 上的 usage-limit 措辞 + 重置信号 = 周期性配额（rate_limit），否则计费墙。 */
function isTransientUsageLimit(
  errorText: string | undefined,
  responseBody?: unknown,
  responseHeaders?: Record<string, string> | Headers,
): boolean {
  const lower = (errorText ?? "").toLowerCase();
  return USAGE_LIMIT_PATTERNS.some((p) => lower.includes(p))
    && hasUsageLimitTransientSignal(lower, responseBody, responseHeaders);
}

/**
 * 从 HTTP 状态码和错误文本解析 FailoverReason。
 *
 * 状态码优先，其次匹配错误文本模式。
 *
 * 借鉴 hermes-agent agent/error_classifier.py 的优先级管线：
 *   1. Provider-specific patterns（thinking_signature、long_context_tier 等）
 *   2. HTTP status code + message-aware refinement
 *   3. Error code classification
 *   4. Message pattern matching
 *
 * 注意：EvoClaw 的实现是简化版，只做状态码 + 文本模式匹配。
 * 完整的 8 步分类管线在 error-classifier.ts 中实现。
 */
export function resolveFailoverReason(
  statusCode?: number,
  errorText?: string,
  responseContext?: { body?: unknown; headers?: Record<string, string> | Headers },
): FailoverReason {
  // ── 1. Provider-specific patterns（最高优先级） ──

  // ★ R18C（hermes f37ddd7f826 `is_workspace_reasoning_rejection`）：
  // workspace 拒绝所请求的 reasoning effort——400/403 措辞命中即归
  // reasoning_configuration（non-transient、不换人、不熔断：换凭据/重试
  // 都不改结果，只有改配置有救）。必须在 403→auth / 4xx→format_error
  // 兜底之前判定（hermes 同样在 403/400 两条 lane 前置）。
  if ((statusCode === 400 || statusCode === 403) && isWorkspaceReasoningRejectionText(errorText)) {
    return "reasoning_configuration";
  }

  // Anthropic thinking block signature（400 + thinking + signature/cannot be modified）
  if (statusCode === 400 && errorText) {
    const lower = errorText.toLowerCase();
    if (lower.includes("thinking") && (
      lower.includes("signature") ||
      lower.includes("cannot be modified") ||
      lower.includes("must remain as they were")
    )) {
      return "thinking_signature";
    }
  }

  // Anthropic long-context tier gate（429 + extra usage + long context）
  if (statusCode === 429 && errorText) {
    const lower = errorText.toLowerCase();
    if (lower.includes("extra usage") && lower.includes("long context")) {
      return "long_context_tier";
    }
  }

  // Provider content-policy / safety-filter block（确定性拒绝，不可重试）
  // ★ 2026-11-26：451 = Unavailable For Legal Reasons，定义上就是内容/法律性
  //   拒绝；与措辞表同源处理（此前缺席 → 落到 unknown/transient 反复重试）。
  if (statusCode === 451 || (errorText && isContentPolicyText(errorText))) {
    return "content_policy_blocked";
  }

  // 聚合器 provider-policy block（单一真相：PROVIDER_POLICY_BLOCKED_PATTERNS）。
  // ★ 2026-11-29：此前内联三条子串，与 error-classifier 的正则表并行维护 →
  //   第三张「双份表」漂移（"data policy not allowed" 两边判不一致）。
  if (errorText && isProviderPolicyText(errorText)) {
    return "provider_policy_blocked";
  }

  // Multimodal tool content unsupported（400 + 特定消息）
  if (statusCode === 400 && errorText) {
    const lower = errorText.toLowerCase();
    const MULTIMODAL_PATTERNS = [
      "text is not set",
      "tool message content must be a string",
      "tool content must be a string",
      "tool message must be a string",
      "expected string, got list",
      "expected string, got array",
      "tool_call.content must be string",
    ];
    if (MULTIMODAL_PATTERNS.some((p) => lower.includes(p))) {
      return "multimodal_tool_content_unsupported";
    }
  }

  // Invalid encrypted content（Responses API replay blob）
  if (errorText) {
    const lower = errorText.toLowerCase();
    if (
      lower.includes("invalid_encrypted_content") ||
      (lower.includes("encrypted content for item") && lower.includes("could not be verified"))
    ) {
      return "invalid_encrypted_content";
    }
  }

  // ── 2. HTTP status code classification ──

  if (statusCode === 429) return "rate_limit";
  // 401 = 凭证问题，但「本地文件权限错误」被上游包成 401 时不能判 auth
  // （否则会轮换/停用健康的 provider key）。R41：与 MESSAGE_RULES 的
  // isLocalFilesystemPermissionError 同口径，先排除本地 EACCES/EPERM/EROFS。
  if (statusCode === 401) {
    if (isLocalFilesystemPermissionError(errorText)) return "unclassified";
    // 与 error-classifier 同口径：包装进 401 的上游连接失败/限流/5xx 不判 auth
    return classifyWrapped401Reason(errorText) ?? "auth";
  }
  if (statusCode === 403) {
    // ── ★ v36 同类治本，对标 hermes `_status_403` ──
    // 403 有三种语义，此前一律判 auth（→ skip provider 300s + 「检查 API Key」）：
    //   ① 额度/账户墙（OpenRouter 月度上限、xAI 额度耗尽）→ billing；
    //   ② provider 前方的 WAF/CDN 挑战页 → upstream_blocked（凭证没到 provider，
    //      key 健康，应换人但不熔断、不给 key 指引）；
    //   ③ 其余（含裸 "forbidden"）→ auth。
    // 顺序与 hermes 一致：先墙、再 WAF、最后 auth。
    if (isAccountWallText(errorText)) return "billing";
    if (isUpstreamBlockedText(errorText)) return "upstream_blocked";
    return "auth";
  }
  // ★ R49（hermes 78fc1601b66 `_classify_402`）：402 上的 usage-limit +
  //   重置/退避信号是周期性配额（等待可恢复），不是永久计费墙。
  if (statusCode === 402) {
    return isTransientUsageLimit(errorText, responseContext?.body, responseContext?.headers)
      ? "rate_limit"
      : "billing";
  }
  if (statusCode === 404) {
    // 404 可能是 model_not_found 或 provider_policy_blocked（已在上面处理）。
    // 措辞表与 error-classifier 同源（MODEL_NOT_FOUND_PATTERNS）；404 本身
    // 即意味着该路由/模型在此 provider 上不存在，故无论措辞如何都归
    // model_not_found——绝不能落成可重试的 provider_error。
    return "model_not_found";
  }
  if (statusCode === 408) return "timeout";
  // ★ R41（hermes ee8a1cb534 / e0bd134b98 同族）：413 只说明「某个尺寸超了」，
  //   不说明超的是哪一种。三类措辞语义不同、恢复动作相反：
  //     - 限流措辞（Groq 413 TPM "Limit 6000 ... (TPM)"）→ rate_limit（退避）；
  //     - token 窗口措辞（"prompt is too long: N tokens" / "maximum context length"）
  //       → context_overflow（压缩对话）；
  //     - 其余（请求体字节上限）→ payload_too_large（缩附件/字节压缩）。
  //   旧实现一律 payload_too_large：限流时压完重试仍 413（白烧摘要），字节上限
  //   走 token 压缩也压不下来。分类单一真相见 classify413Reason()。
  if (statusCode === 413) {
    // R41：先看措辞（限流 / token 窗口），否则字节上限（= classify413Reason 的默认）。
    // 精化集合与 4xx 兜底同源（context_overflow / rate_limit / payload_too_large 都在内）。
    return firstMessageRule(errorText, CLIENT_ERROR_REFINEMENT_REASONS) ?? "payload_too_large";
  }
  // ★ 2026-11-29（F1/F3 归族）：422 默认 format（请求形态问题），但若错误文本
  //   明确是 rate_limit / context_overflow / billing / model_not_found 等可精化
  //   reason，应优先采用——否则 `422 + "rate limit"` 得到 reason=format（不可
  //   重试）却因 classifier 命中措辞而 retryable=true，reason 与行为自相矛盾。
  //   与下方 4xx 兜底的 CLIENT_ERROR_REFINEMENT_REASONS 同口径。
  if (statusCode === 422) {
    return firstMessageRule(errorText, CLIENT_ERROR_REFINEMENT_REASONS) ?? "format";
  }
  if (statusCode === 500 || statusCode === 502) return "server_error";
  if (statusCode === 503 || statusCode === 529) return "overloaded";
  if (statusCode === 504) return "timeout";

  // ── 3. Message pattern matching ──

  // ★ 2026-11-27（v35 同类治本，对标 hermes `_classify_400`）：
  //   hermes 的 400 处理先跑 `_IMAGE_TOOL_RULES` / `_400_TAIL_RULES`
  //   （overflow-as-5xx、policy、model_not_found、rate_limit、billing…），
  //   **最后**才 `return _V_FORMAT_ERROR`。此前本函数把通用 4xx 兜底放在
  //   措辞匹配之前 → `400 + "image exceeds 5 MB"` 被抹成 format_error，
  //   丢掉更精确的恢复路径（TC-035g 回归）。
  //   未单列的 4xx（400/405/415/431…）仍兜底 format_error：4xx 语义上就是
  //   「客户端请求形态有问题」，重发同一份请求体无意义。
  //
  //   精化只允许 hermes `_400_TAIL_RULES` + `_IMAGE_TOOL_RULES` 里那几种
  //   reason：`timeout` / `network` / `auth` / `overloaded` 的措辞出现在 4xx
  //   里多半是网关复述的噪声（例如 "upstream timeout, invalid request"），
  //   照单全收会把「必然再被拒的请求体」变成可重试 → 熔断风暴。
  if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) {
    // ★ 2026-12 R14（hermes `5a501e5eeb2` `_classify_400`）：400 上的**逐 provider
    //   无效-key 措辞**（xAI "Incorrect API key provided"、Google "API key not
    //   valid"、LiteLLM "No connected db"/"No api key passed in"）判 auth（轮换
    //   凭证 + 换人）——key 坏了换请求形态没有救，此前落 4xx 兜底 format_error：
    //   abort 且 key 原地不动。只限 400（hermes `_classify_image_tool_422` 同样
    //   不查 auth 措辞），不开放成全 4xx 泛化 auth 精化（v35 纪律：4xx 里泛化
    //   auth 措辞多为网关复述噪声）。与 classifier 侧 isAuth400Text 同表同源。
    if (statusCode === 400 && isAuth400Text(errorText)) return "auth";
    // ★ R49（hermes 78fc1601b66 `_tail_400`）：400 上的 usage-limit 墙若带
    //   重置/退避信号（message、结构化 body 字段或响应头），是周期性配额 →
    //   rate_limit（退避重试），不是 format_error（跳过 provider）。
    //   ★ R49 自查（F10，hermes `_classify_400` 顺序：校验错误 → usage-limit 拆分）：
    //   参数名写错（unknown_parameter 等）是确定性请求形态问题，带 Retry-After
    //   也不该退避——先判 format_error。
    if (isRequestValidationText(errorText)) return "format_error";
    if (isTransientUsageLimit(errorText, responseContext?.body, responseContext?.headers)) {
      return "rate_limit";
    }
    return firstMessageRule(errorText, CLIENT_ERROR_REFINEMENT_REASONS) ?? "format_error";
  }

  // ── 4. 无状态码：措辞优先，未命中则 unclassified（transient，保守重试） ──
  const messageReason = firstMessageRule(errorText);
  // ★ R49（hermes 78fc1601b66 `_by_message` 无状态码时同样 `_classify_402` 拆分）：
  //   SDK 把上游限额包成裸异常（无状态码）时，usage-limit 措辞 + 重置信号依旧是
  //   周期性配额 → rate_limit（退避等窗口），不是永久计费墙（billing 会 bench
  //   provider、报「检查余额」）。只在措辞表已判 billing 时精化：hermes 的拆分排在
  //   tail 规则之前，但 EvoClaw 表里 auth 在 billing 之前——抢在 auth 措辞前面会让
  //   classifier 侧（AUTH_PATTERNS 循环先命中）type=auth 与 reason=rate_limit 互相
  //   矛盾（F1 归族纪律），故收敛到 billing→rate_limit 单向精化。
  if (messageReason === "billing"
    && isTransientUsageLimit(errorText, responseContext?.body, responseContext?.headers)) {
    return "rate_limit";
  }
  if (!messageReason) return errorText ? "unclassified" : "unknown";
  return messageReason;
}

/**
 * 4xx 允许用措辞精化的 reason（hermes `_400_TAIL_RULES` + `_IMAGE_TOOL_RULES`）。
 * 其余 reason 一律落回 `format_error`。
 */
const CLIENT_ERROR_REFINEMENT_REASONS: ReadonlySet<FailoverReason> = new Set<FailoverReason>([
  "context_overflow",
  "image_too_large",
  "payload_too_large",
  "rate_limit",
  "billing",
  "model_not_found",
  // ★ 2026-12 R14：不开放 "auth"——4xx 里泛化 auth 措辞（"unauthorized" 等）多半是
  //   网关复述噪声（v35 纪律）。400 上的**逐 provider 无效-key 措辞**由下方
  //   resolveFailoverReason 的显式 400 分支（isAuth400Text，hermes `_400_AUTH_PATTERNS`）
  //   单独放行；无状态码路径经 MESSAGE_RULES 的 isAuth400Text 规则放行。
]);

/** 措辞规则：`[匹配器, reason]`；顺序即优先级（对齐 hermes `_MESSAGE_*_RULES`）。 */
type MessageRule = readonly [RegExp | ((lower: string) => boolean), FailoverReason];

/**
 * 上下文溢出措辞（输入已小写）。★ R41：
 *  - 限流/TPM 措辞（"Request too large on TPM: Limit 6000"）超的是速率配额，
 *    不是上下文窗口 → 不判溢出（压缩对限流窗口无效）；
 *  - `request_too_large` 是 Anthropic 的**字节**上限 code，只在同时点名 token 时算溢出。
 */
function isContextOverflowWording(lower: string): boolean {
  if (/\btpm\b|tokens?\s*(?:per minute|\/min)|\brpm\b|rate limit|too many requests/i.test(lower)) return false;
  return /context.length.exceeded|request_too_large(?=[\s\S]*\btokens?\b)|request_too_large.*(?:input|prompt|context)|input.exceeds.the.maximum.number.of.tokens|input.token.count.exceeds|input.is.too.long|maximum.context.length|too.many.tokens|\b(?:input|prompt|context|message)[\s\S]{0,20}\btoken.limit|\btoken.limit[\s\S]{0,20}\b(?:exceed|reach)|context.window|reduce.the.length|prompt.is.too.long|prompt.exceeds.max.length|max_model_len/.test(lower);
}

/**
 * 措辞表（hermes `_MESSAGE_HEAD_RULES` + `_MESSAGE_TAIL_RULES` + `_400_TAIL_RULES`）。
 *
 * 顺序即语义：上下文溢出 → 图片/请求体过大 → 限流 → 认证 → 计费 → 超时 →
 * 网络 → 过载 → 模型不存在 → 空响应。
 * `payload_too_large` 必须在 `rate_limit` 之前（hermes `_MESSAGE_HEAD_RULES` 同序）。
 */
const MESSAGE_RULES: readonly MessageRule[] = [
  // 上下文溢出（★ 2026-11-29 F1 归族：补齐 classifier 的
  //   CONTEXT_OVERFLOW_PATTERNS 措辞，使其成为超集——否则 classifier 判
  //   type=context_overflow、policy 却判 unclassified，reason 欠具体）
  // ★ R41：限流/TPM 措辞（Groq 413 "Request too large on TPM"）超的是速率配额，
  //   不是上下文窗口——函数规则在整表之前排除，避免压缩白跑（classifier 同口径）。
  [isContextOverflowWording, "context_overflow"],
  // ★ R23D（hermes 871072e10a4 同族，与 classifier CONTEXT_OVERFLOW_PATTERNS 同源）：
  //   溢出只命名在结构化 error.code（OpenAI context_length_exceeded /
  //   Consus/Mesh 网关 context_window_exceeded）而 message 被网关换成泛文案
  //   → 也判 context_overflow。只匹配 "code" 键值，避免散文误判
  [/"code"\s*:\s*["']?context_(?:length|window)_exceeded["']?/i, "context_overflow"],
  // ★ 2026-12 R14（hermes `5a501e5eeb2`）：逐 provider 输入溢出措辞（DeepInfra /
  //   HF TGI / DashScope / SiliconFlow）——与 classifier CONTEXT_OVERFLOW_PATTERNS
  //   同源；422 路由（TGI 校验错）经 4xx 泛化兜底也能拿到 context_overflow 而非 format。
  [isInputOverflowText, "context_overflow"],
  // 图片过大（hermes `_IMAGE_TOO_LARGE_PATTERNS`）
  [/image.exceeds|image.too.large|image_too_large|image.size.exceeds|image.dimensions.exceed/, "image_too_large"],
  // 请求体过大
  // ★ R23D（hermes 33c9cb3dc79 同族）：请求体字节数才算 payload cap——
  //   裸 "body exceeds N bytes" 也读 **response** 限制（"response: body exceeds …"
  //   走压缩改不了响应上限），必须点名请求体（OpenCode Go 的 "decoded body" /
  //   泛指 "request body"）才归 payload_too_large。
  //   词内分隔符容错（点/空格/下划线/连字符）——既有测试断言裸空格形态
  [/\brequest[.\s_-]*entity[.\s_-]*too[.\s_-]*large|\bpayload[.\s_-]*too[.\s_-]*large|\berror[.\s_-]*code[.\s_-]*:?413|\b(?:decoded|request) body exceeds \d+ bytes|request_too_large|request exceeds the maximum size/i, "payload_too_large"],
  // ★ R41（hermes ee8a1cb534 同族）：带 413 语义的 token/限流措辞。排在
  //   payload_too_large 之后：明确点名「字节/请求体」的文本仍走字节恢复；
  //   只点名 token 窗口的（"Maximum context length ... 413"）走压缩；
  //   只点名 TPM/限流的（"Request too large on TPM: Limit 6000"）走退避。
  [/maximum.context.length|\bprompt is too long\b|\bcontext (?:length|window) (?:is )?\d{4,}/, "context_overflow"],
  [/\btpm\b|tokens?\s*(?:per minute|\/min)|\brpm\b|too many requests/i, "rate_limit"],
  // hosted 400 字节上限（hermes ee8a1cb534：此前落 format_error 无恢复路径）
  [/message size[\s\S]{0,30}exceeds?\s*\d+(?:\.\d+)?\s*(?:bytes?|[kmg]i?b)\b|make sure your payload is below/i, "payload_too_large"],
  // 限流（★ 2026-11-29 F1 归族：补 quota.exceeded / please.wait / retry.after
  //   的宽松形态——classifier 早已把这些措辞判 rate_limit，本表缺席会让
  //   reason=unclassified 与 type=rate_limit 相反）
  [/rate.limit|too.many.requests|throttl|requests.too.frequent|resource.exhausted|try.again.in|please.retry.after|please.wait|retry.after|quota.exceeded/, "rate_limit"],
  // 认证（★ 补 authentication——classifier 的 AUTH_PATTERNS 有 /authentication/i，
  //   本表缺席会让 "authentication failed" 判 unclassified）
  // ★ 2026-12 R14：先走逐 provider 无效-key 表（hermes `_400_AUTH_PATTERNS`）——
  //   "API key not valid"/"No connected db" 等措辞被通用正则漏掉。
  [isAuth400Text, "auth"],
  [(text: string) => !isLocalFilesystemPermissionError(text) && /invalid.api.key|unauthorized|auth.failed|authentication|incorrect.api.key|not.authorized|access.denied|permission.denied|token.expired|token.revoked/.test(text), "auth"],
  // 计费（★ 补 free.trial / plan.limit——classifier 的 BILLING_PATTERNS 有对应项）
  [/billing|insufficient.quota|insufficient_quota|account.*balance|payment|credit|usage.limit|subscription|insufficient.credits|credits.exhausted|out.of.funds|balance.depleted|free.trial|plan.limit/, "billing"],
  // 超时
  [/timeout|timed.out|etimedout|socket.hang.up|deadline.exceeded/, "timeout"],
  // 网络
  [/econnreset|enetunreach|ehostunreach|enotfound|server.disconnected|peer.closed.connection|connection.reset.by.peer/, "network"],
  // 过载
  [/overloaded|service.unavailable|internal.server.error/, "overloaded"],
  // 模型不存在 / 路由已死（★ v34：与 MODEL_NOT_FOUND_PATTERNS 同源）。
  // 此前无状态码时这条缺席 → 同一文本 classifier 判 model_not_found（不可重试、
  // 跳过 provider），本函数却判 unclassified（可重试）——两条路径互相矛盾。
  [isModelNotFoundText, "model_not_found"],
  // 空响应
  [/empty.response|no.content|empty.body/, "empty_response"],
];

/**
 * 401 里包装的上游网关失败（凭证根本没被判失效）。
 * 对标 hermes `f661cf7f186` / `77a075a54ef`：
 *   - `401 authentication failed (status=503): upstream connect error ...`
 *   - `401 authentication failed (status=429): Too many concurrent requests`
 *   - 裸 401 带 `all connection attempts failed` / `upstream connect error` / `too many concurrent requests`
 * 这些是 auth edge 转发自己的上游故障，不能判 auth 去轮换/熔断健康 provider，
 * 也不能触发强制刷新（会白白作废一次性 refresh token）。
 * 但明确的凭证失效措辞（revoked / invalid api key / expired 等）仍保持 auth。
 */
const WRAPPED_UPSTREAM_STATUS_RE =
  /\b(?:authentication failed|failed to authenticate)\s*\(\s*(?:http\s+)?(?:status\s*[:=]\s*)?(429|5\d\d)\s*\)/i;
const CREDENTIAL_VERDICT_WORDS = [
  "revoked", "invalid api key", "invalid_api_key", "invalid token", "expired", "deactivated",
];
const CONNECT_REFUSAL_PATTERNS = [
  "all connection attempts failed", "connection refused", "connectionrefused", "econnrefused",
  "connection aborted", "connection reset by peer", "no route to host",
  "network is unreachable", "network unreachable", "upstream connect error",
];

/** 判断 401 是否为「上游故障/限流被包装进 401」，以及应归入哪个 reason。 */
export function classifyWrapped401Reason(text: string | undefined | null): FailoverReason | null {
  if (!text) return null;
  const lower = text.toLowerCase();
  if (CREDENTIAL_VERDICT_WORDS.some((w) => lower.includes(w))) return null;
  const wrapped = WRAPPED_UPSTREAM_STATUS_RE.exec(lower);
  if (wrapped) {
    const status = wrapped[1];
    if (status === "429") return "rate_limit";
    if (status === "503" || status === "529") return "overloaded";
    if (status === "504" || status === "522" || status === "524") return "timeout";
    return "server_error";
  }
  // 包装上游 5xx 里同时带连接措辞时，以包装的上游状态码为准（hermes _status_401 同序）
  const connectRefusal = CONNECT_REFUSAL_PATTERNS.some((p) => lower.includes(p));
  if (connectRefusal) return "timeout";
  if (lower.includes("too many concurrent requests")) return "overloaded";
  return null;
}

/**
 * 本地文件系统权限错误（EACCES/EPERM）误判 AUTH 防护：
 * `EACCES: permission denied, open '/x'` 里的 "permission denied" 是 OS errno
 * 文本，不是 provider 鉴权失败——判 auth 会把健康 provider 拉黑 5 分钟。
 */
export function isLocalFilesystemPermissionError(text: string | undefined | null): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return /\beacces\s*:|\beperm\s*:|\berofs\s*:/.test(lower)
    || /permission denied,?\s*(?:open|access|mkdir|unlink|stat|scandir|rename)/.test(lower)
    || /[\/\\][\w.-]+\/[\w./-]+.*eacces/.test(lower);
}

/**
 * 按 `MESSAGE_RULES` 顺序返回首个命中；`allowed` 给出时跳过集合外的 reason
 * 继续往下找（hermes `_first_match` 语义）。
 */
function firstMessageRule(
  errorText: string | undefined | null,
  allowed?: ReadonlySet<FailoverReason>,
): FailoverReason | null {
  if (!errorText) return null;
  const lower = errorText.toLowerCase();
  for (const [test, reason] of MESSAGE_RULES) {
    if (allowed && !allowed.has(reason)) continue;
    if (typeof test === "function" ? test(lower) : test.test(lower)) return reason;
  }
  return null;
}

// ── 413 分类单一真相（hermes ee8a1cb534 / e0bd134b98） ──

/**
 * 限流/配额措辞：Groq "Request too large on TPM: Limit 6000, Requested 36000"、
 * OpenAI "tokens per minute (TPM)"、"rate limit" 等。这类超限靠**等窗口过去**
 * 恢复（退避 + Retry-After），压缩请求体无效。
 *
 * 与 hermes 的差异：hermes 把 TPM 措辞并入 context_overflow；EvoClaw 归
 * rate_limit——退避阶梯会记录 CrossSessionRateGuard 并尊重 Retry-After，
 * 而压缩对限流窗口毫无作用（只会白烧一次摘要）。
 */
const RATE_QUOTA_413_RE =
  /\btpm\b|tokens?\s*(?:per minute|\/min)|\brpm\b|rate limit|too many requests|requests? per (?:minute|second)|quota/i;

/** token 窗口措辞：超的是模型上下文窗口 → 压缩对话可恢复。 */
const TOKEN_WINDOW_413_RE =
  /context (?:length|window|size)|maximum context|prompt is too long|input (?:is )?too long|reduce (?:the )?(?:length|context)|(?:input|request)[\s\S]{0,40}\btokens?\b[^\n]{0,20}(?:exceed|too long|too many)/i;

/** 字节上限措辞：请求体/消息字节数超限 → 缩附件/字节压缩。 */
const BYTE_CAP_413_RE =
  /\b\d[\d.,]*\s*(?:bytes?|[kmg]i?b)\b|message size|request (?:body|size|entity)|payload (?:is )?too large|request_too_large|request too large|body exceeds/i;

/**
 * 按措辞区分 413 的真实语义（单一真相：failover-policy 与 error-classifier 共用）。
 * 顺序：限流/配额 → token 窗口 → 字节上限 → 默认字节上限。
 */
export function classify413Reason(errorText: string | undefined | null): FailoverReason {
  const lower = (errorText ?? "").toLowerCase();
  if (RATE_QUOTA_413_RE.test(lower)) return "rate_limit";
  if (TOKEN_WINDOW_413_RE.test(lower)) return "context_overflow";
  return "payload_too_large";
}

/** 413 文本是否命中「字节上限」措辞（供 error-classifier 排除 token/TPM 措辞）。 */
export function is413ByteCapText(errorText: string | undefined | null): boolean {
  return BYTE_CAP_413_RE.test((errorText ?? "").toLowerCase());
}

// ── Cooldown Probe State ──────────────────────────────────

export interface CooldownProbeState {
  /** provider ID */
  providerId: string;
  /** 当前 probe 预算（剩余探测次数） */
  transientProbeBudget: number;
  /** 冷却开始时间 */
  cooldownStartedAt: number;
  /** 冷却持续时间 */
  cooldownDurationMs: number;
  /** 失败原因 */
  reason: FailoverReason;
}

/**
 * 判断是否应执行 cooldown 探测。
 *
 * 只有 transient 失败且 probe 预算 > 0 时才探测。
 */
export function shouldProbeCooldown(
  state: CooldownProbeState,
  now: number = Date.now(),
): boolean {
  // 冷却期未过半，不探测
  const elapsed = now - state.cooldownStartedAt;
  if (elapsed < state.cooldownDurationMs * 0.5) {
    return false;
  }

  // non-transient 失败不探测
  if (!shouldAllowCooldownProbeForReason(state.reason)) {
    return false;
  }

  // 预算耗尽不探测
  if (state.transientProbeBudget <= 0) {
    return false;
  }

  return true;
}

/**
 * 消耗一个 probe 预算（仅对 transient 失败）。
 */
export function consumeProbeBudget(
  state: CooldownProbeState,
  reason: FailoverReason,
): CooldownProbeState {
  if (shouldUseTransientCooldownProbeSlot(reason)) {
    return {
      ...state,
      transientProbeBudget: Math.max(0, state.transientProbeBudget - 1),
    };
  }
  // non-transient 失败保留预算
  return state;
}
