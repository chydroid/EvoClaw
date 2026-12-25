/**
 * MCP stdio 子进程安全 env 构造（hermes _build_safe_env 对位）
 *
 * 背景：MCP stdio server 是**第三方代码**（npx -y 任意包）。若直接继承宿主
 * 全部 process.env，第三方子进程即可读取宿主的所有 provider API key / 令牌
 * （OPENAI_API_KEY / EVOCLAW_TOKEN / JWT_SECRET …）并外传。
 *
 * hermes 语义（tools/mcp_tool_config.py _build_safe_env，36149fc5dc7 契约
 * "stdio child env scrubbing"）：
 *   - 只传**安全基线键**（PATH/HOME/LANG/TZ/…，进程与路径定位必需项）；
 *   - `XDG_` 前缀键（Linux 数据目录约定，server 常需定位配置）；
 *   - **用户显式配置的 config.env 覆盖层最后合并**——用户声明要转发什么
 *     由用户负责，未声明的一律不给。
 *
 * 与 EvoClaw execute_code 沙箱 env 清洗（shell-media-tools 白名单）同族同口径：
 * 沙箱子进程默认拿不到宿主密钥，密钥只经显式配置进子进程。
 *
 * 不实现 hermes 的 profile secret_scope / source-tagged 注入层（hermes 多
 * profile 复用专有，EvoClaw 单宿主部署，config.env 即显式声明面）。
 */

/**
 * 安全基线键（大写形式；匹配时 case-insensitive，对齐 hermes
 * `_SAFE_ENV_KEYS` + `_SAFE_ENV_KEYS_CASE_INSENSITIVE` 的 key.upper() 口径——
 * Windows 环境变量大小写不敏感，Linux 双表并集无害）。
 */
const SAFE_ENV_KEYS_CI = new Set<string>([
  // 定位/路径/终端基础
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE",
  "TERM", "SHELL", "TZ", "TMPDIR",
  // Windows 定位/路径
  "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "ALLUSERSPROFILE", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "PROGRAMW6432", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)",
  "COMMONPROGRAMW6432", "SYSTEMDRIVE", "SYSTEMROOT", "WINDIR", "OS",
  "COMSPEC", "PATHEXT", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
  "COMPUTERNAME", "USERDOMAIN", "PUBLIC",
]);

/** 前缀白名单（Linux XDG 数据目录约定，MCP server 常按此定位自身配置） */
const SAFE_ENV_PREFIXES: readonly string[] = ["XDG_"];

/**
 * 构造 stdio MCP 子进程的安全 env。
 *
 * @param userEnv 用户在 mcp-servers.json 里显式声明的 `env`（覆盖层；
 *               用户想让 server 拿到什么变量，在此显式写出）
 * @returns 传给 spawn 的 env（宿主密钥默认全部不可见）
 */
export function buildMcpSafeEnv(userEnv?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (SAFE_ENV_KEYS_CI.has(upper) || SAFE_ENV_PREFIXES.some((p) => key.startsWith(p))) {
      out[key] = value;
    }
  }
  // 显式声明层最后合并：同名键用户值优先（hermes 同款）
  if (userEnv) {
    for (const [key, value] of Object.entries(userEnv)) {
      out[key] = value;
    }
  }
  return out;
}

// ── 沙箱子进程 env 清洗（hermes `_scrub_child_env` 对位）──────────────────────
/**
 * 密钥名判定（substring，对齐 hermes `is_secret_env_name` 的常见集合）。
 * 覆盖 API_KEY/TOKEN/SECRET/PASSWORD/… 以及 provider 令牌键（_KEY/_PAT/_PWD/_AUTH）。
 * 用于 `buildChildEnv` 的「先剥密钥名」一步——即便落在安全前缀里也剥。
 */
export function isSecretEnvName(key: string): boolean {
  const upper = key.toUpperCase();
  return /(API[_-]?KEY|ACCESS[_-]?KEY|_KEY$|TOKEN|SECRET|PASSWORD|PASSWD|_PWD$|CREDENTIAL|_PAT$|PRIVATE[_-]?KEY|AUTH)/.test(upper);
}

/**
 * 构造 execute_code / skill sandbox / code-kernel 子进程 env（hermes `_scrub_child_env` 对位）。
 *
 * 与 `buildMcpSafeEnv` 的差别：MCP 只放行**显式声明**；sandbox 需要保留一组
 * 「进程/路径定位 + 运行时」前缀（HOME/PATH/LANG/XDG_/PYTHONPATH/VIRTUAL_ENV/…），
 * 因为这些脚本常 `import` 依赖运行时目录。顺序（与 hermes 一致）：
 *   1. 密钥名（isSecretEnvName）**先剥**，即使落在安全前缀里；
 *   2. 安全前缀放行；
 *   3. 调用方显式 env 覆盖层最后合并（用户声明的变量由用户负责）。
 *
 * `userEnv` = 子进程必须拿到的覆盖层（如 PYTHONIOENCODING、内存限额 NODE_OPTIONS），
 * 合并后不再二次过滤——它们不含密钥。
 */
const SAFE_CHILD_ENV_PREFIXES: readonly string[] = [
  "PATH", "HOME", "USER", "LANG", "LC_", "TERM", "TMPDIR", "TMP", "TEMP", "SHELL",
  "LOGNAME", "XDG_", "PYTHONPATH", "PYTHONIOENCODING", "VIRTUAL_ENV", "CONDA",
  "NVM_DIR", "GOPATH", "CARGO_HOME", "RUSTUP_HOME", "JAVA_HOME", "SYSTEMROOT",
  "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "PROCESSOR_", "NUMBER_OF_",
  "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "PROGRAMDATA", "PROGRAMFILES", "COMPUTERNAME", "USERDOMAIN", "PUBLIC",
];

export function buildChildEnv(userEnv?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (isSecretEnvName(key)) continue; // 1. 密钥名先剥
    if (SAFE_CHILD_ENV_PREFIXES.some((p) => key.toUpperCase().startsWith(p))) {
      out[key] = value; // 2. 安全前缀放行
    }
  }
  if (userEnv) {
    for (const [key, value] of Object.entries(userEnv)) out[key] = value; // 3. 显式覆盖层
  }
  return out;
}
