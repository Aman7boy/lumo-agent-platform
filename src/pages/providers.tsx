import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, Mic, Plus, RefreshCw, Sparkles, Trash2, Zap } from 'lucide-react';
import { api, timeAgo } from '../lib/api';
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
}

interface ModelRow {
  id: string;
  model_id: string;
  display_name: string | null;
  context_window: number | null;
  is_default: boolean;
}

const KIND_LABEL: Record<string, string> = {
  openai: 'OpenAI',
  openai_compatible: 'OpenAI-compatible endpoint',
  anthropic: 'Anthropic',
  gemini: 'Google Gemini',
  ollama: 'Ollama (local)',
};

export const ProvidersPage = () => {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [createOpen, setCreateOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Provider | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  const { data, isLoading, error, refetch } = useQuery<{ providers: Provider[] }>({
    queryKey: ['providers'],
    queryFn: () => api('/providers'),
  });

  const models = useQuery<{ models: ModelRow[] }>({
    queryKey: ['provider-models', expanded],
    queryFn: () => api(`/providers/${expanded}/models`),
    enabled: Boolean(expanded),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['providers'] });
    void queryClient.invalidateQueries({ queryKey: ['provider-models'] });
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
  const connected = providers.filter((provider) => provider.last_test_status === 'success').length;

  const createProvider = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const modelId = String(form.get('modelId') ?? '').trim();
    try {
      await api('/providers', {
        method: 'POST',
        body: {
          name: String(form.get('name') ?? '').trim(),
          kind: String(form.get('kind') ?? 'openai'),
          baseUrl: String(form.get('baseUrl') ?? '').trim() || null,
          apiKey: String(form.get('apiKey') ?? '').trim() || null,
          models: modelId ? [{ modelId }] : undefined,
        },
      });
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
            <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setCreateOpen(true)}>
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
                <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setCreateOpen(true)}>
                  Add your first provider
                </Button>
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
                        {provider.last_test_status === 'success'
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
                        <Button size="sm" variant="ghost" onClick={() => toggleMutation.mutate({ id: provider.id, isEnabled: !provider.is_enabled })}>
                          {provider.is_enabled ? 'Disable' : 'Enable'}
                        </Button>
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
          <Field label="Display name">
            <Input name="name" required minLength={2} placeholder="Production OpenAI" />
          </Field>
          <Field label="Provider type">
            <Select name="kind" defaultValue="openai">
              {Object.entries(KIND_LABEL).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="API endpoint" hint="optional" description="Required for OpenAI-compatible, Azure or self-hosted endpoints.">
            <Input name="baseUrl" type="url" placeholder="https://api.openai.com/v1" />
          </Field>
          <Field label="API key">
            <Input name="apiKey" type="password" autoComplete="off" placeholder="sk-…" />
          </Field>
          <Field label="Default model" hint="optional">
            <Input name="modelId" placeholder="gpt-4o-mini" />
          </Field>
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
}

const VOICE_KINDS: Record<string, string> = {
  elevenlabs: 'ElevenLabs',
  openai: 'OpenAI TTS',
  google: 'Google Cloud TTS',
  deepgram: 'Deepgram',
  cartesia: 'Cartesia',
  custom: 'Custom endpoint',
};

export const VoicePage = () => {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [createOpen, setCreateOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<VoiceProvider | null>(null);

  const { data, isLoading } = useQuery<{ providers: VoiceProvider[] }>({
    queryKey: ['voice-providers'],
    queryFn: () => api('/voice/providers'),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['voice-providers'] });
    void queryClient.invalidateQueries({ queryKey: ['voice-options'] });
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

  const providers = data?.providers ?? [];

  const createProvider = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api('/voice/providers', {
        method: 'POST',
        body: {
          name: String(form.get('name') ?? '').trim(),
          kind: String(form.get('kind') ?? 'elevenlabs'),
          baseUrl: String(form.get('baseUrl') ?? '').trim() || null,
          apiKey: String(form.get('apiKey') ?? '').trim() || null,
        },
      });
      setCreateOpen(false);
      invalidate();
      push({ tone: 'success', title: 'Voice provider added' });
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
                  <div className="flex gap-1.5">
                    <Button size="sm" variant="outline" icon={<Check className="h-3.5 w-3.5" />} onClick={() => testMutation.mutate(provider.id)}>
                      Test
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

      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="Add voice provider">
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
          <Field label="API endpoint" hint="optional">
            <Input name="baseUrl" type="url" placeholder="https://api.elevenlabs.io" />
          </Field>
          <Field label="API key">
            <Input name="apiKey" type="password" autoComplete="off" />
          </Field>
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

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => pendingDelete && deleteMutation.mutate(pendingDelete.id)}
        loading={deleteMutation.isPending}
        title={`Remove ${pendingDelete?.name ?? 'voice provider'}?`}
        description="Agents configured with this provider lose audio replies."
        confirmLabel="Remove"
      />
    </div>
  );
};
