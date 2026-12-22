# 2026-12-21 全面审计记录（bug 取证 + 修复计划）

## 审计范围
- 全项目 8 个子系统并行深度审计：server-tools / agent / core+infrastructure / gateway+security / scheduler+skills+evolution / memory+reporting+misc / CLI+scripts / Web UI
- 每个候选 bug 由主会话逐条独立实证复核后才确认（读完整调用链 + 定向测试/运行时取证）
- 上轮审计（scratch-audit-20261219.md，11 项已修复发布于 v0.93.3）不重复报告，仅查同族未清零

## 基线验证（修复前）
- `pnpm build` ✅ / `pnpm typecheck` ✅
- `pnpm test` ✅ 9360 passed / 14 skipped（495 文件通过，0 失败）
- 上轮修复落地抽查：scheduler-tools / cron-monitor-source 的 `isExecTimeout` 判据已在位

---

## 审计发现汇总

状态图例：✅已修复并验证 / ⏳待修复 / 🔍待复核

### packages/agent（已复核）

## BUG A1【CONFIRMED / minor】ContextEngine.lastLoadedBootstrapFiles 死字段 ✅已修复
- **位置**：`packages/agent/src/context-engine.ts:107,113-151,272-274,404`
- **根因**：字段声明后全库零赋值，`loadBootstrapFiles()` 只构建局部数组并返回；
  272-274 行注释承诺「填充 lastLoadedBootstrapFiles（结果元信息）」从未兑现，
  `assembleContext().loadedBootstrapFiles` 恒为空数组。
- **实证**：grep 全仓仅 4 处引用（声明/注释/调用/返回）无赋值；测试仅断言
  `toBeDefined()`。无生产消费方（仅接口定义+弱测试）。
- **修复**：return 前补 `this.lastLoadedBootstrapFiles = files.map((f) => f.path);`
  + 回归测试（mock fs，断言回填 `["AGENTS.md"]`，坏文件跳过不中断）。
- **验证**：`context-engine.test.ts` 20/20 绿。

## BUG A2【CONFIRMED / minor】上下文用量回退估算用工具循环前快照 ✅已修复
- **位置**：`packages/agent/src/llm-caller.ts:10484-10493`（关联 5770/6227/9617-9660）
- **根因**：`contextTokens` 回退路径 `estimateMessagesTokensCached(messages.map(...))`
  的 `messages` 是工具循环**前**的请求快照（赋值点 5791-6075 全在组装阶段）；
  工具轮新增消息只进 `conversationMessages`（6227 起）。注释声称「对最终消息数组
  做本地估算」，实际估算对象错误。
- **失败场景**：provider 未上报 usage 时，含大体积工具结果的会话 WebUI 上下文
  分子系统性偏低，占用比例被低估。
- **修复**：估算对象改为 `conversationMessages`（工具轮后完整消息数组）+ ★ A2
  审计注释（llm-caller.ts）。
- **验证**：`pnpm --filter @evoclaw/agent typecheck` 通过；agent 包全量
  176 文件 / 3574 用例全绿；改动文件 eslint 无新增问题（2860 行 irregular
  whitespace 为既有问题，stash 对照确认）。

### apps/cli + scripts（已复核，全部 CONFIRMED）

## BUG C1【important】completion 脚本引用不存在的 complete 子命令 ✅已修复
- **位置**：`apps/cli/src/commands/completion.ts:55,66,77`（生成脚本）；全 CLI 无
  `complete` 注册。
- **根因**：bash/zsh/fish 脚本都调用 `EvoClaw complete --position ...`，但从未注册；
  错误被 `2>/dev/null` 吞掉 → 三种 shell Tab 补全静默失效。
- **修复**：新增 `apps/cli/src/commands/complete.ts`（命令树遍历 + 前缀过滤，
  旗标/子命令名/别名候选，每行一个）；注册进 commandModules；脚本词表前加 `--`
  分隔符（commander 会把 `-` 开头词当选项、把词表内独立 `--` 当分隔符剥离——
  已实证，不加则旗标补全被拒）。
- **验证**：`complete-command.test.ts` 10/10 绿；端到端 `node dist/index.js complete
  --position 3 -- EvoClaw config list --` → `--json`；`mcp s` → `show set serve`。

## BUG C2【important】doctor 从不设置退出码，有 Errors 仍 exit 0 ✅已修复
- **位置**：`apps/cli/src/commands/doctor.ts`（全文件无 exitCode/process.exit）
- **实证**：grep exit=1；errors>0 时打印 "Some checks failed" 但退出码 0，
  CI 健康门禁永远判定通过。
- **修复**：✅ **落地**：JSON 与非 JSON 两条输出路径前统一计算 error 级失败数，
  `process.exitCode = errors > 0 ? 1 : 0`（JSON 路径不再提前 return 前遗漏），
  summary 字段复用同一计算结果（消除重复统计）。
  **验证**：新增 `doctor-exit-codes.test.ts` 9 例（JSON/非 JSON 双路径
  exitCode 0 与 1、失败文案、error 计数精确性），全量
  `pnpm build → typecheck → test` 绿（9417 通过 | 14 跳过），改动文件 eslint 干净。

## BUG C3【important】doctor 的 JWT_SECRET/EvoClaw_PORT 读 process.env 不读 .env ✅已修复
- **位置**：`apps/cli/src/commands/doctor.ts:90,99`
- **根因**：CLI 进程不把 .env 载入 process.env；同文件 73-89 行已读入 envContent
  却改查 process.env → .env 已配置时仍报 "Not set" 假阴性（本机端口 27789 实测）。
- **修复**：✅ **落地**：新增 `parseEnvMap` 解析 .env 文本（引号包裹值去引号、
  跳过注释与空行），JWT_SECRET / EvoClaw_PORT 均按「process.env 优先，
  缺省回落 envContent 键值」读取，端口仍按数字校验；"Config variables" 计数
  改用解析后的键数（与原「非空非注释行数」同口径）。
  **验证**：同上回归测试覆盖 .env 读取、端口校验、非法端口、process.env 优先、
  引号包裹值五形态，9417 绿。

## BUG C4【important】mcp serve 绕过 detectPort()，.env 端口不生效 ✅已修复
- **位置**：`apps/cli/src/commands/mcp.ts:431`
- **根因**：`process.env.EvoClaw_PORT || "27788"`，未导入 detectPort（优先级
  环境变量→.env→27788）；.env 端口 27789 时指向错误网关。
- **修复**：✅ **落地**：URL 构造抽为导出函数 `mcpGatewayUrl()`（走 detectPort，
  环境变量 → .env → 27788），serve 动作经 `env.EVOCLAW_GATEWAY_URL =
  mcpGatewayUrl()` 接线；已有显式 EVOCLAW_GATEWAY_URL 时不覆盖。
  **验证**：新增 `config-unset-mcp-port.test.ts`（detectPort 返回值构造 URL +
  源码级接线断言：代码行不再含裸 `process.env.EvoClaw_PORT || "27788"`），
  全量 9425 绿，改动文件 eslint 干净。

## BUG C5【important】config unset 无动作仅打印假成功 ✅已修复
- **位置**：`apps/cli/src/commands/config.ts:217-223`
- **根因**：action 仅两条 console.log，无 API 调用/文件写入；用户看到 ✅ 但键仍在。
- **修复**：✅ **落地**：与 set 同构的真实删除——GET 段 → 沿点路径定位并删除键
  → PUT 回写（已知根 llm/image-gen/video-gen/channels）；键不存在如实提示且
  不发 PUT；plugins.entries 与未知根不猜测动作、给诚实提示。点路径语义与 set
  完全一致（首段即已 GET 的段，嵌套自第二段起），`unset llm` 按段内找键处理、
  不存在即如实告知（不整段清除，避免误删整个配置段）。
  **验证**：同上回归测试 6 例（删除+回写、嵌套点路径、键不存在、未知根、
  插件条目、整段语义），9425 绿。
  **测试教训**：`afterEach` 用 `vi.restoreAllMocks()` 会把模块 mock 的实现清空，
  后续用例拿到 undefined 走假阴性分支仍通过；CLI 测试统一改用 `vi.clearAllMocks()`。

## BUG C6【minor】plugins enable/disable/remove 离线打印绿勾假成功 ✅已修复
- **位置**：`apps/cli/src/commands/plugins.ts:143,160,178`
- **根因**：服务未运行时三个操作命令仍打印 `✅ Plugin "x" enabled (offline)` /
  `disabled (offline)` / `removed (offline)`——操作实际未执行却报成功，
  脚本/CI 据此误判完成。
- **修复**：离线分支改诚实文案（was not enabled / disabled / removed，
  未执行）并 `process.exitCode = 1`（沿用 doctor.ts:242 退出码模式）。
  归族扫描同文件的 `plugins doctor` 离线分支（"All plugins loaded
  successfully (offline)"，未经检查的假声明），一并改为
  "plugin health not checked (offline)" + exitCode=1。
- **验证**：新增 `apps/cli/tests/plugins-offline-no-false-success.test.ts`
  5 用例（enable/disable/remove/doctor 离线无绿勾 + 退出码 1；
  在线 remove 真实成功且退出码 0）全部通过；lint 改动文件零新增问题。

## BUG C7【minor】DEFAULT_PORT 陈旧显示（status/acp/onboard）✅已修复
- **位置**：`status.ts:83,97,104`、`acp.ts:178`、`onboard.ts:128`
- **根因**：checkServer 探测到真实端口后 setPort 更新全局，但显示仍用模块级
  常量 DEFAULT_PORT（初始 detectPort 快照）。
- **修复**：显示统一改用 getPort()。归族扫描同族显示点 4 处一并修复：
  `enhancements.ts:184`、`webhooks.ts:121,156`、`doctor.ts:192`
  （均在 checkServer 探测成功路径内，探测后 DEFAULT_PORT 必为陈旧值）。
  gateway.ts/dashboard.ts 的 DEFAULT_PORT 用作选项默认值与 .env 回退，
  非探测后显示，语义不同不属本 bug；setup.ts/doctor.ts:290 写 .env 的
  DEFAULT_PORT 为配置写入默认值，不在显示族内，不改。
