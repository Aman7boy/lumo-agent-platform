import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, Mic, Pencil, Plus, RefreshCw, Sparkles, Trash2, Zap } from 'lucide-react';
import { api, timeAgo } from '../lib/api';
import { ConfigurationManager } from './configuration';
import { useAuth } from '../lib/auth';
import {
  Badge,
  Button,
  Card,
  CardBody,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Field,
  Input,
  LoadingBlock,
  Modal,
  PageHeader,
  Select,
  StatCard,
  Table,
  Td,
  Th,
  cn,
  statusTone,
  useToast,
} from '../components/ui';

interface Provider {
  id: string;
  name: string;
  kind: string;
  base_url: string | null;
  api_key_hint: string | null;
  is_enabled: boolean;
  is_system: boolean;
  last_test_status: string | null;
  last_test_error: string | null;
  last_tested_at: string | null;
  created_at: string;
  model_count: number;
  agent_count: number;
  extra_headers?: Record<string, string> | null;
  timeout_ms?: number | null;
  capabilities?: string[] | null;
}

interface ModelRow {
  id: string;
  model_id: string;
  display_name: string | null;
  context_window: number | null;
  capabilities?: string[];
  is_default: boolean;
}

interface CatalogEntry {
  id: string;
  name: string;
  category: 'major' | 'cloud' | 'inference' | 'local';
  schema: string;
  baseUrl: string | null;
  requiresBaseUrl: boolean;
  implemented: boolean;
  unavailableReason?: string;
  docsUrl: string;
  models: { id: string; name: string; contextWindow?: number; capabilities: string[] }[];
  configured: number;
  modelCount: number;
}

const CATEGORY_LABEL: Record<string, string> = {
  major: 'AI model providers',
  cloud: 'Cloud AI platforms',
  inference: 'Inference platforms',
  local: 'Self-hosted / local',
};

const KIND_LABEL: Record<string, string> = {
  openai: 'OpenAI',
  openai_compatible: 'OpenAI-compatible endpoint',
  anthropic: 'Anthropic',
  gemini: 'Google Gemini',
  ollama: 'Ollama (local)',
};

/** Request format the server uses to call this provider. Editable so a wrong pick can be corrected. */
const KIND_OPTIONS: { value: keyof typeof KIND_LABEL; label: string }[] = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'openai_compatible', label: 'Custom endpoint (OpenAI-compatible API)' },
  { value: 'anthropic', label: 'Anthropic Messages API' },
  { value: 'gemini', label: 'Google Gemini API' },
  { value: 'ollama', label: 'Ollama API' },
];

interface ProviderTypeChoice {
  id: string;
  label: string;
  kind: 'openai' | 'openai_compatible' | 'anthropic' | 'gemini' | 'ollama';
  defaultBaseUrl: string;
  requiresBaseUrl: boolean;
  models: string[];
}

