# 2026-12-23 全面审计记录（bug 取证 + 修复计划 + 验收）

## 审计范围与基线
- 8 路并行深度审计：agent 会话/上下文/编排（A 族）、agent HITL/执行/后台（B 族）、infrastructure（C 族）、gateway+security（D 族）、MCP/工具面（E 族）、Web UI（F 族）、scheduler/evolution/skills（G 族）、全族举一反三复核。
- 每条候选由主会话独立复核：读完整调用链 + 最小化运行时探针/定向测试；仅 CONFIRMED 真 bug 才修复，PLAUSIBLE 且无生产触发路径者不擅改。
- 基线：`pnpm build` ✅ / `pnpm typecheck` ✅ / `pnpm test` ✅ 9664 passed / 14 skipped（557 文件）。
- 验收：`pnpm build → pnpm typecheck → pnpm test` ✅ 9719 passed / 14 skipped（563 文件通过，0 失败）；改动文件 `npx eslint` 0 errors（47 warnings 均为既有）。

---

## 一、已修复 CONFIRMED 缺陷清单（按族）

### A 族 — 会话/上下文/编排
| ID | 级别 | 位置 | 根因 → 触发场景 → 错误行为 | 修复与回归 |
|---|---|---|---|---|
| A1 | critical | `packages/agent/src/session-manager.ts` | stale 锁 rename TOCTOU：stale 抢占后另一实例 rename 锁文件，双方同时拿到「互斥」锁 | 已有 fd-pinned-inode CAS + O_EXCL 认领（本轮复核确认在位） |
| A2 | important | `session-manager.ts:createSession` | `agentId` 路径穿越校验落在 `if (exists)` 分支内，新建会话时未校验即可写到 sessionsDir 外 | 无条件校验路径，越界直接抛错不建目录；回归 `session-manager.test.ts` |
| A3 | important | `session-manager.ts:cacheKey` | `sessionCache` 仅以 sessionId 为键，跨 agent 同名会话元数据串味/写坏 | 统一 `agentId::sessionId` 复合键（加载/缓存/删除四点）；回归 `session-manager.test.ts` |
| A5 | important | `recallArchived` | 先全局取 top-N 再按 session 后过滤，导致跨会话召回不足与未打标签条目泄漏 | 已在既有修复中落地（本轮复核） |
| A6 | important | `archiveOlderTurns` | 游标按存储条目数而非消费下标推进，空轮导致重复归档 | 已在既有修复中落地（本轮复核） |
| A7 | important | 压缩反膨胀守卫 | 守卫拒绝提交时副作用（hook/长期记忆/事件）仍触发 | 已在既有修复中落地（本轮复核） |
| A8 | important | checkpoint 脱敏 | `messages[].toolCalls` 明文未脱敏 | 已在既有修复中落地（本轮复核） |

### B 族 — HITL / 执行 / 后台
| ID | 级别 | 位置 | 根因 → 触发场景 → 错误行为 | 修复与回归 |
|---|---|---|---|---|
| B1 | critical | `packages/agent/src/human-approval.ts` | `approve(modifiedArgs)` 用**原始** `pending.toolArgs` 生成信任规则，用户把危险调用改成安全调用并勾选「信任后续」后，原危险参数反而永久放行 | 改为 `const approvedArgs = modifiedArgs ?? pending.toolArgs`，一次性与信任规则统一基于 `stableHash(approvedArgs)`；`human-approval.test.ts` +2 回归（15/15） |
| B2 | important | `packages/agent/src/agent-model-executor.ts` | 重叠 `chat()` 调用时旧轮次 `finally` 无主删除新轮次的 abort controller，新轮次不可取消 | `chatInner` 捕获自身 controller，`clearSessionAbortController(sessionId, controller)` 仅当 map 中仍是自己才删；新增 `agent-model-executor-abort-owner.test.ts`（与既有共 5/5） |

