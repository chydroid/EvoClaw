[English](README.md) | [中文](README.zh-CN.md)

---

<p align="center">
  <img src="https://github.com/chydroid/EvoClaw/raw/main/assets/images/evoclaw-400-100.png" alt="EvoClaw" width="420">
</p>

<h1 align="center">🧬 EvoClaw</h1>

<p align="center">
  <strong>自托管、可自我进化的智能体平台：把活干完，并且查验收据。</strong><br>
  <sub>一个 TypeScript monorepo：Agent 循环、工具、记忆、技能、渠道、Web UI、CLI 与进化引擎。提示词缓存亲和设计；完成状态按契约核验，而不是听模型怎么说。</sub>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen?style=flat-square" alt="Node.js" />
  <img src="https://img.shields.io/badge/pnpm-10.33.2-blue?style=flat-square" alt="pnpm" />
  <img src="https://img.shields.io/badge/typescript-5.x-3178c6?style=flat-square" alt="TypeScript" />
  <img src="https://img.shields.io/badge/version-0.93.1-orange?style=flat-square" alt="Version" />
  <img src="https://img.shields.io/badge/tests-9171%2B-brightgreen?style=flat-square" alt="Tests" />
  <img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="License" />
</p>

---

## 为什么选 EvoClaw？

EvoClaw 是一个**年轻**项目。它没有 [OpenClaw](https://github.com/openclaw/openclaw) 或
[Hermes Agent](https://github.com/NousResearch/hermes-agent) 那样的社区规模和插件目录 ——
与其假装，不如直说。它的价值在于一组具体的工程取向，如果这些取向正合你的工作方式，就值得试：

| 维度 | EvoClaw | 成熟助手（OpenClaw / Hermes） | 典型 Agent SDK |
|---|---|---|---|
| **交付契约** | 任务原文里的必交产物（字节数、断言数、冻结夹具）在回合结束前被确定性核验；回执与实际工具结果对账 | 成熟 Agent 也有验证门，但通常表达为通用 stop/verify 钩子 | 验证器得自己写 |
| **提示词缓存纪律** | 历史只追加；提醒/纠偏走瞬态消息；稳定断点、尾部/frozen 前置段、工具链粘性；action 复用工具压小 tools 载荷 | 成熟 Agent 同样重视，各有各的策略 | 通常交给集成方 |
| **电脑操作** | 单一 `computer_use` 工具配能力矩阵、doctor 诊断、确定性护栏与截图验证阶梯 —— Windows/macOS/Linux 原生后端，可选 robotjs/nut.js | 桌面控制常见但平台碎片化、诊断薄弱 | 很少内置 |
| **自我进化** | 内置进化引擎、学习日志、技能账本与回滚 —— Agent 能改进自己的技能 | 多靠 profile / skills / 外部工具配置 | 不在范围内 |
| **接入面** | Web UI（可安装 PWA）、行式流式 CLI TUI、MCP 桥、REST/WebSocket、11 种聊天渠道 | 渠道与插件生态更广；桌面/终端客户端形态各异 | 通常只有一种 API |
| **部署** | 单个自托管 Node.js 服务，本地状态在 `data/`，无托管控制面；Windows/macOS/Linux 同一启动器 | 常见更大技术栈或云连接服务 | 需要嵌入的库 |
| **社区** | 早期、规模小、贡献容易影响方向 | 大社区、文档与插件丰富 | 因项目而异 |

**什么时候该选别的**：需要生产级多租户 SaaS、商业支持、最大的插件市场，或 Python 优先的生态。
EvoClaw 面向的是愿意阅读并改造整个 Agent、在本机运行、并且在意「完成」到底意味着什么的人。

两个刻意的不做：不做 Electron 桌面端（Web UI 可安装成 PWA），也不做全屏 TUI（CLI TUI 是行式的，
零新增依赖，和现有 REPL 共存）。少一层基础设施，多一分可检查的行为。

## 这是什么

EvoClaw 让任意 OpenAI 兼容的 LLM 跑在一个完整的 Agent 循环里，配上一套工具带
（文件、Shell、浏览器、网络、文档、媒体、记忆、定时任务），并接入聊天渠道、
REST/WebSocket 网关、MCP 桥和 React Web UI。

有两个设计决定贯穿整个代码库：

- **提示词缓存神圣不可侵犯。** 对话历史只追加、不改写。提醒、警告、纠偏一律以
  *transient*（瞬态）消息注入，不进入历史 —— 于是缓存的公共前缀能跨轮存活。
- **完成状态靠核验，不靠措辞。** 任务原文里写明的必交产物（包括「≥300 字节」
  「至少 8 个断言」「冻结夹具禁止修改」）会在回合结束前被确定性检查。模型说
  「已完成」不构成证据。长任务会存检查点转后台续跑，不会把 HTTP 请求一直挂住。

## 快速开始（安全的第一跑）

### 环境要求

- **Node.js** >= 20 —— CI 覆盖 Node 22 与 24，推荐 24
- **pnpm 或 npm 二选一** —— `setup.sh` / `setup.ps1` 会自动探测 pnpm
  （直接调用 → `corepack pnpm` → `npm install -g pnpm@10`），缺失时自动装好。
  仓库使用 pnpm 的 `workspace:*` 协议，npm 单独无法安装工作区，脚本已替你处理。

### 1. 安装（一条命令）

macOS / Linux / WSL / Git Bash：

```bash
git clone https://github.com/chydroid/EvoClaw.git
cd EvoClaw
./setup.sh                # 装依赖 + 生成 .env（随机令牌/密钥）+ 构建
```

Windows PowerShell：

```powershell
git clone https://github.com/chydroid/EvoClaw.git
cd EvoClaw
.\setup.ps1               # 同样的步骤，PowerShell 版
```

两个脚本都是幂等的，**不会覆盖已有的 `.env`**。脚本会生成两个独立的随机值并写入
安全的第一跑配置：

```dotenv
EvoClaw_HOST=127.0.0.1          # 仅本机可访问 —— 第一次运行最安全
EvoClaw_PORT=27788              # 注意大小写混写；EVOCLAW_PORT 不会被读取
WEB_UI_TOKEN=<随机值>           # 由 setup 生成
JWT_SECRET=<随机值>             # 由 setup 生成
```

> 仅在可信机器上才把 `WEB_UI_TOKEN` 留空。`JWT_SECRET` 至少 16 字符；`.env` 不要提交到 git。
> 想手动配置？参见 `.env.example`，或运行 `./setup.sh --check` 只体检环境、不改任何东西。

### 2. 启动并登录

```bash
./evoclaw.sh start        # macOS / Linux / WSL / Git Bash —— 后台启动 + 健康检查
```

```powershell
.\evoclaw.ps1 start       # Windows —— 行为一致
```

打开 **http://127.0.0.1:27788**（或你的 `.env` 里 `EvoClaw_PORT` 指定的端口），
把 `.env` 中 `WEB_UI_TOKEN` 的值粘贴进登录框并回车。UI 会把它写进 cookie
（`web_ui_token`，24 小时）。API 调用请带 `Cookie: web_ui_token=<令牌>`；
CLI 会从环境变量或 `.env` 自动读取 `WEB_UI_TOKEN`。

日常操作（两个平台动词一致）：

| 操作 | Bash | PowerShell |
|---|---|---|
| 启动 | `./evoclaw.sh start` | `.\evoclaw.ps1 start` |
| 停止 | `./evoclaw.sh stop` | `.\evoclaw.ps1 stop` |
| 重启 | `./evoclaw.sh restart` | `.\evoclaw.ps1 restart` |
| 状态 / 健康检查 | `./evoclaw.sh status` | `.\evoclaw.ps1 status` |
| 终端 TUI | `./evoclaw.sh tui` | `.\evoclaw.ps1 tui` |
| CLI 命令 | `./evoclaw.sh cli --help` | `.\evoclaw.ps1 cli --help` |
| 跟踪日志 | `./evoclaw.sh logs` | `.\evoclaw.ps1 logs` |
| 更新（拉取 + 重建） | `./evoclaw.sh update` | `.\evoclaw.ps1 update` |
| 删除（停止 + 清理数据/依赖） | `./evoclaw.sh remove` | `.\evoclaw.ps1 remove` |

`remove` 会停服务并删除 `node_modules`、`dist/` 与 `data/`，但保留源码与 `.env` ——
彻底卸载请手动删除整个目录。

> 底层 `start`/`cli` 仍走 `scripts/launch.mjs`，所以 `pnpm start` /
> `pnpm cli tui` 也照常可用。脚本只是补上了自动发现、后台进程管理与基于端口的健康检查。

#### 从 GitHub 更新（R40）

源码部署可用 CLI 完成「检查 → 应用 → 回滚」闭环（对标 Hermes / OpenClaw，检测到新版本**只提示不静默安装**）：

```bash
./evoclaw.sh cli update status            # 当前版本 / 分支 / dirty / ahead / behind
./evoclaw.sh cli update --check           # 显式 fetch 远端并检查
./evoclaw.sh cli update --yes             # 应用：ff-only → pnpm install → pnpm build
./evoclaw.sh cli update rollback --yes    # 回退到上一次成功更新的起点（需确认）
./evoclaw.sh restart                      # 更新后重启服务
```

通道：`stable`（main，默认）、`beta`、`dev`，用 `--channel <name>` 或环境变量 `EVOCLAW_UPDATE_CHANNEL` 指定。
安全门：工作区 dirty 或本地领先远端时拒绝更新，绝不覆盖本地提交；`.env`、`data/` 不进入更新事务。
每次尝试写入 `data/updates/receipt-*.json` 与 `latest.json`；Web UI「状态」页展示版本与最近回执，也可通过
`GET /api/update/status`、`POST /api/update/check|apply|rollback`（apply/rollback 需 `confirm:true` 且需鉴权）访问。
`./evoclaw.sh update` 已封装为同一 CLI 流程。

### 4. 配置第一个模型

Web UI → **LLM** 选项卡：启用一个提供商，填入 **API Key**，选择 **Model**，点击 **Save All**。
任何 OpenAI 兼容端点都能用：填好该提供商的 **Base URL** 与模型名即可。
本地模型可装 [Ollama](https://ollama.com)，Base URL 用 `http://localhost:11434/v1`。

### 5. 试一个带明确契约的任务

在聊天里发：

```text
创建 data/workspace/summary.md，包含三节（概览 / 发现 / 下一步），文件至少 300 字节。
不要修改其他文件。如果做不到，如实说明。
```

收尾器会在汇报完成前核验指定的产物与门槛。如果中间有步骤失败，回复会说明
「改了什么 / 验证了什么 / 还剩什么」，而不只是一句「已完成」。

### 验证安装

```bash
pnpm build       # 必须先跑 —— 包之间引用彼此的构建产物
pnpm typecheck   # 全包 tsc --noEmit
pnpm test        # 经 scripts/vitest-runner.mjs 跑 vitest
```

## 鉴权与安全使用

### 鉴权机制

除 `/health`、`/api/health`、`/api/status`、`/api/bootstrap`、公开的技能目录、
登录端点与静态 UI 资源外，网关路由一律要求鉴权。两种方式：

| 方式 | 做法 |
|---|---|
| Web UI 令牌 | 在 `.env` 设置 `WEB_UI_TOKEN`，粘贴到 Web UI 登录框，或访问一次 `http://127.0.0.1:27788/?token=<令牌>`（服务端写入 httpOnly cookie）。API 调用用 `Cookie: web_ui_token=<令牌>` 或 `Authorization: Bearer <JWT>`。 |
| JWT | `POST /api/auth/login {username,password}` 返回 24 小时 JWT，以 `Authorization: Bearer <令牌>` 发送。 |

**上线前必读的限制**：`/api/auth/login` 与 `/api/auth/register` 只校验凭证的*格式*，
并不对照账号存储验证密码。请把 JWT 路径当作开发便利，**不是**生产身份边界。
正式部署请设置 `WEB_UI_TOKEN`，并把服务放在带 TLS 的认证反向代理后面；不要直接暴露到公网。

### 安全优先清单

| # | 实践 | 原因 |
|---|---|---|
| 1 | 本地使用时 `EvoClaw_HOST=127.0.0.1`；远程访问走反向代理 | Agent 能跑 shell、写文件，不能是开放端点 |
| 2 | 生成全新的 `JWT_SECRET` 与 `WEB_UI_TOKEN`；不要复用 `.env.example` 的值 | 占位密钥和默认 `admin`/`admin` 凭证是公开信息 |
| 3 | 仅在**配合 HTTPS** 时设置 `NODE_ENV=production` | 它会让 cookie 带 Secure 并隐藏错误详情；纯 HTTP 下 Secure cookie 不会发送 |
| 4 | API Key 放在 `.env` 或 UI 密钥库；不要贴进对话 | 对话文本会进入模型上下文与会话历史 |
| 5 | 在 Web UI 安全设置里要求 shell / 破坏性工具审批 | `general` 档会按设计拦截多行 shell（`newline_injection`）；先用 `file_write` 写脚本再执行 |
| 6 | 只安装可信来源的技能；市场扫描降低风险但不是保证 | 技能安装脚本是可执行代码 |
| 7 | MCP 桥默认屏蔽 `shell_exec`、`execute_code`、`file_write`、`file_delete`、`video` | 需要这些能力时走 Web UI 或 CLI 的 Agent 通道 |
| 8 | 不要设置 `EVOCLAW_AUTO_COMMIT` | 自动提交默认关闭；共享仓库里开启不安全 |
| 9 | Docker 只发布到回环地址：`-p 127.0.0.1:27788:27788`，并挂载私有 `data/` 卷 | `-p 27788:27788` 会绑定所有网卡 |
| 10 | 漏洞按 [SECURITY.md](SECURITY.md) 私下报告 | 不要为可利用漏洞开公开 Issue |

## 核心能力

| 领域 | 内容 |
|---|---|
| 对话 | 多提供商、流式、上下文压缩、MoA 多模型委员会、模型故障转移 + 凭证池轮转 |
| 任务执行 | 可跨重启的后台持久任务、检查点、预算感知收尾、循环/重复调用检测、子 Agent 委派 |
| 交付核验 | 从任务原文抽取必交产物契约、字节数/断言数门槛、冻结输入快照→归档→还原、回执↔声称对账、如实收尾 footer |
| 完成汇报 | 多步任务的收尾必答「改了什么 / 验证过什么 / 还剩什么」，事实取自真实执行记录；只回「任务已完成」这类空洞标签不算汇报 |
| 电脑操作 | Windows / macOS / Linux 原生后端，外加可选 robotjs / nut.js；统一按键白/黑名单、X11 keysym 映射、SendKeys 转义、显示类型识别（X11/Wayland）、截图验证阶梯、REST 与工具层同判 |
| 技能 | 11 个内置 + 26 个可选技能、市场安装/搜索、安全扫描、SkillCurator 生命周期（内容寻址账本 + 回滚） |
| 工具 | 60 个核心工具，多数以 action 复用；可选 Playwright 浏览器、Office 文档、媒体（TTS/STT/图像/视频）、桌面控制、工具搜索 |
| 渠道 | 微信、微博、飞书、钉钉、QQ、Telegram、WhatsApp、Discord、Slack、Matrix，外加 REST、WebSocket、MCP、A2A、ACP/IDE |
| 记忆 | L0–L3 分层记忆、长短期存储、FTS5 全文（支持 CJK）、向量/语义检索、RAG 管道、用户建模 |
| 自进化 | 经验蒸馏、强化反馈、遗传搜索、A/B 测试、技能自动生成（沙箱内评估） |
| 安全 | 命令审批与白名单、路径/SSRF 防护、密钥脱敏、审计轨迹、启动安全审计、MCP 工具投毒扫描、OSV 供应链检查 |
| 运维 | 进程监督、关闭取证、队列排空控制、轮转日志、Prometheus `/metrics`、OTLP 追踪导出 |

## 架构

```
浏览器 / CLI / 聊天渠道 / IDE(MCP) / A2A
                 │
        网关层  (Express + WS + MCP + 渠道适配器)
                 │
             EventBus  (解耦的发布订阅)
                 │
   ┌─────────────┼──────────────┬─────────────┐
 Agent          Memory        Evolution     Security
 (编排、执行器、  (L0–L3、RAG、 (蒸馏、遗传、  (治理、审计、
  DAG、MoA)      FTS5、向量)     A/B)          RBAC、策略)
   └─────────────┴──────────────┴─────────────┘
                 │
        基础设施 (消息队列、进程管理、文件系统、日志、浏览器)
```

关键模式：`ServiceRegistry` 做 IoC/DI、Actor 模型做并发、DAG 做任务分解，
以及夹在「模型最后一条消息」和「用户」之间的确定性核验层。

### 包结构

| 包 | 职责 |
|---|---|
| `packages/core` | 类型、`ServiceRegistry`、`EventBus`、`ConfigManager`、插件管理、功能开关 |
| `packages/agent` | 任务编排、Agent/模型执行器、会话、上下文引擎、压缩、委派引擎、DAG/MoA |
| `packages/gateway` | 网关服务、渠道管理与适配器、协议处理、MCP、鉴权、流式 |
| `packages/skills` | 技能管理、市场注册表、Curator、调度器、索引 |
| `packages/memory` | 记忆中枢、语义/向量存储、FTS5、RAG、记忆 Provider |
| `packages/security` | 安全治理、审计中心、RBAC、租户隔离、工具策略、各类扫描器 |
| `packages/evolution` | 进化引擎、经验蒸馏、遗传引擎、A/B 测试 |
| `packages/infrastructure` | 消息队列、进程管理、文件系统、日志、浏览器控制、可观测性 |
| `packages/scheduler` | Cron 调度与计划管理 |
| `packages/reporting` | 报告生成 |
| `packages/intelligence` | 任务分类与技能编排 |
| `packages/plugin-sdk` | 插件/工具开发 SDK |
| `packages/email` | 邮件客户端 |
| `packages/web-ui` | React 19 + Vite 前端（59 个页面，可安装为 PWA） |
| `packages/claude-code-tools` | Claude Code 工具集成 |

应用：`apps/server`（主入口，端口 27788）、`apps/cli`（`evoclaw`/`openclaw` CLI）、
`apps/mcp-server`（stdio MCP 桥，让 IDE 使用 EvoClaw 的工具）。

## 工具

启动时注册 60 个工具（MCP 的 `tools/list` 实测返回同样是 60 个）。多数是
**action 复用型** —— 一个工具多种行为 —— 这样工具载荷能保持精简、对缓存友好：

```text
file_write(action=create|modify|edit)   shell_exec      execute_code
browser_*(navigate|act|screenshot|…)    web_search(action=search|research|browser)
web_fetch   document(action=docx|xlsx|pptx)   memory   todo_list   scheduler
skill_manage|skill_list|skill_view      delegate_task  kanban   verify_project
text_to_speech  audio_to_text  image_generate  video  vision_analyze
```

`computer_use` 只在有桌面后端（native / nut.js / robotjs）时出现 —— 它由 `checkFn`
门控，无头服务器永远不会暴露它。原生后端保持零新增依赖：Windows 用
PowerShell/.NET + `user32`，macOS 用 `screencapture` + `cliclick`，Linux 用
`xdotool` + `scrot` + `wmctrl`。core 共享层统一按键白/黑名单与坐标、资源上限；
截图验证用诊断阶梯区分「画面无变化」和「截图不可用」；REST 端点与 Agent 工具路径
共用同一套校验规则。
走 MCP 桥时，`shell_exec`、`execute_code`、`file_write`、`file_delete`、`video`
会被额外屏蔽；这些请走 Web UI 或 CLI 的 Agent 通道。

可选能力由依赖决定：浏览器工具需要 Playwright，本地嵌入需要 `@huggingface/transformers`，
FTS5 需要 `better-sqlite3`。缺依赖时该工具被禁用，而不是让请求整体失败。

## CLI

共 53 个命令。以下均为实测可用的命令面（`pnpm cli <command>`）：

```bash
# 初始化与诊断
pnpm cli setup                       # 创建基础配置与工作区目录
pnpm cli onboard                     # 交互式引导
pnpm cli health [--json]             # 网关健康检查
pnpm cli status [--all]              # 服务与系统状态
pnpm cli doctor [--fix] [--deep]     # 诊断与自动修复

# Agent
pnpm cli agent -m "总结 ./README.md"
pnpm cli chat                        # 交互式 REPL
pnpm cli sessions                    # 列出会话

# 模型与配置
pnpm cli models list [provider]
pnpm cli models set openai/gpt-4o
pnpm cli config list
pnpm cli config get llm
pnpm cli config set llm.defaultProvider openai

# 技能
pnpm cli skills search <query>
pnpm cli skills install <slug>
pnpm cli skills list
pnpm cli skills list-optional        # 26 个可选技能
pnpm cli skills install-optional <name>

# MCP（既能当客户端，也能当服务端）
pnpm cli mcp list
pnpm cli mcp external list           # EvoClaw 消费的外部 MCP server
pnpm cli mcp external add firecrawl '{"type":"stdio","command":"npx","args":["-y","firecrawl-mcp"]}'
pnpm cli mcp oauth login <server>    # OAuth（PKCE / device code）
pnpm cli mcp serve                   # 把 EvoClaw 工具以 stdio 暴露给 IDE

# 渠道与安全
pnpm cli channels list
pnpm cli channels capabilities
pnpm cli security audit
pnpm cli secrets list                # 值始终打码
```

完整清单见 `pnpm cli --help`。`--json`、`--profile <name>`、`--dev`、`--log-level`
是全局参数。

#### 流式 TUI（`pnpm cli tui`）

`pnpm cli tui`（别名 `terminal`）是行式流式聊天客户端：token 增量实时上屏，每轮结束显示
摘要（耗时 / token / 上下文 / 本轮工具）。对标 hermes 的便携增强：Tab 补全斜杠命令 / 模型 id /
`@路径` 文件、持久化输入历史（过滤疑似凭证）、`\` 与 Ctrl+O 续行、Ctrl+S 草稿暂存/取回、
Ctrl+G 调用 `$EDITOR`、Ctrl+L 清屏、Ctrl+K 立即发送队列下一条、Shift+Tab 查看自动执行策略、
双击 Esc 丢弃草稿、`!cmd` 本地执行（过滤敏感环境变量）、流式中排队消息、完成响铃。

轮次渲染分「进度区 + 正文区」：状态/工具事件归入进度区，正文开始后不再插入状态，避免
状态刷屏与正文串联。推理原文默认隐藏，`/reasoning on|off` 切换；`/usage` 查看本轮上下文，
状态行实时刷新 `ctx N%`（与 hermes 同款阈值着色）。命令包括 `/sessions`、`/switch`、
`/history [N]`、`/new`、`/cancel`、`/status`、`/model`（实时列出/查询/切换）、`/queue`
（list/clear/rm/add）、`/stash [clear]`、`/approvals [list|approve ID|deny ID]`、`/reasoning`、
`/usage`、`/tools [查询]`、`/agents`、`/compactions`、`/retry`、`/delete <id>`、`/copy`、
`/paste`、`/edit`、`/bell`、`/yolo`（策略说明，需 WebUI 配置）。忙时查询/控制类斜杠命令立即执行
（不排队），仅产生新推理的命令入队。Ctrl+C 三态：清草稿 → 中断当前轮次 → 强制退出
（2 秒内再按一次）。中断会先请求服务端取消，避免任务转入后台续跑；沿用 WebUI 令牌
（`WEB_UI_TOKEN`）。

## REST API

约 360 条 `/api/*` 路由。代表性的一部分：

| 端点 | 方法 | 用途 |
|---|---|---|
| `/health`、`/api/health` | GET | 存活/就绪检查，含各子系统明细 |
| `/api/auth/login` | POST | 凭证换 JWT（注意上文所述限制） |
| `/api/chat` | POST | 发送消息（软超时转后台持久任务；需鉴权） |
| `/api/chat/resume` | POST | 恢复会话 |
| `/api/durable-tasks`、`/api/durable-tasks/:id` | GET | 后台任务状态 |
| `/api/workspace` | GET/POST | 读取或切换运行时工作区 |
| `/api/system/services` | GET | 服务注册表状态 |
| `/api/config/llm`、`/api/config/channels` | GET/PUT | 提供商与渠道配置 |
| `/api/skills` | GET | 已安装技能（列表公开；变更操作需鉴权） |
| `/api/marketplace/search` | GET | 技能市场（公开，只读） |
| `/api/memory/search?q=` | GET | 语义记忆搜索 |
| `/api/evolution/dashboard` | GET | 进化指标 |
| `/api/feature-flags` | GET | 功能开关状态 |
| `/api/kanban/*` | GET/POST | 多 Agent 工作队列 |
| `/metrics` | GET | Prometheus 指标（需鉴权） |

## 配置

`.env` 中的关键变量（完整带注释的清单见 `.env.example`）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `EvoClaw_PORT` | `27788` | HTTP 端口（注意大小写混写 —— 全大写 `EVOCLAW_PORT` **不会**被读取） |
| `EvoClaw_HOST` | `0.0.0.0` | 绑定地址；仅本机可设 `127.0.0.1` |
| `JWT_SECRET` | — | JWT 签名密钥，**务必修改**；短于 16 字符会打印告警 |
| `WEB_UI_TOKEN` | — | Web UI/API 令牌；留空会放开大部分 API 令牌鉴权 —— 仅限本机 |
| `EVOCLAW_ADMIN_USER` / `EVOCLAW_ADMIN_PASSWORD` | 非生产环境 `admin`/`admin` | `/api/auth/login` 接受的凭证字段；见上文限制 |
| `NODE_ENV` | — | `production` 让 cookie 带 Secure 并隐藏错误详情；务必配合 HTTPS |
| `ALLOW_NO_AUTH` | — | `WEB_UI_TOKEN` 为空时，`true` 会放宽 Web UI 外壳检查 |
| `CHAT_TIMEOUT_MS` | `360000` | 软超时：存检查点 + 转后台续跑并先返回 `⏳` 回复；`0` 关闭 |
| `EvoClaw_EVOLUTION_ENABLED` | `true` | 进化引擎 |
| `EvoClaw_MCP_ENABLED` | `true` | MCP 协议 |
| `EvoClaw_REST_ENABLED` | `true` | REST API |
| `CORS_ORIGINS` | — | 允许的来源 |
| `RATE_LIMIT_MAX` | `100` | 每个窗口的请求上限 |
| `EVOCLAW_OTLP_ENDPOINT` | — | OTLP/HTTP 追踪导出 |
| `EVOCLAW_MARKETPLACE_REGISTRY_URL` | 镜像站 | 技能市场注册表 |
| `EVOCLAW_AUTO_COMMIT` | 未设置 | 设为 `1` 才在任务后自动提交（默认关闭） |

## 项目结构

```
EvoClaw/
├── apps/
│   ├── server/          # 主入口（EvoClawServer，端口 27788）
│   ├── cli/             # evoclaw / openclaw CLI（53 个命令）
│   └── mcp-server/      # 给 IDE 用的 stdio MCP 桥
├── packages/            # 15 个工作区包（见上表）
├── scripts/             # launch.mjs、vitest 运行器、发布/OSV 工具
├── docs/                # 插件开发指南 + Hermes/OpenSpace 对齐记录
└── data/                # 运行时状态：工作区、技能、会话、检查点
```

## 开发

```bash
pnpm build        # typecheck/test 之前必须先跑
pnpm typecheck
pnpm test         # 9171+ 个测试
pnpm test:watch
pnpm lint         # eslint flat config（仓库存在既有的历史告警）
```

`pnpm dev` 会在每个包里跑 `tsc --watch`，并为 Web UI 启动 Vite。Vite 开发服务器把
`/api` 代理到 `EvoClaw_PORT`（从环境变量或根 `.env` 读取）。

约定：TypeScript strict ESM（NodeNext）、Vitest、禁用 `any`、持久状态一律原子写
（`atomicWriteFileSync`）、cron/会话状态用跨进程锁、注释与文档用中文、提示历史只追加。

## Docker

```bash
docker build -t evoclaw .
docker run -p 127.0.0.1:27788:27788 --env-file .env -v evoclaw-data:/app/data evoclaw
```

或用 Compose（默认拉 `ghcr.io/chydroid/evoclaw:latest`）：

```bash
docker compose up -d
```

镜像基于 `node:24-alpine`，暴露 `27788`，对 `/health` 做健康检查。如果 `.env` 改了
`EvoClaw_PORT`，请同步修改发布的端口映射。

## 常见问题

| 现象 | 处理 |
|---|---|
| `pnpm: command not found` | `npm install -g pnpm@10`（或 `corepack enable`） |
| `pnpm start` 报 `chcp: not found` | 这是旧版本检出 —— 现在由 `scripts/launch.mjs` 跨平台启动 |
| 端口被占用 | 改 `EvoClaw_PORT`，或 `lsof -i :27788` / `netstat -ano \| findstr :27788` 后结束进程 |
| Web UI 401 或白屏 | 把 `WEB_UI_TOKEN` 的值填进登录框（或用 `?token=`）；看浏览器控制台 |
| `pnpm dev` 时界面接口全失败 | 确认后端跑在 `EvoClaw_PORT` 上；代理目标取自环境变量/`.env` |
| 拉取后构建失败 | `pnpm clean && pnpm install && pnpm build` |
| 浏览器工具不可用 | `pnpm add playwright -F @evoclaw/infrastructure && pnpm exec playwright install chromium` |
| 多行 shell 命令被拦 | `general` 安全档的预期行为：先用 `file_write` 写脚本再执行，或在 Web UI 调高策略 |
| 测试出现 ENOENT 风暴 | 测试清理时不要递归删除临时目录根；详见 `docs/` 中的相关记录 |

## 贡献

欢迎 Issue 与 PR —— 见 [CONTRIBUTING.md](CONTRIBUTING.md)。
提交前请跑 `pnpm build && pnpm typecheck && pnpm test`。

## 安全

漏洞请按 [SECURITY.md](SECURITY.md) 私下报告。切勿提交 `.env`。
JWT 路径的当前限制见上文「鉴权与安全使用」。

## 许可证

[MIT](LICENSE)

---

详细版本历史见 [CHANGELOG.md](CHANGELOG.md)。
