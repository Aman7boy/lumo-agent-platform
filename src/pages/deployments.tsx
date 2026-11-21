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
  Td,
  Th,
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
          can('deployment.write') ? (
            <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setCreateOpen(true)}>
              New channel
            </Button>
          ) : null
        }
      />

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
