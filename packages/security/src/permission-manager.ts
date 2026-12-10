import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { randomUUID } from "crypto";

export interface PermissionRequest {
  id: string;
  operation: string;
  description: string;
  target: string;
  details: Record<string, unknown>;
  status: "pending" | "approved" | "denied" | "expired";
  requestedAt: Date;
  respondedAt?: Date;
  requestedBy: string;
}

export interface PermissionRule {
  operation: string;
  autoApprove: boolean;
  requireExplicitConsent: boolean;
  description: string;
}

export interface WhitelistEntry {
  operation: string;
  targetPattern: string;
  createdAt: Date;
}

export class PermissionManager {
  private requests = new Map<string, PermissionRequest>();
  private rules = new Map<string, PermissionRule>();
  private approvedOperations = new Map<string, Date>();
  private whitelist: WhitelistEntry[] = [];
  private whitelistedDirs: Array<{ dirPath: string; operations: string[] }> = [];
  /** 周期清理定时器：cleanExpiredRequests() 在生产代码中从未被调用，
   *  导致 requests 和 approvedOperations Map 无界增长。 */
  private cleanupTimer?: ReturnType<typeof setInterval>;

  /**
   * Add a directory to the auto-approve whitelist.
   * All file operations (create/modify/delete) within this directory get
   * automatically approved without prompting the user.
   * @param dirPath Absolute path to the directory
   * @param operations File operations to auto-approve, or ["*"] for all
   */
  addDirectoryWhitelist(dirPath: string, operations: string[]): void {
    const normalized = dirPath.replace(/\\/g, "/").replace(/\/$/, "") + "/";
    this.whitelistedDirs.push({ dirPath: normalized, operations });
    process.stdout.write(`[PermissionManager] Directory whitelisted: ${normalized} → ${operations.join(", ")}\n`);
  }

  /**
   * Check whether a resolved (absolute) path falls within a whitelisted directory
   * for the given operation.
   */
  isPathAutoApproved(resolvedPath: string, operation: string): boolean {
    // BUG 13.1 fix: 原代码用字符串 replace 处理路径遍历，无法处理
    // Windows 反斜杠、`....//`、URL 编码等绕过。改用 path.resolve
    // 规范化后比较前缀，确保路径在白名单目录内。
    const path = require("path") as typeof import("path");
    const normalized = path.resolve(resolvedPath).replace(/\\/g, "/");
    for (const entry of this.whitelistedDirs) {
      if (!entry.operations.includes(operation) && !entry.operations.includes("*")) continue;
      const safeDir = path.resolve(entry.dirPath).replace(/\\/g, "/");
      // 精确匹配目录前缀：必须是 safeDir 本身或 safeDir/... 子路径
      // 防止 "/foo/bar-evil" 误匹配 "/foo/bar"
      if (normalized === safeDir || normalized.startsWith(safeDir + "/")) {
        return true;
      }
    }
    return false;
  }

  constructor(
    private registry: ServiceRegistry,
    private eventBus: EventBus
  ) {
    this.registerDefaultRules();
    // 周期清理过期请求，防止 requests/approvedOperations Map 无界增长
    this.cleanupTimer = setInterval(() => {
      try { this.cleanExpiredRequests(); } catch { /* best-effort */ }
    }, 60_000);
    this.cleanupTimer.unref?.();
  }

  /** 停止清理定时器，在服务关闭时调用 */
  shutdown(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }

