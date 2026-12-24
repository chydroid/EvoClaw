/**
 * Tool Policy Manager — OpenClaw-style per-agent tool access control.
 *
 * Controls which tools each agent can use, with support for:
 * - Allowlist/denylist modes per agent
 * - Per-category tool restrictions (shell, file, web, browser)
 * - Runtime policy evaluation
 * - Policy inheritance from defaults
 *
 * Integrates with AgentRouter for agent-specific policies.
 */

// ─── Types ────────────────────────────────────────────────────────────────────

/** Agent-level tool policy (mirrors @evoclaw/agent ToolPolicy to avoid circular dep) */
export interface AgentToolPolicy {
  mode: "allowlist" | "denylist";
  tools: string[];
  allowShell?: boolean;
  allowFileOps?: boolean;
  allowWeb?: boolean;
  allowBrowser?: boolean;
  maxFileSize?: number;
}

export interface ToolPolicyRule {
  /** Tool name or category wildcard (e.g., "shell_*") */
  tool: string;
  /** Allow or deny */
  action: "allow" | "deny";
  /** Optional condition for the rule */
  condition?: ToolPolicyCondition;
}

export interface ToolPolicyCondition {
  /** Maximum file size in bytes */
  maxFileSize?: number;
  /** Allowed domains (for web tools) */
  allowedDomains?: string[];
  /** Required approval (for shell exec) */
  requireApproval?: boolean;
  /** Time-based restriction (cron expression) */
  timeRestriction?: string;
}

export interface ToolPolicyConfig {
  /** Policy name */
  name: string;
  /** Rules ordered by priority (first match wins) */
  rules: ToolPolicyRule[];
  /** Default action when no rules match */
  defaultAction: "allow" | "deny";
}

export interface ToolAccessRequest {
  toolName: string;
  agentId: string;
  agentPolicy?: AgentToolPolicy;
  parameters?: Record<string, unknown>;
  sessionId?: string;
}

export interface ToolAccessDecision {
  allowed: boolean;
  reason?: string;
  requiresApproval?: boolean;
  requestId?: string;
}

// ─── Pre-defined category rules ───────────────────────────────────────────────

const SHELL_TOOLS = ["shell_exec", "exec", "bash", "process", "process_manage", "run"];
const FILE_TOOLS = ["file_read", "file_write", "file_delete", "file_list", "file_search"];
const WEB_TOOLS = ["web_search", "web_fetch", "http_request"];
const BROWSER_TOOLS = [
  "browser_navigate", "browser_get", "browser_act", "browser_screenshot",
  "browser_launch", "browser_tabs", "browser_scroll",
  "browser_extract_dom", "browser_login", "browser_wait", "browser_js_eval",
];
const SYSTEM_TOOLS = ["shell_exec", "process", "process_manage", "cron", "scheduler", "gateway"];

export function getToolCategory(toolName: string): string | null {
  if (SHELL_TOOLS.includes(toolName)) return "shell";
  if (FILE_TOOLS.includes(toolName)) return "file";
  if (WEB_TOOLS.includes(toolName)) return "web";
  if (BROWSER_TOOLS.includes(toolName)) return "browser";
  if (SYSTEM_TOOLS.includes(toolName)) return "system";
  return null;
}

// ─── Default policies ─────────────────────────────────────────────────────────

export const DEFAULT_MAIN_POLICY: ToolPolicyConfig = {
  name: "main-agent-full-access",
  rules: [],
  defaultAction: "allow",
};

export const DEFAULT_SANDBOX_POLICY: ToolPolicyConfig = {
  name: "sandbox-agent-restricted",
  rules: [
    { tool: "shell_exec", action: "allow" },
    { tool: "file_read", action: "allow" },
    { tool: "file_write", action: "allow" },
    { tool: "file_list", action: "allow" },
    { tool: "web_search", action: "allow" },
    { tool: "web_fetch", action: "allow" },
  ],
  defaultAction: "deny",
};

export const DEFAULT_GROUP_POLICY: ToolPolicyConfig = {
  name: "group-chat-restricted",
  rules: [
    { tool: "browser_*", action: "deny" },
    { tool: "shell_exec", action: "deny" },
    { tool: "file_delete", action: "deny" },
  ],
  defaultAction: "allow",
};

// ─── Tool Policy Manager ──────────────────────────────────────────────────────

export class ToolPolicyManager {
  private policies = new Map<string, ToolPolicyConfig>();
  private agentPolicies = new Map<string, string>(); // agentId → policyName

