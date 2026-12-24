/**
 * SSRF Protection — prevents Server-Side Request Forgery attacks.
 *
 * Blocks requests to internal/private IPs, localhost, and metadata endpoints.
 * Supports both URL validation (pre-request) and runtime checks.
 *
 * Features:
 * - Blocks private IP ranges (10.x, 172.16-31.x, 192.168.x)
 * - Blocks loopback addresses (127.x, ::1)
 * - Blocks link-local addresses (169.254.x)
 * - Blocks cloud metadata endpoints (169.254.169.254)
 * - Configurable allowlist for specific hosts
 * - DNS rebinding protection via resolved IP check
 */

import { isIP } from "node:net";
import { URL } from "node:url";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SSRFConfig {
  /** Allowlisted hostnames (exact match, bypasses all checks) */
  allowlistHosts: string[];
  /** Allowlisted IP ranges in CIDR notation */
  allowlistCIDRs: string[];
  /** Whether to block private IP ranges */
  blockPrivateIPs: boolean;
  /** Whether to block loopback addresses */
  blockLoopback: boolean;
  /** Whether to block link-local addresses */
  blockLinkLocal: boolean;
  /** Whether to block cloud metadata endpoints */
  blockMetadataEndpoints: boolean;
  /** Whether to perform DNS resolution and re-check */
  checkDNSRebinding: boolean;
  /**
   * ★ R17：允许 `file://` URL 走本 checker。
   * 浏览器类工具（browser_navigate / browser_get_*）的本地页面导航是产品能力
   * （实测 v30+ 多轮压测 + story-workflow 等交付物都靠它验证），SSRF 只防
   * **网络**伪造；本地路径遍历由各工具自己的 workspace 根约束负责
   * （对齐 hermes image_source / vision_tools 的 file:// 直读本地路径口径）。
   * SSRF 检查器本身不读盘，只放行 scheme 判定——路径合法性不在这里。
   * 默认 true（opt-out）：关掉即回到「file:// 一律 Unsupported protocol」。
   */
  allowLocalFileNavigation: boolean;
  /** Custom blocked CIDRs */
  blockedCIDRs: string[];
  /** Timeout for DNS resolution (ms) */
  dnsTimeoutMs: number;
}

export interface SSRFCheckResult {
  allowed: boolean;
  reason?: string;
  resolvedIP?: string;
}

/**
 * 从代码/脚本字面量里提取 http(s) URL（hermes `browser_use_cli._URL_RE` 对位）。
 * 截止符：空白、引号、反斜杠、`)`/`]`/`>`、以及 URL 后紧跟的字符串定界引号；
 * 允许 `http://[::1]:8080/` 的括号 IPv6 主机段整体读入。
 */
export const CODE_URL_LITERAL_RE = /https?:\/\/[^\s'"`\)\]<>\\]+/g;

/**
 * 对一段代码里的 URL 字面量做静态预扫（hermes `_code_url_verdict` 最小面）：
 * 逐个走既有 checkURL（IP 字面量直接走 checkIP 地板；主机名做 DNS + rebinding
 * 复查，与其余 browser_* 工具同一谓词），返回首个不安全字面量与拒绝理由。
 * 无可提取字面量时返回 null（不改变调用行为）。
 */
export async function prescanCodeUrls(
  code: string,
  protection: Pick<SSRFProtection, "checkURL">,
): Promise<{ blocked: string; reason: string } | null> {
  const literals = code.match(CODE_URL_LITERAL_RE) ?? [];
  for (const raw of literals) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      continue; // 畸形字面量交给运行时行为判定
    }
    if (isBlockedHostSuffix(parsed.hostname.toLowerCase())) {
      return { blocked: raw, reason: `Local host suffix blocked: ${parsed.hostname}` };
    }
    const result = await protection.checkURL(raw);
    if (!result.allowed) return { blocked: raw, reason: result.reason ?? "Blocked" };
  }
  return null;
}

/** 主机名是否以本地专用后缀结尾（大小写归一后比较）。 */
export function isBlockedHostSuffix(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return BLOCKED_HOST_SUFFIXES.some((s) => h === s.slice(1) || h.endsWith(s));
}

// ─── Defaults ─────────────────────────────────────────────────────────────────

const DEFAULT_CONFIG: SSRFConfig = {
  allowlistHosts: [],
  allowlistCIDRs: [],
  blockPrivateIPs: true,
  blockLoopback: true,
  blockLinkLocal: true,
  blockMetadataEndpoints: true,
  checkDNSRebinding: true,
  allowLocalFileNavigation: true,
  blockedCIDRs: [],
  dnsTimeoutMs: 5000,
};