  private registerDefaultRules(): void {
    this.rules.set("file_create", {
      operation: "file_create",
      autoApprove: false,
      requireExplicitConsent: true,
      description: "创建文件",
    });

    this.rules.set("file_modify", {
      operation: "file_modify",
      autoApprove: false,
      requireExplicitConsent: true,
      description: "修改文件内容",
    });

    this.rules.set("file_delete", {
      operation: "file_delete",
      autoApprove: false,
      requireExplicitConsent: true,
      description: "删除文件",
    });

    this.rules.set("file_read", {
      operation: "file_read",
      autoApprove: true,
      requireExplicitConsent: false,
      description: "读取文件内容",
    });

    this.rules.set("file_list", {
      operation: "file_list",
      autoApprove: true,
      requireExplicitConsent: false,
      description: "列出文件夹内容",
    });

    this.rules.set("skill_find_and_install", {
      operation: "skill_find_and_install",
      autoApprove: false,
      requireExplicitConsent: true,
      description: "自动查找并安装技能",
    });

    this.rules.set("skill_search", {
      operation: "skill_search",
      autoApprove: true,
      requireExplicitConsent: false,
      description: "搜索可用技能",
    });

    this.rules.set("browser_navigate", {
      operation: "browser_navigate",
      autoApprove: false,
      requireExplicitConsent: true,
      description: "访问网页URL",
    });

    this.rules.set("browser_submit_form", {
      operation: "browser_submit_form",
      autoApprove: false,
      requireExplicitConsent: true,
      description: "提交网页表单",
    });

    // 邮箱账户添加：用户已明确要求首次添加无需人工审批。
    // 凭据本身以 AES-256-CBC 加密落盘（data/email/accounts.json），且读取需
    // EVOCLAW_EMAIL_KEY；真正高危的「发信」仍保留 requireExplicitConsent。
    this.rules.set("email_add_account", {
      operation: "email_add_account",
      autoApprove: true,
      requireExplicitConsent: false,
      description: "添加邮箱账户",
    });

    this.rules.set("email_send", {
      operation: "email_send",
      autoApprove: false,
      requireExplicitConsent: true,
      description: "发送邮件",
    });

    this.rules.set("git_commit", {
      operation: "git_commit",
      autoApprove: false,
      requireExplicitConsent: true,
      description: "提交代码到本地仓库",
    });

    this.rules.set("git_push", {
      operation: "git_push",
      autoApprove: false,
      requireExplicitConsent: true,
      description: "推送代码到远程仓库",
    });

    // ★ R29（A12，举一反三）：补齐三个「调用方已写审批分支、但规则缺失」的操作。
    // 旧实现 requestPermission 对未注册操作一律返回 denied（未知操作类型），
    // 导致 shell_exec / browser_vault_fill_payment 的 pending 分支永不可达、
    // skill_install 元脚本审批恒被拒。注册后这些高危操作才真正走人工确认通道。
    this.rules.set("skill_install", {
      operation: "skill_install",
      autoApprove: false,
      requireExplicitConsent: true,
      description: "安装技能依赖 / 执行安装脚本",
    });

    this.rules.set("shell_exec", {
      operation: "shell_exec",
      autoApprove: false,
      requireExplicitConsent: true,
      description: "执行高危 shell 命令",
    });

    this.rules.set("browser_vault_fill_payment", {
      operation: "browser_vault_fill_payment",
      autoApprove: false,
      requireExplicitConsent: true,
      description: "填充支付卡信息",
    });
  }

  addToWhitelist(operation: string, target: string): WhitelistEntry {
    const existing = this.whitelist.find(
      (e) => e.operation === operation && e.targetPattern === target
    );
    if (existing) return existing;

    const entry: WhitelistEntry = {
      operation,
      targetPattern: target,
      createdAt: new Date(),
    };
    this.whitelist.push(entry);

    this.eventBus.publish(
      "permission.whitelist_added",
      { operation, target },
      "permission-manager"
    ).catch((err) => process.stderr.write('[PermissionManager] event publish failed: ' + err + '\n'));

    return entry;
  }

  removeFromWhitelist(operation: string, target: string): boolean {
    const idx = this.whitelist.findIndex(
      (e) => e.operation === operation && e.targetPattern === target
    );
    if (idx === -1) return false;
    this.whitelist.splice(idx, 1);
    return true;
  }

  isWhitelisted(operation: string, target: string): boolean {
    for (const entry of this.whitelist) {
      if (entry.operation !== operation) continue;
      if (this.matchTarget(target, entry.targetPattern)) return true;
    }
    return false;
  }

  getWhitelist(): WhitelistEntry[] {
    return [...this.whitelist];
  }

  private matchTarget(target: string, pattern: string): boolean {
    if (pattern.endsWith("*")) {
      const prefix = pattern.slice(0, -1);
      if (!target.startsWith(prefix)) return false;
      // 防止路径穿越：/safe/* 不应匹配 /safe/../etc/passwd。
      // 检查剩余路径中是否包含 ".." 段（同时处理 / 和 \ 分隔符）。
      const remaining = target.slice(prefix.length).replace(/\\/g, "/");
      if (remaining.split("/").some((seg) => seg === "..")) return false;
      return true;
    }
    return target === pattern;
  }