### C 族 — infrastructure
| ID | 级别 | 位置 | 根因 → 触发场景 → 错误行为 | 修复与回归 |
|---|---|---|---|---|
| C1 | important | `process-tree-killer.ts` | `force` 分支先杀父进程再扫描 `/proc`，子进程 reparent 后快照为空 → 遗留孤儿 | 先快照并 SIGKILL 已知后代再杀父；`process-tree-killer.test.ts` 新增真实 bash 子进程树回归 |
| C2 | important | `rotating-file-appender.ts` | 异步 `stream.end()` 后立刻 `renameSync`，未等 `finish` → 旧 inode 缓冲日志丢行/乱序；且触发滚动的本行未进 `pendingBuffer` | `end(finish)` 回调后再 `performRotate()`，触发行与滚动期间输入统一进 `pendingBuffer`，回调按序回放；新增 `rotating-file-appender-regression.test.ts`（2000 行突发写入：连续、无缺口、末行完整、≤maxFiles） |
| C3 | important | `sandbox-backend.ts` | `maxOutputBytes` 按 UTF-16 字符切片，中文截断落在多字节中间产生 U+FFFD（3 字节）反超字节上限 | 按 `Buffer` 字节切片并回退到完整 UTF-8 字符边界；`sandbox-backend.test.ts` 新增中文 100 字节回归（22/22） |
| C4 | important | `filesystem-manager.ts:validatePath` | base 为 symlink（如 `/tmp→/private/tmp`）时 `realpath(full)` 与 `normalizedBase` 比较必失败或放行越界 | 对 base 与目标/父目录同时 `realpath` 后比较；同族覆盖 ENOENT 新建文件分支 |
| C5 | minor | `browser-controller.ts:submitForm` | GET action 已带 `?q=1` 时硬拼 `?` 产生 `?q=1?page=2` | 改为 `new URL(url)` + `searchParams.set()` |
| C6 | important | `observability.ts:labelString` | Prometheus 标签值未转义 `\`/`\n`/`"`，可注入伪造指标行 | 三字符转义后输出 |
| C7 | important | `process-registry.ts` | 已确认 ESRCH/ENOENT 的进程仍调 `killProcessTree`，PID 复用时误杀无关进程 | `alreadyExited` 时不传 PID |
| C8 | minor | `playwright-browser.ts:newTab` | SSRF 校验前已创建/登记标签页并抢占 activeTabId，被拦截 URL 留下空白僵尸标签 | 先 `assertSafeUrl(url)` 再 `context.newPage()` |

### D 族 — gateway + security
| ID | 级别 | 位置 | 根因 → 触发场景 → 错误行为 | 修复与回归 |
|---|---|---|---|---|
| D1 | critical | `auth-provider.ts` | 全局鉴权拦截 `/api/channels/*/webhook` 与 `/hooks/*`，第三方回调无 EvoClaw cookie/JWT → 签名校验永不可达，入站通道全断 | 精确豁免 webhook 路径与 `/hooks` 前缀（管理端点 `/api/webhooks` 仍鉴权）；`auth-provider.test.ts` 23/23 |
| D3 | critical | `auth-provider.ts` | `publicPrefixes` 不区分方法，未认证 `PUT /api/config/llm` 可写 providers 与 apiKey 到 `.env` | 改 `publicReadPrefixes` 且仅允许 GET/HEAD；同步把 `gateway-server.test.ts` 两处 PUT 测试加 Bearer token（6 处改动均为合法状态变更鉴权契约） |
| D5 | critical | `gateway-server.ts` + `mcp-protocol-handler.ts` | `/api/mcp/stream` 未复用同步 `/api/mcp` 的危险工具封禁集，可绕过审批执行 `shell_exec`/`file_write` 等 | 导出共享 `MCP_BLOCKED_TOOLS`，SSE 路径在 registry 查找前拦截并返回 `tool_error`+`done(success:false)`；`mcp-stream.test.ts` 9/9 |
| D6 | important | `tool-policy-manager.ts` | allowlist 命中 `"*"` 或显式工具名即放行，忽略 `allowShell/allowFileOps/allowWeb/allowBrowser` 分类拒绝标志 | 分类 deny 检查前置到通配/显式匹配之前；新增 `tool-policy-manager-allowlist.test.ts`（3/3） |

