# 2026-12-19 全面审计记录（bug 取证 + 修复计划）

## 审计范围（用户确认）
- 近期变更：`v0.93.2..main` 的 7 个提交 + 分支领先的 2 个 UI 提交
- 会话失败取证：2026-12-18 transcript（105 条错误的既有审计已修 5 项，不重复）
- 旁支：发布流水线（release-prepare + tag workflow）、全族扫描同一根因

## 基线验证（修复前）
- `pnpm build` ✅ / `pnpm typecheck` ✅ / `pnpm test` ✅ 9337 passed / 14 skipped（494 文件）
- 定向：`apps/server/tests/shell-result-hints.test.ts` 60/60 ✅
- `release-prepare.mjs --dry-run` 如预期拦下（缺 `## [0.93.3] - 2026-12-19` 条目）

## CONFIRMED BUG #1 — cron shell 把任意 SIGTERM 误判为超时
- **位置**：`apps/server/src/tools/scheduler-tools.ts:303`
- **引入**：commit 739d777（把 `!!(err && err.timedOut)` 改成三路 OR）
- **根因**：`err.signal === "SIGTERM"` 无法区分「Node 因 timeout 杀子进程」和
  「命令被外部/自身 SIGTERM 终止」。`err.killed === true` 才是 Node 自己调 `.kill()`
  的标志（超时路径），`err.timedOut` 在新 Node 上可能是 undefined 但这不影响。
- **Node 24.21.0 实测**（`/tmp/evo-nodesem/probe.mjs`）：

  | 场景 | timedOut | killed | signal |
  |---|---|---|---|
  | 真超时 `sleep 5`, timeout=300ms | undefined | **true** | SIGTERM |
  | 自杀 `kill -TERM $$` | undefined | **false** | SIGTERM |
  | 外部 `child.kill("SIGTERM")` | undefined | **true** | SIGTERM |

  （2026-12-20 复核更正：外部 kill 也置 `killed=true`，Node 回调错误对象上
  与真超时不可区分。去掉 `signal` 判据修的是「自杀 SIGTERM 被误报」这一族；
  外部 kill 误报属 Node 字段缺失，非本模块可解。测试已按实测语义修正。）

- **错误表现**：任务运行几毫秒即被 SIGTERM 终止 → 发布 `scheduler.shell_timeout`
  事件（而非 `shell_error`）→ 抛 `[CRON_FAILURE] Shell command timed out after 60000ms`，
  根因完全错误，误导运维/模型。
- **严重性**：important（两条分支都是终局失败，无重试风暴，但事实错误）
- **修法**：去掉 `|| execErr.signal === "SIGTERM"`，仅保留 `timedOut === true || killed === true`。
- **测试缺口**：`apps/server/tests/scheduler-shell-result.test.ts` 只覆盖真超时与一般失败。

## CONFIRMED BUG #2 — cron monitorScript 超时被判为成功（假成功）
- **位置**：`apps/server/src/tools/cron-monitor-source.ts:83`
- **根因**：只用 `err.timedOut` 判超时，Node 24 上真超时该字段是 `undefined`；
  且 `String(se ?? err.message)` 里 `se` 对非零退出是 `""`（非 nullish），err.message 永远丢失。
- **实测**（probe2.mjs）：
  - `sleep 5` + 30s 超时配置（复刻为 300ms）：`timedOut:false, stderr:""` →
    `runMonitorSource` 返回 `{ok:true, output:""}`。
  - `exit 3`（无 stderr）：同样 `{ok:true, output:""}`。
- **影响链**（`scheduler-tools.ts:144-165`）：monitor 源失败被当成源成功 →
  `evaluateMonitorChange` 把空输出当 "no change" 落盘/抑制 → 真正有变化也被
  `scheduler.monitor_no_change` 静默吞掉，agent 永远不被触发；首跑则把空快照写成基线。
  这是**静默错误**（无失败日志、无重试），比 #1 更严重。
- **严重性**：important
- **修法**：与 #1 统一 `killed===true || timedOut===true` 判据；非零退出时把
  `err.message` 拼入 stderr（保留真实 stderr 优先），确保 `ok:false`。

## 排除项（核查后不是 bug，不修）
- `annotateCmdExactCwd` 优先级：cmdCwdError 先写、generic hint 被 `!cmdCwdError` 挡住；
  curl/masked-success 触发条件互斥。无 bug。
- U+FFFD hint：只在非零退出的 `annotateFailure` 路径触发；base64 输出是 ASCII 不含
  U+FFFD。无误报。
- `grep -v $$` pkill 配方：实测在 `$(...)` 子 shell 中 `$$` 正确展开为父 shell PID，
  选中目标、排除自身。无 bug。