  requestPermission(
    operation: string,
    target: string,
    details: Record<string, unknown>,
    requestedBy: string = "system"
  ): PermissionRequest {
    if (this.isWhitelisted(operation, target)) {
        const approved: PermissionRequest = {
          id: randomUUID(),
        operation,
        description: `白名单授权: ${operation}`,
        target,
        details,
        status: "approved",
        requestedAt: new Date(),
        respondedAt: new Date(),
        requestedBy,
      };
      this.requests.set(approved.id, approved);
      this.approvedOperations.set(`${operation}:${target}`, new Date());
      return approved;
    }

    if (this.isApprovedForOperation(operation, target)) {
      const approved: PermissionRequest = {
        id: randomUUID(),
        operation,
        description: `已批准: ${operation}`,
        target,
        details,
        status: "approved",
        requestedAt: new Date(),
        respondedAt: new Date(),
        requestedBy,
      };
      this.requests.set(approved.id, approved);
      this.approvedOperations.set(`${operation}:${target}`, new Date());
      return approved;
    }

    const rule = this.rules.get(operation);

    if (rule?.autoApprove) {
      const approved: PermissionRequest = {
        id: randomUUID(),
        operation,
        description: rule.description,
        target,
        details,
        status: "approved",
        requestedAt: new Date(),
        respondedAt: new Date(),
        requestedBy,
      };
      this.requests.set(approved.id, approved);
      this.approvedOperations.set(`${operation}:${target}`, new Date());

      this.eventBus.publish(
        "permission.auto_approved",
        { requestId: approved.id, operation, target },
        "permission-manager"
      ).catch((err) => process.stderr.write('[PermissionManager] event publish failed: ' + err + '\n'));

      return approved;
    }

    if (rule?.requireExplicitConsent) {
      const request: PermissionRequest = {
        id: randomUUID(),
        operation,
        description: rule.description,
        target,
        details,
        status: "pending",
        requestedAt: new Date(),
        requestedBy,
      };

      this.requests.set(request.id, request);

      this.eventBus.publish(
        "permission.requested",
        { requestId: request.id, operation, target, details },
        "permission-manager"
      ).catch((err) => process.stderr.write('[PermissionManager] event publish failed: ' + err + '\n'));

      return request;
    }

    const denied: PermissionRequest = {
      id: randomUUID().slice(0, 8),
      operation,
      description: "未知操作类型",
      target,
      details,
      status: "denied",
      requestedAt: new Date(),
      respondedAt: new Date(),
      requestedBy,
    };

    this.requests.set(denied.id, denied);
    return denied;
  }

  approveRequest(requestId: string, addToWhitelist: boolean = false): PermissionRequest | undefined {
    const request = this.requests.get(requestId);
    if (!request || request.status !== "pending") return undefined;

    request.status = "approved";
    request.respondedAt = new Date();
    this.approvedOperations.set(`${request.operation}:${request.target}`, new Date());

    if (addToWhitelist) {
      this.addToWhitelist(request.operation, request.target);
    }

    this.eventBus.publish(
      "permission.approved",
      {
        requestId,
        operation: request.operation,
        target: request.target,
        whitelisted: addToWhitelist,
      },
      "permission-manager"
    ).catch((err) => process.stderr.write(`[PermissionManager] event publish failed: ${err}\n`));

    return request;
  }

  denyRequest(requestId: string): PermissionRequest | undefined {
    const request = this.requests.get(requestId);
    if (!request || request.status !== "pending") return undefined;

    request.status = "denied";
    request.respondedAt = new Date();

    this.eventBus.publish(
      "permission.denied",
      { requestId, operation: request.operation, target: request.target },
      "permission-manager"
    ).catch((err) => process.stderr.write('[PermissionManager] event publish failed: ' + err + '\n'));

    return request;
  }

  checkApproval(operation: string, target: string): boolean {
    const approvedAt = this.approvedOperations.get(`${operation}:${target}`);
    if (!approvedAt) return false;

    const fiveMinutes = 5 * 60 * 1000;
    const elapsed = Date.now() - approvedAt.getTime();
    if (elapsed > fiveMinutes) {
      this.approvedOperations.delete(`${operation}:${target}`);
      return false;
    }

    return true;
  }

  isApprovedForOperation(operation: string, target: string): boolean {
    if (this.isWhitelisted(operation, target)) return true;
    if (this.checkApproval(operation, target)) return true;

    for (const [, req] of this.requests) {
      if (
        req.operation === operation &&
        req.target === target &&
        req.status === "approved"
      ) {
        const elapsed = Date.now() - new Date(req.respondedAt!).getTime();
        if (elapsed < 5 * 60 * 1000) return true;
      }
    }

    return false;
  }

  getPendingRequests(): PermissionRequest[] {
    return Array.from(this.requests.values()).filter(
      (r) => r.status === "pending"
    );
  }

  getRequest(requestId: string): PermissionRequest | undefined {
    return this.requests.get(requestId);
  }

  getAllRequests(): PermissionRequest[] {
    return Array.from(this.requests.values());
  }

  cleanExpiredRequests(ttlMs: number = 10 * 60 * 1000): number {
    let removed = 0;
    const now = Date.now();

    for (const [key, req] of this.requests) {
      const elapsed = now - req.requestedAt.getTime();
      if (elapsed > ttlMs) {
        if (req.status === "pending") {
          req.status = "expired";
        }
        this.requests.delete(key);
        removed++;
      }
    }

    for (const [op, time] of this.approvedOperations) {
      if (now - time.getTime() > 5 * 60 * 1000) {
        this.approvedOperations.delete(op);
      }
    }

    return removed;
  }

  async healthCheck(): Promise<boolean> {
    return true;
  }
}