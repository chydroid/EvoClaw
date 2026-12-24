# 2026-12-24 全面审计（v0.93.6 之后）— Bug 取证台账 + 修复计划 + 验收记录

## 基线与范围
- 基线：`eade82e` (v0.93.6)，`pnpm build` ✅ / `pnpm typecheck` ✅ / `pnpm test` ✅ 9727 passed / 14 skipped（564 文件通过，1 文件跳过，共 565）。
- 8 路并行深度审计（gateway+security / agent LLM+工具 / agent 会话+编排 / infrastructure / skills+evolution+memory+scheduler / core+claude-code-tools / server tools+CLI / Web UI），外加主审的仓库根脚本与发布流水线（scripts/、.github/、Dockerfile）。
- 纪律：每条候选独立读全调用链 + 调用方/被调方/单测 + 最小运行时探针；**仅 CONFIRMED 真 bug 修复**，PLAUSIBLE / 设计取舍 / 死码不擅改；v0.93.5–v0.93.6 已修项不重复上报（见 `scratch-audit-20261223*.md`）。

---

## 一、CONFIRMED 缺陷台账

### P0 — 安全 / 数据完整性 / 阻断性

| ID | 级别 | 位置 | 根因 → 触发 → 错误行为 | 修法 | 状态 |
|---|---|---|---|---|---|
| T1 | critical | `scripts/vitest-runner.mjs:163` | `process.exit(vitest ? 0 : 1)` 恒为 0：`startVitest` 在任何结果下都返回 ctx 对象（仅未安装依赖时才 undefined），测试失败只置 `process.exitCode = 1`，被 `process.exit(0)` 覆盖 → 本地/CI 失败测试全部以退出码 0 通过 | 继承 `process.exitCode`，undefined 时才按 ctx 存在性判定 | ✅ 已修 + 回归 |

### P1 — 功能正确性 / 可靠性

| ID | 位置 | 根因 → 触发 → 错误行为 | 修法 | 状态 |
|---|---|---|---|---|
| Q1 | `agent-model-executor.ts:2702,2743` / `slash-commands.ts:488-531` / `session-persistence.ts:846` / `session-manager.ts:509` | `chatInner` 每轮先 `reloadSessionHistory` 用磁盘 transcript 覆盖内存历史，再派发 slash 命令；`/compact` 提交只 `conversationHistory.set`，`/reset`/`/clear` 只删内存 Map，都从不回写 transcript；`rewriteTranscript` 生产零调用 → 压缩效果在下一轮被全量回滚，`/reset` 后旧上下文原样复活 | 压缩提交成功后 `rewriteTranscript`（压缩后历史）；`/reset` 清空 transcript；`persistEarlyReturn` 时 `/reset` 不再把旧内容拼回 | ✅ 已修 + 回归 |
| Q2 | `queue-manager.ts:373-397,895-902,592-621` / `protocol-adapter.ts:6462` | `markDone` 只置 `done` 不摘除 → 累计 10 条完成后 `POST /api/queue/enqueue` 永久 429；`persistQueue` 空队列直接 return、`clearLane` 从不持久化 → 删空/清车道后重启复活 | `markDone` 摘除并持久化；`persistQueue` 空队列删除文件；`clearLane` 对受影响会话持久化 | ✅ 已修 + 回归 |
| Q3 | `compaction-manager.ts:199-211,246-345` / `session-persistence.ts:547,1000` | 反抖计数/摘要失败冷却为实例级全局字段，服务端全会话共享一个实例 → 任一会话摘要失败（`no_provider` 冷却 10 分钟）或两次低效压缩即全局封锁所有会话的压缩 | 冷却/反抖改为按 sessionId 的 Map（带上限清理），三方法接收 sessionId | ✅ 已修 + 回归 |
| Q4 | `agent-model-executor.ts:5376-5403,5280-5287` / `durable-task-runner.ts:164-172,233-247` | `/resume <id>` 不校验任务归属与终态，可跨会话拉起他人任务；`markRunning` 把 completed/cancelled 改回 running；`/cancel-task` 不中止在飞 LLM/工具；executor 续跑绕过 `activeResume` 单飞 → 双路径并发互相 abort | `/resume` 校验归属+终态+在飞；`markRunning` 守卫终态；`/cancel-task` 调用 `abortSession`；executor 续跑复用 `durableRunner.resume` 单飞 | ✅ 已修 + 回归 |
| Q5 | `session-manager.ts:129,539,556` / `456-489` / `739-747` | 写锁按 `sessionId` 索引但存储按 `agentId/sessionId` 隔离 → 跨 agent 同名会话互锁并 `sleepSync` 自旋阻塞事件循环；锁获取失败时 `appendTurn` 静默丢弃数据且不计数 | 锁键与文件名含 `agentId`；`appendTurn` 锁失败抛错（调用方已 try/catch） | ✅ 已修 + 回归 |

