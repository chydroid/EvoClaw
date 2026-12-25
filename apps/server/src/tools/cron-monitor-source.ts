/**
 * cron monitor 源执行器（R20A，对标 hermes cron/monitor.py `_run_monitor_source`）。
 *
 * 带 monitorScript / monitorUrl 源的 agent_prompt 任务：每个 tick 先跑源拿到输出，
 * 再交给 @evoclaw/scheduler 的纯逻辑判定门（evaluateMonitorChange）比对 hash。
 *
 * 两种源（hermes 同款双态）：
 *  - monitorScript — shell 命令，与 shell handler 同容器规则：
 *    危险命令黑名单（scheduler-shell-safety 单点真相）+ workspace cwd 约束 + 超时。
 *    hermes 的 `_run_job_script` 容器规则即「与 `script` 字段同一套」，
 *    EvoClaw 侧对应 shell handler 既有安全面（不另造一套）。
 *  - monitorUrl — bounded GET：manual redirect 逐跳 SSRF 复检（≤5 跳，
 *    对标 hermes MAX_URL_REDIRECTS=5）/ 30s 超时（URL_TIMEOUT_SECONDS=30）/
 *    256KiB 原始字节上限（MAX_URL_BYTES=262144，截断而非失败——hermes 语义是
 *    输出上限，不是内容完整性强约束）。SSRF 服务未注册时 fail-closed。
 */

import { getWorkspaceDir, type ServiceRegistry } from "@evoclaw/core";
import { isSchedulerCommandBlocked } from "./scheduler-shell-safety";
import { runScriptWithTreeKill } from "./scheduler-script-runner";

/** hermes URL_TIMEOUT_SECONDS=30 */
const MONITOR_URL_TIMEOUT_MS = 30_000;
/** hermes MAX_URL_BYTES=262_144（256KiB 原始字节上限，超出截断） */
const MONITOR_URL_MAX_BYTES = 262_144;
/** hermes MAX_URL_REDIRECTS=5 */
const MONITOR_URL_MAX_REDIRECTS = 5;
/** monitorScript 超时（hermes job script 同款 30s 量级；shell handler 默认 60s 取其半） */
const MONITOR_SCRIPT_TIMEOUT_MS = 30_000;
/** monitorScript stdout/stderr 采集上限（与 shell handler 的 10MiB maxBuffer 同款） */
const MONITOR_SCRIPT_MAX_BUFFER = 10 * 1024 * 1024;

export interface MonitorSourceConfig {
  monitorScript?: string;
  monitorUrl?: string;
}

export interface MonitorSourceResult {
  ok: boolean;
  /** ok=true 时的源输出（精确字节语义——判定门按 SHA-256 全量比对） */
  output?: string;
  /** ok=false 时的错误（hermes：源失败 = ERROR，绝不视为变化，hash 不动） */
  error?: string;
}

/**
 * 执行一次 monitor 源（script 优先于 url——hermes 双源声明时同序：script 先跑）。
 * @param taskId 任务 id（错误定位用）
 * @param config handlerConfig（取 monitorScript / monitorUrl）
 * @param registry 服务注册表（ssrfProtection fail-closed 需要）
 */
export async function runMonitorSource(
  taskId: string,
  config: MonitorSourceConfig,
  registry: ServiceRegistry
): Promise<MonitorSourceResult> {
  const script = typeof config.monitorScript === "string" ? config.monitorScript.trim() : "";
  const url = typeof config.monitorUrl === "string" ? config.monitorUrl.trim() : "";
  if (script) {
    return runMonitorScript(taskId, script);
  }
  if (url) {
    return runMonitorUrl(url, registry);
  }
  return { ok: false, error: "no monitor source declared (monitorScript/monitorUrl)" };
}

