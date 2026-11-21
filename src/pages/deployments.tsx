import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  Copy,
  ExternalLink,
  Globe,
  KeyRound,
  Link2,
  MessageSquare,
  Plus,
  RefreshCw,
  Send,
  Trash2,
  Webhook,
  Zap,
} from 'lucide-react';
import { api, formatDateTime, timeAgo } from '../lib/api';
import { useAuth } from '../lib/auth';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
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
  Tabs,
  Td,
  Textarea,
  Th,
  CodeBlock,
  statusTone,
  useToast,
} from '../components/ui';

interface Deployment {
  id: string;
  agentId: string;
  agentName: string;
  channel: 'link' | 'widget' | 'telegram' | 'api' | 'webhook';
  status: string;
  publicKey: string;
  config: Record<string, any> | null;
  lastError: string | null;
  lastActivityAt: string | null;
  createdAt: string;
  publicUrl: string | null;
}

interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  scopes: string[] | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

const CHANNELS: { value: Deployment['channel']; label: string; description: string; icon: typeof Globe }[] = [
  { value: 'link', label: 'Shareable link', description: 'A hosted chat page anyone with the link can open.', icon: Link2 },
  { value: 'widget', label: 'Website widget', description: 'A script tag that embeds the agent on your site.', icon: Globe },
  { value: 'telegram', label: 'Telegram bot', description: 'Connect a bot token and register the webhook.', icon: Send },
  { value: 'api', label: 'Public API', description: 'Call the agent with a workspace API key.', icon: KeyRound },
  { value: 'webhook', label: 'Webhook', description: 'Receive events from external systems.', icon: Webhook },
];