// ─── Private / Reserved IP Ranges ─────────────────────────────────────────────

const PRIVATE_IP_RANGES = [
  { start: ipToInt("10.0.0.0"), end: ipToInt("10.255.255.255") },
  { start: ipToInt("172.16.0.0"), end: ipToInt("172.31.255.255") },
  { start: ipToInt("192.168.0.0"), end: ipToInt("192.168.255.255") },
];

const LOOPBACK_RANGES = [
  { start: ipToInt("127.0.0.0"), end: ipToInt("127.255.255.255") },
];

const LINK_LOCAL_RANGE = [
  { start: ipToInt("169.254.0.0"), end: ipToInt("169.254.255.255") },
];

/**
 * CGNAT 共享地址空间（RFC 6598，hermes utils/url_safety `_CGNAT` 对位）：
 * 运营商/NAT 网关段——不在传统私网三族里，但同样不该被 agent 侧出站访问。
 */
const CGNAT_RANGE = [
  { start: ipToInt("100.64.0.0"), end: ipToInt("100.127.255.255") },
];

/**
 * 本地专用主机后缀（hermes `_PRIVATE_HOST_SUFFIXES` 对位）：
 * .localhost/.local（mDNS）/.lan/.internal 永远不应是「可解析到公网」的安全主机。
 */
const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".lan", ".internal"];

const METADATA_ENDPOINTS = [
  "169.254.169.254",  // AWS / GCP / Azure metadata
  "metadata.google.internal",  // GCP
  "100.100.100.200",  // Alibaba Cloud
];

// ─── Main Class ───────────────────────────────────────────────────────────────

export class SSRFProtection {
  private config: SSRFConfig;

  constructor(config?: Partial<SSRFConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Check if a URL is safe to request.
   * Returns { allowed: true } or { allowed: false, reason: "..." }
   */
  async checkURL(urlString: string): Promise<SSRFCheckResult> {
    let parsed: URL;

    try {
      parsed = new URL(urlString);
    } catch {
      return { allowed: false, reason: "Invalid URL format" };
    }

    // Only check HTTP/HTTPS
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      // ★ R17：file:// 本地导航是产品能力（浏览器工具验证交付物），SSRF 只防
      //   网络伪造——本地路径遍历由各工具的 workspace 根约束负责。默认放行，
      //   allowLocalFileNavigation=false 可回到旧「一律 Unsupported protocol」。
      if (parsed.protocol === "file:" && this.config.allowLocalFileNavigation) {
        return { allowed: true };
      }
      return { allowed: false, reason: `Unsupported protocol: ${parsed.protocol}` };
    }

    const hostname = parsed.hostname.toLowerCase();

    // 1. Check allowlist hostnames
    if (this.config.allowlistHosts.includes(hostname)) {
      return { allowed: true };
    }

    // 2. Check if hostname is an IP address
    if (isIP(hostname)) {
      return this.checkIP(hostname);
    }

    // 3. Check for metadata endpoints by hostname
    if (this.config.blockMetadataEndpoints) {
      if (isMetadataEndpoint(hostname)) {
        return { allowed: false, reason: `Metadata endpoint blocked: ${hostname}` };
      }
    }

    // 4. DNS rebinding check
    if (this.config.checkDNSRebinding) {
      return this.checkDNS(hostname);
    }

    return { allowed: true };
  }

