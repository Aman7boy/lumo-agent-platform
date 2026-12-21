/**
 * Shared, provider-independent configuration catalog.
 * Used by the backend registry and the frontend dynamic forms.
 * Fields are metadata only. Secrets are never stored on the client.
 */

export type ConfigFieldType =
  | 'text'
  | 'password'
  | 'url'
  | 'number'
  | 'boolean'
  | 'select'
  | 'multiselect'
  | 'json'
  | 'keyvalue'
  | 'textarea';

export interface ConfigFieldOption {
  value: string;
  label: string;
}

export interface ConfigField {
  key: string;
  label: string;
  type: ConfigFieldType;
  required?: boolean;
  /** Required only for these adapter ids. */
  requiredForAdapters?: string[];
  secret?: boolean;
  placeholder?: string;
  description?: string;
  example?: string;
  options?: ConfigFieldOption[];
  min?: number;
  max?: number;
  step?: number;
  adapters?: string[];
  defaultValue?: string | number | boolean | string[];
}

export interface ConfigAdapter {
  id: string;
  label: string;
  description: string;
}

export interface ConfigCategory {
  id: string;
  label: string;
  description: string;
  /** wired: has a runtime consumer in Lumo. configurable: configuration + real test. */
  runtime: 'wired' | 'configurable';
  runtimeNote?: string;
  adapters: ConfigAdapter[];
  fields: ConfigField[];
}

const AUTH_MODES: ConfigFieldOption[] = [
  { value: 'bearer', label: 'Bearer token (Authorization: Bearer …)' },
  { value: 'api_key_header', label: 'API key header' },
  { value: 'query_param', label: 'API key query parameter' },
  { value: 'basic', label: 'HTTP Basic (username + password)' },
  { value: 'none', label: 'No authentication' },
];

const COMMON_TAIL: ConfigField[] = [
  { key: 'testPath', label: 'Connection test path', type: 'text', placeholder: '/models or /v1/health', description: 'Optional path appended to the base URL for the connection test. Leave empty to call the base URL itself.' },
  { key: 'testMethod', label: 'Connection test method', type: 'select', defaultValue: 'GET', options: [{ value: 'GET', label: 'GET' }, { value: 'POST', label: 'POST' }, { value: 'HEAD', label: 'HEAD' }] },
  { key: 'params', label: 'Additional parameters', type: 'keyvalue', description: 'Extra non-secret parameters passed to the provider. Use the headers section for custom HTTP headers.' },
  { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', min: 1000, max: 300000, defaultValue: 30000 },
];

function field(partial: ConfigField): ConfigField {
  return partial;
}

function authFields(): ConfigField[] {
  return [
    field({ key: 'apiKey', label: 'API key', type: 'password', secret: true, placeholder: 'Enter the provider API key', description: 'Encrypted at rest. Leave blank when editing to keep the saved value.' }),
    field({ key: 'apiSecret', label: 'API secret', type: 'password', secret: true, placeholder: 'Only if the provider requires it', description: 'Encrypted at rest. Leave blank when editing to keep the saved value.' }),
    field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES }),
    field({ key: 'authHeaderName', label: 'Auth header name', type: 'text', placeholder: 'X-API-Key', adapters: ['custom_rest', 'generic_http'], description: 'Used when the authentication method is "API key header".' }),
    field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text', placeholder: 'key', adapters: ['custom_rest', 'generic_http'], description: 'Used when the authentication method is "API key query parameter".' }),
  ];
}

function genericCategory(
  id: string,
  label: string,
  description: string,
  adapters: ConfigAdapter[],
  fields: ConfigField[],
  runtime: 'wired' | 'configurable' = 'configurable',
  runtimeNote?: string,
): ConfigCategory {
  return {
    id,
    label,
    description,
    runtime,
    runtimeNote,
    adapters,
    fields: [
      field({ key: 'baseUrl', label: 'Base URL / API endpoint', type: 'url', requiredForAdapters: id === 'ocr' ? ['http', 'custom_rest', 'generic_http'] : ['custom_rest', 'generic_http'], placeholder: 'https://api.example.com/v1', description: 'The root endpoint. A known provider has a default, but you can override it for a proxy or self-hosted gateway.' }),
      ...fields,
      ...COMMON_TAIL,
    ],
  };
}

