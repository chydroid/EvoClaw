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
  // ★ 2026-12-20 审计修复：引号在 shell 里是语义无操作的（"rm -rf \"$HOME\"" 与
  //   `rm -rf $HOME` 等价），但旧正则要求目标紧跟裸 `$HOME`/`~/`，引号包裹即绕过。
  //   在**目标**前允许可选的成对引号。注意：不给裸 `/` 加引号豁免——`rm -rf "/"`
  //   已由下面的 `/rm\s+-rf\s+\//` 等模式覆盖，而放宽它会让 `echo "rm -rf /"`
  //   这类**只是打印文字**的普通命令被误拦（实测假阳性）。
  /rm\s+(-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\s+["']?(\$HOME|~|\*|--no-preserve-root)/i,
  /rm\s+(-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|-r\s+-f|-f\s+-r)\s+\/(\s|$)/i,
  /rm\s+-r\s+\//i, /rm\s+-rf\s+\//i, /rm\s+-rf\s+\~/i, /rm\s+-rf\s+\./i, /rm\s+-rf\s+\*/i,
  // ★ 2026-12-20：引号包裹的根路径 `rm -rf "/"` 必须拦（与裸写等价）。
  //   上一条 `rm\s+-rf\s+\//` 要求斜杠紧跟空格，引号包裹即绕过。
  //   只在 rm 标志之后匹配引号+斜杠，不放宽到任意位置——
  //   否则 `echo "rm -rf /"`（只是打印文字）会被误拦。
  /rm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+|--(?:recursive|force)\s+)+["']\/["']?/i,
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
  return SCHED_DANGEROUS_PATTERNS.some((p) => p.test(command));
}