  /**
   * Check if an IP address is allowed.
   */
  checkIP(ip: string): SSRFCheckResult {
    // Handle IPv6 addresses before ipToInt (which returns null for IPv6)
    if (isIPv6(ip)) {
      // 阻止未指定地址和环回
      if (ip === "::" || ip === "::1") {
        return { allowed: false, reason: `IPv6 unspecified/loopback blocked: ${ip}` };
      }
      // 阻止多播 (ff00::/8)
      if (ip.startsWith("ff")) {
        return { allowed: false, reason: `IPv6 multicast blocked: ${ip}` };
      }
      // 规范化 IPv4-mapped IPv6 完整形式：0:0:0:0:0:ffff:x.x.x.x → ::ffff:x.x.x.x
      // 避免完整形式绕过下方的压缩形式正则匹配。
      const normalizedV4Mapped = ip.replace(/^0:0:0:0:0:ffff:/i, "::ffff:");
      if (normalizedV4Mapped !== ip) {
        return this.checkIP(normalizedV4Mapped);
      }
      // Check IPv4-mapped IPv6 addresses (::ffff:x.x.x.x 点分十进制形式)
      const v4MappedMatch = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
      if (v4MappedMatch) {
        return this.checkIP(v4MappedMatch[1]); // Recursively check the embedded IPv4
      }
      // Check IPv4-mapped IPv6 addresses (::ffff:xxxx:xxxx 十六进制形式)
      // 如 ::ffff:7f00:1 = 127.0.0.1，::ffff:a00:1 = 10.0.0.1
      const v4MappedHexMatch = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
      if (v4MappedHexMatch) {
        const hi = parseInt(v4MappedHexMatch[1], 16);
        const lo = parseInt(v4MappedHexMatch[2], 16);
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return this.checkIP(ipv4);
      }
      // Block IPv6 private/link-local ranges
      // link-local 为 fe80::/10, 覆盖 fe80:: 至 febf:: (前缀 fe8/fe9/fea/feb)
      if (ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) {
        return { allowed: false, reason: `IPv6 private/link-local address blocked: ${ip}` };
      }
      return { allowed: true };
    }

    const ipInt = ipToInt(ip);
    if (ipInt === null) {
      return { allowed: false, reason: `Invalid IP: ${ip}` };
    }

    // Check allowlist CIDRs
    for (const cidr of this.config.allowlistCIDRs) {
      const { network, prefix } = parseCIDR(cidr);
      const networkInt = ipToInt(network);
      if (networkInt === null) continue;
      const mask = prefix === 0 ? 0 : ~((1 << (32 - prefix)) - 1);
      if ((ipInt & mask) === (networkInt & mask)) {
        return { allowed: true };
      }
    }

    // Check blocked CIDRs
    for (const cidr of this.config.blockedCIDRs) {
      const { network, prefix } = parseCIDR(cidr);
      const networkInt = ipToInt(network);
      if (networkInt === null) continue;
      const mask = prefix === 0 ? 0 : ~((1 << (32 - prefix)) - 1);
      if ((ipInt & mask) === (networkInt & mask)) {
        return { allowed: false, reason: `IP blocked by custom rule: ${ip} matches ${cidr}` };
      }
    }

    // Check private/reserved IP ranges
    if (this.config.blockPrivateIPs) {
      for (const range of [...PRIVATE_IP_RANGES, ...CGNAT_RANGE]) {
        if (ipInt >= range.start! && ipInt <= range.end!) {
          return { allowed: false, reason: `Private IP blocked: ${ip}` };
        }
      }
    }

    // Check loopback
    if (this.config.blockLoopback) {
      for (const range of LOOPBACK_RANGES) {
        if (ipInt >= range.start! && ipInt <= range.end!) {
          return { allowed: false, reason: `Loopback IP blocked: ${ip}` };
        }
      }
    }

    // Check metadata endpoint IPs (before link-local to give more specific reason)
    if (this.config.blockMetadataEndpoints) {
      for (const endpoint of METADATA_ENDPOINTS) {
        if (isIP(endpoint)) {
          const endpointInt = ipToInt(endpoint);
          if (endpointInt === ipInt) {
            return { allowed: false, reason: `Metadata endpoint blocked: ${ip}` };
          }
        }
      }
    }

    // Check link-local
    if (this.config.blockLinkLocal) {
      for (const range of LINK_LOCAL_RANGE) {
        if (ipInt >= range.start! && ipInt <= range.end!) {
          return { allowed: false, reason: `Link-local IP blocked: ${ip}` };
        }
      }
    }

    return { allowed: true };
  }

