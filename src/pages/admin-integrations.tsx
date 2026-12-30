import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Plug, ShieldCheck } from 'lucide-react';
import { api, formatDateTime } from '../lib/api';
import { useAuth } from '../lib/auth';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  ErrorState,
  Field,
  Input,
  LoadingBlock,
  PageHeader,
  StatCard,
  Switch,
  Table,
  Td,
  Th,
  useToast,
} from '../components/ui';

interface ProviderRow {
  id: string;
  name: string;
  category: string;
  provider: string;
  authType: string;
  enabled: boolean;
  connections: number;
  organizations: number;
  tools: number;
  executions: number;
  success: number;
  failed: number;
  pending: number;
  avgMs: number;
  lastExecutionAt: string | null;
}

interface Payload {
  composio: { configured: boolean };
  providers: ProviderRow[];
  errors: { integrationId: string; name: string; failures: number; lastError: string | null; lastAt: string | null }[];
  usage: { integrationId: string; name: string; calls: number }[];
}

interface ComposioSettings {
  status: 'not_configured' | 'configuration_required' | 'connected' | 'authentication_failed' | 'service_unavailable' | 'operational';
  configured: boolean;
  source: string;
  apiKeyHint: string | null;
  baseUrl: string;
  webhook: { secretConfigured: boolean; subscriptionId: string | null; url: string | null };
  lastVerifiedAt: string | null;
  lastVerificationError: string | null;
  lastVerificationStatus: string | null;
  message: string;
  verified?: boolean;
  webhookError?: string | null;
}

const COMPOSIO_STATUS_LABEL: Record<ComposioSettings['status'], string> = {
  not_configured: 'Not configured',
  configuration_required: 'Configuration required',
  connected: 'Connected',
  authentication_failed: 'Authentication failed',
  service_unavailable: 'Service unavailable',
  operational: 'Operational',
};

function composioTone(status: ComposioSettings['status']): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'operational' || status === 'connected') return 'success';
  if (status === 'authentication_failed' || status === 'service_unavailable') return 'danger';
  if (status === 'configuration_required') return 'warning';
  return 'neutral';
}