/** Used only when the catalog request itself fails, so the form never shows an empty list. */
const FALLBACK_TYPES: ProviderTypeChoice[] = [
  { id: 'openai', label: 'OpenAI', kind: 'openai', defaultBaseUrl: 'https://api.openai.com/v1', requiresBaseUrl: false, models: ['gpt-4o-mini', 'gpt-4o'] },
  { id: 'anthropic', label: 'Anthropic Claude', kind: 'anthropic', defaultBaseUrl: 'https://api.anthropic.com/v1', requiresBaseUrl: false, models: ['claude-sonnet-4-20250514'] },
  { id: 'gemini', label: 'Google Gemini', kind: 'gemini', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', requiresBaseUrl: false, models: ['gemini-2.5-flash'] },
  { id: 'ollama', label: 'Ollama (self-hosted)', kind: 'ollama', defaultBaseUrl: 'http://127.0.0.1:11434/v1', requiresBaseUrl: false, models: ['llama3.2'] },
];

const CUSTOM_TYPE: ProviderTypeChoice = {
  id: 'custom',
  label: 'Custom endpoint (OpenAI-compatible)',
  kind: 'openai_compatible',
  defaultBaseUrl: '',
  requiresBaseUrl: true,
  models: [],
};

export const ProvidersPage = () => {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [createOpen, setCreateOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Provider | null>(null);
  const [editing, setEditing] = useState<Provider | null>(null);
  const [editForm, setEditForm] = useState({ name: '', kind: 'openai', baseUrl: '', apiKey: '', headers: '', timeoutMs: '60000', isEnabled: true, capabilities: ['chat'] as string[] });
  const [modelDraft, setModelDraft] = useState({ providerId: '', modelId: '', displayName: '' });
  const [expanded, setExpanded] = useState<string | null>(null);
  const [preset, setPreset] = useState<CatalogEntry | null>(null);
  const [catalogFilter, setCatalogFilter] = useState<'all' | CatalogEntry['category']>('all');
  const [newProvider, setNewProvider] = useState({
    type: 'openai',
    customKind: 'openai_compatible' as 'openai_compatible' | 'anthropic' | 'gemini' | 'ollama',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    modelId: 'gpt-4o-mini',
    headers: '',
    timeoutMs: '60000',
    capabilities: ['chat'] as string[],
  });

  const { data, isLoading, error, refetch } = useQuery<{ providers: Provider[] }>({
    queryKey: ['providers'],
    queryFn: () => api('/providers'),
  });

  const catalogQuery = useQuery<{ catalog: CatalogEntry[] }>({
    queryKey: ['provider-catalog'],
    queryFn: () => api('/providers/catalog'),
  });

  const models = useQuery<{ models: ModelRow[] }>({
    queryKey: ['provider-models', expanded],
    queryFn: () => api(`/providers/${expanded}/models`),
    enabled: Boolean(expanded),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['providers'] });
    void queryClient.invalidateQueries({ queryKey: ['provider-models'] });
    void queryClient.invalidateQueries({ queryKey: ['provider-catalog'] });
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
  };

  const testMutation = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean; message?: string; detail?: string; latencyMs?: number }>(`/providers/${id}/test`, { method: 'POST', body: {} }),
    onSuccess: (result) => {
      invalidate();
      push({
        tone: 'success',
        title: 'Connection succeeded',
        description: [result?.message ?? result?.detail, result?.latencyMs ? `${result.latencyMs}ms` : null].filter(Boolean).join(' · ') || undefined,
      });
    },
    onError: (err) => {
      invalidate();
      push({ tone: 'error', title: 'Connection failed', description: (err as Error).message });
    },
  });

  const discoverMutation = useMutation({
    mutationFn: (id: string) => api<{ ok?: boolean; discovered?: number; message?: string }>(`/providers/${id}/discover`, { method: 'POST', body: {} }),
    onSuccess: (result) => {
      invalidate();
      push({
        tone: 'success',
        title: 'Model list refreshed',
        description: result?.message ?? `${result?.discovered ?? 0} models found from the provider.`,
      });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not list models', description: (err as Error).message }),
  });

  const toggleMutation = useMutation({
    mutationFn: ({ id, isEnabled }: { id: string; isEnabled: boolean }) =>
      api(`/providers/${id}`, { method: 'PATCH', body: { isEnabled } }),
    onSuccess: () => invalidate(),
    onError: (err) => push({ tone: 'error', title: 'Update failed', description: (err as Error).message }),
  });

  const editMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) => api(`/providers/${id}`, { method: 'PATCH', body }),
    onSuccess: () => {
      setEditing(null);
      invalidate();
      push({ tone: 'success', title: 'Provider updated', description: 'Run "Test connection" to verify the saved settings.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not update provider', description: (err as Error).message }),
  });

  const addModelMutation = useMutation({
    mutationFn: ({ providerId, modelId, displayName }: { providerId: string; modelId: string; displayName?: string }) =>
      api(`/providers/${providerId}/models`, { method: 'POST', body: { modelId, displayName: displayName || undefined } }),
    onSuccess: (_result, variables) => {
      setModelDraft({ providerId: '', modelId: '', displayName: '' });
      void queryClient.invalidateQueries({ queryKey: ['provider-models', variables.providerId] });
      invalidate();
      push({ tone: 'success', title: 'Model added', description: 'The model is now available in the agent builder.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not add model', description: (err as Error).message }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/providers/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingDelete(null);
      invalidate();
      push({ tone: 'success', title: 'Provider deleted' });
    },
    onError: (err) => push({ tone: 'error', title: 'Delete failed', description: (err as Error).message }),
  });

  const providers = data?.providers ?? [];
  const connected = providers.filter((provider) => provider.last_test_status === 'ok').length;
  const catalog = catalogQuery.data?.catalog ?? [];
  const visibleCatalog = catalog.filter((entry) => catalogFilter === 'all' || entry.category === catalogFilter);

  const connectFromCatalog = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!preset) return;
    const form = new FormData(event.currentTarget);
    try {
      await api(`/providers/catalog/${preset.id}`, {
        method: 'POST',
        body: {
          name: String(form.get('name') ?? '').trim() || undefined,
          baseUrl: String(form.get('baseUrl') ?? '').trim() || undefined,
          apiKey: String(form.get('apiKey') ?? '').trim() || null,
        },
      });
      setPreset(null);
      invalidate();
      push({ tone: 'success', title: `${preset.name} connected`, description: 'Run "Test connection" to verify the key.' });
    } catch (err) {
      push({ tone: 'error', title: 'Could not connect provider', description: (err as Error).message });
    }
  };

  const implementedCatalog = catalog.filter((entry) => entry.implemented);
  const providerTypes: ProviderTypeChoice[] = implementedCatalog.length
    ? implementedCatalog.map((entry) => ({
        id: entry.id,
        label: entry.name,
        kind: entry.schema as ProviderTypeChoice['kind'],
        defaultBaseUrl: entry.baseUrl ?? '',
        requiresBaseUrl: entry.requiresBaseUrl,
        models: entry.models.map((model) => model.id),
      }))
    : FALLBACK_TYPES;
  const allTypes = [...providerTypes, CUSTOM_TYPE];
  const selectedType = allTypes.find((entry) => entry.id === newProvider.type) ?? allTypes[0]!;

  const chooseProviderType = (id: string) => {
    const choice = allTypes.find((entry) => entry.id === id) ?? allTypes[0]!;
    setNewProvider((current) => ({
      type: choice.id,
      customKind: choice.id === 'custom' ? current.customKind : (choice.kind === 'openai_compatible' ? 'openai_compatible' : choice.kind === 'anthropic' ? 'anthropic' : choice.kind === 'gemini' ? 'gemini' : 'ollama'),
      name: choice.id === 'custom' ? 'Custom provider' : choice.label,
      baseUrl: choice.defaultBaseUrl,
      apiKey: '',
      modelId: choice.models[0] ?? '',
      headers: '',
      timeoutMs: current.timeoutMs || '60000',
      capabilities: current.capabilities?.length ? current.capabilities : ['chat'],
    }));
  };

  const openEdit = (provider: Provider) => {
    setEditing(provider);
    setEditForm({
      name: provider.name,
      kind: provider.kind,
      baseUrl: provider.base_url ?? '',
      apiKey: '',
      headers: Object.entries(provider.extra_headers ?? {}).map(([key, value]) => `${key}: ${value}`).join('\n'),
      timeoutMs: String(provider.timeout_ms ?? 60000),
      isEnabled: provider.is_enabled,
      capabilities: provider.capabilities?.length ? [...provider.capabilities] : ['chat'],
    });
  };

  const submitEdit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editing) return;
    try {
      const extraHeaders: Record<string, string> = {};
      for (const line of editForm.headers.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const index = trimmed.indexOf(':');
        if (index <= 0) throw new Error(`Header line "${trimmed.slice(0, 30)}" must look like Header-Name: value`);
        extraHeaders[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
      }
      const timeoutMs = Number(editForm.timeoutMs);
      if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000) throw new Error('Timeout must be between 1000 and 300000 ms');
      await editMutation.mutateAsync({
        id: editing.id,
        body: {
          name: editForm.name.trim(),
          kind: editForm.kind,
          baseUrl: editForm.baseUrl.trim() || undefined,
          apiKey: editForm.apiKey.trim() || undefined,
          extraHeaders,
          timeoutMs,
          capabilities: editForm.capabilities,
          isEnabled: editForm.isEnabled,
        },
      });
    } catch (err) {
      push({ tone: 'error', title: 'Could not update provider', description: (err as Error).message });
    }
  };

  const openCreate = () => {
    chooseProviderType('openai');
    setCreateOpen(true);
  };

  const openCustom = () => {
    chooseProviderType('custom');
    setCreateOpen(true);
  };

  const createProvider = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = newProvider.name.trim();
    const baseUrl = newProvider.baseUrl.trim();
    const apiKey = newProvider.apiKey.trim();
    const modelId = newProvider.modelId.trim();
    if (name.length < 2) {
      push({ tone: 'error', title: 'Name is too short', description: 'Use at least two characters for the provider name.' });
      return;
    }
    if (selectedType.requiresBaseUrl && !baseUrl) {
      push({ tone: 'error', title: 'API endpoint required', description: `Enter the endpoint URL that ${selectedType.label} accepts.` });
      return;
    }
    try {
      if (selectedType.id === 'custom') {
        const extraHeaders: Record<string, string> = {};
        for (const line of newProvider.headers.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const index = trimmed.indexOf(':');
          if (index <= 0) throw new Error(`Header line "${trimmed.slice(0, 30)}" must look like Header-Name: value`);
          extraHeaders[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
        }
        const timeout = Number(newProvider.timeoutMs || 60000);
        if (!Number.isFinite(timeout) || timeout < 1000 || timeout > 300000) throw new Error('Timeout must be between 1000 and 300000 ms');
        await api('/providers', {
          method: 'POST',
          body: {
            name,
            kind: newProvider.customKind,
            baseUrl: baseUrl || null,
            apiKey: apiKey || null,
            models: modelId ? [{ modelId, capabilities: newProvider.capabilities.length ? newProvider.capabilities : ['chat'] }] : undefined,
            extraHeaders,
            timeoutMs: timeout,
            capabilities: newProvider.capabilities.length ? newProvider.capabilities : ['chat'],
          },
        });
      } else {
        await api(`/providers/catalog/${selectedType.id}`, {
          method: 'POST',
          body: {
            name,
            apiKey: apiKey || null,
            baseUrl: baseUrl || null,
            models: modelId ? [modelId] : undefined,
          },
        });
      }
      setCreateOpen(false);
      invalidate();
      push({ tone: 'success', title: 'Provider added', description: 'Run "Test connection" to verify the key.' });
    } catch (err) {
      push({ tone: 'error', title: 'Could not add provider', description: (err as Error).message });
    }
  };

  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;

  return (
    <div className="space-y-5">
      <PageHeader
        title="AI providers"
        description="Each workspace brings its own keys. Keys are encrypted server-side and never sent to the browser."
        actions={
          can('provider.write') ? (
            <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
              Add provider
            </Button>
          ) : null
        }
      />

      <div className="grid gap-3 sm:grid-cols-3">
        <StatCard label="Providers" value={providers.length} icon={<Sparkles className="h-4 w-4" />} />
        <StatCard label="Verified" value={connected} hint="Passed a real connection test" />
        <StatCard label="Agents using providers" value={providers.reduce((sum, provider) => sum + provider.agent_count, 0)} />
      </div>

      <Card>
        <CardBody className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-[13.5px] font-semibold text-fg">Provider marketplace</p>
              <p className="text-[11.5px] text-muted">
                Only providers with a working adapter are connectable. Unavailable entries say why.
              </p>
            </div>
            <div className="flex flex-wrap gap-1">
              {(['all', 'major', 'inference', 'local', 'cloud'] as const).map((value) => (
                <Button
                  key={value}
                  size="sm"
                  variant={catalogFilter === value ? 'primary' : 'ghost'}
                  onClick={() => setCatalogFilter(value)}
                >
                  {value === 'all' ? 'All' : CATEGORY_LABEL[value]}
                </Button>
              ))}
            </div>
          </div>
          {catalogQuery.isLoading ? (
            <LoadingBlock lines={2} />
          ) : catalogQuery.isError ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2.5">
              <p className="text-[12.5px] text-danger">
                The provider list could not load: {(catalogQuery.error as Error).message}
              </p>
              <Button size="sm" variant="outline" onClick={() => void catalogQuery.refetch()}>
                Try again
              </Button>
            </div>
          ) : visibleCatalog.length === 0 ? (
            <p className="rounded-lg border border-line bg-elevated/40 px-3 py-2.5 text-[12.5px] text-muted">
              No provider in this category. Use “All” to see every provider.
            </p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {visibleCatalog.map((entry) => (
                <div key={entry.id} className="rounded-lg border border-line bg-elevated/40 p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-[13px] font-semibold text-fg">{entry.name}</p>
                      <p className="text-[11px] text-muted">
                        {entry.implemented ? `${entry.modelCount} preset model${entry.modelCount === 1 ? '' : 's'}` : 'Not available'}
                      </p>
                    </div>
                    {entry.configured > 0 ? <Badge tone="success">connected</Badge> : null}
                  </div>
                  <p className="mt-1 text-[11px] text-muted">
                    {entry.implemented
                      ? entry.schema === 'openai_compatible'
                        ? 'OpenAI-compatible adapter'
                        : `${entry.schema} adapter`
                      : entry.unavailableReason}
                  </p>
                  <div className="mt-2 flex justify-end">
                    {entry.implemented && can('provider.write') ? (
                      <Button size="sm" variant="outline" onClick={() => setPreset(entry)}>
                        Add
                      </Button>
                    ) : (
                      <Badge tone="neutral">{entry.implemented ? 'read only' : 'coming soon'}</Badge>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardBody>
      </Card>

      {isLoading ? (
        <Card>
          <CardBody>
            <LoadingBlock lines={4} />
          </CardBody>
        </Card>
      ) : providers.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Sparkles className="h-5 w-5" />}
            title="No providers configured"
            description="Add an OpenAI, Anthropic, Gemini, Ollama or OpenAI-compatible endpoint with your own API key. Agents cannot reply until a provider is connected."
            action={
              can('provider.write') ? (
                <div className="flex flex-wrap justify-center gap-2">
                  <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={openCreate}>
                    Configure manually
                  </Button>
                  <Button variant="outline" icon={<Plus className="h-4 w-4" />} onClick={openCustom}>
                    + Add Custom Provider
                  </Button>
                </div>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <div className="space-y-3">
          {providers.map((provider) => (
            <Card key={provider.id}>
              <CardBody className="space-y-3">
                <div className="flex flex-wrap items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-[14px] font-semibold text-fg">{provider.name}</p>
                      <Badge tone="neutral">{KIND_LABEL[provider.kind] ?? provider.kind}</Badge>
                      {provider.is_system ? <Badge tone="accent">platform default</Badge> : null}
                      <Badge tone={statusTone(provider.last_test_status ?? undefined)}>
                        {provider.last_test_status === 'ok'
                          ? 'verified'
                          : provider.last_test_status === 'error'
                            ? 'connection failed'
                            : 'not tested'}
                      </Badge>
                      {!provider.is_enabled ? <Badge tone="neutral">disabled</Badge> : null}
                    </div>
                    <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-muted">
                      <span>{provider.model_count} model{provider.model_count === 1 ? '' : 's'}</span>
                      <span>{provider.agent_count} agent{provider.agent_count === 1 ? '' : 's'}</span>
                      {provider.api_key_hint ? <span className="font-mono">{provider.api_key_hint}</span> : null}
                      {provider.base_url ? <span className="truncate font-mono">{provider.base_url}</span> : null}
                      {provider.last_tested_at ? <span>tested {timeAgo(provider.last_tested_at)}</span> : null}
                    </p>
                    {provider.last_test_status === 'error' && provider.last_test_error ? (
                      <p className="mt-2 flex items-start gap-1.5 rounded-md border border-danger/30 bg-danger/5 px-2 py-1.5 text-[11.5px] text-danger">
                        <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" /> {provider.last_test_error}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {can('provider.write') ? (
                      <>
                        <Button
                          size="sm"
                          variant="outline"
                          icon={<Zap className="h-3.5 w-3.5" />}
                          loading={testMutation.isPending && testMutation.variables === provider.id}
                          onClick={() => testMutation.mutate(provider.id)}
                        >
                          Test connection
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<RefreshCw className="h-3.5 w-3.5" />}
                          loading={discoverMutation.isPending && discoverMutation.variables === provider.id}
                          onClick={() => discoverMutation.mutate(provider.id)}
                        >
                          Discover models
                        </Button>
                        {!provider.is_system ? (
                          <Button size="sm" variant="ghost" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => openEdit(provider)}>
                            Edit
                          </Button>
                        ) : null}
                        {!provider.is_system ? (
                          <Button size="sm" variant="ghost" onClick={() => toggleMutation.mutate({ id: provider.id, isEnabled: !provider.is_enabled })}>
                            {provider.is_enabled ? 'Disable' : 'Enable'}
                          </Button>
                        ) : null}
                        {!provider.is_system ? (
                          <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setPendingDelete(provider)}>
                            Delete
                          </Button>
                        ) : null}
                      </>
                    ) : null}
                    <Button size="sm" variant="ghost" onClick={() => setExpanded(expanded === provider.id ? null : provider.id)}>
                      {expanded === provider.id ? 'Hide models' : 'Models'}
                    </Button>
                  </div>
                </div>

                {expanded === provider.id ? (
                  <div className="rounded-lg border border-line bg-elevated/40 p-2">
                    {can('provider.write') ? (
                      <div className="mb-2 flex flex-wrap items-end gap-2 rounded-lg border border-line bg-surface p-2">
                        <div className="min-w-[160px] flex-1">
                          <label htmlFor={`model-id-${provider.id}`} className="mb-1 block text-[11px] font-medium text-muted">Add a custom model ID</label>
                          <Input id={`model-id-${provider.id}`} value={modelDraft.providerId === provider.id ? modelDraft.modelId : ''} onChange={(event) => setModelDraft({ providerId: provider.id, modelId: event.target.value, displayName: modelDraft.providerId === provider.id ? modelDraft.displayName : '' })} placeholder="Exact model id accepted by this provider" />
                        </div>
                        <div className="min-w-[140px] flex-1">
                          <label htmlFor={`model-name-${provider.id}`} className="mb-1 block text-[11px] font-medium text-muted">Display name (optional)</label>
                          <Input id={`model-name-${provider.id}`} value={modelDraft.providerId === provider.id ? modelDraft.displayName : ''} onChange={(event) => setModelDraft({ providerId: provider.id, modelId: modelDraft.providerId === provider.id ? modelDraft.modelId : '', displayName: event.target.value })} placeholder="My model" />
                        </div>
                        <Button size="sm" variant="outline" icon={<Plus className="h-3.5 w-3.5" />} disabled={!(modelDraft.providerId === provider.id && modelDraft.modelId.trim()) || addModelMutation.isPending} onClick={() => addModelMutation.mutate({ providerId: provider.id, modelId: modelDraft.modelId.trim(), displayName: modelDraft.displayName.trim() || undefined })}>Add model</Button>
                      </div>
                    ) : null}
                    {models.isLoading ? (
                      <LoadingBlock lines={2} />
                    ) : (models.data?.models ?? []).length === 0 ? (
                      <p className="px-2 py-3 text-[12px] text-muted">
                        No models registered. Use “Discover models” or add one when creating an agent.
                      </p>
                    ) : (
                      <Table>
                        <thead>
                          <tr>
                            <Th>Model id</Th>
                            <Th>Display name</Th>
                            <Th>Context</Th>
                          </tr>
                        </thead>
                        <tbody>
                          {(models.data?.models ?? []).map((model) => (
                            <tr key={model.id}>
                              <Td className="font-mono text-[11.5px]">{model.model_id}</Td>
                              <Td className="text-muted">{model.display_name ?? '—'}</Td>
                              <Td className="font-mono text-muted">{model.context_window?.toLocaleString() ?? '—'}</Td>
                            </tr>
                          ))}
                        </tbody>
                      </Table>
                    )}
                  </div>
                ) : null}
              </CardBody>
            </Card>
          ))}
        </div>
      )}

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Add AI provider"
        description="The API key is encrypted at rest with the server's secret key."
      >
        <form onSubmit={createProvider} className="space-y-4">
          <Field label="Provider" description="Pick a provider, or a custom endpoint. The fields below change to match it.">
            <Select value={newProvider.type} onChange={(event) => chooseProviderType(event.target.value)}>
              {providerTypes.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.label}
                </option>
              ))}
              <option value={CUSTOM_TYPE.id}>+ Add Custom Provider</option>
            </Select>
          </Field>
          <Field label="Display name" description="How this connection appears in the workspace.">
            <Input
              value={newProvider.name}
              onChange={(event) => setNewProvider((current) => ({ ...current, name: event.target.value }))}
              required
              minLength={2}
              placeholder="Production OpenAI"
            />
          </Field>
          <Field
            label="API endpoint"
            hint={selectedType.requiresBaseUrl || selectedType.kind === 'openai_compatible' ? 'required' : 'optional'}
            description={
              selectedType.id === 'custom'
                ? 'The full base URL of your OpenAI-compatible API, for example https://llm.example.com/v1.'
                : selectedType.defaultBaseUrl
                  ? `Default: ${selectedType.defaultBaseUrl}. Change it only for a proxy or self-hosted gateway.`
                  : 'Enter the exact endpoint URL this provider uses.'
            }
          >
            <Input
              value={newProvider.baseUrl}
              onChange={(event) => setNewProvider((current) => ({ ...current, baseUrl: event.target.value }))}
              type="url"
              required={selectedType.requiresBaseUrl || selectedType.kind === 'openai_compatible'}
              placeholder={selectedType.defaultBaseUrl || 'https://…'}
            />
          </Field>
          <Field
            label="API key"
            hint={selectedType.id === 'ollama' || selectedType.id === 'vllm' || selectedType.id === 'lmstudio' ? 'optional for local' : 'required for hosted APIs'}
            description="Stored encrypted. Only the masked hint is returned later."
          >
            <Input
              value={newProvider.apiKey}
              onChange={(event) => setNewProvider((current) => ({ ...current, apiKey: event.target.value }))}
              type="password"
              autoComplete="off"
              placeholder="sk-…"
            />
          </Field>
          <Field
            label="Model"
            hint="optional"
            description={
              selectedType.models.length
                ? 'Choose a preset model or type the exact id your account can use.'
                : 'Type the exact model id this endpoint accepts.'
            }
          >
            <Input
              value={newProvider.modelId}
              onChange={(event) => setNewProvider((current) => ({ ...current, modelId: event.target.value }))}
              list="new-provider-models"
              placeholder="gpt-4o-mini"
            />
            <datalist id="new-provider-models">
              {selectedType.models.map((model) => (
                <option key={model} value={model} />
              ))}
            </datalist>
          </Field>
          {selectedType.id === 'custom' ? (
            <>
              <Field label="Request format / adapter" description="Choose the API shape your endpoint uses. A custom endpoint is not limited to OpenAI-compatible APIs.">
                <Select value={newProvider.customKind} onChange={(event) => setNewProvider((current) => ({ ...current, customKind: event.target.value as typeof current.customKind }))}>
                  <option value="openai_compatible">OpenAI-compatible chat completions</option>
                  <option value="anthropic">Anthropic Messages API</option>
                  <option value="gemini">Google Gemini generateContent API</option>
                  <option value="ollama">Ollama API</option>
                </Select>
              </Field>
              <Field label="Supported capabilities" description="Used to show what this custom model can do in the agent builder.">
                <div className="flex flex-wrap gap-1.5">
                  {['chat', 'streaming', 'tools', 'vision', 'reasoning', 'embeddings'].map((capability) => {
                    const active = newProvider.capabilities.includes(capability);
                    return (
                      <button
                        key={capability}
                        type="button"
                        onClick={() => setNewProvider((current) => ({ ...current, capabilities: active ? current.capabilities.filter((item) => item !== capability) : [...current.capabilities, capability] }))}
                        className={`rounded-full border px-2.5 py-1 text-[11.5px] ${active ? 'border-primary bg-primary text-on-primary' : 'border-line bg-surface text-muted'}`}
                      >
                        {capability}
                      </button>
                    );
                  })}
                </div>
              </Field>
              <Field label="Additional HTTP headers" hint="optional" description="One header per line, for example X-Tenant: acme. Values are encrypted at rest and never returned to the browser.">
                <textarea
                  value={newProvider.headers}
                  onChange={(event) => setNewProvider((current) => ({ ...current, headers: event.target.value }))}
                  rows={2}
                  placeholder="X-Custom-Header: value"
                  className="w-full rounded-xl border border-line bg-surface px-3.5 py-2 font-mono text-[12px] text-fg outline-none focus:border-primary/70"
                />
              </Field>
              <Field label="Request timeout (ms)" description="Between 1000 and 300000 ms.">
                <Input type="number" min={1000} max={300000} value={newProvider.timeoutMs} onChange={(event) => setNewProvider((current) => ({ ...current, timeoutMs: event.target.value }))} />
              </Field>
            </>
          ) : null}
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary">
              Add provider
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(preset)}
        onClose={() => setPreset(null)}
        title={`Connect ${preset?.name ?? 'provider'}`}
        description="The API key is encrypted at rest and never sent back to the browser."
      >
        <form onSubmit={connectFromCatalog} className="space-y-4">
          <Field label="Display name">
            <Input name="name" defaultValue={preset?.name ?? ''} placeholder={preset?.name ?? ''} />
          </Field>
          <Field
            label="API endpoint"
            hint={preset?.requiresBaseUrl ? 'required' : 'optional'}
            description={preset?.baseUrl ? `Default: ${preset.baseUrl}` : 'This provider needs its endpoint URL.'}
          >
            <Input
              name="baseUrl"
              type="url"
              required={preset?.requiresBaseUrl}
              placeholder={preset?.baseUrl ?? 'https://…'}
            />
          </Field>
          <Field label="API key" description="Stored encrypted. You can update or revoke it later.">
            <Input name="apiKey" type="password" autoComplete="off" placeholder="sk-…" />
          </Field>
          {preset?.models.length ? (
            <p className="text-[11.5px] text-muted">
              This adds {preset.models.length} preset model{preset.models.length === 1 ? '' : 's'}:{' '}
              {preset.models.map((model) => model.id).join(', ')}. You can add more models after saving.
            </p>
          ) : (
            <p className="text-[11.5px] text-muted">
              No preset models. Register the exact model id your endpoint accepts after saving.
            </p>
          )}
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => setPreset(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary">
              Connect provider
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
        title={`Edit ${editing?.name ?? 'AI provider'}`}
        description="Secrets stay encrypted. Leave the API key blank to keep the saved key. Saving new connection settings does not mark the provider as tested."
      >
        <form onSubmit={submitEdit} className="space-y-4">
          <Field label="Display name">
            <Input value={editForm.name} onChange={(event) => setEditForm((current) => ({ ...current, name: event.target.value }))} required minLength={2} maxLength={120} />
          </Field>
          <Field label="Provider kind" description="The API format the server uses to call this provider. Change it if the provider was saved with the wrong type.">
            <Select value={editForm.kind} onChange={(event) => setEditForm((current) => ({ ...current, kind: event.target.value }))}>
              {KIND_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="API endpoint"
            hint={editForm.kind === 'openai_compatible' ? 'required' : 'optional'}
            description="The full base URL of the API, for example https://api.z.ai/api/paas/v4. Change it only for a proxy or self-hosted gateway."
          >
            <Input
              type="url"
              value={editForm.baseUrl}
              onChange={(event) => setEditForm((current) => ({ ...current, baseUrl: event.target.value }))}
              required={editForm.kind === 'openai_compatible'}
              placeholder={editing?.base_url ?? 'https://…'}
            />
          </Field>
          <Field label="API key" hint="leave blank to keep" description={editing?.api_key_hint ? `Saved key: ${editing.api_key_hint}` : 'No API key saved yet.'}>
            <Input type="password" autoComplete="off" value={editForm.apiKey} onChange={(event) => setEditForm((current) => ({ ...current, apiKey: event.target.value }))} placeholder="Enter a new key to replace the saved key" />
          </Field>
          <Field label="Additional HTTP headers" hint="optional" description="One header per line: Header-Name: value. These values are encrypted at rest.">
            <textarea
              value={editForm.headers}
              onChange={(event) => setEditForm((current) => ({ ...current, headers: event.target.value }))}
              rows={2}
              placeholder="X-Custom-Header: value"
              className="w-full rounded-xl border border-line bg-surface px-3.5 py-2 font-mono text-[12px] text-fg outline-none focus:border-primary/70"
            />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Timeout (ms)">
              <Input type="number" min={1000} max={300000} value={editForm.timeoutMs} onChange={(event) => setEditForm((current) => ({ ...current, timeoutMs: event.target.value }))} />
            </Field>
            <Field label="Provider state">
              <Select value={editForm.isEnabled ? 'enabled' : 'disabled'} onChange={(event) => setEditForm((current) => ({ ...current, isEnabled: event.target.value === 'enabled' }))}>
                <option value="enabled">Enabled</option>
                <option value="disabled">Disabled</option>
              </Select>
            </Field>
          </div>
          <Field label="Supported capabilities" description="Used to show what this provider can do in the agent builder.">
            <div className="flex flex-wrap gap-1.5">
              {['chat', 'streaming', 'tools', 'vision', 'reasoning', 'embeddings'].map((capability) => {
                const active = editForm.capabilities.includes(capability);
                return (
                  <button
                    key={capability}
                    type="button"
                    onClick={() => setEditForm((current) => ({ ...current, capabilities: active ? current.capabilities.filter((item) => item !== capability) : [...current.capabilities, capability] }))}
                    className={`rounded-full border px-2.5 py-1 text-[11.5px] ${active ? 'border-primary bg-primary text-on-primary' : 'border-line bg-surface text-muted'}`}
                  >
                    {capability}
                  </button>
                );
              })}
            </div>
          </Field>
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
            <Button type="submit" variant="primary" loading={editMutation.isPending}>Save changes</Button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => pendingDelete && deleteMutation.mutate(pendingDelete.id)}
        loading={deleteMutation.isPending}
        title={`Delete ${pendingDelete?.name ?? 'provider'}?`}
        description="Agents using this provider will stop replying until another provider is selected."
        confirmLabel="Delete provider"
      />
    </div>
  );
};

