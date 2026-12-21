# Lumo Universal Manual Configuration Implementation Report

Date: 2026-12-15
Branch: `freebuff/015a5b790c2d6b2550c48f66`

## 1. Summary

Lumo now has one shared configuration registry for non-AI external services. Every category in that registry supports manual configuration, multiple configurations, platform or organization scope, custom REST-style providers, encrypted secrets, masked credential hints, real backend connection tests, audit records and default selection.

The existing AI provider system was not replaced. It stays on the `ai_providers` table and the existing `/app/providers` page. That page was extended with edit, custom request format, custom headers, timeout, capabilities and custom model ID controls.

No secrets were exposed to frontend responses. The existing AES-256-GCM encryption architecture (`encryptJson` / `decryptJson`, `MASTER_KEY`) is reused. No second encryption system was added.

## 2. Configuration Areas Audited

The following screens, services and configuration storage were inspected before implementation:

| Area | Existing implementation found | Audit result |
| --- | --- | --- |
| AI providers and models | `ai_providers`, `ai_models`, `/api/providers`, `/app/providers` | Kept existing table and provider selection. Missing manual edit controls for headers, timeout, capabilities and adding custom model IDs. |
| Legacy voice providers and TTS | `voice_providers`, `voice_models`, `/api/voice`, Voice page | Kept existing rows and synthesis. Missing full manual STT and TTS configuration, provider-independent defaults and runtime fallback. |
| Speech-to-text | Legacy `stt_providers`, Telegram voice path, no public transcription route | Added generic STT providers plus a real transcription endpoint. Legacy STT remains as fallback. |
| Voice processing | No dedicated configuration store | Added voice-processing fields and limits metadata. Runtime enforcement is partial (see limitations). |
| Audio processing | No dedicated configuration store | Added configuration plus local validation or custom HTTP connection test. |
| OCR and documents | Built-in Tesseract, `OCR_HTTP_URL` environment contract, OCR settings modal | Added configured external/custom OCR providers. Existing local Tesseract stays available. |
| Embeddings | Organization legacy embedding provider setting, built-in lexical fallback | Added configured embedding provider fallback used by embedding calls. |
| Storage | Environment S3 or local disk driver | Added per-organization configured storage provider used by document and knowledge storage. |
| Email and SMTP | Resend SDK or SMTP environment helper; delivery OTP used environment provider | Added Resend, SMTP, custom REST and generic HTTP email providers with real connection tests. Delivery OTP now tries the organization or platform configured email provider. |
| WhatsApp | Meta Cloud credentials in environment/legacy settings | Added configuration and connection test adapters. Not moved into the universal runtime resolver. |
| Telegram | Legacy `telegram_bots` and Telegram Center | Added reusable provider configuration and `getMe` test. Legacy Telegram Center remains unchanged. |
| Integrations and Composio | Integration Center with existing connections | Kept existing Integration Center and composio platform handling. Added generic custom integration configuration and test. |
| Browser automation and Playwright | Browser settings and client tools | Added configuration and real local/CDP Playwright launch test. |
| Vector databases | No generic vector database settings page | Added Pinecone, Qdrant, Weaviate and custom vector store configuration with real tests. |
| Database connections | Lumo database only | Added PostgreSQL `SELECT 1` test and database HTTP proxy configuration. No agent tool uses these connections yet. |
| Image generation / understanding, video, notifications, search, maps, monitoring, webhooks, payments, other | Some provider-specific environment paths existed, no common manual registry | Added shared configuration and real connection tests. Where no runtime consumer exists, this is configuration plus test only and is marked partial below. |
| Admin integration / platform console | Owner-only admin routes and tabs | Added owner-only platform configuration API and page. |
| Organization audit log | Existing `audit_logs` and `/api/orgs/current/audit` | Added configuration create, update, delete, test and default audit actions. |

## 3. Configuration Areas Updated

