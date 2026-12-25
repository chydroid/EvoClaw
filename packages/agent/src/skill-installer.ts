/**
 * Skill installation and file download logic, extracted from AgentModelExecutor.
 *
 * All methods are standalone exported functions that receive a `SkillInstallerDeps`
 * object instead of accessing class members via `this`.
 */

import type { ServiceRegistry } from "@evoclaw/core";
import { hasBlockingThreats, isBlockingThreat, scanSkill } from "@evoclaw/security";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import * as http from "http";
import * as https from "https";
import { URL } from "url";

// ─── Result types ─────────────────────────────────────────────────────────────

export interface SkillInstallResult {
  reply: string;
  tokensUsed: number;
  duration: number;
  permissionRequests: Array<{ id: string; operation: string; description: string; target: string }>;
  toolsExecuted: boolean;
}

export interface ApiKeyConfigResult {
  skillId: string;
  configured: boolean;
  message: string;
}

export interface DownloadAndExtractResult {
  skillPath: string | null;
  error?: string;
}

// ─── Dependencies interface ────────────────────────────────────────────────────

export interface SkillInstallerDeps {
  registry: ServiceRegistry;
  workspacePath: string;
}

// ─── Skill install entry point ────────────────────────────────────────────────

export async function handleSkillInstall(
  deps: SkillInstallerDeps,
  message: string,
  skillManager: { searchLocalSkills(query: Record<string, unknown>): Promise<unknown>; listSkills(): unknown[]; installSkill?(path: string): Promise<unknown> } | undefined,
  startTime: number,
  _sessionId: string
): Promise<SkillInstallResult | null> {
  try {
    // Get currently installed skills
    const installedSkills = await skillManager?.listSkills() || [];
    const installedNames = new Set(
      (installedSkills as Array<Record<string, unknown>>)
        .map((s) => (s.name as string) || "")
        .filter(Boolean)
    );

    // ── Detect if user wants to install specific skills ──
    // Match: "安装 weather, translator" or "安装 skill1 skill2"
    const specificSkillMatch = message.match(/(?:安装|下载|添加)\s*(?:技能)?\s*[:：]?\s*(.+)/i);
    const selectedSkills = extractSkillNames(message, specificSkillMatch);

    // ── Extract API key from user message ──
    const extractedApiKey = extractApiKey(message);

    // ── "查找并安装"复合请求：用户描述任务需求，由系统搜索并安装 ──
    // 匹配 "查找可以查询股市行情的技能并安装"、"找一个能翻译的技能装上" 等模式。
    // 必须在 batch install 之前处理，否则 "查找可以..." 会被识别为技能名（实际会被过滤）。
    const findAndInstallMatch = message.match(
      /(?:帮\s*我\s*)?(?:查找?|找一下|搜索|查一下|看看|有没有|需要|想要).{0,20}?(?:能够?|可以|能|会)?(.+?)(?:的|之)?(?:技能|skill).{0,10}?(?:并\s*)?(?:安装|下载|添加|装(?:上|一下)?)/i
    );
    if (findAndInstallMatch && findAndInstallMatch[1]) {
      const taskDescription = findAndInstallMatch[1].trim();
      if (taskDescription.length >= 2) {
        const result = await handleFindAndInstall(deps, taskDescription, installedNames, startTime, extractedApiKey);
        if (result) return result;
        // 若搜索未找到匹配，继续走 browse 模式让用户手动选
      }
    }

    // ── Batch install mode ──
    if (selectedSkills.length > 0) {
      return await handleBatchSkillInstall(deps, selectedSkills, installedNames, startTime, extractedApiKey);
    }

    // ── If message contains URLs but we couldn't extract them, fall through to LLM ──
    // Regex-based parsing is fragile for natural language; the LLM can understand
    // complex intent and use skill_list/skill_manage tools to handle it properly.
    if (/https?:\/\//i.test(message)) {
      process.stdout.write(`[AgentModelExecutor] Skill install request contains URLs but extraction failed, falling through to LLM\n`);
      return null;
    }

    // ── 本地 ZIP 扫描模式：用户放入 ZIP 到 data/skills/ 后说"安装技能" ──
    // 扫描 data/skills/*.zip，解压并安装。安装成功后删除 ZIP 文件避免重复扫描。
    // 仅在用户明确说"安装技能"且未指定具体技能名/URL 时触发。
    const localZipResult = await scanAndInstallLocalZips(deps, startTime);
    if (localZipResult) {
      return localZipResult;
    }

    // ── Browse mode: show available skills ──
    // ★ 2026-10-28 修复（v5 Task 7 事故）：browse 兜底会劫持任何到达此处的消息
    //   （旧 installSpecificSkill 正则把 "logging 配置 max-size" 误判为
    //   "安装 max-size" 技能请求，docker-compose 任务被 0-token 技能列表回复
    //   顶替）。只有消息确实表达"安装技能"意图时才返回技能列表；否则返回
    //   null 交给 LLM 走完整流程。
    const explicitInstallIntent = /(?:技能|skill|安装|下载|添加|全部安装|装一下)/i;
    if (!explicitInstallIntent.test(message)) {
      process.stdout.write(`[AgentModelExecutor] Skill install path reached without explicit intent — falling through to LLM\n`);
      return null;
    }

    // Use SkillDispatcher for comprehensive skill discovery
    const skillDispatcher = deps.registry?.resolveService<{
      getSkillSummary(): Promise<{
        local: Array<{ name: string; description: string; version: string }>;
        remote: Array<{ name: string; description: string; rating: number; downloads: number }>;
        installed: Array<{ name: string; id: string }>;
      }>;
      searchForTask(task: string, max?: number): Promise<Array<{ skillName: string; description?: string; relevance: number; source: string }>>;
    }>("skillDispatcher");

    let localSkills: Array<{ name: string; path?: string; description: string; version: string }> = [];
    let remoteSkills: Array<{ name: string; description: string; rating: number; downloads: number }> = [];

    if (skillDispatcher) {
      try {
        const summary = await skillDispatcher.getSkillSummary();
        const installedFromSummary = new Set(summary.installed.map(s => s.name));
        // Merge installedNames
        for (const s of summary.installed) { installedNames.add(s.name); }
        localSkills = summary.local.filter(s => !installedFromSummary.has(s.name));
        remoteSkills = summary.remote.filter(s => !installedFromSummary.has(s.name) && !localSkills.some(l => l.name === s.name));
      } catch (err) {
        process.stderr.write(`[AgentModelExecutor] SkillDispatcher summary failed: ${err}\n`);
      }
    }

    // Fallback: use registry directly
    if (remoteSkills.length === 0) {
      try {
        const skillRegistry = deps.registry?.resolveService<{
          searchRemote(query: Record<string, unknown>): Promise<{ entries: Array<{ name: string; description: string; version: string; rating: number; downloads: number; category: string }> }>;
        }>("skillRegistry");

        if (skillRegistry) {
          const result = await skillRegistry.searchRemote({ keyword: "", limit: 30, sortBy: "downloads" });
          if (result?.entries) {
            remoteSkills = result.entries
              .filter((s: { name: string }) => !installedNames.has(s.name))
              .map((s: { name: string; description: string; rating: number; downloads: number }) => ({
                name: s.name,
                description: s.description,
                rating: s.rating,
                downloads: s.downloads,
              }));
          }
        }
      } catch (err) {
        process.stderr.write(`[AgentModelExecutor] Remote skill search failed: ${err}\n`);
      }
    }

    // Fallback: use AutoSkillManager for local discoverable skills
    if (localSkills.length === 0) {
      const autoSkillManager = deps.registry?.resolveService<{
        listDiscoverableSkills(): Array<{ name: string; path: string; description: string; version: string }>;
      }>("autoSkillManager");
      if (autoSkillManager) {
        localSkills = autoSkillManager.listDiscoverableSkills()
          .filter(s => !installedNames.has(s.name));
      }
    }

    // Merge remote into unified list (remote not in local)
    const seenNames = new Set(localSkills.map(s => s.name));
    const allAvailable = [
      ...localSkills.map(s => ({ name: s.name, description: s.description, version: s.version, rating: 0, downloads: 0, source: "本地" as const })),
      ...remoteSkills.filter(s => !seenNames.has(s.name)).map(s => ({ name: s.name, description: s.description, version: "0.1.0", rating: s.rating, downloads: s.downloads, source: "远端" as const })),
    ];

    // Sort: local first, then by downloads
    allAvailable.sort((a, b) => {
      if (a.source !== b.source) return a.source === "本地" ? -1 : 1;
      return b.downloads - a.downloads;
    });

    const notInstalled = allAvailable.filter(s => !installedNames.has(s.name));

    if (notInstalled.length === 0) {
      return {
        reply: "✅ 所有可发现的技能已经安装完成！\n\n当前已安装: " +
               Array.from(installedNames).map(n => `\`${n}\``).join(", ") +
               "\n\n需要特定技能请告诉我名称，或描述任务我会自动匹配合适的技能。",
        tokensUsed: 0,
        duration: Date.now() - startTime,
        permissionRequests: [],
        toolsExecuted: false,
      };
    }

    // Build response with rich formatting
    let reply = "📦 **技能安装助手**\n\n";
    reply += `发现 **${notInstalled.length}** 个可安装技能：\n\n`;

    // Group: local first, then remote
    const localAvailable = notInstalled.filter(s => s.source === "本地");
    const remoteAvailable = notInstalled.filter(s => s.source === "远端");

    if (localAvailable.length > 0) {
      reply += "📁 **本地可用技能**\n";
      localAvailable.forEach((skill, i) => {
        reply += `${i + 1}. **\`${skill.name}\`** - ${skill.description || "无描述"}\n`;
      });
      reply += "\n";
    }

    if (remoteAvailable.length > 0) {
      reply += "🌐 **远端注册表技能**\n";
      remoteAvailable.forEach((skill, i) => {
        const stars = "★".repeat(Math.min(5, Math.floor(skill.rating))) + "☆".repeat(Math.max(0, 5 - Math.floor(skill.rating)));
        const label = skill.downloads > 20000 ? "🔥" : skill.downloads > 10000 ? "⭐" : "📌";
        reply += `${i + 1}. **\`${skill.name}\`** ${label} ${stars} (${(skill.downloads/1000).toFixed(0)}k) - ${skill.description || "无描述"}\n`;
      });
      reply += "\n";
    }

    reply += "---\n";
    reply += "💡 **安装方式**:\n";
    reply += "• 回复技能名安装: `安装 weather`\n";
    reply += "• 批量安装: `安装 weather, translator, news-search`\n";
    reply += "• 全部安装: `全部安装` 或 `install all`\n\n";
    reply += "已安装: " + (installedNames.size > 0 ? Array.from(installedNames).map(n => `\`${n}\``).join(", ") : "无") + "\n";

    return {
      reply,
      tokensUsed: 0,
      duration: Date.now() - startTime,
      permissionRequests: [],
      toolsExecuted: false,
    };
  } catch (err) {
    return {
      reply: `❌ 获取技能列表时出错: ${err instanceof Error ? err.message : String(err)}`,
      tokensUsed: 0,
      duration: Date.now() - startTime,
      permissionRequests: [],
      toolsExecuted: false,
    };
  }
}

