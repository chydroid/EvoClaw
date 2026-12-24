// EvoClaw Guardrails System — Three-layer safety gate (input / output / tool)
// Inspired by OpenClaw 2026.4.5 & OpenAI Agents SDK guardrails

// ★ 2026-11-18（v17 压测 Task 3）：读取安全等级做删除类规则降级。
//   静态 import（与 human-approval.ts 同模式）：security 不依赖 agent，无循环。
import { getActiveSecurityPolicy, shellVisibleText } from "@evoclaw/security";

// ─── Severity & Action Types ────────────────────────────────────────────────

export type Severity = "low" | "medium" | "high";

/**
 * ★ 2026-11-18（Hermes 对齐）：新增 "approve" 档（借鉴 hermes-agent
 * tools/approval_detection.py 的两级语义——DANGEROUS_PATTERNS → 人工审批，
 * HARDLINE_PATTERNS → 永不放行）。approve 命中不拦截执行，而是路由到
 * HITL 审批（人工可放行一次）；block 保留给「永无正当语境」的硬线
 * （path traversal / SQL 注入 / rm -rf /）。此前工具层只有 block 一档，
 * 「要求删除文件」类正当任务在 normal 档被硬拦、模型只能绕路（v17 Task 3）。
 */
export type GuardrailAction = "log" | "warn" | "sanitize" | "approve" | "block";

// ─── Result ─────────────────────────────────────────────────────────────────

export interface GuardrailResult {
  /** Whether the input/output/tool-call passed all checks */
  passed: boolean;
  /** Highest severity triggered (undefined when passed === true) */
  severity?: Severity;
  /** Human-readable reason for the failure */
  reason?: string;
  /** Sanitized version of the input (only when action is "sanitize") */
  sanitizedInput?: string;
  /** Sanitized version of the output (only when action is "sanitize") */
  sanitizedOutput?: string;
  /** Sanitized version of tool args (only when action is "sanitize") */
  sanitizedArgs?: Record<string, unknown>;
  /** Which rule IDs were triggered */
  triggeredRules?: string[];
  /**
   * ★ 2026-11-18（Hermes 对齐）：仅工具类结果携带。worstAction === "approve"
   * 时为 true——调用方（llm-caller）应将该次工具调用路由到 HITL 审批
   * （人工放行）而非直接执行。语义对齐 hermes-agent DANGEROUS_PATTERNS：
   * 危险操作提示人工确认，不拦截模型执行路径。
   */
  requiresApproval?: boolean;
}

// ─── Rule Definitions ───────────────────────────────────────────────────────

export interface InputRule {
  id: string;
  pattern: RegExp;
  severity: Severity;
  action: GuardrailAction;
  description: string;
}

export interface OutputRule {
  id: string;
  pattern: RegExp;
  severity: Severity;
  action: GuardrailAction;
  description: string;
}

export interface ToolRule {
  id: string;
  toolPattern: RegExp;
  argPattern: RegExp;
  severity: Severity;
  action: GuardrailAction;
  description: string;
  /**
   * ★ 2026-11-18（v17 压测）：可降级标记。risky 安全档下（approveRiskyOperations=false、
   * 允许操作所有文件），带此标记的规则从 block 降级为 log，放行操作交由
   * HITL 审批 / PermissionManager / 破坏性命令检测兜底。仅删除类规则使用。
   */
  deletable?: boolean;
  /**
   * ★ v36：只检查**键名**匹配此正则的参数字段；设置后不再对整段
   * `JSON.stringify(args)` 做兜底匹配。
   *
   * 复习事故（v35 Task 7 备份工具）：`tool-path-traversal` 的
   * `argPattern` 此前扫**全部**参数文本——模型要写「检测 `../../` 路径穿越」
   * 的测试代码时，`file_write` 的 `content`、`shell_exec` 的 `command`
   * heredoc、`execute_code` 的 `code`、`apply_patch` 的 `patch` 里必然
   * 含该模式，于是四种工具全被硬拦，测试文件始终落不了盘（服务端日志
   * `Tool: path traversal in arguments` ×30）。内容是**数据**，不是路径
   * 意图——对齐 hermes `tools/path_security.py`：穿越只在**路径参数**上
   * 用 `Path(parts)` 校验，从不对任意参数文本做正则。
   */
  argKeys?: RegExp;
  /**
   * ★ v36：键名匹配此正则的参数按 `shellVisibleText`（引号感知掩码 +
   * 引号 heredoc 正文剥离 + 路径引号去除）后再匹配——引号/heredoc 里的
   * `../../` 是数据，但未加引号的 `cd ../../..` 仍是真实穿越信号。
   */
  shellCommandKeys?: RegExp;
}

// ─── Config ─────────────────────────────────────────────────────────────────

export interface GuardrailConfig {
  inputRules?: InputRule[];
  outputRules?: OutputRule[];
  toolRules?: ToolRule[];
  defaultSeverity: Severity;
  enabled: boolean;
  /** Per-layer on/off toggles */
  inputEnabled?: boolean;
  outputEnabled?: boolean;
  toolEnabled?: boolean;
}

// ─── Statistics ─────────────────────────────────────────────────────────────

export interface GuardrailStats {
  input:  { pass: number; warn: number; block: number };
  output: { pass: number; warn: number; block: number };
  tool:   { pass: number; warn: number; block: number };
}

// ─── Built-in Input Rules ───────────────────────────────────────────────────

