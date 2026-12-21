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

function convertContents(params: ChatParams) {
  const systemParts: string[] = [];
  const contents: any[] = [];
  for (const message of params.messages) {
    if (message.role === 'system') {
      systemParts.push(message.content);
      continue;
    }
    if (message.role === 'tool') {
      contents.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: message.toolName ?? 'tool',
              response: { result: message.content.slice(0, 20000) },
            },
          },
        ],
      });
      continue;
    }
    if (message.role === 'assistant') {
      const parts: any[] = [];
      if (message.content) parts.push({ text: message.content });
      for (const call of message.toolCalls ?? []) {
        let args: unknown = {};
        try {
          args = JSON.parse(call.arguments || '{}');
        } catch {
          args = {};
        }
        parts.push({ functionCall: { name: call.name, args } });
      }
      if (parts.length) contents.push({ role: 'model', parts });
      continue;
    }
    contents.push({ role: 'user', parts: [{ text: message.content }] });
  }
  return { systemInstruction: systemParts.length ? { parts: [{ text: systemParts.join('\n\n') }] } : undefined, contents };
}

export class GeminiAdapter implements AiAdapter {
  constructor(public config: ProviderConfig) {}

  private body(params: ChatParams) {
    const { systemInstruction, contents } = convertContents(params);
    const body: Record<string, unknown> = {
      contents,
      generationConfig: {
        temperature: params.temperature,
        maxOutputTokens: params.maxTokens,
        topP: params.topP,
      },
    };
    if (systemInstruction) body.systemInstruction = systemInstruction;
    if (params.tools.length) {
      body.tools = [
        {
          functionDeclarations: params.tools.map((tool) => {
            const { $schema, ...schema } = tool.parameters as Record<string, unknown>;
            return { name: tool.name, description: tool.description, parameters: schema };
          }),
        },
      ];
    }
    return body;
  }

  /**
   * Real server-sent-event streaming via `:streamGenerateContent?alt=sse`.
   * Gemini emits one JSON object per `data:` line; text deltas arrive as
   * candidate parts and usageMetadata arrives on the final chunk.
   */
  async *stream(params: ChatParams): AsyncGenerator<ChatStreamEvent> {
    const url = joinUrl(
      this.config.baseUrl,
      `/models/${encodeURIComponent(params.model)}:streamGenerateContent?alt=sse`,
    );
    const response = await openStream(url, {
      method: 'POST',
      headers: { 'x-goog-api-key': this.config.apiKey, ...this.config.extraHeaders },
      body: this.body(params),
      timeoutMs: params.timeoutMs ?? this.config.timeoutMs,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw ApiError.upstream(providerError(response.status, text));
    }

    const calls: ChatToolCall[] = [];
    let usageSent = false;

    for await (const line of iterSseLines(response)) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let json: any;
      try {
        json = JSON.parse(payload);
      } catch {
        continue;
      }
      const candidate = json.candidates?.[0];
      for (const part of candidate?.content?.parts ?? []) {
        if (typeof part.text === 'string' && part.text.length) {
          yield { type: 'text', delta: part.text };
        }
        if (part.functionCall?.name) {
          calls.push({
            id: `gemini_${part.functionCall.name}_${calls.length}`,
            name: part.functionCall.name,
            arguments: JSON.stringify(part.functionCall.args ?? {}),
          });
        }
      }
      const usage = json.usageMetadata;
      if (usage) {
        usageSent = true;
        yield {
          type: 'usage',
          inputTokens: Number(usage.promptTokenCount ?? 0),
          outputTokens: Number(usage.candidatesTokenCount ?? 0),
        };
      }
    }

    if (calls.length) yield { type: 'tool_calls', calls };
    // If the stream never carried usage, omitting it is better than inventing one.
    void usageSent;
    yield { type: 'done' };
  }

  async listModels(): Promise<DiscoveredModel[]> {
    const response = await requestJson(joinUrl(this.config.baseUrl, '/models?pageSize=200'), {
      headers: { 'x-goog-api-key': this.config.apiKey, ...this.config.extraHeaders },
      timeoutMs: 30000,
    });
    if (!response.ok) throw ApiError.upstream(providerError(response.status, response.text));
    const list = Array.isArray(response.data?.models) ? response.data.models : [];
    return list.map((model: any) => ({
      id: String(model.name ?? '').replace(/^models\//, ''),
      name: model.displayName ?? String(model.name ?? ''),
      contextWindow: model.inputTokenLimit,
    }));
  }

  async test(): Promise<string> {
    const models = await this.listModels();
    return `Connected. ${models.length} model${models.length === 1 ? '' : 's'} available.`;
  }
}