- **验证**：新增 `apps/cli/tests/status-port-display-c7.test.ts` 3 用例
  （模拟探测到 31234：status --json port 字段 / status 文本 / doctor
  Gateway 详情均显示探测端口）全部通过；CLI 全套 19 文件 169 用例通过；
  lint 改动文件零新增问题。

## BUG C8【minor】update 未知子命令仅红字后 exit 0 ✅已修复
- **位置**：`apps/cli/src/commands/update.ts:82-85`；非法 --channel 静默回退 stable。
- **根因**：未知子命令仅红字后 return，进程退出码仍为 0，脚本/CI 误判调用
  成功；非法 --channel 静默回退 stable，用户误以为按指定通道更新。
- **修复**：未知子命令置 `process.exitCode = 1`；非法 channel 先打印
  黄色显式警告（列出可选值）再回退 stable。
- **验证**：新增 `apps/cli/tests/update-command-c8.test.ts` 3 用例
  （未知子命令退出码 1 / 非法 channel 警告+回退 stable / 合法 channel
  无警告）全部通过；CLI 全套 20 文件 172 用例通过；lint 零新增问题。

## BUG C9【minor】lock-deps --allow 缺值静默吞掉且吞后续选项 ✅已修复
- **位置**：`scripts/lock-deps.ts:70-72`
- **根因**：`--allow` 位于末尾时 allowFile 被赋 undefined 静默吞掉；下一
  token 是选项（如 --fix）时该选项被当作文件名吞掉，白名单静默失效。
- **修复**：缺值（末尾无 token 或下一 token 以 -- 开头）打印用法到 stderr
  并以退出码 2 报错（与脚本既有退出码约定一致）。
- **验证**：新增 `scripts/lock-deps-c9.test.ts` 3 用例（末尾缺值 exit 2 /
  吞 --fix exit 2 / 合法白名单文件正常执行不报缺值错误）全部通过；
  手工验证三种调用退出码符合预期；lint 改动文件零新增问题。

## BUG C10【minor】qr 无 qrcode-terminal 时输出不可扫伪 QR ✅已修复
- **位置**：`apps/cli/src/commands/qr.ts:4-73,99-103`
- **根因**：回退路径 `generateASCIIQR` 用种子伪随机填充矩阵画「像 QR 的
  图案」——只有定位框，数据模块是随机噪声，任何扫码器都扫不出来，用户
  却误以为能扫。
- **修复**：删除伪 QR 渲染，回退路径抽为 `printQrFallback()`：不渲染伪 QR，
  直接打印明文内容 + 安装提示。qrcode-terminal 是 apps/cli 声明依赖，
  在线路径行为不变。
- **验证**：新增 `apps/cli/tests/qr-fallback-c10.test.ts` 3 用例
  （回退无方块矩阵/长文本明文完整/在线路径仍渲染真实 QR）全部通过；
  CLI 全套 21 文件 175 用例通过；lint 零新增问题（顺带清除本文件
  预存在的 ICONS 未用导入）。

## BUG C11【minor】generate-token.mjs 解析 .env 脆弱 ✅已修复
- **位置**：`scripts/generate-token.mjs:11,15`
- **根因**：readFileSync 无 try/catch（.env 缺失崩溃）；正则
  `^([^=]+)=([^#]*)$` 要求 `$` 紧跟值，带行内注释的行整体不匹配被丢弃；
  不识别 export 前缀（键名解析成 "export KEY"）。
- **修复**：解析逻辑抽为可测的 `parseEnv()`——逐行解析，跳过空行/整行
  注释，剥 export 前缀，仅「空白+井号」视为行内注释（URL 片段中的 #
  保留）；`loadEnv()` 对 ENOENT 抛带明确提示的错误；主流程加直接执行
  守卫便于测试。验证时另发现真实运行时缺陷：脚本顶部
  `import 'jsonwebtoken'` 在干净检出时 ERR_MODULE_NOT_FOUND（jsonwebtoken
  是 packages/gateway 依赖，根不可解析，脚本完全无法运行）——改用仓库
  既有便携化模式 gateway createRequire（同 test-sim-tasks-v12.mjs）。
- **验证**：新增 `scripts/generate-token-c11.test.ts` 7 用例（export 前缀/
  行内注释/URL 片段/整行注释/混合场景/缺文件友好报错/直接执行冒烟）
  全部通过；`node scripts/generate-token.mjs` 手工验证退出码 0；
  lint 改动文件零新增问题。

## BUG C12【minor】fix-skill-warnings "已存在" 子串匹配跨变量名误判 ✅已修复
- **位置**：`scripts/fix-skill-warnings.ts:257-260`
- **根因**：`existing.includes(`${varName}=`)` 裸子串——.env 里存在
  `MY_OPENAI_API_KEY=` 时，检查 `OPENAI_API_KEY=` 同样命中，真实缺失的
  键被误判已存在而跳过追加。
- **修复**：新增 `collectEnvKeys()` 逐行解析键名（剥 export 前缀、跳过
  注释空行、按首个 = 切分）精确比较。为可测性：导出
  collectEnvKeys/applyEnvFixes，主流程加直接执行守卫（导入不再触发
  扫描/写盘）。
- **验证**：新增 `scripts/fix-skill-warnings-c12.test.ts` 4 用例
  （精确键名不跨变量名误判/export 与注释解析/跨变量名仍追加（行首锚定
  断言，防子串假通过）/精确键不重复追加）全部通过；lint 零新增问题。

## BUG C13【minor】reset --sessions-only 在线路径跳过磁盘孤儿清理 ✅已修复
- **位置**：`apps/cli/src/commands/reset.ts:78-95`（提前 return）vs 107-108
- **根因**：服务端只列举已注册会话（protocol-adapter.ts:6132），在线路径删完
  API 会话即 return；磁盘上未注册孤儿目录不清理，与离线全量删除语义不一致。
- **修复**：新增 `cleanSessionOrphans()`——API 删除后重新拉取已注册会话
  集合，按集合精确清理未注册的会话目录（data/sessions/<agentId>/<sid>/）
  与扁平 <sid>.jsonl 记录，已注册的一律保留；无法确认已注册集合时跳过
  清理（绝不误删在途会话），再结束流程。
- **验证**：新增 `apps/cli/tests/reset-sessions-orphan-cleanup-c13.test.ts`
  2 用例（孤儿目录+扁平记录被清理且已注册会话保留/无孤儿不误删）全部
  通过；CLI 全套 22 文件 177 用例通过；lint 改动文件零新增问题。

## BUG I1【important】CrossProcessLock CAS 抢占 TOCTOU 竞态（filesystem-manager.ts:136-164）✅已修复
- **位置**：`packages/infrastructure/src/filesystem-manager.ts`（CrossProcessLock.acquire stale 抢占块）
- **根因**：旧实现「重读校验 → rename 抢占」存在 TOCTOU 窗口：锁在「校验→rename」
  之间被新持有者 wx 替换时，rename 会把**新锁**移走，旧持有者仍以为持锁、新持有者
  随后 wx 成功 → 双持（互斥失效）。
- **修复**：✅ **落地**：抢占改为原子 CAS —— (1) O_EXCL 认领文件
  （`.lock.claim.<pid>`）串行化抢占者，认领超龄（抢占者中途死亡）清理重认，
  损坏认领清理重认；(2) `open(r+)` 钉住锁文件 inode，经 fd 复核内容（pid+token
  与初读一致才写）；(3) 向同一 fd 原子写入新锁 + ftruncate 精确长度；
  (4) 写后校验路径 inode 仍指向该 inode，否则锁已被替换（写入落在孤儿 inode）→
  放弃，绝不移动/删除未经复核的锁文件；open ENOENT（锁已被其他抢占者清掉）→
  回退循环顶直接 wx 创建。轮询等待抽为 `pollWait()`（unref 定时器）。
  **验证**：新增 `cross-process-lock-cas.test.ts`（5 例：死主锁 fd-CAS 抢占、
  认领串行化等待、认领超龄清理、认领损坏清理、release token 守卫）+
  `cross-process-lock-cas-toctou.test.ts`（3 例，vi.mock("fs") 精确注入切点：
  校验→open 替换放弃不伤新锁、open→write 替换写落孤儿 inode 校验放弃、
  ENOENT 回退 wx 成功），既有 3 例不变。全量
  `pnpm build → typecheck → test` 绿（9433 通过 | 14 跳过），改动文件
  eslint 干净（`writeFile` 未用警告为 HEAD 既有，非本次引入）。

## BUG I2【important】LinkPreviewer 超 maxFetchBytes 时 Promise 永不 resolve（link-understanding.ts:248-258）✅已修复
- **位置**：`packages/infrastructure/src/link-understanding.ts`（fetchWithRedirects 响应体收集）
- **根因**：响应体累计超过 maxFetchBytes 时只调用 `res.destroy()`——destroy 触发
  close 而非 end，`res.on("end")` 永不触发，Promise 永久悬挂；`fetchMany` 的
  `Promise.all` 随之整体挂死，调用方无限等待。
- **修复**：✅ **落地**：超限分支改为 destroy **并同时 resolve** 带
  `"Response exceeds max fetch size (N bytes)"` 错误的预览；新增 `settled`
  一次性 guard 统一收口 end/error/超限三条路径（重复 resolve 无害，显式 guard
  防遗漏）。**验证**：新增 `link-understanding-oversize.test.ts` 3 例
  （真实本地 HTTP 服务端，vi.mock 放行 SSRF）：超限 fetch 不悬挂（3s 竞速断言）、
  fetchMany 不整体挂死、未超限正常解析回归。修复前 2 例失败（1 例实测悬挂 3s
  超时），修复后全绿；全量 `pnpm build → typecheck → test` 绿（9436 通过 |
  14 跳过），改动文件 eslint 干净。