### G 族 — 沙箱与调度
| ID | 级别 | 位置 | 根因 → 触发场景 → 错误行为 | 修复与回归 |
|---|---|---|---|---|
| G1 | critical | `evolution/src/sandbox-executor.ts` | 宿主 realm 构造器/函数注入 vm context，`require.constructor("return process")()` 等逃逸拿到宿主 process/fs | context-realm 全量投影 + `codeGeneration:{strings:false,wasm:false}`；`sandbox-executor-escape.test.ts` 25/25（17 逃逸向量 + 8 正常） |
| G2 | critical | `skills/src/skill-sandbox.ts` | 同族逃逸：循环把 `typeof value === "function"` 当原始值直塞宿主函数，且 `createSandboxContext` 注入宿主 JSON.parse/Error/Buffer | 空 context + 内建构造器取自 context realm + `toContextSafe` 投影（`typeof !== "function"` 分支修复）+ 语义级禁 eval + **context-realm Buffer 兼容外观**（保留 base64/hex/utf8，无宿主构造器）；`skill-sandbox-escape.test.ts` 20/20（含 6 个 Buffer 逃逸向量），`integration.test.ts` 与 `task-completion-sim.test.ts` 全部恢复绿 |
| G3 | important | `scheduler/src/zone-offset.ts` + `schedule-parser.ts` + `schedule-manager.ts` | DST 切换日「当天 12:00 UTC」锚点与「墙上钟当 UTC」探针取到不同偏移段 → 同一句 CJK 相对日词与 ISO 写法最多差 1 小时（美东甚至落到前一天） | 偏移求值抽 `zone-offset.ts` 单一真相，三处共用 `resolveZonedWallClockMs`；`schedule-parser-dst.test.ts` 4/4（春进/秋退/柏林/无 DST） |

### 同族举一反三（非独立发现）
- G2 沙箱修复后回归暴露两处兼容性：`Buffer` 缺失（既有技能 `b64-encode` 依赖）、`typeof eval` 契约（既有集成测试要求 `false`）。通过 context-realm Buffer 外观与 `Object.defineProperty(globalThis,'eval',{value:undefined,...})` 解决，未牺牲安全性。
- C2 修复首轮暴露「触发滚动的本行写进旧流」与「回放分组二次滚动顺序错乱」，最终改为逐行 append 语义回放并等待异步链排空方判定完成。

---

## 二、PLAUSIBLE / 待复核，未修改代码（遵守「确定是 bug 才修」）
- **C9** `playwright-browser.ts`：`ssrfProtection` 未注入时的默认行为——当前调用方均注入，且改为 fail-closed 会影响合法本地调试，不擅改。
- **C10** `daemon-manager.ts`：systemd ExecStart 引号。
- **B7** Durable 任务暂停后被陈旧后台续跑翻成 failed（窄触发、无复现路径）。
- **D15** `SSRFProtection.checkIP()` 非规范 IPv6 loopback/mapped 形式（入口调用链已先规范化）。
- **F10** WorkspacePage `reset()` 忽略 HTTP-200 `success:false`（PLAUSIBLE）。

## 三、复核中确认为误报/既有设计，未修改
- `gateway-server.ts` 顶层 `require("./mcp-protocol-handler")` 在 vitest 下打印初始化失败日志：pre-existing，同步路径已通过 `index.ts` 初始化，无功能影响。
- 既有 eslint 47 warning：均位于本次触及文件的未改代码行，stash 对照确认为基线遗留。

## 四、修复计划与执行结果
1. **P0 安全与数据完整性**（B1、D1/D3/D5、D6、G1/G2、A2/A3、C1/C2/C3/C4/C6/C7、G3）：全部落地，均配最小回归测试。
2. **P1 功能正确性**（B2、C5/C8）：全部落地。
3. **回归清理**：修复过程中自身引入的 3 处回归（Buffer 缺失、eval 契约、avatars PUT 鉴权契约）已全部定位并修正，最终全量 9719 绿。
4. **发布**：CHANGELOG 0.93.5 → `release-prepare` → commit → annotated tag → 推送。
