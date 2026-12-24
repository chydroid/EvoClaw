# 2026-12-23 全面审计（v0.93.5 之后）— Bug 取证台账 + 修复计划 + 验收记录

## 基线与范围
- 基线：`074413c` (v0.93.5)，`pnpm build` ✅ / `pnpm typecheck` ✅ / `pnpm test` ✅ 9719 passed / 14 skipped（563 文件）。
- 8 路并行深度审计（gateway+security / agent core+LLM / agent flow / infrastructure / skills+evolution+memory+scheduler / server tools+CLI / Web UI / core 原语 + 复核）。
- 纪律：每条候选独立读全调用链 + 调用方/被调方/单测 + 最小运行时探针；**仅 CONFIRMED 真 bug 修复**，PLAUSIBLE / 设计取舍 / 死码不擅改；v0.93.5 已修项（A1-A8/B1-B2/C1-C8/D1-D6/G1-G3）不重复上报。

---

## 一、CONFIRMED 缺陷台账（本轮新发现）

### P0 — 安全 / 数据完整性 / 阻断性

| ID | 级别 | 位置 | 根因 → 触发 → 错误行为 | 修法 | 状态 |
|---|---|---|---|---|---|
| S1 | critical | `packages/agent/src/llm-caller.ts:4928-4931, 5111-5114` | `nativeFetch(streamBody:true)` 在响应头到达即 resolve；`callLLMOnce` 立刻 `clearTimeout(timeoutId)` 并摘除 `externalAbortListener`，随后 `parseStreamingResponse` 无独立超时/abort 消费 body → provider 200 后挂起或用户 `abortSession` 时 `reader.read()` 永不 settle，`isSessionBusy` 永久 true | 把 timeout 与 external abort 监听保持到 `doCall` 结束（success/error 两出口统一清理） | ✅ 已修 + 回归 2 例 |
| S2 | critical | `packages/gateway/src/gateway-server.ts:393` + `protocol-adapter.ts:6882,6962,6990,7079` | `express.json()` 无 `verify`，全仓无人设置 `req.rawBody`；Feishu/Slack/WhatsApp 签名校验退回 `JSON.stringify(req.body)`，WeChat XML 退回 `String(req.body)` = `"[object Object]"` → 合法签名 webhook 因空白/键序/转义差异被静默丢弃（HTTP 200），微信 XML 回调全丢 | 挂载 `express.json({verify})` 捕获原始字节 + `express.text` 解析 XML；webhook 验签只在 rawBody 存在时进行（fail-closed） | ✅ 已修 |
| S3 | critical | `packages/agent/src/guardrails.ts:722-724` | `BUILTIN_OUTPUT_RULES` 的 `output-pii-{email,phone,ssn}` 为 `action:"sanitize"`，但输出层只调 `sanitizeOutputLeaks` 从不调 `sanitizePII`（输入层与工具参数层均调用）→ 命中 PII 规则却原样输出明文到用户 | `sanitizedOutput = sanitizePII(sanitizeOutputLeaks(output))` | ✅ 已修 + 回归 |
| S4 | critical | `packages/security/src/tool-policy-manager.ts:196-218` | D6 修了类别否决顺序，但 allowlist 分支缺 denylist 已有的 `category===null && hasRestriction → deny by default` 守卫；`getToolCategory` 对 `browser_exec`/`computer_use`/`apply_patch`/`git`/`delegate_task` 等返回 null → `{mode:"allowlist",tools:["*"],allowBrowser:false}` 放行未分类工具 | allowlist 分支补齐同款 `category===null` fail-closed 守卫 | ✅ 已修 + 回归 2 例 |
| S5 | critical | `packages/agent/src/human-approval.ts:648-665` | `timeoutAction:"allow"` 只设置 `pending.status="approved"` 并解析 blocking resolver；生产 HITL 走 `registerPendingApproval`（无 resolver），`approve()` 会加 5 分钟一次性信任规则而超时路径不会 → 自动放行形同虚设，模型重试永远重新触发审批 | 非 blocking 超时且 `autoAllow` 时补加一次性 `addTrustRule`（同 `approve()`） | ✅ 已修 + 回归 |
| S6 | critical | `packages/skills/src/skill-manager.ts:869-931` | `runInstallScriptsAndVerify` 在 4a/4b 产生 `pendingRequestId` 后不短路，继续执行 4c `openclaw.build` 与 Phase 5 → 未经批准执行 build shell 脚本或产生孤儿权限请求；且 `installSkill` 只用 `.find` 传播第一个 pending | 任一环节产生 pendingRequestId 立即短路返回；对全部 pending 步骤处理 | ✅ 已修 |
| S7 | critical | `packages/evolution/src/sandbox-executor.ts` / `packages/skills/src/skill-sandbox.ts` | v0.93.5 已修（本轮复核确认在位，不重复修） | — | 既有 |