  /**
   * Resolve hostname via DNS and check the resolved IP.
   */
  private async checkDNS(hostname: string): Promise<SSRFCheckResult> {
    const { promises: dns } = await import("node:dns");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Resolve both IPv4 and IPv6 addresses
      const [v4Result, v6Result] = await Promise.race([
        Promise.allSettled([dns.resolve4(hostname), dns.resolve6(hostname)]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("DNS resolution timed out")), this.config.dnsTimeoutMs);
          timer.unref?.();
        }),
      ]);

      const addresses: string[] = [];
      if (v4Result.status === "fulfilled") addresses.push(...v4Result.value);
      if (v6Result.status === "fulfilled") addresses.push(...v6Result.value);

      if (addresses.length === 0) {
        return { allowed: false, reason: `DNS resolution returned no addresses for: ${hostname}` };
      }

      // Check each resolved IP
      for (const addr of addresses) {
        const result = this.checkIP(addr);
        if (!result.allowed) {
          return {
            allowed: false,
            reason: `DNS rebinding detected: ${hostname} → ${addr} (${result.reason})`,
            resolvedIP: addr,
          };
        }
      }

      return { allowed: true, resolvedIP: addresses[0] };
    } catch (err) {
      // DNS resolution failure — block by default
      const msg = err instanceof Error ? err.message : String(err);
      return { allowed: false, reason: `DNS resolution failed for ${hostname}: ${msg}` };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Update configuration.
   */
  configure(updates: Partial<SSRFConfig>): void {
    this.config = { ...this.config, ...updates };
  }

  /**
   * Get current configuration.
   */
  getConfig(): Readonly<SSRFConfig> {
    return { ...this.config };
  }

  /**
   * Sync version — validates URL without DNS resolution.
   * Useful for quick pre-screening.
   */
  checkURLSync(urlString: string): SSRFCheckResult {
    let parsed: URL;

    try {
      parsed = new URL(urlString);
    } catch {
      return { allowed: false, reason: "Invalid URL format" };
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      if (parsed.protocol === "file:" && this.config.allowLocalFileNavigation) {
        return { allowed: true };
      }
      return { allowed: false, reason: `Unsupported protocol: ${parsed.protocol}` };
    }

    const hostname = parsed.hostname.toLowerCase();

    if (this.config.allowlistHosts.includes(hostname)) {
      return { allowed: true };
    }

    if (isIP(hostname)) {
      return this.checkIP(hostname);
    }

    if (this.config.blockMetadataEndpoints) {
      if (isMetadataEndpoint(hostname)) {
        return { allowed: false, reason: `Metadata endpoint blocked: ${hostname}` };
      }
    }

    // Without DNS resolution, block by default for safety
    return { allowed: false, reason: "DNS resolution required but not available in sync mode" };
  }
}

// ─── IP Math Helpers ──────────────────────────────────────────────────────────

function ipToInt(ip: string): number | null {
  if (isIPv6(ip)) return null; // IPv6 not supported in int conversion

  const parts = ip.split(".");
  if (parts.length !== 4) return null;

  let result = 0;
  for (const part of parts) {
    const num = parseInt(part, 10);
    if (isNaN(num) || num < 0 || num > 255) return null;
    result = (result << 8) | num;
  }
  return result >>> 0; // Convert to unsigned
}

function isIPv6(ip: string): boolean {
  return ip.includes(":");
}

function parseCIDR(cidr: string): { network: string; prefix: number } {
  const [network, prefixStr] = cidr.split("/");
  const parsed = parseInt(prefixStr, 10);
  return {
    network: network.trim(),
    prefix: (isNaN(parsed) || parsed < 0 || parsed > 32) ? 32 : parsed,
  };
}

// ─── Dedicated IP Check Helpers ─────────────────────────────────────────────────

/**
 * Quick check: is this IP address private/internal?
 */
export function isPrivateIP(ip: string): boolean {
  if (isIPv6(ip)) {
    // Check for unique local address (fc00::/7) and link-local (fe80::/10)
    if (ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) {
      return true;
    }
    return ip === "::1";
  }

  const ipInt = ipToInt(ip);
  if (ipInt === null) return false;

  // Check private ranges（含 CGNAT：isPrivateIP 与 checkIP 同口径）
  for (const range of [...PRIVATE_IP_RANGES, ...CGNAT_RANGE]) {
    if (ipInt >= range.start! && ipInt <= range.end!) return true;
  }

  // Check loopback
  for (const range of LOOPBACK_RANGES) {
    if (ipInt >= range.start! && ipInt <= range.end!) return true;
  }

  // Check link-local
  for (const range of LINK_LOCAL_RANGE) {
    if (ipInt >= range.start! && ipInt <= range.end!) return true;
  }

  return false;
}

/**
 * Quick check: is this a known cloud metadata IP?
 */
export function isMetadataEndpoint(host: string): boolean {
  // ★ 审计 2026-12-24（F-7）：元数据端点是主机名白名单匹配，必须大小写无关、
  // 并剥离绝对 FQDN 尾点（`metadata.google.internal.` 解析结果与无点写法相同）。
  const h = host.replace(/\.$/, "").toLowerCase();
  return METADATA_ENDPOINTS.some((e) => e.toLowerCase() === h);
}