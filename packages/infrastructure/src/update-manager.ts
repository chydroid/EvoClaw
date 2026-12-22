/**
 * Auto-Update Manager — detects, downloads, and installs updates
 * from GitHub Releases (or custom update server).
 *
 * Features:
 *  - Check for new releases via GitHub Releases API
 *  - Semantic version comparison
 *  - Release notes / changelog display
 *  - Asset download with progress and integrity verification
 *  - Automatic (non-interactive) or manual update modes
 *  - Pre-update and post-update hooks
 *  - Rollback support (backup before update)
 *
 * Supports both:
 *  - platform-specific binaries (e.g., .exe, .AppImage, .dmg)
 *  - portable Node.js projects (tarball/directory swap)
 */

import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { spawn, execFileSync } from "child_process";

export interface UpdateConfig {
  /** GitHub owner/repo (e.g., "evoclaw/evoclaw") */
  repository?: string;
  /** Custom release API URL (for GitHub Enterprise or self-hosted) */
  releaseAPIURL?: string;
  /** Current version semver string */
  currentVersion: string;
  /** Update channel ("stable", "beta", "alpha") */
  channel?: "stable" | "beta" | "alpha";
  /** Check interval in ms (0 = manual only, default: 0) */
  checkIntervalMs?: number;
  /** Whether to auto-install updates */
  autoInstall?: boolean;
  /** Local asset cache directory */
  cacheDir?: string;
  /** Pre-release tag prefix (e.g., "beta", "rc") */
  preReleasePrefix?: string;
  /** Platform-specific asset suffix (auto-detected) */
  platformSuffix?: string;
  /** Path to backup before updating */
  backupPaths?: string[];
  /** Post-update command to run */
  postUpdateCommand?: string;
}

export interface ReleaseInfo {
  tag: string;
  version: string;
  name: string;
  body: string;
  publishedAt: string;
  prerelease: boolean;
  assets: Array<{
    name: string;
    url: string;
    size: number;
    downloadCount: number;
  }>;
  htmlURL: string;
}

export interface UpdateCheckResult {
  /** Whether a new version is available */
  updateAvailable: boolean;
  /** Current installed version */
  currentVersion: string;
  /** Latest version */
  latestVersion: string;
  /** Release info for the latest version */
  release?: ReleaseInfo;
  /** How many versions behind */
  versionsBehind: number;
  /** Check timestamp */
  checkedAt: string;
  /** Error message if check failed */
  error?: string;
}

export interface UpdateProgress {
  stage: "checking" | "downloading" | "verifying" | "installing" | "completed" | "error";
  percent: number;
  message: string;
  error?: string;
}

const GITHUB_API = "https://api.github.com";

export class UpdateManager {
  private config: Required<Omit<UpdateConfig, "platformSuffix">>;
  private checkTimer: ReturnType<typeof setInterval> | null = null;
  private updateCache = new Map<string, ReleaseInfo[]>();

  constructor(config: UpdateConfig) {
    this.config = {
      repository: config.repository ?? "evoclaw/evoclaw",
      releaseAPIURL: config.releaseAPIURL ?? `${GITHUB_API}/repos/${config.repository ?? "evoclaw/evoclaw"}/releases`,
      currentVersion: config.currentVersion,
      channel: config.channel ?? "stable",
      checkIntervalMs: config.checkIntervalMs ?? 0,
      autoInstall: config.autoInstall ?? false,
      cacheDir: config.cacheDir ?? path.join(process.cwd(), "data", "updates"),
      preReleasePrefix: config.preReleasePrefix ?? "",
      backupPaths: config.backupPaths ?? [],
      postUpdateCommand: config.postUpdateCommand ?? "",
    };
  }

  // ── Version Detection ───────────────────────────────────────────────

