/** tui — 交互式终端聊天（SSE 流式 + Ctrl+C 三态 + 会话管理） */
import { Command } from "commander";
import { checkServer, serverRequired } from "../utils/api";
import { TuiRepl, createDefaultGateway } from "../tui/repl";

async function startTui(opts: Record<string, unknown>): Promise<void> {
  const alive = await checkServer();
  if (!alive) { serverRequired(); return; }

  const agentId = (opts.agent as string) || "default";
  const repl = new TuiRepl({
    agentId,
    sessionId: opts.session as string | undefined,
    token: opts.token as string | undefined,
    chat: createDefaultGateway(opts.token as string | undefined, agentId),
  });
  await repl.start();
}

export function register(program: Command, _shared: (c: Command) => Command, _apply: (o: Record<string, unknown>) => void): void {
  const tui = program
    .command("tui")
    .alias("terminal")
    .description("Interactive terminal chat interface (streaming)");

  tui
    .option("--session <id>", "Resume an existing session")
    .option("--agent <id>", "Agent ID for session (default: default)")
    .option("--token <token>", "WebUI token for authenticated API calls")
    .action(async (opts: Record<string, unknown>) => {
      await startTui(opts);
    });
}
