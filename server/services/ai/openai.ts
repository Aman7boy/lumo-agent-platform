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
  const out: Record<string, string> = { 'content-type': 'application/json', ...config.extraHeaders };
  if (config.apiKey) out.authorization = `Bearer ${config.apiKey}`;
  return out;
}

function toOpenAiMessages(params: ChatParams) {
  return params.messages.map((message) => {
    if (message.role === 'tool') {
      return { role: 'tool', content: message.content, tool_call_id: message.toolCallId };
    }
    if (message.role === 'assistant' && message.toolCalls?.length) {
      return {
        role: 'assistant',
        content: message.content || null,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments || '{}' },
        })),
      };
    }
    return { role: message.role, content: message.content };
  });
}

export class OpenAiCompatibleAdapter implements AiAdapter {
  constructor(public config: ProviderConfig) {}

  private body(params: ChatParams, stream: boolean) {
    const payload: Record<string, unknown> = {
      model: params.model,
      messages: toOpenAiMessages(params),
      temperature: params.temperature,
      max_tokens: params.maxTokens,
      top_p: params.topP,
      stream,
    };
    if (params.tools.length) {
      payload.tools = params.tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
      payload.tool_choice = 'auto';
    }
    // stream_options is OpenAI specific; generic compatible servers often reject it.
    if (stream && this.config.kind === 'openai') {
      payload.stream_options = { include_usage: true };
    }
    return payload;
  }

  async *stream(params: ChatParams): AsyncGenerator<ChatStreamEvent> {
    const response = await openStream(joinUrl(this.config.baseUrl, '/chat/completions'), {
      method: 'POST',
      headers: headers(this.config),
      body: this.body(params, true),
      timeoutMs: params.timeoutMs ?? this.config.timeoutMs,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw ApiError.upstream(providerError(response.status, text));
    }

    const pending = new Map<number, { id: string; name: string; args: string }>();
    let usage: { inputTokens: number; outputTokens: number } | null = null;

    for await (const line of iterSseLines(response)) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') break;
      let json: any;
      try {
        json = JSON.parse(payload);
      } catch {
        continue;
      }
      if (json.error) throw ApiError.upstream(providerError(500, JSON.stringify(json.error)));
      if (json.usage) {
        usage = {
          inputTokens: Number(json.usage.prompt_tokens ?? json.usage.input_tokens ?? 0),
          outputTokens: Number(json.usage.completion_tokens ?? json.usage.output_tokens ?? 0),
        };
      }
      const delta = json.choices?.[0]?.delta;
      if (!delta) continue;
      if (typeof delta.content === 'string' && delta.content.length) {
        yield { type: 'text', delta: delta.content };
      }
      for (const call of delta.tool_calls ?? []) {
        const index = Number(call.index ?? 0);
        const current = pending.get(index) ?? { id: '', name: '', args: '' };
        if (call.id) current.id = call.id;
        if (call.function?.name) current.name = call.function.name;
        if (call.function?.arguments) current.args += call.function.arguments;
        pending.set(index, current);
      }
    }

    if (pending.size) {
      const calls: ChatToolCall[] = [...pending.entries()]
        .sort((a, b) => a[0] - b[0])
        .filter(([, value]) => value.name)
        .map(([index, value]) => ({
          id: value.id || `call_${index}_${Date.now()}`,
          name: value.name,
          arguments: value.args || '{}',
        }));
      if (calls.length) yield { type: 'tool_calls', calls };
    }
    if (usage) yield { type: 'usage', ...usage };
    yield { type: 'done' };
  }

  async listModels(): Promise<DiscoveredModel[]> {
    const response = await requestJson(joinUrl(this.config.baseUrl, '/models'), {
      headers: headers(this.config),
      timeoutMs: Math.min(this.config.timeoutMs, 30000),
    });
    if (!response.ok) throw ApiError.upstream(providerError(response.status, response.text));
    if (response.data === null) {
      throw ApiError.upstream(
        `The endpoint returned HTTP ${response.status} but not JSON. Check the base URL: use the API address, not the provider's website.`,
      );
    }
    const list = Array.isArray(response.data?.data) ? response.data.data : Array.isArray(response.data) ? response.data : [];
    return list
      .map((model: any) => ({
        id: model.id ?? model.name,
        name: model.id ?? model.name,
        contextWindow: model.context_length ?? model.context_window,
      }))
      .filter((model: DiscoveredModel) => Boolean(model.id));
  }

  async test(): Promise<string> {
    const models = await this.listModels();
    if (!models.length) {
      throw ApiError.upstream('The endpoint replied but listed no models. Check the base URL and the API key.');
    }
    return `Connected. ${models.length} model${models.length === 1 ? '' : 's'} available.`;
  }
}