## BUG S1【important】updateTask 对周期任务静默丢弃 runAt（schedule-manager.ts:547-573,614,632-636）✅已修复
- **位置**：`packages/scheduler/src/schedule-manager.ts`（updateTask + isOneShot + startTask）
- **根因**：契约「runAt 与周期互斥、同时给 runAt 以 runAt 为准」（同 createTask：
  cronExpression 存 `""`），但 updateTask 写入 runAt 后 cronExpression 仍保留 →
  `isOneShot = enabled && !!runAt && !cronExpression` 判 false → startTask 用旧
  cron 重算 nextRun，runAt 被**静默丢弃**，一次性时刻永不触发。
- **修复**：✅ **落地**：(1) cron 校验门仅在未给 runAt 时执行（给了 runAt 即跳过，
  与 createTask 语义一致）；(2) runAt 生效路径把 cronExpression 清空为 `""`
  （含本次更新带的），落盘形态与 createTask 一致，isOneShot 判 true、nextRun 钉在
  runAt。**验证**：新增 `schedule-manager-s1.test.ts` 5 例（周期任务 updateTask(runAt)
  → cronExpression 清空/nextRun=runAt 非 cron 重算/落盘一致；start 后 runAt+150ms
  真实触发一次并自禁用、runAt 被消耗；runAt+cron 同给以 runAt 为准；
  一次性任务 updateTask(runAt:"") 无 cron 明确抛错；仅改描述不触 runAt 路径回归），
  与既有 20 例 oneshot 测试全绿。全量 `pnpm build → typecheck → test` 绿
  （9444 通过 | 14 跳过），改动文件 eslint 干净。

## BUG S4【important】semanticGate 对纯中文描述硬拒绝（constraint-gate.ts:159-165，`\W+` 不含 CJK）✅已修复
- **位置**：`packages/evolution/src/constraint-gate.ts`（semanticGate 术语提取）
- **根因**：JS `\w` 仅含 [A-Za-z0-9_]，CJK 属非单词字符——描述侧
  `split(/\W+/)` 把纯中文描述切成零术语 → `descriptionTerms.size === 0` →
  硬拒绝 "No meaningful terms found in description"。代码侧同样只提取 ASCII
  标识符（`/\b[a-zA-Z_]\w{2,}\b/`），仅修描述侧仍会让纯中文描述匹配 0 术语、
  被阈值路径误杀。
- **修复**：✅ **落地**：新增 `extractCjkTerms()`（`\p{Script=Han}+` 提取中文串，
  切**二元组**——中文无空格分词，二元组是无词典的标准近似），描述侧与代码侧
  **共用**同一提取函数保证口径一致：描述侧 ASCII 词改 `match(/[a-z0-9_]+/g)`
  （等价原拆分），CJK 串另走二元组；代码侧在原标识符提取之外追加源码中的 CJK
  二元组（代码注释/字符串常含中文）。**验证**：新增 3 例回归
  （纯中文描述匹配中文注释通过；纯中文无关描述走阈值路径 "below threshold"
  而非硬拒绝；中英混合描述通过），既有 16 例不变。全量
  `pnpm build → typecheck → test` 绿（9444 通过 | 14 跳过），改动文件
  eslint 干净。

### packages/core + infrastructure（代理报告，待主会话复核）
- BUG I1【important】CrossProcessLock CAS 抢占 TOCTOU 竞态（filesystem-manager.ts:136-164）✅已修复
- BUG I2【important】LinkPreviewer 超 maxFetchBytes 时 Promise 永不 resolve（link-understanding.ts:248-258）✅已修复
- BUG I3【minor】ConfigRPC.unset 对 default=null 键返回 false（config-rpc.ts:195-200）✅已修复
  - **根因**：`unset` 用 `this.set(path, schema.default) !== null` 判断成功，
    但 `set` 返回的是写入值本身；default 为 null 的键重置后返回值即 null，
    成功被误判为失败。
  - **修复**：改为 try/catch 包裹 `set`，不抛错即视为重置成功（config-rpc.ts）。
  - **验证**：新增回归测试 `config-rpc.test.ts`「default 为 null 的键 unset 返回 true」，
    核心包相关 5 个测试文件 82 用例全绿，改动文件 eslint 0 错误。
- BUG I4【minor】EnvManager.set 修改已有键不刷新 updatedAt（env-manager.ts:99）✅已修复
  - **根因**：`updatedAt: existing ? existing.updatedAt : now`——修改已存在的键
    保留首次写入时间，「更新时间」永不变化，`now` 仅对新键生效。
  - **修复**：修改即刷新，`updatedAt: now`（env-manager.ts）。
  - **验证**：新增回归测试 `env-manager.test.ts`（fake timers 固定两个时刻，
    断言第二次 set 的 updatedAt 刷新），82 用例全绿，eslint 0 错误。
- BUG I5【minor】ProfileManager 名称正则 `9-_` 区间误含标点（profile-manager.ts:55）❌复核排除（非 bug）
  - **复核**：正则 `/^[a-zA-Z0-9-_]+$/` 中 `9` 已被 `0-9` 区间消耗，
    其后 `-` 是字面量而非区间起点；实测 `:;<=>?@[\]^` 等标点全部被拒绝，
    行为正确，不修复。
- BUG I6【minor】UpdateManager.compareVersions 预发布标签字典序比较（update-manager.ts:631-634）✅已修复
  - **根因**：预发布标签直接字符串字典序比较，"beta.10" 排在 "beta.2" 之前
    （'1' < '2'），与 semver 数字段按数值比较的语义相反。
  - **修复**：新增 `comparePrerelease` 逐段比较：纯数字段按数值、含字母段
    按字典序、数字段优先级低于字母段、段数少者优先级低（update-manager.ts）。
  - **验证**：新增回归测试 `update-manager.test.ts` 覆盖 beta.2/beta.10、
    alpha.1/alpha.2、段数不等、数字<字母、预发布<正式等 9 组断言，
    82 用例全绿，eslint 0 错误。
- BUG I7【minor】ConfigDoctor.autoFix 空操作桩却报告修复（config-doctor.ts:188-199）✅已修复
  - **根因**：`autoFix` 对所有 fixable 诊断直接改写 `[FIXED]` 并计数，
    实际未执行任何修复，用户误以为配置已修复。
  - **修复**：按诊断类型执行真实修复——PATH_MISSING 创建目录（顺带补上
    诊断缺失的 `path` 字段）；DEPRECATED_KEY / UNKNOWN_CONFIG_KEY 在传入的
    config 上重命名键（目标键已存在时跳过防覆盖，目标父路径缺失时逐层
    创建）；仅在修复实际生效后才标记 `[FIXED]`（config-doctor.ts）。
  - **验证**：新增 6 个回归测试（弃用键改名、错字键改名、目标已存在跳过、
    目录创建、无 config 不虚报），既有弱断言测试保留，82 用例全绿，
    eslint 0 错误。
