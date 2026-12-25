import type { AgentModelExecutor, DLQEntry, DLQRetryHandler } from "@evoclaw/agent";
import { DLQBatchRetry as DLQClass, getDurableTaskRunner } from "@evoclaw/agent";
import { getWorkspaceDir, type EventBus, type ServiceRegistry } from "@evoclaw/core";
import type { EmailClient } from "@evoclaw/email";
import type { ParsedEmail } from "@evoclaw/email";
import {
  evaluateMonitorChange,
  hasMonitorSource,
  parseNlSchedule,
  type MonitorState,
  type ScheduleManager,
  type ScheduledTask,
} from "@evoclaw/scheduler";
import type { PlaywrightBrowser } from "@evoclaw/infrastructure";
import type { ReportGenerator } from "@evoclaw/reporting";
import type { ReportData } from "@evoclaw/reporting";
import path from "path";
import {
  buildCronAgentPrompt,
  cronAllToolsRefused,
  cronEmptyResponseEvidence,
  cronFailureEvidence,
  isCronSilentRun,
} from "./cron-agent-verdict";
import { runMonitorSource } from "./cron-monitor-source";
import { isSchedulerCommandBlocked } from "./scheduler-shell-safety";
import { runScriptWithTreeKill } from "./scheduler-script-runner";
import { armCronInactivityWatchdog, cronInactivityFailureMessage, resolveCronInactivitySeconds } from "./scheduler-inactivity";

/**
 * 只在引号外剥掉 `data/workspace/` 前缀（WS-DUP）。
 *
 * 引号内的字符串是数据（printf 的字面量、grep 的模式、python -c 的源码），
 * 剥掉会静默改变语义；引号外的路径参数才是要折叠的 workspace 别名。
 */
