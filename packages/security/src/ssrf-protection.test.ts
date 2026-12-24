import { describe, it, expect, beforeEach } from "vitest";
import { SSRFProtection, isPrivateIP, isMetadataEndpoint, CODE_URL_LITERAL_RE, isBlockedHostSuffix, prescanCodeUrls } from "./ssrf-protection";

describe("SSRFProtection", () => {
  let ssrf: SSRFProtection;

  beforeEach(() => {
    ssrf = new SSRFProtection();
  });

  describe("URL Checking (Sync)", () => {
    it("should reject invalid URLs", () => {
      const result = ssrf.checkURLSync("not-a-valid-url");
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Invalid URL format");
    });

    it("should reject non-HTTP protocols", () => {
      // ★ R17：file:// 默认放行（本地页面导航是产品能力）；这里显式关掉以测拒绝路径
      const noFile = new SSRFProtection({ allowLocalFileNavigation: false });
      const result = noFile.checkURLSync("file:///etc/passwd");
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Unsupported protocol");
    });

    it("should reject FTP URLs", () => {
      const result = ssrf.checkURLSync("ftp://example.com/file");
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Unsupported protocol");
    });

    it("should allow normal HTTPS URLs", () => {
      const ssrfWithAllowlist = new SSRFProtection({ allowlistHosts: ["example.com"] });
      const result = ssrfWithAllowlist.checkURLSync("https://example.com/path");
      expect(result.allowed).toBe(true);
    });

    it("should allow normal HTTP URLs", () => {
      const ssrfWithAllowlist = new SSRFProtection({ allowlistHosts: ["example.com"] });
      const result = ssrfWithAllowlist.checkURLSync("http://example.com/path");
      expect(result.allowed).toBe(true);
    });

    it("★ R17：file:// 本地导航默认放行（allowLocalFileNavigation=true 缺省）", () => {
      const result = ssrf.checkURLSync("file:///home/chy/EvoClaw/data/workspace/story.html");
      expect(result.allowed).toBe(true);
      // 关闭开关后回到旧「一律 Unsupported protocol」
      const noFile = new SSRFProtection({ allowLocalFileNavigation: false });
      const blocked = noFile.checkURLSync("file:///etc/hostname");
      expect(blocked.allowed).toBe(false);
      expect(blocked.reason).toContain("Unsupported protocol");
    });
  });

  describe("IP Checking", () => {
    it("should block localhost (127.0.0.1)", () => {
      const result = ssrf.checkIP("127.0.0.1");
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Loopback");
    });

    it("should block 127.0.0.2 (loopback range)", () => {
      const result = ssrf.checkIP("127.0.0.2");
      expect(result.allowed).toBe(false);
    });

    it("should block private IP 10.0.0.1", () => {
      const result = ssrf.checkIP("10.0.0.1");
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Private IP");
    });

    it("should block private IP 192.168.1.1", () => {
      const result = ssrf.checkIP("192.168.1.1");
      expect(result.allowed).toBe(false);
    });

    it("should block private IP 172.16.0.1", () => {
      const result = ssrf.checkIP("172.16.0.1");
      expect(result.allowed).toBe(false);
    });

    it("should block 172.31.255.255 (upper bound of 172.16/12)", () => {
      const result = ssrf.checkIP("172.31.255.255");
      expect(result.allowed).toBe(false);
    });

    it("should allow 172.32.0.1 (outside 172.16/12 range)", () => {
      const result = ssrf.checkIP("172.32.0.1");
      expect(result.allowed).toBe(true);
    });

    it("should block link-local 169.254.1.1", () => {
      const result = ssrf.checkIP("169.254.1.1");
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Link-local");
    });

    it("should block metadata endpoint 169.254.169.254", () => {
      const result = ssrf.checkIP("169.254.169.254");
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Metadata endpoint");
    });

    it("should block IPv6 localhost ::1", () => {
      const result = ssrf.checkIP("::1");
      expect(result.allowed).toBe(false);
    });

    it("should allow public IP 8.8.8.8", () => {
      const result = ssrf.checkIP("8.8.8.8");
      expect(result.allowed).toBe(true);
    });

    it("should allow public IP 1.1.1.1", () => {
      const result = ssrf.checkIP("1.1.1.1");
      expect(result.allowed).toBe(true);
    });

    it("should reject invalid IP format", () => {
      const result = ssrf.checkIP("999.999.999.999");
      expect(result.allowed).toBe(false);
    });
  });

  describe("Allowlist & Blocklist", () => {
    it("should allow hosts in host allowlist", () => {
      const configuredSSRF = new SSRFProtection({
        allowlistHosts: ["internal-api.local"],
      });
      const result = configuredSSRF.checkURLSync("http://internal-api.local/data");
      expect(result.allowed).toBe(true);
    });

    it("should allow IPs in CIDR allowlist", () => {
      const configuredSSRF = new SSRFProtection({
        allowlistCIDRs: ["10.0.0.0/8"],
      });
      const result = configuredSSRF.checkIP("10.0.0.1");
      expect(result.allowed).toBe(true);
    });

    it("should block IPs in custom blocked CIDRs", () => {
      const configuredSSRF = new SSRFProtection({
        blockedCIDRs: ["8.8.8.0/24"],
      });
      const result = configuredSSRF.checkIP("8.8.8.8");
      expect(result.allowed).toBe(false);
    });

    it("should allow disabling private IP blocking", () => {
      const configuredSSRF = new SSRFProtection({
        blockPrivateIPs: false,
      });
      const result = configuredSSRF.checkIP("192.168.1.1");
      expect(result.allowed).toBe(true);
    });

    it("should allow disabling loopback blocking", () => {
      const configuredSSRF = new SSRFProtection({
        blockLoopback: false,
      });
      const result = configuredSSRF.checkIP("127.0.0.1");
      expect(result.allowed).toBe(true);
    });
  });

  describe("Metadata Endpoints", () => {
    it("should block AWS metadata URL by IP", () => {
      const result = ssrf.checkURLSync("http://169.254.169.254/latest/meta-data/");
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Metadata endpoint");
    });

    it("should block GCP metadata by hostname (sync)", () => {
      const result = ssrf.checkURLSync("http://metadata.google.internal/");
      expect(result.allowed).toBe(false);
    });

    it("should block Alibaba Cloud metadata", () => {
      const result = ssrf.checkURLSync("http://100.100.100.200/");
      expect(result.allowed).toBe(false);
    });
  });

  describe("Configuration", () => {
    it("should update configuration", () => {
      ssrf.configure({ blockPrivateIPs: false });
      const config = ssrf.getConfig();
      expect(config.blockPrivateIPs).toBe(false);
    });

    it("should return readonly config", () => {
      const config = ssrf.getConfig();
      expect(config.blockPrivateIPs).toBe(true);
      expect(config.blockLoopback).toBe(true);
      expect(config.blockLinkLocal).toBe(true);
    });
  });

  describe("Utility Functions", () => {
    it("isPrivateIP should detect private IPs", () => {
      expect(isPrivateIP("10.0.0.1")).toBe(true);
      expect(isPrivateIP("192.168.1.1")).toBe(true);
      expect(isPrivateIP("172.16.0.1")).toBe(true);
      expect(isPrivateIP("8.8.8.8")).toBe(false);
      expect(isPrivateIP("127.0.0.1")).toBe(true);
    });

    it("isMetadataEndpoint should detect metadata endpoints", () => {
      expect(isMetadataEndpoint("169.254.169.254")).toBe(true);
      expect(isMetadataEndpoint("metadata.google.internal")).toBe(true);
      expect(isMetadataEndpoint("example.com")).toBe(false);
    });

    it("★ F-7：元数据端点匹配大小写无关且剥离绝对 FQDN 尾点", () => {
      expect(isMetadataEndpoint("Metadata.Google.Internal")).toBe(true);
      expect(isMetadataEndpoint("metadata.google.internal.")).toBe(true);
      expect(isMetadataEndpoint("METADATA.GOOGLE.INTERNAL.")).toBe(true);
    });
  });
});
describe("CGNAT + 本地主机后缀 + 代码 URL 预扫（★ 2026-12 R16 hermes 对齐）", () => {
  let ssrf: SSRFProtection;

  beforeEach(() => {
    ssrf = new SSRFProtection();
  });

  it("blocks CGNAT range 100.64.0.0/10", () => {
    expect(ssrf.checkIP("100.64.0.1").allowed).toBe(false);
    expect(ssrf.checkIP("100.127.255.255").allowed).toBe(false);
    expect(isPrivateIP("100.64.0.1")).toBe(true);
  });

  it("keeps CGNAT boundary: 100.63.255.255 and 100.128.0.0 stay public", () => {
    expect(ssrf.checkIP("100.63.255.255").allowed).toBe(true);
    expect(ssrf.checkIP("100.128.0.0").allowed).toBe(true);
  });

  it("isBlockedHostSuffix detects local-only host suffixes", () => {
    expect(isBlockedHostSuffix("host.local")).toBe(true);
    expect(isBlockedHostSuffix("api.internal")).toBe(true);
    expect(isBlockedHostSuffix("router.lan")).toBe(true);
    expect(isBlockedHostSuffix("svc.localhost")).toBe(true);
    expect(isBlockedHostSuffix("example.com")).toBe(false);
    // 前缀相似后缀不命中（local.example.com 不是 .local）
    expect(isBlockedHostSuffix("local.example.com")).toBe(false);
  });

  it("prescanCodeUrls blocks private/CGNAT/loopback literals", async () => {
    const v1 = await prescanCodeUrls(`page.goto("http://127.0.0.1:8080/x")`, ssrf);
    expect(v1?.blocked).toContain("127.0.0.1");
    const v2 = await prescanCodeUrls(`fetch("http://100.64.0.2:3128/")`, ssrf);
    expect(v2).not.toBeNull();
    const v3 = await prescanCodeUrls(`open("http://192.168.1.1")`, ssrf);
    expect(v3?.blocked).toContain("192.168.1.1");
  });

  it("prescanCodeUrls blocks local-suffix hosts without DNS", async () => {
    const v = await prescanCodeUrls(`navigate("http://printer.local/setup")`, ssrf);
    expect(v).not.toBeNull();
    expect(v!.reason).toContain("Local host suffix");
  });

  it("prescanCodeUrls passes public IP literals", async () => {
    const v = await prescanCodeUrls(`goto("https://93.184.215.14")`, ssrf);
    expect(v).toBeNull();
  });

  it("prescanCodeUrls returns null when code has no URL literals", async () => {
    expect(await prescanCodeUrls("print('hello')\npage.click(selector)", ssrf)).toBeNull();
  });

  it("CODE_URL_LITERAL_RE extracts quoted/paren-terminated literals", () => {
    expect("goto('http://a.com/x')".match(CODE_URL_LITERAL_RE!)[0]).toBe("http://a.com/x");
    expect("url = \"https://b.co/p\" # c".match(CODE_URL_LITERAL_RE!)[0]).toBe("https://b.co/p");
    expect("f('http://x')".match(CODE_URL_LITERAL_RE!)[0]).toBe("http://x");
  });
});