/* ----------------------------------- voice --------------------------------- */

interface VoiceProvider {
  id: string;
  name: string;
  kind: string;
  base_url: string | null;
  api_key_hint: string | null;
  is_enabled: boolean;
  last_test_status: string | null;
  last_test_error: string | null;
  created_at: string;
  voice_count?: number;
}

interface VoiceModelRow {
  id: string;
  voice_id: string;
  display_name: string | null;
  language: string | null;
  gender: string | null;
  is_default: boolean;
}

const VOICE_KINDS: Record<string, string> = {
  elevenlabs: 'ElevenLabs',
  openai: 'OpenAI TTS',
  google: 'Google Cloud TTS',
  deepgram: 'Deepgram',
  cartesia: 'Cartesia',
  custom: 'Custom endpoint',
};

/** Common voice ids offered as one-click options. Any other id can be typed. */
const VOICE_SUGGESTIONS: Record<string, { voiceId: string; label: string }[]> = {
  openai: [
    { voiceId: 'alloy', label: 'Alloy' },
    { voiceId: 'nova', label: 'Nova' },
    { voiceId: 'shimmer', label: 'Shimmer' },
    { voiceId: 'onyx', label: 'Onyx' },
  ],
  elevenlabs: [
    { voiceId: '21m00Tcm4TlvDq8ikWAM', label: 'Rachel' },
    { voiceId: 'pNInz6obpgDQGcFmaJgB', label: 'Adam' },
    { voiceId: 'EXAVITQu4vr4xnSDxMaL', label: 'Sarah' },
  ],
  google: [
    { voiceId: 'en-US-Neural2-A', label: 'English US — Neural2 A' },
    { voiceId: 'en-US-Neural2-C', label: 'English US — Neural2 C' },
    { voiceId: 'en-GB-Neural2-A', label: 'English UK — Neural2 A' },
  ],
  deepgram: [
    { voiceId: 'aura-asteria-en', label: 'Asteria' },
    { voiceId: 'aura-orion-en', label: 'Orion' },
  ],
  cartesia: [
    { voiceId: 'a0e99841-438c-4a64-b679-ae501e7d6091', label: 'Barbershop Man' },
    { voiceId: 'f786b574-daa5-4673-aa0c-cbe3e8534c02', label: 'Friendly Reading Woman' },
  ],
  custom: [],
};

