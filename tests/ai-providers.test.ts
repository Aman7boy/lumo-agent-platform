/**
 * AI provider adapter + catalog tests.
 *
 * These tests use a local mock HTTP server, so they exercise the real request
 * construction, SSE parsing, tool-call assembly, usage extraction and error
 * normalization of each adapter. They do NOT call paid provider APIs.
 *
 * Run with: npx tsx tests/ai-providers.test.ts
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail?: unknown) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? '' : ` → ${JSON.stringify(detail).slice(0, 400)}`}`);
  }
}

const TOOL_ARGS = '{"city":"Addis Ababa"}';

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: any = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = {};
    }

    // Error path: reject credentials (checked before /models so it wins)
    if (req.url?.includes('/reject/')) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
      return;
    }

    // OpenAI-compatible: model list
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-chat', context_length: 8192 }] }));
      return;
    }

    // Anthropic messages
    if (req.url?.endsWith('/messages')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 11 } } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi from Claude' } })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 4 } })}\n\n`);
      res.end();
      return;
    }

    // Gemini streaming
    if (req.url?.includes('streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Hi from Gemini' }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '!' }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } })}\n\n`);
      res.end();
      return;
    }

    // OpenAI-compatible chat completions with a tool call
    if (req.url?.includes('/chat/completions')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const wantsTool = Array.isArray(body.tools) && /weather/i.test(JSON.stringify(body.messages ?? []));
      if (wantsTool) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_1', function: { name: 'get_weather', arguments: TOOL_ARGS } },
                  ],
                },
              },
            ],
          })}\n\n`,
        );
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ' world' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 9, completion_tokens: 3 } })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
});

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumo-ai-test-'));
  process.env.DATA_DIR = dataDir;
  process.env.DATABASE_URL = '';
  process.env.SSRF_ALLOW_PRIVATE = 'true';
  process.env.NODE_ENV = 'test';

  const { OpenAiCompatibleAdapter } = await import('../server/services/ai/openai.js');
  const { AnthropicAdapter } = await import('../server/services/ai/anthropic.js');
  const { GeminiAdapter } = await import('../server/services/ai/gemini.js');
  const { PROVIDER_CATALOG, getCatalogProvider, implementedProviders } = await import(
    '../server/services/ai/catalog.js'
  );

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}/v1`;

  const baseConfig = {
    id: 'test',
    name: 'Test',
    kind: 'openai' as const,
    baseUrl: base,
    apiKey: 'test-key',
    extraHeaders: {},
    timeoutMs: 10000,
    isSystem: false,
    orgId: 'org',
  };

  console.log('\nCatalog');
  const ids = PROVIDER_CATALOG.map((provider) => provider.id);
  check('catalog ids are unique', new Set(ids).size === ids.length);
  check('catalog has an entry for every requested major provider', ['openai', 'anthropic', 'gemini', 'xai', 'deepseek', 'mistral', 'cohere', 'ai21'].every((id) => ids.includes(id)));
  check('catalog has an entry for every requested aggregator', ['groq', 'together', 'fireworks', 'cerebras', 'openrouter', 'perplexity'].every((id) => ids.includes(id)));
  check('catalog has an entry for every requested local platform', ['ollama', 'vllm', 'lmstudio', 'huggingface'].every((id) => ids.includes(id)));
  check('unimplemented entries explain why', PROVIDER_CATALOG.filter((provider) => !provider.implemented).every((provider) => Boolean(provider.unavailableReason)));
  check('unimplemented entries list no models', PROVIDER_CATALOG.filter((provider) => !provider.implemented).every((provider) => provider.models.length === 0));
  check('implemented entries always have a base URL or require one', implementedProviders().every((provider) => Boolean(provider.baseUrl) || provider.requiresBaseUrl));
  check('every preset model id is non-empty', PROVIDER_CATALOG.every((provider) => provider.models.every((model) => model.id.trim().length > 0)));
  check('no unimplemented provider is reported by implementedProviders()', implementedProviders().every((provider) => provider.implemented));
  check('azure / bedrock / vertex / cohere are marked unavailable', ['azure-openai', 'aws-bedrock', 'google-vertex', 'cohere'].every((id) => getCatalogProvider(id)?.implemented === false));

  console.log('\nOpenAI-compatible adapter');
  const openai = new OpenAiCompatibleAdapter(baseConfig);
  const models = await openai.listModels();
  check('lists models from the endpoint', models.length === 1 && models[0]!.id === 'mock-chat');
  check('reads the context window', models[0]?.contextWindow === 8192);

  let text = '';
  let usage = { inputTokens: 0, outputTokens: 0 };
  let sawDone = false;
  for await (const event of openai.stream({
    model: 'mock-chat',
    messages: [{ role: 'user', content: 'Say hello' }],
    tools: [],
    temperature: 0.7,
    maxTokens: 100,
    topP: 1,
    timeoutMs: 10000,
  })) {
    if (event.type === 'text') text += event.delta;
    if (event.type === 'usage') usage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens };
    if (event.type === 'done') sawDone = true;
  }
  check('streams text deltas in order', text === 'Hello world', text);
  check('reports provider usage', usage.inputTokens === 9 && usage.outputTokens === 3, usage);
  check('emits done once', sawDone);

  let toolCall: { name: string; arguments: string } | null = null;
  for await (const event of openai.stream({
    model: 'mock-chat',
    messages: [{ role: 'user', content: 'What is the weather?' }],
    tools: [{ name: 'get_weather', description: 'Weather', parameters: { type: 'object' } }],
    temperature: 0.7,
    maxTokens: 100,
    topP: 1,
    timeoutMs: 10000,
  })) {
    if (event.type === 'tool_calls') toolCall = event.calls[0] ?? null;
  }
  check('assembles streamed tool calls', toolCall?.name === 'get_weather' && toolCall.arguments === TOOL_ARGS, toolCall);

  const rejecting = new OpenAiCompatibleAdapter({ ...baseConfig, baseUrl: `${base.replace('/v1', '')}/v1/reject` });
  let rejectedMessage = '';
  try {
    await rejecting.listModels();
  } catch (error) {
    rejectedMessage = (error as Error).message;
  }
  check('normalizes an authentication failure', /Credentials rejected/i.test(rejectedMessage), rejectedMessage);

  console.log('\nAnthropic adapter');
  const anthropic = new AnthropicAdapter({ ...baseConfig, kind: 'anthropic', baseUrl: `${base.replace('/v1', '')}/v1` });
  let claudeText = '';
  let claudeUsage = { inputTokens: 0, outputTokens: 0 };
  for await (const event of anthropic.stream({
    model: 'claude-test',
    messages: [{ role: 'system', content: 'Be brief' }, { role: 'user', content: 'Hi' }],
    tools: [],
    temperature: 0.5,
    maxTokens: 100,
    topP: 1,
    timeoutMs: 10000,
  })) {
    if (event.type === 'text') claudeText += event.delta;
    if (event.type === 'usage') claudeUsage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens };
  }
  check('parses Anthropic SSE text', claudeText === 'Hi from Claude', claudeText);
  check('parses Anthropic usage', claudeUsage.inputTokens === 11 && claudeUsage.outputTokens === 4, claudeUsage);

  console.log('\nGemini adapter');
  const gemini = new GeminiAdapter({
    ...baseConfig,
    kind: 'gemini',
    baseUrl: `${base.replace('/v1', '')}/v1beta`,
  });
  let geminiText = '';
  let geminiUsage = { inputTokens: 0, outputTokens: 0 };
  for await (const event of gemini.stream({
    model: 'gemini-2.0-flash',
    messages: [{ role: 'user', content: 'Hi' }],
    tools: [],
    temperature: 0.5,
    maxTokens: 100,
    topP: 1,
    timeoutMs: 10000,
  })) {
    if (event.type === 'text') geminiText += event.delta;
    if (event.type === 'usage') geminiUsage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens };
  }
  check('streams Gemini SSE text', geminiText === 'Hi from Gemini!', geminiText);
  check('parses Gemini usage metadata', geminiUsage.inputTokens === 5 && geminiUsage.outputTokens === 2, geminiUsage);

  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  server.close();
  console.error(error);
  process.exit(1);
});