### P2 — 体验 / 观测 / 低危

| ID | 位置 | 问题与修法 | 状态 |
|---|---|---|---|
| Q6 | `queue-manager.ts:499-525` / `protocol-adapter.ts:6628` | `clearQueue` 未 `validateSessionId` 即拼路径 `unlinkSync`，认证用户经 `POST /api/queue/clear` 提交 `../x` 可删任意 `.json`；入口补校验 | ✅ 已修 + 回归 |
| Q7 | `session-persistence.ts:653` / `compaction-manager.ts:392,474-485` | 反膨胀守卫拒绝提交前 `buildSummary` 已 push 内存压缩链并写盘 → 未发生的压缩留下幽灵记录；改为事务路径不落链/盘，提交成功后再登记 | ✅ 已修 + 回归 |
| Q8 | `session-archive.ts:146-184` | 归档游标按「成功写入条数」推进，区间内空内容轮被跳过却不推进下标 → 下一轮重复写长期记忆；改按下标推进 | ✅ 已修 + 回归 |
| Q9 | `human-approval.ts:560-599,728-756` | 一次性 `trustRules` 过期后从不清理（内存/磁盘/`isTrusted` 线性扫描无界膨胀）；周期清理 + `loadState` 过滤过期 | ✅ 已修 + 回归 |
| Q10 | `slash-commands.ts:1419-1472` / `blueprint-catalog.ts:79-271` / `apps/server/src/index.ts:1099-1121` | `/blueprint` 未创建任何任务却回复「已创建」；`scheduleTemplate` 自带 `0` 分钟位又被 `fillBlueprint` 填 `HH MM` → 6/7 段非法 cron；引号含空格参数被空白切分拆坏 | 接线 `scheduleManager.createTask` 真创建；模板统一 5 段；参数按引号正则解析 | ✅ 已修 + 回归 |
| Q11 | `dag-executor.ts:401-439` | 声明 `node.skill` 但 `skillManager` 服务缺失时落默认桩，节点标 `completed`/`success:true`（假成功级联）；缺失时抛错进入失败路径 | ✅ 已修 + 回归 |

（其余条目待其余审计流回报后补）

---

## 二、明确排除（非 bug / 已有设计 / 无生产触发）

（待填）

---

## 三、修复计划与执行顺序

（待填）

---

## 四、实施与验收结果

（待填）

## 审计流 C：packages/infrastructure（2026-12-24 回报，待逐条复核）

