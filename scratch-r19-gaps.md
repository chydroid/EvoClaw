# R19 落地清单（hermes 基线 origin/main @ 97468b9，2026-12-04/05）—— 已落地

正式记录见 `nouse/docs-archive/hermes-alignment-round19.md`。

## 落地（7 项，8726 测试全绿）

- R19A finish_reason wire 归一化（新模块 finish-reason.ts，llm-caller 三收口点 +
  OpenAIProvider 插件路径两处）
- R19B 入站工具参数 JSON 修复（parseToolCallArguments 收口，执行点 8074/9326 接线，
  坏 JSON 先过修复管线再走 R12 诊断分支）
- R19C cron agent_prompt 判定族（cron-agent-verdict.ts：RECURSION 门禁 prompt 注入 +
  [CRON_FAILURE] 首行抛错短路重试环 + silent 透传 task_completed → 学习闭环跳过静默 tick）
- R19D 干净路径截断工具调用 max_tokens 提升（noteTruncatedToolCall 接主循环
  checkTruncation continue 分支，共享 truncated_tool_call 计数器）
- R19E todo store 重载水合（findHydratableTodoResult + setTodoHydrator JSONL 源 +
  revision 门控）+ clearTodoStore 死码接线（addSessionCleanupHook → clearChatHistory
  会话分支）+ 会话删除 live-lease 守卫（isSessionBusy → DELETE 409 / retention 跳过）
- R19F 出站孤立 surrogate 清洗（sanitizer pass 9，配对感知，copy-on-write）

## 判定 C/缓做（记录防重复）
- C：SQLite read_file 锁保持族（058cd4c87d3，无 fd 持有无发生面）
- C：OAuth 凭据池刷新预检（d947b62/a82d5c2，纯 API-key 池无发生面）
- C：quota-window 主动 failover（account_usage.py，泛用网关不暴露配额窗口）
- C：delegation v35 marker 重绑（无 continuation 能力，错位无发生面）
- 缓做：cron monitor hash 抑制门 / refused-all-tools 判失败 / learned-route store