export default function AdminIntegrationsPage() {
  const { me } = useAuth();
  const { push } = useToast();
  const queryClient = useQueryClient();
  const isAdmin = Boolean(me?.user?.isPlatformAdmin);

  const data = useQuery<Payload>({
    queryKey: ['admin-integration-providers'],
    queryFn: () => api('/admin/integration-providers'),
    enabled: isAdmin,
  });

  const composioQuery = useQuery<ComposioSettings>({
    queryKey: ['admin-composio-settings'],
    queryFn: () => api('/admin/composio-settings'),
    enabled: isAdmin,
  });
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [baseUrlDraft, setBaseUrlDraft] = useState('https://backend.composio.dev/api/v3.1');
  const [webhookUrlDraft, setWebhookUrlDraft] = useState('');
  const [webhookSecretDraft, setWebhookSecretDraft] = useState('');
  const [enableWebhooks, setEnableWebhooks] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);

  useEffect(() => {
    if (composioQuery.data) {
      setBaseUrlDraft(composioQuery.data.baseUrl);
      setWebhookUrlDraft(composioQuery.data.webhook.url ?? `${window.location.origin}/api/integrations/composio/webhook`);
    }
  }, [composioQuery.data]);

  const invalidateComposio = () => {
    void queryClient.invalidateQueries({ queryKey: ['admin-composio-settings'] });
    void queryClient.invalidateQueries({ queryKey: ['admin-integration-providers'] });
  };

  const testComposio = useMutation({
    mutationFn: async () =>
      api<{ ok: boolean; message: string }>('/admin/composio-settings/test', {
        method: 'POST',
        body: { apiKey: apiKeyDraft.trim() || undefined, baseUrl: baseUrlDraft.trim() || undefined },
      }),
    onSuccess: (result) => setTestResult(result.ok ? `Connected. ${result.message}` : `Not connected. ${result.message}`),
    onError: (err) => setTestResult(`Not connected. ${(err as Error).message}`),
  });

  const saveComposio = useMutation({
    mutationFn: async () =>
      api<ComposioSettings>('/admin/composio-settings', {
        method: 'PATCH',
        body: {
          apiKey: apiKeyDraft.trim() || undefined,
          baseUrl: baseUrlDraft.trim() || undefined,
          webhookUrl: webhookUrlDraft.trim() || undefined,
          webhookSecret: webhookSecretDraft.trim() || undefined,
          enableWebhooks,
        },
      }),
    onSuccess: (result) => {
      invalidateComposio();
      setApiKeyDraft('');
      setWebhookSecretDraft('');
      push({
        tone: result.verified ? 'success' : 'error',
        title: result.verified ? 'Composio settings saved and verified' : 'Settings saved, but Composio did not verify',
        description: result.webhookError ?? result.message,
      });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not save Composio settings', description: (err as Error).message }),
  });

  const clearComposio = useMutation({
    mutationFn: async () => api('/admin/composio-settings', { method: 'PATCH', body: { clearApiKey: true } }),
    onSuccess: () => {
      invalidateComposio();
      push({ tone: 'success', title: 'Composio key cleared' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not clear the Composio key', description: (err as Error).message }),
  });

  const clearComposioWebhookSecret = useMutation({
    mutationFn: async () => api('/admin/composio-settings', { method: 'PATCH', body: { clearWebhookSecret: true } }),
    onSuccess: () => {
      invalidateComposio();
      push({ tone: 'success', title: 'Webhook secret cleared' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not clear the webhook secret', description: (err as Error).message }),
  });

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api(`/admin/integration-providers/${id}`, { method: 'PATCH', body: { enabled } }),
    onSuccess: (_result, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['admin-integration-providers'] });
      push({ tone: 'success', title: variables.enabled ? 'Provider enabled' : 'Provider disabled' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not update provider', description: (err as Error).message }),
  });

  if (!isAdmin) {
    return (
      <Card>
        <CardBody className="text-[13px] text-muted">Integration administration is restricted to platform administrators.</CardBody>
      </Card>
    );
  }
  if (data.isLoading) {
    return (
      <Card>
        <CardBody>
          <LoadingBlock lines={6} />
        </CardBody>
      </Card>
    );
  }
  if (data.error) return <ErrorState error={data.error} onRetry={() => void data.refetch()} />;

  const payload = data.data!;
  const composio = composioQuery.data;
  const providers = payload.providers;
  const totals = providers.reduce(
    (acc, provider) => ({
      connections: acc.connections + provider.connections,
      executions: acc.executions + provider.executions,
      failed: acc.failed + provider.failed,
    }),
    { connections: 0, executions: 0, failed: 0 },
  );

  return (
    <div className="space-y-5">
      <PageHeader
        title="Integration providers"
        description="Platform-wide integration health. Credentials and OAuth tokens are never shown here."
        actions={
          composio ? (
            <Badge tone={composioTone(composio.status)}>{COMPOSIO_STATUS_LABEL[composio.status]}</Badge>
          ) : (
            <Badge tone={payload.composio.configured ? 'success' : 'warning'}>{payload.composio.configured ? 'Composio connected' : 'Composio not configured'}</Badge>
          )
        }
      />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Providers" value={providers.length} hint={`${providers.filter((provider) => provider.enabled).length} enabled`} icon={<Plug className="h-4 w-4" />} />
        <StatCard label="Connections" value={totals.connections} hint={`${providers.reduce((sum, provider) => sum + provider.organizations, 0)} org connections`} />
        <StatCard label="Executions" value={totals.executions} />
        <StatCard label="Failures" value={totals.failed} hint="All-time failed executions" />
      </div>

      <Card>
        <CardHeader
          title="Composio"
          description="Platform project key for toolkit discovery and customer account links. Stored encrypted; only a masked hint is shown. A server COMPOSIO_API_KEY still works as a fallback."
          action={composio ? <Badge tone={composioTone(composio.status)}>{COMPOSIO_STATUS_LABEL[composio.status]}</Badge> : null}
        />
        <CardBody className="space-y-4">
          {composioQuery.isLoading ? (
            <LoadingBlock lines={3} />
          ) : composio ? (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Composio API key" htmlFor="composio-api-key">
                  <Input
                    id="composio-api-key"
                    type="password"
                    autoComplete="off"
                    value={apiKeyDraft}
                    onChange={(event) => setApiKeyDraft(event.target.value)}
                    placeholder={composio.configured ? `Saved key ${composio.apiKeyHint ?? ''} — leave blank to keep it` : 'Paste the project API key'}
                  />
                </Field>
                <Field label="API base URL" htmlFor="composio-base-url">
                  <Input id="composio-base-url" value={baseUrlDraft} onChange={(event) => setBaseUrlDraft(event.target.value)} placeholder="https://backend.composio.dev/api/v3.1" />
                </Field>
                <Field label="Webhook URL" htmlFor="composio-webhook-url" hint="Composio sends connection events to this address.">
                  <Input id="composio-webhook-url" value={webhookUrlDraft} onChange={(event) => setWebhookUrlDraft(event.target.value)} placeholder="https://your-domain.example/api/integrations/composio/webhook" />
                </Field>
                <Field
                  label="Webhook signing secret"
                  htmlFor="composio-webhook-secret"
                  hint="From the Composio dashboard → Webhooks. Leave blank to keep the saved secret."
                >
                  <Input
                    id="composio-webhook-secret"
                    type="password"
                    autoComplete="off"
                    value={webhookSecretDraft}
                    onChange={(event) => setWebhookSecretDraft(event.target.value)}
                    placeholder={composio.webhook.secretConfigured ? 'Saved secret — leave blank to keep it' : 'Paste the signing secret'}
                  />
                </Field>
                <div className="flex items-end gap-2 pb-1">
                  <Switch checked={enableWebhooks} onChange={setEnableWebhooks} label={<span className="text-[12px]">Create or update the Composio webhook subscription on save</span>} />
                </div>
              </div>
              <div className="space-y-1 text-[12px] text-muted">
                <p>
                  Status: <span className="font-medium text-fg">{COMPOSIO_STATUS_LABEL[composio.status]}</span>
                  {composio.source === 'environment' ? ' · using the server environment key' : composio.source === 'database' ? ' · using the saved key' : ''}
                </p>
                <p>{composio.message}</p>
                {composio.lastVerificationError && composio.status !== 'operational' && composio.status !== 'connected' ? (
                  <p className="text-danger">{composio.lastVerificationError}</p>
                ) : null}
                <p>
                  Webhook secret: {composio.webhook.secretConfigured ? 'configured' : 'not configured'}
                  {composio.webhook.subscriptionId ? ` · subscription ${composio.webhook.subscriptionId}` : ''}
                  {composio.webhook.url ? ` · ${composio.webhook.url}` : ''}
                </p>
                {testResult ? <p className="font-medium text-fg">{testResult}</p> : null}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => testComposio.mutate()} disabled={testComposio.isPending}>
                  Test connection
                </Button>
                <Button size="sm" onClick={() => saveComposio.mutate()} disabled={saveComposio.isPending}>
                  Save and verify
                </Button>
                {composio.configured ? (
                  <Button size="sm" variant="ghost" onClick={() => clearComposio.mutate()} disabled={clearComposio.isPending}>
                    Clear saved key
                  </Button>
                ) : null}
                {composio.webhook.secretConfigured ? (
                  <Button size="sm" variant="ghost" onClick={() => clearComposioWebhookSecret.mutate()} disabled={clearComposioWebhookSecret.isPending}>
                    Clear webhook secret
                  </Button>
                ) : null}
                <Button size="sm" variant="ghost" onClick={() => void composioQuery.refetch()} disabled={composioQuery.isFetching}>
                  Refresh status
                </Button>
              </div>
            </>
          ) : (
            <p className="text-[12px] text-muted">Composio status could not be loaded.</p>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Providers" description="Disabling a provider blocks new and existing connections from executing tools." />
        <CardBody className="p-0">
          <Table>
            <thead>
              <tr>
                <Th>Integration</Th>
                <Th>Provider</Th>
                <Th>Connections</Th>
                <Th>Orgs</Th>
                <Th>Executions</Th>
                <Th>Health</Th>
                <Th>Enabled</Th>
              </tr>
            </thead>
            <tbody>
              {providers.map((provider) => (
                <tr key={provider.id}>
                  <Td>
                    <p className="text-[13px] font-medium text-fg">{provider.name}</p>
                    <p className="text-[11px] text-muted">
                      {provider.category} · {provider.authType}
                    </p>
                  </Td>
                  <Td className="text-[11.5px] text-muted">{provider.provider === 'composio' ? 'Composio' : 'Native'}</Td>
                  <Td className="text-[12px]">{provider.connections}</Td>
                  <Td className="text-[12px]">{provider.organizations}</Td>
                  <Td className="text-[12px]">
                    {provider.executions}
                    {provider.failed ? <span className="ml-1 text-danger">({provider.failed} failed)</span> : null}
                  </Td>
                  <Td className="text-[11.5px] text-muted">
                    {provider.executions === 0
                      ? 'no traffic'
                      : `${Math.round((provider.success / Math.max(provider.executions, 1)) * 100)}% ok · ${provider.avgMs}ms avg`}
                  </Td>
                  <Td>
                    <Switch
                      checked={provider.enabled}
                      onChange={(next) => toggle.mutate({ id: provider.id, enabled: next })}
                      label={<span className="text-[11.5px]">{provider.enabled ? 'On' : 'Off'}</span>}
                    />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </CardBody>
      </Card>

      <div className="grid gap-3 lg:grid-cols-2">
        <Card>
          <CardHeader title="Connection errors" description="Organizations whose connection test is failing." />
          <CardBody className="pt-0">
            {payload.errors.length === 0 ? (
              <p className="flex items-center gap-1.5 text-[12px] text-muted">
                <ShieldCheck className="h-3.5 w-3.5" /> No failing connections.
              </p>
            ) : (
              <ul className="space-y-2">
                {payload.errors.map((error) => (
                  <li key={error.integrationId} className="rounded-md border border-line bg-elevated/40 px-2.5 py-2">
                    <p className="flex items-center gap-1.5 text-[12px] font-medium text-fg">
                      <AlertTriangle className="h-3.5 w-3.5 text-warning" /> {error.name}
                      <span className="ml-auto text-[11px] text-muted">{error.failures} failing</span>
                    </p>
                    <p className="mt-0.5 line-clamp-2 text-[11px] text-muted">{error.lastError}</p>
                    <p className="text-[10.5px] text-muted/70">{error.lastAt ? formatDateTime(error.lastAt) : ''}</p>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="Usage by provider" description="Tool executions in the last 30 days." />
          <CardBody className="pt-0">
            {payload.usage.length === 0 ? (
              <p className="text-[12px] text-muted">No integration executions recorded yet.</p>
            ) : (
              <ul className="space-y-1.5">
                {payload.usage.map((row) => (
                  <li key={row.integrationId} className="flex items-center justify-between text-[12px]">
                    <span className="text-fg">{row.name}</span>
                    <span className="font-mono text-muted">{row.calls} calls</span>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-3 border-t border-line pt-2 text-[11px] text-muted">
              Every enable/disable action is written to the platform audit log with your account and IP.
            </p>
          </CardBody>
        </Card>
      </div>
    </div>
  );
}
