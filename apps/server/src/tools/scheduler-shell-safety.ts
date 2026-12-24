/**
 * 定时任务 shell 危险命令黑名单（单点真相，F1 反双份表）。
 *
 * 消费者：
 *  - shell handler 执行前拦截（原 SCHED_DANGEROUS_PATTERNS 内联表，行为逐字保留）
 *  - create / update 任务时的命令预检
 *  - R20A cron monitor 源执行器（monitorScript 与 shell handler 同容器规则）
 *
 * 此前表内联在 scheduler-tools.ts——monitor 源执行器若再抄一份必然漂移
 * （v36 穿越五规则同族收窄的教训：语义参数面必须单点定义 + 消费侧派生）。
 *
 * rm 的递归/强制选项解析（短簇 -rf/-Rf/-fr、长选项 --recursive/--force 任意
 * 次序与混合）由 @evoclaw/security 的 parseRmInvocations 单点完成，本文件只
 * 负责**目标**判定——避免选项等价集在多处正则里各自维护而漂移（2026-12-21
 * 审计 G2/T2：旧正则只认四种固定组合，`rm -r --force /` 等全部漏拦）。
 */
import { parseRmInvocations } from "@evoclaw/security";

export const SCHED_DANGEROUS_PATTERNS: RegExp[] = [
  // rm 的选项+目标判定见下方 isSchedulerRmBlocked（共享解析器，不在此重复正则）。
  /del\s+\/S\s+\/Q\s+C:\\/i, /rmdir\s+\/[sS]\s+\/[qQ]/i,
  /Remove-Item\s+[^|;]*(-Recurse|-Force)[^|;]*(-Recurse|-Force)/i,
  /\bpowershell\b.*\b(Stop-Process|Stop-Service|Set-ExecutionPolicy|Invoke-Expression|iex|Start-Process|Remove-Item)\b/i,
  /\b(Stop-Process|Stop-Service|Set-ExecutionPolicy|Invoke-Expression|iex)\b/i,
  /shutdown/, /reboot/, /format\s+[a-z]:/i, /dd\s+if=/, /mkfs/, /fdisk/,
  /:\(\)\s*\{/, /fork\s*bomb/, />\s*\/dev\/sda/, />\s*\/dev\/nvme/,
  /chmod\s+777\s+\//, /chown\s+-R\s+\//,
  // ★ 2026-12-20：`| /bin/bash` 与 `| bash` 等价，旧正则只认裸解释器名。
  //   允许解释器路径（/bin/sh、/usr/bin/python3 等），仍限定 sh|bash|python*。
  /\b(curl|wget)\b[^|&;]*\|\s*(?:\/[^\s|&;]*\/)?(?:sh|bash|python\d*)\b/i,
  /\b(curl|wget)\b[^|&;]*&&\s*(?:\/[^\s|&;]*\/)?(?:sh|bash|python\d*)\b/i,
  /\b(curl|wget)\b[^|&;]*>\s*\/[^\s|&;]+\s*&&\s*(sh|bash|python)/i,
  // ★ 2026-12-14：移除裸 `/\r|\n/` 与反引号裸语法拦截（真实事故：合法多行
  // `python3 -c` 被拦）。破坏性命令由上面的语义模式按内容判定，不按换行判罪。
];

/**
 * rm 递归强制删除判定（2026-12-21 审计 G2/T2 修复）。
 *
 * 选项解析复用 parseRmInvocations（短/长选项等价集单点真相）；目标判定沿用
 * 原表语义，逐条对齐：
 *  - 根路径（目标以 / 开头）：裸写递归即拦（原 `/rm\s+-r\s+\//` 前缀语义，
 *    长选项等价）；引号包裹的根：r 或 f 任一即拦（原引号根模式语义）。
 *  - 其余危险目标（$HOME/${HOME}/~/* /--no-preserve-root/. 开头）：r+f 组合才拦。
 * 未识别长选项（--verbose 等）视为目标起点，与原正则一致，不扩大拦截面。
 */
function isSchedulerRmBlocked(command: string): boolean {
  for (const inv of parseRmInvocations(command)) {
    // ★ 审计 2026-12-24：扫描全部操作数（此前只看首个，`rm -rf ./x /` 漏判）
    for (const raw of inv.targets) {
      const quoted = raw.startsWith('"') || raw.startsWith("'");
      const bare = raw.replace(/^["']|["']$/g, "");
      if (bare.startsWith("/")) {
        if (quoted ? inv.flags.recursive || inv.flags.force : inv.flags.recursive) return true;
      } else if (inv.flags.recursive && inv.flags.force && /^(\$HOME|\$\{HOME\}|~|\*|--no-preserve-root|\.)/.test(bare)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 命令是否命中危险黑名单（shell handler / create / update / monitorScript 共用口径）。
 *
 * 2026-12-14 修复：多行命令不再因「裸换行」被硬拦。
 * 事故：定时任务用 `python3 -c "...\n..."` 交付多行监控脚本，create 预检直接报
 * `matched dangerous pattern`；实际执行内容并无任何破坏性命令。
 * 同族缺陷已在 0d6da78 的 shell_exec 修复中定性（「裸语法」误杀合法多行脚本），
 * 但本表（历史遗留副本）未同步。shell_exec 侧现由 assessShellCommand() 按**实际执行
 * 语义**裁决，本表只保留真正的破坏性命令模式；换行由 /bin/sh 正常解释，不单独判罪。
 */
export function isSchedulerCommandBlocked(command: string | undefined | null): boolean {
  if (!command) return false;
  if (SCHED_DANGEROUS_PATTERNS.some((p) => p.test(command))) return true;
  return isSchedulerRmBlocked(command);
}