  constructor() {
    this.registerPolicy(DEFAULT_MAIN_POLICY);
    this.registerPolicy(DEFAULT_SANDBOX_POLICY);
    this.registerPolicy(DEFAULT_GROUP_POLICY);
  }

  /** Register a named policy */
  registerPolicy(policy: ToolPolicyConfig): void {
    this.policies.set(policy.name, policy);
  }

  /** Assign a policy to an agent */
  assignPolicy(agentId: string, policyName: string): void {
    if (!this.policies.has(policyName)) {
      throw new Error(`Unknown policy: ${policyName}`);
    }
    this.agentPolicies.set(agentId, policyName);
  }

  /** Remove agent policy assignment */
  removeAssignment(agentId: string): void {
    this.agentPolicies.delete(agentId);
  }

  /**
   * 无参数访问判定（R28）：工具清单装配期没有 parameters，也不应触发
   * requireApproval 之外的条件判定。仅供 LLM tools[] 过滤使用；真正执行
   * 仍走 evaluate() 带完整参数复核（一处判定、两处调用，避免双份策略）。
   */
  canUseTool(agentId: string, toolName: string, agentPolicy?: AgentToolPolicy): boolean {
    return this.evaluate({ agentId, toolName, agentPolicy }).allowed;
  }

  /** Check if a tool access request is allowed */
  evaluate(request: ToolAccessRequest): ToolAccessDecision {
    // 1. Check agent-specific tool policy (from AgentRouter)
    if (request.agentPolicy) {
      const decision = this.evaluateAgentPolicy(request.toolName, request.agentPolicy);
      if (decision !== null) return decision;
    }

    // 2. Check assigned named policy
    const policyName = this.agentPolicies.get(request.agentId);
    if (policyName) {
      const policy = this.policies.get(policyName);
      if (policy) {
        return this.evaluatePolicy(request.toolName, policy, request.parameters);
      }
    }

    // 3. Default: fall back to sandbox policy for ALL agents (including
    //    "main"/"default"). Previously these IDs bypassed all policy checks,
    //    which meant a compromised or misconfigured main agent could call any
    //    tool without restriction. The sandbox policy is permissive enough for
    //    normal operation while still blocking explicitly denied tools.
    const sandbox = this.policies.get(DEFAULT_SANDBOX_POLICY.name);
    if (sandbox) {
      return this.evaluatePolicy(request.toolName, sandbox, request.parameters);
    }

    return { allowed: false, reason: "No policy assigned" };
  }

  /** Evaluate against an agent-specific ToolPolicy */
  private evaluateAgentPolicy(
    toolName: string,
    policy: AgentToolPolicy
  ): ToolAccessDecision | null {
    if (policy.mode === "allowlist") {
      // ★ 类别否决必须先于 "*" / 显式 include 判定：否则
      // {mode:"allowlist", tools:["*"], allowShell:false} 会让 shell 工具
      // 在第一个分支直接放行，allow* 系列开关全部失效（denylist 分支已有
      // 同款顺序修正，这里补齐）。
      const category = getToolCategory(toolName);
      if (category === "shell" && policy.allowShell === false) {
        return { allowed: false, reason: "Shell access denied", requiresApproval: true };
      }
      if (category === "file" && policy.allowFileOps === false) {
        return { allowed: false, reason: "File operations denied" };
      }
      if (category === "web" && policy.allowWeb === false) {
        return { allowed: false, reason: "Web access denied" };
      }
      if (category === "browser" && policy.allowBrowser === false) {
        return { allowed: false, reason: "Browser access denied" };
      }
      // 与 denylist 分支一致：受限策略下未分类工具（如 browser_exec / apply_patch /
      // computer_use）不得被 "*" 或显式 include 放行，否则类别拒绝形同虚设。
      if (category === null) {
        const hasRestriction =
          policy.allowShell === false ||
          policy.allowFileOps === false ||
          policy.allowWeb === false ||
          policy.allowBrowser === false;
        if (hasRestriction) {
          return {
            allowed: false,
            reason: `Tool "${toolName}" is unclassified and policy has restrictions; deny by default`,
          };
        }
      }

      if (policy.tools.includes("*")) return { allowed: true };
      if (policy.tools.includes(toolName)) return { allowed: true };
      return { allowed: false, reason: `Tool "${toolName}" not in allowlist` };
    }

    if (policy.mode === "denylist") {
      if (policy.tools.includes(toolName)) {
        return { allowed: false, reason: `Tool "${toolName}" is denied` };
      }
      // 与 allowlist 一致：denylist 模式也检查 category 级别权限，
      // 防止 allowShell===false 时未显式列入 denylist 的 shell 工具被放行。
      const category = getToolCategory(toolName);
      if (category === "shell" && policy.allowShell === false) {
        return { allowed: false, reason: "Shell access denied", requiresApproval: true };
      }
      if (category === "file" && policy.allowFileOps === false) {
        return { allowed: false, reason: "File operations denied" };
      }
      if (category === "web" && policy.allowWeb === false) {
        return { allowed: false, reason: "Web access denied" };
      }
      if (category === "browser" && policy.allowBrowser === false) {
        return { allowed: false, reason: "Browser access denied" };
      }
      // Bug P2-9 修复：原实现对未分类工具（category=null）无条件放行。
      // 当 admin 设置任意 allow*===false 时（意图为限制性策略），
      // 未分类工具可能包含未识别的危险工具（如自定义 shell 命令），
      // 应保守拒绝。仅当所有 allow* 标志均为 true 或未设置时才放行未分类工具。
      if (category === null) {
        const hasRestriction =
          policy.allowShell === false ||
          policy.allowFileOps === false ||
          policy.allowWeb === false ||
          policy.allowBrowser === false;
        if (hasRestriction) {
          return {
            allowed: false,
            reason: `Tool "${toolName}" is unclassified and policy has restrictions; deny by default`,
          };
        }
      }
      return { allowed: true };
    }

    return null;
  }