- BUG I8【minor】parseMarkdown 栅栏闭合不校验字符类型（markdown.ts:75-91）✅已修复
  - **根因**：闭合栅栏正则同时匹配 ``` 与 ~~~，块内的 ~~~ 行（如 markdown
    示例文本）会提前截断代码块，违反 CommonMark 规则。
  - **修复**：记录开启栅栏的字符类型与长度，闭合栅栏必须同字符且长度
    不小于开启长度，否则按块内内容处理（markdown.ts）。
  - **验证**：新增 `markdown-fence-i8.test.ts` 6 例（异字符不闭合、
    长栅栏闭合、短栅栏不闭合、双块独立、未闭合块），82 用例全绿，
    eslint 0 错误。
- PLAUSIBLE：ResourcePool close 与在途 factory 竞态；PluginManager ctx.eventBus null

### packages/scheduler + skills + evolution（代理报告，待主会话复核）
- BUG S1【important】updateTask 对周期任务静默丢弃 runAt（schedule-manager.ts:547-573,614,632-636）✅已修复
- BUG S2【minor】installSkill 扫描失败回滚是死代码（skill-manager.ts:687-688）✅已修复
  - **根因**：安全扫描在技能注册**之前**执行（`this.skills.set` 在 706 行），
    拒绝路径里的 `this.skills.delete(skill.id)` 删除不存在的键（Map.delete
    空操作）、`this.lifecycle.deactivate(skill)` 标记从未激活的技能，
    均为死代码，误导读者以为存在回滚语义。
  - **修复**：删除死代码回滚，拒绝路径直接抛错（skill-manager.ts，★ S2 注释）。
  - **验证**：新增回归测试 `skill-manager-s2-rollback.test.ts`（critical 扫描
    拒绝 + 技能未入册）；skills 包全量 25 文件 / 420 用例全绿；改动文件
    eslint 无新增问题。
- BUG S3【minor】evolution-ab-test recordSkillResult 记到最旧测试（evolution-ab-test.ts:106-117）✅已修复
  - **根因**：`recordSkillResult` 按 `this.tests`（Map，插入序）正序遍历、命中即
    返回，归因落在**最旧**的在飞测试上；与自身注释「找到该技能最近的未结束
    测试」相反，同一技能的多个在飞测试中新测试永远收不到归因。
  - **修复**：改为逆序遍历（最新测试优先命中）（evolution-ab-test.ts，★ S3 注释）。
  - **验证**：新增回归测试 `evolution-ab-test-s3.test.ts`（3 例：新测试优先
    归因、单在飞测试归因、已结测试跳过）；全量复跑绿，eslint 无新增问题。
- BUG S4【important】semanticGate 对纯中文描述硬拒绝（constraint-gate.ts:159-165，`\W+` 不含 CJK）✅已修复
- BUG S5【minor】skill-registry 缓存 TTL 容量未满时不生效（skill-registry.ts:346-359）✅已修复
  - **根因**：`evictExpiredCacheEntries` 开头 `if (this.cache.size < CACHE_MAX_SIZE)
    return`——缓存未满 500 条时 TTL 扫描被整体跳过，过期条目一直滞留至缓存
    填满才顺带清理，TTL 形同虚设。
  - **修复**：删除容量前置判断，每次写缓存后始终扫描过期条目，容量超限再
    按最旧优先淘汰（skill-registry.ts，★ S5 注释）。
  - **验证**：新增回归测试 `skill-registry-s5-cache-ttl.test.ts`（3 例：未满
    容量写缓存即清过期、TTL 内条目保留、过期清理后缓存重建）；skills 包
    全量复跑绿，eslint 无新增问题。
- BUG S6【minor】semantic-embedder 缓存键 32 位哈希碰撞（semantic-embedder.ts:289-291）✅已修复
  - **根因**：缓存键 = 32 位哈希 + 文本长度，同长度文本约 6.5 万个即生日
    碰撞，碰撞时缓存返回**另一段文本**的嵌入，语义结果静默错乱。
  - **修复**：键改为双独立 32 位哈希（simpleHash + 新增 simpleHash2，不同
    乘数/移位）+ 长度，碰撞概率降至 2^-64（semantic-embedder.ts，★ S6 注释）。
  - **验证**：新增回归测试 `semantic-embedder-s6-cache-key.test.ts`（3 例：键
    结构双哈希分量、60 段同长度文本键唯一、嵌入缓存不串扰）；evolution 包
    复跑绿，eslint 无新增问题。

### packages/web-ui（代理报告，已复核）

## BUG U1【CONFIRMED / important】非 feishu 频道会话列表恒为空（ChannelMessagesPage.tsx:231-240 硬编码 type）✅已修复
- **根因**：服务端 GET /api/channels/active 返回裸字符串数组（"feishu"/"weixin"），
  前端映射 `type: (typeof c === "object" ? c.type : undefined) || "feishu"`——
  字符串条目 type 恒为 "feishu"，会话按 `"feishu-"` 前缀过滤，weixin 会话恒空。
- **修复**：✅ **落地**：字符串条目 `type: typeof c === "string" ? c : (c.type || "feishu")`，
  字符串条目的 type 即其本身；对象条目保持原兜底。
  **验证**：新增 `channel-messages-channel-type.test.ts` 源码级回归（字符串条目
  type 为字符串本身、不得恒回退 feishu、对象条目兜底保留），全量
  `pnpm build → typecheck → test` 绿（9468 通过 | 14 跳过），改动文件 eslint 干净。

## BUG U2【CONFIRMED / important】Canvas 拖拽结束永远不记撤销快照（CanvasGraphPage.tsx:277-295 stale closure）✅已修复
- **根因**：撤销快照在拖拽开始时捕获，拖拽中的状态变化不入栈，撤销回到拖拽前。
- **修复**：✅ **落地**：深查发现 stale closure 是根因——`handleMouseUp` 的 `[]` 依赖
  回调捕获首次渲染的 `pushUndoSnapshot`，其捕获的 `snapshot`（异步获取）恒 null，
  `if (!snapshot) return;` 静默空操作，拖拽**从不**入栈。修复：拖拽开始时把
  拖拽前基线存入 `dragStartEntryRef`（`handleNodeMouseDown` 捕获）；新增空依赖
  `commitUndoEntry`（栈账务稳定引用，供 stale-closure 事件回调安全调用），
  拖拽结束分支经它把基线入栈（协议对齐 `deleteSelected`：变更前状态入栈）。
  **验证**：新增 `canvas-drag-undo-snapshot.test.ts` 源码级回归 3 项（拖拽开始
  捕获基线、拖拽结束经 commitUndoEntry 入栈且不再调 stale `pushUndoSnapshot()`、
  commitUndoEntry 空依赖稳定引用含栈账务四步），全量
  `pnpm build → typecheck → test` 绿（9468 通过 | 14 跳过），改动文件 eslint 干净。

## BUG U3【CONFIRMED / important 安全】Canvas 预览 iframe sandbox allow-scripts+allow-same-origin 失效（CanvasPage.tsx:1089-1095）✅已修复
- **根因**：iframe sandbox 同时给 allow-scripts 与 allow-same-origin，渲染的 HTML
  可访问父页面上下文（同源），沙箱形同虚设。
- **修复**：✅ **落地**：sandbox 改为仅 `allow-scripts`。已核验预览为纯静态渲染
  （iframeSrc=`/api/canvas/projects/{id}/files/index.html`，父页面无
  postMessage/contentWindow 通信），相对子资源（CSS/JS/图片）在无
  allow-same-origin 的 sandbox 下仍正常加载，去掉同源访问不影响功能。
  **验证**：web-ui 全库同族扫描仅此一处 sandbox，无同族残留；新增
  `canvas-iframe-sandbox.test.ts` 源码级回归（预览 iframe 保留 allow-scripts
  且不得含 allow-same-origin + 全 web-ui 源码 sandbox 同族守卫），全量
  `pnpm build → typecheck → test` 绿（9408 通过 | 14 跳过），改动文件 eslint 干净。

## BUG U4【CONFIRMED / important】聊天队列自动出队竞态静默丢消息（WebChatPage.tsx:2094-2105）✅已修复
- **根因**：流式结束 finally 块无条件对 prev[0] 发起 DELETE 并自动发送，不检查
  userAbortedRef；且 catch 在 finally 前已重置该标志，中止后 300ms 下一条仍自动发出。
- **修复**：✅ **落地**：中止路径的 catch 不再复位标志（注释标明 return 仍走
  finally 自动出队，复位统一收口）；finally 在自动出队前先读并复位
  `userAbortedRef`，为 true 时只清空队列不自动发送。
  **验证**：新增 `webchat-queue-abort-gating.test.ts` 源码级回归 2 项（catch 不复位
  标志、finally 先读复位且中止时不自动出队），全量
  `pnpm build → typecheck → test` 绿（9468 通过 | 14 跳过），改动文件 eslint 干净。

## BUG U5【CONFIRMED / minor】微信 binded_redirect 分支启用状态未持久化（ChannelConfig.tsx:303-312）✅已修复
- **根因**：binded_redirect 分支标记 connected 但未像 confirmed 分支那样 PUT 保存启用状态，
  服务端配置与本地状态不一致，重启后通道仍为禁用。
- **修复**：提取 `markConnectedAndEnable` 共用助手（内含 PUT 持久化），
  confirmed 与 binded_redirect 两分支统一调用（ChannelConfig.tsx，★ U5 注释）。
- **验证**：新增源码级回归 `channel-config-binded-redirect-u5.test.ts`（4 项：助手内含
  PUT、binded_redirect 走助手、两分支均调用、分支内无只设状态不保存的旧写法）；
  web-ui 全量复跑绿，改动文件 eslint 无新增问题（ChannelConfig 两条警告为 pre-existing）。

## BUG U6【CONFIRMED / important】LLMConfig 聚焦 apiKey 后保存静默抹掉已存密钥引用 ✅已修复
- **位置**：`packages/web-ui/src/LLMConfig.tsx:529-561`（saveConfig 540；onFocus 889-892）
- **根因**：onFocus 把 apiKey 设为 "****"，保存时 `apiKey: undefined` 被
  JSON.stringify 丢弃键；服务端 PUT /api/config/llm 不合并现有配置，键缺失即不触发
  掩码保留分支 → 引用被整体抹除。
- **修复**：✅ **落地**：前端 saveConfig 对掩码 apiKey **原样发送** `"****"`——
  服务端 protocol-adapter.ts:4531-4535 掩码保留分支检测到含 "****" 的 apiKey
  会保留既有 `${VAR}` 引用（键缺失则整分支不触发）。payload 映射去掉 catalog
  后原样返回（含掩码串）。
  **验证**：新增 `llm-config-apikey-mask.test.ts` 源码级回归 2 项（payload 保留
  "****" 掩码原样、不再转 undefined），全量
  `pnpm build → typecheck → test` 绿（9468 通过 | 14 跳过），改动文件 eslint 干净
  （LLMConfig 其余警告为 pre-existing）。

## BUG U7【CONFIRMED / important】SecretsManager 查看密钥弹窗展示掩码值误导用户 ✅已修复
- **位置**：`packages/web-ui/src/SecretsManagerPage.tsx:116-124`；api-client.ts:508-524
- **根因**：服务端 POST /api/secrets/:name/get 恒定返回掩码（`masked: true`），
  前端类型无 masked 字段，弹窗直接渲染掩码值，用户误以为拿到真实密钥。
- **修复**：✅ **落地**：api-client `getSecret` 返回类型补 `masked?: boolean`
  （协议-adapter 8520-8547 恒定 `{ value: 掩码, masked: true }`）；SecretsManagerPage
  新增 `revealMaskedRef`，`handleReveal` 按 `res.masked === true` 记录，弹窗对掩码
  响应渲染醒目提示（`secrets.masked_notice`），两个关闭处理均复位。
  **验证**：新增 `secrets-manager-masked-notice.test.ts` 源码级回归 2 项（类型透出
  masked、弹窗按 masked 渲染提示并可复位），全量
  `pnpm build → typecheck → test` 绿（9468 通过 | 14 跳过），改动文件 eslint 干净。

## BUG U8【CONFIRMED / important】A2A 任务成功结果区永不渲染 ✅已修复
- **位置**：`packages/web-ui/src/A2APage.tsx:225`；api-client.ts:1206-1211
- **根因**：前端读 `taskResult.result`，服务端 a2a-server 返回字段是 `output`，无映射。
- **修复**：✅ **落地**：`A2ATaskResult` 类型改 `output?: unknown`（gateway-server.ts:2118
  返回 `{ taskId, status, output?, error?, durationMs? }`）；A2APage 结果区改读
  `taskResult.output !== undefined`，字符串直出、对象 JSON 美化。
  **验证**：新增 `a2a-result-field.test.ts` 源码级回归 2 项（类型用 output 无 result、
  渲染读 output 不再读 result），全量
  `pnpm build → typecheck → test` 绿（9468 通过 | 14 跳过），改动文件 eslint 干净。

## BUG U9【CONFIRMED / important】ACP 代理卡片连接状态恒「已连接」✅已修复
- **位置**：`packages/web-ui/src/ACPPage.tsx:48,97,129-133`
- **根因**：前端期望 `connected?: boolean`，服务端返回 `status: available|busy|offline`；
  `undefined !== false` 恒 true，offline 也显示已连接。
- **修复**：✅ **落地**：`AcpAgentInfo` 类型改 `status?: "available" | "busy" | "offline"`
  （gateway-server.ts:968 委托 `executor.getACPAgents()`）；ACPPage 统计
  `agents.filter(a => a.status !== "offline").length`，AcpClientCard 内
  `const connected = agent.status !== "offline"`。
  **验证**：新增 `acp-status-field.test.ts` 源码级回归 2 项（类型用 status 无
  connected 布尔、计数与卡片判定按 offline 为断开且旧判定无代码残留），全量
  `pnpm build → typecheck → test` 绿（9468 通过 | 14 跳过），改动文件 eslint 干净。

## BUG U10【CONFIRMED / important】AnalyticsPage 缓存命中率未乘 100 ✅已修复
- **位置**：`packages/web-ui/src/AnalyticsPage.tsx:230`
- **根因**：`(cacheHitRate || 0).toFixed(1)` 直接渲染 0..1 小数，同页 errorRate 有 ×100，
  唯独 cacheHitRate 漏乘，0.92 显示 "0.9%"。
- **修复**：✅ **落地**：`((tokenOverview.cacheHitRate || 0) * 100).toFixed(1)`，
  与同页 errorRate 口径一致（gateway-server.ts:2505 确认 cacheHitRate 为 0..1 小数）。
  **验证**：新增 `analytics-cache-hitrate.test.ts` 源码级回归 2 项（渲染乘 100、
  不得直接 toFixed 小数），全量
  `pnpm build → typecheck → test` 绿（9468 通过 | 14 跳过），改动文件 eslint 干净。

## BUG U11【CONFIRMED / important】EvalRunnerPage 数据结构与服务端完全不符，整页无有效数据 ✅已修复
- **位置**：`packages/web-ui/src/EvalRunnerPage.tsx:24-34,269-280,309-356`
- **根因**：前端假设单用例维度字段，服务端返回运行维度 EvalRunSummary，字段全部错位。
- **修复**：✅ **落地**：类型整体对齐服务端（packages/agent/src/evals/types.ts）——
  `EvalCase{id,name,input,expectedBehavior,category,difficulty,tags?}`、
  `EvalResult{caseId,caseName,actualOutput,taskCompleted,score,tokensUsed,
  durationMs,details,patternMatched,hallucinationDetected,error?}`、
  `EvalRun=EvalRunSummary{id,name,timestamp:number,totalCases,passed,failed,
  averageScore,averageDurationMs,averageTokensUsed,toolAccuracy,
  hallucinationRate,results?,categoryBreakdown?}`，`RunDetail` 保留可选 `error`。
  用例表改渲染 expectedBehavior/difficulty（服务端无 description）；运行历史表改
  运行级列（名称/推导状态/用例数+通过失败/平均得分/平均耗时/timestamp），状态由
  `deriveRunStatus` 按通过/失败数推导（服务端无 status 字段）；详情弹窗改运行级
  统计 + 分类统计表 + results[] 逐用例结果表（taskCompleted/得分/耗时/Tokens/错误）。
  `formatTime` 兼容毫秒数字 timestamp；i18n 补 12 个运行级文案（zh/en）。
  **验证**：新增 `eval-runner-summary-shapes.test.ts` 源码级回归 7 项（EvalRun
  聚合字段无旧单用例残留、EvalCase/EvalResult 字段、运行表聚合渲染且区段内无旧字段、
  详情弹窗 results[]/分类统计、用例表 expectedBehavior/difficulty、formatTime 数字
  兼容），全量 `pnpm build → typecheck → test` 绿（9468 通过 | 14 跳过），
  改动文件 eslint 干净。

## BUG U12【CONFIRMED / important】PluginsPage 启用插件永远失败（发 "active" 被拒）✅已修复
- **位置**：`packages/web-ui/src/PluginsPage.tsx:261`
- **根因**：前端发 `{status: "active"}`，服务端 toggle 仅接受 "enabled"/"disabled"。
- **修复**：✅ **落地**：服务端协议实证——protocol-adapter.ts:5909 对 status 硬校验，
  非 "enabled"/"disabled" 恒 400，再转 "active"/"disabled" 落库。前端在发送边界
  增加 UI→wire 映射：`wireStatus = newStatus === "active" ? "enabled" : "disabled"`，
  请求体改发 wireStatus；UI 内部状态判定/徽标仍用 active 语义不受影响。
  **验证**：新增 `plugins-toggle-wire-status.test.ts` 源码级回归 2 项（请求体发
  wireStatus 不发 newStatus、内部 active 语义保持），全量
  `pnpm build → typecheck → test` 绿（9468 通过 | 14 跳过），改动文件 eslint 干净。

## BUG U13【CONFIRMED / important】TranscriptRedactor 审计页整表空白（字段错位）✅已修复
- **位置**：`packages/web-ui/src/TranscriptRedactorPage.tsx:36-44,434-450`
- **根因**：前端 AuditEntry 期望字段与服务端返回（text/redactions/timestamp:number）
  完全不符，所有列空白且 React key 恒 undefined。
- **修复**：✅ **落地**：服务端实证——transcript-redactor.ts:179 `AuditLogEntry =
  { text, redactions[], totalRedactions, timestamp: number }`，redactions 项为
  `{pattern, severity, count}`（RedactionResult 结构），gateway-server.ts:2862
  端点返回 `{entries, count}`。`AuditEntry` 类型整体对齐；审计表改四列：时间
  （数字 timestamp）、脱敏后文本、脱敏数徽标、命中模式明细（逐项 pattern×count
  带 severity 徽标）；React key 改 `timestamp+行号`（服务端条目无 id）。
  i18n 补 `redactor.col.text/totalRedactions/redactions`（zh/en）。
  **验证**：新增 `transcript-redactor-audit-fields.test.ts` 源码级回归 3 项
  （类型含服务端四字段且无自造字段残留、审计表区段渲染真实字段无旧字段残留、
  key 用 timestamp+行号），全量 `pnpm build → typecheck → test` 绿
  （9468 通过 | 14 跳过），改动文件 eslint 干净。

## BUG U14-U29【CONFIRMED / minor】web-ui 其余 16 项 ✅已修复（13 项修复 + 2 项误报/误诊 + 1 项服务端缺口记录）
- U14 BootstrapEditor 保存成功提示被立即清除（effect 依赖 files）✅已修复
  - **根因**：清除提示的 `setSaveStatus(null)` 在依赖 `[activeFile, files]` 的 effect 内，
    保存成功后 `setFiles` 触发同一 effect，提示刚设置即被清空。
  - **修复**：拆为两个 effect——内容同步 effect 不再清提示；新增仅依赖 `[activeFile]`
    的切换文件清提示 effect。**验证**：`bootstrap-editor-u14-save-toast.test.ts` 3 项全绿。
- U15 FilesPage 二进制文件渲染乱码（isTextFile 定义未调用）✅已修复
  - **根因**：`isTextFile` 定义后全文件未调用，所有文件 fetch 后 `res.text()` 当文本渲染。
  - **修复**：`navigateTo` 非目录分支先判 `isTextFile`，二进制文件仅展示预览卡片空态
    （引导下载），不发起文本 fetch。**验证**：`files-page-u15-binary-preview.test.ts`
    4 项全绿；顺带消除 `isTextFile` 未使用的存量 lint 警告。
- U16 SessionManagementPage 30s 轮询覆盖未保存表单 ✅已修复
  - **根因**：`fetchData` 无条件用服务端策略覆盖 5 个表单字段，每 30s 冲掉用户编辑。
  - **修复**：新增 `policyDirtyRef`，输入/开关置脏；`fetchData` 在未保存时跳过表单字段
    同步（stats/sessions 照常同步）；保存成功清除标记。**验证**：
    `session-management-u16-poll-guard.test.ts` 3 项全绿。
- U17 HealthAggregator 导出弹窗 status "up" 映射缺失全灰 ✅已修复
  - **根因**：服务端组件状态为 `"up"|"down"|"degraded"`（observability.ts:74，初始即 up），
    弹窗映射只认 healthy/degraded/down/unhealthy，"up" 落空全部置灰。
  - **修复**：映射补 `comp.status === "up"` → success。**验证**：
    `health-aggregator-u17-up-mapping.test.ts` 3 项全绿。
- U18 HealthAggregator 导出 fetch 缺 /api 前缀（dev 必失败）❌误诊，未改代码
  - **核实**：服务端注册路由为 `/health/report`（无 /api 前缀，gateway-server.ts:654），
    全仓库不存在 `/api/health/report` 路由，SPA catch-all 正则排除 `/api/` 路径——补前缀
    会引入生产 404 回归。当前 `fetch("/health/report")` 与网关路由精确匹配，生产正常。
    dev 失败的真实根因是 vite 代理只代理 `/api`、未代理 `/health/report`（代理配置问题）。
- **U18 同族新发现（已修复）**：`api-client.ts` `healthApi.report()` 请求
  `/api/health/report`，服务端无此路由 → ObservabilityPage 组件健康列表恒空（catch 吞错
  后 setComponents([])）。**修复**：改为 `/health/report`，与网关路由一致。
  **验证**：`observability-health-api-u18-report-url.test.ts` 3 项全绿。
- U19 PluginsPage 中文描述字段路径错误恒不渲染 ✅已修复
  - **根因**：服务端中文描述在插件对象顶层 `i18n.description_zh`（protocol-adapter.ts:5791），
    前端原取 `p.manifest.description_zh` 恒 undefined。
  - **修复**：`p.i18n?.description_zh ?? p.manifest?.description_zh`（契约为主、内置回退）。
  **验证**：`plugins-page-u19-cn-desc.test.ts` 2 项全绿。
- U20 ReplyReferencePage 根消息引用链列表恒空（未消费 tree）✅已修复
  - **根因**：服务端 `/api/reply-refs/:rootId/tree` 返回 `{rootId, nodes: Record<id,
    ReplyNode>, depth, size}`，节点自带 parentId/children、无 edges；前端按
    `{nodes, edges}` 消费，edges 恒 undefined 且节点字段全错位。
  - **修复**：新增 ReplyTreeNode/ReplyTreeData 类型对齐服务端；children 取节点自带字段、
    根节点优先 tree.rootId；渲染改用 messageId/peer/channel/timestamp。
  **验证**：`reply-reference-page-u20-tree.test.ts` 7 项全绿；顺带消除 indent/prefix
  未使用的存量 lint 警告。
- U21 TranscriptRedactor 扫描结果字段错位高亮失效 ✅已修复
  - **根因**：服务端扫描结果 matches 每项为 `{pattern, severity, count}`（不含
    match/patternName/index），前端高亮取 `m.match` 恒 undefined → indexOf 恒 -1 高亮失效。
  - **修复**：ScanMatch 对齐 `{pattern, severity, count}`；高亮依据改为命中 pattern 在
    已加载规则中的替换模板（服务端不返回匹配原文）；命中列表改渲染 pattern×count。
    U13 审计表未动（测试含防触碰断言）。**验证**：`transcript-redactor-u21-scan-fields.test.ts`
    4 项全绿。
- U22 TranscriptRedactor 脱敏率百分比放大 100 倍 ❌误报，未改代码
  - **核实**：前端渲染为 `stats.redactionRate.toFixed(1) + "%"`（TranscriptRedactorPage.tsx:297），
    全文件无任何 ×100 换算；服务端 redactionRate = totalRedactions/textsProcessed（比率），
    前端直接 toFixed 显示——审计描述的「已为百分比又乘 100」不存在。
- U23 WebhooksPage 清空 authToken/description 不生效（undefined 键被丢弃）✅已修复
  - **根因**：`authToken: form.authToken.trim() || undefined`，清空后键被 JSON 序列化丢弃，
    服务端 PUT 以 `!== undefined` 判定是否更新，收不到清空意图。
  - **修复**：update/create 两分支显式发送空串（服务端照收，空串即清空语义）。
  **验证**：`webhooks-page-u23-clear-fields.test.ts` 2 项全绿。
- U24 DLQ Retrying 筛选空操作 ✅已修复
  - **根因**：服务端 `/api/dlq` 的 status 参数仅支持 pending/dead 两分支，"retrying"
    被静默忽略返回全量；「重试中」真实语义=已重放且带重试记录（status==="dead" 且
    attempts>0）。
  - **修复**：仅 Pending/Dead 透传 status 参数，Retrying 由前端客户端侧过滤；重试中计数
    对齐同一语义；客户端过滤时 total 取过滤后条数（与列表一致）。
  **验证**：`dead-letter-queue-u24-retrying-filter.test.ts` 5 项全绿。
- U25 DLQ 类型筛选恒空（type 映射为 failureType 不匹配）✅已修复
  - **根因**：服务端 `?type` 参数映射为 failureType 过滤，响应 `type` 字段实为 channel，
    前端取 `m.type` 做筛选值与 failureType 永不匹配 → 恒空。
  - **修复**：下拉取值改 `m.failureType`；api-client `DeadLetter` 接口补
    `failureType?: string`（对齐服务端返回结构）。**验证**：
    `dead-letter-queue-u25-type-filter.test.ts` 4 项全绿。
- U26 MCPScanner 乐观添加假 id 导致立即删除失败 ✅已修复
  - **根因**：服务端 POST 返回 `{success, entry}`（entry.id 为真实 id），前端自造
    `bl-${Date.now()}` 乐观添加，删除按假 id 调 DELETE 必然 404。
  - **修复**：读取 `data.entry`，用 `entry.id/pattern/reason/createdAt` 构造乐观项，
    假 id 仅兜底。**验证**：`mcp-scanner-u26-u27-audit.test.ts` 5 项全绿。
- U27 MCPScanner 审计 limit=50 被忽略 + 黑名单 addedAt 映射缺陷 ✅已修复
  - **根因**：服务端 GET /api/mcp-scanner/audit 用 `_req` 忽略查询参数恒返默认 100 条；
    黑名单 addedAt 前端自造 ISO 时间，与服务端 `createdAt: number` 语义不一致。
  - **修复**：前端 `AUDIT_LIMIT=50` 客户端切片——服务端 getAuditLog 对 append 数组
    slice(-limit) 返回旧→新，取 `slice(-AUDIT_LIMIT)` 保最新 50 条；addedAt 由
    `entry.createdAt` 映射。**验证**：`mcp-scanner-u26-u27-audit.test.ts` 5 项全绿。
- U28 ToolSearchPage BM25 原始分当 0..1 小数，分数分级失效 ✅已修复
  - **根因**：服务端 BM25 分是绝对分值（idf*tfNorm），前端 `score*100` 恒 clamp 到 100，
    分级阈值 75/50/25 全部判 success。
  - **修复**：以结果集最高分为基准归一化到 0..100，分级真正生效；maxScore=0 兜底。
  **验证**：`tool-search-u28-bm25-score.test.ts` 4 项全绿。
- U29 SandboxManagerPage 读取不存在字段 + timeoutMs 被忽略 ✅前端已修复（服务端缺口记录在案）
  - **根因（前端）**：服务端 SandboxSession 无 `timeoutMs` 字段（真实字段为
    status/lastActivityAt/executeCount 等），前端读取恒 undefined，表格超时列恒 "-"。
  - **修复**：接口对齐服务端真实字段，超时列改为展示 status 徽标，新增 i18n 键。
  - **服务端缺口（未改，记录在案）**：POST /api/sandbox/sessions 仅解构
    `{backend, docker, ssh}` 未透传 `timeoutMs`，且 `createSession` 本身不消费
    timeoutMs（SandboxSession 无该字段、仅 execute 选项用）——「timeoutMs 被忽略」
    的完整修复需改沙箱执行语义（会话级默认超时），风险超出本批次，未强行改动；
    前端提交行为本身正确（符合 UnifiedSandboxConfig 契约）。
  **验证**：`sandbox-u29-timeout.test.ts` 4 项全绿。

**批次验证**：web-ui 全量 `npx vitest run packages/web-ui` 43 文件 / 222 用例全绿；
`tsc --noEmit` 通过；改动文件 eslint 0 错误、0 新增警告（7+4 个警告全部存量，
部分修复顺带消除 3 个存量警告）。

### apps/server 工具面（代理报告，已复核）

## BUG T1【CONFIRMED / important】shell_exec 的 workspace 前缀折叠改写引号内字面量（WS-DUP 同族残留）✅已修复
- **位置**：`apps/server/src/tools/shell-media-tools.ts:221-242`（collapseWorkspaceRootAlias），调用点 676
- **根因**：cwd === wsDir 时无条件把命令中所有 `data/workspace/` 片段替换为空，不做
  引号感知。上轮 8c449f3 的 quote-aware 修复只落在 scheduler-tools.ts:35-65
  的 stripWorkspacePrefixOutsideQuotes，shell_exec 路径从未修复。
- **实证**：`printf "data/workspace/x"` → `printf "x"`；`grep -r "data/workspace/" .`
  → `grep -r "" .`；python3 -c 内嵌路径同样被改。引号外 `cat data/workspace/real.txt`
  → `cat real.txt` 正确，证明差异仅来自引号感知缺失。
- **失败场景**：shell_exec 默认 cwd 即 workspace 根（默认路径），模型用 printf 输出
  字面量/grep 检索模式/内嵌源码时命令被静默改写，exit 0 但语义与意图不符。
- **修复**：✅ **落地**：collapseWorkspaceRootAlias 重写为 quote-aware 字符扫描
  （跟踪 `'`/`"`/`` ` `` 引号状态与 `\` 转义，引号内原样逐字保留；引号外沿用原
  正则的 `(?<![:\w/.])` 后瞻与 `(?=\S)` 前视边界语义：`nextCh !== undefined &&
  !/\s/.test(nextCh)` 保末尾前缀不误匹配），两种 cwd 模式（根模式无条件折叠 /
  子目录模式存在性门禁）均只在引号外生效。
  **验证**：`shell-cwd-inference.test.ts` 新增 9 例（单/双/反引号内保留、
  python3 -c 内嵌、`\"` 不闭合、同命令内外混合、引号优先于存在性门禁、
  末尾前缀、引号内反斜杠写法、引号外折叠回归不破），全量
  `pnpm build → typecheck → test` 绿（9406 通过 | 14 跳过），改动文件 eslint 干净。

