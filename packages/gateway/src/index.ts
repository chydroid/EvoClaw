export { GatewayServer } from "./gateway-server";
export { AuthProvider } from "./auth-provider";
export { ProtocolAdapter } from "./protocol-adapter";
export { estimateTaskComplexity, drainChatInput, retryDeadLetter, retryAllDeadLetters } from "./protocol-adapter";
export { splitWeixinText, classifyWeixinSendResponse } from "./weixin-send";
export type { WeixinSendVerdict } from "./weixin-send";
export type { ChatDrainDeps } from "./protocol-adapter";
export type { ComplexityEstimate, TaskComplexity } from "./protocol-adapter";
export { MCPGateway } from "./mcp-gateway";
export { MCPSSETransport, MCPStdioTransport } from "./mcp-transport";
export type { MCPTransportImpl } from "./mcp-transport";
export { MCPClientTransport } from "./mcp-client-transport";
export type { ExternalMCPServerConfig, DiscoveredTool } from "./mcp-client-transport";
export { MCPClientManager } from "./mcp-client-manager";
export { ChannelManager } from "./channel-manager";
export type { ChannelConfig, ChannelType, ChannelMessage, ChannelSendResult, ChannelAdapter, ChannelStatus, DirectMessagePolicy } from "./channel-manager";
export { ProtocolHandler } from "./ws-protocol";
export type { ProtocolFrame, ConnectFrame, ConnectResponse, ConnectError, RequestFrame, ResponseFrame, EventFrame, WSClient, AllowedMethod } from "./ws-protocol";
export { WSServerTransport } from "./ws-server-transport";
export { WebhookManager } from "./webhook-manager";
export { IncomingWebhookManager } from "./webhook-manager";
export type { WebhookConfig, WebhookDelivery, WebhookEvent, WebhookEndpoint, WebhookEventLog, WebhookActionHandler } from "./webhook-manager";
export { TelegramAdapter, DiscordAdapter, SlackAdapter, WhatsAppAdapter, FeishuAdapter, WeChatAdapter, QQAdapter, MatrixAdapter, DingtalkAdapter, WeiboAdapter } from "./channels/index.js";
export type { TelegramConfig, DiscordConfig, SlackConfig, WhatsAppConfig, FeishuConfig, WeChatConfig, QQConfig, MatrixConfig, DingtalkConfig } from "./channels/index.js";
export { CanvasManager } from "./canvas-manager";
export type { CanvasConfig, CanvasFile, CanvasListResult } from "./canvas-manager";

export { CanvasHost } from "./canvas-host";
export type { CanvasFile as CanvasHostFile, CanvasProject } from "./canvas-host";

export { createInboundEnvelope, filterEnvelope, serializeEnvelope, deserializeEnvelope, bumpRetry, withRoutingHint, withAgentBinding, tagEnvelope } from "./inbound-envelope";
export type { InboundEnvelope, MessageIntent, EnvelopePriority, DeliveryContext, RoutingHint, EnvelopeMetadata, EnvelopeOptions, EnvelopeFilter } from "./inbound-envelope";

export { MessageLifecycleManager } from "./message-lifecycle";
export type { MessageState, LifecycleRecord, StateTransition, LifecycleEvent, LifecycleConfig } from "./message-lifecycle";

export { RetryPolicy, isRetryableError, RetryPresets } from "./retry-policy";
export type { RetryConfig, RetryResult, RetryAttempt, RetryCallbacks } from "./retry-policy";

// v0.35: 性能与可用性增强
export { GatewayMetadataCache, DEFAULT_MODEL_COSTS } from "./gateway-metadata-cache";
export type { GatewayMetadata, ModelCostInfo, GatewayMetadataCacheConfig } from "./gateway-metadata-cache";
export { DispatchDedupeStore } from "./dispatch-dedupe-store";
export type { DispatchDedupeKey, DispatchDedupeEntry, DispatchDedupeConfig } from "./dispatch-dedupe-store";
export { ReactionApprovalHandler } from "./reaction-approval-handler";
export type {
  ReactionChannel,
  ApprovalType,
  ReactionApprovalRequest,
  ReactionDecision,
  ReactionApprovalConfig,
} from "./reaction-approval-handler";

