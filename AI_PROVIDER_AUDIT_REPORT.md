# AI Provider Audit Report

Date: 2026-12-11
Scope: `server/services/ai/*`, `server/services/providers.ts`, `server/routes/providers.ts`, `server/services/chat.ts`, `src/pages/providers.tsx`, migrations `002_agents.sql` and `016_provider_failover.sql`.

## Method

I read every AI-related server module, route, migration and the provider UI, then ran the
adapters against a local mock HTTP server (`tests/ai-providers.test.ts`). No paid provider
API was called, so no provider is claimed as live-tested.

## What exists

| Component | Location | State |
| --- | --- | --- |
| Adapter interface | `server/services/ai/types.ts` | Real. Streaming events, tool calls, usage, discovery, test. |
| OpenAI adapter | `server/services/ai/openai.ts` | Real. Chat completions SSE, tool calls, usage, model list. |
| Anthropic adapter | `server/services/ai/anthropic.ts` | Real. Messages API SSE, tool use, usage, model list. |
| Gemini adapter | `server/services/ai/gemini.ts` | Real, but before this change it was **not streaming** (non-streaming `generateContent`). |
| Ollama | `openai.ts` (kind `ollama`) | Real. Uses Ollama's OpenAI-compatible endpoint. |
| Custom OpenAI-compatible | `openai.ts` (kind `openai_compatible`) | Real. |
| Provider CRUD + credentials | `server/services/providers.ts` | Real. Encrypted at rest, masked hints, tenant scope. |
| Agent execution | `server/services/chat.ts` | Real. Streams, tools, approvals, usage. No mock answers. |
| Provider table | `002_agents.sql`, `016_provider_failover.sql` | Real. `kind` limited to 5 real adapter kinds. |

## Classification of every provider previously visible

The application previously offered exactly five connectable kinds. All five are backed by
real adapters:

| Provider (kind) | Classification |
| --- | --- |
| OpenAI (`openai`) | REAL AND FUNCTIONAL |
| Anthropic (`anthropic`) | REAL AND FUNCTIONAL |
| Google Gemini (`gemini`) | REAL BUT INCOMPLETE (no streaming) |
| Ollama (`ollama`) | REAL AND FUNCTIONAL |
| OpenAI-compatible (`openai_compatible`) | REAL AND FUNCTIONAL |

No mock, simulated or placeholder AI provider exists in the backend. Searches for
`mock|fake|simulat|placeholder` under `server/` found only integration placeholders and OCR
rasterisation, not AI providers.

## Defects found

1. **Status mismatch**: the provider UI compared `last_test_status === 'success'`, but the
   database stores `'ok'`. A passing test was shown as "not tested" and the "Verified" count
   stayed at 0. Fixed.
2. **Gemini did not stream**: it used non-streaming `generateContent`. Fixed with real SSE
   (`streamGenerateContent?alt=sse`).
3. **No provider catalog**: the UI only had a generic "Add provider" form. Providers named
   in marketing (Groq, DeepSeek, OpenRouter, …) had no presets, so users could not easily
   connect them and could enter wrong URLs. Fixed with a curated catalog.
4. **No capability metadata**: `ai_models.capabilities` existed but was never written except
   for embeddings. Fixed: catalog models carry `chat/streaming/tools/vision/reasoning/embeddings`.
5. **No honest availability state**: nothing distinguished "implemented" from "not yet
   implemented". Fixed: unavailable providers are returned with a reason and cannot be created.

## Not fake, but not implemented

Azure OpenAI, AWS Bedrock, Google Vertex AI and Cohere need authentication or request shapes
that the current adapters do not implement. They are now cataloged as `implemented: false`
with a reason and are rejected by the create endpoint. They are never shown as connectable.