export default function DeploymentsPage() {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [createOpen, setCreateOpen] = useState(false);
  const [channel, setChannel] = useState<Deployment['channel']>('link');
  const [newKey, setNewKey] = useState<string | null>(null);
  const [keyOpen, setKeyOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Deployment | null>(null);
  const [pendingKeyDelete, setPendingKeyDelete] = useState<ApiKey | null>(null);
  const [view, setView] = useState<'channels' | 'webhooks'>('channels');

  const deployments = useQuery<{ deployments: Deployment[] }>({
    queryKey: ['deployments'],
    queryFn: () => api('/deployments'),
  });
  const agents = useQuery<{ agents: { id: string; name: string; status: string }[] }>({
    queryKey: ['agents'],
    queryFn: () => api('/agents'),
  });
  const keys = useQuery<{ keys: ApiKey[] }>({
    queryKey: ['api-keys'],
    queryFn: () => api('/api-keys'),
    enabled: can('apikey.read'),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['deployments'] });
    void queryClient.invalidateQueries({ queryKey: ['api-keys'] });
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
  };

  const createMutation = useMutation({
    mutationFn: (body: Record<string, unknown>) => api<Deployment>('/deployments', { method: 'POST', body }),
    onSuccess: (result) => {
      setCreateOpen(false);
      invalidate();
      push({
        tone: 'success',
        title: 'Channel created',
        description: result?.publicUrl ? `Live at ${result.publicUrl}` : 'Channel configuration saved.',
      });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not create channel', description: (err as Error).message }),
  });

  const telegramMutation = useMutation({
    mutationFn: (body: { agentId: string; botToken: string }) => api<Deployment>('/deployments/telegram', { method: 'POST', body }),
    onSuccess: () => {
      setCreateOpen(false);
      invalidate();
      push({ tone: 'success', title: 'Telegram connected', description: 'Register the webhook next to receive messages.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Telegram connection failed', description: (err as Error).message }),
  });

  const webhookMutation = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean; webhookUrl: string }>(`/deployments/${id}/telegram/webhook`, { method: 'POST', body: {} }),
    onSuccess: (result) => {
      invalidate();
      push({ tone: 'success', title: 'Webhook registered', description: result.webhookUrl });
    },
    onError: (err) => push({ tone: 'error', title: 'Webhook registration failed', description: (err as Error).message }),
  });

  const toggleMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: 'active' | 'disabled' }) =>
      api(`/deployments/${id}`, { method: 'PATCH', body: { status } }),
    onSuccess: () => invalidate(),
    onError: (err) => push({ tone: 'error', title: 'Update failed', description: (err as Error).message }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/deployments/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingDelete(null);
      invalidate();
      push({ tone: 'success', title: 'Channel removed' });
    },
    onError: (err) => push({ tone: 'error', title: 'Delete failed', description: (err as Error).message }),
  });

  const keyMutation = useMutation({
    mutationFn: (body: { name: string }) => api<{ key: string }>('/api-keys', { method: 'POST', body }),
    onSuccess: (result) => {
      setKeyOpen(false);
      setNewKey(result.key);
      invalidate();
    },
    onError: (err) => push({ tone: 'error', title: 'Could not create key', description: (err as Error).message }),
  });

  const revokeMutation = useMutation({
    mutationFn: (id: string) => api(`/api-keys/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingKeyDelete(null);
      invalidate();
      push({ tone: 'success', title: 'API key revoked' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not revoke key', description: (err as Error).message }),
  });

  const rows = deployments.data?.deployments ?? [];
  const activeKeys = (keys.data?.keys ?? []).filter((key) => !key.revoked_at);

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const agentId = String(form.get('agentId') ?? '');
    if (!agentId) {
      push({ tone: 'error', title: 'Choose an agent first' });
      return;
    }
    if (channel === 'telegram') {
      telegramMutation.mutate({ agentId, botToken: String(form.get('botToken') ?? '').trim() });
      return;
    }
    createMutation.mutate({ agentId, channel, config: {} });
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Deployments & API"
        description="Publish agents to real channels and issue workspace API keys. Keys are shown once and stored hashed."
        actions={
          can('deployment.write') && view === 'channels' ? (
            <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setCreateOpen(true)}>
              New channel
            </Button>
          ) : null
        }
      />

      <Tabs
        value={view}
        onChange={(next) => setView(next)}
        tabs={[
          { id: 'channels' as const, label: 'Channels & API' },
          { id: 'webhooks' as const, label: 'Webhooks' },
        ]}
      />

      {view === 'channels' ? (
        <>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Channels" value={rows.length} icon={<Globe className="h-4 w-4" />} />
        <StatCard label="Active" value={rows.filter((row) => row.status === 'active').length} />
        <StatCard label="API keys" value={activeKeys.length} hint={`${(keys.data?.keys ?? []).length - activeKeys.length} revoked`} />
        <StatCard label="Errors" value={rows.filter((row) => row.lastError).length} hint="Channels reporting failures" />
      </div>

      <Card>
        <CardHeader title="Channels" description="Each channel routes inbound messages into the same agent runtime." />
        <CardBody className="p-0">
          {deployments.isLoading ? (
            <div className="p-4">
              <LoadingBlock lines={3} />
            </div>
          ) : deployments.error ? (
            <div className="p-4">
              <ErrorState error={deployments.error} onRetry={() => void deployments.refetch()} />
            </div>
          ) : rows.length === 0 ? (
            <EmptyState
              icon={<Globe className="h-5 w-5" />}
              title="No channels deployed"
              description="Publish an agent as a shareable link, website widget, Telegram bot or API endpoint."
              action={
                can('deployment.write') ? (
                  <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setCreateOpen(true)}>
                    Deploy your first agent
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Agent</Th>
                  <Th>Channel</Th>
                  <Th>Status</Th>
                  <Th>Endpoint</Th>
                  <Th>Last activity</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {rows.map((deployment) => {
                  const meta = CHANNELS.find((item) => item.value === deployment.channel);
                  return (
                    <tr key={deployment.id}>
                      <Td className="font-medium">{deployment.agentName}</Td>
                      <Td className="text-muted">{meta?.label ?? deployment.channel}</Td>
                      <Td>
                        <div className="flex flex-col gap-1">
                          <Badge tone={statusTone(deployment.status)}>{deployment.status}</Badge>
                          {deployment.lastError ? (
                            <span className="max-w-[220px] truncate text-[10.5px] text-danger">{deployment.lastError}</span>
                          ) : null}
                        </div>
                      </Td>
                      <Td>
                        {deployment.publicUrl ? (
                          <a
                            href={deployment.publicUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-[12px] text-fg underline-offset-2 hover:underline"
                          >
                            Open <ExternalLink className="h-3 w-3" />
                          </a>
                        ) : (
                          <span className="font-mono text-[11px] text-muted">{deployment.publicKey.slice(0, 16)}…</span>
                        )}
                      </Td>
                      <Td className="whitespace-nowrap text-muted">
                        {deployment.lastActivityAt ? timeAgo(deployment.lastActivityAt) : '—'}
                      </Td>
                      <Td>
                        <div className="flex flex-wrap justify-end gap-1">
                          {deployment.channel === 'telegram' && can('deployment.write') ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              icon={<RefreshCw className="h-3.5 w-3.5" />}
                              onClick={() => webhookMutation.mutate(deployment.id)}
                            >
                              Webhook
                            </Button>
                          ) : null}
                          {deployment.publicUrl ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              icon={<Copy className="h-3.5 w-3.5" />}
                              onClick={async () => {
                                await navigator.clipboard.writeText(deployment.publicUrl!).catch(() => {});
                                push({ tone: 'success', title: 'Link copied' });
                              }}
                            >
                              Copy
                            </Button>
                          ) : null}
                          {can('deployment.write') ? (
                            <>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() =>
                                  toggleMutation.mutate({
                                    id: deployment.id,
                                    status: deployment.status === 'active' ? 'disabled' : 'active',
                                  })
                                }
                              >
                                {deployment.status === 'active' ? 'Disable' : 'Enable'}
                              </Button>
                              <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setPendingDelete(deployment)}>
                                Delete
                              </Button>
                            </>
                          ) : null}
                        </div>
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
        </CardBody>
      </Card>

      {can('apikey.read') ? (
        <Card>
          <CardHeader
            title="API keys"
            description="Send requests to /api/v1 with an Authorization: Bearer header. Scopes limit what each key can do."
            action={
              can('apikey.write') ? (
                <Button size="sm" variant="outline" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setKeyOpen(true)}>
                  Create key
                </Button>
              ) : null
            }
          />
          <CardBody className="p-0">
            {(keys.data?.keys ?? []).length === 0 ? (
              <EmptyState icon={<KeyRound className="h-5 w-5" />} title="No API keys" description="Create a key to call agents from your own backend." />
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>Name</Th>
                    <Th>Prefix</Th>
                    <Th>Scopes</Th>
                    <Th>Last used</Th>
                    <Th>Created</Th>
                    <Th />
                  </tr>
                </thead>
                <tbody>
                  {(keys.data?.keys ?? []).map((key) => (
                    <tr key={key.id}>
                      <Td className="font-medium">
                        {key.name}
                        {key.revoked_at ? <Badge tone="danger" className="ml-2">revoked</Badge> : null}
                      </Td>
                      <Td className="font-mono text-[11.5px] text-muted">{key.prefix}…</Td>
                      <Td className="text-muted">{(key.scopes ?? []).join(', ') || 'agents:run'}</Td>
                      <Td className="text-muted">{key.last_used_at ? timeAgo(key.last_used_at) : 'never'}</Td>
                      <Td className="whitespace-nowrap text-muted">{formatDateTime(key.created_at)}</Td>
                      <Td>
                        {can('apikey.write') && !key.revoked_at ? (
                          <div className="flex justify-end">
                            <Button size="sm" variant="ghost" onClick={() => setPendingKeyDelete(key)}>
                              Revoke
                            </Button>
                          </div>
                        ) : null}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </CardBody>
        </Card>
      ) : null}

        </>
      ) : (
        <WebhooksPanel />
      )}

      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="Deploy an agent">
        <form onSubmit={submit} className="space-y-4">
          <Field label="Agent">
            <Select name="agentId" required defaultValue="">
              <option value="" disabled>
                Choose an agent
              </option>
              {(agents.data?.agents ?? []).map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name} {agent.status !== 'active' ? `(${agent.status})` : ''}
                </option>
              ))}
            </Select>
          </Field>
          <div className="space-y-1.5">
            {CHANNELS.map((option) => {
              const Icon = option.icon;
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setChannel(option.value)}
                  className={`flex w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors ${
                    channel === option.value ? 'border-primary/50 bg-elevated' : 'border-line hover:bg-elevated/60'
                  }`}
                >
                  <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted" />
                  <span className="min-w-0">
                    <span className="block text-[13px] font-medium text-fg">{option.label}</span>
                    <span className="block text-[11.5px] leading-relaxed text-muted">{option.description}</span>
                  </span>
                  {channel === option.value ? <Check className="ml-auto mt-0.5 h-4 w-4 text-fg" /> : null}
                </button>
              );
            })}
          </div>
          {channel === 'telegram' ? (
            <Field label="Bot token" description="Issued by @BotFather. Verified against the Telegram API before saving.">
              <Input name="botToken" required placeholder="123456789:AA…" autoComplete="off" />
            </Field>
          ) : null}
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={createMutation.isPending || telegramMutation.isPending}
              icon={<MessageSquare className="h-4 w-4" />}
            >
              Create channel
            </Button>
          </div>
        </form>
      </Modal>

      <Modal open={keyOpen} onClose={() => setKeyOpen(false)} title="Create API key" size="sm">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            keyMutation.mutate({ name: String(form.get('name') ?? '').trim() });
          }}
          className="space-y-4"
        >
          <Field label="Key name" description="Use a name that identifies the system calling the API.">
            <Input name="name" required minLength={2} placeholder="Zapier production" />
          </Field>
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => setKeyOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={keyMutation.isPending}>
              Create key
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(newKey)}
        onClose={() => setNewKey(null)}
        title="Copy your API key now"
        description="This is the only time the key is shown. Only its hash is stored on the server."
        size="sm"
        footer={
          <Button variant="primary" onClick={() => setNewKey(null)}>
            I saved it
          </Button>
        }
      >
        <div className="flex items-center gap-2 rounded-lg border border-line bg-elevated/60 px-3 py-2">
          <code className="min-w-0 flex-1 break-all font-mono text-[11.5px] text-fg">{newKey}</code>
          <Button
            size="sm"
            variant="ghost"
            icon={<Copy className="h-3.5 w-3.5" />}
            onClick={async () => {
              if (newKey) await navigator.clipboard.writeText(newKey).catch(() => {});
              push({ tone: 'success', title: 'Key copied' });
            }}
          >
            Copy
          </Button>
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => pendingDelete && deleteMutation.mutate(pendingDelete.id)}
        loading={deleteMutation.isPending}
        title="Delete this channel?"
        description="The channel stops accepting messages immediately. Conversations already stored are kept."
        confirmLabel="Delete channel"
      />

      <ConfirmDialog
        open={Boolean(pendingKeyDelete)}
        onClose={() => setPendingKeyDelete(null)}
        onConfirm={() => pendingKeyDelete && revokeMutation.mutate(pendingKeyDelete.id)}
        loading={revokeMutation.isPending}
        title={`Revoke ${pendingKeyDelete?.name ?? 'key'}?`}
        description="Requests using this key start failing immediately. This cannot be undone."
        confirmLabel="Revoke key"
      />
    </div>
  );
}

/* --------------------------------- webhooks -------------------------------- */

const EVENT_LABELS: Record<string, string> = {
  'agent.execution.started': 'Agent execution started',
  'agent.execution.completed': 'Agent execution completed',
  'agent.execution.failed': 'Agent execution failed',
  'conversation.created': 'Conversation created',
  'approval.requested': 'Approval requested',
  'approval.completed': 'Approval completed',
  'integration.disconnected': 'Integration disconnected',
};

interface WebhookEndpoint {
  id: string;
  name: string;
  url: string;
  description: string | null;
  secretHint: string;
  events: string[];
  isEnabled: boolean;
  lastDeliveryAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  createdAt: string;
}

interface WebhookDelivery {
  id: string;
  endpointName: string;
  endpointUrl: string;
  eventId: string;
  eventType: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  responseStatus: number | null;
  responseBody: string | null;
  error: string | null;
  durationMs: number | null;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
  payload: Record<string, unknown>;
}

function WebhooksPanel() {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedEvents, setSelectedEvents] = useState<string[]>([]);
  const [newSecret, setNewSecret] = useState<string | null>(null);
  const [secretEndpoint, setSecretEndpoint] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<WebhookEndpoint | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | 'failed' | 'retrying' | 'success'>('all');
  const [inspect, setInspect] = useState<WebhookDelivery | null>(null);

  const endpointsQuery = useQuery<{
    endpoints: WebhookEndpoint[];
    stats: { total: number; success: number; failing: number; endpoints: number };
    events: string[];
  }>({
    queryKey: ['webhooks'],
    queryFn: () => api('/webhooks'),
  });

  const deliveriesQuery = useQuery<{
    deliveries: WebhookDelivery[];
    stats: { total: number; success: number; failing: number; endpoints: number };
  }>({
    queryKey: ['webhook-deliveries', statusFilter],
    queryFn: () => api(`/webhooks/deliveries?status=${statusFilter}&limit=100`),
    refetchInterval: 20_000,
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['webhooks'] });
    void queryClient.invalidateQueries({ queryKey: ['webhook-deliveries'] });
  };

  const testMutation = useMutation({
    mutationFn: (id: string) =>
      api<{ ok: boolean; status: number | null; attempts: number; error: string | null }>(`/webhooks/${id}/test`, {
        method: 'POST',
        body: {},
      }),
    onSuccess: (result) => {
      invalidate();
      push({
        tone: 'success',
        title: 'Endpoint responded',
        description: `HTTP ${result.status ?? '—'} · ${result.attempts} attempt${result.attempts === 1 ? '' : 's'}`,
      });
    },
    onError: (err) => {
      invalidate();
      push({ tone: 'error', title: 'Test delivery failed', description: (err as Error).message });
    },
  });

  const rotateMutation = useMutation({
    mutationFn: (endpoint: WebhookEndpoint) =>
      api<{ secret: string }>(`/webhooks/${endpoint.id}/rotate-secret`, { method: 'POST', body: {} }),
    onSuccess: (result, endpoint) => {
      invalidate();
      setNewSecret(result.secret);
      setSecretEndpoint(endpoint.name);
    },
    onError: (err) => push({ tone: 'error', title: 'Could not rotate secret', description: (err as Error).message }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/webhooks/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingDelete(null);
      invalidate();
      push({ tone: 'success', title: 'Endpoint deleted' });
    },
    onError: (err) => push({ tone: 'error', title: 'Delete failed', description: (err as Error).message }),
  });

  const toggleMutation = useMutation({
    mutationFn: ({ id, isEnabled }: { id: string; isEnabled: boolean }) =>
      api(`/webhooks/${id}`, { method: 'PATCH', body: { isEnabled } }),
    onSuccess: () => invalidate(),
    onError: (err) => push({ tone: 'error', title: 'Could not update endpoint', description: (err as Error).message }),
  });

  const retryMutation = useMutation({
    mutationFn: (id: string) => api(`/webhooks/deliveries/${id}/retry`, { method: 'POST', body: {} }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Retry queued' });
    },
    onError: (err) => push({ tone: 'error', title: 'Retry failed', description: (err as Error).message }),
  });

  const endpoints = endpointsQuery.data?.endpoints ?? [];
  const events = endpointsQuery.data?.events ?? Object.keys(EVENT_LABELS);
  const stats = endpointsQuery.data?.stats ?? deliveriesQuery.data?.stats;
  const deliveries = deliveriesQuery.data?.deliveries ?? [];

  const createEndpoint = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const result = await api<{ endpoint: WebhookEndpoint; secret: string }>('/webhooks', {
        method: 'POST',
        body: {
          name: String(form.get('name') ?? '').trim(),
          url: String(form.get('url') ?? '').trim(),
          description: String(form.get('description') ?? '').trim() || null,
          events: selectedEvents,
          isEnabled: true,
        },
      });
      setCreateOpen(false);
      setSelectedEvents([]);
      setNewSecret(result.secret);
      setSecretEndpoint(result.endpoint.name);
      invalidate();
    } catch (err) {
      push({ tone: 'error', title: 'Could not create endpoint', description: (err as Error).message });
    }
  };

  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Endpoints" value={stats?.endpoints ?? endpoints.length} icon={<Webhook className="h-4 w-4" />} />
        <StatCard label="Deliveries" value={stats?.total ?? 0} hint="All attempts recorded" />
        <StatCard label="Succeeded" value={stats?.success ?? 0} />
        <StatCard label="Failing" value={stats?.failing ?? 0} hint="Failed or awaiting retry" />
      </div>

      <Card>
        <CardHeader
          title="Endpoints"
          description="Each event is POSTed as JSON and signed with HMAC-SHA256 over `<timestamp>.<body>` in the x-lumo-signature header."
          action={
            can('webhook.write') ? (
              <Button size="sm" variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setCreateOpen(true)}>
                Add endpoint
              </Button>
            ) : null
          }
        />
        <CardBody className="p-0">
          {endpointsQuery.isLoading ? (
            <div className="p-4">
              <LoadingBlock lines={3} />
            </div>
          ) : endpointsQuery.error ? (
            <div className="p-4">
              <ErrorState error={endpointsQuery.error} onRetry={() => void endpointsQuery.refetch()} />
            </div>
          ) : endpoints.length === 0 ? (
            <EmptyState
              icon={<Webhook className="h-5 w-5" />}
              title="No webhook endpoints"
              description="Subscribe your systems to agent executions, conversations and approval events."
              action={
                can('webhook.write') ? (
                  <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setCreateOpen(true)}>
                    Add your first endpoint
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <ul className="divide-y divide-line/60">
              {endpoints.map((endpoint) => (
                <li key={endpoint.id} className="px-5 py-3.5">
                  <div className="flex flex-wrap items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-[13.5px] font-semibold text-fg">{endpoint.name}</p>
                        <Badge tone={endpoint.isEnabled ? 'success' : 'neutral'}>
                          {endpoint.isEnabled ? 'enabled' : 'disabled'}
                        </Badge>
                        {endpoint.lastStatus ? (
                          <Badge tone={statusTone(endpoint.lastStatus)}>last: {endpoint.lastStatus}</Badge>
                        ) : (
                          <Badge tone="neutral">never delivered</Badge>
                        )}
                      </div>
                      <p className="mt-0.5 truncate font-mono text-[11.5px] text-muted">{endpoint.url}</p>
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {endpoint.events.length === 0 ? (
                          <Badge tone="accent">all events</Badge>
                        ) : (
                          endpoint.events.map((event) => (
                            <Badge key={event} tone="neutral" className="font-mono text-[10px]">
                              {event}
                            </Badge>
                          ))
                        )}
                        <Badge tone="neutral" className="font-mono text-[10px]">
                          {endpoint.secretHint}
                        </Badge>
                      </div>
                      {endpoint.lastError ? (
                        <p className="mt-1 max-w-xl truncate text-[11px] text-danger">{endpoint.lastError}</p>
                      ) : null}
                    </div>
                    {can('webhook.write') ? (
                      <div className="flex flex-wrap items-center gap-1">
                        <Button
                          size="sm"
                          variant="outline"
                          icon={<Zap className="h-3.5 w-3.5" />}
                          loading={testMutation.isPending && testMutation.variables === endpoint.id}
                          onClick={() => testMutation.mutate(endpoint.id)}
                        >
                          Test
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => toggleMutation.mutate({ id: endpoint.id, isEnabled: !endpoint.isEnabled })}
                        >
                          {endpoint.isEnabled ? 'Disable' : 'Enable'}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<RefreshCw className="h-3.5 w-3.5" />}
                          onClick={() => rotateMutation.mutate(endpoint)}
                        >
                          Rotate secret
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<Trash2 className="h-3.5 w-3.5" />}
                          onClick={() => setPendingDelete(endpoint)}
                        >
                          Delete
                        </Button>
                      </div>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="Delivery attempts"
          description="Every attempt is stored with its response. Retries use exponential backoff up to five attempts."
          action={
            <Select
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value as typeof statusFilter)}
              className="h-9 w-auto text-[12px]"
            >
              <option value="all">All statuses</option>
              <option value="failed">Failed</option>
              <option value="retrying">Retrying</option>
              <option value="success">Succeeded</option>
            </Select>
          }
        />
        <CardBody className="p-0">
          {deliveriesQuery.isLoading ? (
            <div className="p-4">
              <LoadingBlock lines={4} />
            </div>
          ) : deliveries.length === 0 ? (
            <EmptyState
              icon={<Webhook className="h-5 w-5" />}
              title="No deliveries"
              description="Events appear here as soon as an agent runs or a conversation starts."
            />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Event</Th>
                  <Th>Endpoint</Th>
                  <Th>Status</Th>
                  <Th>Response</Th>
                  <Th>Attempts</Th>
                  <Th>When</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {deliveries.map((delivery) => (
                  <tr key={delivery.id}>
                    <Td className="font-mono text-[11px]">{delivery.eventType}</Td>
                    <Td className="max-w-[180px] truncate text-muted">{delivery.endpointName}</Td>
                    <Td>
                      <Badge tone={statusTone(delivery.status)}>{delivery.status}</Badge>
                      {delivery.error ? (
                        <p className="mt-0.5 max-w-[200px] truncate text-[10.5px] text-danger">{delivery.error}</p>
                      ) : null}
                    </Td>
                    <Td className="font-mono text-[11px] text-muted">
                      {delivery.responseStatus ?? '—'}
                      {delivery.durationMs ? ` · ${delivery.durationMs}ms` : ''}
                    </Td>
                    <Td className="font-mono text-muted">
                      {delivery.attempts}/{delivery.maxAttempts}
                    </Td>
                    <Td className="whitespace-nowrap text-muted">
                      {timeAgo(delivery.deliveredAt ?? delivery.createdAt)}
                      {delivery.nextAttemptAt ? (
                        <span className="block text-[10px] text-warning">retry {timeAgo(delivery.nextAttemptAt)}</span>
                      ) : null}
                    </Td>
                    <Td>
                      <div className="flex justify-end gap-1">
                        <Button size="sm" variant="ghost" onClick={() => setInspect(delivery)}>
                          Payload
                        </Button>
                        {can('webhook.write') && delivery.status !== 'success' ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={<RefreshCw className="h-3.5 w-3.5" />}
                            onClick={() => retryMutation.mutate(delivery.id)}
                          >
                            Retry
                          </Button>
                        ) : null}
                      </div>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </CardBody>
      </Card>

      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="Add webhook endpoint" size="lg">
        <form onSubmit={createEndpoint} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Name">
              <Input name="name" required minLength={2} placeholder="CRM sync" />
            </Field>
            <Field label="Endpoint URL" description="Private addresses are blocked on the server.">
              <Input name="url" required type="url" placeholder="https://crm.example.com/hooks/lumo" />
            </Field>
          </div>
          <Field label="Description" hint="optional">
            <Textarea name="description" rows={2} placeholder="Pushes completed agent runs into our CRM." />
          </Field>
          <div>
            <p className="mb-1.5 text-[13px] font-medium text-fg">Events</p>
            <p className="mb-2 text-[11.5px] text-muted">Leave everything unchecked to receive every event.</p>
            <div className="grid gap-1.5 sm:grid-cols-2">
              {events.map((event) => {
                const checked = selectedEvents.includes(event);
                return (
                  <label
                    key={event}
                    className={`flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 text-[12px] transition-colors ${
                      checked ? 'border-primary/40 bg-elevated' : 'border-line hover:bg-elevated/60'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(changeEvent) =>
                        setSelectedEvents((current) =>
                          changeEvent.target.checked ? [...current, event] : current.filter((item) => item !== event),
                        )
                      }
                      className="h-3.5 w-3.5 rounded border-line"
                    />
                    <span className="font-mono text-[11px] text-fg">{event}</span>
                  </label>
                );
              })}
            </div>
          </div>
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary">
              Create endpoint
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(newSecret)}
        onClose={() => setNewSecret(null)}
        title="Signing secret"
        description={`Shown once for ${secretEndpoint ?? 'this endpoint'}. Store it with your receiver and verify every request.`}
        size="lg"
        footer={
          <Button variant="primary" onClick={() => setNewSecret(null)}>
            I saved it
          </Button>
        }
      >
        <div className="space-y-3">
          <CodeBlock code={newSecret ?? ''} label="signing secret" />
          <CodeBlock
            label="verify with node"
            code={`import crypto from 'node:crypto';

const [t, v1] = req.headers['x-lumo-signature'].split(',').map((p) => p.split('=')[1]);
const expected = crypto.createHmac('sha256', secret).update(t + '.' + rawBody).digest('hex');
const valid = crypto.timingSafeEqual(Buffer.from(v1, 'hex'), Buffer.from(expected, 'hex'));
if (!valid || Date.now() / 1000 - Number(t) > 300) return res.status(401).end();`}
          />
        </div>
      </Modal>

      <Modal
        open={Boolean(inspect)}
        onClose={() => setInspect(null)}
        title={inspect ? `${inspect.eventType} payload` : 'Payload'}
        description={inspect ? `${inspect.endpointName} · delivery ${inspect.id.slice(0, 8)}` : undefined}
        size="lg"
        footer={
          <Button variant="outline" onClick={() => setInspect(null)}>
            Close
          </Button>
        }
      >
        <CodeBlock code={JSON.stringify(inspect?.payload ?? {}, null, 2)} label="request body" />
        {inspect?.responseBody ? (
          <div className="mt-3">
            <CodeBlock code={inspect.responseBody} label="response body" />
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => pendingDelete && deleteMutation.mutate(pendingDelete.id)}
        loading={deleteMutation.isPending}
        title={`Delete ${pendingDelete?.name ?? 'endpoint'}?`}
        description="The endpoint and its delivery history are removed. Subscribers stop receiving events immediately."
        confirmLabel="Delete endpoint"
      />
    </div>
  );
}
