export interface ChatToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ProviderMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: ChatToolCall[];
  toolCallId?: string;
  toolName?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, any>;
}

export interface ChatParams {
  model: string;
  messages: ProviderMessage[];
  tools: ToolDefinition[];
  temperature: number;
  maxTokens: number;
  topP: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type ChatStreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'tool_calls'; calls: ChatToolCall[] }
  | { type: 'done' };

export interface ProviderConfig {
  id: string;
  name: string;
  kind: 'openai' | 'openai_compatible' | 'anthropic' | 'gemini' | 'ollama';
  baseUrl: string;
  apiKey: string;
  extraHeaders: Record<string, string>;
  timeoutMs: number;
  isSystem: boolean;
  orgId: string | null;
}

export interface DiscoveredModel {
  id: string;
  name: string;
  contextWindow?: number;
}

export interface AiAdapter {
  config: ProviderConfig;
  stream(params: ChatParams): AsyncGenerator<ChatStreamEvent>;
  listModels(): Promise<DiscoveredModel[]>;
  test(): Promise<string>;
}

export function defaultBaseUrl(kind: ProviderConfig['kind']): string {
  switch (kind) {
    case 'openai':
      return 'https://api.openai.com/v1';
    case 'anthropic':
      return 'https://api.anthropic.com/v1';
    case 'gemini':
      return 'https://generativelanguage.googleapis.com/v1beta';
    case 'ollama':
      return 'http://127.0.0.1:11434/v1';
    default:
      return '';
  }
}

export function providerError(status: number, body: string): string {
  let detail = body.slice(0, 500);
  try {
    const parsed = JSON.parse(body);
    detail = parsed?.error?.message ?? parsed?.message ?? parsed?.error ?? detail;
    if (typeof detail !== 'string') detail = JSON.stringify(detail).slice(0, 500);
  } catch {
    /* keep raw body */
  }
  if (status === 401 || status === 403) return `Credentials rejected by the provider (${status}): ${detail}`;
  if (status === 404) return `Model or endpoint not found (404): ${detail}`;
  if (status === 429) return `Provider rate limit reached (429): ${detail}`;
  return `Provider returned ${status}: ${detail}`;
}