### P1 — 功能正确性 / 可靠性

| ID | 级别 | 位置 | 根因 → 触发 → 错误行为 | 修法 | 状态 |
|---|---|---|---|---|---|
| F1 | important | `packages/agent/src/session-persistence.ts:619,628-639,698-724,845-879` | 压缩反膨胀守卫拒绝提交前，`before_compaction` hook / 长期记忆写入 / `lifecycleManager.compacted()` 已执行 → 未发生压缩却产生 COMPACTED 事件与记忆副作用 | 副作用后置到守卫通过之后（仅 commit 时触发） | ✅ 已修 + 回归 2 例 |
| F2 | important | `packages/agent/src/session-persistence.ts:1021-1030` | `compactConversationHistory` 返回 void，在 persist 失败 / anti-thrash / 反膨胀拒绝时静默返回；`maybeIdleCompact` 无条件 `recordCompaction` 并报「已压缩」→ 虚报成功且抬高后续 floor 抑制真压缩 | 返回 commit 布尔值，`maybeIdleCompact` 仅在真提交时记账并回报 | ✅ 已修 + 回归 |
| F3 | important | `packages/agent/src/copilot-router.ts:250-284` | `addRule/removeRule/updateUserProviders/updateModelCosts` 改配置不失效 60s 路由缓存（仅 health 更新失效）→ 保存 LLM 配置/切换模型后最长 60s 仍按旧 provider 路由 | 四个 mutator 调用 `clearCache()` | ✅ 已修 |
| F4 | important | `packages/agent/src/actor-system.ts:26-46` | `stop()` 将 id 加入 `stopped` 且永不移除；`spawn()` 不清理 → 同 id respawn 后 `processMessages` 立即返回，`ask()` 永久挂起 | `spawn()` 清理 `stopped`/`processing`/`inflightMessages` | ✅ 已修 |
| F5 | important | `packages/agent/src/agent-model-executor.ts:2269,2291` | `clearChatHistory`（`/reset`、`/restart`）绕过 B2 owner 检查直接删除/清空 `sessionAbortControllers` → 在途轮次无法 abort，且 `isSessionBusy` 假空闲 | 不清 live controller；在途时先 abort 或拒绝清理 | ✅ 已修 |
| F6 | important | `packages/agent/src/queue-manager.ts:400-450` | `markFailed` 两个分支都不调用 `persistQueue`（其余 6 个 mutator 均持久化）→ 崩溃重启后失败/重试计数丢失，终态失败复活、重试预算重置 | 两分支补 `persistQueue(item.sessionId)` | ✅ 已修 |
| F7 | important | `packages/agent/src/slash-commands.ts:494-511` + `chat-commands.ts:234-246` | `/compact` 只调 `buildSummary()` 写内存摘要链，从不替换 `conversationHistory` → 谎报「已压缩」，上下文与 token 毫无减少 | 走真实 `compactConversationHistory` 替换并持久化历史 | ✅ 已修 |
| F8 | important | `packages/agent/src/slash-commands.ts:1272` | `/learn 最近` 硬编码 `conversationHistory.get("default")`，而会话按真实 sessionId 存储 → 非 default 会话永远空历史 | 改为 `get(sessionId)` | ✅ 已修 |
| F9 | important | `packages/agent/src/error-classifier.ts:155-166` | `AUTH_PATTERNS` 裸 `/401/i`、`/403/i` 在 5xx/无状态码文本上把 healthy provider 判 AUTH 拉黑 5 分钟，与 `resolveFailoverReason` 的 transient 结论自相矛盾 | 移除裸数字码模式（状态码语义已由 `:484` 专门处理） | ✅ 已修 |
| F10 | important | `packages/skills/src/skill-manager.ts:975-1011` | `resumePendingInstall` 补发 `SKILL_INSTALLED` 但不写 `origin.json`（正常路径 `:773-787` 写）→ 审批路径装的技能缺完整性信任链、缺席 `lock.json` | 抽 `writeSkillOrigin()` helper，正常/续跑两路径共用 | ✅ 已修 |
| F11 | important | `packages/infrastructure/src/sandbox-manager.ts:316` | `!!(process.env.SANDBOX_SINGULARITY_IMAGE || true)` 恒真（同文件 ssh 已修同类 bug）→ 无 singularity 的机器仍上报 available:true，选用后创建会话必失败 | 改为调用 `new SingularitySandbox().isAvailable()` | ✅ 已修 |
| F12 | important | `packages/infrastructure/src/playwright-browser.ts:690-714` | `login()` 先 `newPage()`+登记 tabs+设 activeTabId 再做 `assertSafeUrl` → SSRF 拦截后留下僵尸标签页并劫持 activeTabId（C8 同族未覆盖该入口） | `assertSafeUrl` 前移到 `newPage()` 之前 | ✅ 已修 |
| F13 | important | `packages/infrastructure/src/code-kernel.ts:577-581` | `options.reset` 与 `kernel.dead()` 共用 `if (attached===0) teardown()` → 并发 cell 在途时显式 reset 跳过 teardown，旧 Python 进程组与 tmpDir 泄漏 | `options.reset` 一律 teardown，仅 `dead()` 保留 attached 守卫 | ✅ 已修 |
| F14 | important | `packages/infrastructure/src/logger.ts:282-292` | `log()` 脱敏 `data`/`error`/`stack` 但不脱敏 `message` → 含 Bearer/sk-*/JWT 的错误消息明文落盘、进 `/api/logs` | `message` 经 `redactValue`（受 `enableRedaction` 控制） | ✅ 已修 |
| F15 | important | `packages/infrastructure/src/daemon-manager.ts:493-540` | `installWindowsNSSM()` 8 次 `spawnSync` 全丢弃 status，非零退出不抛异常 → 安装失败仍返回 success:true | 显式检查 `status`/`error` 并带回 stderr | ✅ 已修 |
| F16 | important | `packages/infrastructure/src/source-updater.ts:287-291` | `writeIntent` 在 `lock.acquire` 之前、`clearIntent` 无条件删除 → 并发 apply 时意图标记串扰/被 predecessor 清除，崩溃取证失真 | `writeIntent` 移入锁内；`clearIntent` 校验 attemptId | ✅ 已修 |
| F17 | important | `apps/server/src/tools/shell-media-tools.ts:473-485` | `runPythonScriptAsync` 逐 chunk `data.toString()` 无 `StringDecoder`（同文件两处 R31/R32 已修）→ CJK/emoji 跨 chunk 截断变 U+FFFD，下游 `JSON.parse` 失败 | 每流 `StringDecoder("utf-8")` + `decoder.end()` | ✅ 已修 |
| F18 | important | `apps/cli/src/commands/gateway.ts:176-192` | `restart` 的 `-p` 带默认 `DEFAULT_PORT`，`opts.port ? ... : getPort()` 死分支 → 自定义端口启动后 restart 静默改回 27788 | 用 `getOptionValueSource` 判定显式 `-p`，否则沿用 `readPid()?.port ?? getPort()` | ✅ 已修 |
| F19 | important | `apps/cli/src/commands/update.ts:127-142` | `--json` apply 路径先打印横幅/状态、门控不满足时无 JSON 输出 → 脚本 `JSON.parse` 失败；`--force` 同时绕过 `--yes` 确认门，与「不静默安装」策略矛盾 | human 输出受 `!opts.json` 门控；确认门改为仅 `opts.yes` | ✅ 已修 |
| F20 | important | `apps/server/src/tools/web-tools.ts:476,603` | ExtractCache 读用原 `url`、写用 `redirectUrl`（opt-in `EVOCLAW_WEB_CACHE_ENABLED=1`）→ 重定向 URL 永不命中缓存 | get/set 同用请求 url 作为键 | ✅ 已修 |
| F21 | important | `packages/web-ui/src/ApprovalCenterPage.tsx:115-123` | 5 个 fetch 中 4 个不检查 `res.ok`，503 `{error:...}` 被当成 `[{error:...}]` 送入 setPending → 幽灵审批卡、`NaNm NaNs` 倒计时、向 `/approvals/undefined/approve` POST | 全部检查 `res.ok` + `Array.isArray` 校验 | ✅ 已修 |
| F22 | important | `packages/core/src/concurrency.ts:133-144` | `Semaphore.setMaxConcurrency` 缩容时 `available=max(0, available+diff)`，但已发 permit 不回收 → 3→1 后仍有 3 个并发持有者（抽象层不变量破坏；当前无生产缩容调用） | 记录超发数、在后续 release 中抵扣至上限 | ✅ 已修（在线探针验证） |
| F23 | important | `packages/infrastructure/src/sandbox-backend.ts:138-145` | `executeScript` 在 `validatePolicy` 之前向 workdir 写临时脚本 → 限制性策略下既越界写盘又必然拒绝脚本自身路径 | 先校验；脚本落在允许目录内（当前生产 `execute_code` 显式允许文件系统，故触发面受限） | ✅ 已修 |

