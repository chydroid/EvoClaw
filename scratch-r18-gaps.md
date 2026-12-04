
## R18 调研记录（主线程直查）

### R18C 读取面脱敏 — 判定 C（缺口不存在）
hermes `_redact_mcp_env`/`_mcp_server_summary` 脱敏的是 web server MCP 列表的 **read 响应**
（env 值/Authorization header 值出网）。EvoClaw 侧全部 MCP 读端点核实：
- /api/mcp-external/list → listServers() 只含 name/type/connected/toolCount/tools/lastError/connectedAt，无 env/headers
- /api/mcp/dashboard → getDashboard() 同上无 env/headers
- getServerConfig 仅内部 OAuth 路由消费（resolveOAuthServer 只取 url/scopes/clientId/enabled）
配置本体在 data/mcp-servers.json（operator 自己的文件，非网络面）。→ 无脱敏发生面，不落地。

### R18D trust 层/tools_digest — 判定缓做
hermes f9660bdf14b：ViewPolicy.trust fail-closed + tools_digest 热更新判定 + per-profile
MCPManager 隔离。EvoClaw 单宿主、无 profile multiplexing；EvoClaw 已有等价面：
投毒门（block 拒注册）+ toolFilter allow/deny + checkFn toggle + source=mcp 核心工具封存。
tools_digest 的操作性价值（目录漂移免重连热更新）依赖「周期性 re-discovery 循环」，
EvoClaw 无此机制（reconnect 即全量重发现），属新功能非对齐 → 缓做记录。

## 落地清单（R18）
- R18A stdio 子进程安全 env ✅（mcp-safe-env.ts + transport 接线）
- R18B IOC 检查面扩展 env/headers + 校验门去重（validateServerConfig 单一真相）✅
- R18E retention 自动运行 + 归档语义（待做）
- R18F stdio server stderr 可见性（待做）
- R18G headless/CI 下禁浏览器 PKCE 流程（待做）

## R18 落地记录（主线程 + 三个 Explore 子代理）

### 子代理结论摘要
- **MCP 族（a58e7a5e）**：6 项机制全文精读，移植优先级 env 白名单 > OAuth 抑制 > trust fail-closed > digest 热换 > 显示层脱敏 > 双运行点 validator。
- **delegation v35（a37e8233）**：EvoClaw 无 continue 子代理能力（spawn/list/steer/stop 四 action）+ 压缩不旋转 sessionId（in-place）→ v35 marker 错位无发生面，C 判定；R17..HEAD 非 MCP 增量仅 d7de0f8f425 文案（已有等价）。
- **agent/security 面（ad38f9e5）**：A1 execute_code 簿记字段进结果哈希（P1）/ C3 工作区推理拒绝归 configuration-error（P1，EvoClaw 主动注入 reasoning_effort:high 触发路径真实可达）/ A4 不同签名计数 / A5 live-UI 豁免 / A6 子代理硬顶 / B1-B5 审批面 P2 记录。

### 本轮落地（7 项）
- R18A stdio 子进程安全 env（allowlist：基线键 + XDG_* + 显式 config.env 覆盖；宿主密钥默认不可见）
- R18B IOC 检查面扩 env/headers + 校验门单一真相（validateServerConfig 去重 connectServer/addServer 双份）
- R18C workspace 推理拒绝归 reasoning_configuration（failover-policy 单一措辞表 + 400/403 双 lane 前置 + non-transient + 不 bench 不 skip + 终态文案 + 恢复器 failover 分支；FAILOVER_REASONS 全取值域门禁测试自动覆盖）
- R18E retention /api/retention/run 静默空转修复（ISO 时间戳 NaN 比较 + deleteSessionAsync(agentId,sid) 双参真实签名 + 抽 runRetentionPass 单一实现 + 每日自动定时器）
- R18F stdio server stderr 可见性（SDK .stderr getter 捕获：逐行镜像宿主 stderr + 200 行环形 + getStderrTail 暴露 dashboard/list/WebUI details）
- R18G headless 门（detectHeadless：CI/env override/无 TTY 判定；authenticate PKCE 自动转 device code）
- R18-H guardrails 四件（A1 execute_code 簿记剥离进结果哈希 / A4 same_tool_failure 不同签名计数 / A5 live-UI+FAILURE_TOLERANT 成功重放豁免 / A6 每 turn 子代理硬顶 50）

### 判定 C/缓做（记录防重复）
- R18C 读取面脱敏：EvoClaw MCP 读端点全部不返回 env/headers（无脱敏发生面）
- R18D trust 层/tools_digest：单宿主无 profile multiplexing；投毒门+toolFilter+toggle 已覆盖等价面；缓做
- B1 审批 provenance / B2 审批 digest 合并 / B3 unattended 模式 / B5 用户 deny glob / C1 最近名提示 / C2 cron 全拒归因：P2 记录
- delegation v35：无发生面（in-place 压缩）