| Area | Update |
| --- | --- |
| AI providers | Added edit modal, key rotation without exposing old key, custom headers, request timeout, capabilities, custom request format (OpenAI-compatible, Anthropic, Gemini, Ollama), `+ Add Custom Provider` label and custom model ID input per provider. |
| Voice page | Added embedded configuration manager for STT, TTS, voice processing and audio processing. |
| Service configuration page | New `/app/configuration` page with category list, cards, completeness, status, last error, test, activate/deactivate, enable/disable, default, edit, delete and add-another actions. |
| Platform configuration page | New `/app/admin/configuration` page under the owner console Configuration tab. |
| Documents page | Added a "Configure OCR providers" link to `/app/configuration?category=ocr`. |
| Knowledge page | Added a "Configure embeddings" link and status that reports configured provider usage. |
| Navigation and routes | Added "Service configuration" navigation item, routes and admin tab. |
| Backend API | Added `/api/configuration` tenant routes and `/api/admin/configuration` platform-owner routes. |
| Runtime services | Wired configured providers into STT, TTS, OCR, embeddings and storage. Added configured email fallback for delivery OTP. |

## 4. Fields Added per Provider Category

All categories also receive dynamic form controls based on field type: text, password, URL, number, boolean, select, multi-select, JSON, key/value parameters, textarea and custom HTTP headers. Common test fields (`testPath`, `testMethod`), extra parameters (`params`) and `timeoutMs` are present in every category.

| Category | Provider types / adapters | Added fields |
| --- | --- | --- |
| Speech-to-Text (`stt`) | `openai`, `deepgram`, `google`, `assemblyai`, `custom_rest` | baseUrl, apiKey, apiSecret, modelId, language, audioFormat, region, requestFormat, audioField, responseTextPath, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |
| Text-to-Speech (`tts`) | `openai`, `elevenlabs`, `google`, `deepgram`, `cartesia`, `custom_rest` | apiKey, apiSecret, modelId, voiceId, language, outputFormat, sampleRate, speed, baseUrl, requestFormat, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |
| Voice processing | `builtin`, `custom_rest` | baseUrl, inputFormat, outputFormat, transcriptionLanguage, maxAudioMb, maxDurationSeconds, retries, concurrency, apiKey, testPath, testMethod, params, timeoutMs |
| Audio processing | `builtin`, `custom_rest`, `generic_http` | baseUrl, apiKey, modelId, inputFormat, outputFormat, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |
| OCR | `tesseract`, `http`, `custom_rest` | baseUrl, apiKey, apiSecret, path, modelId, languages, formats, requestFormat, fileField, responseTextPath, maxPages, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |
| Image generation | `openai_compatible`, `custom_rest`, `generic_http` | baseUrl, apiKey, apiSecret, modelId, defaultSize, outputFormat, requestFormat, path, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |
| Image understanding | `openai_compatible`, `anthropic`, `gemini`, `custom_rest`, `generic_http` | baseUrl, apiKey, apiSecret, modelId, maxImageMb, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |
| Video processing | `custom_rest`, `generic_http` | baseUrl, apiKey, apiSecret, modelId, maxDurationSeconds, outputFormat, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |
| Embeddings | `openai_compatible`, `custom_rest` | baseUrl, apiKey, apiSecret, modelId, dimensions, batchSize, path, requestFormat, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |
| Vector database | `pinecone`, `qdrant`, `weaviate`, `custom_rest`, `generic_http` | baseUrl, apiKey, apiSecret, indexName, namespace, dimensions, region, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |
| Database connections | `postgresql`, `custom_rest` | connectionUrl, sslMode, schema, maxConnections, apiKey, authMode, baseUrl, testPath, testMethod, params, timeoutMs |
| Email and SMTP | `resend`, `smtp`, `custom_rest`, `generic_http` | baseUrl, apiKey, apiSecret, smtpHost, smtpPort, smtpSecure, smtpUser, smtpPassword, fromAddress, fromName, domain, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |
| WhatsApp Business | `meta_cloud`, `custom_rest` | baseUrl, phoneNumberId, wabaId, accessToken, appSecret, verifyToken, graphVersion, apiKey, authMode, testPath, testMethod, params, timeoutMs |
| Telegram bots | `bot_api`, `custom_rest` | baseUrl, botToken, webhookSecret, apiKey, testPath, testMethod, params, timeoutMs |
| External integrations / Composio | `custom_rest`, `generic_http` | baseUrl, apiKey, apiSecret, authMode, authHeaderName, authQueryParam, capabilitiesText, testPath, testMethod, params, timeoutMs |
| Browser automation / Playwright | `playwright_local`, `playwright_cdp` | baseUrl, remoteCdpUrl, engine, executablePath, headless, maxConcurrency, maxDurationMs, testPath, testMethod, params, timeoutMs |
| Storage | `s3`, `local_disk`, `custom_rest`, `generic_http` | endpoint, region, bucket, accessKeyId, secretAccessKey, forcePathStyle, localPath, baseUrl, apiKey, authMode, testPath, testMethod, params, timeoutMs |
| Webhooks and API connections | `generic_http`, `custom_rest` | baseUrl, apiKey, apiSecret, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |
| Payment providers | `stripe`, `paypal`, `custom_rest`, `generic_http` | baseUrl, apiKey, apiSecret, publishableKey, webhookSecret, currency, mode, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |
| Notification services | `generic_http`, `custom_rest` | baseUrl, apiKey, apiSecret, channel, senderId, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |
| Search providers | `generic_http`, `custom_rest` | baseUrl, apiKey, apiSecret, indexId, region, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |
| Maps and geolocation | `generic_http`, `custom_rest` | baseUrl, apiKey, apiSecret, region, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |
| Monitoring and error reporting | `sentry`, `generic_http`, `custom_rest` | baseUrl, apiKey, apiSecret, projectId, region, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |
| Other service | `generic_http`, `custom_rest` | baseUrl, apiKey, apiSecret, authMode, authHeaderName, authQueryParam, testPath, testMethod, params, timeoutMs |