### P2 — 体验 / 观测 / 低危

| ID | 位置 | 问题与修法 | 状态 |
|---|---|---|---|
| M1 | `packages/web-ui/src/i18n.ts` | 6 个无 fallback 的 t() key 在 zh/en 字典均缺失，页面直接显示裸 key；补双语词条 | ✅ 已修（2708/2708 奇偶校验） |
| M2 | `packages/web-ui/src/ApprovalCenterPage.tsx:169-224` | 错误 toast 丢弃服务端 `error` 细节；保存配置忽略服务端归一化返回的 config；改用 `apiErrorFromResponse` 并回填 response.config | ✅ 已修 |
| M3 | `packages/web-ui/src/App.tsx:578-592,680-684` | 错误 WEB_UI_TOKEN 登录无任何提示；补 authError 状态展示 | ✅ 已修 |
| M4 | `packages/web-ui/src/WebChatPage.tsx:2562` | 首次上传 `setTimeout(tick,100)` 未进 `timersRef`，卸载后仍触发 setState；纳入追踪 | ✅ 已修 |
| M5 | `packages/web-ui/src/WebChatPage.tsx:2109-2118` | `setMessageQueue` updater 内做 fetch/setTimeout 副作用，StrictMode 下可能重复派发队列消息；移出 updater | ✅ 已修 |
| M6 | `packages/scheduler/src/schedule-manager.ts:958-975` | `bookMissed` 无条件写 `(capped)`；按 `missed.capped` 条件输出 | ✅ 已修 |
| M7 | `packages/memory/src/layered/recall-budget.ts:87-114` | 二阶段 total-budget 截断分支 `break` 跳过 `truncatedCount++`；补计数 | ✅ 已修 |

