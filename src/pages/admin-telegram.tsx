import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, Send, ShieldAlert } from 'lucide-react';
import { api, formatDateTime, timeAgo } from '../lib/api';
import { AdminTabs } from '../components/layout';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  ErrorState,
  Field,
  Input,
  LoadingBlock,
  PageHeader,
  StatCard,
  Table,
  Td,
  Th,
  statusTone,
  useToast,
} from '../components/ui';

interface PlatformBot {
  id: string;
  orgId: string;
  orgName: string;
  username: string;
  displayName: string | null;
  status: string;
  webhookStatus: string;
  webhookUrl: string | null;
  lastError: string | null;
  lastActivityAt: string | null;
  linkedUsers: number;
  failedEvents: number;
  createdAt: string;
}

interface PlatformBotInfo {
  available: boolean;
  botId?: string;
  username?: string;
  displayName?: string;
  status?: string;
  enabled?: boolean;
  tokenHint?: string | null;
  webhookSecretHint?: string | null;
  webhookStatus?: string;
  webhookUrl?: string | null;
  configuredWebhookUrl?: string | null;
  lastSuccessAt?: string | null;
  lastError?: string | null;
}

interface PlatformEvent {
  id: string;
  bot_id: string;
  update_id: string | null;
  kind: string;
  status: string;
  attempts: number;
  error: string | null;
  received_at: string;
  processed_at: string | null;
  username: string;
  org_name: string;
}