export function stripWorkspacePrefixOutsideQuotes(command: string): string {
  let quote: "'" | '"' | "`" | null = null;
  let out = "";
  let i = 0;
  const prefix = /data[\\/]workspace[\\/]/iy;
  while (i < command.length) {
    const ch = command[i];
    if (quote) {
      out += ch;
      if (ch === quote && command[i - 1] !== "\\") quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    prefix.lastIndex = i;
    const m = prefix.exec(command);
    if (m && (i === 0 || !/[\w/.]/.test(command[i - 1]))) {
      // 剥前缀，但保留整 token 的其余部分（循环继续处理下一个字符）。
      i += m[0].length;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Scheduler 复合工具 — 原 scheduler_create/list/update/delete/execute/history 六个工具
 * 与 dlq_retry_batch（从 vision-batch-tools.ts 搬来）合并为一个 scheduler 工具，
 * 通过 action 参数选择具体操作。
 */
export function registerSchedulerTools(
  executor: AgentModelExecutor,
  scheduleManager: ScheduleManager,
  emailClient: EmailClient,
  eventBus: EventBus,
  reportGenerator: ReportGenerator,
  playwrightBrowser: PlaywrightBrowser,
  registry: ServiceRegistry,
  /** dlq_retry_batch（现 retry_dlq action）调用的重试处理器（可选；未提供时工具返回错误） */
  dlqHandler?: DLQRetryHandler
): void {
  const sched = scheduleManager;

  // 防止 eventBus.publish 的 Promise rejection 成为 unhandled rejection
  const publish = (eventType: string, data: unknown): void => {
    eventBus.publish(eventType, data, "scheduler").catch((err) => {
      process.stderr.write(`[scheduler-tools] publish ${eventType} failed: ${err}\n`);
    });
  };

  sched.registerHandler("email_check", async (task: ScheduledTask) => {
    const config = task.handlerConfig as { accountId?: string; rawEmails?: string[] };
    if (config.rawEmails && Array.isArray(config.rawEmails)) {
      const parsed: ParsedEmail[] = [];
      for (const raw of config.rawEmails) {
        try {
          parsed.push(await emailClient.parseRawEmail(raw));
        } catch (parseErr) {
          console.warn(`[Email] Failed to parse email: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`);
        }
      }
      const analysis = emailClient.analyzeEmails(parsed);
      publish("scheduler.email_checked", { taskId: task.id, analysis });
    }
  });

  sched.registerHandler("report_generate", async (task: ScheduledTask) => {
    const config = task.handlerConfig as { templateName?: string; reportData?: ReportData; outputPath?: string };
    if (config.reportData) {
      try {
        const result = reportGenerator.generateReport(config.reportData, {
          templateName: config.templateName || "default-report",
          outputPath: config.outputPath,
        });
        publish("scheduler.report_generated", { taskId: task.id, outputPath: config.outputPath, length: result.length });
      } catch (err) {
        publish("scheduler.report_error", { taskId: task.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
  });

  sched.registerHandler("system_cleanup", async (task: ScheduledTask) => {
    publish("scheduler.cleanup_run", { taskId: task.id });
  });

  // SSRF 校验：安全服务未注册时 fail-closed（拒绝请求），防止内网地址绕过
  async function validateUrlSsrf(url: string): Promise<{ ok: boolean; error?: string }> {
    const ssrfProtection = registry.resolveService<import("@evoclaw/security").SSRFProtection>("ssrfProtection");
    if (!ssrfProtection) {
      return { ok: false, error: "SSRF protection service unavailable" };
    }
    const result = await ssrfProtection.checkURL(url);
    if (!result.allowed) {
      return { ok: false, error: `URL blocked by security policy: ${result.reason}` };
    }
    return { ok: true };
  }

  sched.registerHandler("browser_action", async (task: ScheduledTask) => {
    const config = task.handlerConfig as { action?: string; url?: string };
    if (config.action === "screenshot" && config.url) {
      const ssrfCheck = await validateUrlSsrf(config.url);
      if (!ssrfCheck.ok) {
        publish("scheduler.browser_error", { taskId: task.id, error: ssrfCheck.error, url: config.url });
        return;
      }
      await playwrightBrowser.navigate(config.url);
      const buf = await playwrightBrowser.screenshot({ fullPage: true, type: "png" });
      publish("scheduler.browser_screenshot", {
        taskId: task.id, url: config.url, size: buf.length,
      });
    }
  });

  // ★ 治本（hermes 对齐 p2 遗留）：prompt 型定时任务执行器——此前 custom handler
  //   只 publish 事件、全仓无消费者，「定时跑一个 prompt/开发任务」类意图落不了地。
  //   起一个独立 agent 会话执行（session 名带任务 id+时间戳，天然「新建会话」），
  //   结果截断落台账 + publish（用户可经 /api/sessions、durable 端点追溯）。
  /**
   * durable 交接后的终态等待（hermes `_wait_for_external_cron_worker_body`：worker 在
   * 自己提交终态行之后退出，waiter 等的是**台账终态**而非进程退出）。
   *
   * - paused → 后台续跑中（DurableTaskRunner 会自行续跑），继续等。
   * - completed → 成功，带上最终回复。
   * - failed / cancelled → 失败（cancelled 不是成功，cron 台账不能记绿）。
   * - 台账里查不到（id 不匹配）→ 1 秒宽限后再查一次，仍查不到按失败处理（fail-closed）。
   * - 上限 = 不活跃上限 × 12（hermes claim TTL 同比例余量），超时按失败处理。
   */
  const awaitDurableTaskOutcome = async (durableTaskId: string): Promise<{ failed: boolean; reply?: string; error?: string }> => {
    const runner = getDurableTaskRunner();
    const deadline = Date.now() + Math.max(resolveCronInactivitySeconds(undefined), 60) * 12 * 1000;
    let missingSince: number | undefined;
    while (Date.now() < deadline) {
      const dt = runner.get(durableTaskId);
      if (!dt) {
        missingSince ??= Date.now();
        if (Date.now() - missingSince > 1000) {
          return { failed: true, error: `durable task ${durableTaskId} not found in durable ledger (handoff without record)` };
        }
      } else if (dt.status === "completed") {
        return { failed: false, reply: String(dt.finalReply ?? "") };
      } else if (dt.status === "failed") {
        return { failed: true, error: `background continuation failed: ${dt.error ?? "unknown error"}` };
      } else if (dt.status === "cancelled") {
        return { failed: true, error: "background continuation was cancelled before completion" };
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 1000);
        t.unref?.();
      });
    }
    return { failed: true, error: `background continuation did not reach a terminal state within the ledger wait (task ${durableTaskId})` };
  };

  const runPromptTask = async (task: ScheduledTask): Promise<unknown> => {
    const config = task.handlerConfig as { prompt?: string; model?: string; provider?: string; noAgent?: boolean; inactivitySeconds?: number };
    const prompt = typeof config.prompt === "string" ? config.prompt.trim() : "";
    if (!prompt || config.noAgent === true) {
      // 无 prompt / noAgent：维持旧事件行为（存量任务零变化）
      publish("scheduler.custom_task", {
        taskId: task.id, name: task.name, config: task.handlerConfig,
      });
      return;
    }
    const runSessionId = `sched-${task.id}-${Date.now()}`;

    // ── R20A（hermes cron/monitor.py `_apply_monitor_gate` 同判）：monitor hash 抑制门。
    // 带 monitorScript/monitorUrl 源的任务：源先跑（**先于一切 agent 机制**），
    // 精确字节 SHA-256 与上次触发 agent 的 tick 比对：
    //   - 不变 → 抑制 agent run（silent no_change 台账，零 LLM 成本；ScheduleManager
    //     既有 silent 透传 + 学习闭环跳过静默 tick 直接复用，零调度器改动）
    //   - 变了 / 首跑 → context block（bounded diff + 新输出）注入 prompt，hash+快照
    //     已在 agent 跑之前持久化（检测时刻即状态边界）
    //   - 源失败 → [CRON_FAILURE] 抛出判 failed（hermes：source failure is an
    //     ERROR, never a change——hash 绝不动；前缀保证 isTransientRunError 不 arm 阶梯）
    let monitorContextBlock: string | undefined;
    if (hasMonitorSource(task.handlerConfig)) {
      const source = await runMonitorSource(task.id, task.handlerConfig as { monitorScript?: string; monitorUrl?: string }, registry);
      if (!source.ok) {
        publish("scheduler.monitor_source_failed", { taskId: task.id, error: source.error });
        throw new Error(`[CRON_FAILURE] Monitor source failed: ${source.error}`);
      }
      const monitorOutput = source.output ?? "";
      const outcome = evaluateMonitorChange({
        output: monitorOutput,
        view: task,
        readSnapshot: () => sched.readMonitorSnapshot(task.id),
        // ★ R41（hermes 91494cd91d）：截断时指名全文快照路径（本轮 tick 已写盘）。
        snapshotPath: sched.getMonitorSnapshotPath(task.id),
        persistState: (state: MonitorState) => {
          // hermes 状态纪律：hash + 快照在 agent 跑**之前**落盘
          sched.writeMonitorSnapshot(task.id, monitorOutput);
          sched.setTaskMonitorState(task.id, state);
        },
      });
      if (!outcome.changed) {
        publish("scheduler.monitor_no_change", { taskId: task.id });
        return { reply: "[SILENT] monitor no_change: output unchanged since last agent-triggering run", silent: true };
      }
      monitorContextBlock = outcome.contextBlock;
      publish("scheduler.monitor_changed", { taskId: task.id, firstRun: outcome.firstRun });
    }

    let result: { reply: string; durableTaskId?: string; toolCallsAttempted?: number; toolCallsRefused?: number; toolCallsRefusedNames?: string[] };
    // ★ R42（hermes cron/scheduler_liveness.py）：不活跃看门狗。旧实现 chat() 无时间
    //   上界——provider 流式调用无声卡死时这次 run 永久在飞，后续 tick 全部跳过该任务。
    //   onProgress 续命；静默超过 inactivitySeconds（任务级 > EVOCLAW_CRON_TIMEOUT >
    //   600s；0 = 不限）→ abortSession 硬中断 + [CRON_FAILURE] 终局失败。
    const inactivityLimit = resolveCronInactivitySeconds(config.inactivitySeconds);
    const inactivity = armCronInactivityWatchdog({
      taskName: task.name,
      limitSeconds: inactivityLimit,
      onTrip: () => {
        const execWithAbort = executor as unknown as { abortSession?: (sid: string) => boolean };
        execWithAbort.abortSession?.(runSessionId);
      },
    });
    try {
      // R19C：注入 cron 判定指令（递归门禁/失败标记/静默 token，字节稳定不破坏缓存）
      // R20A：monitor 变化/首跑时 context block 前置（与用户 prompt 分界，hermes
      // runtime_data_prompt 语义——不进 extra_prompt 的 prompt scanner 边界）
      const agentPrompt = monitorContextBlock
        ? `${monitorContextBlock}\n\n${buildCronAgentPrompt(prompt)}`
        : buildCronAgentPrompt(prompt);
      result = await executor.chat(agentPrompt, {
        sessionId: runSessionId,
        agentId: "default",
        channel: "scheduler",
      }, () => { inactivity.touch(); });
    } catch (err) {
      if (inactivity.tripped()) {
        // 看门狗已中断：如实报不活跃超时（hermes raise_inactivity_timeout 同文案语义），
        // 不把中断噪音当根因。
        publish("scheduler.agent_prompt_result", { taskId: task.id, sessionId: runSessionId, failed: true, inactivityTimeout: inactivityLimit });
        throw new Error(cronInactivityFailureMessage(task.name, inactivityLimit));
      }
      // 失败必须抛出——ScheduleManager 的 retry/失败台账/failed 事件才能记账
      publish("scheduler.agent_prompt_result", {
        taskId: task.id, sessionId: runSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      inactivity.disarm();
    }
    if (inactivity.tripped()) {
      // abort 不保证 reject（部分 provider 不响应 abort，chat 会「正常」返回），
      // 此时结果不可信 → 同样判终局失败。
      publish("scheduler.agent_prompt_result", { taskId: task.id, sessionId: runSessionId, failed: true, inactivityTimeout: inactivityLimit });
      throw new Error(cronInactivityFailureMessage(task.name, inactivityLimit));
    }
    const reply = String(result.reply ?? "").slice(0, 2000);
    // R19C：[CRON_FAILURE] 判定——agent 明示失败时不得走成功路径（假成功会
    // 让失败阶梯/DLQ/学习闭环全失效，与 v39「自述未完成却标 completed」同类）。
    // 抛出后 ScheduleManager 记 task_failed + 失败阶梯；消息前缀保证
    // isTransientRunError 不误判为网络瞬态（不 arm 5/15/30min 阶梯）。
    const failureEvidence = cronFailureEvidence(reply);
    const silent = isCronSilentRun(reply);
    publish("scheduler.agent_prompt_result", {
      taskId: task.id, sessionId: runSessionId, reply,
      durableTaskId: result.durableTaskId, silent,
      ...(result.toolCallsAttempted !== undefined ? {
        toolCallsAttempted: result.toolCallsAttempted,
        toolCallsRefused: result.toolCallsRefused,
      } : {}),
    });
    if (failureEvidence !== null) {
      publish("scheduler.agent_prompt_result", {
        taskId: task.id, sessionId: runSessionId, failed: true, evidence: failureEvidence,
      });
      throw new Error(`[CRON_FAILURE] ${failureEvidence}`);
    }
    // R20D（hermes fail_empty_response）：成功但回复空白 = 软失败（模型错误/超时/
    // 配置问题）——不得记 completed（空转假成功同 R19C 族）。空白且有全拒台账时
    // 也让位给 refused 判定（refused 文案更具体）：先查 refused，再查空白。
    const refusedEvidence = cronAllToolsRefused(result, reply);
    if (refusedEvidence !== null) {
      publish("scheduler.agent_prompt_result", {
        taskId: task.id, sessionId: runSessionId, failed: true, refused: true, evidence: refusedEvidence,
      });
      throw new Error(`[CRON_FAILURE] ${refusedEvidence}`);
    }
    const emptyEvidence = cronEmptyResponseEvidence(reply);
    if (emptyEvidence !== null) {
      publish("scheduler.agent_prompt_result", {
        taskId: task.id, sessionId: runSessionId, failed: true, empty: true, evidence: emptyEvidence,
      });
      throw new Error(`[CRON_FAILURE] ${emptyEvidence}`);
    }
    if (result.durableTaskId) {
      // ★ R42（hermes `_wait_for_external_cron_worker_body`）：durable 交接不等于运行
      //   成功。旧实现把 durableTaskId 原样返回 → ScheduleManager 记 success:true，
      //   而后台任务可能随后 failed（或自述未完成），cron 台账却已绿；tick 也在后台
      //   任务还在跑时就结束，下一个 tick 可与它并发。hermes 的契约是「后台执行，
      //   前台等台账终态再返回」——这里按 durable 台账轮询到终态，再如实回报。
      const durableReply = await awaitDurableTaskOutcome(result.durableTaskId);
      if (durableReply.failed) {
        publish("scheduler.agent_prompt_result", {
          taskId: task.id, sessionId: runSessionId, durableTaskId: result.durableTaskId, failed: true,
          evidence: durableReply.error,
        });
        throw new Error(`[CRON_FAILURE] ${durableReply.error}`);
      }
      // 后台续跑：会话转入 durable runner，终态经 /api/durable-tasks 可查
      return { durableTaskId: result.durableTaskId, reply: durableReply.reply };
    }
    // R19C：silent 透传到 task_completed 事件（学习闭环据此跳过静默 tick）。
    // 只在判定为真时带标记——正常回复保持旧返回形态（零字段漂移）。
    return silent ? { reply, silent: true } : { reply };
  };

  sched.registerHandler("custom", async (task: ScheduledTask) => runPromptTask(task));

  // ★ 治本：agent_prompt = 定时起 agent 会话执行 prompt（「20 秒后新建会话跑个开发任务」
  //   的正路；等价 hermes blueprint no_agent=false 语义）。与 custom 共用执行器，
  //   独立 handlerType 供工具面指名（语义更明确，不再挤在 custom 里靠 prompt 有无分流）。
  sched.registerHandler("agent_prompt", async (task: ScheduledTask) => {
    const config = task.handlerConfig as { prompt?: string };
    if (typeof config.prompt !== "string" || !config.prompt.trim()) {
      throw new Error(`agent_prompt 任务缺 handlerConfig.prompt（task "${task.name}"）`);
    }
    return runPromptTask(task);
  });

  // shell handler：执行 shell 命令（带超时和危险命令拦截）
  // 安全：危险命令黑名单单点真相在 ./scheduler-shell-safety（F1 反双份表）：
  // shell handler 执行拦截 + create/update 预检 + R20A monitorScript 共用同一张表

  sched.registerHandler("shell", async (task: ScheduledTask) => {
    const config = task.handlerConfig as { command?: string; cwd?: string; timeout?: number };
    if (!config.command) {
      publish("scheduler.shell_error", { taskId: task.id, error: "No command specified" });
      throw new Error("No command specified");
    }
    // 安全：危险命令过滤，防止定时任务执行破坏性命令
    if (isSchedulerCommandBlocked(config.command)) {
      publish("scheduler.shell_error", {
        taskId: task.id, error: "Command blocked by safety filter: matched dangerous pattern",
      });
      throw new Error("Command blocked by safety filter: matched dangerous pattern");
    }
    // 安全：cwd 默认为 workspace 目录且必须校验 cwd 在 workspace 内，防止路径逃逸
    // 与 shell_exec（shell-media-tools）对齐：通过 @evoclaw/core/workspace-path 单点
    // 解析 —— EvoClaw_WORKSPACE env / POST /api/workspace runtime override 优先
    // 用 getWorkspaceDir()，避免从仓库外启动/不同 cwd 运行时 split brain。
    const workspaceDir = getWorkspaceDir();
    const cwd = config.cwd ? path.resolve(config.cwd) : workspaceDir;
    // 校验 cwd 必须在 workspace 内
    if (cwd !== workspaceDir && !cwd.startsWith(workspaceDir + path.sep)) {
      publish("scheduler.shell_error", { taskId: task.id, error: "cwd must be within workspace" });
      throw new Error("cwd must be within workspace");
    }
    // ★ 2026-12-22 审计修复：`Math.max("abc", 1000)`/`Math.min(NaN, 300000)`
    // 均为 NaN，NaN 原样传给 execFile 的 timeout 同步抛 ERR_OUT_OF_RANGE，
    // 钳制承诺的 [1s,5min] 对非数字/NaN 值完全不生效。先校验有限正数，
    // 非法值回落 60000（与 delayMs/repeatCount 校验口径一致）。
    // ★ R42（hermes cron/scheduler_script.py `_get_script_timeout`）：上限从 5 分钟
    //   放宽到 1 小时——真实定时任务（备份、构建、数据同步）经常超过 5 分钟，旧上限
    //   把它们一律腰斩成「超时失败」。下限/默认值不变。
    const timeoutRaw = Number(config.timeout);
    const timeout = Number.isFinite(timeoutRaw) && timeoutRaw > 0
      ? Math.min(Math.max(timeoutRaw, 1000), 3_600_000) // 1s~1h
      : 60000;
    // SCHED-WSDUP 修复（2026-10-17 eval10-t06）：shell handler 的 cwd 是
    // data/workspace 本身，但任务命令常写成 "date +%s > data/workspace/x"
    // （相对项目根的输出风格）→ 重定向落到嵌套的 data/workspace/data/
    // workspace/… 目录树，scheduler_execute 报 success=true 但文件不在
    // 期望位置，与 shell_exec 的 WS-DUP 前缀剥除对齐：cwd 即 workspace 时
    // 先剥掉 "data/workspace/" 前缀。
    let command = config.command;
    // ★ 2026-12-20 审计修复：旧实现把整条命令当纯文本用正则替换，连引号里的
    //   字符串字面量也改——实测 `printf "data/workspace/x"` 被改成 `printf "x"`，
    //   `grep -r "data/workspace/" .` 被改成 `grep -r "" .`（匹配所有行）。
    //   改为 quote-aware：只在**未被引号包围**的 token 里剥前缀（重定向/路径参数
    //   通常不引号；带引号的字面量是数据，绝不改）。
    if (cwd === workspaceDir && path.basename(workspaceDir).toLowerCase() === "workspace") {
      const stripped = stripWorkspacePrefixOutsideQuotes(command);
      if (stripped !== command) {
        process.stdout.write(`[scheduler] Stripped workspace-relative prefix in task "${task.name}": ${command}\n`);
        command = stripped;
      }
    }
    try {
      // ★ R42（hermes `_terminate_cron_script_tree`）：改为 detached spawn + 进程树击杀。
      //   旧 execFile 超时只杀顶层 sh，孙进程（后台 `&`、node 子进程、setsid 逃逸者）
      //   全部遗留成孤儿，每次超时累加一批 → 后续 tick 锁竞争再失败。
      const outcome = await runScriptWithTreeKill(command, { cwd, timeoutMs: timeout });
      const stdout = outcome.stdout;
      const stderr = outcome.stderr;
      const timedOut = outcome.timedOut;
      const failed = !timedOut && !outcome.exitedZero;
      const error = outcome.error;
      publish(timedOut ? "scheduler.shell_timeout" : failed ? "scheduler.shell_error" : "scheduler.shell_completed", {
        taskId: task.id, stdout: stdout.slice(0, 4096), stderr: stderr.slice(0, 1024), timedOut,
        ...(failed ? { error: error ?? "Shell command failed" } : {}),
      });
      if (failed) {
        // shell 命令的失败是确定性结果（非零退出/信号），重复跑可能重复副作用；
        // 用 [CRON_FAILURE] 让 schedule-manager 直接记终局失败，不进入阶梯重试。
        throw new Error(`[CRON_FAILURE] ${error ?? "Shell command failed"}: ${stderr.slice(0, 1024)}`);
      }
      if (timedOut) {
        // 超时同样不能记 success；已执行的副作用可能不完整，禁止盲目重试。
        throw new Error(`[CRON_FAILURE] Shell command timed out after ${timeout}ms: ${stderr.slice(0, 1024)}`);
      }
      // 成功也要返回结构化结果，避免 ScheduleManager 只记 success 却没有可审计 output。
      return { success: true, stdout, stderr, cwd, command };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // [CRON_FAILURE] 已由上方构造并 publish 过，避免重复事件。
      if (message.startsWith("[CRON_FAILURE]")) throw err;
      publish("scheduler.shell_error", {
        taskId: task.id, error: message,
      });
      throw new Error(`[CRON_FAILURE] ${message}`);
    }
  });

  // ── scheduler 复合工具 ─────────────────────────────────────
  // 以下 7 个 handler 为原工具 handler 原样抽出，逻辑逐字保留

  /** 原 scheduler_create */
  const handleSchedulerCreate = async (params: Record<string, unknown>) => {
    const name = String(params.name || "");
    let cronExpression = String(params.cronExpression || "");
    let runAt = params.runAt !== undefined && params.runAt !== "" ? String(params.runAt) : undefined;
    // ★ 相对延迟原语（「20 秒后」正路）：delayMs/inMs 二选一，服务端算出 runAt，
    //   模型不必手算 ISO 时间戳（此前会算错/用周期任务凑）。给了 delay 即一次性。
    const delayRaw = params.delayMs !== undefined ? params.delayMs : params.inMs;
    let delayMs: number | undefined;
    if (delayRaw !== undefined && delayRaw !== "") {
      delayMs = Number(delayRaw);
      if (!Number.isFinite(delayMs) || delayMs < 0) {
        return { success: false, error: `delayMs/inMs 需为非负毫秒数（「20 秒后」= 20000），收到 ${String(delayRaw)}` };
      }
    }
    // ★ R25（对标 hermes parse_schedule 服务端解析）：自然语言 schedule 串原样传入，
    //   服务端解析成 cron/一次性 runAt/延迟——模型**不要**手算 ISO 时间戳或 cron 表达式。
    //   支持的形态见 parseNlSchedule 头注释（EN 五形 + CJK 追加形态）。
    //   显式给定的 cronExpression/runAt/delayMs 优先于 schedule（用户/模型已定好的原语）。
    let schedule: string | undefined;
    if (params.schedule !== undefined && params.schedule !== "") {
      schedule = String(params.schedule);
    }
    // R25：repeatCount（hermes repeat）——周期任务最大调度运行次数，到点自动停用；
    // 缺省 = 不限（forever）。一次性任务忽略该参数。
    let repeatCount: number | undefined;
    if (params.repeatCount !== undefined && params.repeatCount !== "") {
      repeatCount = Number(params.repeatCount);
      if (!Number.isInteger(repeatCount) || repeatCount < 1) {
        return { success: false, error: `repeatCount 需为正整数（「只跑 5 次」= 5；缺省 = 不限），收到 ${String(params.repeatCount)}` };
      }
    }
    const description = String(params.description || "");
    const handlerType = (String(params.handlerType || "custom")) as ScheduledTask["handlerType"];
    let handlerConfig: Record<string, unknown> = {};
    try {
      handlerConfig = JSON.parse(String(params.handlerConfig || "{}"));
    } catch {
      return { success: false, error: "Invalid handlerConfig JSON" };
    }
    // ③：可选可靠性旋钮（缺省 = 全局缺省行为，不改变存量任务）
    const catchUp = params.catchUp === true || params.catchUp === false ? (params.catchUp as boolean) : undefined;
    const graceMinutes =
      params.graceMinutes !== undefined && params.graceMinutes !== ""
        ? (() => {
            const n = Number(params.graceMinutes);
            return Number.isFinite(n) ? n : undefined;
          })()
        : undefined;
    if (!name) {
      return { success: false, error: "scheduler create 缺少必填参数：name" };
    }
    // ★ R25（对标 hermes parse_schedule）：自然语言 schedule 服务端解析。
    // 模型传原话（「每周一上午9点」「in 30m」「30分钟后」「明天上午9点半」「0 9 * * *」），
    // 服务端落回既有原语：周期 → cronExpression；一次性延迟 → delayMs；
    // 一次性定点 → runAt。显式原语（cronExpression/runAt/delayMs）优先，schedule 补位。
    const hasExplicitPrimitives = cronExpression !== "" || runAt !== undefined || delayMs !== undefined;
    if (schedule !== undefined && !hasExplicitPrimitives) {
      const parsed = parseNlSchedule(schedule, Date.now());
      if (parsed.ok) {
        const p = parsed.parsed;
        if (p.kind === "cron" || p.kind === "interval") {
          cronExpression = p.cronExpression;
        } else if (p.kind === "once") {
          delayMs = p.delayMs;
        } else {
          runAt = p.runAtIso;
        }
      } else {
        return { success: false, error: `schedule 解析失败：${parsed.error}。请原样传自然语言 schedule，或服务端直给 cronExpression/runAt/delayMs。` };
      }
    }
    // ★ 相对延迟原语：delayMs/inMs → 服务端算出 runAt（模型不必手算 ISO 时间戳）。
    // 给了 delay 即一次性，优先于 runAt/cronExpression。
    const effectiveRunAt: string | undefined =
      delayMs !== undefined
        ? new Date(Date.now() + delayMs).toISOString()
        : runAt;
    // ★ 治本：一次性任务原语——给了 runAt 或 delayMs 即可省略 cronExpression，
    //   到点触发一次后自动停用；「20 秒后做 X」不再被硬凑成周期任务 + sleep。
    if (!effectiveRunAt && !cronExpression) {
      // ★ R17（v40-t5 实证）：缺参错误必须说清**缺哪个**——模型此前拿到
      // 「name and cronExpression are required」后盲猜补全，浪费一轮。
      const missing = "cronExpression";
      const example = ` 例：schedule="每周一上午9点"（自然语言原样传入，服务端解析）；或 cronExpression="*/5 * * * *"（每 5 分钟）；一次性/相对延迟用 delayMs（「20 秒后」= 20000）或 runAt（ISO 时间戳）。handlerConfig 是 JSON **字符串**，不是对象。`;
      return { success: false, error: `scheduler create 缺少必填参数：${missing}。${example}` };
    }
    // 安全：shell 类型任务需审批告警并阻止明显危险命令（registerSchedulerTools 无 permissionManager，故仅告警+黑名单拦截）
    if (handlerType === "shell") {
      const command = typeof handlerConfig.command === "string" ? handlerConfig.command : "";
      if (command && isSchedulerCommandBlocked(command)) {
        return { success: false, error: "Command blocked by safety filter: matched dangerous pattern" };
      }
      process.stderr.write(`[scheduler_create] WARNING: creating shell scheduled task "${name}" — ensure command is trusted\n`);
      publish("scheduler.shell_task_created", { name, command });
    }
    // R20A：monitorScript 源与 shell handler 同容器黑名单（任意 handlerType 声明了
    // monitorScript 都预检；shell 型的 command 上面已检，这里只补源命令）
    const monitorScript = typeof handlerConfig.monitorScript === "string" ? handlerConfig.monitorScript : "";
    if (monitorScript && isSchedulerCommandBlocked(monitorScript)) {
      return { success: false, error: "monitorScript blocked by safety filter: matched dangerous pattern" };
    }
    const timezone = typeof params.timezone === "string" && params.timezone.trim() ? params.timezone.trim() : undefined;
    try {
      const task = sched.createTask({
        name,
        ...(effectiveRunAt ? { runAt: effectiveRunAt } : { cronExpression }),
        description, handlerType, handlerConfig,
        ...(timezone !== undefined ? { timezone } : {}),
        ...(catchUp !== undefined ? { catchUp } : {}),
        ...(graceMinutes !== undefined ? { graceMinutes } : {}),
        // R25（对标 hermes repeat）：周期任务最大调度运行次数，到点自动停用；缺省 = 不限
        ...(repeatCount !== undefined ? { repeatCount } : {}),
      });
      return {
        success: true, taskId: task.id, name: task.name, nextRun: task.nextRun,
        ...(effectiveRunAt ? { runAt: task.runAt, oneShot: true } : {}),
        ...(repeatCount !== undefined && !effectiveRunAt ? { repeatCount } : {}),
      };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  /** 原 scheduler_list */
  const handleSchedulerList = async () => {
    const tasks = sched.listTasks();
    const stats = sched.getStats();
    return {
      success: true,
      tasks: tasks.map((t) => ({
        id: t.id, name: t.name, cronExpression: t.cronExpression,
        enabled: t.enabled, handlerType: t.handlerType, runCount: t.runCount,
        errorCount: t.errorCount, lastRun: t.lastRun, nextRun: t.nextRun,
      })),
      stats,
    };
  };

  /** 原 scheduler_update */
  const handleSchedulerUpdate = async (params: Record<string, unknown>) => {
    const taskId = String(params.taskId || "");
    const updates: Record<string, unknown> = {};
    if (params.enabled !== undefined) {
      updates.enabled = String(params.enabled) === "true";
    }
    if (params.cronExpression) {
      updates.cronExpression = String(params.cronExpression);
    }
    if (params.runAt !== undefined && params.runAt !== "") {
      updates.runAt = String(params.runAt);
    }
    // ★ R28（对标 hermes cronjob_tools.py update 分支）：update 同样接受自然语言
    //   schedule。旧实现 schema 暴露了 schedule 却只在 create 解析，模型按语义传
    //   「改成每周三上午9点」→ 返回 success 但实际排程没变，静默错排。
    //   与 create 同源解析，显式原语（cronExpression/runAt）优先；解析失败 fail-closed。
    const scheduleRaw = params.schedule;
    if (scheduleRaw !== undefined && scheduleRaw !== "" && !updates.cronExpression && !updates.runAt) {
      const parsed = parseNlSchedule(String(scheduleRaw), Date.now());
      if (!parsed.ok) {
        return { success: false, error: `schedule 解析失败：${parsed.error}。请原样传自然语言 schedule，或服务端直给 cronExpression/runAt。` };
      }
      const p = parsed.parsed;
      if (p.kind === "cron" || p.kind === "interval") {
        updates.cronExpression = p.cronExpression;
      } else if (p.kind === "once") {
        updates.runAt = new Date(Date.now() + p.delayMs).toISOString();
      } else {
        updates.runAt = p.runAtIso;
      }
    }
    // R25（对标 hermes repeat）：repeatCount 更新门——改动即重置计数（重新排程语义）；
    // 一次性任务（runAt）天然一次，忽略该参数
    if (params.repeatCount !== undefined && params.repeatCount !== "") {
      const rc = Number(params.repeatCount);
      if (!Number.isInteger(rc) || rc < 1) {
        return { success: false, error: `repeatCount 需为正整数（「只跑 5 次」= 5；缺省 = 不限），收到 ${String(params.repeatCount)}` };
      }
      updates.repeatCount = rc;
    }
    // ③：可靠性旋钮（可选；缺省不动任务现值）
    if (params.catchUp === true || params.catchUp === false) {
      updates.catchUp = params.catchUp;
    }
    if (params.graceMinutes !== undefined && params.graceMinutes !== "") {
      const n = Number(params.graceMinutes);
      if (Number.isFinite(n)) updates.graceMinutes = n;
    }
    if (typeof params.timezone === "string" && params.timezone.trim()) {
      updates.timezone = params.timezone.trim();
    }
    if (params.handlerConfig) {
      try {
        updates.handlerConfig = JSON.parse(String(params.handlerConfig));
      } catch {
        return { success: false, error: "Invalid handlerConfig JSON" };
      }
      // 安全：shell 任务更新 handlerConfig 时重新检查危险命令（与 scheduler_create 一致）
      const existingTask = sched.getTask(taskId);
      if (existingTask?.handlerType === "shell") {
        const newConfig = updates.handlerConfig as Record<string, unknown>;
        const command = typeof newConfig.command === "string" ? newConfig.command : "";
        if (command && isSchedulerCommandBlocked(command)) {
          return { success: false, error: "Command blocked by safety filter: matched dangerous pattern" };
        }
      }
      // R20A：monitorScript 源更新时同黑名单预检（与 create 一致）
      const newMonitorScript = typeof (updates.handlerConfig as Record<string, unknown> | undefined)?.monitorScript === "string"
        ? ((updates.handlerConfig as Record<string, unknown>).monitorScript as string)
        : "";
      if (newMonitorScript && isSchedulerCommandBlocked(newMonitorScript)) {
        return { success: false, error: "monitorScript blocked by safety filter: matched dangerous pattern" };
      }
    }
    try {
      const updated = sched.updateTask(taskId, updates as Parameters<typeof sched.updateTask>[1]);
      if (!updated) {
        return { success: false, error: `Task not found: ${taskId}` };
      }
      return { success: true, task: updated };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  /** 原 scheduler_delete */
  const handleSchedulerDelete = async (params: Record<string, unknown>) => {
    const taskId = String(params.taskId || "").trim();
    if (!taskId) return { success: false, error: "taskId is required" };
    const removed = sched.deleteTask(taskId);
    // 明确区分"任务不存在"与"删除成功"，避免模型把 false 当成成功或误判
    return removed
      ? { success: true, taskId }
      : { success: false, taskId, error: `Task not found: ${taskId}` };
  };

  /** 原 scheduler_execute */
  const handleSchedulerExecute = async (params: Record<string, unknown>) => {
    const taskId = String(params.taskId || "");
    try {
      const result = await sched.executeTask(taskId);
      return result;
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  /** A5（hermes cronjob action=cancel）：取消指定任务当前在飞的一次执行 */
  const handleSchedulerCancel = async (params: Record<string, unknown>) => {
    const taskId = String(params.taskId || "").trim();
    if (!taskId) return { success: false, error: "taskId is required (action=cancel)" };
    const reason = String(params.reason || "operator request").slice(0, 500);
    const ok = sched.cancelRunningTask(taskId, reason);
    return ok
      ? { success: true, taskId, cancelled: true, note: "Cancellation requested; the run will stop at its next checkpoint. Schedule and nextRun are untouched." }
      : { success: true, taskId, cancelled: false, note: "No running execution for this task (idempotent no-op)." };
  };

  /** 原 scheduler_history */
  const handleSchedulerHistory = async (params: Record<string, unknown>) => {
    const taskId = String(params.taskId || "");
    const limit = Math.max(1, Math.min(parseInt(String(params.limit ?? "20"), 10) || 20, 100));
    const history = sched.getRunHistory(taskId || undefined, limit);
    return { success: true, history, count: history.length };
  };

  /** Cron 运行间学习：召回指定 job 的最近 N 次运行结果 */
  const handleSchedulerRecallRuns = async (params: Record<string, unknown>) => {
    const jobId = String(params.taskId || "");
    if (!jobId) return { success: false, error: "taskId is required (action=recall_runs)" };
    const limit = Math.max(1, Math.min(parseInt(String(params.limit ?? "3"), 10) || 3, 20));
    const memoryHub = registry.resolveService("memoryHub") as { recallCronRuns?: (jobId: string, limit: number) => Promise<string[]> } | null;
    if (!memoryHub?.recallCronRuns) {
      return { success: false, error: "Memory service not available" };
    }
    try {
      const runs = await memoryHub.recallCronRuns(jobId, limit);
      return { success: true, jobId, runs, count: runs.length };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  /** 原 dlq_retry_batch（从 vision-batch-tools.ts 搬来；仅 deps.dlqHandler → dlqHandler 适配） */
  const handleSchedulerRetryDlq = async (params: Record<string, unknown>) => {
    try {
      if (!dlqHandler) {
        return { success: false, error: "DLQ retry handler not configured on server" };
      }
      // R42：真实死信以队列落盘记录为准，不接受模型捏造的 payload/failedAt（字段名也不匹配真实 DLQ）。
      // entries 未提供或传空时默认取当前未重投队列（可用 entryIds 或 entries:[{id}] 指定子集）。
      const dlq = registry.resolveService("deadLetterQueue") as { get(id: string): { id: string; error?: string; retryCount?: number; channel?: string } | null; getUnreplayed(): Array<{ id: string; error?: string; retryCount?: number; channel?: string }> } | null;
      if (!dlq) return { success: false, error: "DeadLetterQueue service not available" };
      const realRecords: Array<{ id: string; error?: string; retryCount?: number; channel?: string }> = [];
      const reqEntries = Array.isArray(params.entries) ? params.entries as Array<Record<string, unknown>> : [];
      if (reqEntries.length > 0) {
        for (const req of reqEntries) {
          const rec = dlq.get(String(req.id ?? ""));
          if (rec) realRecords.push(rec);
        }
      } else if (Array.isArray(params.entryIds)) {
        for (const id of params.entryIds as unknown[]) {
          const rec = dlq.get(String(id));
          if (rec) realRecords.push(rec);
        }
      } else {
        realRecords.push(...dlq.getUnreplayed().slice(0, 100));
      }
      if (realRecords.length === 0) return { success: false, error: "No matching dead letters found in queue (all may already be replayed)" };
      const entries = realRecords.map((r) => ({
        id: r.id,
        topic: r.channel ?? "unknown",
        payload: undefined,
        originalError: r.error,
        failedAt: 0,
        retryCount: r.retryCount ?? 0,
      })) as unknown as DLQEntry[];
      const dlqRetry = new DLQClass(dlqHandler, {
        maxConcurrency: (() => {
          if (!params.maxConcurrency) return undefined;
          const n = Number(params.maxConcurrency);
          return Number.isFinite(n) ? n : undefined;
        })(),
        maxRetries: (() => {
          if (!params.maxRetries) return undefined;
          const n = Number(params.maxRetries);
          return Number.isFinite(n) ? n : undefined;
        })(),
        failFast: params.failFast === true,
      });
      const result = await dlqRetry.retryAll(entries);
      return { success: true, ...result };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  executor.registerTool(
    "scheduler",
    {
      name: "scheduler",
      description:
        "复合定时任务工具（composite scheduler tool），通过 action 参数选择具体操作，默认 list。" +
        "actions: " +
        "create（创建定时任务，必填 name；周期任务给 cronExpression；一次性/相对延迟任务给 delayMs（「20 秒后」= 20000）或 runAt（ISO 时间戳），到点触发一次后自动停用；★ 自然语言 schedule（把用户原话原样传入，服务端解析，**不要手算时间戳/cron**）：「每周一上午9点」「30分钟后」「明天上午9点半」「in 30m」「0 9 * * *」；repeatCount 限制周期任务最大运行次数（缺省 = 不限）；handlerType: email_check, report_generate, browser_action, system_cleanup, custom, shell, agent_prompt；For shell handler, handlerConfig should be {\"command\":\"pnpm test\",\"cwd\":\"/path\",\"timeout\":60000}；For agent_prompt handler（定时起新 agent 会话跑自然语言任务）, handlerConfig should be {\"prompt\":\"开发一个简单的网页模板\"}；agent_prompt 可加 monitor 源 {\"monitorScript\":\"...\"} 或 {\"monitorUrl\":\"https://...\"}——每 tick 先跑源，输出不变则静默抑制 agent run，变了才注入 diff 触发；shell/monitorScript 任务会做危险命令黑名单拦截与告警）； " +
        "list（默认，列出所有定时任务及统计）； " +
        "update（更新任务：enabled 开关、schedule（自然语言，服务端解析）、cronExpression、runAt、repeatCount（改动即重置计数；一次性任务忽略）、handlerConfig；shell 任务更新时重新检查危险命令）； " +
        "delete（删除任务，区分任务不存在与删除成功）； " +
        "execute（立即执行指定任务）； " +
        "cancel（取消指定任务当前在飞的一次执行，协作式：不杀进程、不动排程/nextRun；无在飞执行时幂等 no-op）； " +
        "history（查看执行历史，可按 taskId 过滤，limit 默认 20）； " +
        "recall_runs（召回指定 job 的最近 N 次运行结果，用于运行间学习继承经验）； " +
        "retry_dlq（死信队列真实重投：默认从死信队列读取全部未重投项并实际发送，可用 entries:[{id}] 指定子集；仅实发成功计入 recovered）。",
      parameters: {
        action: {
          type: "string",
          description: "要执行的定时任务操作。action to perform: create / list (default) / update / delete / execute / cancel / history / recall_runs / retry_dlq",
          enum: ["create", "list", "update", "delete", "execute", "cancel", "history", "recall_runs", "retry_dlq"],
          required: false, default: "list",
        },
        name: { type: "string", description: "Task name（create 用，必填）", required: false },
        cronExpression: { type: "string", description: "周期任务的 cron expression (e.g. '0 9 * * *')。给了自然语言 schedule（服务端解析）或一次性任务（delayMs/runAt）时省略。（create / update 用）", required: false },
        schedule: {
          type: "string",
          description: "★ 自然语言 schedule（create / update 用，对标 hermes parse_schedule）：把用户原话原样传入，服务端解析成调度原语——**不要手算 ISO 时间戳或 cron 表达式**。支持形态：周期间隔「30分钟」/「every 2h」/「2h」；一次性延迟「30分钟后」/「in 30m」（elapsed 语义，服务端算时刻）；周期日/时刻「每周一上午9点」/「every monday 9am」/「工作日9点」；cron「0 9 * * *」原样；一次性定点「明天上午9点半」/ ISO 时间戳（naive 按任务时区读）。给了 schedule 即无需 cronExpression/delayMs/runAt；update 时显式 cronExpression/runAt 优先于 schedule。",
          required: false,
        },
        repeatCount: {
          type: "number",
          description: "★ 周期任务最大调度运行次数（create / update 用，对标 hermes repeat）：「每天提醒 5 次」= 5，到点自动停用（保留记录供 history 追溯）。缺省 = 不限（forever）。一次性任务天然一次，忽略该参数。",
          required: false,
        },
        delayMs: {
          type: "number",
          description: "★ 相对延迟原语（create 用）：「N 毫秒后执行一次」，如「20 秒后」= 20000。服务端据此算出一次性任务触发时刻，到点触发一次后自动停用。给了 delayMs 即无需 cronExpression。",
          required: false,
        },
        runAt: {
          type: "string",
          description: "★ 一次性任务触发时刻（create / update 用）：ISO 时间戳。带 Z/±HH:MM 为绝对时刻（如 2026-12-04T12:00:00Z）；无偏移墙上钟按任务时区读（create 未给 timezone 时回落 EVOCLAW_TIMEZONE / Asia-Shanghai）。到点触发一次后自动停用。给了 runAt/delayMs 即无需 cronExpression。",
          required: false,
        },
        timezone: {
          type: "string",
          description: "IANA 时区名（create / update 用，如 Asia/Shanghai、America/New_York）：周期 cron 按此时区触发，naive runAt 墙上钟也按此时区解释。非法时区会被拒绝。缺省回落 EVOCLAW_TIMEZONE / Asia/Shanghai。",
          required: false,
        },
        description: { type: "string", description: "Task description（create 用）", required: false },
        handlerType: { type: "string", description: "Handler type: email_check, report_generate, browser_action, system_cleanup, custom, shell, agent_prompt. shell={\"command\":...}; agent_prompt={\"prompt\":\"自然语言指令\"} 到点起独立 agent 会话执行（新建会话+跑任务的正路）（create 用）", required: false },
        handlerConfig: { type: "string", description: "JSON config for handler（create / update 用）", required: false },
        taskId: { type: "string", description: "Task ID（update / delete / execute / cancel / history / recall_runs 用）", required: false },
        reason: { type: "string", description: "Cancellation reason（cancel 用，first request wins）", required: false },
        enabled: { type: "string", description: "Enable (true) or disable (false)（update 用）", required: false },
        catchUp: {
          type: "boolean",
          description:
            "③ 停机错过补跑开关（create / update 用）：true=错过的发生时刻补跑一次；false=跳过过期槽位；缺省=继承全局（默认补跑）。",
          required: false,
        },
        graceMinutes: {
          type: "number",
          description:
            "③ 补跑宽限窗口（分钟，create / update 用）：缺省=半周期 clamp[120s,2h]；0=永不补跑（显式真值）。",
          required: false,
        },
        limit: { type: "number", description: "Max results (default 20)（history 用）", required: false },
        entries: { type: "array", description: "可选：要重投的死信 id 列表 [{id}]（retry_dlq 用；缺省重投队列中全部未重投死信）", required: false },
        maxConcurrency: { type: "number", description: "Max concurrent retries (default: 10)（retry_dlq 用）", required: false },
        maxRetries: { type: "number", description: "Max retries per entry (default: 3)（retry_dlq 用）", required: false },
        failFast: { type: "boolean", description: "Stop on first failure (default: false)（retry_dlq 用）", required: false },
      },
    },
    async (params: Record<string, unknown>) => {
      const action = String(params.action || "list");
      if (action === "create") return await handleSchedulerCreate(params);
      if (action === "list") return await handleSchedulerList();
      if (action === "update") return await handleSchedulerUpdate(params);
      if (action === "delete") return await handleSchedulerDelete(params);
      if (action === "execute") return await handleSchedulerExecute(params);
      if (action === "cancel") return await handleSchedulerCancel(params);
      if (action === "history") return await handleSchedulerHistory(params);
      if (action === "recall_runs") return await handleSchedulerRecallRuns(params);
      if (action === "retry_dlq") return await handleSchedulerRetryDlq(params);
      return { success: false, error: `未知 scheduler action: ${action}（仅支持 create / list / update / delete / execute / cancel / history / recall_runs / retry_dlq）` };
    }
  );
}