---

## 二、明确排除（非 bug / 已有设计 / 无生产触发）
- `packages/core/src/config-rpc.ts` 的 `configRpcWatchers` 订阅端点只登记不派发：无生产 watch 消费者（WebUI api-client 暴露但未调用），属死码未接线而非确认 bug。
- `ActorSystem` 无生产 spawn/ask 调用方，但属公开 API 确定性挂起，按真实缺陷修（F4）。
- `Semaphore.setMaxConcurrency` 无生产缩容调用，但公开原语不变量破坏，修（F22）。
- `PermissionManager` 5 分钟审批缓存不按 user/tenant 隔离、`RBACManager.checkAccess` 忽略 `ApiKeyInfo.permissions`：单租户设计，无多租户 HTTP 生产接线。
- `gateway-server.ts` 中 `/api/mcp` 与 `/api/mcp/stream` 不查 per-agent ToolPolicy：均需 gateway 鉴权，无越权触发。
- `playwright-browser.ts` `ssrfProtection` 未注入时的默认行为（C9）：调用方均注入，改 fail-closed 影响合法本地调试。
- `evolution-evaluator.ts` 空描述候选满分、`FallbackEmbeddingProvider` / `RAGPipeline` / `PluginHost`：无生产生产者/实例化。
- `quick-reply.ts` `tryAstronomyReply`/`tryUtilityReply` 未过 eligibility 门：无高置信真实指令劫持。
- `weibo.ts` / `email.ts` 等低置信候选：未证实生产触发。