- 自动更新版本/tag 解析：走 `package.json` + git rev-list，无版本字符串解析缺陷。
- 进化配置应用：`EvolutionApplier` 只写 `config-pending/`，不自动应用。无未校验路径。
- 工具结果信任边界 / 流式脱敏 / 零事件流 / 邮件密钥 hex：逐项核对无 bug。
- `execute_code` 程序化超时检测：自己 setTimeout 杀树 + signal SIGKILL/墙钟判据，
  不依赖 err.timedOut。无 bug。
- `protocol-adapter.ts:579` / `dev-tools.ts:25`：用 spawn + 自维护 timer，不依赖
  execFile 的 err.timedOut。无 bug。

## 全族扫描结论
根因族 = "把 Node execFile 的错误字段当成超时判据"。仓库内 2 处 `execFile(...,{timeout})`
调用点全部命中（scheduler-tools、cron-monitor-source），均已确认为真 bug 并修复。
其它超时实现各自维护 timer，不在此族。

## 修复计划
1. 修 #1：scheduler-tools.ts 精简 isTimeout 判据 + 注释说明 Node 语义。
2. 修 #2：cron-monitor-source.ts 统一判据 + 修 stderr 兜底丢消息。
3. 加回归测试：真超时 / 自杀 SIGTERM / 外部 SIGTERM（实测 killed=true，注明不可区分）/ 无 stderr 的非零退出。
4. 全量 `pnpm build → pnpm typecheck → pnpm test`，再跑定向回归。
5. 合并分支到 main（fast-forward），写 CHANGELOG 0.93.3 条目，release-prepare bump，
   commit + annotated tag，推送 main + tag（触发 release workflow）。

## 修复后复核（2026-12-20）
- 实证复现：旧 cron monitor 判定在真超时下 `oldIsTimeout=false`、stderr 空 → `ok:true`；
  新判定 `newIsTimeout=true`、stderr 带 `Command failed` → `ok:false`。
- Node 字段语义更正：外部 `child.kill(SIGTERM)` 同样置 `killed=true`，
  回调错误对象与真超时不可区分；`isExecTimeout` 消除的是「自杀 SIGTERM 被误判」族。
- 第二轮全族审计（两个独立只读 agent + 主会话逐条实证）新增 6 个 CONFIRMED BUG：

| # | 位置 | 根因 | 实证 |
|---|---|---|---|
| 3 | cron-monitor-source.ts:108 | exit 0 + 有 stderr 被判失败 | `echo warn >&2; printf v=1` → err=null 但旧码 ok:false，每 tick 永久失败、hash 不更新 |
| 4 | shell-result-hints.ts:520 | pkill 正则漏带值选项/`--full` | `pkill -u "$(id -u)" -f "ZZZSELFKILL123"` 自杀但守卫返回 null |
| 5 | shell-result-hints.ts:361 | GBK 提示只在非零退出给 | `tasklist.exe` exit 0 输出乱码拿不到 iconv 提示 |
| 6 | shell-result-hints.ts:475 | cmd cwd 提示误报 | `cmd.exe /c dir \\wsl.localhost` exit 0、`python cmd.py` 均误报 |
| 7 | shell-result-hints.ts:582 | 137 可操作提示被 meaning 吞掉 | `shellResultAnnotations(...,137)` 只有 exit_code_meaning、无 hint |
| 8 | schedule-manager.ts:1264 | `[CRON_FAILURE]`+fetch failed 重新武装阶梯 | `isTransientRunError` 无锚子串匹配 → 终局任务被后台重放 3 次 |
| 9 | scheduler-tools.ts:291 | WS-DUP 剥前缀改引号内字面量 | `printf "data/workspace/x"`→`printf "x"`；`grep -r "data/workspace/"`→`grep -r ""` |
| 10 | scheduler-shell-safety.ts:14,24 | 引号/绝对解释器路径绕过黑名单 | `rm -rf "$HOME"`、`\| /bin/bash` 均 blocked=false |
| 11 | release-prepare.mjs:114,88,63 | --version 缺值误解析/格式未校验/tmp 残留 | `--version --dry-run` 找不到 `## [--dry-run]`；`v0.93.3` 可写入非法版本 |

- 全部已修，回归测试：定向 109/109 绿；全量 `pnpm build → typecheck → test` 绿
  （9360 passed / 14 skipped，496 文件，0 FAIL）；改动文件 eslint 0 错误。
- 保留未修的既有边界（非本次引入）：`echo "rm -rf /"` 这种「只是打印危险命令文字」
  仍被历史宽泛模式 `/rm\s+-rf\s+\//` 拦（安全倾向，故不改）；外部 kill 与超时
  的不可区分属 Node 字段限制。