## 5. Custom Provider Capabilities

Every category has `+ Add Custom Provider` and `Configure manually` controls. A custom provider can set:

- Custom name and description
- Provider category and provider type / adapter
- API key, API secret, password, token or other arbitrary secret keys
- Base URL / API endpoint
- Model ID, voice ID, region, language and other category values
- Request format where the adapter supports multiple body shapes
- Additional custom HTTP headers with encrypted values
- Additional key/value request parameters
- Supported capabilities as comma-separated labels
- Documentation URL
- Connection test path and HTTP method
- Request timeout
- A custom model ID for AI providers

Every empty state explains what to configure. Every provider selector offers custom entry. The dynamic forms render validation messages beside the form and block saving when required fields are missing.

## 6. Security and Encryption Implementation

- Secrets use the existing `encryptJson` / `decryptJson` AES-256-GCM envelope. No second encryption system exists.
- API keys, secrets, SMTP passwords, database URLs, storage secret keys and custom HTTP header values are encrypted at rest.
- Custom header values are stored inside the same encrypted envelope under the `__headers` key. Header names are stored separately for display only.
- Public API responses contain only masked hints (`secretHints`, `headerHints`) and header names. They never contain raw secret or header values.
- Editing with a blank secret field keeps the saved secret. A secret is replaced only when a new value is supplied, or removed only when an explicit clear key is sent.
- Existing encrypted AI provider credentials and legacy voice/STT credentials were not migrated, overwritten or re-encrypted.
- Duplicate provider names in the same scope and category return HTTP 409 and never overwrite an existing row.
- Configuration changes to adapter, base URL, config, secrets, headers or category reset the test result and deactivate the provider. The provider must pass a new test before activation or default selection.
- A provider is operational only when it is enabled, active and has `last_test_status = 'ok'`.
- Audit actions: `configuration.provider_created`, `configuration.provider_updated`, `configuration.provider_updated_requires_retest`, `configuration.provider_deleted`, `configuration.provider_tested`, `configuration.default_selected`.
- Audit metadata contains category, name, adapter, changed field names and test outcome. It never contains keys, passwords or header values.
- Server logs and frontend responses do not print secrets.
- Tenant access to platform providers is read-only. The backend rejects tenant update, delete, default and test attempts on platform rows with HTTP 403.

## 7. Database Changes

Migration: `server/db/migrations/034_universal_configuration.sql`

- Created `service_providers`:
  - `id`, nullable `org_id` (null means platform-wide), category, name, adapter, description, `base_url`, JSON config, encrypted secrets, masked secret hints, header names, masked header hints, capabilities, docs URL, enabled/active flags, last test status/error/details/latency/time, created/updated by, version, timestamps.
- Created `service_provider_defaults`:
  - scope (`org_id` nullable), category, provider ID, updated by, updated time.
- Added unique index `service_providers_scope_name_idx` on scope + category + lower(name).
- Added category and scope/category indexes.
- Added unique default index on scope + category.
- Enabled and forced row-level security on both tables.
- Added tenant isolation policies allowing reads of own organization rows and platform rows, writes only for own organization or platform admin.
- Granted table access to `nexus_app`.
- Extended `usage_records.kind` check to include `stt_minutes`.
- Migration 034 is applied to the development database and verified in `schema_migrations` with both tables present.

## 8. Tenant Isolation Verification

