/**
 * Curated AI provider catalog.
 *
 * This is deliberately NOT a list of "everything we wish we supported". Each
 * entry states which adapter kind actually executes it (`schema`). Providers
 * that need an API style we have not implemented are flagged
 * `implemented: false` and are never offered as connectable.
 *
 * Model capability flags describe what the provider documents for that model.
 * They are metadata only: a model being listed here never proves the
 * customer's own key has access. "Test connection" and real execution do that.
 */

export type CatalogSchema = 'openai' | 'openai_compatible' | 'anthropic' | 'gemini' | 'ollama';

export type Capability = 'chat' | 'streaming' | 'tools' | 'vision' | 'reasoning' | 'embeddings';

export interface CatalogModel {
  /** Exact model identifier the provider's API accepts. */
  id: string;
  name: string;
  contextWindow?: number;
  capabilities: Capability[];
}

export interface CatalogProvider {
  id: string;
  name: string;
  category: 'major' | 'cloud' | 'inference' | 'local';
  /** Which backend adapter executes this provider. */
  schema: CatalogSchema;
  /** Default API base URL. null means the user must supply one. */
  baseUrl: string | null;
  requiresBaseUrl: boolean;
  /** True only when a real adapter can execute this provider today. */
  implemented: boolean;
  /** Present when implemented is false: why it is unavailable. */
  unavailableReason?: string;
  docsUrl: string;
  models: CatalogModel[];
}

const CHAT: Capability[] = ['chat', 'streaming'];

/**
 * Catalogue of real providers. Every `implemented: true` entry is executed by
 * one of the adapters in ./openai.ts, ./anthropic.ts or ./gemini.ts.
 */
