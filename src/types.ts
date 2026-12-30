export const BACKEND_IDS = ['agy', 'claude', 'codex', 'grok', 'opencode'] as const;

export type BackendId = (typeof BACKEND_IDS)[number];

export type SessionMode = 'live' | 'one-shot' | 'injected-native' | 'ledger-resume' | 'cold-bootstrap' | 'replayed';

export type AgentPermissionMode = 'read-only' | 'workspace-write' | 'default' | 'yolo';

export interface OpenAIMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool';
  content?: string | Array<Record<string, unknown>> | null;
  tool_call_id?: string;
  tool_calls?: OpenAIToolCall[];
}

export interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAIToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    strict?: boolean;
  };
}

export interface ChatCompletionRequest {
  model?: string;
  messages: OpenAIMessage[];
  tools?: OpenAIToolDefinition[];
  tool_choice?: unknown;
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  reasoning_effort?: string;
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string | string[];
  /** Optional JSON Schema for structured final output (supported natively by Codex `turn/start.outputSchema`). */
  output_schema?: Record<string, unknown>;
}

export interface NormalizedUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: {
    cached_tokens: number;
  };
  completion_tokens_details?: {
    reasoning_tokens: number;
  };
}

export type ModelTurnEvent =
  | { type: 'meta'; sessionMode: SessionMode }
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_calls'; calls: OpenAIToolCall[] }
  | { type: 'usage'; usage: NormalizedUsage }
  | { type: 'quota'; overage?: boolean }
  | { type: 'done'; finishReason: 'stop' | 'tool_calls' | 'length' }
  | { type: 'error'; code: string; status: number; message: string; retryable: boolean };

export interface ModelTurnResult {
  backend: BackendId;
  model: string;
  sessionMode: SessionMode;
  text: string;
  reasoning: string;
  toolCalls: OpenAIToolCall[];
  finishReason: 'stop' | 'tool_calls' | 'length';
  usage?: NormalizedUsage;
  overage?: boolean;
}

export interface ModelInfo {
  id: string;
  backend: BackendId;
  contextLength?: number;
  ownedBy: string;
  modes: Array<'model' | 'agent'>;
}

export interface BackendQuota {
  updatedAt: string;
  raw: Record<string, unknown>;
}

export interface BackendStatus {
  backend: BackendId;
  installed: boolean;
  disabled?: boolean;
  binPath?: string | null;
  version: string | null;
  loggedIn: boolean;
  modeAEnabled: boolean;
  modeBEnabled: boolean;
  running: number;
  suspended: number;
  modelsCount: number;
  quota: BackendQuota | null;
  note?: string;
}

export interface AgentRunInput {
  backend: BackendId;
  cwd: string;
  prompt: string;
  model?: string;
  effort?: string;
  permissionMode?: AgentPermissionMode;
  sessionId?: string;
  timeoutMs?: number;
}

export interface AgentRunResult {
  sessionId: string;
  backend: BackendId;
  model: string;
  text: string;
  reasoning: string;
  stopReason: string;
  usage?: NormalizedUsage;
  durationMs: number;
}

export class GatewayError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;

  constructor(status: number, code: string, message: string, retryable = false) {
    super(message);
    this.name = 'GatewayError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}
