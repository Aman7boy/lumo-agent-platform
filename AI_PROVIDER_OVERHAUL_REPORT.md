# AI Provider Overhaul Report

Date: 2026-12-11
Branch: `freebuff/015a5b790c2d6b2550c48f66`

## Summary

The provider infrastructure was audited end to end. The five existing adapters are real
(they make real HTTP calls, parse real streaming responses and real tool calls). The missing
parts were a real provider catalog, real Gemini streaming, model capability metadata, and an
honest marketplace UI. Those are now added. Providers that need API styles we do not implement
are marked unavailable, never connected.

No mock, simulated or placeholder AI provider was found in production code, so none had to be
deleted. The one real defect that made a working provider look broken (a `success` vs `ok`
status mismatch in the UI) is fixed.

## Existing providers discovered

- `openai` — real OpenAI API adapter.
- `anthropic` — real Anthropic Messages adapter.
- `gemini` — real Gemini adapter.
- `ollama` — real, via Ollama's OpenAI-compatible endpoint.
- `openai_compatible` — real, generic OpenAI-compatible adapter.

## Fake providers removed or disabled

None found in the backend. Four providers that marketing listed but that had no working
integration are now explicitly cataloged as unavailable and cannot be created:
Azure OpenAI, AWS Bedrock, Google Vertex AI, Cohere.

## Providers implemented (adapter mapping)

| Catalog entry | Adapter | Status |
| --- | --- | --- |
| OpenAI | openai | IMPLEMENTED BUT NOT LIVE-API TESTED |
| Anthropic Claude | anthropic | IMPLEMENTED BUT NOT LIVE-API TESTED |
| Google Gemini | gemini (now streaming) | IMPLEMENTED BUT NOT LIVE-API TESTED |
| xAI Grok | openai-compatible | IMPLEMENTED BUT NOT LIVE-API TESTED |
| DeepSeek | openai-compatible | IMPLEMENTED BUT NOT LIVE-API TESTED |
| Mistral AI | openai-compatible | IMPLEMENTED BUT NOT LIVE-API TESTED |
| AI21 Labs | openai-compatible | IMPLEMENTED BUT NOT LIVE-API TESTED |
| Groq | openai-compatible | IMPLEMENTED BUT NOT LIVE-API TESTED |
| Together AI | openai-compatible | IMPLEMENTED BUT NOT LIVE-API TESTED |
| Fireworks AI | openai-compatible | IMPLEMENTED BUT NOT LIVE-API TESTED |
| Cerebras | openai-compatible | IMPLEMENTED BUT NOT LIVE-API TESTED |
| OpenRouter | openai-compatible | IMPLEMENTED BUT NOT LIVE-API TESTED |
| Perplexity | openai-compatible | IMPLEMENTED BUT NOT LIVE-API TESTED |
| Hugging Face Inference | openai-compatible | IMPLEMENTED BUT NOT LIVE-API TESTED |
| Ollama | ollama | IMPLEMENTED BUT NOT LIVE-API TESTED |
| vLLM | openai-compatible | IMPLEMENTED BUT NOT LIVE-API TESTED |
| LM Studio | openai-compatible | IMPLEMENTED BUT NOT LIVE-API TESTED |

## Providers not implemented

| Provider | Why |
| --- | --- |
| Azure OpenAI | Deployment-scoped URL and `api-version` parameter need a dedicated adapter. |
| AWS Bedrock | Needs AWS SigV4 signing. |
| Google Vertex AI | Needs service-account OAuth and project/location URLs. |
| Cohere | Uses its own `/v2/chat` request and response shape. |

These are returned by the catalog with `implemented: false` and are rejected by
`POST /api/providers/catalog/:id`.

## Custom provider and custom model functionality

`openai_compatible` already supported arbitrary base URLs, keys, headers, timeouts and
manually registered model ids. This is the custom-provider path and it is unchanged and
working. New: catalog connect accepts `models: string[]` to pick a subset, and capability
metadata is stored per model. vLLM, LM Studio and any private OpenAI-compatible endpoint use
this path. SSRF protection (`assertSafeUrl`), HTTPS/private-network rules, redirect rejection
and credential encryption already existed and still apply.

## Model catalog verification method

Models were added from provider documentation with stable, dated identifiers where the
provider publishes them. Context windows are included only where documented. Pricing is
deliberately omitted rather than invented. A catalog entry never proves the customer's key
can use that model: only "Test connection" and real execution do.

## Credential security

Unchanged and verified by reading: keys are encrypted with `encryptSecret`, stored as
`api_key_enc`, exposed only as `api_key_hint`, decrypted only server-side, scoped by org with
RLS. Test responses never echo keys.

## Agent execution changes

`server/services/chat.ts` already used the adapter interface for every turn. It still does.
Gemini now streams through the same interface, so its text arrives as deltas instead of one
block. No fake answers are returned on failure; errors surface as an `error` event and a
stored failed message.

## Streaming and tool-calling results

- OpenAI-compatible: streaming text, usage and tool-call assembly verified with a mock server.
- Anthropic: streaming text and usage verified with a mock server.
- Gemini: streaming text and usage verified with a mock server (new).
- Tool calling on Gemini is passed through as `functionDeclarations`/`functionCall`; not
  live-tested.

## Usage accounting

Provider-reported usage is recorded when returned (`tokens_in`/`tokens_out`). When a provider
does not report usage, the existing token estimate is used for metering. That estimate is an
estimate, not provider-reported data.

## Database changes

None. The existing `ai_providers` and `ai_models` tables already support everything needed
(`kind`, `base_url`, `capabilities`, encrypted keys, test status, failover, health). The new
catalog is code, not seed rows, so no migration is required and no data is deleted.

## Automated test results

`npx tsx tests/ai-providers.test.ts` → **21 passed, 0 failed**.
`npx tsc -p tsconfig.json --noEmit` → pass.
`npx tsc -p tsconfig.client.json --noEmit` → pass.

The tests cover: catalog invariants (unique ids, no models on unavailable entries, reasons
present), model discovery, streaming text order, usage extraction, tool-call assembly,
authentication error normalization, Anthropic SSE parsing and Gemini SSE parsing.

## Live API test results

None. No provider API keys are available in this environment, so no live call was made. Every
implemented provider is therefore "IMPLEMENTED BUT NOT LIVE-API TESTED", not "live".

## Known limitations

- Azure, Bedrock, Vertex and Cohere need native adapters before they can be offered.
- Gemini tool-calling is passed through but not live-tested.
- Model capability flags are documentation metadata; they are not enforced per request.
- The provider list endpoint still returns platform (`is_system`) providers to tenants read-only.
- Catalog model ids can drift as providers deprecate models; "Discover models" is the reliable refresh.

## Remaining tasks

1. Add native adapters for Azure OpenAI, Bedrock, Vertex and Cohere.
2. Run live connection tests for each implemented provider with real keys.
3. Enforce capability checks at agent save time (e.g. warn when an agent uses tools with a model
   whose catalog entry lacks `tools`).
4. Add a capability filter to the model catalog UI.
5. Add connection-test history (latency, error codes) beyond the single last-test fields.

## Production readiness assessment

The provider layer is honest and functional for the 17 implemented providers, with one
verified status bug fixed and real Gemini streaming added. It is ready for live testing with
customer keys. It is not yet "live-API tested" and should not be described as such until real
keys are used.