// ─── Extract skill names / URLs ───────────────────────────────────────────────

/**
 * Extract skill names or URLs from user message for batch install.
 * Supports: skill names, archive URLs (.zip/.tar.gz/.tgz), direct SKILL.md URLs,
 * and Hermes-style GitHub identifiers (`owner/repo/path` → GitHub 安装).
 */
export function extractSkillNames(message: string, regexMatch: RegExpMatchArray | null): string[] {
  const names: string[] = [];

  // "全部安装" or "install all" → return empty (caller handles)
  if (/全部安装|install\s+all|安装所有/i.test(message)) {
    return ["__ALL__"];
  }

  // ── Phase 1: Extract URLs from message ──
  // 对齐 hermes `skills install <identifier>`：既接受压缩包，也接受直接
  // 指向 SKILL.md 的 HTTP(S) URL（hermes_cli/subcommands/skills.py 的
  // `identifier` 帮助文本明确支持后者）。
  // Match URLs ending in .zip/.tar.gz/.tgz or SKILL.md (with optional parenthesized label).
  const urlPattern = /https?:\/\/[^\s`<>]+\.(?:zip|tar\.gz|tgz|SKILL\.md)(?:\([^)]*\))?/gi;
  let urlMatch: RegExpExecArray | null;
  while ((urlMatch = urlPattern.exec(message)) !== null) {
    const rawUrl = urlMatch[0];
    // Strip trailing parenthesized label like (行情数据)
    const cleanUrl = rawUrl.replace(/\([^)]*\)$/, "");
    names.push(cleanUrl);
  }

  // If URLs were found, return them directly (URL-based install mode)
  if (names.length > 0) {
    return names;
  }

  // ── Phase 1b: Hermes-style qualified identifier (`owner/repo/path`) ──
  // 例：`openai/skills/skill-creator`、`anthropics/skills/pdf`。
  // ★ 修复（H2）：旧实现把 identifier 拆到末段当 ClawHub slug——`anthropics/skills/pdf`
  //   变成安装 `pdf`，装到完全不相干的包；用户指名的仓库/路径被静默丢弃。
  //   对齐 hermes skills_hub_github `_split_repo_id`：三段以上 = GitHub 安装，
  //   前缀 `github:` 保留为显式来源标记（skills_hub_search 同款）。
  const qualifiedPattern = /(?:安装|下载|添加)\s*(?:技能)?\s*[:：]?\s*([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.\/-]+)/g;
  let qMatch: RegExpExecArray | null;
  while ((qMatch = qualifiedPattern.exec(message)) !== null) {
    const identifier = qMatch[1].replace(/\/+$/, "");
    // ≥3 段即 owner/repo/path 形态：保留完整 identifier 交给 GitHub 安装器，
    // 不再做末段替换。若显式带 github: 前缀则原样透传。
    names.push(identifier.startsWith("github:") ? identifier : `github:${identifier}`);
  }
  if (names.length > 0) {
    return names;
  }

  // ── Phase 2: Extract skill names from text ──
  if (regexMatch && regexMatch[1]) {
    // Strip trailing punctuation and noise
    let raw = regexMatch[1].trim();
    // Remove trailing sentence-ending punctuation
    raw = raw.replace(/[。.!！?？]+$/, "").trim();
    // Remove trailing ", etc" or similar
    raw = raw.replace(/[,，]\s*(etc|等等|之类的)\s*$/i, "").trim();

    // Split by Chinese/English commas, Chinese enumeration markers, or whitespace
    const parts = raw.split(/[,，、，\s]+/).filter(Boolean);
    for (const part of parts) {
      const clean = part.trim();
      if (clean.length < 2) continue;
      // Expanded noise word filter — includes demonstratives, quantifiers, and common phrases
      if (/^(技能|skill|skills?|一个|几个|这些|那些|这个|哪个|帮我|给我|请|需要|以下|下面|这些|那|的|和|与|及|等|还有|并且|同时|相同|跟|有关|使用|配置|设置)$/i.test(clean)) continue;
      // Filter out pure Chinese phrases that are unlikely to be skill names
      // (skill names in this ecosystem use ASCII alphanumeric identifiers)
      if (/^[\u4e00-\u9fff]{2,}$/.test(clean)) continue;
      // Filter out phrases that look like natural language (contain Chinese + other chars mixed in non-identifier ways)
      if (/^[\u4e00-\u9fff]/.test(clean) && !/^[a-zA-Z0-9_\-]+$/.test(clean)) continue;
      names.push(clean);
    }
  }

  // Also try to extract skill names from pattern like "安装 skill1 skill2"
  const altMatch = message.match(/安装\s+([\w-]+(?:\s+[\w-]+)*)/i);
  if (altMatch && names.length === 0) {
    const parts = altMatch[1].split(/\s+/).filter(s => s.length >= 2 && s !== "技能" && s !== "skill");
    names.push(...parts);
  }

  return names;
}

// ─── Extract API key ──────────────────────────────────────────────────────────

/**
 * Extract API key from user message.
 * Matches patterns like "API key为xxx", "API key: xxx", "apikey=xxx", "密钥是xxx", etc.
 */
export function extractApiKey(message: string): string | null {
  // Pattern 1: "API key为/是/=: value" (Chinese-style)
  const cnMatch = message.match(/(?:API\s*key|api\s*key|密钥|apikey|api_key)\s*(?:为|是|=|[:：])\s*([A-Za-z0-9+/=._\-]{16,})/i);
  if (cnMatch) return cnMatch[1];

  // Pattern 2: "key为/是/=: value" (short form)
  const shortMatch = message.match(/(?:key|KEY)\s*(?:为|是|=|[:：])\s*([A-Za-z0-9+/=._\-]{16,})/i);
  if (shortMatch) return shortMatch[1];

  // Pattern 3: Standalone long base64-like string after "key" keyword
  const base64Match = message.match(/(?:API\s*key|api\s*key|密钥|apikey|api_key)\s*(?:为|是|=|[:：])\s*([A-Za-z0-9+/]{20,}={0,3})/i);
  if (base64Match) return base64Match[1];

  return null;
}

// ─── Configure skill API key ──────────────────────────────────────────────────

/**
 * Configure API key for installed skills.
 * Writes to skill's _config.json and/or external config files declared in SKILL.md.
 */
export async function configureSkillApiKey(deps: SkillInstallerDeps, skillIds: string[], apiKey: string): Promise<ApiKeyConfigResult[]> {
  const results: ApiKeyConfigResult[] = [];

  for (const skillId of skillIds) {
    try {
      const skillManager = deps.registry?.resolveService<{
        getSkill(id: string): Promise<{ id: string; name: string; installPath: string; config: Record<string, unknown>; openclawMeta?: { requires?: { env?: string[] }; primaryEnv?: string } } | undefined>;
        saveSkillConfig(id: string, config: Record<string, unknown>): boolean;
      }>("skillManager");

      if (!skillManager) {
        results.push({ skillId, configured: false, message: "技能管理器未就绪" });
        continue;
      }

      const skill = await skillManager.getSkill(skillId);
      if (!skill) {
        results.push({ skillId, configured: false, message: "技能未找到" });
        continue;
      }

      // 1. Write to skill's _config.json (for skills that declare env vars in openclawMeta)
      const envVars = skill.openclawMeta?.requires?.env || [];
      const primaryEnv = skill.openclawMeta?.primaryEnv;
      const configUpdate: Record<string, unknown> = { ...skill.config };

      // Set the API key for all declared env vars that look like API key fields
      for (const envVar of envVars) {
        if (/API.?KEY|SECRET|TOKEN|CREDENTIAL/i.test(envVar) || envVar === primaryEnv) {
          configUpdate[envVar] = apiKey;
        }
      }

      // If no specific env vars, try common patterns
      if (envVars.length === 0) {
        // Look for existing config keys that look like API key fields
        for (const key of Object.keys(configUpdate)) {
          if (/API.?KEY|SECRET|TOKEN|CREDENTIAL/i.test(key)) {
            configUpdate[key] = apiKey;
          }
        }
      }

      skillManager.saveSkillConfig(skillId, configUpdate);

      // 2. Write to external config files declared in SKILL.md
      // Parse SKILL.md for credential file paths and field names
      const skillDir = path.dirname(skill.installPath);
      const skillMdPath = path.join(skillDir, "SKILL.md");
      if (fs.existsSync(skillMdPath)) {
        const skillMd = fs.readFileSync(skillMdPath, "utf-8");

        // Match patterns like:
        //   凭证文件: ~/.config/ciccwm/config.json
        //   凭证字段: CICCWM_API_KEY
        const configFileMatch = skillMd.match(/凭证文件\s*[:：]\s*(.+)/);
        const configFieldMatch = skillMd.match(/凭证字段\s*[:：]\s*(\w+)/);

        if (configFileMatch && configFieldMatch) {
          let configPath = configFileMatch[1].trim();
          const fieldName = configFieldMatch[1].trim();

          // Expand ~ to home directory
          if (configPath.startsWith("~")) {
            configPath = path.join(process.env.HOME || process.env.USERPROFILE || "", configPath.slice(1));
          }

          // Ensure directory exists
          const configDir = path.dirname(configPath);
          if (!fs.existsSync(configDir)) {
            fs.mkdirSync(configDir, { recursive: true });
          }

          // Read existing config or create new one
          let existingConfig: Record<string, unknown> = {};
          if (fs.existsSync(configPath)) {
            try {
              existingConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));
            } catch { /* ignore parse errors */ }
          }

          existingConfig[fieldName] = apiKey;
          fs.writeFileSync(configPath, JSON.stringify(existingConfig, null, 2), "utf-8");

          results.push({ skillId, configured: true, message: `已配置 ${fieldName} 到 ${configPath}` });
        } else {
          results.push({ skillId, configured: true, message: "已保存到技能配置" });
        }
      } else {
        results.push({ skillId, configured: true, message: "已保存到技能配置" });
      }
    } catch (err) {
      results.push({ skillId, configured: false, message: err instanceof Error ? err.message : String(err) });
    }
  }

  return results;
}

// ─── Batch skill install ──────────────────────────────────────────────────────

/**
 * Handle "find and install" compound requests.
 * User describes a task (e.g. "查询股市行情"), system searches ClawHub marketplace
 * for matching skills, lists candidates, and auto-installs if only one match found.
 *
 * Returns null if no match found (caller should fall through to browse mode).
 */
export async function handleFindAndInstall(
  deps: SkillInstallerDeps,
  taskDescription: string,
  installedNames: Set<string>,
  startTime: number,
  _apiKey?: string | null
): Promise<SkillInstallResult | null> {
  process.stdout.write(`[SkillInstaller] findAndInstall: taskDescription="${taskDescription}"\n`);

  // 通过 SkillMarketplace.searchRemote 搜索 ClawHub
  type MarketplaceLike = {
    searchRemote(query: string, limit?: number): Promise<Array<{
      slug: string;
      displayName: string;
      summary?: string;
    }>>;
    install(name: string): Promise<{ success: boolean; error?: string; installedPath?: string }>;
  };
  const skillManager = deps.registry?.resolveService<{
    getMarketplace(): MarketplaceLike;
  }>("skillManager");

  if (!skillManager) {
    return null;
  }

  let marketplace: MarketplaceLike | null = null;
  try {
    marketplace = skillManager.getMarketplace();
  } catch {
    marketplace = null;
  }
  if (!marketplace) return null;

  // 搜索 ClawHub（用任务描述作为关键词）
  let results: Array<{ slug: string; displayName: string; summary?: string }> = [];
  try {
    results = await marketplace.searchRemote(taskDescription, 10);
  } catch (err) {
    process.stderr.write(`[SkillInstaller] findAndInstall search failed: ${err}\n`);
    return null;
  }

  // 过滤已安装的
  const candidates = results.filter(r => !installedNames.has(r.slug));
  if (candidates.length === 0) {
    return null;
  }

  // 如果只有一个匹配，直接安装
  if (candidates.length === 1) {
    const skill = candidates[0];
    process.stdout.write(`[SkillInstaller] findAndInstall: single match "${skill.slug}", installing...\n`);
    try {
      const installResult = await marketplace.install(skill.slug);
      if (installResult.success) {
        return {
          reply: `🔍 根据您的需求「${taskDescription}」找到技能：\n\n**\`${skill.slug}\`** — ${skill.summary || skill.displayName || "无描述"}\n\n✅ 已自动安装成功\n\n您现在可以使用该技能处理相关任务了。`,
          tokensUsed: 0,
          duration: Date.now() - startTime,
          permissionRequests: [],
          toolsExecuted: false,
        };
      } else {
        return {
          reply: `🔍 根据您的需求「${taskDescription}」找到技能：**\`${skill.slug}\`**\n\n❌ 安装失败：${installResult.error || "未知错误"}\n\n请稍后重试，或在技能管理页面手动安装。`,
          tokensUsed: 0,
          duration: Date.now() - startTime,
          permissionRequests: [],
          toolsExecuted: false,
        };
      }
    } catch (err) {
      return {
        reply: `🔍 根据您的需求「${taskDescription}」找到技能：**\`${skill.slug}\`**\n\n❌ 安装出错：${err instanceof Error ? err.message : String(err)}`,
        tokensUsed: 0,
        duration: Date.now() - startTime,
        permissionRequests: [],
        toolsExecuted: false,
      };
    }
  }

  // 多个匹配：列出让用户选择
  let reply = `🔍 根据您的需求「${taskDescription}」找到 **${candidates.length}** 个相关技能：\n\n`;
  candidates.forEach((skill, i) => {
    reply += `${i + 1}. **\`${skill.slug}\`** — ${skill.summary || skill.displayName || "无描述"}\n`;
  });
  reply += `\n💡 回复 \`安装 <技能名>\` 选择安装，例如：\`安装 ${candidates[0].slug}\`\n`;
  const batchExample = candidates.slice(0, 3).map(s => s.slug).join(", ");
  reply += `或批量安装：\`安装 ${batchExample}\``;
  return {
    reply,
    tokensUsed: 0,
    duration: Date.now() - startTime,
    permissionRequests: [],
    toolsExecuted: false,
  };
}