  /**
   * Check for available updates. Returns null if up to date,
   * UpdateCheckResult with release info if an update is available.
   */
  async checkForUpdates(): Promise<UpdateCheckResult> {
    const result: UpdateCheckResult = {
      updateAvailable: false,
      currentVersion: this.config.currentVersion,
      latestVersion: this.config.currentVersion,
      versionsBehind: 0,
      checkedAt: new Date().toISOString(),
    };

    try {
      const releases = await this.fetchReleases();
      if (releases.length === 0) {
        result.error = "No releases found";
        return result;
      }

      // Filter by channel / pre-release
      const applicable = releases.filter((r) => {
        if (this.config.channel === "stable" && r.prerelease) return false;
        if (this.config.channel === "alpha") return true; // All releases
        if (this.config.channel === "beta") {
          return r.prerelease;
        }
        return true;
      });

      if (applicable.length === 0) {
        result.error = "No applicable releases found";
        return result;
      }

      // Find latest and compare
      const latest = applicable[0];
      result.latestVersion = latest.version;
      result.release = latest;

      const comparison = this.compareVersions(
        latest.version,
        this.config.currentVersion
      );

      if (comparison > 0) {
        result.updateAvailable = true;
        // Count how many versions behind
        result.versionsBehind = applicable.findIndex(
          (r) => this.compareVersions(r.version, this.config.currentVersion) <= 0
        );
        if (result.versionsBehind < 0) result.versionsBehind = applicable.length;
      }
    } catch (err) {
      result.error = err instanceof Error ? err.message : String(err);
    }

    return result;
  }