export const CONFIG_CATEGORIES: ConfigCategory[] = [
  {
    id: 'stt',
    label: 'Speech-to-Text (STT)',
    description: 'Providers that turn recorded audio into text. Used by Telegram voice messages and the transcription endpoint.',
    runtime: 'wired',
    runtimeNote: 'The default active, tested STT provider is used by voice transcription when no legacy STT provider is selected.',
    adapters: [
      { id: 'openai', label: 'OpenAI-compatible transcription', description: 'POST /audio/transcriptions with multipart audio.' },
      { id: 'deepgram', label: 'Deepgram', description: 'Deepgram /listen API.' },
      { id: 'google', label: 'Google Cloud Speech-to-Text', description: 'speech:recognize API.' },
      { id: 'assemblyai', label: 'AssemblyAI', description: 'Upload, create transcript and poll.' },
      { id: 'custom_rest', label: 'Custom REST / OpenAI-compatible', description: 'Your own endpoint with selectable request and response format.' },
    ],
    fields: [
      field({ key: 'baseUrl', label: 'Base URL / API endpoint', type: 'url', requiredForAdapters: ['custom_rest'], placeholder: 'https://api.example.com/v1', description: 'Required for a custom endpoint. Known providers use their default endpoint; override it for a proxy or self-hosted gateway.' }),
      field({ key: 'apiKey', label: 'API key', type: 'password', secret: true, description: 'Encrypted at rest. Required for hosted providers.' }),
      field({ key: 'apiSecret', label: 'API secret', type: 'password', secret: true, description: 'Optional second credential.' }),
      field({ key: 'modelId', label: 'Model ID', type: 'text', required: true, placeholder: 'whisper-1, nova-2, …', description: 'Exact model id accepted by the provider. No model is assumed.' }),
      field({ key: 'language', label: 'Language', type: 'text', placeholder: 'en, am, om, ti or auto' }),
      field({ key: 'audioFormat', label: 'Audio format', type: 'select', defaultValue: 'auto', options: ['auto', 'ogg', 'mp3', 'wav', 'webm', 'flac', 'opus'].map((value) => ({ value, label: value.toUpperCase() })) }),
      field({ key: 'region', label: 'Region', type: 'text', placeholder: 'us-east-1 or eu' }),
      field({ key: 'requestFormat', label: 'Request format', type: 'select', defaultValue: 'multipart', options: [{ value: 'multipart', label: 'Multipart form upload' }, { value: 'binary', label: 'Binary audio body' }, { value: 'json_base64', label: 'JSON with base64 audio' }], adapters: ['custom_rest'], description: 'How the audio is sent to a custom STT endpoint.' }),
      field({ key: 'audioField', label: 'Audio field name', type: 'text', placeholder: 'file', adapters: ['custom_rest'], description: 'Multipart field name for the audio file.' }),
      field({ key: 'responseTextPath', label: 'Transcript response path', type: 'text', placeholder: 'text or result.transcript', adapters: ['custom_rest'], description: 'Dot path in the JSON response that contains the transcript. Defaults to text, transcript or results.' }),
      field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES, adapters: ['custom_rest'] }),
      field({ key: 'authHeaderName', label: 'Auth header name', type: 'text', placeholder: 'X-API-Key', adapters: ['custom_rest'] }),
      field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text', placeholder: 'key', adapters: ['custom_rest'] }),
      ...COMMON_TAIL,
    ],
  },
  {
    id: 'tts',
    label: 'Text-to-Speech (TTS)',
    description: 'Providers that generate speech audio. Used by agent voice replies.',
    runtime: 'wired',
    runtimeNote: 'The default active, tested TTS provider is used when an agent has no legacy voice provider selected.',
    adapters: [
      { id: 'openai', label: 'OpenAI-compatible speech', description: 'POST /audio/speech.' },
      { id: 'elevenlabs', label: 'ElevenLabs', description: 'Text-to-speech with xi-api-key.' },
      { id: 'google', label: 'Google Cloud TTS', description: 'text:synthesize API.' },
      { id: 'deepgram', label: 'Deepgram', description: 'Deepgram /speak API.' },
      { id: 'cartesia', label: 'Cartesia', description: 'Cartesia /tts/bytes API.' },
      { id: 'custom_rest', label: 'Custom REST / OpenAI-compatible', description: 'Your own endpoint with selectable request body.' },
    ],
    fields: [
      field({ key: 'apiKey', label: 'API key', type: 'password', secret: true }),
      field({ key: 'apiSecret', label: 'API secret', type: 'password', secret: true }),
      field({ key: 'modelId', label: 'Model ID', type: 'text', required: true, placeholder: 'gpt-4o-mini-tts, eleven_multilingual_v2, sonic-2, …' }),
      field({ key: 'voiceId', label: 'Voice ID', type: 'text', required: true, placeholder: 'alloy, 21m00Tcm4TlvDq8ikWAM, …', description: 'Exact voice or speaker id accepted by the provider.' }),
      field({ key: 'language', label: 'Language', type: 'text', placeholder: 'en-US' }),
      field({ key: 'outputFormat', label: 'Output format', type: 'select', defaultValue: 'mp3', options: ['mp3', 'wav', 'ogg', 'opus', 'aac', 'pcm'].map((value) => ({ value, label: value.toUpperCase() })) }),
      field({ key: 'sampleRate', label: 'Sample rate (Hz)', type: 'number', min: 8000, max: 96000, placeholder: '24000' }),
      field({ key: 'speed', label: 'Speed', type: 'number', min: 0.25, max: 4, step: 0.05, defaultValue: 1 }),
      field({ key: 'baseUrl', label: 'Base URL / API endpoint', type: 'url', requiredForAdapters: ['custom_rest'], placeholder: 'https://api.example.com/v1' }),
      field({ key: 'requestFormat', label: 'Custom request format', type: 'select', defaultValue: 'json', options: [{ value: 'json', label: 'Generic JSON ({ text, voice_id, language })' }, { value: 'openai', label: 'OpenAI-compatible speech body' }], adapters: ['custom_rest'] }),
      field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES, adapters: ['custom_rest'] }),
      field({ key: 'authHeaderName', label: 'Auth header name', type: 'text', placeholder: 'X-API-Key', adapters: ['custom_rest'] }),
      field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text', placeholder: 'key', adapters: ['custom_rest'] }),
      ...COMMON_TAIL,
    ],
  },
  {
    id: 'voice_processing',
    label: 'Voice processing',
    description: 'Audio input/output defaults, transcription limits, timeout and retry settings.',
    runtime: 'wired',
    runtimeNote: 'The default active, tested voice processing provider sets enforced audio size, duration, input format, language and retry limits for transcription. The safe hard ceiling (25 MB, 300 s) cannot be exceeded.',
    adapters: [{ id: 'builtin', label: 'Built-in voice pipeline', description: 'Audio validation, transcription and synthesis defaults.' }, { id: 'custom_rest', label: 'Custom voice processor', description: 'External audio processing endpoint.' }],
    fields: [
      field({ key: 'baseUrl', label: 'Processor URL', type: 'url', requiredForAdapters: ['custom_rest'] }),
      field({ key: 'inputFormat', label: 'Audio input format', type: 'select', defaultValue: 'auto', options: ['auto', 'ogg', 'mp3', 'wav', 'webm', 'flac'].map((value) => ({ value, label: value.toUpperCase() })) }),
      field({ key: 'outputFormat', label: 'Audio output format', type: 'select', defaultValue: 'mp3', options: ['mp3', 'wav', 'ogg', 'opus'].map((value) => ({ value, label: value.toUpperCase() })) }),
      field({ key: 'transcriptionLanguage', label: 'Transcription language', type: 'text', placeholder: 'auto or en' }),
      field({ key: 'maxAudioMb', label: 'Maximum audio size (MB)', type: 'number', min: 1, max: 25, defaultValue: 25 }),
      field({ key: 'maxDurationSeconds', label: 'Maximum duration (seconds)', type: 'number', min: 5, max: 300, defaultValue: 300 }),
      field({ key: 'retries', label: 'Retry count', type: 'number', min: 0, max: 5, defaultValue: 1 }),
      field({ key: 'concurrency', label: 'Concurrent jobs', type: 'number', min: 1, max: 20, defaultValue: 2 }),
      field({ key: 'apiKey', label: 'API key', type: 'password', secret: true, adapters: ['custom_rest'] }),
      ...COMMON_TAIL,
    ],
  },
  {
    id: 'audio_processing',
    label: 'Audio processing',
    description: 'Audio cleanup, conversion, noise reduction or custom audio services.',
    runtime: 'wired',
    runtimeNote: 'An operational custom REST audio processor runs before speech-to-text and its returned audio is transcribed.',
    adapters: [{ id: 'builtin', label: 'Built-in audio validation', description: 'Local format validation and limits.' }, { id: 'custom_rest', label: 'Custom REST audio service', description: 'POST audio to your endpoint.' }, { id: 'generic_http', label: 'Generic HTTP service', description: 'Check availability through a test request.' }],
    fields: [
      field({ key: 'apiKey', label: 'API key', type: 'password', secret: true }),
      field({ key: 'modelId', label: 'Model or operation', type: 'text', placeholder: 'denoise, transcode, …' }),
      field({ key: 'inputFormat', label: 'Input format', type: 'text', placeholder: 'wav, mp3' }),
      field({ key: 'outputFormat', label: 'Output format', type: 'text', placeholder: 'wav, mp3' }),
      field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES, adapters: ['custom_rest', 'generic_http'] }),
      field({ key: 'authHeaderName', label: 'Auth header name', type: 'text', adapters: ['custom_rest', 'generic_http'] }),
      field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text', adapters: ['custom_rest', 'generic_http'] }),
      ...COMMON_TAIL,
    ],
  },
  {
    id: 'ocr',
    label: 'OCR & document processing',
    description: 'Text recognition endpoints. The local Tesseract engine stays available; external OCR can be configured here.',
    runtime: 'wired',
    runtimeNote: 'The default active, tested external OCR provider is used by document processing when the primary provider is HTTP or automatic.',
    adapters: [
      { id: 'tesseract', label: 'Local Tesseract engine', description: 'Validates installed language models on this server.' },
      { id: 'http', label: 'External OCR HTTP endpoint', description: 'POST JSON with base64 file, compatible with the existing OCR_HTTP_URL contract.' },
      { id: 'custom_rest', label: 'Custom REST OCR endpoint', description: 'JSON base64 or multipart upload with configurable response path.' },
    ],
    fields: [
      field({ key: 'apiKey', label: 'API key', type: 'password', secret: true }),
      field({ key: 'apiSecret', label: 'API secret', type: 'password', secret: true }),
      field({ key: 'path', label: 'Recognition path', type: 'text', placeholder: '/recognize', adapters: ['custom_rest'], description: 'Optional path appended to the base URL. Leave empty to POST to the base URL.' }),
      field({ key: 'modelId', label: 'Model ID', type: 'text', placeholder: 'ocr-model-v1' }),
      field({ key: 'languages', label: 'Supported languages', type: 'multiselect', defaultValue: ['eng'], options: [{ value: 'eng', label: 'English' }, { value: 'amh', label: 'Amharic' }, { value: 'tir', label: 'Tigrinya' }, { value: 'orm', label: 'Afaan Oromoo (detection only)' }], description: 'Declare only languages the endpoint actually reads.' }),
      field({ key: 'formats', label: 'Supported input formats', type: 'multiselect', defaultValue: ['image'], options: [{ value: 'image', label: 'Images' }, { value: 'pdf', label: 'PDF documents' }] }),
      field({ key: 'requestFormat', label: 'Request format', type: 'select', defaultValue: 'json_base64', options: [{ value: 'json_base64', label: 'JSON with base64 file' }, { value: 'multipart', label: 'Multipart upload' }] }),
      field({ key: 'fileField', label: 'File field name', type: 'text', placeholder: 'file', adapters: ['custom_rest'], description: 'Multipart field name for the file.' }),
      field({ key: 'responseTextPath', label: 'Text response path', type: 'text', placeholder: 'text or pages', adapters: ['custom_rest'], description: 'Dot path in the JSON response that contains the text or page list.' }),
      field({ key: 'maxPages', label: 'Maximum pages', type: 'number', min: 1, max: 500, defaultValue: 50 }),
      field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES, adapters: ['http', 'custom_rest'] }),
      field({ key: 'authHeaderName', label: 'Auth header name', type: 'text', adapters: ['http', 'custom_rest'] }),
      field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text', adapters: ['http', 'custom_rest'] }),
      ...COMMON_TAIL,
    ],
  },
  genericCategory('image_generation', 'Image generation', 'Image generation endpoints and models.', [
    { id: 'openai_compatible', label: 'OpenAI-compatible images', description: 'Uses the /images/generations or configured test endpoint.' },
    { id: 'custom_rest', label: 'Custom REST image service', description: 'Any JSON or form image generation API.' },
    { id: 'generic_http', label: 'Generic HTTP service', description: 'Custom gateway with a health or list endpoint.' },
  ], [
    field({ key: 'apiKey', label: 'API key', type: 'password', secret: true }),
    field({ key: 'apiSecret', label: 'API secret', type: 'password', secret: true }),
    field({ key: 'modelId', label: 'Model ID', type: 'text', placeholder: 'image-model-id' }),
    field({ key: 'defaultSize', label: 'Default image size', type: 'text', placeholder: '1024x1024' }),
    field({ key: 'outputFormat', label: 'Output format', type: 'text', placeholder: 'png, jpeg, webp' }),
    field({ key: 'requestFormat', label: 'Request format', type: 'select', defaultValue: 'openai_images', options: [{ value: 'openai_images', label: 'OpenAI-compatible images body' }, { value: 'json', label: 'Custom JSON' }, { value: 'form', label: 'Multipart form' }], adapters: ['custom_rest'] }),
    field({ key: 'path', label: 'Generation path', type: 'text', placeholder: '/images/generations', adapters: ['custom_rest'] }),
    field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES, adapters: ['custom_rest', 'generic_http'] }),
    field({ key: 'authHeaderName', label: 'Auth header name', type: 'text', adapters: ['custom_rest', 'generic_http'] }),
    field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text', adapters: ['custom_rest', 'generic_http'] }),
  ]),
  genericCategory('image_understanding', 'Image understanding', 'Vision models that describe or analyse images.', [
    { id: 'openai_compatible', label: 'OpenAI-compatible vision', description: 'Chat completions with image input.' },
    { id: 'anthropic', label: 'Anthropic Claude', description: 'Messages API with image blocks.' },
    { id: 'gemini', label: 'Google Gemini', description: 'generateContent with inline image data.' },
    { id: 'custom_rest', label: 'Custom REST vision service', description: 'Any image analysis endpoint.' },
    { id: 'generic_http', label: 'Generic HTTP service', description: 'Custom gateway with a health or list endpoint.' },
  ], [
    field({ key: 'apiKey', label: 'API key', type: 'password', secret: true }),
    field({ key: 'apiSecret', label: 'API secret', type: 'password', secret: true }),
    field({ key: 'modelId', label: 'Model ID', type: 'text', placeholder: 'vision-model-id' }),
    field({ key: 'maxImageMb', label: 'Maximum image size (MB)', type: 'number', min: 1, max: 50, defaultValue: 10 }),
    field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES, adapters: ['custom_rest', 'generic_http'] }),
    field({ key: 'authHeaderName', label: 'Auth header name', type: 'text', adapters: ['custom_rest', 'generic_http'] }),
    field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text', adapters: ['custom_rest', 'generic_http'] }),
  ]),
  genericCategory('video_processing', 'Video processing', 'Video generation, editing or analysis endpoints.', [
    { id: 'custom_rest', label: 'Custom REST video service', description: 'Any job-based or synchronous video API.' },
    { id: 'generic_http', label: 'Generic HTTP service', description: 'Check availability through a test request.' },
  ], [
    field({ key: 'apiKey', label: 'API key', type: 'password', secret: true }),
    field({ key: 'apiSecret', label: 'API secret', type: 'password', secret: true }),
    field({ key: 'modelId', label: 'Model ID', type: 'text', placeholder: 'video-model-id' }),
    field({ key: 'maxDurationSeconds', label: 'Maximum duration (seconds)', type: 'number', min: 1, max: 3600 }),
    field({ key: 'outputFormat', label: 'Output format', type: 'text', placeholder: 'mp4, webm' }),
    field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES, adapters: ['custom_rest', 'generic_http'] }),
    field({ key: 'authHeaderName', label: 'Auth header name', type: 'text', adapters: ['custom_rest', 'generic_http'] }),
    field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text', adapters: ['custom_rest', 'generic_http'] }),
  ]),
  {
    id: 'embeddings',
    label: 'Embeddings',
    description: 'Models that turn text into vectors for knowledge search and memory.',
    runtime: 'wired',
    runtimeNote: 'The default active, tested embedding provider is used for knowledge and memory when no legacy AI embedding provider is selected.',
    adapters: [
      { id: 'openai_compatible', label: 'OpenAI-compatible embeddings', description: 'POST /embeddings with Bearer auth.' },
      { id: 'custom_rest', label: 'Custom REST embeddings', description: 'Configurable path, body mode and response path.' },
    ],
    fields: [
      field({ key: 'apiKey', label: 'API key', type: 'password', secret: true }),
      field({ key: 'apiSecret', label: 'API secret', type: 'password', secret: true }),
      field({ key: 'modelId', label: 'Model ID', type: 'text', required: true, placeholder: 'text-embedding-3-small' }),
      field({ key: 'dimensions', label: 'Vector dimensions', type: 'number', min: 1, max: 8192, placeholder: '1536', description: 'Lumo normalises vectors to 1536 dimensions. Set this when the model returns a different length.' }),
      field({ key: 'batchSize', label: 'Batch size', type: 'number', min: 1, max: 2048, defaultValue: 64 }),
      field({ key: 'path', label: 'Embedding path', type: 'text', placeholder: '/embeddings', adapters: ['custom_rest'] }),
      field({ key: 'requestFormat', label: 'Request format', type: 'select', defaultValue: 'openai_embeddings', options: [{ value: 'openai_embeddings', label: 'OpenAI embeddings body' }, { value: 'json', label: 'Custom JSON' }], adapters: ['custom_rest'] }),
      field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES, adapters: ['custom_rest'] }),
      field({ key: 'authHeaderName', label: 'Auth header name', type: 'text', adapters: ['custom_rest'] }),
      field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text', adapters: ['custom_rest'] }),
      ...COMMON_TAIL,
    ],
  },
  genericCategory('vector_database', 'Vector database', 'Vector stores for retrieval indexes.', [
    { id: 'pinecone', label: 'Pinecone', description: 'Api-Key header, lists indexes.' },
    { id: 'qdrant', label: 'Qdrant', description: 'api-key header, lists collections.' },
    { id: 'weaviate', label: 'Weaviate', description: 'Bearer auth, reads schema.' },
    { id: 'custom_rest', label: 'Custom vector store', description: 'Any REST vector database API.' },
    { id: 'generic_http', label: 'Generic HTTP service', description: 'Check availability through a test request.' },
  ], [
    field({ key: 'apiKey', label: 'API key', type: 'password', secret: true }),
    field({ key: 'apiSecret', label: 'API secret', type: 'password', secret: true }),
    field({ key: 'indexName', label: 'Index or collection name', type: 'text', placeholder: 'lumo-knowledge' }),
    field({ key: 'namespace', label: 'Namespace', type: 'text' }),
    field({ key: 'dimensions', label: 'Vector dimensions', type: 'number', min: 1, max: 8192, defaultValue: 1536 }),
    field({ key: 'region', label: 'Region', type: 'text' }),
    field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES, adapters: ['custom_rest', 'generic_http'] }),
    field({ key: 'authHeaderName', label: 'Auth header name', type: 'text', adapters: ['custom_rest', 'generic_http'] }),
    field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text', adapters: ['custom_rest', 'generic_http'] }),
  ]),
  {
    id: 'database',
    label: 'Database connections',
    description: 'External database credentials for testing and future tools. Lumo keeps its own database unchanged.',
    runtime: 'configurable',
    runtimeNote: 'Connection tests run a real SELECT 1. No agent tool uses these connections yet.',
    adapters: [{ id: 'postgresql', label: 'PostgreSQL / Neon', description: 'Tests the connection with a real SELECT 1.' }, { id: 'custom_rest', label: 'Database HTTP proxy / Data API', description: 'Tests an HTTP data API endpoint.' }],
    fields: [
      field({ key: 'connectionUrl', label: 'Connection URL', type: 'password', secret: true, requiredForAdapters: ['postgresql'], placeholder: 'postgresql://user:password@host:5432/database', description: 'Encrypted at rest. Private network addresses are blocked unless the server enables SSRF_ALLOW_PRIVATE.' }),
      field({ key: 'sslMode', label: 'SSL mode', type: 'select', defaultValue: 'require', options: ['require', 'verify-full', 'prefer', 'disable'].map((value) => ({ value, label: value })) }),
      field({ key: 'schema', label: 'Schema', type: 'text', placeholder: 'public' }),
      field({ key: 'maxConnections', label: 'Maximum connections', type: 'number', min: 1, max: 50, defaultValue: 5 }),
      field({ key: 'apiKey', label: 'API key', type: 'password', secret: true, adapters: ['custom_rest'] }),
      field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES, adapters: ['custom_rest'] }),
      ...COMMON_TAIL,
    ],
  },
  {
    id: 'email',
    label: 'Email & SMTP',
    description: 'Transactional email providers for notifications and sign-in codes.',
    runtime: 'wired',
    runtimeNote: 'The default active, tested email provider is used for client sign-in code delivery. Platform auth emails still read the server environment when configured.',
    adapters: [
      { id: 'resend', label: 'Resend', description: 'Checks the API key through the domains endpoint.' },
      { id: 'smtp', label: 'SMTP server', description: 'Real TCP/TLS SMTP login test. Supports STARTTLS and port 465.' },
      { id: 'custom_rest', label: 'Custom REST email API', description: 'Any transactional email HTTP endpoint.' },
      { id: 'generic_http', label: 'Generic HTTP service', description: 'Check availability through a test request.' },
    ],
    fields: [
      field({ key: 'baseUrl', label: 'Base URL / SMTP host', type: 'url', requiredForAdapters: ['custom_rest', 'generic_http'], placeholder: 'https://api.resend.com or smtp.example.com', description: 'For SMTP, enter the host name only (for example smtp.example.com) in the SMTP host field below.' }),
      field({ key: 'apiKey', label: 'API key', type: 'password', secret: true, requiredForAdapters: ['resend', 'custom_rest'], description: 'Resend keys start with re_.' }),
      field({ key: 'apiSecret', label: 'API secret', type: 'password', secret: true }),
      field({ key: 'smtpHost', label: 'SMTP host', type: 'text', requiredForAdapters: ['smtp'], placeholder: 'smtp.example.com' }),
      field({ key: 'smtpPort', label: 'SMTP port', type: 'number', requiredForAdapters: ['smtp'], min: 1, max: 65535, placeholder: '587' }),
      field({ key: 'smtpSecure', label: 'Implicit TLS (port 465)', type: 'boolean', defaultValue: false }),
      field({ key: 'smtpUser', label: 'SMTP username', type: 'text', adapters: ['smtp'] }),
      field({ key: 'smtpPassword', label: 'SMTP password', type: 'password', secret: true, adapters: ['smtp'] }),
      field({ key: 'fromAddress', label: 'From address', type: 'text', placeholder: 'no-reply@example.com' }),
      field({ key: 'fromName', label: 'From name', type: 'text', placeholder: 'Lumo' }),
      field({ key: 'domain', label: 'Sending domain', type: 'text', placeholder: 'example.com' }),
      field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES, adapters: ['custom_rest', 'generic_http'] }),
      field({ key: 'authHeaderName', label: 'Auth header name', type: 'text', adapters: ['custom_rest', 'generic_http'] }),
      field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text', adapters: ['custom_rest', 'generic_http'] }),
      ...COMMON_TAIL,
    ],
  },
  {
    id: 'whatsapp',
    label: 'WhatsApp Business',
    description: 'Meta WhatsApp Cloud API credentials.',
    runtime: 'wired',
    runtimeNote: 'A delivery WhatsApp channel can use the default active, tested WhatsApp provider instead of channel credentials. Inbound signature checks, replies and verification use that provider.',
    adapters: [{ id: 'meta_cloud', label: 'Meta WhatsApp Cloud API', description: 'Verifies the phone number id and access token with Graph API.' }, { id: 'custom_rest', label: 'Custom REST WhatsApp gateway', description: 'Any WhatsApp provider HTTP endpoint.' }],
    fields: [
      field({ key: 'baseUrl', label: 'API base URL', type: 'url', placeholder: 'https://graph.facebook.com/v21.0', description: 'Override only for a compatible gateway or test server.' }),
      field({ key: 'phoneNumberId', label: 'Phone number ID', type: 'text', requiredForAdapters: ['meta_cloud'], placeholder: '1234567890' }),
      field({ key: 'wabaId', label: 'WhatsApp Business Account ID', type: 'text' }),
      field({ key: 'accessToken', label: 'Access token', type: 'password', secret: true, requiredForAdapters: ['meta_cloud'] }),
      field({ key: 'appSecret', label: 'App secret', type: 'password', secret: true }),
      field({ key: 'verifyToken', label: 'Webhook verify token', type: 'password', secret: true }),
      field({ key: 'graphVersion', label: 'Graph API version', type: 'text', placeholder: 'v21.0' }),
      field({ key: 'apiKey', label: 'API key', type: 'password', secret: true, adapters: ['custom_rest'] }),
      field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES, adapters: ['custom_rest'] }),
      ...COMMON_TAIL,
    ],
  },
  {
    id: 'telegram',
    label: 'Telegram bots',
    description: 'Reusable Telegram Bot API credentials for checks and future channels.',
    runtime: 'wired',
    runtimeNote: 'A delivery Telegram channel can use the default active, tested Telegram bot provider instead of a channel bot token. Webhook setup, inbound verification and replies use that provider.',
    adapters: [{ id: 'bot_api', label: 'Telegram Bot API', description: 'Calls getMe to validate the bot token.' }, { id: 'custom_rest', label: 'Custom Telegram gateway', description: 'Any Bot API-compatible endpoint.' }],
    fields: [
      field({ key: 'baseUrl', label: 'Bot API base URL', type: 'url', placeholder: 'https://api.telegram.org', description: 'Override for a local Bot API server.' }),
      field({ key: 'botToken', label: 'Bot token', type: 'password', secret: true, required: true, placeholder: '123456:ABC…' }),
      field({ key: 'webhookSecret', label: 'Webhook secret token', type: 'password', secret: true }),
      field({ key: 'apiKey', label: 'API key (custom gateway)', type: 'password', secret: true, adapters: ['custom_rest'] }),
      ...COMMON_TAIL,
    ],
  },
  genericCategory('integrations', 'External integrations & Composio', 'Custom REST integrations outside the built-in Integration Center. Composio remains platform-managed.', [
    { id: 'custom_rest', label: 'Custom REST integration', description: 'Base URL, credentials and custom headers for your own API.' },
    { id: 'generic_http', label: 'Generic HTTP integration', description: 'Any HTTP API with a health or metadata endpoint.' },
  ], [
    field({ key: 'apiKey', label: 'API key', type: 'password', secret: true }),
    field({ key: 'apiSecret', label: 'API secret', type: 'password', secret: true }),
    field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES }),
    field({ key: 'authHeaderName', label: 'Auth header name', type: 'text', placeholder: 'X-API-Key' }),
    field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text' }),
    field({ key: 'capabilitiesText', label: 'Operations', type: 'text', placeholder: 'list_contacts, create_ticket' }),
  ]),
  {
    id: 'browser_automation',
    label: 'Browser automation & Playwright',
    description: 'Browser engine settings. The local Playwright engine remains available through environment defaults.',
    runtime: 'wired',
    runtimeNote: 'The default active, tested browser provider sets the engine, headless mode, executable path, CDP URL and limits for browser health checks, workflows, live agent sessions and scraping.',
    adapters: [
      { id: 'playwright_local', label: 'Playwright (local engine)', description: 'Launches the selected engine and opens a test page.' },
      { id: 'playwright_worker', label: 'Remote browser worker', description: 'Runs browsers on a separate worker host (required for Hostinger shared hosting). Authenticated with a Bearer token.' },
      { id: 'playwright_cdp', label: 'Playwright over CDP', description: 'Connects to a remote Chromium debugging URL.' },
    ],
    fields: [
      field({ key: 'workerUrl', label: 'Browser worker URL', type: 'url', requiredForAdapters: ['playwright_worker'], placeholder: 'https://browser-worker.example.com', description: 'Base URL of the separate browser worker service (BROWSER_WORKER_URL). The connection test calls /v1/health with the token.' }),
      field({ key: 'workerToken', label: 'Worker authentication token', type: 'password', secret: true, requiredForAdapters: ['playwright_worker'], description: 'BROWSER_WORKER_TOKEN — sent as a Bearer token to the worker; encrypted at rest and never returned to the browser.' }),
      field({ key: 'remoteCdpUrl', label: 'Remote CDP URL', type: 'url', requiredForAdapters: ['playwright_cdp'], placeholder: 'http://browser-host:9222' }),
      field({ key: 'engine', label: 'Browser engine', type: 'select', defaultValue: 'chromium', options: ['chromium', 'firefox', 'webkit'].map((value) => ({ value, label: value })) }),
      field({ key: 'executablePath', label: 'Browser executable path', type: 'text', placeholder: '/usr/bin/chromium', description: 'Optional. Use only a path that exists on the Lumo server.' }),
      field({ key: 'headless', label: 'Run headless', type: 'boolean', defaultValue: true }),
      field({ key: 'maxConcurrency', label: 'Maximum concurrent browsers', type: 'number', min: 1, max: 20, defaultValue: 2 }),
      field({ key: 'maxDurationMs', label: 'Maximum session duration (ms)', type: 'number', min: 1000, max: 3600000, defaultValue: 300000 }),
      field({ key: 'sessionTtlMinutes', label: 'Session expiration (minutes)', type: 'number', min: 1, max: 1440, defaultValue: 30, description: 'Saved browser accounts expire after this time and live agent sessions are purged after this idle time.' }),
      field({ key: 'screenshotRetentionDays', label: 'Screenshot & download retention (days)', type: 'number', min: 1, max: 3650, defaultValue: 30, description: 'Artifacts older than this are deleted by the hourly browser cleanup.' }),
      ...COMMON_TAIL,
    ],
  },
  {
    id: 'storage',
    label: 'Storage',
    description: 'File storage for documents and knowledge sources. S3-compatible covers AWS S3, Cloudflare R2 and MinIO.',
    runtime: 'wired',
    runtimeNote: 'The default active, tested storage provider is used for document and knowledge file storage.',
    adapters: [
      { id: 's3', label: 'S3-compatible storage', description: 'AWS S3, Cloudflare R2, MinIO or another S3 API. The test writes, reads and deletes a tiny object.' },
      { id: 'local_disk', label: 'Local disk folder', description: 'Writes, reads and deletes a tiny file in the configured folder.' },
      { id: 'custom_rest', label: 'Custom REST storage', description: 'Any object storage HTTP API.' },
      { id: 'generic_http', label: 'Generic HTTP service', description: 'Check availability through a test request.' },
    ],
    fields: [
      field({ key: 'endpoint', label: 'S3 endpoint', type: 'url', requiredForAdapters: ['s3'], placeholder: 'https://s3.us-east-1.amazonaws.com', description: 'For R2 use https://<account-id>.r2.cloudflarestorage.com.' }),
      field({ key: 'region', label: 'Region', type: 'text', requiredForAdapters: ['s3'], placeholder: 'us-east-1' }),
      field({ key: 'bucket', label: 'Bucket', type: 'text', requiredForAdapters: ['s3'], placeholder: 'lumo-documents' }),
      field({ key: 'accessKeyId', label: 'Access key ID', type: 'text', requiredForAdapters: ['s3'] }),
      field({ key: 'secretAccessKey', label: 'Secret access key', type: 'password', secret: true, requiredForAdapters: ['s3'] }),
      field({ key: 'forcePathStyle', label: 'Force path style', type: 'boolean', defaultValue: true, description: 'Use path style for MinIO and some S3-compatible services.' }),
      field({ key: 'localPath', label: 'Local folder', type: 'text', requiredForAdapters: ['local_disk'], placeholder: 'data/uploads', description: 'Relative paths are resolved inside the Lumo data folder. Absolute paths must stay inside the data folder.' }),
      field({ key: 'baseUrl', label: 'Storage API URL', type: 'url', requiredForAdapters: ['custom_rest', 'generic_http'] }),
      field({ key: 'apiKey', label: 'API key', type: 'password', secret: true, adapters: ['custom_rest', 'generic_http'] }),
      field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES, adapters: ['custom_rest', 'generic_http'] }),
      ...COMMON_TAIL,
    ],
  },
  genericCategory('webhooks', 'Webhooks & API connections', 'Outbound webhook or API endpoints. Existing agent webhooks remain unchanged.', [
    { id: 'generic_http', label: 'Generic HTTP webhook', description: 'Checks the endpoint with your chosen method, or signs a test payload.' },
    { id: 'custom_rest', label: 'Custom REST API', description: 'Any authenticated REST API endpoint.' },
  ], [
    field({ key: 'apiKey', label: 'API key / bearer token', type: 'password', secret: true }),
    field({ key: 'apiSecret', label: 'Signing secret', type: 'password', secret: true, description: 'Stored encrypted. Used as HMAC signing secret by runtime senders.' }),
    field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES }),
    field({ key: 'authHeaderName', label: 'Auth header name', type: 'text', placeholder: 'X-API-Key' }),
    field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text' }),
  ]),
  genericCategory('payments', 'Payment providers', 'Payment API credentials for billing and checkout checks.', [
    { id: 'stripe', label: 'Stripe', description: 'GET /v1/balance with Bearer secret key.' },
    { id: 'paypal', label: 'PayPal', description: 'OAuth token endpoint check.' },
    { id: 'custom_rest', label: 'Custom REST payment API', description: 'Chapa, Telebirr, CBE Birr or any other HTTP payment API.' },
    { id: 'generic_http', label: 'Generic HTTP payment service', description: 'Check availability through a test request.' },
  ], [
    field({ key: 'apiKey', label: 'Secret / API key', type: 'password', secret: true }),
    field({ key: 'apiSecret', label: 'API secret / client secret', type: 'password', secret: true }),
    field({ key: 'publishableKey', label: 'Publishable / client ID', type: 'text' }),
    field({ key: 'webhookSecret', label: 'Webhook signing secret', type: 'password', secret: true }),
    field({ key: 'currency', label: 'Default currency', type: 'text', placeholder: 'usd, etb' }),
    field({ key: 'mode', label: 'Mode', type: 'select', defaultValue: 'test', options: [{ value: 'test', label: 'Test' }, { value: 'live', label: 'Live' }] }),
    field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES, adapters: ['custom_rest', 'generic_http'] }),
    field({ key: 'authHeaderName', label: 'Auth header name', type: 'text', adapters: ['custom_rest', 'generic_http'] }),
    field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text', adapters: ['custom_rest', 'generic_http'] }),
  ]),
  genericCategory('notifications', 'Notification services', 'Push, SMS, chat or in-app notification APIs.', [
    { id: 'generic_http', label: 'Generic HTTP notification', description: 'Calls your notification endpoint.' },
    { id: 'custom_rest', label: 'Custom REST notification service', description: 'Any notification API.' },
  ], [
    field({ key: 'apiKey', label: 'API key', type: 'password', secret: true }),
    field({ key: 'apiSecret', label: 'API secret', type: 'password', secret: true }),
    field({ key: 'channel', label: 'Channel', type: 'text', placeholder: 'sms, push, chat' }),
    field({ key: 'senderId', label: 'Sender ID', type: 'text' }),
    field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES }),
    field({ key: 'authHeaderName', label: 'Auth header name', type: 'text' }),
    field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text' }),
  ]),
  genericCategory('search', 'Search providers', 'Web, document or site search APIs.', [
    { id: 'generic_http', label: 'Generic HTTP search', description: 'Calls your search endpoint.' },
    { id: 'custom_rest', label: 'Custom REST search service', description: 'Any search API.' },
  ], [
    field({ key: 'apiKey', label: 'API key', type: 'password', secret: true }),
    field({ key: 'apiSecret', label: 'API secret', type: 'password', secret: true }),
    field({ key: 'indexId', label: 'Index or engine ID', type: 'text' }),
    field({ key: 'region', label: 'Region', type: 'text' }),
    field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES }),
    field({ key: 'authHeaderName', label: 'Auth header name', type: 'text' }),
    field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text' }),
  ]),
  genericCategory('maps', 'Maps & geolocation', 'Geocoding, directions and places APIs.', [
    { id: 'generic_http', label: 'Generic HTTP maps service', description: 'Calls your maps endpoint.' },
    { id: 'custom_rest', label: 'Custom REST maps service', description: 'Any maps API.' },
  ], [
    field({ key: 'apiKey', label: 'API key', type: 'password', secret: true }),
    field({ key: 'apiSecret', label: 'API secret', type: 'password', secret: true }),
    field({ key: 'region', label: 'Region', type: 'text' }),
    field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'query_param', options: AUTH_MODES }),
    field({ key: 'authHeaderName', label: 'Auth header name', type: 'text' }),
    field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text', placeholder: 'key' }),
  ]),
  genericCategory('monitoring', 'Monitoring & error reporting', 'Error tracking, metrics and uptime APIs.', [
    { id: 'sentry', label: 'Sentry', description: 'Verifies the auth token through the Sentry API.' },
    { id: 'generic_http', label: 'Generic HTTP monitoring', description: 'Calls your monitoring endpoint.' },
    { id: 'custom_rest', label: 'Custom REST monitoring service', description: 'Any monitoring API.' },
  ], [
    field({ key: 'apiKey', label: 'API key / DSN token', type: 'password', secret: true }),
    field({ key: 'apiSecret', label: 'API secret', type: 'password', secret: true }),
    field({ key: 'projectId', label: 'Project or workspace ID', type: 'text' }),
    field({ key: 'region', label: 'Region', type: 'text' }),
    field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES, adapters: ['custom_rest', 'generic_http'] }),
    field({ key: 'authHeaderName', label: 'Auth header name', type: 'text', adapters: ['custom_rest', 'generic_http'] }),
    field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text', adapters: ['custom_rest', 'generic_http'] }),
  ]),
  genericCategory('other', 'Other service', 'Any other external service with an HTTP endpoint.', [
    { id: 'generic_http', label: 'Generic HTTP service', description: 'Health or metadata check against any URL.' },
    { id: 'custom_rest', label: 'Custom REST service', description: 'Any authenticated REST endpoint.' },
  ], [
    field({ key: 'apiKey', label: 'API key', type: 'password', secret: true }),
    field({ key: 'apiSecret', label: 'API secret', type: 'password', secret: true }),
    field({ key: 'authMode', label: 'Authentication method', type: 'select', defaultValue: 'bearer', options: AUTH_MODES }),
    field({ key: 'authHeaderName', label: 'Auth header name', type: 'text' }),
    field({ key: 'authQueryParam', label: 'Auth query parameter', type: 'text' }),
  ]),
  {
    id: 'google_workspace',
    label: 'Google Workspace',
    description: 'Platform Google Cloud OAuth application used by every workspace to connect its own Google account for Sheets and Drive.',
    runtime: 'wired',
    runtimeNote: 'The platform owner configures one Google OAuth application here (or in Integrations → Google Workspace → Configuration). Each workspace then connects its own Google account. Environment variables are a read-only fallback when no saved configuration exists.',
    adapters: [{ id: 'google_oauth', label: 'Google OAuth 2.0 (Sheets + Drive)', description: 'Validates the configuration and checks Google OAuth and discovery endpoints.' }],
    fields: [
      field({ key: 'clientId', label: 'Google Client ID', type: 'text', required: true, placeholder: '1234567890-abc.apps.googleusercontent.com', description: 'GOOGLE_CLIENT_ID' }),
      field({ key: 'clientSecret', label: 'Google Client Secret', type: 'password', secret: true, required: true, description: 'GOOGLE_CLIENT_SECRET — encrypted at rest and never returned to the browser.' }),
      field({ key: 'redirectUri', label: 'OAuth Redirect URI', type: 'url', placeholder: 'https://your-domain/api/integrations/oauth/callback', description: 'GOOGLE_REDIRECT_URI — must match an authorized redirect URI in Google Cloud.' }),
      field({ key: 'authorizeUrl', label: 'OAuth Authorization URL', type: 'url', defaultValue: 'https://accounts.google.com/o/oauth2/v2/auth', description: 'Official Google endpoint. Override only for a proxy.' }),
      field({ key: 'tokenUrl', label: 'OAuth Token URL', type: 'url', defaultValue: 'https://oauth2.googleapis.com/token', description: 'Official Google endpoint. Override only for a proxy.' }),
      field({ key: 'apiBaseUrl', label: 'Google API Base URL', type: 'url', defaultValue: 'https://www.googleapis.com', description: 'Drive uses this base. Google Sheets uses sheets.googleapis.com unless this is a custom base.' }),
      field({ key: 'sheetsApiEnabled', label: 'Google Sheets API enabled', type: 'boolean', defaultValue: true, description: 'GOOGLE_SHEETS_API_ENABLED' }),
      field({ key: 'driveApiEnabled', label: 'Google Drive API enabled', type: 'boolean', defaultValue: true, description: 'GOOGLE_DRIVE_API_ENABLED' }),
      field({ key: 'oauthScopes', label: 'OAuth scopes', type: 'textarea', placeholder: 'openid email https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive', description: 'Space or comma separated scopes. Leave empty to derive scopes from the enabled APIs.' }),
    ],
  },
];