/**
 * 安装后重建 AutoSkillManager 的 TF-IDF 语料。
 *
 * 历史缺陷：URL / 本地 ZIP 安装路径直接调 skillManager.installSkill()，
 * 绕开了 batchInstall 末尾的 buildCorpus()，导致新装的技能在
 * skill_list(action=search) / findSkillForTask 中搜不到，要等重启才可见。
 */
function rebuildSkillCorpus(deps: SkillInstallerDeps): void {
  try {
    const asm = deps.registry?.resolveService<{ buildCorpus(): void }>("autoSkillManager");
    asm?.buildCorpus();
  } catch { /* best-effort：语料重建失败不影响安装结果 */ }
}

/**
 * Scan local skills/ directory for ZIP files and install them.
 * Triggered when user explicitly says "安装技能" without specifying names or URLs.
 * Scans data/skills/*.zip for valid SKILL.md archives and installs them in one pass.
 *
 * Returns null if no ZIP files found (caller should continue to other install modes).
 */
export async function scanAndInstallLocalZips(
  deps: SkillInstallerDeps,
  startTime: number
): Promise<SkillInstallResult | null> {
  const skillsDir = path.resolve(deps.workspacePath, "data", "skills");
  if (!fs.existsSync(skillsDir)) return null;

  let zipFiles: string[] = [];
  try {
    zipFiles = fs.readdirSync(skillsDir)
      .filter(f => f.toLowerCase().endsWith(".zip"))
      .map(f => path.join(skillsDir, f));
  } catch {
    return null;
  }

  if (zipFiles.length === 0) return null;

  process.stdout.write(`[SkillInstaller] Found ${zipFiles.length} ZIP file(s) in skills/, installing...\n`);

  const skillManager = deps.registry?.resolveService<{
    installSkill(path: string): Promise<{ name: string }>;
  }>("skillManager");

  if (!skillManager) {
    return null;
  }

  const successList: string[] = [];
  const failList: Array<{ name: string; reason: string }> = [];
  const progressLines: string[] = [];
  const total = zipFiles.length;

  for (let i = 0; i < zipFiles.length; i++) {
    const zipPath = zipFiles[i];
    const idx = i + 1;
    const displayName = path.basename(zipPath, ".zip");

    progressLines.push(`⏳ [${idx}/${total}] 正在解压 ${displayName}...`);

    try {
      // 直接解压本地 ZIP 文件到临时目录，查找 SKILL.md
      const extractDir = path.resolve(deps.workspacePath, "..", "skills", `_zip_${displayName}_${Date.now()}`);
      if (!fs.existsSync(extractDir)) {
        fs.mkdirSync(extractDir, { recursive: true });
      }

      await extractZip(zipPath, extractDir);

      const skillMdPath = findSkillMd(extractDir, displayName);
      if (!skillMdPath) {
        // 清理临时目录
        try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch { /* ignore */ }
        failList.push({ name: displayName, reason: "ZIP 中未找到 SKILL.md" });
        progressLines.push(`❌ [${idx}/${total}] ${displayName}: ZIP 中未找到 SKILL.md`);
        continue;
      }

      const installed = await skillManager.installSkill(skillMdPath);
      successList.push(installed.name);
      progressLines.push(`✅ [${idx}/${total}] ${installed.name} 安装成功`);

      // 安装成功后删除 ZIP 文件（避免重复扫描）
      try { fs.unlinkSync(zipPath); } catch { /* ignore */ }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      failList.push({ name: displayName, reason });
      progressLines.push(`❌ [${idx}/${total}] ${displayName}: ${reason}`);
    }
  }

  // 全部失败时无需重建语料
  if (successList.length === 0) {
    return {
      reply: `📦 扫描 \`data/skills/\` 目录发现 ${zipFiles.length} 个 ZIP 文件，但全部安装失败：\n\n` +
             progressLines.join("\n") +
             `\n\n❌ 失败原因：` + failList.map(f => `${f.name}: ${f.reason}`).join("; "),
      tokensUsed: 0,
      duration: Date.now() - startTime,
      permissionRequests: [],
      toolsExecuted: false,
    };
  }

  let reply = `📦 已扫描 \`data/skills/\` 目录并安装 ${successList.length}/${total} 个技能：\n\n`;
  reply += progressLines.join("\n");
  if (failList.length > 0) {
    reply += `\n\n⚠️ ${failList.length} 个失败：` + failList.map(f => `${f.name} (${f.reason})`).join(", ");
  }
  // 装完即刻可检索（不必等重启）
  rebuildSkillCorpus(deps);
  return {
    reply,
    tokensUsed: 0,
    duration: Date.now() - startTime,
    permissionRequests: [],
    toolsExecuted: true,
  };
}

