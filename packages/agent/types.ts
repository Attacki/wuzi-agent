import type { ToolDefinition, ToolOutput } from '@wuzi-agent/tools';

export type AgentMode = 'agent' | 'ask' | 'plan';

export type PermissionTier = 'strict' | 'default' | 'permissive';
export type RuleAction = 'allow' | 'deny' | 'ask';
export type HitlDecision = 'once' | 'session' | 'permanent' | 'cancel';

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArguments?: string;
  parseError?: string;
}

export interface ThinkingBlock {
  thinking: string;
  signature?: string;
}

export interface AgentMessage {
  id?: string;
  role: 'user' | 'assistant' | 'tool';
  content: string;
  thinking?: ThinkingBlock[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  timestamp?: number;
  metadata?: Record<string, unknown>;
}

export interface SystemSegment {
  id: string;
  content: string;
  cacheable?: boolean;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
}

export interface ToolModelSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  systemSegments: SystemSegment[];
  messages: AgentMessage[];
  tools: ToolModelSchema[];
  temperature?: number;
  maxTokens?: number;
  thinking?: {
    enabled: boolean;
    budgetTokens?: number;
  };
}

export type ProviderStreamEvent =
  | { type: 'thinking_delta'; delta: string; index: number }
  | { type: 'thinking_signature'; signature: string; index: number }
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_call_delta'; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'done'; stopReason?: string }
  | { type: 'error'; error: Error };

export interface LLMProvider {
  readonly name: string;
  readonly type: string;
  streamChat(request: ChatRequest, signal?: AbortSignal): AsyncIterable<ProviderStreamEvent>;
}

export interface ProviderConfig {
  type: 'openai' | 'anthropic' | string;
  base_url?: string;
  api_key?: string;
  model: string;
  max_tokens?: number;
  temperature?: number;
  thinking?: {
    enabled?: boolean;
    budget_tokens?: number;
  };
  headers?: Record<string, string>;
}

export interface McpStdioServerConfig {
  transport: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  enabled?: boolean;
  read_only_tools?: string[];
  timeout_ms?: number;
}

export interface McpHttpServerConfig {
  transport: 'http';
  url: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  read_only_tools?: string[];
  timeout_ms?: number;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export interface SecurityConfig {
  tier?: PermissionTier;
  sandbox_roots?: string[];
  blacklist_commands?: string[];
  blacklist_paths?: string[];
}

export interface ContextConfig {
  max_tokens?: number;
  compact_threshold_ratio?: number;
  keep_recent_turns?: number;
  spill_char_threshold?: number;
  offload_total_char_budget?: number;
}

export interface WuziConfig {
  provider: ProviderConfig;
  mode?: AgentMode;
  max_turns?: number;
  turn_timeout_ms?: number;
  tool_timeout_ms?: number;
  security?: SecurityConfig;
  context?: ContextConfig;
  mcp_servers?: Record<string, McpServerConfig>;
}

export interface ExecutedToolResult {
  toolCallId: string;
  toolName: string;
  result: ToolOutput;
  blockedByMode?: boolean;
  blockedBySecurity?: boolean;
  durationMs: number;
}

export type RegisteredTool = ToolDefinition<Record<string, unknown>>;
