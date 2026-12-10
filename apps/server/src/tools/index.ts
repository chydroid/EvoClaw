export { registerFileTools } from "./file-tools";
export { registerAutoSkillTools } from "./skill-tools";
export { registerBrowserTools } from "./browser-tools";
// Browser 补全工具集（对标 Hermes Tier 7：back/press/get_images/vision/cdp/dialog/vault/exec）
export { registerBrowserCompletionTools } from "./browser-completion-tools";
export type { BrowserCompletionToolDeps } from "./browser-completion-tools";
export { registerWebTools } from "./web-tools";
// Discord 管理工具（A4 hermes 对齐；token-gated）
export { registerDiscordTools, checkDiscordRequirements, resolveDiscordToken } from "./discord-tools";
// X Search（A3 hermes 对齐；XAI_API_KEY-gated）
export { registerXSearchTools, checkXSearchRequirements, executeXSearch } from "./x-search-tools";
export { registerEmailTools } from "./email-tools";
export { registerSchedulerTools } from "./scheduler-tools";
export { registerShellMediaTools } from "./shell-media-tools";
// 后台进程观测/控制（对标 Hermes process_manage）
export { registerProcessTools } from "./process-tools";
export type { ProcessToolDeps } from "./process-tools";
export { registerSkillIndexTools } from "./skill-index-tools";
// Word / Excel / PPT 生成工具合并为单一 `document` 复合工具（action: create_docx / create_xlsx / create_pptx）
export { registerDocumentTools } from "./document-tools";
export { registerVideoTools } from "./video-tools";
export { registerImageTools } from "./image-tools";
// v0.70: 一线 AI Agent 能力对齐工具集
export { registerCodeIntelTools } from "./code-intelligence-tools";
export type { CodeIntelToolDeps } from "./code-intelligence-tools";
export { registerVisionBatchTools } from "./vision-batch-tools";
export type { VisionBatchToolDeps } from "./vision-batch-tools";
// v0.70: 开发体验工具集
export { registerDevTools } from "./dev-tools";
export { registerMemoryTools } from "./memory-tools";
export { registerSessionSearchTools } from "./session-search-tools";
export { registerClarifyTools } from "./clarify-tools";
export { registerTtsTools, checkTtsRequirements } from "./tts-tools";
// 语音转文本（Hermes 对齐 Step 5：Provider Registry 链选，local faster-whisper 免费默认）
export { registerSttTools, checkSttRequirements } from "./stt-tools";
// Kanban 多 Agent 工作队列工具集
export { registerKanbanTools } from "./kanban-tools";
export type { KanbanToolDeps } from "./kanban-tools";
// Todo 任务跟踪工具（对标 hermes-agent tools/todo_tool.py）
export { registerTodoTools, getTodoStore, clearTodoStore } from "./todo-tools";
export type { TodoToolDeps } from "./todo-tools";
// delegate_task 子代理派发工具（对标 hermes-agent tools/delegate_tool.py）
export { registerDelegateTools } from "./delegate-tools";
export type { DelegateToolDeps } from "./delegate-tools";
// Computer Use 桌面控制工具集（截图/鼠标/键盘/窗口管理）
export { registerComputerUseTools } from "./computer-use-tools";
export type { ComputerUseToolDeps } from "./computer-use-tools";
export type { ComputerBackend, MouseButton, ScrollDirection, ScreenSize, WindowInfo, WindowBounds } from "./computer-use/computer-backend";
export { NativeComputerBackend, RobotJsComputerBackend, NutJsComputerBackend } from "./computer-use-tools";

// verify-tools — 项目验证工具（对标 hermes-agent agent/verify/）
export { registerVerifyTools } from "./verify-tools";

// ── 工具扩展注册（Round 5：对标 OpenClaw 扩展工具机制） ──
export {
  convertToolParameters,
  convertToolDefinition,
  registerToolExtension,
  registerToolExtensions,
  extractToolEntries,
  loadAndRegisterToolExtensions,
} from "./extension-loader";
export type {
  RegisterToolExtensionOptions,
  LoadAndRegisterResult,
} from "./extension-loader";
