/**
 * 终端通知（hermes terminal_notify 行式投影）：OSC 9 桌面通知 +
 * OSC 7501 程序状态（支持 tmux/iTerm2 的进度指示）。
 * 只写 tty，不写注入的测试 output，便于纯内存测试。
 */
export type ProgramStatus = "idle" | "working" | "done" | "blocked" | "error";

const WRITER = (): NodeJS.WritableStream => process.stdout;

/** 内容净化：去掉控制字符，防止注入终端转义序列。 */
export function sanitizeNotification(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 120);
}

export function osc9(text: string): string {
  return `\x1b]9;${sanitizeNotification(text)}\x07`;
}

export function osc7501(status: ProgramStatus): string {
  return `\x1b]777;notify;EvoClaw;${status === "working" ? "工作中" : status === "done" ? "已完成" : status === "blocked" ? "等待审批" : status === "error" ? "出错" : "就绪"}\x07`;
}

/** 统一出口：测试环境（无 TTY）静默，不污染注入的输出流。 */
export function setProgramStatus(status: ProgramStatus, message?: string): void {
  if (!process.stdout.isTTY) return;
  const out = WRITER();
  out.write(osc7501(status));
  if (message && (status === "done" || status === "error" || status === "blocked")) {
    out.write(osc9(message));
  }
}