Verified by automated test `tests/configuration.test.ts`:

- Tenant B cannot list Tenant A's organization providers.
- Tenant B receives HTTP 404 when reading, editing, deleting or testing Tenant A's provider ID.
- Tenant B can read platform providers with masked secret hints only.
- Tenant B cannot edit, delete, set default or test platform providers (HTTP 403).
- Non-owner Tenant B receives HTTP 403 on platform configuration list and create routes.
- Organization default STT overrides platform default STT for that tenant.
- Tenant with no own STT resolves the platform default STT.
- Platform and organization secret values never appear in list, detail, test or audit responses.
- Database RLS is present for both new tables.

## 9. Runtime Integration Verification

| Runtime path | Integration | Verification |
| --- | --- | --- |
| AI agent chat | Existing AI providers table; new UI edits headers, timeout, capabilities, custom model IDs | Existing API and runtime regression suites pass. New edit UI is typechecked and built but not visually inspected. |
| STT | Default operational configured STT provider used by `resolveSttProvider`, `transcribeForOrg` and Telegram voice path. New `POST /api/voice/stt/transcribe` uses it. | Tested against a real local HTTP mock: provider config, test probe, transcription endpoint and custom header preservation passed. |
| TTS | Agent synthesis falls back to default operational configured TTS provider when no legacy voice is set. | Tested: `/api/voice/synthesize` with an agent returned audio from the configured local mock TTS. |
| OCR | Configured HTTP/custom REST OCR provider used by HTTP OCR adapter and document capabilities. | Tested: real connection test against local mock OCR and capabilities label. Full document processing job with a configured external OCR endpoint was not run. |
| Embeddings | `embedTexts` falls back to configured embedding provider when no legacy provider is chosen. | Tested: connection test, knowledge embedding status and knowledge search call reached the local mock embeddings endpoint. |
| Storage | `storageFor(orgId)` resolves configured local or S3 storage and falls back to server default. | Tested: local storage connection test and knowledge upload wrote to the configured folder. S3 path was not live-tested. |
| Email | `sendEmailForOrg` for delivery OTP and platform email fallback use configured email provider when available. | SMTP connection test (`EHLO` + `AUTH LOGIN`) passed with zero messages sent. Actual delivery OTP send through the API was not run. |
| Voice processing | The default active, tested `voice_processing` provider sets enforced limits for transcription: maximum audio size, maximum duration, input format, default transcription language and retry count. The safe hard ceiling (25 MB, 300 s) can never be exceeded. Effective limits are returned by `/api/voice/status` and used by the shared `transcribeForOrg` path. Over-length audio is rejected on the shared transcription path from an optional `durationSeconds` value or from a WAV header when present, and on the Telegram voice path before download when Telegram supplies the duration. | Tested against local HTTP mock: limits saved, real validation test passed, effective limits shown, oversized audio rejected before the STT provider was called, over-length `durationSeconds` rejected, over-length WAV rejected from its header, at-limit WAV accepted, configured language sent to STT, Telegram over-limit voice message rejected before download or STT, and Telegram at-limit voice message proceeded to download and transcription. Non-WAV uploads without `durationSeconds` cannot be measured from the raw buffer. |
| Audio processing | When an operational `audio_processing` custom REST provider exists, its returned audio is sent to STT instead of the original upload. | Tested: connection test, then transcription request confirmed the mock STT received the processed audio bytes. |
| WhatsApp Business | A delivery WhatsApp channel can connect with the default active, tested WhatsApp provider instead of channel credentials (API or delivery UI "Use configured provider"). Channel verification, webhook challenge, webhook signature checks and replies use the configured provider. Inline channel credentials still work unchanged. | Tested against local mock: provider test, channel connection through configured provider, verify token challenge, rejection of missing/invalid webhook signature, and a valid signed inbound webhook that ran the agent with a mock AI provider and sent the reply through the configured WhatsApp provider. Live Meta delivery was not tested. |
| Telegram bots | A delivery Telegram channel can connect with the default active, tested Telegram bot provider instead of a channel bot token (API or delivery UI "Use configured provider"). `getMe`, `setWebhook`, webhook secret checks and replies use the configured provider. Inline bot tokens and the separate Telegram Center bot registry still work unchanged. | Tested against local mock: provider test, channel connection and webhook registration through configured provider, wrong webhook secret rejected, and a valid-secret webhook that ran the agent with a mock AI provider and sent the reply through the configured Telegram provider. Live Telegram delivery was not tested. Telegram Center bots still use their own per-bot tokens. |
| Browser automation & Playwright | The default active, tested `browser_automation` provider supplies the engine, headless mode, executable path, CDP URL, maximum concurrency and maximum duration for browser health checks, workflow browser steps, live agent browser sessions and scraping. Environment settings remain the defaults when no provider is configured. | Tested with a real firefox launch: provider connection test, health endpoint reporting the configured engine and limits, a workflow browser step that opened a page and asserted its title with reported engine `firefox` (environment preferred `chromium` only), and a workflow stopped at the configured 3000 ms limit. CDP connection and a custom executable path follow the same launch path; the CDP path was not live-tested with a remote browser, and executable path was not tested with a second binary. |
| Database, vector DB, payments, image/video, monitoring and other categories | Connection test adapters exist for some; no runtime consumer yet. | Not live-tested in this run; credentials or external services were absent. These categories are still configuration and connection-test only. |