async function runMonitorScript(taskId: string, script: string): Promise<MonitorSourceResult> {
  if (isSchedulerCommandBlocked(script)) {
    return { ok: false, error: `monitorScript blocked by safety filter: matched dangerous pattern` };
  }
  const workspaceDir = getWorkspaceDir();
  // hermes 容器规则：源脚本与 shell handler 同 cwd 约束（workspace 内）
  const cwd = workspaceDir;
  try {
    // ★ R42（hermes `_terminate_cron_script_tree`）：与 shell handler 同款——
    //   detached spawn + 超时进程树击杀。monitor 每 tick 都跑，泄漏的孙进程
    //   会按 tick 频率线性累加（旧 execFile 只杀顶层 sh）。
    //   假成功判据修复保留：超时单独成态（旧实现 `err.timedOut` 在 Node 24
    //   恒为 undefined → 真超时判成功）；非零退出经 describeExecFailure 兜底
    //   （见 exec-outcome / scheduler-script-runner）。
    const outcome = await runScriptWithTreeKill(script, { cwd, timeoutMs: MONITOR_SCRIPT_TIMEOUT_MS, maxBuffer: MONITOR_SCRIPT_MAX_BUFFER });
    const stdout = outcome.stdout;
    const stderr = outcome.stderr;
    const timedOut = outcome.timedOut;
    const exitedZero = outcome.exitedZero;
    if (timedOut) {
      return { ok: false, error: `monitorScript timed out after ${MONITOR_SCRIPT_TIMEOUT_MS}ms (task "${taskId}")` };
    }
    // ★ 2026-12-20 审计修复：判失败只认「非零退出 / 超时」，**不能**把「退出码 0
    //   但有 stderr」当失败。实测：`echo warn >&2; printf 'v=1'` → err=null,
    //   stdout="v=1", stderr="warn\n"。旧代码 `if (stderr.trim())` 把这次成功
    //   判为 ok:false，任务被记终局失败、hash 永不更新，之后每 tick 同样失败
    //   ——任何会往 stderr 打诊断信息（curl 进度、deprecation、python warning）
    //   的 monitor 源会被永久废掉（静默、无日志、无重试）。
    //   hermes 语义：脚本 exit ≠ 0 才算失败；要报错请自行 exit 非零。
    //   stderr 仅作诊断，不参与成败判定（零退出即成功，输出仍可用）。
    if (stderr.trim() && !exitedZero) {
      return { ok: false, error: `monitorScript failed (task "${taskId}"): ${stderr.trim().slice(0, 500)}` };
    }
    return { ok: true, output: stdout };
  } catch (err) {
    return { ok: false, error: `monitorScript execution error (task "${taskId}"): ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function runMonitorUrl(
  url: string,
  registry: ServiceRegistry
): Promise<MonitorSourceResult> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: `monitorUrl is not a valid URL: ${url.slice(0, 200)}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: `monitorUrl must be http/https: ${url.slice(0, 200)}` };
  }
  // SSRF fail-closed（与 web-tools/browser_action 同款）：服务未注册即拒绝
  const ssrf = registry.resolveService("ssrfProtection") as
    | { checkURL: (u: string) => Promise<{ allowed: boolean; reason?: string }> }
    | null;
  if (!ssrf) {
    return { ok: false, error: "SSRF protection service unavailable — monitorUrl refused (fail-closed)" };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), MONITOR_URL_TIMEOUT_MS);
  timeout.unref?.();
  try {
    // manual redirect 逐跳复检（web-tools 先例，防重定向绕过 SSRF）
    let current = url;
    for (let hop = 0; ; hop++) {
      const check = await ssrf.checkURL(current);
      if (!check.allowed) {
        return { ok: false, error: `monitorUrl blocked by security policy${check.reason ? `: ${check.reason}` : ""}` };
      }
      const response = await fetch(current, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; EvoClaw/1.0)" },
        signal: controller.signal,
        redirect: "manual",
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        response.body?.cancel().catch(() => {});
        if (!location) {
          return { ok: false, error: `monitorUrl redirect missing Location header (hop ${hop + 1})` };
        }
        if (hop + 1 > MONITOR_URL_MAX_REDIRECTS) {
          return { ok: false, error: `monitorUrl exceeded ${MONITOR_URL_MAX_REDIRECTS} redirects` };
        }
        current = new URL(location, current).href;
        continue;
      }
      if (!response.ok) {
        return { ok: false, error: `monitorUrl HTTP ${response.status}` };
      }
      // 原始字节 256KiB 上限（超出截断——hermes MAX_URL_BYTES 语义是输出上限）
      const raw = Buffer.from(await response.arrayBuffer()).subarray(0, MONITOR_URL_MAX_BYTES);
      return { ok: true, output: raw.toString("utf8") };
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      return { ok: false, error: `monitorUrl timed out after ${MONITOR_URL_TIMEOUT_MS}ms` };
    }
    return { ok: false, error: `monitorUrl fetch error: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    clearTimeout(timeout);
  }
}