## BUG T2【CONFIRMED / important】定时任务危险命令黑名单 rm 多 token 选项组合绕过✅已修复
- **位置**：`apps/server/src/tools/scheduler-shell-safety.ts:19-20`
- **根因**：正则只覆盖 `-rf`/`-fr` 连写、`-r -f`、`-f -r`、`--recursive --force`、
  `--force --recursive` 四种组合；混合形式（短+长、长+短、长+长不同次序）全不匹配，
  `${HOME}` 形态同样漏。
- **实证**：`rm -r --force /` / `rm --force -r /` / `rm --recursive --force /` /
  `rm --force --recursive /` / `rm -rf --force /` / `rm --force -rf /` /
  `rm -r --force $HOME` 全部 false；对照 `rm -rf /` true。
- **失败场景**：创建/更新定时任务或 monitor 脚本预检放行，shell handler 执行破坏性
  命令，等价于被拦的 `rm -rf /`。
- **修复**：按 token 解析 rm 选项（任一含 r 且任一含 f 即递归强制删除），补回归用例。
  **落地**：rm 选项解析下沉 `@evoclaw/security` 的 `parseRmInvocations`（单点真相），
  `isSchedulerRmBlocked` 只保留目标判定（根路径裸写递归即拦、引号根 r||f 即拦、
  `$HOME/${HOME}/~/* /--no-preserve-root/.` 需 r+f 组合），`${HOME}` 形态纳入目标
  正则；表内 6 条 rm 正则删除（全部被新判定覆盖，消除双表漂移）。
  **验证**：`scheduler-safety-and-prefix.test.ts` 新增 14 形态拦截 + 5 形态不误报，
  全量 9395 绿。