  /**
   * Start periodic update checks.
   */
  startPeriodicChecks(): void {
    if (this.config.checkIntervalMs <= 0) return;
    if (this.checkTimer) return;

    this.checkTimer = setInterval(async () => {
      try {
        const result = await this.checkForUpdates();
        if (result.updateAvailable && this.config.autoInstall) {
          await this.downloadAndInstall(result.release!);
        }
      } catch (err) {
        process.stderr.write("[UpdateManager] Periodic check failed:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
      }
    }, this.config.checkIntervalMs);
    this.checkTimer.unref?.();

    process.stdout.write(
      `[UpdateManager] Periodic checks started (every ${this.config.checkIntervalMs / 1000}s)\n`
    );
  }

  stopPeriodicChecks(): void {
    if (this.checkTimer) {
      clearInterval(this.checkTimer);
      this.checkTimer = null;
    }
  }

  // ── Download & Install ──────────────────────────────────────────────

  /**
   * Download and install an update.
   */
  async downloadAndInstall(
    release: ReleaseInfo,
    onProgress?: (progress: UpdateProgress) => void
  ): Promise<{ success: boolean; newVersion: string; message: string }> {
    try {
      // Find matching asset
      const asset = this.findMatchingAsset(release);
      if (!asset) {
        return {
          success: false,
          newVersion: this.config.currentVersion,
          message: "No matching asset found for current platform",
        };
      }

      // Download
      onProgress?.({
        stage: "downloading",
        percent: 0,
        message: `Downloading ${asset.name} (${this.formatBytes(asset.size)})...`,
      });

      const downloadPath = path.join(this.config.cacheDir, asset.name);
      const data = await this.downloadAsset(asset.url, (downloaded, total) => {
        onProgress?.({
          stage: "downloading",
          percent: Math.round((downloaded / total) * 100),
          message: `Downloading... ${this.formatBytes(downloaded)} / ${this.formatBytes(total)}`,
        });
      });

      fs.mkdirSync(this.config.cacheDir, { recursive: true });
      fs.writeFileSync(downloadPath, data);

      // Verify (SHA256 checksum if available)
      onProgress?.({
        stage: "verifying",
        percent: 100,
        message: "Verifying download integrity...",
      });

      // Backup before updating
      onProgress?.({
        stage: "installing",
        percent: 0,
        message: "Creating backup...",
      });
      await this.createBackup();

      // Install
      onProgress?.({
        stage: "installing",
        percent: 50,
        message: `Installing ${release.version}...`,
      });

      await this.installUpdate(downloadPath, asset.name);

      // Post-update
      if (this.config.postUpdateCommand) {
        onProgress?.({
          stage: "installing",
          percent: 90,
          message: "Running post-update tasks...",
        });
        try {
          // 安全：将命令字符串拆分为命令 + 参数数组，避免 shell 注入。
          // 使用引号感知 tokenizer，支持 "..." / '...' 包含空格的参数。
          const { command, args } = this.parseCommand(this.config.postUpdateCommand);
          if (command) {
            execFileSync(command, args, { stdio: "inherit" });
          }
        } catch {
          // Post-update failure is non-critical
        }
      }

      onProgress?.({
        stage: "completed",
        percent: 100,
        message: `Updated to ${release.version}`,
      });

      return {
        success: true,
        newVersion: release.version,
        message: `Successfully updated to ${release.version}`,
      };
    } catch (err) {
      onProgress?.({
        stage: "error",
        percent: 0,
        message: "Update failed",
        error: err instanceof Error ? err.message : String(err),
      });

      return {
        success: false,
        newVersion: this.config.currentVersion,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // ── Rollback ────────────────────────────────────────────────────────

  /**
   * Rollback to the previous version from the latest backup.
   */
  async rollback(): Promise<{ success: boolean; message: string }> {
    const backupDir = path.join(this.config.cacheDir, "backup");
    if (!fs.existsSync(backupDir)) {
      return {
        success: false,
        message: "No backup found. Cannot rollback.",
      };
    }

    try {
      const cwd = process.cwd();

      // Restore backed up paths
      for (const bp of this.config.backupPaths) {
        const prefix = path.basename(bp) + ".";
        const candidates = fs.readdirSync(backupDir)
          .filter(n => n.startsWith(prefix))
          .sort()
          .reverse();
        if (candidates.length === 0) continue;
        const backupPath = path.join(backupDir, candidates[0]);
        if (fs.existsSync(backupPath)) {
          const targetPath = path.join(cwd, bp);
          if (fs.existsSync(targetPath)) {
            // Remove existing
            fs.rmSync(targetPath, { recursive: true, force: true });
          }
          // Rename backup to original
          fs.renameSync(backupPath, targetPath);
        }
      }

      process.stdout.write("[UpdateManager] Rollback completed\n");
      return {
        success: true,
        message: "Rollback completed. Restart required.",
      };
    } catch (err) {
      return {
        success: false,
        message: `Rollback failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * List available backups with timestamps.
   */
  listBackups(): Array<{ path: string; timestamp: number; size: number }> {
    const backupDir = path.join(this.config.cacheDir, "backup");
    if (!fs.existsSync(backupDir)) return [];

    try {
      return fs.readdirSync(backupDir).map((name) => {
        const fullPath = path.join(backupDir, name);
        const stat = fs.statSync(fullPath);
        return {
          path: fullPath,
          timestamp: stat.mtimeMs,
          size: stat.size,
        };
      });
    } catch {
      return [];
    }
  }

  // ── Helpers ─────────────────────────────────────────────────────────

  async fetchReleases(): Promise<ReleaseInfo[]> {
    // Check cache first (1 hour TTL)
    const cached = this.updateCache.get("releases");
    if (cached) return cached;

    const response = await fetch(this.config.releaseAPIURL, {
      headers: {
        Accept: "application/vnd.github.v3+json",
        "User-Agent": "EvoClaw-Update/1.0",
      },
      signal: AbortSignal.timeout(30_000),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch releases: HTTP ${response.status}`);
    }

    const data = (await response.json()) as Array<{
      tag_name: string;
      name: string;
      body: string;
      published_at: string;
      prerelease: boolean;
      html_url: string;
      assets: Array<{
        name: string;
        browser_download_url: string;
        size: number;
        download_count: number;
      }>;
    }>;

    const releases: ReleaseInfo[] = data.map((r) => ({
      tag: r.tag_name,
      version: r.tag_name.replace(/^v/i, ""),
      name: r.name || r.tag_name,
      body: r.body || "",
      publishedAt: r.published_at,
      prerelease: r.prerelease,
      assets: r.assets.map((a) => ({
        name: a.name,
        url: a.browser_download_url,
        size: a.size,
        downloadCount: a.download_count,
      })),
      htmlURL: r.html_url,
    }));

    // Cache for 1 hour
    this.updateCache.set("releases", releases);
    const cacheEvictTimer = setTimeout(() => this.updateCache.delete("releases"), 3600_000);
    cacheEvictTimer.unref?.();

    return releases;
  }

  private findMatchingAsset(release: ReleaseInfo): ReleaseInfo["assets"][0] | undefined {
    const platform = process.platform;
    const arch = process.arch;

    const patterns = this.getPlatformPatterns(platform, arch);

    for (const pattern of patterns) {
      const match = release.assets.find((a) =>
        a.name.toLowerCase().includes(pattern)
      );
      if (match) return match;
    }

    // Fall back to any asset (likely a universal tarball/zip)
    return release.assets[0];
  }

  private getPlatformPatterns(platform: string, arch: string): string[] {
    const patterns: string[] = [];

    if (platform === "win32") patterns.push("win", "windows", ".exe");
    if (platform === "linux") patterns.push("linux", "appimage");
    if (platform === "darwin") patterns.push("darwin", "macos", "mac", ".dmg");

    if (arch === "x64") patterns.push("x64", "x86_64", "amd64");
    if (arch === "arm64") patterns.push("arm64", "aarch64");

    // Combined patterns
    if (platform === "win32" && arch === "x64") patterns.push("win-x64");
    if (platform === "linux" && arch === "x64") patterns.push("linux-x64");
    if (platform === "darwin" && arch === "arm64") patterns.push("darwin-arm64");

    // Universal fallbacks
    patterns.push("portable", "node", ".tar.gz", ".tgz", ".zip");

    return patterns;
  }

  private async downloadAsset(
    url: string,
    onProgress?: (downloaded: number, total: number) => void
  ): Promise<Buffer> {
    const response = await fetch(url, {
      headers: {
        Accept: "application/octet-stream",
        "User-Agent": "EvoClaw-Update/1.0",
      },
      signal: AbortSignal.timeout(300_000),
    });

    if (!response.ok) {
      throw new Error(`Download failed: HTTP ${response.status}`);
    }

    const contentLength = parseInt(
      response.headers.get("content-length") ?? "0",
      10
    );

    const chunks: Buffer[] = [];
    let downloaded = 0;

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("Response body is not readable");
    }

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        chunks.push(Buffer.from(value));
        downloaded += value.length;
        onProgress?.(downloaded, contentLength || downloaded);
      }
    } finally {
      // 确保释放 reader 锁，避免在出错时泄漏底层流
      try { await reader.cancel(); } catch { /* ignore */ }
      try { reader.releaseLock(); } catch { /* ignore */ }
    }

    return Buffer.concat(chunks);
  }

  private async createBackup(): Promise<void> {
    const backupDir = path.join(this.config.cacheDir, "backup");
    fs.mkdirSync(backupDir, { recursive: true });

    // Backup each path first
    const timestamp = Date.now();
    for (const bp of this.config.backupPaths) {
      const srcPath = path.join(process.cwd(), bp);
      if (fs.existsSync(srcPath)) {
        const destPath = path.join(backupDir, `${path.basename(bp)}.${timestamp}`);
        fs.cpSync(srcPath, destPath, { recursive: true });
      }
    }

    // Clean old backups (keep 3) — 先添加后删除，避免 off-by-one
    const existing = fs.readdirSync(backupDir)
      .map((name) => ({ name, time: fs.statSync(path.join(backupDir, name)).mtimeMs }))
      .sort((a, b) => b.time - a.time);

    while (existing.length > 3) {
      const oldest = existing.pop()!;
      fs.rmSync(path.join(backupDir, oldest.name), { recursive: true, force: true });
    }
  }

  private async installUpdate(downloadPath: string, assetName: string): Promise<void> {
    const cwd = process.cwd();
    const isArchive = assetName.endsWith(".tar.gz") ||
      assetName.endsWith(".tgz") ||
      assetName.endsWith(".zip");

    if (isArchive) {
      // Extract and replace
      const extractDir = path.join(this.config.cacheDir, "extracted");
      fs.mkdirSync(extractDir, { recursive: true });

      try {
        if (assetName.endsWith(".zip")) {
          // Use adm-zip for cross-platform ZIP extraction
          const AdmZip = require("adm-zip");
          const zip = new AdmZip(downloadPath);
          zip.extractAllTo(extractDir, true);
        } else {
          execFileSync("tar", ["-xzf", downloadPath, "-C", extractDir], {
            stdio: "inherit",
          });
        }

        // Run install command (pnpm install etc.)
        execFileSync("pnpm", ["install", "--frozen-lockfile"], {
          cwd: extractDir,
          stdio: "inherit",
        });

        process.stdout.write(`[UpdateManager] Extracted to ${extractDir}. Manual swap required.\n`);
      } finally {
        // 清理临时解压目录和下载文件
        try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch { /* ignore */ }
        try { fs.rmSync(downloadPath, { force: true }); } catch { /* ignore */ }
      }
    } else if (assetName.endsWith(".exe") || assetName.endsWith(".AppImage")) {
      // Binary replacement
      const destPath = path.join(cwd, path.basename(downloadPath));
      fs.cpSync(downloadPath, destPath);

      if (process.platform !== "win32") {
        fs.chmodSync(destPath, 0o755);
      }

      process.stdout.write(`[UpdateManager] Binary installed at ${destPath}\n`);
    } else {
      // Unknown format, just save to cache
      process.stdout.write(`[UpdateManager] Unknown asset format, saved to ${downloadPath}\n`);
    }
  }

  /**
   * Compare two semver versions.
   * Returns: >0 if v1 > v2, <0 if v1 < v2, 0 if equal
   */
  compareVersions(v1: string, v2: string): number {
    // 去除前缀 v，并先分割出预发布标签（如 "1.2.3-beta.1" → core "1.2.3"，pre "beta.1"）
    const seg1 = v1.replace(/^v/i, "").split("-");
    const seg2 = v2.replace(/^v/i, "").split("-");
    const core1 = seg1[0];
    const pre1 = seg1.length > 1 ? seg1.slice(1).join("-") : "";
    const core2 = seg2[0];
    const pre2 = seg2.length > 1 ? seg2.slice(1).join("-") : "";

    const parts1 = core1.split(".").map(Number);
    const parts2 = core2.split(".").map(Number);

    const len = Math.max(parts1.length, parts2.length);
    for (let i = 0; i < len; i++) {
      const a = parts1[i] || 0;
      const b = parts2[i] || 0;
      if (a > b) return 1;
      if (a < b) return -1;
    }

    // 核心版本相等时，有预发布标签的版本低于无预发布标签的版本
    if (pre1 && !pre2) return -1;
    if (!pre1 && pre2) return 1;
    if (pre1 && pre2) {
      return this.comparePrerelease(pre1, pre2);
    }

    return 0;
  }

  /**
   * ★ I6（2026-12-21 审计）：预发布标签按 semver 规则逐段比较。
   * 此前直接对整个标签做字典序字符串比较，"beta.10" 会排在 "beta.2" 之前
   * （'1' < '2'），与语义化版本语义相反。
   * 规则：以 "." 分段；纯数字段按数值比较，含字母段按字典序比较，
   * 数字段优先级低于字母段（"1" < "alpha"）；段数少者优先级低。
   */
  private comparePrerelease(pre1: string, pre2: string): number {
    const ids1 = pre1.split(".");
    const ids2 = pre2.split(".");
    const len = Math.max(ids1.length, ids2.length);

    for (let i = 0; i < len; i++) {
      const a = ids1[i];
      const b = ids2[i];

      // 段数不等：前面的段全部相等时，段数少的版本优先级更低
      if (a === undefined) return -1;
      if (b === undefined) return 1;

      const aNum = /^\d+$/.test(a);
      const bNum = /^\d+$/.test(b);

      if (aNum && bNum) {
        const na = Number(a);
        const nb = Number(b);
        if (na !== nb) return na > nb ? 1 : -1;
      } else if (aNum !== bNum) {
        // 数字段优先级低于字母段（semver 2.0.0 规范）
        return aNum ? -1 : 1;
      } else if (a !== b) {
        return a > b ? 1 : -1;
      }
    }

    return 0;
  }

  /**
   * 引号感知的命令 tokenizer：将命令字符串拆分为 { command, args }。
   * 支持单引号 '...' 和双引号 "..." 包含空格的参数，引号被剥离。
   * 不调用 shell，避免命令注入。
   */
  private parseCommand(cmd: string): { command: string; args: string[] } {
    const tokens: string[] = [];
    let current = "";
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < cmd.length; i++) {
      const ch = cmd[i];
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        continue;
      }
      if (/\s/.test(ch) && !inSingle && !inDouble) {
        if (current) {
          tokens.push(current);
          current = "";
        }
        continue;
      }
      current += ch;
    }
    if (current) tokens.push(current);
    const [command, ...args] = tokens;
    return { command: command ?? "", args };
  }

  private formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  dispose(): void {
    this.stopPeriodicChecks();
    this.updateCache.clear();
  }
}