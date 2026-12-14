/**
 * 跨平台路径安全判据（R33，对标 Hermes `tools/connectors/gateway/file_paths.py`）。
 *
 * 纯函数、零依赖：供文件工具、技能安装、Web 上传等所有「来自模型/网络的相对路径」
 * 共用同一套判据，避免 Windows 保留名（CON/NUL/COM1…）与非法字符在 Linux 上
 * 看起来合法、到 Windows 上却指向设备或静默失败。
 *
 * 不检查绝对路径与目录逃逸（已有 validatePathWithinBase / realpath 负责），
 * 只补「跨平台可移植性」这一层。
 */

/** Windows 保留设备名（含扩展名形式，如 `con.txt`、`LPT9`）。 */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/** Windows 文件名非法字符：控制字符 + `< > : " | ? * \`。 */
const WINDOWS_INVALID_CHARS = /[\u0000-\u001f\u007f-\u009f<>:"|?*\\]/;

/** 单路径最大字节数（Hermes 1024；Windows 路径上限语义）。 */
const MAX_PATH_BYTES = 1024;
/** 单段最大字节数（NTFS 255）。 */
const MAX_SEGMENT_BYTES = 255;
/** 最大路径段数。 */
const MAX_SEGMENTS = 32;

export interface PathCheckResult {
  ok: boolean;
  reason?: string;
}

function byteLength(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/** Unicode NFC 规范化判断（不依赖 ICU 的完整 isNormalized 可用 String.normalize）。 */
function isNfc(s: string): boolean {
  try { return s.normalize("NFC") === s; } catch { return true; }
}

/**
 * 校验相对路径的每个段。`/` 是唯一允许的分隔符（反斜杠会被下面 _invalidSegment 判非法）。
 * 返回第一条错误，全部合法返回 `{ok:true}`。
 *
 * mode="lookup" 是**只读存在性探测/列表**语义：路径只作为查询键，不会在磁盘上
 * 创建文件。此时放行 `"."` / `".."` 与结尾 `/`（目录浏览的标准写法，也是
 * file_list 未传 path 时自身使用的默认值），但仍拒绝通配字符与 Windows 非法字符
 * ——file_list 不支持 glob，放行只会静默返回 exists:false 误导模型。
 * mode="write" 保持严格校验（默认，向后兼容），防止创建时指向设备或落不可移植文件。
 */
export function checkRelativePathSafety(
  relative: string,
  mode: "write" | "lookup" = "write",
): PathCheckResult {
  if (!relative || !relative.trim()) return { ok: false, reason: "路径为空" };
  if (byteLength(relative) > MAX_PATH_BYTES) return { ok: false, reason: `路径超过 ${MAX_PATH_BYTES} 字节` };
  if (!isNfc(relative)) return { ok: false, reason: "路径不是 Unicode NFC 规范化形式" };

  // 统一按正斜杠切分；反斜杠会被下面 _invalidSegment 判非法
  const parts = relative.split("/");
  if (parts.length > MAX_SEGMENTS) return { ok: false, reason: `路径段数超过 ${MAX_SEGMENTS}` };

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    // lookup 语义：`.` / `..` 是相对基准自身的标准写法（file_list 的隐式默认值）。
    // 其余段仍走完整校验，避免把 glob/Windows 非法字符悄悄放进只读路径。
    const relativeDot = mode === "lookup" && (part === "." || part === "..");
    const trailingSlash = mode === "lookup" && i === parts.length - 1 && part === "" && relative.endsWith("/") && !relative.includes("//");
    if (!part && !trailingSlash) return { ok: false, reason: "路径含空段（连续 / 或结尾 /）" };
    if (byteLength(part) > MAX_SEGMENT_BYTES) return { ok: false, reason: `路径段超过 ${MAX_SEGMENT_BYTES} 字节` };
    if (relativeDot) continue;
    if (mode === "write" && (part.endsWith(".") || part.endsWith(" "))) {
      return { ok: false, reason: `路径段不能以点或空格结尾：${JSON.stringify(part)}` };
    }
    if (WINDOWS_RESERVED.test(part) && !relativeDot) {
      return { ok: false, reason: `Windows 保留设备名不可用：${JSON.stringify(part)}` };
    }
    if (WINDOWS_INVALID_CHARS.test(part)) return { ok: false, reason: `路径含 Windows 非法字符：${JSON.stringify(part)}` };
  }
  return { ok: true };
}

/**
 * 批量校验路径树：除单路径合法性外，还拒绝
 * ① 大小写不同的目录相互嵌套（Windows 大小写不敏感，会造成同名冲突）；
 * ② 同一路径既是文件又是目录。
 */
export function checkRelativePathTree(paths: string[]): PathCheckResult {
  const seen = new Map<string, { original: string; isFile: boolean }>();
  for (const p of paths) {
    const one = checkRelativePathSafety(p);
    if (!one.ok) return one;
    const parts = p.split("/");
    for (let depth = 1; depth <= parts.length; depth++) {
      const original = parts.slice(0, depth).join("/");
      const key = original.toLowerCase();
      const isFile = depth === parts.length;
      const prev = seen.get(key);
      if (prev) {
        // 同一目录被多条路径共享（docs/a.md + docs/b.md）是合法的；
        // 只有大小写拼写不同、或同一节点既是文件又是目录才冲突。
        if (prev.original !== original) {
          return { ok: false, reason: `路径树冲突：${JSON.stringify(prev.original)} 与 ${JSON.stringify(original)} 在大小写不敏感文件系统上重叠` };
        }
        if (prev.isFile || isFile) {
          return { ok: false, reason: `路径树冲突：${JSON.stringify(original)} 既是文件又是目录` };
        }
      }
      seen.set(key, { original, isFile });
    }
  }
  return { ok: true };
}