export const VoicePage = () => {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [createOpen, setCreateOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<VoiceProvider | null>(null);
  const [voicesTarget, setVoicesTarget] = useState<VoiceProvider | null>(null);
  const [pendingDelete, setPendingDelete] = useState<VoiceProvider | null>(null);
  const [pendingDeleteVoice, setPendingDeleteVoice] = useState<VoiceModelRow | null>(null);
  const [voiceForm, setVoiceForm] = useState({ voiceId: '', displayName: '', language: 'en' });

  const { data, isLoading } = useQuery<{ providers: VoiceProvider[] }>({
    queryKey: ['voice-providers'],
    queryFn: () => api('/voice/providers'),
  });
  const voicesQuery = useQuery<{ voices: VoiceModelRow[] }>({
    queryKey: ['voice-models', voicesTarget?.id],
    queryFn: () => api(`/voice/providers/${voicesTarget!.id}/voices`),
    enabled: Boolean(voicesTarget),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['voice-providers'] });
    void queryClient.invalidateQueries({ queryKey: ['voice-options'] });
    void queryClient.invalidateQueries({ queryKey: ['voice-models'] });
  };

  const testMutation = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean; message?: string }>(`/voice/providers/${id}/test`, { method: 'POST', body: {} }),
    onSuccess: (result) => {
      invalidate();
      push({ tone: 'success', title: 'Voice provider verified', description: result?.message });
    },
    onError: (err) => {
      invalidate();
      push({ tone: 'error', title: 'Voice test failed', description: (err as Error).message });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/voice/providers/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingDelete(null);
      invalidate();
      push({ tone: 'success', title: 'Voice provider removed' });
    },
    onError: (err) => push({ tone: 'error', title: 'Delete failed', description: (err as Error).message }),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api(`/voice/providers/${id}`, { method: 'PATCH', body }),
    onSuccess: () => {
      setEditTarget(null);
      invalidate();
      push({ tone: 'success', title: 'Voice provider updated' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not update voice provider', description: (err as Error).message }),
  });

  const addVoiceMutation = useMutation({
    mutationFn: ({ providerId, body }: { providerId: string; body: Record<string, unknown> }) =>
      api(`/voice/providers/${providerId}/voices`, { method: 'POST', body }),
    onSuccess: () => {
      setVoiceForm({ voiceId: '', displayName: '', language: 'en' });
      invalidate();
      push({ tone: 'success', title: 'Voice added', description: 'This voice is now available in the agent builder.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not add voice', description: (err as Error).message }),
  });

  const deleteVoiceMutation = useMutation({
    mutationFn: ({ providerId, modelId }: { providerId: string; modelId: string }) =>
      api(`/voice/providers/${providerId}/voices/${modelId}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingDeleteVoice(null);
      invalidate();
      push({ tone: 'success', title: 'Voice removed' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not remove voice', description: (err as Error).message }),
  });

  const providers = data?.providers ?? [];
  const voices = voicesQuery.data?.voices ?? [];
  const suggestions = VOICE_SUGGESTIONS[voicesTarget?.kind ?? ''] ?? [];

  const createProvider = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = String(form.get('name') ?? '').trim();
    const kind = String(form.get('kind') ?? 'elevenlabs');
    try {
      const created = await api<{ id: string }>('/voice/providers', {
        method: 'POST',
        body: {
          name,
          kind,
          baseUrl: String(form.get('baseUrl') ?? '').trim() || null,
          apiKey: String(form.get('apiKey') ?? '').trim() || null,
        },
      });
      setCreateOpen(false);
      invalidate();
      push({ tone: 'success', title: 'Voice provider added', description: 'Add at least one voice id so the provider can be tested and used by agents.' });
      if (created?.id) {
        setVoiceForm({ voiceId: '', displayName: '', language: 'en' });
        setVoicesTarget({ id: created.id, name, kind, base_url: null, api_key_hint: null, is_enabled: true, last_test_status: null, last_test_error: null, created_at: new Date().toISOString() });
      }
    } catch (err) {
      push({ tone: 'error', title: 'Could not add voice provider', description: (err as Error).message });
    }
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Voice"
        description="Text-to-speech providers for agents that speak. Without a provider, voice replies are unavailable — not simulated."
        actions={
          can('voice.write') ? (
            <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setCreateOpen(true)}>
              Add voice provider
            </Button>
          ) : null
        }
      />

      {isLoading ? (
        <Card>
          <CardBody>
            <LoadingBlock lines={3} />
          </CardBody>
        </Card>
      ) : providers.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Mic className="h-5 w-5" />}
            title="No voice provider"
            description="Add ElevenLabs, OpenAI, Google, Deepgram or Cartesia credentials to let agents answer with audio."
          />
        </Card>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {providers.map((provider) => (
            <Card key={provider.id}>
              <CardBody className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-[14px] font-semibold text-fg">{provider.name}</p>
                  <Badge tone="neutral">{VOICE_KINDS[provider.kind] ?? provider.kind}</Badge>
                  <Badge tone={statusTone(provider.last_test_status ?? undefined)}>
                    {provider.last_test_status === 'success' ? 'verified' : provider.last_test_status === 'error' ? 'failed' : 'not tested'}
                  </Badge>
                </div>
                {provider.api_key_hint ? <p className="font-mono text-[11px] text-muted">{provider.api_key_hint}</p> : null}
                {provider.last_test_error ? (
                  <p className={cn('rounded-md border border-danger/30 bg-danger/5 px-2 py-1.5 text-[11.5px] text-danger')}>
                    {provider.last_test_error}
                  </p>
                ) : null}
                {can('voice.write') ? (
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      icon={<Mic className="h-3.5 w-3.5" />}
                      onClick={() => {
                        setVoiceForm({ voiceId: '', displayName: '', language: 'en' });
                        setVoicesTarget(provider);
                      }}
                    >
                      Voices ({provider.voice_count ?? 0})
                    </Button>
                    <Button size="sm" variant="outline" icon={<Check className="h-3.5 w-3.5" />} onClick={() => testMutation.mutate(provider.id)}>
                      Test
                    </Button>
                    <Button size="sm" variant="ghost" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setEditTarget(provider)}>
                      Edit
                    </Button>
                    <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setPendingDelete(provider)}>
                      Remove
                    </Button>
                  </div>
                ) : null}
              </CardBody>
            </Card>
          ))}
        </div>
      )}

      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="Add voice provider" size="lg">
        <form onSubmit={createProvider} className="space-y-4">
          <Field label="Display name">
            <Input name="name" required placeholder="ElevenLabs production" />
          </Field>
          <Field label="Provider">
            <Select name="kind" defaultValue="elevenlabs">
              {Object.entries(VOICE_KINDS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="API endpoint" hint="optional" description="Leave empty to use the provider default URL.">
            <Input name="baseUrl" type="url" placeholder="https://api.elevenlabs.io" />
          </Field>
          <Field label="API key">
            <Input name="apiKey" type="password" autoComplete="off" />
          </Field>
          <p className="rounded-lg border border-line bg-elevated/40 px-3 py-2 text-[11.5px] leading-relaxed text-muted">
            After saving you choose a voice id from common options or type any voice id from your provider. Without a voice id a provider cannot be tested.
          </p>
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary">
              Add provider
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(voicesTarget)}
        onClose={() => setVoicesTarget(null)}
        title={`Voices — ${voicesTarget?.name ?? ''}`}
        description="Add one or more voice ids from your provider. The agent builder lists these voices for this provider."
        size="lg"
      >
        <div className="space-y-4">
          {voicesQuery.isLoading ? (
            <LoadingBlock lines={2} />
          ) : voices.length === 0 ? (
            <p className="rounded-lg border border-line bg-elevated/40 px-3 py-2 text-[12px] text-muted">
              No voices yet. Choose a common voice below or type the exact voice id from your provider.
            </p>
          ) : (
            <ul className="divide-y divide-line/60 rounded-lg border border-line">
              {voices.map((voice) => (
                <li key={voice.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-[12.5px] font-medium text-fg">{voice.display_name ?? voice.voice_id}</p>
                    <p className="truncate font-mono text-[10.5px] text-muted">
                      {voice.voice_id}
                      {voice.language ? ` · ${voice.language}` : ''}
                    </p>
                  </div>
                  {can('voice.write') ? (
                    <Button size="sm" variant="ghost" icon={<Trash2 className="h-3 w-3" />} onClick={() => setPendingDeleteVoice(voice)}>
                      Remove
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {can('voice.write') ? (
            <form
              className="space-y-3 rounded-lg border border-line p-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (!voicesTarget) return;
                addVoiceMutation.mutate({
                  providerId: voicesTarget.id,
                  body: {
                    voiceId: voiceForm.voiceId.trim(),
                    displayName: voiceForm.displayName.trim() || undefined,
                    language: voiceForm.language.trim() || undefined,
                  },
                });
              }}
            >
              <p className="text-[12.5px] font-medium text-fg">Add a voice</p>
              {suggestions.length ? (
                <div className="space-y-1.5">
                  <p className="text-[11.5px] text-muted">Common {VOICE_KINDS[voicesTarget?.kind ?? ''] ?? ''} voices</p>
                  <div className="flex flex-wrap gap-1.5">
                    {suggestions.map((option) => (
                      <button
                        key={option.voiceId}
                        type="button"
                        onClick={() => setVoiceForm((current) => ({ ...current, voiceId: option.voiceId, displayName: option.label }))}
                        className={cn(
                          'rounded-full border px-3 py-1.5 text-[12px] transition-colors',
                          voiceForm.voiceId === option.voiceId ? 'border-primary bg-primary text-on-primary' : 'border-line bg-surface text-muted hover:text-fg',
                        )}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="Voice ID" description="Exact voice id accepted by the provider.">
                  <Input
                    value={voiceForm.voiceId}
                    onChange={(event) => setVoiceForm((current) => ({ ...current, voiceId: event.target.value }))}
                    placeholder="alloy, 21m00Tcm…, en-US-Neural2-A"
                    required
                    autoComplete="off"
                  />
                </Field>
                <Field label="Display name">
                  <Input
                    value={voiceForm.displayName}
                    onChange={(event) => setVoiceForm((current) => ({ ...current, displayName: event.target.value }))}
                    placeholder="Alloy"
                  />
                </Field>
                <Field label="Language">
                  <Input
                    value={voiceForm.language}
                    onChange={(event) => setVoiceForm((current) => ({ ...current, language: event.target.value }))}
                    placeholder="en"
                  />
                </Field>
              </div>
              <Button type="submit" variant="primary" loading={addVoiceMutation.isPending} disabled={!voiceForm.voiceId.trim()}>
                Add voice
              </Button>
            </form>
          ) : null}
        </div>
      </Modal>

      <Modal open={Boolean(editTarget)} onClose={() => setEditTarget(null)} title={`Edit ${editTarget?.name ?? 'voice provider'}`} size="lg">
        {editTarget ? (
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              const body: Record<string, unknown> = {
                name: String(form.get('name') ?? '').trim(),
                kind: String(form.get('kind') ?? editTarget.kind),
                baseUrl: String(form.get('baseUrl') ?? '').trim() || null,
                isEnabled: form.get('isEnabled') === 'on',
              };
              const apiKey = String(form.get('apiKey') ?? '').trim();
              if (apiKey) body.apiKey = apiKey;
              updateMutation.mutate({ id: editTarget.id, body });
            }}
          >
            <Field label="Display name">
              <Input name="name" defaultValue={editTarget.name} required minLength={2} />
            </Field>
            <Field label="Provider type" description="Change the API format for this provider. Leave the API endpoint empty to use the default URL for the new type.">
              <Select name="kind" defaultValue={editTarget.kind}>
                {Object.entries(VOICE_KINDS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="API endpoint" hint="optional" description="Leave empty to use the default endpoint for the chosen provider type.">
              <Input name="baseUrl" type="url" defaultValue={editTarget.base_url ?? ''} placeholder="https://api.elevenlabs.io" />
            </Field>
            <Field label="API key" hint={editTarget.api_key_hint ? 'leave blank to keep' : 'optional'}>
              <Input name="apiKey" type="password" autoComplete="new-password" placeholder={editTarget.api_key_hint ? `Saved (${editTarget.api_key_hint}) — leave blank to keep` : 'Enter a new API key'} />
            </Field>
            <label className="flex items-center gap-2 text-[12.5px] text-fg">
              <input type="checkbox" name="isEnabled" defaultChecked={editTarget.is_enabled} className="h-4 w-4" />
              Provider enabled
            </label>
            <div className="flex justify-end gap-2 border-t border-line pt-3">
              <Button type="button" variant="ghost" onClick={() => setEditTarget(null)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={updateMutation.isPending}>
                Save provider
              </Button>
            </div>
          </form>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={Boolean(pendingDeleteVoice)}
        onClose={() => setPendingDeleteVoice(null)}
        onConfirm={() =>
          pendingDeleteVoice && voicesTarget
            ? deleteVoiceMutation.mutate({ providerId: voicesTarget.id, modelId: pendingDeleteVoice.id })
            : undefined
        }
        loading={deleteVoiceMutation.isPending}
        title="Remove this voice?"
        description="Agents configured with this voice must pick another one."
        confirmLabel="Remove voice"
      />

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => pendingDelete && deleteMutation.mutate(pendingDelete.id)}
        loading={deleteMutation.isPending}
        title={`Remove ${pendingDelete?.name ?? 'voice provider'}?`}
        description="Agents configured with this provider lose audio replies."
        confirmLabel="Remove"
      />

      <div className="space-y-3 border-t border-line pt-5">
        <div>
          <h2 className="text-[16px] font-semibold text-fg">Speech-to-text, TTS and voice processing</h2>
          <p className="mt-1 text-[12.5px] text-muted">
            Configure multiple STT and TTS providers with your own credentials, models, voices, endpoints and parameters. Add custom providers without a code change. The default active, tested STT provider is used for voice transcription; the default TTS provider is used when an agent has no legacy voice selected.
          </p>
        </div>
        <ConfigurationManager scope="tenant" initialCategory="tts" categoriesFilter={['stt', 'tts', 'voice_processing', 'audio_processing']} />
      </div>
    </div>
  );
};
