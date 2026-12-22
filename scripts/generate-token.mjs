/**
 * Generate a JWT token for EvoClaw API access
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'module';

// jsonwebtoken 是 packages/gateway 的依赖而非根依赖：从 scripts/ 直接
// `import 'jsonwebtoken'` 在干净检出时会 ERR_MODULE_NOT_FOUND（脚本完全
// 无法运行）。沿用仓库内 sibling 脚本的便携化模式：以 gateway 的
// package.json 为锚点 createRequire（见 scripts/test-sim-tasks-v12.mjs）。
const gatewayRequire = createRequire(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../packages/gateway/package.json'),
);
const jwt = gatewayRequire('jsonwebtoken');

// R30：ESM 没有 __dirname（Windows/Linux 下都会 ReferenceError），用 import.meta.url 推导
const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.env');

/**
 * ★ C11（2026-12-21 审计）：.env 解析此前三处脆弱——
 * ① 整行正则 `^([^=]+)=([^#]*)$` 要求 `$` 紧跟值，带行内注释的行
 *   （`KEY=value # 注释`）整体不匹配被丢弃；
 * ② 不识别 `export KEY=value` 前缀，键名被解析成 "export KEY"；
 * ③ readFileSync 无 try/catch，.env 缺失直接崩溃。
 * 修复：逐行解析（跳过空行/整行注释），剥 export 前缀，值中
 * ` #`（空白+井号）后视为行内注释剥离（URL 片段中的 # 不受影响），
 * 缺文件时抛出带明确提示的错误。
 */
export function parseEnv(content) {
  const envVars = {};
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue; // 空行与整行注释
    const eq = line.indexOf('=');
    if (eq <= 0) continue; // 无 = 的行（如续行）忽略
    let key = line.slice(0, eq).trim();
    if (key.startsWith('export ')) key = key.slice('export '.length).trim();
    let value = line.slice(eq + 1).trim();
    // 行内注释：仅当 # 前有空白才剥离，避免截断含 # 的 URL 片段
    value = value.replace(/\s+#.*$/, '').trim();
    envVars[key] = value;
  }
  return envVars;
}

/** 读取 .env；缺失时抛出带明确提示的错误（而非裸 ENOENT 崩溃） */
export function loadEnv(envPath) {
  let content;
  try {
    content = fs.readFileSync(envPath, 'utf-8');
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      throw new Error(`未找到 .env 文件: ${envPath}（可复制 .env.example 为 .env 后重试）`);
    }
    throw err;
  }
  return parseEnv(content);
}

// ── 主流程（仅直接执行时运行，便于测试导入解析函数） ──
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let envVars;
  try {
    envVars = loadEnv(envPath);
  } catch (err) {
    console.error(`错误: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const jwtSecret = envVars.JWT_SECRET || 'change-me-to-a-random-secret-min-16-chars';
  const webUiToken = envVars.WEB_UI_TOKEN || '';

  console.log('JWT_SECRET length:', jwtSecret.length);
  console.log('WEB_UI_TOKEN configured:', webUiToken.length > 0);

  // Generate token
  const token = jwt.sign(
    { userId: 'test-user', roles: ['user', 'admin'] },
    jwtSecret,
    { expiresIn: '24h' }
  );

  console.log('\nGenerated token:');
  console.log(token);

  // Also show how to use it
  console.log('\nUsage:');
  console.log(`curl -H "Authorization: Bearer ${token}" http://127.0.0.1:27789/api/v1/skills`);
}