export const CONFIG_CATEGORY_MAP: Record<string, ConfigCategory> = Object.fromEntries(
  CONFIG_CATEGORIES.map((category) => [category.id, category]),
);

export const CONFIG_CATEGORIES_WITH_AI = [
  { id: 'ai', label: 'AI models & providers', description: 'OpenAI, Anthropic, Gemini, Ollama and custom OpenAI-compatible endpoints are configured on the dedicated AI providers page.', runtime: 'wired', externalPage: '/app/providers' },
  ...CONFIG_CATEGORIES.map((category) => ({ ...category, externalPage: undefined as string | undefined })),
];

export function getConfigCategory(id: string): ConfigCategory | undefined {
  return CONFIG_CATEGORY_MAP[id];
}

export function getConfigAdapter(categoryId: string, adapterId: string): ConfigAdapter | undefined {
  return getConfigCategory(categoryId)?.adapters.find((adapter) => adapter.id === adapterId);
}

export function isConfigSecretField(field: ConfigField): boolean {
  return Boolean(field.secret || field.type === 'password');
}

export function isFieldRequired(field: ConfigField, adapter?: string | null): boolean {
  if (field.required) return true;
  if (field.requiredForAdapters?.length) return Boolean(adapter && field.requiredForAdapters.includes(adapter));
  return false;
}

export function fieldAppliesToAdapter(field: ConfigField, adapter?: string | null): boolean {
  if (!field.adapters?.length) return true;
  return Boolean(adapter && field.adapters.includes(adapter));
}
