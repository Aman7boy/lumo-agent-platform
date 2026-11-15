import { iterSseLines, openStream, requestJson } from '../../lib/http.js';
import { ApiError } from '../../lib/errors.js';
import {
  providerError,
  type AiAdapter,
  type ChatParams,
  type ChatStreamEvent,
  type ChatToolCall,
  type DiscoveredModel,
  type ProviderConfig,
} from './types.js';

function joinUrl(base: string, suffix: string): string {
  return `${base.replace(/\/+$/, '')}${suffix}`;
}

function headers(config: ProviderConfig): Record<string, string> {
  return {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    'x-api-key': config.apiKey,
    ...config.extraHeaders,
  };
}

function convertMessages(params: ChatParams) {
  const systemParts: string[] = [];
  const messages: any[] = [];
  for (const message of params.messages) {
    if (message.role === 'system') {
      systemParts.push(message.content);
      continue;
    }
    if (message.role === 'tool') {
      messages.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: message.toolCallId,
            content: message.content.slice(0, 20000),
          },
        ],
      });
      continue;
    }
    if (message.role === 'assistant') {
      const blocks: any[] = [];
      if (message.content) blocks.push({ type: 'text', text: message.content });
      for (const call of message.toolCalls ?? []) {
        let input: unknown = {};
        try {
          input = JSON.parse(call.arguments || '{}');
        } catch {
          input = {};
        }
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input });
      }
      if (blocks.length) messages.push({ role: 'assistant', content: blocks });
      continue;
    }
    messages.push({ role: 'user', content: message.content });
  }
  return { system: systemParts.join('\n\n'), messages };
}

export class AnthropicAdapter implements AiAdapter {
  constructor(public config: ProviderConfig) {}

  async *stream(params: ChatParams): AsyncGenerator<ChatStreamEvent> {
    const { system, messages } = convertMessages(params);
    const body: Record<string, unknown> = {
      model: params.model,
      messages,
      max_tokens: params.maxTokens,
      temperature: params.temperature,
      stream: true,
    };
    if (system) body.system = system;
    if (params.tools.length) {
      body.tools = params.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      }));
    }

    const response = await openStream(joinUrl(this.config.baseUrl, '/messages'), {
      method: 'POST',
      headers: headers(this.config),
      body,
      timeoutMs: params.timeoutMs ?? this.config.timeoutMs,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw ApiError.upstream(providerError(response.status, text));
    }

    const toolUses = new Map<number, { id: string; name: string; args: string }>();
    let inputTokens = 0;
    let outputTokens = 0;

    for await (const line of iterSseLines(response)) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      let json: any;
      try {
        json = JSON.parse(payload);
      } catch {
        continue;
      }
      switch (json.type) {
        case 'message_start':
          inputTokens = Number(json.message?.usage?.input_tokens ?? 0);
          break;
        case 'content_block_start':
          if (json.content_block?.type === 'tool_use') {
            toolUses.set(json.index, { id: json.content_block.id, name: json.content_block.name, args: '' });
          }
          break;
        case 'content_block_delta':
          if (json.delta?.type === 'text_delta' && json.delta.text) {
            yield { type: 'text', delta: json.delta.text };
          } else if (json.delta?.type === 'input_json_delta') {
            const current = toolUses.get(json.index);
            if (current) current.args += json.delta.partial_json ?? '';
          }
          break;
        case 'message_delta':
          if (json.usage?.output_tokens) outputTokens = Number(json.usage.output_tokens);
          break;
        case 'error':
          throw ApiError.upstream(providerError(500, JSON.stringify(json.error ?? json)));
        default:
          break;
      }
    }

    if (toolUses.size) {
      const calls: ChatToolCall[] = [...toolUses.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([index, value]) => ({
          id: value.id || `toolu_${index}`,
          name: value.name,
          arguments: value.args || '{}',
        }));
      yield { type: 'tool_calls', calls };
    }
    if (inputTokens || outputTokens) yield { type: 'usage', inputTokens, outputTokens };
    yield { type: 'done' };
  }

  async listModels(): Promise<DiscoveredModel[]> {
    const response = await requestJson(joinUrl(this.config.baseUrl, '/models?limit=100'), {
      headers: headers(this.config),
      timeoutMs: 30000,
    });
    if (!response.ok) throw ApiError.upstream(providerError(response.status, response.text));
    const list = Array.isArray(response.data?.data) ? response.data.data : [];
    return list.map((model: any) => ({ id: model.id, name: model.display_name ?? model.id }));
  }

  async test(): Promise<string> {
    try {
      const models = await this.listModels();
      return `Connected. ${models.length} model${models.length === 1 ? '' : 's'} available.`;
    } catch {
      // Some accounts cannot list models; validate with a minimal completion instead.
      const response = await requestJson(joinUrl(this.config.baseUrl, '/messages'), {
        method: 'POST',
        headers: headers(this.config),
        body: { model: 'claude-3-5-haiku-latest', max_tokens: 4, messages: [{ role: 'user', content: 'ping' }] },
        timeoutMs: 30000,
      });
      if (!response.ok) throw ApiError.upstream(providerError(response.status, response.text));
      return 'Connected — credentials accepted.';
    }
  }
}