---

## 三、修复计划与执行顺序
1. **P0 安全/阻断**（S1–S6）：流式超时与取消、webhook 原始字节验签、输出 PII 脱敏、未分类工具策略 fail-closed、HITL 超时信任规则、技能审批短路。每条配最小回归测试。
2. **P1 核心可靠性**（F1–F21）：压缩副作用/回报、路由缓存、ActorSystem、abort 清理、队列持久化、斜杠命令、错误分类、技能 origin、infrastructure 6 项、CLI/web 工具、WebUI 审批 503。逐条配测试。
3. **P2 打磨**（M1–M7）：i18n、错误展示、定时器与 StrictMode、missed capped、truncatedCount。
4. **验证**：`pnpm build → pnpm typecheck → pnpm test`，改动文件 `npx eslint` 0 errors；修复自身引入的任何回归。
5. **发布**：CHANGELOG 新增 `## [0.93.6] - <UTC日期>`（含中文正则关键词）→ `release-prepare` → commit → annotated tag → push main + tag。

---

## 四、实施与验收结果

- **实施**：P0 S1–S6、P1 F1–F23、P2 M1–M7 共 36 项已全部修复；仅第 2 节排除项与 S7（v0.93.5 已修）未动。
- **回归新增**：`packages/agent/src/audit-20261223-regressions.test.ts`（6 例：S1 流式 body 挂起超时/外部 abort、S3 PII 脱敏、S4 未分类工具 fail-closed 正反、S5 HITL 超时一次性信任规则）+ `session-persistence-r15.test.ts` F1/F2 反膨胀拒绝与正常提交（2 例）+ `session-persistence-r11.test.ts` 提交返回值断言校正。
- **修复自身引入的回归（已全部清零）**：
  1. `compactConversationHistory` 改返回 `Promise<boolean>` 后，`session-persistence-r11.test.ts` 旧断言 `toBeUndefined()` 校正为 `toBe(true)`；
  2. `web-tools.ts` ExtractCache `.set()` 多写 `url` 字段触发 TS2353，移除；
  3. M5 把副作用移出 `setMessageQueue` updater 时破坏了 U4 源码契约断言 `if (aborted) return [];`，恢复该惯用法并改以 `if (!aborted) { ... }` 避免 `no-unsafe-finally` 新增 lint error。
- **最终验证**：`pnpm build → pnpm typecheck → pnpm test` 全绿，**9727 passed / 14 skipped（564 文件通过，1 文件跳过，共 565）**，0 失败；改动文件 `npx eslint` 0 errors（4 个既有 error、88 个既有 warning 均已用 `git show HEAD:<file>` 核对为基线存量，无新增）。
- **在线探针**：`Semaphore` 3→1 缩容超发 permit 回收；i18n zh/en 2708/2708 奇偶一致、0 无 fallback 缺失；S1 挂起 server 200ms 超时分类为 `timeout`（retryable）而非 `abort`。
- **发布**：CHANGELOG `## [0.93.6] - 2026-12-24`，`release-prepare --dry-run` 通过。