## BUG T3【CONFIRMED / minor】Linux wmctrl 窗口列表把 hostname 拼进标题 ✅已修复
- **位置**：`apps/server/src/tools/computer-use/native-backend.ts:679-688`
- **根因**：`wmctrl -l` 输出 `0x02000003  0  myhost  Window Title`，代码
  `rest.split(/\s{2,}/).slice(1).join(" ")` 只去掉桌面号，保留 hostname 段。
- **修复**：`.slice(2)`（去掉桌面号与 hostname 两段）；内联解析提取为
  `parseWmctrlList(out)` 导出钩子（测试可直测，行为不变）。
  **落地**：`native-backend.ts` windowList 解析改 `.slice(2).join(" ") || rest`
  兜底；新增 `parseWmctrlList` 导出。
  **验证**：`apps/server/tests/computer-use-t3t4t5.test.ts` 回归（单行/多行、
  标题不含 hostname）全过，apps/server 全量测试绿。

## BUG T4【CONFIRMED / minor】Windows keyPress 反引号键致 PowerShell 解析错误 ✅已修复
- **位置**：`apps/server/src/tools/computer-use/native-backend.ts:250-252`，
  转义函数 176-187（escapeSendKeys 正则不含反引号）
- **根因**：psKeyPressScript 把键包进 PowerShell 双引号字符串，反引号是 PS 转义符，
  escapeSendKeys 未转义反引号（ALLOWED_KEYS 白名单含 `` ` ``）。
- **修复**：escapeSendKeys 正则加反引号。
  **落地**：转义正则扩为 `/([{}[\]()+\^%~\\`])/g`（\` 转义为 {\`}）。
  **验证**：`computer-use-t3t4t5.test.ts` 断言 sendKeysChar("`") === "{`}"
  及其余元字符不变，回归全过。

## BUG T5【CONFIRMED / minor】Windows windowFocus 无主窗口 PID 静默成功 ✅已修复
- **位置**：`apps/server/src/tools/computer-use/native-backend.ts:271-277`
- **根因**：无主窗口分支只写 stderr "no-main-window"，未设非零退出码，
  execFileSync 不抛错，工具层返回 success:true。
- **修复**：else 分支加 exit 1。
  **落地**：`psWindowFocusScript` 无主窗口分支在
  `[Console]::Error.Write("no-main-window")` 后追加 `exit 1;`；函数改导出
  （测试钩子）。
  **验证**：`computer-use-t3t4t5.test.ts` 断言脚本含 Write 且其后有 `exit 1;`，
  回归全过。

### packages/gateway + security（代理报告，已复核）

## BUG G1【CONFIRMED / important】GET /api/config/channels 未鉴权泄漏全部通道明文密钥 ✅已修复
- **位置**：`packages/gateway/src/protocol-adapter.ts:4669-4691`（端点）、
  449（CHANNEL_SECRET_FIELDS）、`packages/gateway/src/auth-provider.ts:77`（publicPrefixes）
- **根因**：CHANNEL_SECRET_FIELDS 只覆盖 `["appId","appSecret","verificationToken","encryptKey"]`
  四个字段；各适配器实际密钥字段远不止这些（telegram/discord/slack 的 botToken、
  telegram secretToken、wechat corpSecret/botKey、weibo/dingtalk appKey/appSecret、
  dingtalk aesKey、matrix password），GET 把通道对象整体 `{...ch}` 原样返回，
  其余密钥字段明文透出。端点在 publicPrefixes 免鉴权白名单（注释"Channel config
  needed for UI"），无任何认证。
- **失败场景**：任何能访问服务端口者无需凭据 GET 该端点即获全部通道明文凭据，
  可直接冒充机器人。PUT 端点同样只转存四个白名单字段为 `${VAR}` 引用，其余明文落盘。
- **修复**：敏感字段扩展为按适配器声明的清单，GET 响应一律只输出 hasXxx 布尔值；
  端点移出免鉴权白名单或加会话鉴权。
  **落地**：CHANNEL_SECRET_FIELDS 扩至 11 字段（覆盖各适配器 botToken/secretToken/
  corpSecret/botKey/aesKey/password 等），GET 对已配置敏感字段掩码为 `****` 并附
  `hasXxx` 布尔；`/api/config/channels` 移出 publicPrefixes 免鉴权白名单。
  **验证**：`protocol-adapter-channels-g1.test.ts` 5 项回归（未鉴权 401、掩码、
  hasXxx 标志）全过，全量测试绿。

## BUG G2【CONFIRMED / important】rm --recursive --force 长选项绕过三层安全规则 ✅已修复
- **位置**：`packages/security/src/command-guard.ts:891-892`（DANGEROUS_PATTERNS）、
  1328（DESTRUCTIVE_COMMAND_PATTERNS）、`packages/security/src/shell-command-risk.ts:98`
  （CAUTION_RULES recursive_delete_relative）
- **根因**：三层 rm 规则全部只识别短选项 `-r`/`-f`（或组合 `-rf`/`-Rf`），不识别
  GNU 长选项。`rm --recursive --force ./dir` 等在 assessShellCommand 判 safe，
  生产 shell_exec 直接放行。硬线地板仍拦系统目录，漏洞面限于非系统目录递归强制删除。
- **实证**：探针实测 `rm --recursive --force ./dir` dangerous:false；对照
  `rm -rf ./dir` true、`rm -Rf ./dir` true。
- **修复**：三层统一识别短/长选项等价集，避免误报（`rm --force 单文件` 不应判
  destructive，仅 r+f 组合才判）。
  **落地**：新增 `parseRmInvocations`（token 解析，短簇逐字符 + 长选项等价，
  未识别长选项视为目标起点）+ `isRecursiveForceRm/isRecursiveRm/isForceRm` 三个
  谓词，导出至 `@evoclaw/security`；DANGEROUS_PATTERNS 两条 rm 正则改为谓词、
  DESTRUCTIVE 改为 `isRecursiveRm`（递归即破坏，仅强制不误报）、CAUTION 改为
  `isRecursiveRm || isForceRm`、CRITICAL rm_rf_root/rm_rf_home 改为共享解析器 +
  目标判定（与 T2 同族接线，`rm --recursive --force $HOME` 从漏判升为 critical）。
  **验证**：command-guard.test.ts / shell-command-risk.test.ts 新增回归（含 T2 实证
  全部形态与 `rm --force 单文件` 负例），全量 9395 绿。

## BUG G3【CONFIRMED / minor】ContentGuard.redact 短邮箱/短手机号脱敏不完整 ✅已修复
- **位置**：`packages/security/src/content-guard.ts:624-634`
- **根因**：email 正则要求 @ 前至少 2 字符，1 字符本地部分（`a@b.com`）整体不匹配
  原样返回；phone 要求至少 7 位。
- **实证**：`"a@b.com"` → matches[].value 明文完整保留；`"abc@d.io"` → `ab***@d.io` 正常。
- **失败场景**：detectPII().matches[].value 携带未脱敏明文，经 check() findings 与
  SecurityMiddleware 审计日志形成"脱敏器自身泄漏"（正文路径不受影响）。
- **修复**：放宽正则下限 + 兜底（replace 后与原文相同则整体替换为 `[REDACTED:<type>]`）。
  **落地**：email 改 `/(.{1,2}).*(@.*)/`（保留 @ 于捕获组，多字符本地部分行为
  不变），phone 改 `/(.{1,3}).*(.{4})/`；两分支 replace 结果与原文相同则整体
  替换为 `[REDACTED:email]` / `[REDACTED:phone]`。
  **验证**：`content-guard.test.ts` 新增 "G3 short PII redaction" 回归（a@b.com →
  `a***@b.com`、ab@c.io、user@example.com 旧行为不变、7 位号码 → `123****4567`），
  42/42 全过。

## BUG G4【CONFIRMED / minor】DeadLetterQueue.delete 非法 id 抛同步异常 → 500 ✅已修复
- **位置**：`packages/gateway/src/dead-letter-queue.ts:206-218`（delete），
  364-370（messageFile id 校验）
- **根因**：`const msgFile = this.messageFile(id)` 在 try 块之外，非法 id 同步抛错
  → HTTP 500 而非 404；异常消息回显原始 id。
- **修复**：messageFile 调用移入 try（或先校验，非法返回 false），HTTP 层映射 404；
  抛错消息不回显原始 id。
  **落地**：delete 先取 `msgFile` 于 try 内（非法 id 记 "invalid id" 日志返回
  false），存在性检查与 unlink 于另一 try；日志不再回显原始 id；HTTP 层
  （protocol-adapter.ts `/api/dlq/:id`）已把 `!ok` 映射 404，无需改动。
  **验证**：`dlq-delete-g4.test.ts` 5 项回归（路径穿越 id 不抛且 false、非法格式
  id false、无副作用、合法删除 true、不存在 false）全过。

### packages/memory + reporting + email + plugin-sdk + claude-code-tools（代理报告，待主会话复核）
- BUG M1【important】✅ 已修复（2026-12-22）plugin-sdk 生命周期钩子（onInit/onShutdown 等）生产委托路径静默丢失（plugin-host.ts:22-30,284-298）
  - **根因**（双重机制）：① `SDK_TO_CORE_HOOK_MAP` 无 onInit/onShutdown 映射
    （core `PluginHook` 联合不含生命周期类型），`emitHook` 委托分支直接 return，
    本地分发分支不可达 → 生命周期钩子恒静默丢失；② 委托分支的
    `registerPlugin` 从不注册本地 `hookHandlers`，且 `activate`/`deactivate`
    的委托分支从不补发生命周期钩子。
  - **修复**：`emitHook` 对生命周期钩子始终走本地分发（按 pluginId 限定范围，
    不广播）；委托分支 `registerPlugin` 补注册 `hookHandlers`；`activate`
    委托分支在 Active 早退**之前**补发 onInit（关键顺序修复——委托注册已置
    Active，早退在前则补发不可达）；`deactivate` 委托分支与本地分支均在置
    Disabled 之前补发 onShutdown。
  - **验证**：新增 `plugin-host-lifecycle-hooks.test.ts`（5 项：委托 activate
    触发 onInit、委托 deactivate 触发 onShutdown、生命周期钩子不广播、事件钩子
    仍委托 runHooks、非委托 deactivate 也触发 onShutdown）全绿。
- BUG M2【important】✅ 已修复（2026-12-22）model_switch 升级动作服务 id/方法/配置键三重错配必然失败（capability-upgrade.ts:418-436）
  - **根因**（三重错配 + 机制错判）：① 服务 id：解析 `"configManager"`，但注册表
    实际注册 id 为 `"config"`（apps/server/src/index.ts:339），resolveService 恒
    undefined；② 方法：调用不存在的 `updateConfig()`，ConfigManager 真实 API 是
    异步 `set(path, value, options)`（packages/core/src/config.ts:410）；③ 配置键：
    写 schema 中不存在的 `llm.preferredModel`，值还是能力档位 `"high"` 而非模型
    标识。且 ConfigManager 的 llm 段**并非运行时模型选择来源**——运行时模型状态
    由 protocol-adapter 的 `savedLLMProviders`/`currentModelId`（data/llm-providers.json）
    独占管理，任何 ConfigManager 写入都是静默空操作。
  - **修复**：`applyModelSwitch` 改为经 EventBus 发布
    `claude-code-tools:model-switch-requested` 请求；protocol-adapter（模型状态
    唯一所有者）新增订阅，在已保存的已启用提供商中排除当前模型、取 order 最高
    备选的已选模型执行真实切换（`switchModel()` 抽为公共方法，与
    `/api/models/switch` HTTP 端点共用，行为一致）；无备选时如实保持现状。
  - **验证**：新增 `capability-upgrade-model-switch.test.ts`（3 项：事件请求
    发布+已应用、不写配置键、无 EventBus 如实不可用）与
    `protocol-adapter-model-switch-m2.test.ts`（7 项：switchModel 切换/未知模型
    null、目标解析排除停用提供商、事件路径端到端、HTTP 端点 200/404 语义不变；
    vi.mock 拦截 llm-providers.json 落盘防污染真实配置）全绿（10 项）。
- BUG M3【important】✅ 已修复（2026-12-22）cancel() 中断执行后仍报 success=true，剩余任务静默丢弃（task-orchestrator.ts:171,303-310,356-358）
  - **根因**：cancel() 置 `cancelled=true` 后主循环退出，但超时记账块被
    `!cancelled` 守卫排除——剩余 pending 任务既不在 completedResults 也不在
    failedTasks，`failedTasks.length === 0` → `success: failedTasks.length === 0`
    误报 true，剩余任务静默丢弃（无 failed 记录、任务状态停留 pending）。
  - **修复**：取消时将剩余 pending 任务显式记入 failedTasks（错误
    "Execution cancelled"，任务状态置 `cancelled`）；最终结果改为
    `success: !cancelled && failedTasks.length === 0`；收尾进度文案改为
    「任务已取消 (N 个子任务未完成)」。
  - **验证**：新增 `task-orchestrator-cancel-m3.test.ts`（3 项：分解后即取消
    → 3 任务记账+success=false；部分完成后取消 → 已完成任务保留、剩余记账；
    未取消正常执行 success=true 不受影响；假 decomposer/dispatcher 注入，
    同步进度回调内 cancel，无时序竞态）全绿。同族旧断言（claude-code-tools.test.ts
    中两条 model_switch 测试）已更新为修复后契约。
- BUG M4【minor】reporting doughnut/radar 静默渲染成饼图（report-generator.ts:42,357,383-416）✅已修复
  - **根因**：`ChartConfig.type` 声明了 doughnut/radar，但 `renderChartSVG` 仅分支
    bar/line/else（饼图），doughnut 与 radar 配置静默渲染成实心饼图。
  - **修复**：显式分支——doughnut 渲染环形（外弧+内弧环带路径），radar 渲染标准
    雷达图（同心网格+轴线标签+数据集多边形+数据集图例），未声明类型渲染
    "Unsupported chart type" 占位，不再静默错渲染（report-generator.ts，★ M4 注释）。
  - **验证**：新增 `report-generator-m4m5-chart.test.ts`（6 项：环形双弧路径、
    radar 多边形+轴标签、未知类型占位、图例错配两向）；reporting 包复跑绿，
    eslint 无新增问题。
- BUG M5【minor】reporting 饼图图例按 labels.length 迭代与切片错配（report-generator.ts:443-449）✅已修复
  - **根因**：图例按 `labels.length` 迭代却取 `values[i]`：labels 多于切片时出现
    "undefined"，少于切片时部分切片没有图例。
  - **修复**：图例按**切片数**（values.length）迭代，缺失标签用「切片 N」兜底，
    图例与切片一一对应（report-generator.ts，★ M5 注释）。
  - **验证**：与 M4 共用回归测试（labels 少/多/一致三向断言，无 undefined）。
- BUG M6【minor】task-decomposer LLM 自依赖/环依赖直接抛异常（task-decomposer.ts:771-773,797-872）✅已修复
  - **根因**：LLM 分解产出的依赖序号可让任务依赖自身或彼此成环，
    `computeCriticalPath` 的回溯循环因此永不终止，抛
    "Circular dependency detected in task graph"，整个分解失败。
  - **修复**：构图前 `sanitizeDependencies`——先去自依赖，再迭代 Kahn 破环
    （仅保留拓扑序中严格前向的边，每轮至少丢一条环边直至收敛）（task-decomposer.ts，
    ★ M6 注释）。
  - **验证**：新增 `task-decomposer-m6-cycle.test.ts`（3 项：自依赖+三元环不抛
    异常且图被清理、两两互环正常返回、合法线性链语义不被破坏）；claude-code-tools
    包复跑绿，eslint 无新增问题。

---

## 修复计划（按优先级）
- **进度（截至 2026-12-22）**：安全面 U3/G1/G2+T2/T1 ✅；important C2-C5、I1、I2、
  S1、S4 ✅；**web-ui important U1/U2/U4/U6/U7/U8/U9/U10/U11/U12/U13 ✅ 全部落地**
  （回归测试 11 文件 29 项，全量 9468 通过 | 14 跳过）；**M1（插件钩子）、
  M2（model_switch）、M3（cancel 假成功）✅ 全部落地**（回归测试 4 文件 20 项）。
  **剩余**：（全部完成——安全面 / important / minor 各项均已落地或判定误报）
1. **安全面**：U3（iframe 沙箱）、G1（通道密钥未鉴权泄漏）、G2+T2（rm 长选项绕过
   三层守卫，两处同族一次治本）、T1（shell_exec 引号内前缀折叠）✅ 已完成
2. **important 功能/正确性**：C2-C5（doctor 退出码/.env、mcp 端口、config unset）、
   I1（锁 CAS）、I2（link 悬挂）、S1（cron runAt）、S4（中文 gate）、
   U1（频道列表）、U2（拖拽撤销）、U4（队列丢消息）、U6-U11（密钥掩码/secrets
   误导/A2A 结果/ACP 状态/缓存命中率/评测结构）、U12（插件启停 wire 格式）、
   U13（审计页字段）✅ 已完成
   —— M1（插件钩子）、M2（model_switch）、M3（cancel 假成功）✅ 全部完成，
   important 项收官
3. **minor**：A2、C6-C13、I3-I8、S2-S3、S5-S6、U5、M4-M6、T3/T4/T5、G3/G4、U14-U29 ✅ 全部完成（U18/U22 经实证判定为误诊/误报未改代码，U18 同族新发现已修复）
4. 每项修复配回归测试；全量 `pnpm build → typecheck → test` 后 lint 改动文件
5. CHANGELOG 0.93.4 条目 + release-prepare + annotated tag + 推送

---

## 收官追加（2026-12-22）：PDF 提取失效 + Vitest 全局污染

### 发现 1（真 bug）：web_fetch PDF 提取路径对任何 PDF 必然失败

**取证链**：
1. `extractPdfText` 把 pdfjs `getDocument()` 的返回值当文档对象直接用——
   实测 `task.numPages === undefined`（真正文档在 `task.promise`），
   `Math.min(undefined, 50) === NaN` → 页循环零次 → 恒抛「PDF 中没有可提取的文本」。
2. 魔数分支更早在 `response.text()` 时把二进制按 UTF-8 解码，再
   `Buffer.from(text, "latin1")` 重编码——≥0x80 字节被不可逆腐蚀。
3. 用自制 FlateDecode 最小 PDF 夹具（含 `%âãÏÓ` 二进制标记）对照实测：
   原始字节 → pdfjs 抽出 `PDFMAGICOK`；旧字节序 → 抽出空文本。

**修复**：`await task.promise`；魔数检测与正文解码统一基于 `arrayBuffer`；
PDF 抽取文本不再当 HTML 剥标签。回归测试在
`apps/server/tests/web-fetch-extract.test.ts`（夹具 base64 内联，7 项全绿）。

### 发现 2（测试基础设施 bug）：vi.spyOn 跨文件污染导致 19 项网关测试假失败

**取证链**：最小文件对 `zz-a.test.ts`（beforeEach 装 fetch mock + `vi.spyOn(globalThis,"fetch")`）
→ `zz-b.test.ts`（`vi.restoreAllMocks()`）实测 `[B] isMock: true`：
`@vitest/spy` 的 `mocks` Set 是模块级、在 `singleFork` 下跨文件存活；
spy 的「原值」被记成前文件的 mock，后续文件恢复时把 mock 装回全局。
全量运行表现：`web-fetch-extract.test.ts` 之后的 4 个网关文件收到伪造 HTML
响应（401 期望变 200）——与产品代码无关。

**修复**：测试改用普通调用计数替代 `vi.spyOn`；所有临时诊断插桩已清理。
全量 9664 passed / 0 failure 确认 4 个受害文件全绿。

### 最终验证

`pnpm build → pnpm typecheck → pnpm test` 全绿：9664 passed / 14 skipped，
0 失败、0 unhandled error；改动文件 eslint 0 错误。版本 0.93.3 → 0.93.4。