/**
 * Handle batch installation of specific skills.
 * Supports both skill names and URLs (http/https ending in .zip).
 */
export async function handleBatchSkillInstall(
  deps: SkillInstallerDeps,
  selectedSkills: string[],
  installedNames: Set<string>,
  startTime: number,
  apiKey?: string | null
): Promise<SkillInstallResult> {
  // "全部安装" special case
  if (selectedSkills.length === 1 && selectedSkills[0] === "__ALL__") {
    const autoSkillManager = deps.registry?.resolveService<{
      listDiscoverableSkills(): Array<{ name: string }>;
    }>("autoSkillManager");

    if (autoSkillManager) {
      const all = autoSkillManager.listDiscoverableSkills()
        .map(s => s.name)
        .filter(n => !installedNames.has(n));
      selectedSkills = all;
    } else {
      // Fallback: try skillManager's list
      const sm = deps.registry?.resolveService<{
        listSkills(): Array<{ name: string }>;
      }>("skillManager");
      if (sm) {
        selectedSkills = sm.listSkills().map(s => s.name).filter(n => !installedNames.has(n));
      }
    }

    if (selectedSkills.length === 0) {
      return {
        reply: "❌ 没有找到可安装的技能。请先确保 `skills/` 目录下有 SKILL.md 文件。",
        tokensUsed: 0,
        duration: Date.now() - startTime,
        permissionRequests: [],
        toolsExecuted: false,
      };
    }
  }

  // Separate URL-based skills from name-based skills
  const urlSkills = selectedSkills.filter(s => /^https?:\/\//i.test(s));
  const nameSkills = selectedSkills.filter(s => !/^https?:\/\//i.test(s));

  const successList: string[] = [];
  const failList: Array<{ name: string; reason: string }> = [];
  const progressLines: string[] = [];
  const total = selectedSkills.length;

  // ── Install GitHub identifier skills (`github:owner/repo/path`，对齐 hermes GitHubSource) ──
  const ghSkills = nameSkills.filter(s => s.startsWith("github:"));
  for (let i = 0; i < ghSkills.length; i++) {
    const identifier = ghSkills[i].slice("github:".length);
    const idx = i + 1;
    progressLines.push(`⏳ [${idx}/${total}] 正在从 GitHub 获取 ${identifier}...`);
    try {
      const result = await installGitHubIdentifier(deps, identifier);
      if (result.reply) {
        progressLines.push(result.reply);
      }
      if (result.installedName) successList.push(result.installedName);
      if (result.error) failList.push({ name: identifier, reason: result.error });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      failList.push({ name: identifier, reason });
      progressLines.push(`❌ [${idx}/${total}] ${identifier}: ${reason}`);
    }
  }

  // ── Install URL-based skills (download zip, extract, install) ──
  for (let i = 0; i < urlSkills.length; i++) {
    const url = urlSkills[i];
    const idx = i + 1;
    // Extract skill name from URL for display（畸形 URL 时不抛错，回退到原始 url 作为显示名）
    let displayName = url;
    try {
      const urlBasename = path.basename(new URL(url).pathname, ".zip");
      displayName = urlBasename || url;
    } catch {
      // new URL() 对畸形 URL 抛 TypeError，保留原始 url 作为显示名
    }

    progressLines.push(`⏳ [${idx}/${total}] 正在下载 ${displayName}...`);

    try {
      const result = await downloadAndExtractSkill(deps, url);
      if (!result.skillPath) {
        const reason = result.error || "未知错误";
        failList.push({ name: displayName, reason });
        progressLines.push(`❌ [${idx}/${total}] ${displayName}: ${reason}`);
        continue;
      }

      // Install from extracted path
      const skillManager = deps.registry?.resolveService<{
        installSkill(path: string): Promise<{ name: string }>;
      }>("skillManager");

      if (!skillManager) {
        failList.push({ name: displayName, reason: "技能管理器未就绪" });
        progressLines.push(`❌ [${idx}/${total}] ${displayName}: 技能管理器未就绪`);
        continue;
      }

      const installed = await skillManager.installSkill(result.skillPath);
      successList.push(installed.name);
      progressLines.push(`✅ [${idx}/${total}] ${installed.name} 安装成功`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      failList.push({ name: displayName, reason });
      progressLines.push(`❌ [${idx}/${total}] ${displayName} ${reason}`);
    }
  }

  // ── Install name-based skills ──
  const toInstall = nameSkills.filter(s => !installedNames.has(s));

  if (toInstall.length > 0) {
    // Use AutoSkillManager for batch install of name-based skills
    const autoSkillManager = deps.registry?.resolveService<{
      batchInstall(names: string[], onProgress?: (p: { phase: string; current: number; total: number; skillName: string; status: string; message: string }) => void): Promise<{
        success: Array<{ skillName: string }>;
        failed: Array<{ name: string; reason: string }>;
      }>;
    }>("autoSkillManager");

    if (autoSkillManager) {
      const nameOffset = urlSkills.length;
      const result = await autoSkillManager.batchInstall(toInstall, (progress) => {
        const icon = progress.status === "installed" ? "✅" : progress.status === "failed" ? "❌" : progress.status === "installing" ? "⏳" : "📌";
        const globalIdx = nameOffset + progress.current;
        progressLines.push(`${icon} [${globalIdx}/${total}] ${progress.message}`);
      });

      result.success.forEach(s => successList.push(s.skillName));
      failList.push(...result.failed);
    } else {
      // Fallback: try installing one by one via skillManager
      const sm = deps.registry?.resolveService<{
        installSkill(path: string): Promise<{ name: string }>;
      }>("skillManager");

      const nameOffset = urlSkills.length;
      for (let i = 0; i < toInstall.length; i++) {
        const name = toInstall[i];
        const globalIdx = nameOffset + i + 1;
        progressLines.push(`⏳ [${globalIdx}/${total}] 正在安装 ${name}...`);

        try {
          let skillPath: string | null = null;
          const autoSm = deps.registry?.resolveService<{
            listDiscoverableSkills(): Array<{ name: string; path: string }>;
          }>("autoSkillManager");

          if (autoSm) {
            const found = autoSm.listDiscoverableSkills().find(s => s.name === name);
            if (found) skillPath = found.path;
          }

          if (!skillPath) {
            failList.push({ name, reason: "未找到技能文件" });
            progressLines.push(`❌ [${globalIdx}/${total}] 未找到技能 "${name}"`);
            continue;
          }

          if (sm) {
            const installed = await sm.installSkill(skillPath);
            successList.push(installed.name);
            progressLines.push(`✅ [${globalIdx}/${total}] ${installed.name} 安装成功`);
          } else {
            failList.push({ name, reason: "技能管理器未就绪" });
            progressLines.push(`❌ [${globalIdx}/${total}] 技能管理器未就绪`);
          }
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          failList.push({ name, reason });
          progressLines.push(`❌ [${globalIdx}/${total}] ${name}: ${reason}`);
        }
      }
    }
  }

  // ── Configure API key if provided ──
  // URL 安装绕过 batchInstall 的语料重建；这里对全部成功路径统一补一次
  // （batchInstall 内部已重建，重复一次是幂等的，成本可忽略）。
  if (successList.length > 0) rebuildSkillCorpus(deps);
  const apiKeyConfigLines: string[] = [];
  if (apiKey && successList.length > 0) {
    try {
      const skillManager = deps.registry?.resolveService<{
        listSkills(): Promise<Array<{ id: string; name: string }>>;
      }>("skillManager");

      if (skillManager) {
        const allSkills = await skillManager.listSkills();
        // Find skill IDs for successfully installed skills
        const installedSkillIds = allSkills
          .filter(s => successList.includes(s.name))
          .map(s => s.id);

        if (installedSkillIds.length > 0) {
          const configResults = await configureSkillApiKey(deps, installedSkillIds, apiKey);
          for (const r of configResults) {
            if (r.configured) {
              apiKeyConfigLines.push(`  🔑 ${r.message}`);
            } else {
              apiKeyConfigLines.push(`  ⚠️ API Key 配置失败: ${r.message}`);
            }
          }
        }
      }
    } catch (err) {
      apiKeyConfigLines.push(`  ⚠️ API Key 配置异常: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (!apiKey && successList.length > 0) {
    // Check if any installed skills require API keys
    try {
      const skillManager = deps.registry?.resolveService<{
        listSkills(): Promise<Array<{ id: string; name: string; configStatus: string; openclawMeta?: { requires?: { env?: string[] } } }>>;
      }>("skillManager");

      if (skillManager) {
        const allSkills = await skillManager.listSkills();
        const needsKey = allSkills.filter(s =>
          successList.includes(s.name) &&
          (s.configStatus === "unconfigured" || s.configStatus === "partial")
        );
        if (needsKey.length > 0) {
          apiKeyConfigLines.push(`  💡 提示: ${needsKey.length} 个技能需要配置 API Key。请在技能管理页面配置，或发送 "安装技能 ... API key为xxx"`);
        }
      }
    } catch { /* ignore */ }
  }

  // Build result reply
  let reply = `📦 **批量安装结果**\n\n`;

  if (successList.length > 0) {
    reply += `✅ 成功安装 **${successList.length}** 个技能:\n`;
    successList.forEach(s => {
      reply += `  • \`${s}\`\n`;
    });
  }

  if (failList.length > 0) {
    reply += `\n❌ **${failList.length}** 个失败:\n`;
    failList.forEach(f => {
      reply += `  • \`${f.name}\`: ${f.reason}\n`;
    });
  }

  if (apiKeyConfigLines.length > 0) {
    reply += `\n🔑 **API Key 配置**:\n`;
    apiKeyConfigLines.forEach(l => { reply += `${l}\n`; });
  }

  reply += `\n---\n<details><summary>📋 安装进度</summary>\n\n${progressLines.join("\n")}\n</details>`;

  return {
    reply,
    tokensUsed: 0,
    duration: Date.now() - startTime,
    permissionRequests: [],
    toolsExecuted: true,
  };
}

// ─── GitHub identifier install (`owner/repo/path`) ────────────────────────────

export interface GitHubInstallOutcome {
  /** 已安装的技能名（成功时） */
  installedName?: string;
  /** 失败原因 */
  error?: string;
  /** 展示给用户的一行进度 */
  reply?: string;
}

/** GitHub API 请求（固定主机、带 UA、SSRF 防线复用 isPrivateHost） */
async function githubApiGet<T>(urlPath: string): Promise<{ status: number; data: T | null }> {
  const url = `https://api.github.com${urlPath}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "evoclaw-skill-installer",
  };
  // 可选 token：未设置时仍走匿名限流（60 req/h 足够安装单个技能）
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers, timeout: 30_000 }, (res: any) => {
      let body = "";
      res.setEncoding("utf-8");
      res.on("data", (c: string) => { body += c; });
      res.on("end", () => {
        if (res.statusCode === 404) return resolve({ status: 404, data: null });
        if (res.statusCode !== 200) {
          return reject(new Error(`GitHub API HTTP ${res.statusCode}: ${body.slice(0, 200)}`));
        }
        try { resolve({ status: 200, data: JSON.parse(body) as T }); }
        catch (err) { reject(new Error(`GitHub API 返回非法 JSON: ${(err as Error).message}`)); }
      });
    });
    req.on("error", (err) => reject(new Error(`GitHub API 请求失败: ${err.message}`)));
    req.on("timeout", () => { req.destroy(); reject(new Error("GitHub API 超时")); });
  });
}

/**
 * 安装 `owner/repo/path` 形态的 GitHub 技能（对齐 hermes GitHubSource.fetch）。
 *
 * 解析顺序（任一命中即用）：
 *   1. 仓库根 tree（recursive），在 skill 路径前缀下找 SKILL.md
 *   2. 原路径 + SKILL.md（当路径就是技能目录）
 *   3. skills/<path>/SKILL.md 与 .claude/skills/<path>/SKILL.md 常见目录约定
 *   4. 仓库根 SKILL.md（single-skill layout，路径留空）
 *
 * 下载 SKILL.md + 其引用的支撑文件，写入本地 data/skills/<name>/，交给 installSkill。
 * 注释中的标识符（`github:owner/repo/path`）显式来源；最终仍走 SkillManager 的扫描/校验。
 */
export async function installGitHubIdentifier(deps: SkillInstallerDeps, identifier: string): Promise<GitHubInstallOutcome> {
  const raw = identifier.startsWith("github:") ? identifier.slice("github:".length) : identifier;
  const parts = raw.split("/");
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !p || p === ".." || p === ".")) {
    return { error: `无效的 GitHub 标识符: ${identifier}（应为 owner/repo 或 owner/repo/path）` };
  }
  const owner = parts[0];
  const repo = parts[1];
  const skillPath = parts[2] ?? "";

  const skillsDir = path.resolve(deps.workspacePath, "..", "skills");
  if (!fs.existsSync(skillsDir)) fs.mkdirSync(skillsDir, { recursive: true });

  try {
    // 仓库根 tree（一次，避免每候选一次 API）
    const treeResp = await githubApiGet<{ tree: Array<{ path: string; type: string }>; sha: string; truncated?: boolean }>(
      `/repos/${owner}/${repo}/git/trees/HEAD?recursive=1`
    );
    if (!treeResp.data || !Array.isArray(treeResp.data.tree)) {
      return { error: `GitHub 仓库 ${owner}/${repo} 不存在或不可读` };
    }
    const tree = treeResp.data.tree;
    const commitSha = treeResp.data.sha;

    // 候选 skill 目录前缀（skillPath 为空时表示仓库根）
    const candidates: string[] = [];
    if (skillPath) {
      candidates.push(skillPath);
      candidates.push(`skills/${skillPath}`);
      candidates.push(`.claude/skills/${skillPath}`);
      // 单技能布局：owner/repo/skill 中 skill 是 SKILL.md 所在目录，path 可能就是它
      const leaf = skillPath.split("/").pop();
      if (leaf) {
        for (const t of tree) {
          if (t.type === "blob" && t.path.endsWith(`/${leaf}/SKILL.md`)) {
            candidates.push(t.path.slice(0, -"/SKILL.md".length));
          }
        }
      }
    } else {
      candidates.push("");
    }
    // 去重并保留顺序
    const seen = new Set<string>();
    let chosen: string | null = null;
    for (const c of candidates) {
      const key = c || "__root__";
      if (seen.has(key)) continue;
      seen.add(key);
      const skillMdPath = c ? `${c}/SKILL.md` : "SKILL.md";
      if (tree.some((t) => t.type === "blob" && t.path === skillMdPath)) {
        chosen = c;
        break;
      }
    }
    if (chosen === null) {
      return { error: `在 ${owner}/${repo} 中未找到 SKILL.md（尝试路径: ${candidates.map(c => c || "<root>").join(", ")}）` };
    }

    const skillName = chosen ? chosen.split("/").pop()! : repo;
    const safeName = skillName.replace(/[^a-zA-Z0-9._-]/g, "_") || `skill-${Date.now()}`;
    const targetDir = path.join(skillsDir, safeName);
    fs.mkdirSync(targetDir, { recursive: true });

    // 下载该目录下所有文件（不递归到兄弟技能），保持相对结构
    const prefix = chosen ? `${chosen}/` : "";
    const blobPaths = tree
      .filter((t) => t.type === "blob" && t.path.startsWith(prefix))
      .map((t) => t.path);
    let count = 0;
    for (const blobPath of blobPaths) {
      // 防路径穿越：拼接后必须仍在 targetDir 下
      const rel = blobPath.slice(prefix.length);
      const dest = path.resolve(targetDir, rel);
      if (dest !== targetDir && !dest.startsWith(targetDir + path.sep)) {
        return { error: `拒绝安装：路径 ${blobPath} 逃逸到技能目录之外` };
      }
      const content = await githubApiGet<{ content: string; encoding: string }>(
        `/repos/${owner}/${repo}/contents/${encodeURIComponent(blobPath)}?ref=${encodeURIComponent(commitSha)}`
      );
      if (!content.data || content.data.encoding !== "base64") {
        return { error: `下载 ${blobPath} 失败` };
      }
      const buf = Buffer.from(content.data.content, "base64");
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf);
      count++;
    }
    const skillMd = path.join(targetDir, "SKILL.md");
    if (!fs.existsSync(skillMd)) {
      return { error: `下载完成但 SKILL.md 缺失（${owner}/${repo}/${chosen || ""}）` };
    }

    // 供应链扫描（URL/GitHub = 不可信输入）
    const blocked = scanInstalledSkillDir(targetDir);
    if (blocked) {
      try { fs.renameSync(targetDir, `${targetDir}-blocked-${Date.now()}`); } catch { /* ignore */ }
      return { error: blocked };
    }

    const skillManager = deps.registry?.resolveService<{
      installSkill(skillPath: string): Promise<{ name: string }>;
    }>("skillManager");
    if (!skillManager) return { error: "技能管理器未就绪" };

    const installed = await skillManager.installSkill(skillMd);
    return {
      installedName: installed.name,
      reply: `✅ [${installed.name}] 从 GitHub ${owner}/${repo}${chosen ? `/${chosen}` : ""} 安装成功（${count} 个文件）`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { error: `GitHub 安装失败: ${msg}` };
  }
}

// ─── Download and extract skill ZIP ───────────────────────────────────────────

/**
 * Download a skill zip from URL, extract it to the skills directory,
 * and return the path to the SKILL.md file with detailed error info.
 */
export async function downloadAndExtractSkill(deps: SkillInstallerDeps, url: string): Promise<DownloadAndExtractResult> {
  // Determine skills directory (workspacePath is typically data/workspace, skills live under data/skills)
  const workspaceDir = deps.workspacePath;
  const skillsDir = path.resolve(workspaceDir, "..", "skills");
  if (!fs.existsSync(skillsDir)) {
    fs.mkdirSync(skillsDir, { recursive: true });
  }

  // ── 直接 SKILL.md URL（对齐 hermes `skills install <url-to-SKILL.md>`）──
  // 压缩包之外的第二种来源：下载纯文本 → 按 frontmatter 的 name 建目录 →
  // 写入 SKILL.md → 交给 installSkill 走正常校验/扫描链路。
  let parsedUrl: URL | null = null;
  try { parsedUrl = new URL(url); } catch { /* 畸形 URL 由下方 downloadFile 报清晰错误 */ }
  if (parsedUrl && /\/SKILL\.md$/i.test(parsedUrl.pathname)) {
    // SSRF 防线与 downloadFile 保持一致：重定向也逐跳校验，禁止打内网。
    if (isPrivateHost(parsedUrl.hostname)) {
      return { skillPath: null, error: `SSRF blocked: internal host "${parsedUrl.hostname}"` };
    }
    let content: string;
    try {
      content = await fetchTextWithRedirects(url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { skillPath: null, error: `下载 SKILL.md 失败: ${msg}` };
    }
    const nameMatch = content.match(/^name:\s*([A-Za-z0-9][\w-]*)/m);
    const skillName = nameMatch ? nameMatch[1] : path.basename(path.dirname(parsedUrl.pathname)) || `skill-${Date.now()}`;
    const targetDir = path.join(skillsDir, skillName);
    const targetPath = path.join(targetDir, "SKILL.md");
    try {
      fs.mkdirSync(targetDir, { recursive: true });
      const tmp = `${targetPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, content, "utf-8");
      fs.renameSync(tmp, targetPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { skillPath: null, error: `保存 SKILL.md 失败: ${msg}` };
    }
    process.stdout.write(`[AgentModelExecutor] Downloaded SKILL.md to: ${targetPath}\n`);
    return { skillPath: targetPath };
  }

  // Extract skill name from URL（畸形 URL 时回退到默认名称，不抛错）
  let zipBasename = `skill-${Date.now()}`;
  try {
    const urlPath = new URL(url).pathname;
    zipBasename = path.basename(urlPath, ".zip") || zipBasename;
  } catch {
    // new URL() 对畸形 URL 抛 TypeError，使用默认 zipBasename
  }
  const zipPath = path.join(skillsDir, `${zipBasename}.zip`);

  // ── Step 1: Download ──
  process.stdout.write(`[AgentModelExecutor] Downloading skill from: ${url}\n`);
  try {
    await downloadFile(url, zipPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { skillPath: null, error: `下载失败: ${msg}。请检查URL是否正确及网络是否可达` };
  }

  // Verify download succeeded
  if (!fs.existsSync(zipPath) || fs.statSync(zipPath).size === 0) {
    return { skillPath: null, error: `下载失败: 文件为空或未保存到 ${zipPath}` };
  }
  const fileSize = fs.statSync(zipPath).size;
  process.stdout.write(`[AgentModelExecutor] Downloaded ${fileSize} bytes to ${zipPath}\n`);

  // ── Step 2: Extract ──
  process.stdout.write(`[AgentModelExecutor] Extracting skill to: ${skillsDir}\n`);
  try {
    await extractZip(zipPath, skillsDir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Clean up the zip file on extraction failure
    try { fs.unlinkSync(zipPath); } catch { /* ignore */ }
    return { skillPath: null, error: `解压失败: ${msg}。已下载 ${fileSize} 字节但无法解压` };
  }

  // Clean up the zip file
  try { fs.unlinkSync(zipPath); } catch { /* ignore */ }

  // ── Step 3: Find SKILL.md ──
  const skillMdPath = findSkillMd(skillsDir, zipBasename);
  if (!skillMdPath) {
    return { skillPath: null, error: `安装包中未找到 SKILL.md 文件。ZIP已解压到 ${skillsDir}，但目录结构不符合技能规范` };
  }

  process.stdout.write(`[AgentModelExecutor] Found SKILL.md at: ${skillMdPath}\n`);

  // ── Step 4: 供应链安全扫描（URL = 不可信输入）──
  // 修复：ZIP 安装此前只把 SKILL.md 交给 installSkill（其 securityScan 只看
  // frontmatter 内嵌 scripts），同包里的 .js/.py/.sh/.hidden/ 载荷完全没检查，
  // 而 marketplace 路径是有 scanDownloadedSkill 的。这里补齐同样的门（fail-closed）。
  const blocked = scanInstalledSkillDir(path.dirname(skillMdPath));
  if (blocked) {
    return { skillPath: null, error: blocked };
  }
  return { skillPath: skillMdPath };
}

/**
 * 扫描技能目录并给出放行/拒绝。返回 null = 放行，否则为拒绝原因。
 *
 * 阻断范围与 marketplace 路径（scanDownloadedSkill）一致：BLOCKING_THREAT_KINDS
 * + BLOCKING_PATTERN_IDS；扫描器自身异常 → fail-closed 拒绝。
 */
export function scanInstalledSkillDir(skillDir: string): string | null {
  try {
    const scan = scanSkill(skillDir);
    if (hasBlockingThreats(scan.threats)) {
      const details = scan.threats
        .filter(isBlockingThreat)
        .slice(0, 5)
        .map((t) => `${t.kind}${t.filePath ? `@${t.filePath}` : ""}: ${t.description}`)
        .join("; ");
      process.stderr.write(`[AgentModelExecutor] Security scan blocked skill at ${skillDir}: ${details}\n`);
      return `Security scan blocked this skill: ${details}`;
    }
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Security scan failed (fail-closed): ${msg}`;
  }
}

// ─── HTTP/HTTPS file download ─────────────────────────────────────────────────

/**
 * DNS 复核（R41）：域名解析结果任一落在私有/环回/元数据段即拒绝。
 * 解析失败视为不安全（fail-closed）。
 */
async function resolveAndCheckHost(hostname: string): Promise<string | null> {
  if (net.isIP(hostname)) return null; // 字面 IP 已由 isPrivateHost 检查
  const dns = await import("node:dns");
  let addrs: Array<{ address: string }>;
  try {
    addrs = await dns.promises.lookup(hostname, { all: true });
  } catch (err) {
    return `DNS resolution failed for "${hostname}": ${err instanceof Error ? err.message : String(err)}`;
  }
  for (const a of addrs) {
    if (isPrivateHost(a.address)) return `"${hostname}" resolves to internal address ${a.address}`;
  }
  return null;
}

/**
 * Check if a hostname is a private/internal/loopback IP address.
 * Prevents SSRF via redirect to internal networks.
 */
function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".local")) return true;
  const ipType = net.isIP(h);
  if (ipType === 4) {
    const parts = h.split(".").map((p) => parseInt(p, 10));
    if (parts.length !== 4 || parts.some((p) => !Number.isFinite(p) || p < 0 || p > 255)) return false;
    const [a, b] = parts;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 127) return true;
    if (a === 0) return true;
    if (a >= 224) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  if (ipType === 6) {
    const normalized = h.replace(/^\[|\]$/g, "");
    if (normalized === "::1" || normalized === "::") return true;
    if (/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.test(normalized)) {
      const v4 = normalized.replace("::ffff:", "");
      return isPrivateHost(v4);
    }
    if (/^fe[89ab]/.test(normalized)) return true;
    if (/^f[cdef]/.test(normalized)) return true;
    return false;
  }
  return false;
}

/**
 * 下载纯文本资源（SKILL.md URL 用），逐跳校验 SSRF 并限制重定向。
 * 与 downloadFile 使用同一 isPrivateHost 防线，避免新增绕过面。
 */
async function fetchTextWithRedirects(url: string, redirectCount = 0): Promise<string> {
  if (redirectCount > 5) throw new Error(`重定向次数过多 (>${redirectCount})`);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`无效的 URL: ${url}`);
  }
  if (isPrivateHost(parsed.hostname)) throw new Error(`SSRF blocked: internal host "${parsed.hostname}"`);
  const mod = parsed.protocol === "https:" ? https : http;
  return new Promise<string>((resolve, reject) => {
    const req = mod.get(url, { timeout: 30_000 }, (res: any) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.destroy();
        fetchTextWithRedirects(new URL(res.headers.location, url).toString(), redirectCount + 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.destroy();
        reject(new Error(`服务器返回 HTTP ${res.statusCode}（期望 200）`));
        return;
      }
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", (err: Error) => reject(new Error(`响应流错误: ${err.message}`)));
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    });
    req.on("error", (err: Error) => reject(new Error(`网络错误: ${err.message}`)));
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("连接超时（30秒）"));
    });
  });
}

/**
 * Download a file from URL to a local path.
 */
export function downloadFile(url: string, destPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destPath);
    let settled = false;
    const cleanup = (err?: Error) => {
      if (settled) return;
      settled = true;
      try { file.destroy(); } catch { /* ignore */ }
      try { fs.unlinkSync(destPath); } catch { /* ignore */ }
      if (err) reject(err);
    };
    let redirectCount = 0;
    const request = (urlStr: string) => {
      if (redirectCount > 5) {
        cleanup(new Error(`重定向次数过多 (>${redirectCount})`));
        return;
      }
      // SSRF 防护：所有 URL（含初始 URL 与重定向）均需校验是否为私有/内网地址。
      // ★ R41（hermes e00535406f）：校验后再做 DNS 解析复核——公网域名解析到
      //   127.0.0.1 / 169.254.169.254 时字面检查看不到。
      let parsed: URL;
      try {
        parsed = new URL(urlStr);
      } catch {
        cleanup(new Error(`无效的 URL: ${urlStr}`));
        return;
      }
      if (isPrivateHost(parsed.hostname)) {
        cleanup(new Error(`SSRF blocked: internal host "${parsed.hostname}"`));
        return;
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        cleanup(new Error(`SSRF blocked: unsupported protocol "${parsed.protocol}"`));
        return;
      }
      void resolveAndCheckHost(parsed.hostname).then((reason) => {
        if (reason) { cleanup(new Error(`SSRF blocked: ${reason}`)); return; }
        requestOnce(urlStr);
      }, (err) => cleanup(err));
    };
    const requestOnce = (urlStr: string) => {
      const mod = urlStr.startsWith("https") ? https : http;
      const req = mod.get(urlStr, { timeout: 30000 }, (res: any) => {
        // Handle redirects
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          redirectCount++;
          res.destroy();
          // ★ R41：相对 Location（`/foo`）必须相对当前 URL 解析——旧实现
          //   直接传原始字符串，GitHub Releases 等返回相对 302 时下载必失败。
          let next: string;
          try {
            next = new URL(res.headers.location, urlStr).toString();
          } catch {
            cleanup(new Error(`无效的重定向 Location: ${res.headers.location}`));
            return;
          }
          request(next);
          return;
        }
        if (res.statusCode !== 200) {
          res.destroy();
          cleanup(new Error(`服务器返回 HTTP ${res.statusCode}（期望 200）`));
          return;
        }
        res.on("error", (err: Error) => cleanup(new Error(`响应流错误: ${err.message}`)));
        res.pipe(file);
        file.on("finish", () => {
          // 通过 close 回调处理关闭错误，避免异步失败被静默吞没
          file.close((err) => {
            if (err) {
              cleanup(new Error(`文件关闭错误: ${err.message}`));
            } else if (!settled) {
              settled = true;
              resolve();
            }
          });
        });
        file.on("error", (err: Error) => cleanup(new Error(`文件写入错误: ${err.message}`)));
      }).on("error", (err: Error) => {
        cleanup(new Error(`网络错误: ${err.message}`));
      }).on("timeout", () => {
        req.destroy();
        cleanup(new Error("连接超时（30秒）"));
      });
    };
    request(url);
  });
}

// ─── ZIP extraction ───────────────────────────────────────────────────────────

/**
 * Extract a zip file to a target directory.
 * Uses `tar` (available on Windows 10+ and all Unix) as primary method,
 * falls back to unzip (Unix) and adm-zip (Node.js).
 */
export async function extractZip(zipPath: string, targetDir: string): Promise<void> {
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  // Method 1: tar (available on Windows 10+ via bsdtar, and all Unix)
  try {
    await execCommand("tar", ["-xf", zipPath, "-C", targetDir], 30000);
    return;
  } catch (err) {
    process.stderr.write(`[AgentModelExecutor] tar extraction failed: ${(err as Error).message}\n`);
  }

  // Method 2: unzip (Unix)
  if (process.platform !== "win32") {
    try {
      await execCommand("unzip", ["-o", zipPath, "-d", targetDir], 30000);
      return;
    } catch (err) {
      process.stderr.write(`[AgentModelExecutor] unzip failed: ${(err as Error).message}\n`);
    }
  }

  // Method 3: adm-zip (Node.js package)
  try {
    const AdmZip = require("adm-zip");
    const zip = new AdmZip(zipPath);
    zip.extractAllTo(targetDir, true);
    return;
  } catch {
    process.stderr.write(`[AgentModelExecutor] adm-zip not available\n`);
  }

  throw new Error("无法解压 ZIP 文件：tar、unzip 和 adm-zip 均不可用。");
}

// ─── Execute child process command ────────────────────────────────────────────

/**
 * Execute a command and return a promise.
 */
export function execCommand(cmd: string, args: string[], timeout: number): Promise<void> {
  const { execFile } = require("child_process");
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout }, (err: any, _stdout: any, stderr: any) => {
      if (err) {
        reject(new Error(`${cmd} failed: ${err.message}${stderr ? ` - ${stderr}` : ""}`));
      } else {
        resolve();
      }
    });
  });
}

// ─── Find SKILL.md recursively ────────────────────────────────────────────────

/**
 * Recursively find SKILL.md in a directory.
 * If a hint is provided, checks hint/SKILL.md first for efficiency.
 */
export function findSkillMd(dir: string, hint?: string): string | null {
  // If we have a hint, check dir/hint/SKILL.md first
  if (hint) {
    const hintedPath = path.join(dir, hint, "SKILL.md");
    if (fs.existsSync(hintedPath)) return hintedPath;
  }

  // Check root level
  const rootSkillMd = path.join(dir, "SKILL.md");
  if (fs.existsSync(rootSkillMd)) return rootSkillMd;

  // Check one level deep (common pattern: zip contains a subfolder)
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const subSkillMd = path.join(dir, entry.name, "SKILL.md");
        if (fs.existsSync(subSkillMd)) return subSkillMd;
      }
    }
  } catch { /* ignore */ }

  return null;
}