  /** Evaluate against a named ToolPolicyConfig */
  private evaluatePolicy(
    toolName: string,
    policy: ToolPolicyConfig,
    params?: Record<string, unknown>
  ): ToolAccessDecision {
    // Check each rule in order
    for (const rule of policy.rules) {
      if (this.matchesRule(toolName, rule)) {
        const decision: ToolAccessDecision = {
          allowed: rule.action === "allow",
          reason: rule.action === "deny" ? `Tool "${toolName}" denied by policy "${policy.name}"` : undefined,
          requiresApproval: rule.condition?.requireApproval,
        };

        // Check conditions
        if (decision.allowed && rule.condition) {
          if (rule.condition.maxFileSize && params?.size) {
            const size = Number(params.size);
            if (!Number.isFinite(size) || size > rule.condition.maxFileSize) {
              return { allowed: false, reason: `File size ${size} exceeds limit ${rule.condition.maxFileSize}` };
            }
          }
          if (rule.condition.allowedDomains && params?.url) {
            const url = String(params.url);
            const domain = this.extractDomain(url);
            // BUG 22.1 fix: domain.endsWith(d) 会被子域名攻击绕过。
            // 例如 d="evil.com" 会匹配 "notevil.com"。改为精确匹配或
            // 确保前导点（subdomain 匹配）。
            if (
              domain &&
              !rule.condition.allowedDomains.some((d) => {
                const dl = d.toLowerCase();
                const dom = domain.toLowerCase();
                return dom === dl || dom.endsWith("." + dl);
              })
            ) {
              return { allowed: false, reason: `Domain "${domain}" not in allowlist` };
            }
          }
        }

        return decision;
      }
    }

    // Default action
    return {
      allowed: policy.defaultAction === "allow",
      reason: policy.defaultAction === "deny" ? `No matching rule in policy "${policy.name}"` : undefined,
    };
  }

  /** Check if a rule matches a tool name (supports wildcards) */
  private matchesRule(toolName: string, rule: ToolPolicyRule): boolean {
    if (rule.tool === toolName) return true;
    // Wildcard match: "browser_*" matches "browser_navigate"
    if (rule.tool.endsWith("*")) {
      const prefix = rule.tool.slice(0, -1);
      return toolName.startsWith(prefix);
    }
    return false;
  }

  private extractDomain(url: string): string | null {
    try {
      return new URL(url).hostname;
    } catch {
      return null;
    }
  }

  /** Get all registered policies */
  listPolicies(): ToolPolicyConfig[] {
    return [...this.policies.values()];
  }

  /** Get agent assignments */
  listAssignments(): Array<{ agentId: string; policyName: string }> {
    return [...this.agentPolicies.entries()].map(([agentId, policyName]) => ({
      agentId,
      policyName,
    }));
  }
}