export default function AdminTelegramPage() {
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [platformToken, setPlatformToken] = useState('');
  const [platformSecret, setPlatformSecret] = useState('');
  const { push } = useToast();
  const queryClient = useQueryClient();

  const botsQuery = useQuery<{ bots: PlatformBot[] }>({
    queryKey: ['admin-telegram-bots', search],
    queryFn: () => api(`/admin/telegram/bots${search ? `?search=${encodeURIComponent(search)}` : ''}`),
  });
  const eventsQuery = useQuery<{ events: PlatformEvent[] }>({
    queryKey: ['admin-telegram-events', status],
    queryFn: () => api(`/admin/telegram/events${status ? `?status=${status}` : ''}`),
    refetchInterval: 30_000,
  });

  const statusMutation = useMutation({
    mutationFn: ({ id, next }: { id: string; next: 'active' | 'paused' | 'disconnected' }) =>
      api(`/admin/telegram/bots/${id}/status`, { method: 'POST', body: { status: next } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-telegram-bots'] });
      push({ tone: 'success', title: 'Bot status changed' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not change status', description: (error as Error).message }),
  });

  const platformQuery = useQuery<PlatformBotInfo>({
    queryKey: ['admin-platform-bot'],
    queryFn: () => api('/admin/telegram/platform-bot'),
  });

  const connectPlatformMutation = useMutation({
    mutationFn: (input: { botToken: string; webhookSecret?: string }) =>
      api('/admin/telegram/platform-bot', { method: 'POST', body: input }),
    onSuccess: (result: any) => {
      setPlatformToken('');
      setPlatformSecret('');
      void queryClient.invalidateQueries({ queryKey: ['admin-platform-bot'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-telegram-bots'] });
      push({
        tone: result.webhookRegistered ? 'success' : 'error',
        title: result.webhookRegistered ? 'Platform bot connected' : 'Platform bot saved, webhook failed',
        description: result.webhookRegistered ? `@${result.bot?.username}` : result.webhookError ?? 'Telegram did not confirm the webhook.',
      });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not connect platform bot', description: (error as Error).message }),
  });

  const testPlatformMutation = useMutation({
    mutationFn: () => api<{ ok: boolean; identity?: { username?: string | null } }>('/admin/telegram/platform-bot/test', { method: 'POST', body: {} }),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['admin-platform-bot'] });
      push({ tone: result.ok ? 'success' : 'error', title: result.ok ? 'Platform bot healthy' : 'Platform bot check failed' });
    },
    onError: (error) => push({ tone: 'error', title: 'Platform bot check failed', description: (error as Error).message }),
  });

  const disconnectPlatformMutation = useMutation({
    mutationFn: () => api('/admin/telegram/platform-bot', { method: 'DELETE' }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-platform-bot'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-telegram-bots'] });
      push({ tone: 'success', title: 'Platform bot disconnected', description: 'Its links were revoked.' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not disconnect platform bot', description: (error as Error).message }),
  });

  const bots = botsQuery.data?.bots ?? [];
  const events = eventsQuery.data?.events ?? [];

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Platform administration"
        title="Telegram connections"
        description="Connection health and webhook failures across every workspace. Private conversations and bot tokens are not shown here."
      />
      <AdminTabs active="telegram" />

      <Card>
        <CardHeader
          title="Platform-managed bot"
          description="One central Lumo bot that any workspace can use through one-time account links. Workspaces can still connect their own BotFather bot."
        />
        <CardBody className="space-y-3">
          {platformQuery.data?.botId && platformQuery.data.username ? (
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={platformQuery.data.available ? 'success' : 'warning'}>{platformQuery.data.status ?? 'unknown'}</Badge>
              <span className="font-medium">@{platformQuery.data.username}</span>
              <span className="text-[12px] text-muted">{platformQuery.data.displayName}</span>
              {platformQuery.data.webhookStatus ? (
                <Badge
                  tone={
                    platformQuery.data.webhookStatus === 'registered'
                      ? 'success'
                      : platformQuery.data.webhookStatus === 'failed'
                        ? 'danger'
                        : 'warning'
                  }
                >
                  webhook: {platformQuery.data.webhookStatus}
                </Badge>
              ) : null}
              {platformQuery.data.lastError ? (
                <span className="max-w-[260px] truncate text-[11px] text-danger">{platformQuery.data.lastError}</span>
              ) : null}
              <div className="ml-auto flex gap-1">
                <Button size="sm" variant="ghost" loading={testPlatformMutation.isPending} onClick={() => testPlatformMutation.mutate()}>
                  Test connection
                </Button>
                <Button size="sm" variant="ghost" loading={disconnectPlatformMutation.isPending} onClick={() => disconnectPlatformMutation.mutate()}>
                  Disconnect
                </Button>
              </div>
            </div>
          ) : (
            <p className="text-[12px] text-muted">No platform bot is connected. Create a bot with @BotFather and paste its token here.</p>
          )}
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (platformToken.trim()) {
                connectPlatformMutation.mutate({
                  botToken: platformToken.trim(),
                  webhookSecret: platformSecret.trim() || undefined,
                });
              }
            }}
          >
            <div className="min-w-[240px] flex-1">
              <Field label={platformQuery.data?.botId ? 'Replace token' : 'Bot token'} description="Verified with getMe before it is stored encrypted.">
                <Input
                  value={platformToken}
                  onChange={(event) => setPlatformToken(event.target.value)}
                  autoComplete="off"
                  placeholder="123456789:AA…"
                />
              </Field>
            </div>
            <div className="min-w-[240px] flex-1">
              <Field
                label="Webhook secret"
                hint="optional"
                description="Leave empty to let Lumo generate one. Use 1 to 256 characters: letters, numbers, _ and -."
              >
                <Input
                  value={platformSecret}
                  onChange={(event) => setPlatformSecret(event.target.value)}
                  type="password"
                  autoComplete="off"
                  placeholder={platformQuery.data?.webhookSecretHint ?? 'Leave empty to generate'}
                />
              </Field>
            </div>
            <Button type="submit" variant="outline" loading={connectPlatformMutation.isPending}>
              {platformQuery.data?.botId ? 'Save token' : 'Connect platform bot'}
            </Button>
          </form>
        </CardBody>
      </Card>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Tenant bots" value={bots.length} icon={<Send className="h-4 w-4" />} />
        <StatCard label="Active" value={bots.filter((bot) => bot.status === 'active').length} />
        <StatCard label="Webhook failures" value={bots.filter((bot) => bot.webhookStatus === 'failed').length} icon={<ShieldAlert className="h-4 w-4" />} />
        <StatCard label="Failed events" value={bots.reduce((total, bot) => total + bot.failedEvents, 0)} icon={<Activity className="h-4 w-4" />} />
      </div>

      <Card>
        <CardHeader
          title="Tenant bots"
          description="Suspending a bot blocks agent execution immediately. Disconnecting also revokes every account link."
          action={
            <div className="w-60">
              <Input
                placeholder="Search bot or workspace"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
          }
        />
        <CardBody className="p-0">
          {botsQuery.isLoading ? (
            <div className="p-4">
              <LoadingBlock lines={4} />
            </div>
          ) : botsQuery.error ? (
            <div className="p-4">
              <ErrorState error={botsQuery.error} onRetry={() => void botsQuery.refetch()} />
            </div>
          ) : bots.length === 0 ? (
            <EmptyState icon={<Send className="h-5 w-5" />} title="No tenant bots" description="Connections appear here when a workspace connects a bot." />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Bot</Th>
                  <Th>Workspace</Th>
                  <Th>Status</Th>
                  <Th>Webhook</Th>
                  <Th>Links</Th>
                  <Th>Last activity</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {bots.map((bot) => (
                  <tr key={bot.id}>
                    <Td>
                      <p className="font-medium">@{bot.username}</p>
                      <p className="text-[11px] text-muted">{bot.displayName ?? 'No display name'}</p>
                    </Td>
                    <Td className="text-muted">{bot.orgName}</Td>
                    <Td>
                      <Badge tone={statusTone(bot.status)}>{bot.status}</Badge>
                    </Td>
                    <Td>
                      <Badge tone={bot.webhookStatus === 'registered' ? 'success' : bot.webhookStatus === 'failed' ? 'danger' : 'warning'}>
                        {bot.webhookStatus}
                      </Badge>
                      {bot.lastError ? <p className="mt-1 max-w-[220px] truncate text-[10.5px] text-danger">{bot.lastError}</p> : null}
                    </Td>
                    <Td className="text-muted">{bot.linkedUsers}</Td>
                    <Td className="whitespace-nowrap text-muted">{bot.lastActivityAt ? timeAgo(bot.lastActivityAt) : '—'}</Td>
                    <Td>
                      <div className="flex justify-end gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => statusMutation.mutate({ id: bot.id, next: bot.status === 'active' ? 'paused' : 'active' })}
                        >
                          {bot.status === 'active' ? 'Suspend' : 'Reactivate'}
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => statusMutation.mutate({ id: bot.id, next: 'disconnected' })}>
                          Revoke
                        </Button>
                      </div>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="Webhook events"
          description="Deduplicated update ids with delivery status. The update payload is kept only while a failed event waits for a retry and is cleared when processing succeeds."
          action={
            <div className="w-44">
              <Field label="Status">
                <select
                  value={status}
                  onChange={(event) => setStatus(event.target.value)}
                  className="h-9 w-full rounded-lg border border-line bg-surface px-2 text-[12px]"
                >
                  <option value="">All</option>
                  <option value="failed">Failed</option>
                  <option value="dead">Dead</option>
                  <option value="processed">Processed</option>
                  <option value="pending">Pending</option>
                </select>
              </Field>
            </div>
          }
        />
        <CardBody className="p-0">
          {eventsQuery.isLoading ? (
            <div className="p-4">
              <LoadingBlock lines={4} />
            </div>
          ) : events.length === 0 ? (
            <EmptyState icon={<Activity className="h-5 w-5" />} title="No webhook events" description="Events appear when Telegram delivers an update." />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Bot</Th>
                  <Th>Workspace</Th>
                  <Th>Kind</Th>
                  <Th>Status</Th>
                  <Th>Attempts</Th>
                  <Th>Error</Th>
                  <Th>Received</Th>
                </tr>
              </thead>
              <tbody>
                {events.map((event) => (
                  <tr key={event.id}>
                    <Td className="font-mono text-[11px]">@{event.username}</Td>
                    <Td className="text-muted">{event.org_name}</Td>
                    <Td className="text-muted">{event.kind}</Td>
                    <Td>
                      <Badge tone={statusTone(event.status)}>{event.status}</Badge>
                    </Td>
                    <Td className="text-muted">{event.attempts}</Td>
                    <Td className="max-w-[320px] truncate text-danger">{event.error ?? '—'}</Td>
                    <Td className="whitespace-nowrap text-muted">{formatDateTime(event.received_at)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
