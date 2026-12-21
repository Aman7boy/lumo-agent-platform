import { config } from '../config.js';
import { requestJson } from '../lib/http.js';
import { ApiError } from '../lib/errors.js';
import { configFromRow } from './ai/index.js';
import { resolveEmbeddingModel } from './providers.js';
import { tryResolveRuntimeProvider } from './configuration.js';
import { embedWithProvider } from './configuration-adapters.js';

export interface EmbeddingResult {
  vectors: number[][];
  tokens: number;
  source: string;
}

export function toVectorLiteral(vector: number[]): string {
  return `[${vector.map((value) => (Number.isFinite(value) ? value.toFixed(6) : '0')).join(',')}]`;
}

function l2Normalise(vector: number[]): number[] {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum);
  if (!norm) return vector;
  return vector.map((value) => value / norm);
}

/** Ensures every embedding fits the single pgvector column dimension. */
export function normaliseDimension(vector: number[]): number[] {
  const dim = config.embeddings.dim;
  if (vector.length === dim) return l2Normalise(vector);
  if (vector.length > dim) return l2Normalise(vector.slice(0, dim));
  return l2Normalise([...vector, ...new Array(dim - vector.length).fill(0)]);
}

function hashToken(token: string): number {
  let hash = 2166136261;
  for (let i = 0; i < token.length; i += 1) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Built-in lexical embedding so knowledge search works with no external
 * provider configured. Deterministic hashed bag-of-words with sublinear term
 * frequency. Semantic quality is lower than a hosted embedding model; the UI
 * states this and lets the workspace switch to a provider embedding model.
 */
export function localEmbedding(text: string): number[] {
  const dim = config.embeddings.dim;
  const vector = new Array(dim).fill(0);
  const tokens = text.toLowerCase().match(/[a-z0-9][a-z0-9_'-]*/g) ?? [];
  if (!tokens.length) return vector;
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  for (const [token, count] of counts) {
    const hash = hashToken(token);
    const index = hash % dim;
    const sign = hash % 2 === 0 ? 1 : -1;
    vector[index] += sign * (1 + Math.log(count));
  }
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const bigram = `${tokens[i]} ${tokens[i + 1]}`;
    const hash = hashToken(bigram);
    vector[hash % dim] += (hash % 2 === 0 ? 1 : -1) * 0.5;
  }
  return l2Normalise(vector);
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export async function embedTexts(orgId: string, texts: string[]): Promise<EmbeddingResult> {
  if (!texts.length) return { vectors: [], tokens: 0, source: 'none' };
  const configured = await resolveEmbeddingModel(orgId);
  if (!configured) {
    // Universal configuration: use the default active, tested embedding provider.
    const runtime = await tryResolveRuntimeProvider(orgId, 'embeddings');
    if (runtime) {
      try {
        const result = await embedWithProvider(runtime, texts);
        return {
          vectors: result.vectors.map((vector) => normaliseDimension(vector)),
          tokens: result.tokens,
          source: `${runtime.name}:${String(runtime.config.modelId ?? '')}`,
        };
      } catch (error) {
        throw ApiError.upstream(`Embedding provider failed: ${(error as Error).message}`);
      }
    }
    return {
      vectors: texts.map((text) => localEmbedding(text)),
      tokens: texts.reduce((sum, text) => sum + estimateTokens(text), 0),
      source: 'builtin',
    };
  }

  const { provider, model } = configured;
  const providerConfig = configFromRow(provider);
  if (providerConfig.kind !== 'openai' && providerConfig.kind !== 'openai_compatible') {
    // Only OpenAI-compatible providers expose the /embeddings contract.
    return {
      vectors: texts.map((text) => localEmbedding(text)),
      tokens: texts.reduce((sum, text) => sum + estimateTokens(text), 0),
      source: 'builtin',
    };
  }

  const response = await requestJson(`${providerConfig.baseUrl.replace(/\/+$/, '')}/embeddings`, {
    method: 'POST',
    headers: {
      ...(providerConfig.apiKey ? { authorization: `Bearer ${providerConfig.apiKey}` } : {}),
      ...providerConfig.extraHeaders,
    },
    body: { model, input: texts },
    timeoutMs: providerConfig.timeoutMs,
  });
  if (!response.ok) {
    throw ApiError.upstream(
      `Embedding provider rejected the request (${response.status}): ${
        response.data?.error?.message ?? response.text.slice(0, 200)
      }`,
    );
  }
  const items = response.data?.data;
  if (!Array.isArray(items) || items.length !== texts.length) {
    throw ApiError.upstream('Embedding provider returned an unexpected payload');
  }
  return {
    vectors: items.map((item: any) => normaliseDimension(item.embedding ?? [])),
    tokens: Number(response.data?.usage?.prompt_tokens ?? texts.reduce((sum, text) => sum + estimateTokens(text), 0)),
    source: `${provider.name}:${model}`,
  };
}

export async function embedOne(orgId: string, text: string): Promise<{ vector: number[]; tokens: number; source: string }> {
  const result = await embedTexts(orgId, [text]);
  return { vector: result.vectors[0] ?? new Array(config.embeddings.dim).fill(0), tokens: result.tokens, source: result.source };
}