P0-1 CrossProcessLock 0 字节锁窗口被当损坏锁 unlink（filesystem-manager.ts:128/210-218）
P0-2 pollWait unref 致仅等锁进程静默 exit 0（filesystem-manager.ts:104-110）
P0-3 validatePath 父目录不存在即放行 → workspace symlink + 多级新目录逃逸（filesystem-manager.ts:607-620；file-tools.ts:31-68；browser-tools.ts:13）
P1-1 BrowserController 全局 cookie 罐无域名隔离 → 跨站泄漏（browser-controller.ts:46/76-80/215-218/261-267）
P1-2 cloud/ssh executeScript 解释器参数错（node -c 只查语法；python -e 非法）（cloud-sandboxes.ts:130/239/346/451；ssh-sandbox.ts:260-270）
P1-3 LocalSandboxBackend.runSpawn 仅 close 结算，孙进程持管道→超时后永久挂起（sandbox-backend.ts:356-367）
P1-4 appendOutput 截断差一（sandbox-backend.ts:272-285）
P1-5 executeScript /\brequire\s*\(/ 粗判 CJS（sandbox-backend.ts:141-146）
P1-6 SandboxManager.executeScript 无状态门禁/无 try-catch/丢 maxOutputBytes（sandbox-manager.ts:220-278）
P1-7 ProcessManager.kill 不杀进程组（process-manager.ts:150-177）
P1-8 ProcessRegistry 后台 shell 逐 chunk toString（shell-media-tools.ts:1022-1023）
P1-9 CodeKernel 帧读取逐 chunk toString（code-kernel.ts:321-329）
P1-10 RotatingFileAppender.close 丢 pendingBuffer / 滚动回调 close 后重开（rotating-file-appender.ts:253-262/176）
P1-11 takeNotificationsForSession 不 markConsumed → finished 会话永不 prune（process-registry.ts:675-688/828-831/806-819）
P2-1 Logger 循环引用爆栈（logger.ts:391-458）
P2-2 SENSITIVE_KEYS 大小写变体漏脱敏（logger.ts:50-69/396-398）
P2-3 scrapling f-string —— 子代理自行撤销（非 bug）
P2-4 ProcessManager chunk toString CJK 损坏（process-manager.ts:104/114）
P2-5 restoreFromCheckpoint 丢 finishedAt（process-registry.ts:926-979/811）
P2-6 FilesystemCheckpoint.rollback utf-8 读回二进制损坏（filesystem-checkpoint.ts:503-539）
P2-7 SSHSandbox.runSSH chunk toString（ssh-sandbox.ts:338-354）
P2-8 Singularity 无条件传不存在 --writable-overlay（cloud-sandboxes.ts:74-77/116-121）
P2-9 MessageQueue 每消息一 timer（无生产接线）
P2-10 DaemonManager systemd ProtectHome/ExecStart 转义（无生产调用）

## 审计流 D：core + claude-code-tools（2026-12-24 回报，待逐条复核）

P0-1 ConfigWatcher 强制默认 CONFIG_SCHEMA(strict) 校验 → 含 server/other 键的 config.json 热重载 100% 拒绝并 markDegraded（config-schema.ts:238/369/545；config.ts:615-633）
P1-1 LLMDispatcher.callLLMDirect anthropic 拼 /v1/chat/completions 发 Messages 体 → 404（llm-dispatcher.ts:570）
P1-2 ConfigManager.loadFromFile/applyReloadedConfig 从 defaultConfig 重建 → 抹掉 loadFromEnv 的 env 覆盖（jwtSecret 回退 dev secret、port 回退 27788）（config.ts:595/694）
P1-3 callLLMDirect 拿到响应头即 clearTimeout，body 读取无超时永久挂起（llm-dispatcher.ts:616-629）
P1-4 config-rpc 读取端点不掩码 jwtSecret 等敏感键（config.ts:259-307 getValueAt/list/batchGet）
P2-1 Semaphore 扩容分支清零 excessPermits → 超发复活（concurrency.ts:141-162）
P2-2 PluginManager init 失败残留占名 / unregister 不回收 ctx.registerTool 工具 / shutdown 无超时（plugin-system.ts:460-582）
P2-3 LastKnownGoodConfig 快照含明文 jwtSecret 且 0644（config.ts:365-374；config-lkg.ts:88-107）
未证实候选：withLock 30s 后 fn 继续执行；callLLM 回退 execute 签名错配；get_task_result 失败任务外层 status=completed；ServiceRegistry startAll/stopAll startOrder 不对称

## 审计流 E：apps/server tools+routes、apps/cli、apps/mcp-server（2026-12-24 回报，待逐条复核）

P0-1 mcp-server 编译产物 ESM 里用 __dirname → 启动即崩（apps/mcp-server/src/index.ts:22-23）
P0-2 execute_code 程序化路径 >64KB 结果行被 pipe 64KiB 切开后两侧丢弃（shell-media-tools.ts:1905-1909/1704-1716）
P1-3 todo_list 会话键恒 "web-ui"（index.ts:2640；todo-tools.ts:98）
P1-4 switchTo("") 静默成功切到 cwd（workspace-manager.ts:92-95）
P1-5 MCP 工具 {error} 结果未置 isError（gateway-server.ts:1310-1316；mcp-protocol-handler.ts:188-223；mcp-server/index.ts:298-303）
P1-6 CLI SSE 连接失败 status Promise 永不 settle（cli/utils/sse.ts:60-78；chat-stream.ts:228）
P1-7 CLI --no-color 无效（commander 生成 opts.color===false）（cli/index.ts:29）
P1-8 apiRequest 绝对 URL 覆盖 base → 令牌外泄（cli/utils/api.ts:125）
P1-9 CLI models/config set|unset 契约错位静默无效（commands/models.ts:99-112；configure.ts；PUT /api/config/llm 只处理 providers）
P1-10 CLI models list 对 providers 迭代 p.models 必崩（commands/models.ts:42-55）
P1-11 approvals allowlist remove 恒成功；list 字段错位（commands/approvals.ts:161-176,55-62）
P1-12 browser_act(fill) submitAfter 绕过 browser_submit_form 审批（playwright-browser.ts:459-461；browser-tools.ts:641-663）
P1-13 CLI /api/chat 默认 10s 超时（api.ts:98,136；infer.ts:53；acp.ts:67）
P2-14..31（library getConfig、sessions/transcripts 层级、忽略 status、tasks list、TUI /q、cron add、pairing、secrets 重复键、webhooks url、路由遮蔽、mcp-external DELETE、oauth 回调泄漏、mcp cancel、mergeSummary、paste 正则、frontmatter、Tab 补全、execute_code 审计日志、web_fetch 3xx）

## 审计流 F：gateway + security（2026-12-24 回报，待逐条复核）

P0-1 ChannelManager 入站安全链（dmPolicy/黑名单/去重/防循环/message_received 钩子）整体绕过：setMessageHandler/attachAdapter 直挂业务 handler（channel-manager.ts:316-318/366-371/374/410）
P0-2 /ws 回环免鉴权 + 无 Origin 校验（CSWSH）（gateway-server.ts:131-135；ws-server-transport.ts:24；ws-protocol.ts:328-331）
P0-3 Matrix /sync 非 2xx 无退避热循环饿死事件循环（channels/matrix.ts:255-273）
P1-1 Canvas readFile projectId 穿越（canvas-host.ts:147-158）
P1-2 publicExactPaths 泄露 /api/bootstrap /api/status（auth-provider.ts:56-71）
P1-3 Discord 重连失败一次即永久停摆（channels/discord.ts:316-324）
P1-4 Webhook URL 黑名单绕过（localhost. / ::7f00:1）（webhook-manager.ts:669-738）
P1-5 applyChannels 不停旧适配器 / enabled:false 不停 bot（protocol-adapter.ts:1512-1626）
P1-6 飞书 webhook 不校验 verificationToken + create_time*1000（channels/feishu.ts:446-471/564）
P1-7 微信 XML CDATA 正则缺 s 标志跨行丢正文（channels/wechat.ts:413-435）
P1-8 WeCom JSON 回调按 XML 字段解析（channels/wechat.ts:222-257）
P1-9 Telegram allowedChats 空集 = 全放行（channels/telegram.ts:118/417-436）
P1-10 shell heredoc/herestring 载体逃逸硬线（security/shell-command-risk.ts:158-160/278-310）
P1-11 rm 多操作数只查第一个 + ${HOME} 未展开（security/command-guard.ts:926-980）
P1-12 redactSensitiveText 私钥只遮头行 / JWT 被 generic_api_key 截断（security/redact.ts:95/99/148-153）
P1-13 SSRF checkURL 不钉 IP（DNS rebinding TOCTOU）（security/ssrf-protection.ts:323-364；web-tools.ts:370-382）
P1-14 MCP outputSchema 校验失败降级重发 tools/call → 写工具双执行（mcp-client-transport.ts:535-548）
P1-15 MCP 重放把缓存里找不到的工具当只读（mcp-client-transport.ts:460-463/509-516）
P2-1..12（dreaming 路由遮蔽 / 文件下载硬编码 workspace / models/test cancel 后 text / WS 广播未鉴权 / MCP connectServer 泄漏 / Slack 双重重连 / Matrix stop logout / 微博记账顺序 / OAuth getToken 无锁 / 微信默认加白名单 / Stripe $1 / 渠道杂项）

### 流 F 复核结论（独立子代理，源码+dist 探针）
确认修复：F-1(入站链绕过 P0) / F-5(/api/bootstrap /api/status 泄露) / F-8(applyChannels 不停旧适配器) / F-10(微信 CDATA 跨行) / F-11(WeCom JSON 字段) / F-13(heredoc/herestring 逃逸硬线) / F-14(rm 多操作数+${HOME}) / F-15(redactor 私钥/JWT) / F-16(SSRF 不钉 IP 架构) / F-17(MCP outputSchema 重放+只读 fail-open)
部分确认：F-7(webhook localhost. 尾点+无 DNS 解析)；F-4(canvas projectId 需认证) 低危；F-5b(dreaming 路由遮蔽仅无 MemoryHub 时)
排除（非 bug）：F-2(WS 回环，浏览器无法伪造 TCP 源) / F-3(Matrix 已有 5s 退避) / F-6(Discord close 必触发重连) / F-9-令牌(飞书 create_time 正确) / F-12(Telegram 空白名单=开放模式设计) / F-18(dreaming 有 MemoryHub 时形状正确)

## 流 F 修复落地状态（2026-12-24 下半程）

- F-1 入站安全链绕过：channel-manager.ts `inboundHandler` 统一走 `handleIncomingMessage`（+ 回归）
- F-5 `/api/status` `/api/bootstrap` 移出 publicExactPaths
- F-7 webhook SSRF：主机名尾点归一 + 元数据主机名/本地后缀（与 @evoclaw/security 同口径）
  + 投递前域名解析校验（可注入 hostValidator，默认 SSRFProtection fail-closed）
  + 每一跳重定向同样解析校验；安全阻断记入投递历史（不重试）
  + 顺带修 `isMetadataEndpoint` 大小写无关 + 剥离尾点（安全包共享 helper）
  测试：webhook-manager 138 通过（含 5 条 F-7 回归）；webhook-ssrf-default.test.ts 5 条（mock node:dns）
- F-8 applyChannels async + 先停旧适配器 + enabled:false 真停
- F-10 微信 CDATA 正则 `[\s\S]`
- F-11 WeCom JSON 回调：`parseWeComCallback`（msgtype/text.content/from.userid/chatid/chattype）+ 兼容 XML 字段；wechat-xml.test.ts 7 通过
- F-13 heredoc/herestring 硬线逃逸：`shellExecutedHeredocBodies` + 组合文本喂硬线
- F-14 rm 多操作数（`targets[]`）+ `${HOME}` 归一 + 系统目录 critical 规则
  （顺带 `scheduler-shell-safety.ts` 的 `isSchedulerRmBlocked` 同改：扫描全部 `inv.targets`，此前只看首个 → `rm -rf ./x /` 漏判）
- F-15 redactor：私钥整块（BEGIN→END，priority 1000）、JWT 优先于 generic_api_key、minLength 27；redact.test.ts 39 通过
- F-17 MCP 重放：`isSafeToReplayTool` 白名单（显式 readOnlyHint===true 且非 destructive/幂等否定）；
  outputSchema 降级仅只读工具重取，写工具 at-most-once 抛原错；mcp-client-transport 21 通过
- F-16 SSRF 连接钉 IP（架构级，需自定义 undici Agent）：**缓做**——投递路径已双检（注册字面 + 投递解析），
  残余 TOCTOU 窗口属公共 DNS 正常行为；记入「缓做/候选」

未修复（复核为架构级或低危，记入候选）：
- F-16 SSRF DNS 重绑定 TOCTOU（浏览器工具）——需 per-request dispatcher 钉 IP，改动面大
- F-4 Canvas projectId 穿越——路由需认证，低危
- F-5b dreaming 路由遮蔽——仅 MemoryHub 未注册时可达

## 审计流 G：agent LLM 调用 + 工具执行链路（2026-12-24 回报，待逐条复核）

P0：无。子代理自带 dist 探针（本地 HTTP 服务），以下待我复核后决定修/不修。

P1-1 流式非 2xx 错误体丢失：nativeFetch !ok 只缓冲不进 body stream → callLLMOnce 读 body 得空串
     → 400 上下文超长不去压缩而拉黑 provider；429 计费措辞/Retry-After 全不可见（生产所有流式请求）
P1-2 取消/外部 abort 在 SSE body 阶段被当 provider 故障：recordProviderFailure + 部分流恢复返回含半截 tool_calls → 取消后仍派发
P1-3 幂等缓存（file_write/file_delete）跨会话/跨工作区跳过写入 + 失败结果也缓存 5 分钟
P1-4 结果缓存按工具名豁免活状态：git/email/skill_manage/scheduler/todo_list/memory 读 5 分钟陈旧结果
P1-5 流式 tool_call 聚合：缺 index 并成一个（参数 JSON 拼坏）；缺 id 同循环内重复 → sanitizer 折叠丢结果
P1-6 PARALLEL_SAFE_TOOLS 含 skill_manage/memory（有副作用）；retryAsync 默认重试 browser_act/skill_manage
P1-7 error-classifier 措辞表（裸 402/413/429/malformed）先于状态码分支 → 5xx 判 billing/payload/model_not_found
P1-8 models 级联被按 provider.id 键控的 skip list 击穿（备用模型 5 分钟不再试）
P2-1..16（恢复器单例跨会话串用 / 看门狗只断行循环 / Anthropic stop_reason 丢弃 / Retry-After 头丢弃+正则不一致 /
        参数校验 type 强制 / 路径穿越单跳 ../ 绕过 / stub 哈希只前 4096 / OUTPUT_CAP 弹未知错误 /
        stripProviderToolMarkup 空白折叠 / ToolResultCache 键碰撞 / span 早退不 endSpan / 压缩截断标志丢失 /
        deadline 32 位溢出 / copilot-router 四处 / CredentialPool 随机 id / executor trace 泄漏）

复核计划：优先 P1-1 / P1-3 / P1-4 / P1-5 / P1-7 / P1-8（高影响、可验证），逐条读源码闭环；
其余进候选清单（缓做，写理由）。

### 流 G 复核/落地状态（2026-12-24）
确认并修复（各带失败先行回归，均验「去掉修复则红」）：
- P1-1 流式非 2xx 错误体丢失：nativeFetch 非 ok 也 enqueue 进 body stream → 400 上下文超长判 context_overflow、429 计费措辞可见（llm-caller.test）
- P1-2 取消被当 provider 故障：abortSignal 已触发时 body 读错不记账、不做部分恢复（不派发半截工具）
- P1-3 幂等缓存：键加 sessionId+workspace，仅成功入库（llm-caller-idempotency.test）
- P1-5 流式 tool_call 聚合：缺 index 不并、缺 id 唯一化、Anthropic input_json_delta 归并最近块；非流式补 id
- P1-7 5xx 路由先于 4xx 措辞/裸数字表（extract classify5xx + 提前路由 + 5xx 壳内 context_overflow）
- P1-8 models 级联：skip 键改 provider::model（shouldSkip 前缀匹配兼容旧键）
- P2-3 Anthropic stop_reason=max_tokens→length；空 text 块不产出
缓做/候选（未改，理由）：
- P1-4 复合工具活状态缓存：缓存键含全量 args（action 在内），同参 execute 不误命中；git status/todo 读陈旧属与 web_search 同类的 300s TTL 权衡，改动面大于收益 → 候选
- P1-6 PARALLEL_SAFE_TOOLS/retryAsync：并发正确性依赖 executor 侧设计，需更大范围验证 → 候选
- P2-1/2/4/5/6/8/9/10/11/12/13/14/15/16：低影响或需专门验证 → 候选（详见子代理报告 G）
- 修复顺带：prepared-compaction / chat-commands 测试 mock 补 commitSummary（Q7 接口）

### 流 E 复核/落地状态（2026-12-24，apps/server+cli+mcp-server，主审独立抽测 20/20 绿）
确认并修复（失败先行回归）：
- P0-1 mcp-server ESM `__dirname` 启动崩溃：`fileURLToPath(import.meta.url)` 推导（startup.test）
- P1-3 todo/process/delegate 会话键恒 "web-ui"：新增 `resolveToolSessionId`（ALS sessionId > currentSessionId > web-ui），三站点接线（tool-session-p13.test）
- P1-4 `switchTo("")` 静默切 cwd：先拒绝空/空白输入（workspace-manager.test）
- P1-5 mcp-server 同步路径丢 isError：`toMcpToolResult` 如实透传（tool-result-iserror-p15.test）
- P1-6 CLI SSE 连接前失败 status 永不 settle：`settleStatus` 失败路径 resolve 0（sse-connect-fail-p16.test）
- P1-7 CLI --no-color 无效：抽 `shared-options.ts` 读 `opts.color===false`（no-color-flag-p17.test）
- P1-8 apiRequest 绝对/协议相对 URL 令牌外泄：解析后 origin≠本地 base 直接拒绝（api-absolute-url-p18.test）
- P1-9 CLI models set 契约错位静默无效：改走 `POST /api/models/switch`（models-set-contract-p19.test）
- P1-10 CLI models list/scan/status 迭代 p.models 必崩：`normalizeProvider` 归一（models-providers-shape-p110.test）
- P1-11 approvals allowlist remove 恒成功：只认 `success===true`（approvals-remove-p111.test）
- P1-12 browser fill submitAfter 绕过审批：有 submitAfter 时与 browser_submit_form 同口径 requestApproval（browser-completion-tools.test）
- P1-13 CLI /api/chat 默认 10s 超时：传 `LLM_REQUEST_TIMEOUT_MS`（chat-llm-timeout-p113.test）
- P2-14 CLI library loadConfig 调不存在的 getConfig()：改 `getAll()`（library-loadconfig-p214.test）
- 命令面板选中序号去斜杠致「未知命令：/elp」：保留前导斜杠（tui-enhancements.test）
排除（非 bug）：P0-2（stdout 按行跨 chunk 累积，无 64KiB 丢弃）、P2-22（审计记 rpcRunTag 哈希非 token）、
  P2-15/19-31（证据不足，抽样未见对应机制）。P1-5 的 gateway 侧（gateway-server.ts / mcp-protocol-handler.ts）属流 F 范围，未动。
注：`apps/server/src/tools/scheduler-shell-safety.ts` 的改动为会话开始即存在的既存编辑，非本流。

### 流 C 复核/落地状态（2026-12-24，packages/infrastructure；infra 套件 821/821）
确认并修复（失败先行回归，均验「去掉修复则红」）：
- P0-2 `pollWait` unref → 仅等锁进程静默 exit 0：移除 unref（cross-process-lock.test 子进程实测）
- P0-3 validatePath 父目录 ENOENT 即放行 → symlink 多级新目录逃逸：向上找最近存在祖先 realpath 校验（filesystem-manager-pseudo-fs.test）
- P1-1 全局 cookie 罐跨站泄漏：按 host 隔离 cookie 罐，重定向逐跳重算 Cookie（browser-controller.test）
- P1-2 python 用 `-e`/node 用 `-c`（语法检查）参数错：`scriptInvocation()` 分流（cloud-sandboxes.test/ssh-sandbox.test）
- P1-3 runSpawn 仅 close 结算 → 孙进程持管道永久挂起：超时击杀后 2s 有界强制结算（sandbox-backend.test setsid）
- P1-4 截断差一（ASCII 100 字节留 99）：仅丢半个多字节字符（sandbox-backend.test）
- P1-5 `/\brequire\s*\(/` 粗判 CJS：`looksLikeCommonJs()` 剥注释/字符串 + 模块作用域（sandbox-backend.test）
- P1-6 SandboxManager.executeScript 无状态门/无 try-catch：门禁 + try/finally 复位（sandbox-backend.test）
- P1-9 code-kernel 逐 chunk toString 损坏多字节：StringDecoder（code-kernel.test 300KB CJK）
- P1-10 RotatingFileAppender.close 丢 pendingBuffer：close 前 flush（rotating-file-appender-regression.test）
- P1-11 takeNotificationsForSession 不 markConsumed → finished 永不 prune：同事务标记已消费（process-registry.test，含修正 R29 P5 旧断言）
- P2-1 Logger 循环引用爆栈：祖先链 WeakSet 守卫输出 "[Circular]"（logger-integration.test）
- P2-2 SENSITIVE_KEYS 大小写/kebab 变体漏脱敏：小写 + 紧凑键匹配（logger-integration.test）
- P2-5 serializeCheckpoint 丢 finishedAt → 恢复按 startedAt 剪长任务：补字段（process-registry.test）
- P2-6 回滚 utf-8 解码损坏二进制：binary 模式（Buffer+latin1）（filesystem-checkpoint-binary.test）
- P2-7 runSSH 逐 chunk toString 损坏多字节：StringDecoder+flush（ssh-sandbox.test）
- P2-8 singularity 无条件传不存在 --writable-overlay：仅在持久 overlay 目录存在时传（cloud-sandboxes.test）
排除：P0-1（0 字节 unlink 只删自身刚重建的锁，无双重持有）、P1-7/P2-4（ProcessManager.spawn 无生产调用，死路径）、
  P1-8（在 apps/server shell-media-tools.ts，越界未改，需 StringDecoder）、P2-3（非 bug）、P2-9/P2-10（无生产接线）。

### 流 D 复核/落地状态（2026-12-24，packages/core + claude-code-tools）
确认并修复（失败先行回归）：
- P0-1 ConfigWatcher strict 校验整份拒绝 → 热重载 100% 失败 markDegraded：`validateConfigFile` 逐顶层段校验，
  非 schema 顶层键（server/auth/other）放行，仅拼写错误（编辑距离≤2）拦截（config-schema.test）
- P1-1 anthropic 打到 /chat/completions 404：按 provider 分流 `buildAnthropicMessagesUrl`（llm-dispatcher-url-timeout.test + task-decomposer）
- P1-2 loadFromFile/applyReloadedConfig 抹掉 env 覆盖：抽 `applyEnvOverrides` 重建后重放（config.test）
- P1-3 callLLMDirect 拿到响应头即 clearTimeout → body 读取无超时：abort 贯穿到 json()（finally 兜底清理）（llm-dispatcher-url-timeout.test）
- P1-4 config-rpc 读取端点不掩码 jwtSecret/apiKey：`isSensitiveLeafKey`+`maskSensitiveValue`（getValueAt/list/batchGet）（config.test）
- P2-1 Semaphore 扩容清零 excessPermits → 超发：弃双计数，仅跟踪 active，空位现算（concurrency.test）
- P2-3 LKG 快照含明文 jwtSecret 且 0644：`redactPaths` 脱敏 + 0600（config-lkg.test/config.test）
排除：P2-2（PluginManager 占名/回收属既有设计，非最小修复，低危）、「execute 签名错配」（仅未配置任何 provider 时可达，防御死分支）。
顺带修正：流 D 新增测试 `llm-dispatcher-url-timeout.test.ts` 用 `vi.stubGlobal("fetch")` 未撤销 →
  泄漏假 fetch 污染 gateway kanban 契约测试（全量跑 4 红）。修：afterEach 加 `vi.unstubAllGlobals()`。全仓仅此一处缺 unstub。