export { StreamingManager } from "./streaming-manager";
export type { StreamChunk, StreamConfig, StreamSession, StreamEvent, StreamCallback } from "./streaming-manager";

export { MediaRuntime } from "./media-runtime";
export type { MediaConstraint, MediaValidationResult, MediaOptimizationHint, MediaAttachment, MediaRuntimeConfig } from "./media-runtime";

export { OutboundRouter } from "./outbound-router";
export type { OutboundRoute, OutboundMessage, RoutingRule, OutboundRouterConfig, ChannelStatus as ChannelRouteStatus } from "./outbound-router";

export { ChannelBridgeManager } from "./channel-bridge";
export type { BridgePair, BridgeGroup, BridgeFilter, BridgedMessage, ChannelBridgeConfig } from "./channel-bridge";

export { HealthAggregator, createHealthCheck } from "./health-aggregator";
export type { HealthStatus, ComponentHealth, AggregatedHealth, HealthTransition, HealthAggregatorConfig } from "./health-aggregator";

export { MessageTemplateEngine } from "./message-templates";
export type { TemplateFormat, TemplateVariables, TemplateConfig } from "./message-templates";

export { DeadLetterQueue, classifySendFailure } from "./dead-letter-queue";
export type { DeadLetter, DLQQuery, DLQStats, DLQConfig, DeadLetterFailureType } from "./dead-letter-queue";

export { ReplyReferenceManager } from "./reply-reference";
export type { ReplyRef, ReplyChainContext, ReplyNode, ReplyTree, ReplyReferenceConfig, MentionInfo } from "./reply-reference";

export { WeixinPluginAdapter } from "./weixin-plugin-adapter.js";

// v0.60: 持久化接收与 stall watchdog（对齐 openclaw-main 的 durable-receive + stall-watchdog）
export {
  InMemoryDurableReceiveJournal,
  createInMemoryDurableReceiveJournal,
} from "./durable-receive-journal";
export type {
  DurableInboundReceivePendingRecord,
  DurableInboundReceiveCompletedRecord,
  DurableInboundReceiveAcceptResult,
  DurableInboundReceiveAcceptOptions,
  DurableInboundReceiveCompleteOptions,
  DurableInboundReceiveReleaseOptions,
  DurableInboundReceiveJournal,
  DurableInboundReceiveJournalOptions,
} from "./durable-receive-journal";
export { createArmableStallWatchdog } from "./stall-watchdog";
export type {
  StallWatchdogTimeoutMeta,
  ArmableStallWatchdog,
  ArmableStallWatchdogParams,
} from "./stall-watchdog";

// Response Delivery Filters — 静默标记 + 交付决策（对标 hermes-agent gateway/response_filters.py）
export {
  LIVE_GATEWAY_SILENT_MARKERS,
  BRACKETED_SILENCE_MARKERS,
  INTERNAL_NOTIFICATION_DISPLAY_KIND,
  isIntentionalSilenceResponse,
  isAutonomousSilenceResponse,
  isIntentionalSilenceAgentResult,
  isMachineryDisplayKind,
  silenceAllowed,
  isPartialSilenceMarker,
  shouldSuppressDelivery,
} from "./response-filters";

export { MCPProtocolHandler } from "./mcp-protocol-handler";
export type { ToolDefinition, ToolRegistry, ResourceDefinition, PromptDefinition } from "./mcp-protocol-handler";

export { VoiceService } from "./voice/voice-service";
export type { VoiceConfig, VoiceStatus, VoiceVerificationResult, VoiceEngine } from "./voice/voice-service";

export { ChannelAdapterBase, WebhookChannelAdapter, TelegramChannelAdapter } from "./channel-adapter-framework";
export type { ChannelAdapterConfig, ChannelAdapterStatus, WebhookChannelConfig, TelegramChannelConfig } from "./channel-adapter-framework";