## 10. Connection Testing Results

Connection tests run on the backend against the real protocol or endpoint. They never mark a provider as connected because a key exists.

Tested with real local protocol servers in `tests/configuration.test.ts`:

- STT custom REST JSON/base64 probe: passed, sent 0.2s silent WAV, checked auth and custom header.
- TTS custom REST probe: passed, synthesized a short clip.
- Embeddings probe: passed, sent text and read vectors.
- OCR probe: passed, posted 1x1 PNG and read text.
- Local disk storage probe: passed, wrote, read and deleted a file.
- SMTP probe: passed, real TCP connection, EHLO and AUTH LOGIN; no email sent.
- Custom REST generic provider: passed with API key header and custom header.
- Voice processing limits validation: passed with the configured 1 MB / 5 s limits.
- Audio processing custom REST probe: passed with Bearer auth and mock health endpoint.
- WhatsApp Graph API verification: passed against local mock (`GET /whatsapp/123456789` with Bearer token).
- Telegram Bot API `getMe` and `setWebhook`: passed against local mock.
- Failure case: HTTP 401 from mock service returned HTTP 502 test result with the 401 reason and stored last error.
- Incomplete configuration: failed validation with missing required field list.
- Input errors: missing base URL produced a clear validation error.
- Duplicate configuration name: rejected with HTTP 409.

Billable-test limits are shown in the UI and test messages for STT, TTS, OCR and embeddings. These probes can count as small billable requests with a live vendor.

Not live-tested because no vendor credentials or external services were available in this environment:

- OpenAI, Deepgram, Google, AssemblyAI STT.
- OpenAI, ElevenLabs, Google, Deepgram, Cartesia TTS.
- Resend email, real SMTP host.
- S3, R2, MinIO storage.
- Pinecone, Qdrant, Weaviate.
- PostgreSQL external connection.
- Stripe, PayPal, Sentry, WhatsApp Graph API, Telegram Bot API.
- Playwright real browser launch or remote CDP.

These adapters exist but are classified as implemented but not live-tested.

## 11. Automated Test Results

| Check | Result |
| --- | --- |
| `npm run typecheck` | Passed, exit 0 |
| `npm run build` | Passed, exit 0, Vite build and server TypeScript compile succeeded |
| `npm run test:configuration` | 81 passed, 0 failed |
| `npm run test:api` | 163 passed, 0 failed |
| `npm run test:runtime` | 136 passed, 0 failed |
| Migration 034 on development DB | Applied and verified: `service_providers`, `service_provider_defaults` present |

The new configuration test runs the real API with PGlite and local HTTP and SMTP servers. It covers catalog, fields, CRUD, duplicate conflict, masking, key rotation, retest rules, activation, default selection, real tests, failure reporting, audit logging, tenant isolation, platform fallback, STT transcription, TTS fallback, embeddings search, OCR capabilities, storage upload, SMTP login, audio processing before STT, voice processing limits and language (including shared transcription duration rejection and Telegram voice duration limits), WhatsApp configured-provider channel runtime (including a valid signed webhook with an outbound reply), Telegram configured-provider channel runtime (including a valid-secret webhook with an outbound reply), and browser automation runtime (real firefox launch, health limits, workflow execution and duration limit). The browser part needs a Playwright firefox binary and the OS libraries under `vendor/playwright-libs`; the test adds that library path itself.

## 12. Status Classification

### Implemented and tested