export const PROVIDER_CATALOG: CatalogProvider[] = [
  {
    id: 'openai',
    name: 'OpenAI',
    category: 'major',
    schema: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    requiresBaseUrl: false,
    implemented: true,
    docsUrl: 'https://platform.openai.com/docs/api-reference',
    models: [
      { id: 'gpt-4o', name: 'GPT-4o', contextWindow: 128000, capabilities: [...CHAT, 'tools', 'vision'] },
      { id: 'gpt-4o-mini', name: 'GPT-4o mini', contextWindow: 128000, capabilities: [...CHAT, 'tools', 'vision'] },
      { id: 'gpt-4.1', name: 'GPT-4.1', contextWindow: 1047576, capabilities: [...CHAT, 'tools', 'vision'] },
      { id: 'gpt-4.1-mini', name: 'GPT-4.1 mini', contextWindow: 1047576, capabilities: [...CHAT, 'tools', 'vision'] },
      { id: 'o3', name: 'o3', contextWindow: 200000, capabilities: [...CHAT, 'tools', 'reasoning'] },
      { id: 'o4-mini', name: 'o4-mini', contextWindow: 200000, capabilities: [...CHAT, 'tools', 'reasoning'] },
      { id: 'text-embedding-3-small', name: 'Embedding 3 small', capabilities: ['embeddings'] },
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    category: 'major',
    schema: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    requiresBaseUrl: false,
    implemented: true,
    docsUrl: 'https://docs.anthropic.com/en/api',
    models: [
      { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', contextWindow: 200000, capabilities: [...CHAT, 'tools', 'vision'] },
      { id: 'claude-opus-4-20250514', name: 'Claude Opus 4', contextWindow: 200000, capabilities: [...CHAT, 'tools', 'vision'] },
      { id: 'claude-3-7-sonnet-20250219', name: 'Claude 3.7 Sonnet', contextWindow: 200000, capabilities: [...CHAT, 'tools', 'vision', 'reasoning'] },
      { id: 'claude-3-5-haiku-20241022', name: 'Claude 3.5 Haiku', contextWindow: 200000, capabilities: [...CHAT, 'tools'] },
    ],
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    category: 'major',
    schema: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    requiresBaseUrl: false,
    implemented: true,
    docsUrl: 'https://ai.google.dev/gemini-api/docs',
    models: [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', contextWindow: 1048576, capabilities: [...CHAT, 'tools', 'vision', 'reasoning'] },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', contextWindow: 1048576, capabilities: [...CHAT, 'tools', 'vision'] },
      { id: 'gemini-2.0-flash', name: 'Gemini 2.0 Flash', contextWindow: 1048576, capabilities: [...CHAT, 'tools', 'vision'] },
    ],
  },
  {
    id: 'xai',
    name: 'xAI Grok',
    category: 'major',
    schema: 'openai_compatible',
    baseUrl: 'https://api.x.ai/v1',
    requiresBaseUrl: false,
    implemented: true,
    docsUrl: 'https://docs.x.ai/docs/api-reference',
    models: [
      { id: 'grok-3', name: 'Grok 3', contextWindow: 131072, capabilities: [...CHAT, 'tools'] },
      { id: 'grok-3-mini', name: 'Grok 3 mini', contextWindow: 131072, capabilities: [...CHAT, 'tools'] },
    ],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    category: 'major',
    schema: 'openai_compatible',
    baseUrl: 'https://api.deepseek.com',
    requiresBaseUrl: false,
    implemented: true,
    docsUrl: 'https://api-docs.deepseek.com',
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek Chat', contextWindow: 64000, capabilities: [...CHAT, 'tools'] },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', contextWindow: 64000, capabilities: [...CHAT, 'reasoning'] },
    ],
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    category: 'major',
    schema: 'openai_compatible',
    baseUrl: 'https://api.mistral.ai/v1',
    requiresBaseUrl: false,
    implemented: true,
    docsUrl: 'https://docs.mistral.ai/api',
    models: [
      { id: 'mistral-large-latest', name: 'Mistral Large', contextWindow: 131072, capabilities: [...CHAT, 'tools'] },
      { id: 'mistral-small-latest', name: 'Mistral Small', contextWindow: 131072, capabilities: [...CHAT, 'tools'] },
      { id: 'codestral-latest', name: 'Codestral', contextWindow: 262144, capabilities: [...CHAT] },
    ],
  },
  {
    id: 'ai21',
    name: 'AI21 Labs',
    category: 'major',
    schema: 'openai_compatible',
    baseUrl: 'https://api.ai21.com/studio/v1',
    requiresBaseUrl: false,
    implemented: true,
    docsUrl: 'https://docs.ai21.com',
    models: [
      { id: 'jamba-large-1.7', name: 'Jamba Large 1.7', contextWindow: 256000, capabilities: [...CHAT, 'tools'] },
      { id: 'jamba-mini-1.7', name: 'Jamba Mini 1.7', contextWindow: 256000, capabilities: [...CHAT] },
    ],
  },
  {
    id: 'azure-openai',
    name: 'Azure OpenAI',
    category: 'cloud',
    schema: 'openai_compatible',
    baseUrl: null,
    requiresBaseUrl: true,
    implemented: false,
    unavailableReason:
      'Azure uses deployment-scoped URLs and api-version query parameters. A dedicated adapter is required before this can run.',
    docsUrl: 'https://learn.microsoft.com/azure/ai-services/openai/reference',
    models: [],
  },
  {
    id: 'aws-bedrock',
    name: 'AWS Bedrock',
    category: 'cloud',
    schema: 'openai_compatible',
    baseUrl: null,
    requiresBaseUrl: true,
    implemented: false,
    unavailableReason: 'Bedrock requires AWS SigV4 request signing, which is not implemented.',
    docsUrl: 'https://docs.aws.amazon.com/bedrock/latest/APIReference',
    models: [],
  },
  {
    id: 'google-vertex',
    name: 'Google Vertex AI',
    category: 'cloud',
    schema: 'gemini',
    baseUrl: null,
    requiresBaseUrl: true,
    implemented: false,
    unavailableReason: 'Vertex requires Google service-account OAuth and project/location URLs. Not implemented.',
    docsUrl: 'https://cloud.google.com/vertex-ai/generative-ai/docs',
    models: [],
  },
  {
    id: 'cohere',
    name: 'Cohere',
    category: 'major',
    schema: 'openai_compatible',
    baseUrl: null,
    requiresBaseUrl: true,
    implemented: false,
    unavailableReason: 'Cohere uses its own /v2/chat request and response shape, which needs a native adapter.',
    docsUrl: 'https://docs.cohere.com/reference/chat',
    models: [],
  },
  {
    id: 'groq',
    name: 'Groq',
    category: 'inference',
    schema: 'openai_compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    requiresBaseUrl: false,
    implemented: true,
    docsUrl: 'https://console.groq.com/docs/api-reference',
    models: [
      { id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B', contextWindow: 131072, capabilities: [...CHAT, 'tools'] },
      { id: 'llama-3.1-8b-instant', name: 'Llama 3.1 8B', contextWindow: 131072, capabilities: [...CHAT, 'tools'] },
      { id: 'qwen-2.5-32b', name: 'Qwen 2.5 32B', contextWindow: 131072, capabilities: [...CHAT, 'tools'] },
    ],
  },
  {
    id: 'together',
    name: 'Together AI',
    category: 'inference',
    schema: 'openai_compatible',
    baseUrl: 'https://api.together.xyz/v1',
    requiresBaseUrl: false,
    implemented: true,
    docsUrl: 'https://docs.together.ai/reference',
    models: [
      { id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', name: 'Llama 3.3 70B Turbo', contextWindow: 131072, capabilities: [...CHAT, 'tools'] },
      { id: 'Qwen/Qwen2.5-72B-Instruct-Turbo', name: 'Qwen 2.5 72B Turbo', contextWindow: 32768, capabilities: [...CHAT, 'tools'] },
    ],
  },
  {
    id: 'fireworks',
    name: 'Fireworks AI',
    category: 'inference',
    schema: 'openai_compatible',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    requiresBaseUrl: false,
    implemented: true,
    docsUrl: 'https://docs.fireworks.ai/api-reference',
    models: [
      {
        id: 'accounts/fireworks/models/llama-v3p3-70b-instruct',
        name: 'Llama 3.3 70B',
        contextWindow: 131072,
        capabilities: [...CHAT, 'tools'],
      },
    ],
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    category: 'inference',
    schema: 'openai_compatible',
    baseUrl: 'https://api.cerebras.ai/v1',
    requiresBaseUrl: false,
    implemented: true,
    docsUrl: 'https://inference-docs.cerebras.ai',
    models: [
      { id: 'llama3.3-70b', name: 'Llama 3.3 70B', contextWindow: 128000, capabilities: [...CHAT, 'tools'] },
      { id: 'llama3.1-8b', name: 'Llama 3.1 8B', contextWindow: 128000, capabilities: [...CHAT, 'tools'] },
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    category: 'inference',
    schema: 'openai_compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    requiresBaseUrl: false,
    implemented: true,
    docsUrl: 'https://openrouter.ai/docs',
    models: [
      { id: 'openai/gpt-4o-mini', name: 'GPT-4o mini', contextWindow: 128000, capabilities: [...CHAT, 'tools'] },
      { id: 'anthropic/claude-3.5-sonnet', name: 'Claude 3.5 Sonnet', contextWindow: 200000, capabilities: [...CHAT, 'tools'] },
      { id: 'meta-llama/llama-3.3-70b-instruct', name: 'Llama 3.3 70B', contextWindow: 131072, capabilities: [...CHAT, 'tools'] },
    ],
  },
  {
    id: 'perplexity',
    name: 'Perplexity',
    category: 'inference',
    schema: 'openai_compatible',
    baseUrl: 'https://api.perplexity.ai',
    requiresBaseUrl: false,
    implemented: true,
    docsUrl: 'https://docs.perplexity.ai/api-reference',
    models: [
      { id: 'sonar', name: 'Sonar', contextWindow: 128000, capabilities: [...CHAT] },
      { id: 'sonar-pro', name: 'Sonar Pro', contextWindow: 200000, capabilities: [...CHAT] },
    ],
  },
  {
    id: 'huggingface',
    name: 'Hugging Face Inference',
    category: 'inference',
    schema: 'openai_compatible',
    baseUrl: 'https://router.huggingface.co/v1',
    requiresBaseUrl: false,
    implemented: true,
    docsUrl: 'https://huggingface.co/docs/inference-providers',
    models: [
      {
        id: 'meta-llama/Llama-3.3-70B-Instruct',
        name: 'Llama 3.3 70B',
        contextWindow: 131072,
        capabilities: [...CHAT, 'tools'],
      },
    ],
  },
  {
    id: 'ollama',
    name: 'Ollama (self-hosted)',
    category: 'local',
    schema: 'ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    requiresBaseUrl: false,
    implemented: true,
    docsUrl: 'https://github.com/ollama/ollama/blob/main/docs/api.md',
    models: [
      { id: 'llama3.2', name: 'Llama 3.2', contextWindow: 131072, capabilities: [...CHAT, 'tools'] },
      { id: 'qwen2.5', name: 'Qwen 2.5', contextWindow: 32768, capabilities: [...CHAT, 'tools'] },
      { id: 'mistral', name: 'Mistral', contextWindow: 32768, capabilities: [...CHAT] },
    ],
  },
  {
    id: 'vllm',
    name: 'vLLM (self-hosted)',
    category: 'local',
    schema: 'openai_compatible',
    baseUrl: null,
    requiresBaseUrl: true,
    implemented: true,
    docsUrl: 'https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html',
    models: [],
  },
  {
    id: 'lmstudio',
    name: 'LM Studio (self-hosted)',
    category: 'local',
    schema: 'openai_compatible',
    baseUrl: 'http://127.0.0.1:1234/v1',
    requiresBaseUrl: false,
    implemented: true,
    docsUrl: 'https://lmstudio.ai/docs/app/api',
    models: [],
  },
];

export function getCatalogProvider(id: string): CatalogProvider | undefined {
  return PROVIDER_CATALOG.find((provider) => provider.id === id);
}

/** Providers that a user can actually connect today. */
export function implementedProviders(): CatalogProvider[] {
  return PROVIDER_CATALOG.filter((provider) => provider.implemented);
}
