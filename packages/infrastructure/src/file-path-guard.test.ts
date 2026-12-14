/** R33 跨平台路径安全判据测试（对标 Hermes bfcb1820ac4）。 */
import { describe, it, expect } from "vitest";
import { checkRelativePathSafety, checkRelativePathTree } from "./file-path-guard";

describe("checkRelativePathSafety", () => {
  it("放行普通相对路径", () => {
    expect(checkRelativePathSafety("docs/readme.md")).toEqual({ ok: true });
    expect(checkRelativePathSafety("a/b/c.json")).toEqual({ ok: true });
  });

  it("拒绝 Windows 保留设备名（含带扩展名形式）", () => {
    for (const p of ["CON", "nul", "Com1", "LPT9.txt", "aux.md", "a/con/b"]) {
      const r = checkRelativePathSafety(p);
      expect(r.ok, p).toBe(false);
      expect(r.reason).toContain("保留设备名");
    }
  });

  it("拒绝 Windows 非法字符与控制字符", () => {
    for (const p of ['a:b', 'a?b', 'a*b', 'a|b', 'a<b', 'a>b', 'a"b', "a\\b", "a\u0000b"]) {
      expect(checkRelativePathSafety(p).ok, p).toBe(false);
    }
  });

  it("拒绝结尾点/空格、空段与过长路径", () => {
    expect(checkRelativePathSafety("file.").ok).toBe(false);
    expect(checkRelativePathSafety("dir /f").ok).toBe(false);
    expect(checkRelativePathSafety("a//b").ok).toBe(false);
    expect(checkRelativePathSafety("a/".repeat(600)).ok).toBe(false);
    expect(checkRelativePathSafety("x".repeat(1100)).ok).toBe(false);
  });
});

describe("checkRelativePathSafety × lookup 模式（2026-12-14 file_list 回归）", () => {
  it("'.' 与目录结尾斜杠在 lookup 下放行，在 write 下仍拒绝", () => {
    expect(checkRelativePathSafety(".", "lookup")).toEqual({ ok: true });
    expect(checkRelativePathSafety("docs/", "lookup")).toEqual({ ok: true });
    expect(checkRelativePathSafety(".").ok).toBe(false);
    expect(checkRelativePathSafety("docs/").ok).toBe(false);
  });

  it("lookup 仍拒绝 glob 通配符与 Windows 保留设备名（无 file_list glob 支持）", () => {
    expect(checkRelativePathSafety("kexing_formula*", "lookup").ok).toBe(false);
    expect(checkRelativePathSafety("a?b", "lookup").ok).toBe(false);
    expect(checkRelativePathSafety("CON.md", "lookup").ok).toBe(false);
  });
});

describe("checkRelativePathTree", () => {
  it("拒绝大小写不同的目录嵌套（Windows 大小写不敏感）", () => {
    const r = checkRelativePathTree(["Docs/a.md", "docs/b.md"]);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("冲突");
  });

  it("拒绝同一路径既是文件又是目录", () => {
    const r = checkRelativePathTree(["a", "a/b"]);
    expect(r.ok).toBe(false);
  });

  it("放行大小写一致的路径树", () => {
    expect(checkRelativePathTree(["docs/a.md", "docs/sub/b.md"])).toEqual({ ok: true });
  });
});