// v0.66: turn 子系统对齐 openclaw-main（history-window + bot-loop-protection + message-turn-guardrails）
export { HistoryWindow } from "./history-window";
export type { HistoryEntry, HistoryWindowOptions } from "./history-window";
export {
  BotLoopProtection,
  DEFAULT_BOT_LOOP_CONFIG,
} from "./bot-loop-protection";
export type {
  LoopSeverity,
  LoopAction,
  LoopPattern,
  LoopDetectionResult,
  BotLoopProtectionConfig,
} from "./bot-loop-protection";
export {
  MessageTurnGuardrails,
  DEFAULT_TURN_GUARDRAILS_CONFIG,
} from "./message-turn-guardrails";
export type {
  GuardrailAction,
  GuardrailResult,
  TurnGuardrailsConfig,
  TurnContext,
  GuardrailMessage,
} from "./message-turn-guardrails";

// v0.70: ACP（Agent Client Protocol）IDE 集成 —— 支持 VS Code / Zed / JetBrains 编辑器内使用 EvoClaw
export { AcpServer } from "./acp/acp-server";
export type {
  AcpCapabilities,
  AcpSession,
  AcpMessage,
  AcpNotification,
  ToolActivity,
  FileDiff,
  TerminalCommand,
  JsonRpcRequest,
  JsonRpcResponse,
  JsonRpcError,
  SendMessageHandler,
} from "./acp/acp-server";
export { AcpAdapter } from "./acp/acp-adapter";
export type {
  SessionManagerLike,
  AgentExecutorLike,
  EventBusLike,
} from "./acp/acp-adapter";

// Round 6: 标准 ACP 协议层（对标 OpenClaw @openclaw/acp-core）
export {
  ACP_PROTOCOL_VERSION,
  ACP_METHODS,
  ACP_SESSION_UPDATE_TAGS,
  ACP_ERROR_CODES,
  ACP_MAX_PROMPT_BYTES,
  ACP_LOAD_SESSION_REPLAY_LIMIT,
  ACP_GATEWAY_DISCONNECT_GRACE_MS,
  DEFAULT_ACP_AGENT_INFO,
  AcpError,
  toAcpError,
  isAcpError,
} from "./acp/acp-protocol";
export type {
  AcpAgentInfo,
  AcpMethodName,
  AcpSessionUpdateTag,
  AcpSessionUpdate,
  AcpSessionInfo,
  AcpContentBlock,
  AcpErrorCode,
  AcpRuntimeControl,
  AcpSessionMode,
  AcpPromptMode,
  AcpProvenanceMode,
} from "./acp/acp-protocol";

export {
  InMemoryAcpEventLedger,
  LEDGER_VERSION,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_MAX_EVENTS_PER_SESSION,
} from "./acp/acp-event-ledger";
export type {
  AcpEventLedgerEntry,
  AcpEventLedgerReplay,
  AcpEventLedger,
} from "./acp/acp-event-ledger";

export {
  isAcpEnabledByPolicy,
  resolveAcpDispatchPolicyError,
  resolveAcpExplicitTurnPolicyError,
  resolveAcpAgentPolicyError,
  resolveConcurrentSessionLimitError,
} from "./acp/acp-policy";
export type { AcpConfig } from "./acp/acp-policy";

// ─── MCP OAuth ────────────────────────────────────────────
export {
  generatePkceVerifier,
  generatePkceChallenge,
  generateState,
  generateNonce,
  generateClientId,
  loadToken,
  saveToken,
  deleteToken,
  getTokenPath,
  isTokenExpiring,
  isTokenExpired,
  httpGetJson,
  httpPostForm,
  httpPostJson,
  discoverOAuthMetadata,
  buildPkceAuthorizationUrl,
  exchangeCodeForToken,
  requestDeviceCode,
  pollDeviceToken,
  refreshToken,
  tokenResponseToStorage,
  startCallbackServer,
  buildCallbackUri,
} from "./mcp-oauth";
export type {
  OAuthToken,
  OAuthClientInformation,
  OAuthServerMetadata,
  OAuthTokenStorage,
  DeviceAuthorizationResponse,
  TokenResponse,
  PkceFlowResult,
} from "./mcp-oauth";

export { McpOAuthManager, createOAuthManager, generateTestToken, ensureSecureDir } from "./mcp-oauth-manager";
export type {
  OAuthStatus,
  OAuthServerState,
  AuthenticateOptions,
  GetTokenOptions,
  OAuthManagerOptions,
} from "./mcp-oauth-manager";