- Shared configuration catalog for 24 non-AI service categories with dynamic fields and adapters.
- Configuration CRUD, duplicate protection, masked credential hints, secret encryption envelope, header encryption, key rotation and retest rules.
- Real connection tests for STT, TTS, OCR, embeddings, local storage, SMTP and generic HTTP against local protocol mock servers.
- Runtime use of configured providers for STT transcription, TTS agent fallback, embeddings search, local storage upload and OCR capability reporting.
- Voice processing runtime limits (audio size, duration, input format, default transcription language, retries) with the 25 MB / 300 s hard ceiling, including shared transcription duration rejection and Telegram voice-limit tests.
- Audio processing custom REST processor applied before STT.
- WhatsApp and Telegram delivery channel runtime through configured providers, including verification, webhook checks and sending paths.
- Browser automation runtime through the configured provider for engine, headless mode, executable path, CDP URL, concurrency and duration limits.
- Platform provider and default management by platform owner.
- Tenant isolation and platform read-only enforcement.
- Configuration audit actions.
- Migration 034.

### Implemented but not live-tested

- Provider-specific adapters for OpenAI, Deepgram, Google, AssemblyAI, ElevenLabs, Cartesia, Resend, S3, Pinecone, Qdrant, Weaviate, PostgreSQL, Stripe, PayPal, Sentry, WhatsApp Graph API and Telegram Bot API.
- Playwright local and CDP connection tests.
- Configured email sending through delivery OTP and platform fallback.
- Configured OCR document pipeline end to end.
- New configuration and AI provider edit UI in a browser (no visual browser check was run; typecheck and production build passed).

### Partially implemented

- Voice processing: `maxAudioMb`, `inputFormat`, `transcriptionLanguage`, `retries` and `maxDurationSeconds` are enforced on transcription. Duration is checked from `durationSeconds` supplied to `/api/voice/stt/transcribe` or from a WAV header; other formats without `durationSeconds` cannot be measured from the raw buffer. The Telegram voice path checks the Telegram duration before download and passes it to the shared path. `concurrency` is stored but not used to queue transcription jobs.
- WhatsApp and Telegram: the delivery channel path uses the configured provider. The separate Telegram Center bot registry still uses per-bot tokens, and legacy per-channel WhatsApp/Telegram credentials still take precedence when they are present on a channel. Email auth emails from the server environment are still used when no configured email fallback applies.
- Browser automation: configured provider values apply to health checks, workflow steps, live agent sessions and scraping. The `playwright_cdp` connection uses the same launch path and SSRF check, but it was not live-tested against a real remote Chrome endpoint. Download size, step count, page count and live-session TTL remain server environment settings because they are not catalog fields.
- AI provider custom request formats are available for creating providers; advanced custom AI request body mapping is not implemented beyond the supported adapter kinds.

### Categories with no runtime consumer yet

These categories can be configured, store secrets encrypted, and run a real connection test where an adapter exists, but no Lumo runtime feature uses their credentials yet:

- Image generation
- Image understanding
- Video processing
- Vector database
- Database connections
- External integrations & Composio (the built-in Integration Center is separate)
- Webhooks & API connections
- Payment providers
- Notification services
- Search providers
- Maps & geolocation
- Monitoring & error reporting
- Other service

### Not implemented

- A universal runtime consumer for categories that have no Lumo feature using them yet (payments execution, maps calls, search calls, notification sends, video or image processing jobs, external database tools).
- Automatic migration of legacy STT, voice, Telegram, WhatsApp or AI provider rows into the generic registry. Legacy rows remain untouched and continue to work.

### Blocked by missing credentials or external service

- Live validation of all third-party hosted providers listed in section 10.
- Billable vendor-side confirmation for STT, TTS, OCR and embeddings.
- S3, PostgreSQL, vector database, payment, messaging and monitoring live connection tests.

## 13. Remaining Limitations and Notes

- The test suite uses real local HTTP and SMTP servers, not mocked service responses. External vendor behavior still needs live tests with real credentials.
- Existing legacy configuration screens and credentials were preserved. This avoids data loss and avoids silently overwriting working providers.
- Platform rows are global and read-only to tenant admins.
- The new UI was built and typechecked but was not visually inspected in a browser during this run. Review these screens before release: `/app/configuration`, `/app/admin/configuration`, the Voice page embedded configuration section, the Documents "Configure OCR providers" button, the Knowledge embeddings link, and AI provider Edit / custom provider fields.
