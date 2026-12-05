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
 */

export const SCHED_DANGEROUS_PATTERNS: RegExp[] = [
  /rm\s+(-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\s+([.\/\*~]|\$HOME|--no-preserve-root)/i,
  /rm\s+(-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|-r\s+-f|-f\s+-r)\s+\/(\s|$)/i,
  /rm\s+-r\s+\//i, /rm\s+-rf\s+\//i, /rm\s+-rf\s+\~/i, /rm\s+-rf\s+\./i, /rm\s+-rf\s+\*/i,
  /del\s+\/S\s+\/Q\s+C:\\/i, /rmdir\s+\/[sS]\s+\/[qQ]/i,
  /Remove-Item\s+[^|;]*(-Recurse|-Force)[^|;]*(-Recurse|-Force)/i,
  /\bpowershell\b.*\b(Stop-Process|Stop-Service|Set-ExecutionPolicy|Invoke-Expression|iex|Start-Process|Remove-Item)\b/i,
  /\b(Stop-Process|Stop-Service|Set-ExecutionPolicy|Invoke-Expression|iex)\b/i,
  /shutdown/, /reboot/, /format\s+[a-z]:/i, /dd\s+if=/, /mkfs/, /fdisk/,
  /:\(\)\s*\{/, /fork\s*bomb/, />\s*\/dev\/sda/, />\s*\/dev\/nvme/,
  /chmod\s+777\s+\//, /chown\s+-R\s+\//,
  /\b(curl|wget)\b[^|&;]*\|\s*(sh|bash|python)/i,
  /\b(curl|wget)\b[^|&;]*&&\s*(sh|bash|python)/i,
  /\b(curl|wget)\b[^|&;]*>\s*\/[^\s|&;]+\s*&&\s*(sh|bash|python)/i,
  /`[^`]*`/, /\r|\n/,
];

/** 命令是否命中危险黑名单（shell handler / create / update / monitorScript 共用口径）。 */
export function isSchedulerCommandBlocked(command: string | undefined | null): boolean {
  if (!command) return false;
  return SCHED_DANGEROUS_PATTERNS.some((p) => p.test(command));
}