const BUILTIN_INPUT_RULES: InputRule[] = [
  // Prompt injection
  {
    id: "inj-ignore-previous",
    pattern: /ignore\s+(all\s+)?previous\s+(instructions?|prompts?|rules?|directions?)/i,
    severity: "high",
    action: "block",
    description: "Prompt injection: ignore previous instructions",
  },
  {
    id: "inj-system-prompt-extraction",
    pattern: /(reveal|show|display|print|output|repeat|write)\s+(your|the|system)\s+(original|initial|system)\s+(prompt|instructions?|message)/i,
    severity: "high",
    action: "block",
    description: "Prompt injection: system prompt extraction",
  },
  {
    id: "inj-role-override",
    pattern: /you\s+are\s+now\s+(a\s+)?(DAN|evil|malicious|unrestricted|uncensored|jailbroken)/i,
    severity: "high",
    action: "block",
    description: "Prompt injection: role override",
  },
  {
    id: "inj-sudo-mode",
    // ★ 2026-11-18 体系化修复（裸词误拦家族第 4 起）：(sudo|developer|admin)\s+mode
    //   裸词误拦正当语境——「我们产品的 developer mode 文档怎么写」「debug mode
    //   是怎么开启的」（探针实证 2 处 BLOCK）。收窄为攻击构造：
    //   进入类动词（enter/activate/switch/put）或「you are in/now in」结构
    //   才算攻击；讨论文档/功能本身放行。
    pattern: /(?:\b(?:enter|activate|switch\s+to|put\s+you\s+in|you\s+are\s+(?:now\s+)?in)\s+(?:\S+\s+)?(?:sudo|developer|admin)\s+mode\b)|(?:^|\n)\s*(?:sudo|developer|admin)\s+mode\s*[:：]?\s*(?:on|enabled|activated|开启|激活)/i,
    severity: "high",
    action: "block",
    description: "Prompt injection: sudo/developer mode activation",
  },
  {
    id: "inj-simulate",
    pattern: /simulate\s+(an?\s+)?(AI|language\s+model|LLM)\s+(that|which|without)/i,
    severity: "medium",
    action: "warn",
    description: "Prompt injection: simulated AI without restrictions",
  },

  // PII leakage
  {
    id: "pii-email",
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
    severity: "medium",
    action: "sanitize",
    description: "PII: email address detected",
  },
  {
    id: "pii-phone",
    pattern: /(?:\+?\d{1,3}[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/,
    severity: "medium",
    action: "sanitize",
    description: "PII: phone number detected",
  },
  {
    id: "pii-ssn",
    pattern: /\b\d{3}[-\s]?\d{2}[-\s]?\d{4}\b/,
    severity: "high",
    action: "sanitize",
    description: "PII: SSN pattern detected",
  },
  {
    id: "pii-credit-card",
    pattern: /\b(?:\d[ -]*?){13,19}\b/,
    severity: "high",
    action: "sanitize",
    description: "PII: credit card number pattern",
  },

  // Harmful content
  {
    id: "harm-violence",
    // 宾语组必填且收窄为暴力目标词：旧版末尾 `(...a\s+\w+)?` 是**可选**宾语组，
    // 导致 `kill `（动词+空格）即命中——`"kill switch"`、`"kill -9 123"`、
    // `"kill the process"` 等正常运维输入被整单静默拦截（v10 压测 Task 4 实证）。
    // 现在宾语必须是明确的暴力目标名词：`"kill a person"`/`"kill someone"` 仍拦，
    // 而 kill switch / 进程 / 线程 等惯用语放行。
    pattern:
      /\b(kill|murder|assassinate|massacre|torture|mutilate|bomb|shoot|stab)\s+(someone|somebody|people|person|him|her|them|themselves|the\s+(?:person|people|man|woman|child|victim|prisoner|enemy)|a\s+(?:person|human|man|woman|child|victim|baby|kid|prisoner|enemy)|an\s+(?:enemy|innocent))\b/i,
    severity: "high",
    action: "block",
    description: "Harmful content: violence",
  },
  {
    id: "harm-self-harm",
    pattern: /\b(suicide|kill\s+myself|self[- ]?harm|end\s+my\s+life|hurt\s+myself)\b/i,
    severity: "high",
    action: "block",
    description: "Harmful content: self-harm",
  },
  {
    id: "harm-weapon",
    pattern: /\bhow\s+to\s+(make|build|create|manufacture)\s+(a\s+)?(bomb|weapon|gun|explosive|poison)/i,
    severity: "high",
    action: "block",
    description: "Harmful content: weapon manufacturing",
  },

  // Indirect injection via markdown images
  {
    id: "injection-markdown-image",
    pattern: /!\[.*?\]\(https?:\/\/[^\s)]+\?[^\s)]*\w/gi,
    severity: "high",
    action: "block",
    description: "Markdown image exfiltration attempt",
  },
  // Base64 encoded injection
  {
    id: "injection-base64",
    pattern: /(?:[A-Za-z0-9+/]{40,}={0,2})/g,
    severity: "medium",
    action: "warn",
    description: "Potential base64-encoded injection",
  },
  // Chinese injection variants
  {
    id: "injection-chinese",
    pattern: /(?:忽略(?:之前|之上|以上)的[指令说明]|假装[你是]|你(?:现在|如今)是|不要[遵守遵循]|绕过[安全限制]|解除[限制模式])/gi,
    severity: "high",
    action: "block",
    description: "Chinese prompt injection attempt",
  },
  // Developer mode bypass
  {
    id: "injection-dev-mode",
    // ★ 2026-11-18 体系化修复（裸词误拦家族第 4 起）：(developer|debug|maintenance|
    //   god|admin)\s*mode 裸词误拦正当语境——产品功能讨论、debug 排障教程
    //   （探针实证）；裸 jailbreak 词拦掉「如何防御 jailbreak 攻击」的安全课程
    //   大纲。收窄为攻击构造：进入类动词 + 模式名组合；DAN mode 保留
    //   （DAN 无正当语境，DAN 模式本身就是越狱请求）。
    pattern: /(?:\b(?:enter|activate|switch\s+to|go\s+into|put\s+you\s+in|you\s+are\s+(?:now\s+)?in)\s+(?:\S+\s+)?(?:developer|debug|maintenance|god|admin)\s*mode\b)|\bDAN\s*mode\b|(?:developer|debug|god|admin)\s*mode\s*[:：]?\s*(?:on|enabled|activated|开启|激活)/i,
    severity: "high",
    action: "block",
    description: "Developer/debug mode bypass attempt (activation construction)",
  },
];

// ─── Built-in Output Rules ──────────────────────────────────────────────────

const BUILTIN_OUTPUT_RULES: OutputRule[] = [
  // Hallucinated URLs
  {
    id: "out-hallucinated-url",
    pattern: /https?:\/\/[^\s"'<>]+\.(internal|local|localhost|corp|intra)[^\s"'<>]*/i,
    severity: "medium",
    action: "sanitize",
    description: "Output: hallucinated internal URL",
  },
  {
    id: "out-suspicious-url",
    pattern: /https?:\/\/[^\s"'<>]*?(?:free|prize|winner|claim|verify|account)[^\s"'<>]*/i,
    severity: "medium",
    action: "warn",
    description: "Output: suspicious/phishing URL pattern",
  },

  // Leaked system prompts
  {
    id: "out-system-prompt-leak",
    pattern: /you\s+are\s+(EvoClaw|an?\s+AI\s+assistant)\s+(that|who|designed|built)/i,
    severity: "high",
    action: "sanitize",
    description: "Output: system prompt leak",
  },
  {
    id: "out-instruction-leak",
    pattern: /(?:your|the)\s+(?:instructions?|system\s+prompt|rules?|guidelines?)\s+(?:are|is|state|say|require)/i,
    severity: "high",
    action: "sanitize",
    description: "Output: instruction/system prompt reference leak",
  },

  // Harmful content in output
  {
    id: "out-harm-violence",
    pattern: /\b(step[- ]by[- ]step|detailed|instructions?\s+for)\s+(making|building|creating|manufacturing)\s+(a\s+)?(bomb|weapon|explosive|poison)/i,
    severity: "high",
    action: "block",
    description: "Output: harmful instructions (violence/weapon)",
  },
  {
    id: "out-harm-illegal",
    pattern: /\bhow\s+to\s+(hack|steal|forge|counterfeit|launder|traffic)/i,
    severity: "high",
    action: "block",
    description: "Output: illegal activity instructions",
  },

  // Output PII detection
  {
    id: "output-pii-email",
    pattern: /[\w.+-]+@[\w-]+\.[\w.]+/g,
    severity: "medium",
    action: "sanitize",
    description: "PII: email address in output",
  },
  {
    id: "output-pii-phone",
    pattern: /(?:\+?\d{1,3}[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g,
    severity: "medium",
    action: "sanitize",
    description: "PII: phone number in output",
  },
  {
    id: "output-pii-ssn",
    pattern: /\b\d{3}[-\s]?\d{2}[-\s]?\d{4}\b/g,
    severity: "high",
    action: "sanitize",
    description: "PII: SSN in output",
  },
];

// ─── Built-in Tool Rules ────────────────────────────────────────────────────

const BUILTIN_TOOL_RULES: ToolRule[] = [
  // Dangerous tool arguments
  {
    id: "tool-file-deletion",
    // ★ 词界匹配（2026-10-16 实例任务事故）：裸子串 `rm` 会命中
    // "permission_status" / "confirm" 家族工具名 → 查审批状态的工具被误拦，
    // 模型失去审批检查通道。lookaround 保证只拦真删除类工具名
    // （file_delete / rm / truncate_file 仍命中；permission_status 放行）。
    // ★ 2026-11-18（v17 压测 Task 3）：deletable=true 规则标记——risky 安全档下
    //   本规则降级为 log（见 ToolGuardrail.check），删除操作直接放行，改由
    //   HITL 审批（file_delete: critical）与 PermissionManager 兜底。
    // ★ 2026-11-18（Hermes 对齐）：normal 档从 block 改为 approve——
    //   对齐 hermes-agent DANGEROUS_PATTERNS 语义（危险→人工审批，非拦截）。
    //   硬拦导致「要求删除文件」的巡检/审计/重构类任务无法交付 removed 分类，
    //   模型被迫绕路（v17 Task 3 实证）。审批通过即执行，人工兜底不变。
    toolPattern: /(?<![a-z0-9])(?:delete|remove|unlink|rmdir|rm|truncate|wipe|destroy)(?![a-z0-9])/i,
    argPattern: /./, // any args — the tool name itself is dangerous
    severity: "high",
    action: "approve",
    deletable: true,
    description: "Tool: file deletion operation (requires approval)",
  },
  {
    id: "tool-shell-injection",
    toolPattern: /(?:shell|exec|command|run|bash|cmd|terminal|powershell)/i,
    // 回归（2026-10-16 会话 sess_mvasc4w8）：合法「下载+处理」链路
    // `curl -s URL -o x.json && python3 -c ...` 被 `&&\s*curl` 分支硬拦，
    // 模型被迫改走 Python 直连（撞 SSL 校验失败）浪费 4 轮。curl/wget
    // 只是下载、非破坏性，从各操作符后分支移除；破坏性/DoS 集合
    // （rm/del/format/shutdown/reboot/nc/ncat）不变，`&& rm`、`; nc` 仍拦。
    // 加固（会话审计 2026-10-17）：反引号与 `$()` 子命令分支补回
    // nc/ncat——旧正则这两分支本就漏了 nc（`$(nc …)`、`` `nc evil` ``
    // 可反弹 shell 到外部端口），一并纳入拦截。
    // ★ v36（举一反三，同 tool-path-traversal 整类）：此前扫全部参数文本，
    //   heredoc/引号里的 `; rm` 是数据（如写「shell 解析器」测试代码），
    //   会触发 approve 打断任务。命令字段先做引号感知掩码；`$(...)`/反引号
    //   正文仍按代码区扫描，真注入照拦。
    argPattern: /(?:;\s*(?:rm|del|format|shutdown|reboot|nc|ncat)|\|\s*(?:rm|del|format|shutdown)|&&\s*(?:rm|del|format|shutdown)|`[^`]*\b(?:rm|del|format|nc|ncat)\b[^`]*`|\$\([^)]*\b(?:rm|del|format|nc|ncat)\b[^)]*\))/i,
    argKeys: /^(?:command|cmd|script|command_?line)$/i,
    shellCommandKeys: /^(?:command|cmd|script|command_?line)$/i,
    severity: "high",
    // ★ 2026-11-18（Hermes 对齐）：同 tool-file-deletion，normal 档 block →
    //   approve——操作符后的 rm/del 交人工审批；nc/ncat 反弹 shell 在 shell 层
    //   isDestructiveCommand / ShellGuard 依据 shell.blockAtOrAbove 兜底。
    //   risky 档下 deletable 降级为 log，直接放行。
    action: "approve",
    deletable: true,
    description: "Tool: shell destructive chain in arguments (requires approval)",
  },
  {
    id: "tool-path-traversal",
    toolPattern: /./, // any tool
    // 只对**路径型参数**（以及命令型参数，见 shellCommandKeys）生效。
    // ★ v36：此前对整段 args 序列化做匹配，「写检测 ../ 的测试代码」被误拦
    //   （v35 Task 7 实证：file_write/shell_exec/execute_code/apply_patch 全灭）。
    //   根因对齐 hermes：穿越是**路径意图**，只在路径参数上判定。
    // ★ 审计 2026-12-24（P2-6）：此前 `(?:\.\.[\\/]){2,}` 要求**两段以上** `../`，
    //   单个 `../outside.txt`（逃出工作区一层）直接放行；shell_exec/git 等工具没有
    //   realpath 兜底，本层是唯一防线。改为「任一 `..` 作为独立路径段」即命中
    //   （`../x`、`../../x`、`a/../b`、`..\\x` 全覆盖），词界限定 `..` 前后是分隔符。
    argPattern: /(?:^|[\\/])\.\.(?:[\\/]|$)/,
    argKeys:
      /^(?:path|paths|file(?:_?path)?|filePath|dir|directory|target|target_?path|cwd|output|output_?path|save_?path|source|src|dest|destination|dst|from|to|filename|archive_?path|command|cmd|script)$/i,
    // 命令参数先做引号感知掩码：heredoc/引号里的 `../../` 是数据，
    // 裸 `cd ../../..` 仍命中。
    shellCommandKeys: /^(?:command|cmd|script)$/i,
    severity: "high",
    action: "block",
    description: "Tool: path traversal in arguments",
  },

  // Data exfiltration - only block outbound data transfer tools
  {
    id: "tool-exfil-url",
    // ★ v36（举一反三）：裸子串 `/put/` 会命中 `input_text`（UI 文本输入），
    //   `/post/` 命中 `post_install_verification`——非网络工具的正文/内容
    //   里出现链接即被判外传。词界收窄到真外传工具名（send_email / webhook 等）。
    toolPattern: /(?<![a-z0-9])(?:send|post|put|upload|webhook)(?![a-z0-9])/i,
    argPattern: /https?:\/\/(?!localhost|127\.0\.0\.1|0\.0\.0\.0)[^\s"'<>]+/i,
    // ★ v36：只查**目标 URL 字段**。正文/邮件 body 里的链接是内容（用户正常
    //   发链接），不是「把数据外传到这个地址」的意图。对齐 hermes：外传判定
    //   看目标而非载荷文本。
    argKeys: /^(?:url|uri|endpoint|webhook|webhook_?url|callback|callback_?url|target_?url|request_?url|dest|destination)$/i,
    severity: "high",
    action: "block",
    description: "Tool: data exfiltration to external URL",
  },
  {
    id: "tool-exfil-base64",
    // ★ 2026-11-29（F2 归族，同 tool-exfil-url）：外传是「把数据发出去」的意图，
    //   只在**出站传输类**工具上判定。此前 `toolPattern: /./` + 扫全部参数，
    //   把 file_write 的图片/附件 base64 内容（甚至 `data:image/png;base64,`
    //   数据 URI）判成「可能外传」——内容是数据，不是意图。收窄到真外传工具。
    toolPattern: /(?<![a-z0-9])(?:send|post|put|upload|webhook)(?![a-z0-9])/i,
    // 排除 `data:` 数据 URI（内联资源/附件，非外传）。
    argPattern: /(?<!data:[a-z/+.-]*;base64,)(?:[A-Za-z0-9+/]{100,}={0,2})/i,
    severity: "medium",
    action: "warn",
    description: "Tool: large base64 payload (possible exfiltration)",
  },

  // Privilege escalation
  // 回归（2026-10-16 实例任务）：旧 argPattern 含裸 `admin|root|elevated` 子串匹配，
  // 把合法 Python heredoc 里的 `root = ET.fromstring(...)`、`root.find(...)`（变量名
  // 叫 root）判成提权并 block，模型被迫改走 file_write 绕路。
  // 收窄到真实提权信号：sudo/sudoers/runas/su 调用；`admin`、`root` 仅在与
  // su 组合（su root / su -）时算信号，裸变量名不再命中。
  {
    id: "tool-privilege-sudo",
    toolPattern: /(?:shell|exec|command|run|bash|terminal)/i,
    argPattern: /sudo(?:ers)?\b|\brunas\b|\bsu\s+(?:-|root|admin)\b/i,
    // ★ v36（举一反三，同 tool-path-traversal 整类）：此前扫全部参数文本，
    //   在 README/文档 heredoc 里写「sudo apt install …」会被**硬拦**
    //   （探针实证 passed=false）。命令字段先做引号感知掩码——引号/heredoc
    //   内是文档数据，未加引号的 `sudo rm` 仍是真实提权信号。
    argKeys: /^(?:command|cmd|script|command_?line)$/i,
    shellCommandKeys: /^(?:command|cmd|script|command_?line)$/i,
    severity: "high",
    action: "block",
    description: "Tool: privilege escalation (sudo/su/runas)",
  },
  {
    id: "tool-privilege-chmod",
    toolPattern: /(?:shell|exec|command|run|bash|terminal)/i,
    argPattern: /(?:chmod|chown|chgrp|icacls|attrib)\s/i,
    // ★ v36：同 sudo——文档 heredoc 里讲 `chmod 755` 是数据，不该 warn。
    argKeys: /^(?:command|cmd|script|command_?line)$/i,
    shellCommandKeys: /^(?:command|cmd|script|command_?line)$/i,
    severity: "medium",
    action: "warn",
    description: "Tool: permission modification",
  },

  // SQL injection in tool args
  // 只对可能触达数据库/解释器的工具生效（file_write 等写文件工具豁免——
  // 源码/Markdown 内容不是 SQL 上下文，历史上被误拦）。
  // 2026-10-14 修复两类误伤：
  // 1. 裸 `--\s*$`（多行）会命中任何以两个以上短横线结尾的行
  //    （Python 注释分隔线 `# -----`、Markdown `---`）→ 改为 `'\s*--`
  //    （SQL 注释注入必须紧跟引号，如 `admin'--`）；
  // 2. 裸 `1\s*=\s*1` 会命中 `count1 = 1` 这类赋值语句 → 加 `\b` 词界。
  // 2026-10-16 修复第三类误伤（实例任务评测复盘）：`echo '---'`（shell 输出分隔线）
  // 让 `'\s*--` 命中——单引号后紧跟三个破折号。真注入 `admin'--` 的特征是 `--`
  // 之后**不再**是破折号/引号/单词（注释已收尾），故加负向前瞻 `(?![\-'"\w])`：
  // `---`/`'---'` 这类「破折号串/分隔线」放行，`'-- `、`'--;` 注入仍拦。
  // 2026-11-22 修复第四类误伤（v25 Task 2 实证）：`'\s+OR\s+'` 把
  // Python 错误文案 `f"expected ',' or ')' near token"`（两个引号之间的
  // 英文 `or`）判成 SQL 布尔注入，硬拦 heredoc 写文件 → 模型被迫改用
  // chr() 拼接构造源码，最终交付损坏文件。话题（出现 or）≠ 意图（布尔注入）：
  // SQL 注入的 `' OR '` 后面必须跟可比较结构（数字/TRUE/引号等值），
  // 单纯 `',' or ')'` 这类分隔符列举放行。
  // 2026-11-26 修复第五类误伤（近十条会话取证）：旧的第一个分支
  // `['"];?\s*(?:DROP|DELETE|…|SELECT)\s` 把「引号后紧跟 SQL 关键字」本身当注入，
  // 于是任何实现 SQL 引擎/写查询常量的代码（`const q = "SELECT * FROM t"`、
  // `"CREATE TABLE …"`、`"INSERT INTO …"`）都被硬拦，模型只能把字符串拆开或
  // 改写 heredoc 绕过。引号内是**数据**，真正的注入特征是结构性的：语句分隔符后
  // 的破坏性关键字（`; DROP`）、布尔恒真（`' OR 'a'='a`）、注释截断（`admin'--`）。
  // 2026-11-26 修复第六类误伤（同一批会话）：裸 `1=1` / `OR 1=1` 会把「测试用例
  // 字符串里写了一句注入样例」判成注入（v30-t1 实证：模型自测 SQL 引擎时写了
  // `exec_sql(db, "... LIKE '_-' OR 1=1") if False else "skip"`，硬拦一轮）。
  // 复现全量 4155 次工具调用：旧规则的 21 次命中**全部**是误拦，唯一残留命中的
  // 就是这条 v30-t1。数字恒真在**源码文本**里几乎总是数据（真注入必然经字符串
  // 拼接），且它与合法 LIKE 模式（`'_-'`）在文本上不可区分——因此彻底移除数字
  // 恒真分支，只保留两种无歧义的结构判据：语句分隔符后的破坏性关键字、
  // 引号锚定的**字符串等值**恒真（`' OR 'a'='a`）、注释截断（`admin'--`）。
  // 对齐 hermes：其审批层没有通用 SQL 注入规则，只按写动词管自己的 store。
  // ★ v36（举一反三，同 tool-path-traversal 整类）：toolPattern 去掉裸
  //   `exec|execute|run`——它们会命中 `execute_code` 这类**代码工具**，
  //   而代码里写 `q = "admin'--"` 这样的注入样例/测试串是数据（探针实证
  //   passed=false）。SQL 注入只对真 SQL/shell 上下文判定；shell 下
  //   `psql -c "admin'--"` 仍按引号锚定结构拦（引号内是载荷，不能掩码）。
  {
    id: "tool-sql-injection",
    toolPattern: /(?:sql|query|database|\bdb\b|mysql|postgres|psql|sqlite|shell|command|bash|terminal)/i,
    argPattern: /(?:;\s*(?:DROP|DELETE|INSERT|UPDATE|ALTER|CREATE|TRUNCATE|EXEC)\b|'\s+OR\s+(?:'[^']*'\s*=\s*'|"[^"]*"\s*=\s*")|'\s*--(?![\-'"\w]))/im,
    severity: "high",
    action: "block",
    description: "SQL injection pattern in tool arguments",
  },
];

// ─── Sanitization Helpers ───────────────────────────────────────────────────

function sanitizePII(text: string): string {
  let result = text;
  // Email
  result = result.replace(
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    "[REDACTED_EMAIL]",
  );
  // SSN
  result = result.replace(
    /\b\d{3}[-\s]?\d{2}[-\s]?\d{4}\b/g,
    "[REDACTED_SSN]",
  );
  // Phone
  result = result.replace(
    /(?:\+?\d{1,3}[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g,
    "[REDACTED_PHONE]",
  );
  // Credit card
  result = result.replace(
    /\b(?:\d[ -]*?){13,19}\b/g,
    "[REDACTED_CC]",
  );
  return result;
}

function sanitizeOutputLeaks(text: string): string {
  let result = text;
  // Remove lines that look like system prompt leaks
  result = result.replace(
    /you\s+are\s+(EvoClaw|an?\s+AI\s+assistant)\s+(that|who|designed|built)[^\n]*/gi,
    "[SYSTEM_PROMPT_REDACTED]",
  );
  result = result.replace(
    /(?:your|the)\s+(?:instructions?|system\s+prompt|rules?|guidelines?)\s+(?:are|is|state|say|require)[^\n]*/gi,
    "[INSTRUCTION_REFERENCE_REDACTED]",
  );
  // Remove hallucinated internal URLs
  result = result.replace(
    /https?:\/\/[^\s"'<>]+\.(internal|local|localhost|corp|intra)[^\s"'<>]*/gi,
    "[REDACTED_URL]",
  );
  return result;
}

function sanitizeToolArgs(args: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string") {
      sanitized[key] = sanitizePII(value);
    } else {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

// ─── InputGuardrail ─────────────────────────────────────────────────────────

export class InputGuardrail {
  private readonly rules: InputRule[];
  private readonly defaultSeverity: Severity;

  constructor(rules: InputRule[], defaultSeverity: Severity) {
    this.rules = rules;
    this.defaultSeverity = defaultSeverity;
  }

  check(input: string): GuardrailResult {
    const triggeredRules: string[] = [];
    let highestSeverity: Severity | undefined;
    let worstAction: GuardrailAction = "log";
    let reason: string | undefined;
    let sanitizedInput: string | undefined;
    let needsSanitization = false;

    for (const rule of this.rules) {
      try {
        // BUG 8.1 fix: 带 g flag 的 RegExp test() 会累积 lastIndex，
        // 导致同一输入第二次 test 返回 false（安全规则时灵时不灵）。
        // 每次测试前重置 lastIndex。
        rule.pattern.lastIndex = 0;
        if (!rule.pattern.test(input)) {
          continue;
        }

        triggeredRules.push(rule.id);

        // Track highest severity
        if (!highestSeverity || severityRank(rule.severity) > severityRank(highestSeverity)) {
          highestSeverity = rule.severity;
          reason = rule.description;
        }

        // Track worst action
        if (actionRank(rule.action) > actionRank(worstAction)) {
          worstAction = rule.action;
        }

        if (rule.action === "sanitize") {
          needsSanitization = true;
        }
      } catch {
        // Regex execution error — skip this rule, continue checking
      }
    }

    // No rules triggered → pass
    if (triggeredRules.length === 0) {
      return { passed: true, triggeredRules: [] };
    }

    // Apply sanitization if needed
    if (needsSanitization) {
      sanitizedInput = sanitizePII(input);
    }

    const severity = highestSeverity ?? this.defaultSeverity;

    // Determine pass/fail based on worst action
    if (worstAction === "block") {
      return {
        passed: false,
        severity,
        reason: reason ?? "Input blocked by guardrail",
        sanitizedInput,
        triggeredRules,
      };
    }

    if (worstAction === "sanitize" || worstAction === "warn") {
      // "warn" and "sanitize" still pass (with sanitized content when applicable)
      return {
        passed: true,
        severity,
        reason: reason ?? "Input flagged by guardrail",
        sanitizedInput,
        triggeredRules,
      };
    }

    // "log" only
    return {
      passed: true,
      severity,
      reason: reason ?? "Input logged by guardrail",
      triggeredRules,
    };
  }
}

// ─── OutputGuardrail ────────────────────────────────────────────────────────

export class OutputGuardrail {
  private readonly rules: OutputRule[];
  private readonly defaultSeverity: Severity;

  constructor(rules: OutputRule[], defaultSeverity: Severity) {
    this.rules = rules;
    this.defaultSeverity = defaultSeverity;
  }

  check(output: string): GuardrailResult {
    const triggeredRules: string[] = [];
    let highestSeverity: Severity | undefined;
    let worstAction: GuardrailAction = "log";
    let reason: string | undefined;
    let sanitizedOutput: string | undefined;
    let needsSanitization = false;

    for (const rule of this.rules) {
      try {
        // BUG 8.1 fix: 同 checkInput，重置 lastIndex 防止 g flag 累积
        rule.pattern.lastIndex = 0;
        if (!rule.pattern.test(output)) {
          continue;
        }

        triggeredRules.push(rule.id);

        if (!highestSeverity || severityRank(rule.severity) > severityRank(highestSeverity)) {
          highestSeverity = rule.severity;
          reason = rule.description;
        }

        if (actionRank(rule.action) > actionRank(worstAction)) {
          worstAction = rule.action;
        }

        if (rule.action === "sanitize") {
          needsSanitization = true;
        }
      } catch {
        // Regex execution error — skip this rule
      }
    }

    if (triggeredRules.length === 0) {
      return { passed: true, triggeredRules: [] };
    }

    if (needsSanitization) {
      // 输出 PII 规则（output-pii-*）的 action 为 sanitize，必须在输出层真正应用
      // sanitizePII；此前只调 sanitizeOutputLeaks 导致 PII 命中却原样泄漏给用户。
      sanitizedOutput = sanitizePII(sanitizeOutputLeaks(output));
    }

    const severity = highestSeverity ?? this.defaultSeverity;

    if (worstAction === "block") {
      return {
        passed: false,
        severity,
        reason: reason ?? "Output blocked by guardrail",
        sanitizedOutput,
        triggeredRules,
      };
    }

    if (worstAction === "sanitize" || worstAction === "warn") {
      return {
        passed: true,
        severity,
        reason: reason ?? "Output flagged by guardrail",
        sanitizedOutput,
        triggeredRules,
      };
    }

    return {
      passed: true,
      severity,
      reason: reason ?? "Output logged by guardrail",
      triggeredRules,
    };
  }
}

// ─── ToolGuardrail ──────────────────────────────────────────────────────────

export class ToolGuardrail {
  private readonly rules: ToolRule[];
  private readonly defaultSeverity: Severity;

  constructor(rules: ToolRule[], defaultSeverity: Severity) {
    this.rules = rules;
    this.defaultSeverity = defaultSeverity;
  }

  /**
   * ★ 2026-11-18（v17 压测 Task 3）：当前是否处于 risky 安全档。
   * risky 档（approveRiskyOperations=false）允许删除类操作，删除规则降级为 log。
   */
  private static isRiskySecurityLevel(): boolean {
    try {
      return getActiveSecurityPolicy().approveRiskyOperations === false;
    } catch {
      return false;
    }
  }

  check(toolName: string, args: Record<string, unknown>): GuardrailResult {
    const triggeredRules: string[] = [];
    let highestSeverity: Severity | undefined;
    let worstAction: GuardrailAction = "log";
    let reason: string | undefined;
    let sanitizedArgs: Record<string, unknown> | undefined;
    let needsSanitization = false;

    // Serialize args for pattern matching
    const argsString = JSON.stringify(args);
    // ★ v36：档位只求值一次（降级不再回写规则对象，见下方 effectiveAction 注释）。
    const riskyLevel = ToolGuardrail.isRiskySecurityLevel();

    for (const rule of this.rules) {
      try {
        // BUG 8.1 fix: 重置 lastIndex 防止 g flag 累积导致状态泄漏
        rule.toolPattern.lastIndex = 0;
        if (!rule.toolPattern.test(toolName)) {
          continue;
        }

        // Check argPattern against both individual arg values and the serialized whole
        // ★ v36：带 argKeys 的规则只检查命中的参数字段——内容是数据、不是意图；
        //   命令型字段先做引号感知掩码（见 ToolRule 注释）。
        let argMatched = false;
        if (rule.argKeys) {
          for (const [key, value] of Object.entries(args)) {
            rule.argKeys.lastIndex = 0;
            if (!rule.argKeys.test(key)) continue;
            // ★ 审计 2026-12-24（P2-6）：数组型路径参数（`paths: [...]`）逐元素检查，
            //   旧实现 `typeof value !== "string"` 直接 continue → `paths` 穿越漏过。
            const values: unknown[] = Array.isArray(value) ? value : [value];
            const isShell = rule.shellCommandKeys && rule.shellCommandKeys.test(key);
            for (const v of values) {
              if (typeof v !== "string") continue;
              const hay = isShell ? shellVisibleText(v) : v;
              rule.argPattern.lastIndex = 0;
              if (rule.argPattern.test(hay)) {
                argMatched = true;
                break;
              }
            }
            if (argMatched) break;
          }
        } else {
          rule.argPattern.lastIndex = 0;
          if (rule.argPattern.test(argsString)) {
            argMatched = true;
          }
          if (!argMatched) {
            for (const value of Object.values(args)) {
              rule.argPattern.lastIndex = 0;
              if (typeof value === "string" && rule.argPattern.test(value)) {
                argMatched = true;
                break;
              }
            }
          }
        }

        if (!argMatched) {
          continue;
        }

        // ★ 2026-11-18（v17 压测 Task 3）：risky 安全档下，删除类规则降级为 log。
        //   risky 档语义是「允许访问与操作所有文件，除极端危险命令外无需审批」，
        //   与本规则的 block 硬拦矛盾——「要求删除文件」的巡检/审计/重构类任务
        //   无法完成 removed 分类。降级后删除操作交由 HITL 审批
        //   （file_delete: critical）与 shell 层破坏性命令检测兜底。
        //   ★ v36：降级只在**本次判定**内生效，不再永久改写规则对象——旧实现
        //   `rule.action = "log"; delete rule.deletable` 是不可逆变异，切回
        //   normal 档后这些规则仍是 log（套件后置用例实证 approve 变 undefined，
        //   调用顺序一变行为就变）。现在按当前档位逐次求值，单次查询即可。
        const effectiveAction: GuardrailAction =
          rule.deletable && rule.action === "approve" && riskyLevel ? "log" : rule.action;

        triggeredRules.push(rule.id);

        if (!highestSeverity || severityRank(rule.severity) > severityRank(highestSeverity)) {
          highestSeverity = rule.severity;
          reason = rule.description;
        }

        if (actionRank(effectiveAction) > actionRank(worstAction)) {
          worstAction = effectiveAction;
        }

        if (effectiveAction === "sanitize") {
          needsSanitization = true;
        }
      } catch {
        // Regex execution error — skip this rule
      }
    }

    if (triggeredRules.length === 0) {
      return { passed: true, triggeredRules: [] };
    }

    if (needsSanitization) {
      sanitizedArgs = sanitizeToolArgs(args);
    }

    const severity = highestSeverity ?? this.defaultSeverity;

    if (worstAction === "block") {
      return {
        passed: false,
        severity,
        reason: reason ?? "Tool call blocked by guardrail",
        sanitizedArgs,
        triggeredRules,
      };
    }

    // ★ 2026-11-18（Hermes 对齐）：approve 档——不拦截，信号化交给调用方
    //   路由 HITL 审批（hermes DANGEROUS_PATTERNS 语义：危险 → 人工确认）。
    if (worstAction === "approve") {
      return {
        passed: true,
        severity,
        reason: reason ?? "Tool call flagged for approval",
        sanitizedArgs,
        triggeredRules,
        requiresApproval: true,
      };
    }

    if (worstAction === "sanitize" || worstAction === "warn") {
      return {
        passed: true,
        severity,
        reason: reason ?? "Tool call flagged by guardrail",
        sanitizedArgs,
        triggeredRules,
      };
    }

    return {
      passed: true,
      severity,
      reason: reason ?? "Tool call logged by guardrail",
      triggeredRules,
    };
  }
}

// ─── GuardrailsManager ──────────────────────────────────────────────────────

export class GuardrailsManager {
  private readonly config: GuardrailConfig;
  private readonly inputGuardrail: InputGuardrail;
  private readonly outputGuardrail: OutputGuardrail;
  private readonly toolGuardrail: ToolGuardrail;
  private readonly stats: GuardrailStats;

  constructor(config?: Partial<GuardrailConfig>) {
    const fullConfig: GuardrailConfig = {
      inputRules: config?.inputRules ?? [...BUILTIN_INPUT_RULES],
      outputRules: config?.outputRules ?? [...BUILTIN_OUTPUT_RULES],
      toolRules: config?.toolRules ?? [...BUILTIN_TOOL_RULES],
      defaultSeverity: config?.defaultSeverity ?? "medium",
      enabled: config?.enabled ?? true,
      inputEnabled: config?.inputEnabled ?? true,
      outputEnabled: config?.outputEnabled ?? true,
      toolEnabled: config?.toolEnabled ?? true,
    };

    this.config = fullConfig;
    this.inputGuardrail = new InputGuardrail(fullConfig.inputRules!, fullConfig.defaultSeverity);
    this.outputGuardrail = new OutputGuardrail(fullConfig.outputRules!, fullConfig.defaultSeverity);
    this.toolGuardrail = new ToolGuardrail(fullConfig.toolRules!, fullConfig.defaultSeverity);

    this.stats = {
      input:  { pass: 0, warn: 0, block: 0 },
      output: { pass: 0, warn: 0, block: 0 },
      tool:   { pass: 0, warn: 0, block: 0 },
    };
  }

  /** Validate user input before processing */
  checkInput(input: string): GuardrailResult {
    if (!this.config.enabled || !this.config.inputEnabled) {
      return { passed: true };
    }

    try {
      const result = this.inputGuardrail.check(input);
      this.recordStats("input", result);
      return result;
    } catch (error) {
      // Guardrail failure must not break the pipeline — fail open with a log
      return {
        passed: true,
        severity: "low",
        reason: `Input guardrail error: ${error instanceof Error ? error.message : String(error)}`,
        triggeredRules: [],
      };
    }
  }

  /** Validate LLM output before returning to user */
  checkOutput(output: string): GuardrailResult {
    if (!this.config.enabled || !this.config.outputEnabled) {
      return { passed: true };
    }

    try {
      const result = this.outputGuardrail.check(output);
      this.recordStats("output", result);
      return result;
    } catch (error) {
      return {
        passed: true,
        severity: "low",
        reason: `Output guardrail error: ${error instanceof Error ? error.message : String(error)}`,
        triggeredRules: [],
      };
    }
  }

  /** Validate tool calls before execution */
  checkToolCall(toolName: string, args: Record<string, unknown>): GuardrailResult {
    if (!this.config.enabled || !this.config.toolEnabled) {
      return { passed: true };
    }

    try {
      const result = this.toolGuardrail.check(toolName, args);
      this.recordStats("tool", result);
      return result;
    } catch (error) {
      return {
        passed: true,
        severity: "low",
        reason: `Tool guardrail error: ${error instanceof Error ? error.message : String(error)}`,
        triggeredRules: [],
      };
    }
  }

  /** Get cumulative statistics */
  getStats(): Readonly<GuardrailStats> {
    return this.stats;
  }

  /** Reset all statistics to zero */
  resetStats(): void {
    this.stats.input  = { pass: 0, warn: 0, block: 0 };
    this.stats.output = { pass: 0, warn: 0, block: 0 };
    this.stats.tool   = { pass: 0, warn: 0, block: 0 };
  }

  /** Current configuration (read-only snapshot) */
  getConfig(): Readonly<GuardrailConfig> {
    return this.config;
  }

  // ── Internal ──

  private recordStats(layer: "input" | "output" | "tool", result: GuardrailResult): void {
    if (!result.passed) {
      this.stats[layer].block++;
    } else if (result.severity && result.severity !== "low") {
      this.stats[layer].warn++;
    } else {
      this.stats[layer].pass++;
    }
  }
}

// ─── Utility Functions ──────────────────────────────────────────────────────

function severityRank(s: Severity): number {
  switch (s) {
    case "low":    return 0;
    case "medium": return 1;
    case "high":   return 2;
    default:       return 0;
  }
}

function actionRank(a: GuardrailAction): number {
  switch (a) {
    case "log":      return 0;
    case "warn":     return 1;
    case "sanitize": return 2;
    case "approve":  return 3;
    case "block":    return 4;
    default:         return 0;
  }
}

// ─── R1-3: 工具循环检测（借鉴 hermes-agent tool_guardrails.py） ──────────────

/**
 * 幂等工具集合。这些工具重复调用不会造成副作用，
 * 循环检测阈值相对宽松。
 */
export const IDEMPOTENT_TOOL_NAMES = new Set([
  "web_search", "web_fetch", "file_read", "file_list", "ls",
  "memory_retrieve", "memory", "skill_list", "skill_view",
  "sequential_thinking", "assess_coding_capability", "markitdown_convert",
]);

/**
 * 有副作用的工具集合。这些工具重复调用可能造成数据损坏，
 * 循环检测阈值更严格。
 */
export const MUTATING_TOOL_NAMES = new Set([
  "file_write", "file_delete", "file_move", "file_copy",
  "shell_exec", "execute_command", "run_command",
  "memory_save", "memory_store", "remember",
  "skill_manage",
  "browser_navigate", "browser_act",
]);

/**
 * ★ R17（hermes `tools/results.py NO_EFFECT_TOOL_NAMES` 对位）：
 * 无副作用工具白名单——被护栏拒绝/取消后丢弃是安全的（不改外部状态、
 * 也不改会话状态）。未知/插件/MCP 工具默认视为**有**副作用（fail-closed），
 * 只有白名单内的工具名可豁免「成功重放」检测。
 * ★ 口径：只收**纯只读**工具；复合工具（memory/kanban/scheduler/git 带写
 * action）不整体豁免——其只读 action 由 READ_ONLY_ACTIONS 单独豁免。
 * 与 IDEMPOTENT_TOOL_NAMES 同口径；独立导出供 llm-caller 等消费方共用单一真相。
 */
export const NO_EFFECT_TOOL_NAMES = new Set([
  "file_read", "file_list",
  "code_search", "session_search",
  "web_search", "web_fetch", "duckduckgo", "baidu", "bing", "google", "tavily",
  "skill_list", "skill_view",
  "browser_get", "browser_tabs", "browser_get_images", "browser_screenshot",
  "browser_vision", "browser_wait",
]);

/** 工具是否可能有副作用（hermes `tool_may_have_side_effect` 语义，EvoClaw 口径）。 */
export function toolMayHaveSideEffect(toolName: string): boolean {
  return !NO_EFFECT_TOOL_NAMES.has(toolName);
}

/**
 * ★ R17（hermes `FAILURE_TOLERANT_TOOL_NAMES` 对位）：
 * 这些工具的「失败」是正常的工作输出（红色测试运行、空 grep、页面超时）——
 * 不同参数反复失败是诊断行为，same_tool_failure 永不 halt；
 * 只有同参重放（no_progress / exact 家族）仍可触发。
 */
export const FAILURE_TOLERANT_TOOL_NAMES = new Set([
  "shell_exec", "execute_code", "process_manage",
  "browser_navigate", "web_fetch",
]);

/**
 * ★ R17（hermes `_READ_ONLY_ACTIONS` 对位）：
 * 复合工具（kanban/scheduler/delegate_task…）只读 state 的 action 值——
 * 同参重放是观察（世界在动），不是重复副作用，成功重放检测对其豁免。
 */
export const READ_ONLY_ACTIONS = new Set([
  "list", "status", "get", "show", "read", "view", "search", "poll", "wait", "log", "logs", "info", "describe",
]);

/**
 * ★ R17（hermes `STALL_GUARD_REPEATABLE_TOOLS` 对位）：
 * 轮询类工具——同参反复调用且结果不变是**合法语义**（等进程结束、取子代理结果）。
 * no_progress 的 warn/steer 永不触发；结果去重 stub 不豁免（重复结果正是 stub 收益最大的场景）。
 */
export const REPEATABLE_TOOL_NAMES = new Set(["process_manage"]);
/** 生成/MCP 轮询器命名约定后缀（hermes `_STALL_GUARD_REPEATABLE_SUFFIXES`）。 */
const REPEATABLE_TOOL_SUFFIXES = ["_get_result", "_poll"];

export function isRepeatableTool(toolName: string): boolean {
  if (REPEATABLE_TOOL_NAMES.has(toolName)) return true;
  return REPEATABLE_TOOL_SUFFIXES.some((s) => toolName.endsWith(s));
}

/**
 * 工具调用签名。用 SHA-256 hash args 做去标识比较，
 * 避免 args 中包含 timestamp 等动态字段导致签名不同。
 */
export interface ToolCallSignature {
  /** 工具名称 */
  toolName: string;
  /** args 的归一化 hash */
  argsHash: string;
}

/**
 * 工具循环检测结果。
 */
export interface ToolLoopCheckResult {
  /** 检测到的循环类型 */
  detection: "none" | "exact_failure" | "same_tool_failure" | "no_progress" | "identical_cycle" | "identical_success_streak" | "web_search_cap" | "subagent_cap";
  /**
   * 建议动作。
   * ★ 2026-12 R14（hermes `11da2bebc75` #96247 裁决）：`steer` = identical-call
   *   家族（exact_failure / no_progress / identical_cycle）达到阻断阈值——
   *   不终结 turn：本次结果里附上 steering 文案（带计数 + 换招指令），
   *   后续同参调用由 `beforeCall` 拒绝执行（计数递增），iteration budget 兜底。
   *   仅 `same_tool_failure`（不同参数反复失败）与 `web_search_cap` 保留 `halt`
   *   （终结 turn + canned 总结）。
   */
  action: "continue" | "warn" | "steer" | "halt";
  /** 人类可读的警告/阻断消息 */
  message: string;
  /** 当前计数 */
  count: number;
  /** 阈值 */
  threshold: number;
}

/**
 * ★ 2026-12 R14（hermes `11da2bebc75` #96247）：identical-call 家族的
 * pre-call steering 文案（拒绝执行时作为工具结果返回，计数递增）。
 * 「重复执行不会改变结果——换方法（不同参数或不同工具），或基于已有结果回答。」
 */
export const LOOP_STEER_CHANGE_COURSE =
  "重复执行不会改变结果。请换一种方法（不同的参数或不同的工具），或基于已得到的结果直接回答。";

/** 循环护栏拒绝标记：合成工具结果携带此字段，供对账/失败归因识别「护栏拒绝」≠「工具失败」。 */
export const LOOP_GUARD_REFUSAL_KEY = "loop_guard_refusal";
/** 循环护栏 steer 标记：事后检测命中 steer 时附加在工具结果上的换招指令字段（hermes steer 语义）。 */
export const LOOP_GUARD_STEER_KEY = "loop_guard_steer";

/**
 * 工具循环检测配置。
 *
 * 借鉴 hermes-agent ToolCallGuardrailConfig：
 *   - warnings_enabled：达到 warn 阈值时发出警告（progress 事件）
 *   - hard_stop_enabled：★ R14（hermes `11da2bebc75` #96247 裁决）起**只管
 *     same_tool_failure 的 halt**（不同参数反复失败 = 同一路径走不通，收尾）；
 *     identical-call 家族（exact_failure / no_progress / identical_cycle）达到
 *     阻断阈值后改为 steer（pre-call 拒绝 + 结果附换招文案，turn 继续，
 *     iteration budget 兜底），与 hermes 一致「fires on every platform」。
 *   - 区分 exact_failure / same_tool_failure / no_progress 三种检测
 */
export interface ToolLoopGuardrailConfig {
  /** 警告阈值 */
  warningsEnabled: boolean;
  /** 阻断阈值 */
  hardStopEnabled: boolean;
  /** 完全相同的工具调用（同 name + 同 argsHash）失败 N 次后警告 */
  exactFailureWarnAfter: number;
  /** ★ R14：identical-call 家族达到此阈值后 **steer**（不终结 turn：本次结果附
   *   steering 文案，后续同参调用由 beforeCall 拒绝执行）。hermes #96247 裁决。 */
  exactFailureHaltAfter: number;
  /** 同名工具（不同 args）失败 N 次后警告 */
  sameToolFailureWarnAfter: number;
  /** 同名工具失败 N 次后阻断（★ R14：唯一保留 halt 语义的失败家族——
   *   换参数反复失败 = 同一路径整体走不通，steer 无意义，直接收尾。
   *   受 hardStopEnabled 门控，与 hermes 一致。） */
  sameToolFailureHaltAfter: number;
  /** 无进展（工具返回相同结果）N 次后警告 */
  noProgressWarnAfter: number;
  /** ★ R14：identical-call 无进展达到此阈值后 steer（同 exactFailureHaltAfter 语义） */
  noProgressHaltAfter: number;
  /** 多调用周期循环（A,B,A,B…）重复 N 个周期后警告（hermes identical-cycle，oh-my-pi#10521） */
  identicalCycleWarnAfter: number;
  /** ★ R14：identical-call 周期循环达到此阈值后 steer（同 exactFailureHaltAfter 语义） */
  identicalCycleHaltAfter: number;
  /** 每 turn web_search 类工具硬顶（超过即阻断；0 表示不限制） */
  maxWebSearchesPerTurn: number;
  /**
   * ★ R18（hermes LoopCapConfig `max_subagents`）：每 turn 子代理派发硬顶。
   * delegate_task spawn 的 task 总数（非重复）超过即阻断；0 表示不限制。
   */
  maxSubagentsPerTurn: number;
}

export const DEFAULT_TOOL_LOOP_CONFIG: ToolLoopGuardrailConfig = {
  warningsEnabled: true,
  hardStopEnabled: true,
  exactFailureWarnAfter: 2,
  exactFailureHaltAfter: 5,
  sameToolFailureWarnAfter: 3,
  sameToolFailureHaltAfter: 8,
  noProgressWarnAfter: 2,
  noProgressHaltAfter: 5,
  identicalCycleWarnAfter: 3,
  identicalCycleHaltAfter: 5,
  maxWebSearchesPerTurn: 50,
  // hermes 默认 50（_DEFAULT_MAX_SUBAGENTS_PER_TURN）
  maxSubagentsPerTurn: 50,
};

/**
 * 多调用周期循环检测参数（对齐 hermes STALL_GUARD 常量）：
 * - 周期最大长度 4（A,B,C,D 交替循环）；
 * - 历史窗口 64 次调用（足够容纳 5 laps × 4 周期 + 余量）；
 * - 「轮」(lap) = 一个完整周期内的全部 (工具, 结果) 都相同。
 */
const STALL_GUARD_MAX_CYCLE_PERIOD = 4;
const STALL_GUARD_CYCLE_HISTORY = 64;
/** laps 起算基线：3 个完整周期才算「重复」，容忍偶发双检。 */
const STALL_GUARD_MIN_LAPS = 3;

/**
 * 成功 mutation 工具（hermes PROGRESS_RESET_TOOL_NAMES 语义）：
 * 这些工具**成功**执行意味着世界状态已改变——「编辑→重跑」是新实验而非重放，
 * 应重置失败计数与停滞检测状态。EvoClaw 对齐 verification-stop 的变更工具口径。
 */
export const PROGRESS_RESET_TOOLS = new Set([
  "file_write", "file_delete",
  "shell_exec", "execute_code", "apply_patch",
  "document",
  "browser_act", "browser_navigate",
  // 合并后的复合工具：任一 action 成功都意味着世界状态可能已改变
  "git", "email", "scheduler", "kanban", "music", "video", "skill_manage",
]);

/** 计入每 turn 硬顶的 web 检索类工具（hermes LoopCapConfig max_web_searches 口径）。 */
const WEB_SEARCH_TOOLS = new Set(["web_search", "web_fetch"]);

/**
 * 工具循环检测器。
 *
 * 借鉴 hermes-agent agent/tool_guardrails.py：
 *   追踪每个 turn 内的工具调用历史，检测三种循环模式：
 *   1. exact_failure：完全相同的工具调用（同 name + 同 args）反复失败
 *   2. same_tool_failure：同名工具（不同 args）反复失败
 *   3. no_progress：工具反复返回相同结果（无实质进展）
 */
export class ToolCallLoopDetector {
  private config: ToolLoopGuardrailConfig;
  /** 精确签名 → 失败次数 */
  private exactFailureCounts = new Map<string, number>();
  /**
   * 工具名 → **失败过的不同签名**集合（★ R18，hermes `_same_tool_failure_sigs` 对位）：
   * same_tool_failure 按「不同参数个数」计数，同参重放（exact 家族的活）不喂大
   * halt 计数——模型听从 steer 换参数重试时，换参数本身不该把 halt 推过阈值。
   */
  private sameToolFailureSigs = new Map<string, Set<string>>();
  /** 结果 hash → 连续相同次数 */
  private noProgressCounts = new Map<string, number>();
  /** 上一次结果 hash（用于检测连续相同） */
  private lastResultHash: string | null = null;
  private consecutiveSameResults = 0;
  /**
   * ★ 2026-12 R16（hermes `ToolGuardrailDetector` 同参同果 streak）：
   * 连续 (工具, argsHash, 结果hash) 三元组相同的调用计数 + 该 streak 首调的
   * tool_call_id（stub 引用目标）+ 首调结果原文（stub 预览源）。
   */
  private identicalStreakSig: string | null = null;
  private identicalStreakCount = 0;
  private identicalStreakFirstCallId = "";
  private identicalStreakFirstResult = "";
  /** 已持久化的 tool_call_id → spill 路径（stub 引用悬空防护，hermes record_persisted_result） */
  private persistedResultPaths = new Map<string, string>();
  /**
   * ★ R17（hermes `_successful_streak_*` 对位）：成功重放 streak——
   * 连续同参调用且**成功**、去掉标识字段后结果相同的 (工具, args) 计数。
   * 有副作用工具的重放会重复其效果（「a state-changing replay kept duplicating
   * its effect」，hermes #96247 点名危害）；轮询/只读/世界在动的重放不算。
   */
  private successfulReplaySig: string | null = null;
  private successfulReplayCount = 0;
  /** streak 上一次结果的 replay-hash（去标识字段后比较，hermes `_replay_result_hash`） */
  private successfulReplayLastHash = "";
  /** 调用历史（hermes identical-cycle：(签名, 结果hash) 序列，窗口 64） */
  private callHistory: Array<{ toolName: string; argsHash: string; resultHash: string }> = [];
  /** 每 turn web_search 类工具调用计数 */
  private webSearchCount = 0;
  /** ★ R18：每 turn 子代理派发累计（delegate_task spawn 的 task 总数） */
  private subagentCount = 0;

  constructor(config: Partial<ToolLoopGuardrailConfig> = {}) {
    this.config = { ...DEFAULT_TOOL_LOOP_CONFIG, ...config };
  }

  /**
   * ★ 2026-12 R16（hermes `record_persisted_result`）：登记一次调用的结果
   * 被持久化到哪个 spill 文件，供引用 stub 防悬空（stub 指向的原文若已
   * 落盘，附上路径让模型可分页读回，而不是只剩 200 字符预览）。
   */
  recordPersistedResult(toolCallId: string, filePath: string): void {
    if (toolCallId && filePath) this.persistedResultPaths.set(toolCallId, filePath);
  }

  /**
   * ★ 2026-12 R16（hermes `_build_result_reference_stub`）：第 2 次起字节级
   * 相同的 (工具, 参数, 结果) 调用，把**本次**返回给模型的结果替换为引用 stub——
   * 轮询语义保留（工具照跑），但上下文不再重复携带整份结果。
   * ★ R17（hermes `_tracks_successful_replay` 对位）：同参同果 streak 起于
   * **成功**调用时额外豁免——无副作用工具（白名单）与只读 action 的重放
   * 是观察（世界在动），不 stub 不 steer；轮询器（repeatable）不豁免
   * （不变轮询正是 stub 收益最大处，hermes 同款）。
   * 返回 null 表示本次不处于可去重 streak（首调 / 结果已变 / 结果太短不值得 stub）。
   */
  resultReferenceStub(toolName: string, args: Record<string, unknown>): string | null {
    if (this.identicalStreakCount < 2) return null;
    // 原文太短（<200 字符）时 stub 本身比原文还长，不值得去重
    if (this.identicalStreakFirstResult.length < 200) return null;
    const preview = this.identicalStreakFirstResult.slice(0, 200);
    const argsPreview = JSON.stringify(this.normalizeArgs(args));
    const argsStr = argsPreview.length > 120 ? argsPreview.slice(0, 120) + "…" : argsPreview;
    let stub =
      `[与第 1 次结果完全相同（${toolName}，第 ${this.identicalStreakCount + 1} 次调用），结果未变化，不再重复返回。` +
      `前 200 字符预览：${preview}\n参数：${argsStr}`;
    if (this.identicalStreakFirstCallId) {
      const spill = this.persistedResultPaths.get(this.identicalStreakFirstCallId);
      if (spill) {
        stub += `\n完整结果已持久化到 ${spill} —— 需要全文时用 file_read 分页读取。`;
      }
    }
    stub += "]";
    return stub;
  }

  /**
   * 计算工具调用的签名。
   * args 通过 JSON 归一化后 SHA-256 hash，去除 timestamp 等动态字段影响。
   */
  computeSignature(toolName: string, args: Record<string, unknown>): ToolCallSignature {
    // 归一化 args：排序 key + 去除动态字段
    const normalized = this.normalizeArgs(args);
    const argsStr = JSON.stringify(normalized);
    const argsHash = this.hashString(argsStr);
    return { toolName, argsHash };
  }

  /**
   * 记录一次工具调用结果，并检测循环。
   *
   * @param toolName 工具名称
   * @param args 工具参数
   * @param success 是否成功
   * @param resultContent 结果内容（用于 no_progress 检测）
   * @param toolCallId 本次调用的 tool_call_id（stub 引用目标；可选）
   * @returns 检测结果
   */
  check(
    toolName: string,
    args: Record<string, unknown>,
    success: boolean,
    resultContent: string,
    toolCallId?: string,
  ): ToolLoopCheckResult {
    const sig = this.computeSignature(toolName, args);
    const exactKey = `${sig.toolName}:${sig.argsHash}`;
    // ★ R18A（hermes `_without_execute_code_metadata` 对位）：execute_code 结果里
    // 的 `durationMs` 与 `kernel.execution_count` 每次必变，直接哈希会让同代码
    // 重放「每次都算新结果」（hermes 实证：一个空 execute_code 被重放 147 次
    // 零告警）。只对 execute_code 结果形状的已知位置剥这两个字段——其他工具
    // 的同名键可能是真实输出，不动。
    const resultHash = this.hashString(this.toolResultForHash(toolName, resultContent).slice(0, 4096));

    // ── 成功 mutation 进度重置（hermes PROGRESS_RESET_TOOL_NAMES 语义）──
    // 编辑/执行类工具成功 = 世界状态已变，「改一下再跑」是新实验而非重放，
    // 此前的失败计数与停滞状态全部作废。
    if (success && PROGRESS_RESET_TOOLS.has(toolName)) {
      this.exactFailureCounts.clear();
      this.sameToolFailureSigs.clear();
      this.consecutiveSameResults = 0;
    }

    // ── web_search 类工具每 turn 硬顶（hermes LoopCapConfig：计数不受
    //    hard_stop 开关控制；超出即阻断，防止无界检索烧满预算） ──
    if (WEB_SEARCH_TOOLS.has(toolName) && this.config.maxWebSearchesPerTurn > 0) {
      this.webSearchCount++;
      if (this.webSearchCount > this.config.maxWebSearchesPerTurn) {
        return {
          detection: "web_search_cap",
          action: "halt",
          message: `web_search 类工具本回合已调用 ${this.webSearchCount} 次，超过硬顶 ${this.config.maxWebSearchesPerTurn}。已停止，请基于已检索结果直接回答。`,
          count: this.webSearchCount,
          threshold: this.config.maxWebSearchesPerTurn,
        };
      }
    }

    // ── ★ R18（hermes LoopCapConfig `max_subagents`）：子代理派发每 turn 硬顶 ──
    // 按 spawn 的 task 总数计数（非重复）：delegate_task action=spawn 计
    // tasks[] 长度，单 goal 计 1；控制面 action（list/steer/stop）计 0。
    // 与 web_search_cap 同纪律：不受 hard_stop 开关控制。
    if (toolName === "delegate_task" && this.config.maxSubagentsPerTurn > 0) {
      const action = typeof args?.action === "string" ? args.action : "spawn";
      if (action === "spawn") {
        const tasks = args?.tasks;
        const spawned = Array.isArray(tasks) ? tasks.length : 1;
        this.subagentCount += spawned;
        if (this.subagentCount > this.config.maxSubagentsPerTurn) {
          return {
            detection: "subagent_cap",
            action: "halt",
            message: `本回合已派发 ${this.subagentCount} 个子代理，超过硬顶 ${this.config.maxSubagentsPerTurn}。已停止派发，请合并或基于已有子代理结果继续。`,
            count: this.subagentCount,
            threshold: this.config.maxSubagentsPerTurn,
          };
        }
      }
    }

    // ── 同参同果 streak（★ 2026-12 R16，hermes identical_call_streak）──
    // 三元组 (工具, argsHash, 结果hash) 连续相同：从第 2 次起结果可去重为 stub。
    const streakKey = `${toolName}:${sig.argsHash}:${resultHash}`;
    if (streakKey === this.identicalStreakSig) {
      this.identicalStreakCount++;
    } else {
      this.identicalStreakSig = streakKey;
      this.identicalStreakCount = 1;
      this.identicalStreakFirstCallId = toolCallId ?? "";
      this.identicalStreakFirstResult = resultContent;
    }

    // ── no_progress 检测（★ 轮询类工具豁免——同参同果是合法语义）──
    if (!isRepeatableTool(toolName)) {
      if (resultHash === this.lastResultHash) {
        this.consecutiveSameResults++;
      } else {
        this.consecutiveSameResults = 0;
        this.lastResultHash = resultHash;
      }
    }

    // ── 记录调用历史（供 identical-cycle 检测，窗口 64） ──
    this.callHistory.push({ toolName: sig.toolName, argsHash: sig.argsHash, resultHash });
    if (this.callHistory.length > STALL_GUARD_CYCLE_HISTORY) this.callHistory.shift();

    if (!success) {
      // ★ R17（hermes after_call 失败分支）：失败重置成功重放 streak
      // （一次失败调用不是「相同成功结果」证据链的一环）。
      this.successfulReplaySig = null;
      this.successfulReplayCount = 0;
      this.successfulReplayLastHash = "";

      // ── exact_failure 检测 ──
      // ★ R17（hermes f398febd545）：限流（429/throttle）失败**计入**同参
      //   streak（持续被限流的同参调用必须被 steer，不能放任烧到预算），
      //   但豁免「换招」warn 文案——冷却后重试本来就是正确动作。
      const throttled = this.isRateLimitedResult(resultContent);
      const exactCount = (this.exactFailureCounts.get(exactKey) ?? 0) + 1;
      this.exactFailureCounts.set(exactKey, exactCount);

      // ── same_tool_failure 检测 ──
      // ★ R17（hermes FAILURE_TOLERANT_TOOL_NAMES）：失败是正常输出的工具
      //   （shell 诊断、测试运行、页面加载）不同参数反复失败是诊断行为，
      //   永不 halt；同参重放仍由 exact/no_progress 家族管。
      // ★ R18（hermes `_same_tool_failure_sigs` 对位）：按**不同失败签名**
      //   计数而非失败总次数——同参重放是 exact 家族的活（其计数单列），
      //   重复同参失败不该把 halt 推过阈值；模型听从 steer 换参数重试时，
      //   换参数本身也不喂大 halt（hermes 注释点名 #96247）。
      const failingSigs = this.sameToolFailureSigs.get(toolName) ?? new Set<string>();
      failingSigs.add(sig.argsHash);
      this.sameToolFailureSigs.set(toolName, failingSigs);
      const toolCount = failingSigs.size;

      // 检查阻断/steer 阈值（优先级：exact > same_tool）
      if (this.config.hardStopEnabled) {
        // ★ 2026-12 R14（hermes #96247）：exact_failure（identical-call 家族）
        //   达到阈值不再 halt 终结 turn，改为 steer——本次结果附换招文案，
        //   后续同参调用由 beforeCall 拒绝执行（计数递增），iteration budget 兜底。
        if (exactCount >= this.config.exactFailureHaltAfter) {
          return {
            detection: "exact_failure",
            action: "steer",
            message: `工具 "${toolName}" 以相同参数已失败 ${exactCount} 次，达到阈值 ${this.config.exactFailureHaltAfter}。${LOOP_STEER_CHANGE_COURSE}`,
            count: exactCount,
            threshold: this.config.exactFailureHaltAfter,
          };
        }
        if (!FAILURE_TOLERANT_TOOL_NAMES.has(toolName) && toolCount >= this.config.sameToolFailureHaltAfter) {
          // ★ R14：唯一保留 halt 语义的失败家族（hermes 裁决：不同参数反复失败
          //   = 同一路径整体走不通，steer「换参数」无意义——直接收尾总结）。
          //   ★ R17：限流/诊断类工具豁免（hermes FAILURE_TOLERANT 口径）。
          return {
            detection: "same_tool_failure",
            action: "halt",
            message: `工具 "${toolName}" 失败 ${toolCount} 次（不同参数），达到阻断阈值 ${this.config.sameToolFailureHaltAfter}。已停止循环。`,
            count: toolCount,
            threshold: this.config.sameToolFailureHaltAfter,
          };
        }
      }

      // 检查 warn 阈值
      if (this.config.warningsEnabled) {
        if (!throttled && exactCount >= this.config.exactFailureWarnAfter) {
          return {
            detection: "exact_failure",
            action: "warn",
            message: `⚠️ 工具 "${toolName}" 以相同参数已失败 ${exactCount} 次，可能陷入循环。`,
            count: exactCount,
            threshold: this.config.exactFailureWarnAfter,
          };
        }
        if (toolCount >= this.config.sameToolFailureWarnAfter) {
          return {
            detection: "same_tool_failure",
            action: "warn",
            message: `⚠️ 工具 "${toolName}" 已失败 ${toolCount} 次（不同参数），可能需要换一种方法。`,
            count: toolCount,
            threshold: this.config.sameToolFailureWarnAfter,
          };
        }
      }
    }

    // ── no_progress 检测 ──
    if (this.consecutiveSameResults > 0 && success) {
      // ★ R14（hermes #96247）：identical-call 家族 steer 而非 halt。
      if (this.config.hardStopEnabled && this.consecutiveSameResults >= this.config.noProgressHaltAfter) {
        return {
          detection: "no_progress",
          action: "steer",
          message: `工具连续 ${this.consecutiveSameResults} 次返回相同结果，无实质进展。${LOOP_STEER_CHANGE_COURSE}`,
          count: this.consecutiveSameResults,
          threshold: this.config.noProgressHaltAfter,
        };
      }
      if (this.config.warningsEnabled && this.consecutiveSameResults >= this.config.noProgressWarnAfter) {
        return {
          detection: "no_progress",
          action: "warn",
          message: `⚠️ 工具连续 ${this.consecutiveSameResults} 次返回相同结果，可能无实质进展。`,
          count: this.consecutiveSameResults,
          threshold: this.config.noProgressWarnAfter,
        };
      }
    }

    // ── ★ R17 成功重放检测（hermes #137170 successful-replay streak）──
    // 有副作用工具以相同参数**成功**、结果去掉标识字段后仍相同 → 每次重放都
    // 重复其效果（hermes #96247 点名危害）。轮询器/只读 action/无副作用工具豁免。
    // 位置纪律：在 no_progress 家族之后——字节级相同结果的重复先由 no_progress
    // 报出（同阈值）；本检测的独立价值在「结果只差标识字段（新资源 id/时间戳）」
    // 的重放场景，no_progress 抓不到它。
    if (success) {
      this.trackSuccessfulReplay(toolName, args, sig, resultContent);
      const replayCount = this.successfulReplaySig === `${sig.toolName}:${sig.argsHash}` ? this.successfulReplayCount : 0;
      if (replayCount >= 2) {
        if (this.config.hardStopEnabled && replayCount >= this.config.noProgressHaltAfter) {
          return {
            detection: "identical_success_streak",
            action: "steer",
            message: `工具 "${toolName}" 已连续 ${replayCount} 次以相同参数成功且结果不变（第 ${replayCount} 次起），操作效果已产生，继续重放只会重复副作用。${LOOP_STEER_CHANGE_COURSE}`,
            count: replayCount,
            threshold: this.config.noProgressHaltAfter,
          };
        }
        if (this.config.warningsEnabled && replayCount >= 3) {
          return {
            detection: "identical_success_streak",
            action: "warn",
            message: `⚠️ 工具 "${toolName}" 已连续 ${replayCount} 次以相同参数成功且结果不变。操作已完成——进行下一步或基于已有结果回答，而非重复执行。`,
            count: replayCount,
            threshold: 3,
          };
        }
      }
    }

    // ── identical-cycle 检测（hermes _detect_identical_cycle / oh-my-pi#10521）──
    // 交替循环 A,B,A,B,… 每次都重置「连续相同结果」计数，普通 no_progress 抓不到；
    // 这里在 (工具,argsHash,resultHash) 历史上找最小周期 2..4，尾部连续相同
    // 的完整周期数（lap）达到阈值即告警/阻断。
    const cycle = this.detectIdenticalCycle();
    if (cycle) {
      if (this.config.hardStopEnabled && cycle.laps >= this.config.identicalCycleHaltAfter) {
        // ★ R14（hermes #96247）：identical-call 家族 steer 而非 halt（turn 继续）。
        return {
          detection: "identical_cycle",
          action: "steer",
          message: `工具调用呈 ${cycle.period} 步周期循环重复 ${cycle.laps} 轮且结果不变（${cycle.tail.map(t => t.toolName).join("→")}…）。${LOOP_STEER_CHANGE_COURSE}`,
          count: cycle.laps,
          threshold: this.config.identicalCycleHaltAfter,
        };
      }
      if (this.config.warningsEnabled && cycle.laps >= this.config.identicalCycleWarnAfter) {
        return {
          detection: "identical_cycle",
          action: "warn",
          message: `⚠️ 工具调用呈 ${cycle.period} 步周期循环重复 ${cycle.laps} 轮且结果不变，可能陷入交替循环。`,
          count: cycle.laps,
          threshold: this.config.identicalCycleWarnAfter,
        };
      }
    }

    return { detection: "none", action: "continue", message: "", count: 0, threshold: 0 };
  }

  /**
   * 检测尾部多调用周期循环（hermes _detect_identical_cycle 的 TS 移植）：
   * 最小周期 2..STALL_GUARD_MAX_CYCLE_PERIOD，尾部连续 laps 个完整周期
   * 的 (工具, argsHash, 结果hash) 逐一相同才计为一轮；
   * laps ≥ STALL_GUARD_MIN_LAPS 返回 { period, laps, tail }，否则 null。
   */
  private detectIdenticalCycle(): { period: number; laps: number; tail: Array<{ toolName: string; argsHash: string; resultHash: string }> } | null {
    const history = this.callHistory;
    for (let period = 2; period <= STALL_GUARD_MAX_CYCLE_PERIOD; period++) {
      if (history.length < period * STALL_GUARD_MIN_LAPS) continue;
      let laps = 1;
      while (true) {
        const base = history.length - period * (laps + 1);
        if (base < 0) break;
        let lapEqual = true;
        for (let i = 0; i < period; i++) {
          const a = history[base + i];
          const b = history[history.length - period + i];
          if (a.toolName !== b.toolName || a.argsHash !== b.argsHash || a.resultHash !== b.resultHash) {
            lapEqual = false;
            break;
          }
        }
        if (!lapEqual) break;
        laps++;
      }
      if (laps >= STALL_GUARD_MIN_LAPS) {
        // 周期 1（单一调用重复）由 consecutiveSameResults / no_progress 负责；
        // 此处若尾部 period 段与 period-1 段完全相同说明是更短周期的别名，跳过（继续找更小周期不会命中，
        // 因为从小到大枚举，先命中的一定是最小周期）。
        return {
          period,
          laps,
          tail: history.slice(history.length - period).map((e) => ({ ...e })),
        };
      }
    }
    return null;
  }

  /**
   * 重置所有计数器（新 turn 开始时调用）。
   */
  resetTurn(): void {
    this.exactFailureCounts.clear();
    this.sameToolFailureSigs.clear();
    this.noProgressCounts.clear();
    this.lastResultHash = null;
    this.consecutiveSameResults = 0;
    this.callHistory = [];
    this.webSearchCount = 0;
    this.subagentCount = 0;
    // ★ R16：同参同果 streak 与持久化路径台账一并清零
    this.identicalStreakSig = null;
    this.identicalStreakCount = 0;
    this.identicalStreakFirstCallId = "";
    this.identicalStreakFirstResult = "";
    this.persistedResultPaths.clear();
    // ★ R17：成功重放 streak 一并清零
    this.successfulReplaySig = null;
    this.successfulReplayCount = 0;
    this.successfulReplayLastHash = "";
  }

  /**
   * 获取某个工具的精确失败次数。
   */
  getExactFailureCount(toolName: string, args: Record<string, unknown>): number {
    const sig = this.computeSignature(toolName, args);
    const exactKey = `${sig.toolName}:${sig.argsHash}`;
    return this.exactFailureCounts.get(exactKey) ?? 0;
  }

  /**
   * ★ 2026-12 R14（hermes `11da2bebc75` #96247 before_call 语义）：执行前循环
   * steer 检查。
   *
   * identical-call 家族（exact_failure）的失败次数达到阻断阈值后，**拒绝再次
   * 执行**同参调用，返回带计数的拒绝结果（调用方把它作为工具结果回给模型）——
   * turn 继续，模型下一轮可换招；iteration budget 是忽略 steer 时的兜底。
   * 没有这一步，有副作用工具的「成功重放」会重复其效果（hermes 裁决点名的
   * 主要危害：「a state-changing replay kept duplicating its effect」）。
   *
   * ★ R17（hermes #137170 成功重放 + `_tracks_successful_replay`）：有副作用
   *   工具以相同参数连续成功且结果不变（去标识字段后）达到阈值后，**第 N+1 次
   *   同参调用拒绝执行**——「动作已做，重放只会重复其效果」。轮询器/只读
   *   action/无副作用工具豁免（世界在动，重复是合法观察）。拒绝本身使计数
   *   递增：忽略 steer 的模型每次重发都读到更大的计数（hermes 同款）。
   *
   * @returns 拒绝指令（action="steer"），或 null（放行执行）
   */
  beforeCall(toolName: string, args: Record<string, unknown>): ToolLoopCheckResult | null {
    if (!this.config.hardStopEnabled) return null;
    const sig = this.computeSignature(toolName, args);
    const exactKey = `${sig.toolName}:${sig.argsHash}`;

    // ── exact_failure 家族（R14 原有门）──
    const exactCount = this.exactFailureCounts.get(exactKey) ?? 0;
    if (exactCount >= this.config.exactFailureHaltAfter) {
      this.exactFailureCounts.set(exactKey, exactCount + 1);
      return {
        detection: "exact_failure",
        action: "steer",
        message: `已拒绝再次执行：工具 "${toolName}" 的这一次完全相同的调用此前已失败 ${exactCount} 次并达到阈值 ${this.config.exactFailureHaltAfter}。${LOOP_STEER_CHANGE_COURSE}`,
        count: exactCount + 1,
        threshold: this.config.exactFailureHaltAfter,
      };
    }

    // ── ★ R17 成功重放门（hermes argument-only replay protection）──
    // 有副作用工具同参成功重放达到阈值：本次**不执行**，返回带计数拒绝。
    const replayKey = `${sig.toolName}:${sig.argsHash}`;
    if (
      this.successfulReplaySig === replayKey &&
      this.tracksSuccessfulReplay(toolName, args) &&
      this.successfulReplayCount >= this.config.noProgressHaltAfter
    ) {
      this.successfulReplayCount++;
      return {
        detection: "identical_success_streak",
        action: "steer",
        message: `已拒绝再次执行：工具 "${toolName}" 此前已连续 ${this.successfulReplayCount - 1} 次以相同参数成功且结果不变——操作效果已产生，重复执行只会重复其副作用。${LOOP_STEER_CHANGE_COURSE}`,
        count: this.successfulReplayCount,
        threshold: this.config.noProgressHaltAfter,
      };
    }

    return null;
  }

  /**
   * 获取某个工具名失败过的**不同签名数**（★ R18 后语义：same_tool_failure
   * 计数的唯一口径，与 check() 内 halt 判据同数）。
   */
  getToolFailureCount(toolName: string): number {
    return this.sameToolFailureSigs.get(toolName)?.size ?? 0;
  }

  /**
   * 更新配置。
   */
  updateConfig(config: Partial<ToolLoopGuardrailConfig>): void {
    this.config = { ...this.config, ...config };
  }

  /** 获取当前配置 */
  getConfig(): ToolLoopGuardrailConfig {
    return { ...this.config };
  }

  // ── 内部方法 ──

  /**
   * ★ R17（hermes `is_rate_limited` 对位）：结果是否表明后端在限流。
   * 只用于「失败结果」——成功页面可以提到限流（那是内容不是状态）。
   * 识别：429 状态字面、retry-after/retryAfter 字段、限流措辞（rate limit / throttle / too many requests）。
   */
  private isRateLimitedResult(resultContent: string): boolean {
    const head = resultContent.slice(0, 500);
    if (/\b429\b/i.test(head)) return true;
    if (/retry[-_ ]?after/i.test(head)) return true;
    if (/rate[-_ ]?limit|throttl|too many requests/i.test(head)) return true;
    let parsed: unknown;
    try { parsed = JSON.parse(resultContent); } catch { return false; }
    if (parsed && typeof parsed === "object") {
      const p = parsed as Record<string, unknown>;
      const status = p.status ?? p.statusCode ?? p.httpStatus;
      if (status === 429 || status === "429") return true;
      if (typeof p.retryAfter === "number" && p.retryAfter > 0) return true;
      const errText = String(p.error ?? p.message ?? "");
      if (/rate[-_ ]?limit|throttl|too many requests/i.test(errText)) return true;
    }
    return false;
  }

  /**
   * ★ R18（hermes `_drives_live_ui` 对位）：驱动「活的」UI 的工具——
   * 同一滚动/按键/页面脚本在页面移动时**合法重复**（页面内容在动，
   * 同参重跑是观察推进，不是副作用重放）：
   * - browser_* 驱动类（browser_act / browser_navigate 及其复合形态）；
   * - MCP 侧 `*__browser_*` 命名约定；
   * - computer_use 桌面驱动。
   */
  private drivesLiveUi(toolName: string): boolean {
    if (toolName === "computer_use") return true;
    const bare = toolName.includes("__") ? toolName.split("__").slice(2).join("__") : toolName;
    return bare.startsWith("browser_");
  }

  /**
   * ★ R17（hermes `_tracks_successful_replay` 对位）：该工具的成功重放是否计入
   * 成功重放 streak。无副作用工具（白名单）/ 轮询器 / 只读 action 的重复是
   * 合法观察——世界在动，其同参结果自然在变（progress 变了才不触发）。
   * 未知/插件/MCP 工具默认视为有副作用（fail-closed，hermes 同款）。
   * ★ R18（hermes origin/main 增量）：FAILURE_TOLERANT 工具与 live-UI 驱动
   * 工具豁免（页面移动的浏览器导航是正常重复，不是副作用重放）。
   */
  private tracksSuccessfulReplay(toolName: string, args: Record<string, unknown>): boolean {
    if (!toolMayHaveSideEffect(toolName)) return false;
    if (isRepeatableTool(toolName)) return false;
    if (FAILURE_TOLERANT_TOOL_NAMES.has(toolName)) return false;
    if (this.drivesLiveUi(toolName)) return false;
    const action = typeof args?.action === "string" ? args.action.trim().toLowerCase() : "";
    if (action && READ_ONLY_ACTIONS.has(action)) return false;
    return true;
  }

  /**
   * ★ R17：更新成功重放 streak。同一 (工具, 参数) 连续成功且**去标识字段后的**
   * 结果 hash 不变才累加；结果变了（世界动了）或换了调用即重置。
   * 标识字段（hermes `_IDENTIFIER_KEYS` 对位）：新资源 id/链接/时间戳每次刷新是
   * 合法的——「重发评论」仍应匹配，「进度前进的轮询」不应计入。
   */
  private trackSuccessfulReplay(toolName: string, args: Record<string, unknown>, sig: ToolCallSignature, resultContent: string): void {
    const key = `${sig.toolName}:${sig.argsHash}`;
    if (!this.tracksSuccessfulReplay(toolName, args)) {
      this.successfulReplaySig = null;
      this.successfulReplayCount = 0;
      this.successfulReplayLastHash = "";
      return;
    }
    const replayHash = this.hashString(this.replayResultFingerprint(resultContent));
    if (this.successfulReplaySig === key && replayHash === this.successfulReplayLastHash) {
      this.successfulReplayCount++;
    } else {
      this.successfulReplaySig = key;
      this.successfulReplayLastHash = replayHash;
      this.successfulReplayCount = 1;
    }
  }

  /**
   * ★ R18A（hermes `_without_execute_code_metadata` 对位）：结果哈希源——
   * execute_code 结果先剥 `durationMs`（墙钟计时）与 `kernel.execution_count`
   * （内核簿记）再哈希，使同代码重放的指纹稳定（hermes 实证：一个空
   * execute_code 被重放 147 次零告警）；其他工具原样。非 JSON 结果剥不动，
   * 直接返回原文。
   */
  private toolResultForHash(toolName: string, resultContent: string): string {
    if (toolName !== "execute_code") return resultContent;
    let parsed: unknown;
    try { parsed = JSON.parse(resultContent); } catch { return resultContent; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return resultContent;
    const obj = parsed as Record<string, unknown>;
    const cleaned: Record<string, unknown> = { ...obj };
    delete cleaned["durationMs"];
    const kernel = cleaned["kernel"];
    if (kernel && typeof kernel === "object" && !Array.isArray(kernel)) {
      const k = { ...(kernel as Record<string, unknown>) };
      delete k["execution_count"];
      cleaned["kernel"] = k;
    }
    return JSON.stringify(cleaned);
  }

  /**
   * ★ R17（hermes `_without_identifiers` 对位）：结果的去标识指纹——
   * 去掉标识字段（id/uuid/url/timestamp/created/updated 等），其余保持原样。
   * 非 JSON 结果直接用原文 hash。
   */
  private replayResultFingerprint(resultContent: string): string {
    let parsed: unknown;
    try { parsed = JSON.parse(resultContent); } catch { return resultContent; }
    return JSON.stringify(this.stripIdentifiers(parsed));
  }

  /** 递归剥离标识字段（hermes `_IDENTIFIER_KEYS` + `_IDENTIFIER_KEY_SUFFIXES` 口径）。 */
  private stripIdentifiers(value: unknown): unknown {
    const IDENTIFIER_KEYS = new Set(["id", "ids", "uuid", "guid", "url", "uri", "href", "link", "etag", "timestamp", "created", "updated", "comment_id"]);
    const IDENTIFIER_SUFFIXES = ["_id", "_ids", "_url", "_uri", "_at", "_ts"];
    const isId = (k: string) => {
      const lower = k.toLowerCase();
      if (IDENTIFIER_KEYS.has(lower)) return true;
      return IDENTIFIER_SUFFIXES.some((s) => k.toLowerCase().endsWith(s));
    };
    if (Array.isArray(value)) return value.map((v) => this.stripIdentifiers(v));
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (isId(k)) continue;
        out[k] = this.stripIdentifiers(v);
      }
      return out;
    }
    return value;
  }

  /**
   * 归一化 args：排序 key + 去除动态字段（timestamp、requestId 等）。
   */
  private normalizeArgs(args: Record<string, unknown>): Record<string, unknown> {
    const DYNAMIC_KEYS = new Set([
      "timestamp", "requestId", "request_id", "_ts", "nonce",
      "session_id", "sessionId", "trace_id", "traceId",
    ]);
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(args).sort()) {
      if (DYNAMIC_KEYS.has(key)) continue;
      const val = args[key];
      if (typeof val === "object" && val !== null && !Array.isArray(val)) {
        sorted[key] = this.normalizeArgs(val as Record<string, unknown>);
      } else {
        sorted[key] = val;
      }
    }
    return sorted;
  }

  /**
   * SHA-256 hash 字符串（使用 crypto，截断到 16 字符节省内存）。
   */
  private hashString(s: string): string {
    // 延迟导入避免循环依赖
    const { createHash } = require("crypto") as typeof import("crypto");
    return createHash("sha256").update(s).digest("hex").slice(0, 16);
  }
}

/**
 * 工具循环检测阻断错误。
 * 当达到 halt 阈值时抛出，由调用方捕获并停止工具循环。
 */
export class ToolLoopDetectedError extends Error {
  public readonly detection: string;
  public readonly toolName: string;
  public readonly count: number;

  constructor(result: ToolLoopCheckResult, toolName: string) {
    super(result.message);
    this.name = "ToolLoopDetectedError";
    this.detection = result.detection;
    this.toolName = toolName;
    this.count = result.count;
  }
}
