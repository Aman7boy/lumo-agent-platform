import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  Bot as BotIcon,
  Copy,
  ExternalLink,
  KeyRound,
  Languages,
  Link2,
  Plus,
  Power,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
  Wifi,
  WifiOff,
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
  statusTone,
  useToast,
} from '../components/ui';
import {
  TELEGRAM_COMMAND_CATALOG,
  TELEGRAM_MENU_TEMPLATES,
  type TelegramCommandConfig,
  type TelegramLanguageOverrides,
  type TelegramMenuConfig,
  type TelegramMenuItem,
} from '../../shared/telegram';
import { TELEGRAM_LANGUAGE_LABELS, TELEGRAM_LANGUAGES, type TelegramLanguage } from '../../shared/telegram-i18n';

type Tab = 'overview' | 'bots' | 'configuration' | 'users' | 'menu' | 'skills' | 'access' | 'activity';

interface TelegramBot {
  id: string;
  agentId: string | null;
  agentName: string | null;
  telegramBotId: string;
  username: string;
  displayName: string;
  tokenHint: string | null;
  webhookSecretHint?: string | null;
  defaultLanguage: string;
  welcomeMessage: string | null;
  status: string;
  enabled?: boolean;
  mode?: string;
  webhookStatus: string;
  webhookUrl: string | null;
  webhookUrlOverride?: string | null;
  configuredWebhookUrl?: string | null;
  webhookCheckedAt: string | null;
  lastSuccessAt?: string | null;
  lastError: string | null;
  lastActivityAt: string | null;
  linkedUsers: number;
  createdAt: string;
}

interface Overview {
  stats: {
    bots: number;
    activeBots: number;
    unhealthyBots: number;
    linkedUsers: number;
    suspendedUsers: number;
    activityEvents: number;
    failedEvents: number;
    processingErrors: number;
    activeConversations: number;
    telegramMessages: number;
    assignedAgents: number;
  };
  recentActivity: { id: string; action: string; status: string; detail: string | null; botUsername: string; telegramUserId: string | null; createdAt: string }[];
  bots: TelegramBot[];
}

interface AgentOption {
  id: string;
  name: string;
  status: string;
}

interface LinkedUser {
  id: string;
  telegramUserId: string;
  telegramUsername: string | null;
  telegramDisplayName: string | null;
  status: string;
  linkedAt: string;
  lastSeenAt: string | null;
  userId: string | null;
  userName: string | null;
  userEmail: string | null;
  role: string | null;
  membershipStatus: string | null;
}

interface MenuResponse {
  menu: {
    id: string | null;
    agentId: string | null;
    persisted: boolean;
    template: string;
    draft: TelegramMenuConfig;
    published: TelegramMenuConfig | null;
    publishedVersion: number;
    publishedAt: string | null;
    versions: { version: number; publishedAt: string }[];
  };
  commands: { command: string; description: string; action: string }[];
  languages: string[];
}

interface PlatformInfo {
  available: boolean;
  botId?: string;
  username?: string;
  displayName?: string;
  status?: string;
  agents?: { id: string; name: string; status: string }[];
}

interface SkillRow {
  skillKey: string;
  name: string;
  description: string;
  category: string;
  source: 'telegram_action' | 'agent_tool';
  requiredPermissions: string[];
  requiredIntegrations: string[];
  approvalRequired: boolean;
  enabled: boolean;
  available: boolean;
  availabilityNote: string | null;
  executionHandler: string;
  roleVisibility: string[];
  label: string | null;
}

interface SkillsResponse {
  skills: SkillRow[];
  categories: Record<string, string>;
}

interface AccessPolicy {
  public_access_enabled: boolean;
  public_rate_limit: number;
  allow_groups: boolean;
  public_agent_note: string | null;
}

interface GroupRow {
  id: string;
  chatId: string;
  title: string | null;
  status: string;
  agentId: string | null;
  createdAt: string;
}

interface ActivityRow {
  id: string;
  botUsername: string;
  action: string;
  status: string;
  detail: string | null;
  telegramUserId: string | null;
  createdAt: string;
}

interface ConversationRow {
  id: string;
  title: string | null;
  status: string;
  agentName: string | null;
  messageCount: number;
  lastMessageAt: string | null;
  createdAt: string;
}

export default function TelegramCenterPage() {
  const { can } = useAuth();
  const { push } = useToast();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab>('overview');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [connectOpen, setConnectOpen] = useState(false);
  const [rotateTarget, setRotateTarget] = useState<TelegramBot | null>(null);
  const [disconnectTarget, setDisconnectTarget] = useState<TelegramBot | null>(null);
  const [linkResult, setLinkResult] = useState<{ deepLink: string; token: string; expiresAt: string } | null>(null);
  const [draft, setDraft] = useState<TelegramMenuConfig | null>(null);
  const [pendingRevoke, setPendingRevoke] = useState<LinkedUser | null>(null);
  const [menuAgentId, setMenuAgentId] = useState('');
  const [skillAgentId, setSkillAgentId] = useState('');
  const [previewLanguage, setPreviewLanguage] = useState<TelegramLanguage>('en');

  const overviewQuery = useQuery<Overview>({
    queryKey: ['telegram-overview'],
    queryFn: () => api('/telegram/overview'),
  });
  const agentsQuery = useQuery<{ agents: AgentOption[] }>({
    queryKey: ['agents'],
    queryFn: () => api('/agents'),
  });
  const bots = overviewQuery.data?.bots ?? [];
  const selected = bots.find((bot) => bot.id === selectedId) ?? null;

  useEffect(() => {
    if (!selectedId && bots.length) setSelectedId(bots[0]!.id);
  }, [bots, selectedId]);

  useEffect(() => {
    if (connectOpen) void agentsQuery.refetch();
  }, [connectOpen]);

  const detailQuery = useQuery<{ bot: TelegramBot; policy: AccessPolicy | null; groups: GroupRow[] }>({
    queryKey: ['telegram-bot', selectedId],
    queryFn: () => api(`/telegram/bots/${selectedId}`),
    enabled: Boolean(selectedId),
  });
  const usersQuery = useQuery<{ users: LinkedUser[] }>({
    queryKey: ['telegram-users', selectedId],
    queryFn: () => api(`/telegram/bots/${selectedId}/users`),
    enabled: Boolean(selectedId) && tab === 'users',
  });
  const platformQuery = useQuery<PlatformInfo>({
    queryKey: ['telegram-platform'],
    queryFn: () => api('/telegram/platform'),
  });
  const menuQuery = useQuery<MenuResponse>({
    queryKey: ['telegram-menu', selectedId, menuAgentId],
    queryFn: () => api(`/telegram/bots/${selectedId}/menu${menuAgentId ? `?agentId=${menuAgentId}` : ''}`),
    enabled: Boolean(selectedId) && tab === 'menu',
  });
  const skillsQuery = useQuery<SkillsResponse>({
    queryKey: ['telegram-skills', selectedId, skillAgentId],
    queryFn: () => api(`/telegram/bots/${selectedId}/skills${skillAgentId ? `?agentId=${skillAgentId}` : ''}`),
    enabled: Boolean(selectedId) && tab === 'skills',
  });
  const activityQuery = useQuery<{ activity: ActivityRow[] }>({
    queryKey: ['telegram-activity', selectedId],
    queryFn: () => api(`/telegram/bots/${selectedId}/activity`),
    enabled: Boolean(selectedId) && tab === 'activity',
  });
  const conversationsQuery = useQuery<{ conversations: ConversationRow[] }>({
    queryKey: ['telegram-conversations', selectedId],
    queryFn: () => api(`/telegram/bots/${selectedId}/conversations`),
    enabled: Boolean(selectedId) && tab === 'activity' && can('conversation.read'),
  });

  useEffect(() => {
    if (menuQuery.data?.menu.draft) setDraft(menuQuery.data.menu.draft);
  }, [menuQuery.data]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['telegram-overview'] });
    void queryClient.invalidateQueries({ queryKey: ['telegram-bot'] });
    void queryClient.invalidateQueries({ queryKey: ['telegram-users'] });
    void queryClient.invalidateQueries({ queryKey: ['telegram-menu'] });
    void queryClient.invalidateQueries({ queryKey: ['telegram-skills'] });
    void queryClient.invalidateQueries({ queryKey: ['telegram-activity'] });
  };

  const connectMutation = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/telegram/bots', { method: 'POST', body }),
    onSuccess: (result: any) => {
      setConnectOpen(false);
      invalidate();
      if (result.webhookRegistered) {
        push({ tone: 'success', title: 'Bot connected', description: `Webhook active at ${result.webhookUrl}` });
      } else {
        push({
          tone: 'error',
          title: 'Bot saved, webhook not registered',
          description: result.webhookError ?? 'Telegram did not confirm the webhook.',
        });
      }
    },
    onError: (error) => push({ tone: 'error', title: 'Could not connect bot', description: (error as Error).message }),
  });

  const patchMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api(`/telegram/bots/${id}`, { method: 'PATCH', body }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Bot settings saved' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not save', description: (error as Error).message }),
  });

  const configMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api(`/telegram/bots/${id}/config`, { method: 'PUT', body }),
    onSuccess: (result: any) => {
      invalidate();
      push({
        tone: result.webhookRegistered === false ? 'error' : 'success',
        title: 'Configuration saved',
        description:
          result.webhookRegistered === false
            ? result.webhookError ?? 'Telegram did not confirm the webhook.'
            : result.webhookRegistered === true
              ? 'Telegram confirmed the webhook with getWebhookInfo.'
              : 'Settings saved. The webhook registration was not changed.',
      });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not save configuration', description: (error as Error).message }),
  });

  const testMutation = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean; error: string | null; webhook: any }>(`/telegram/bots/${id}/test`, { method: 'POST', body: {} }),
    onSuccess: (result) => {
      invalidate();
      void queryClient.invalidateQueries({ queryKey: ['telegram-bot'] });
      push({
        tone: result.ok ? 'success' : 'error',
        title: result.ok ? 'Telegram connection healthy' : 'Connection check failed',
        description: result.ok
          ? `Webhook matches · ${result.webhook?.pendingUpdates ?? 0} pending updates`
          : result.error ?? 'Telegram did not confirm the webhook.',
      });
    },
    onError: (error) => push({ tone: 'error', title: 'Connection check failed', description: (error as Error).message }),
  });

  const webhookMutation = useMutation({
    mutationFn: (id: string) => api(`/telegram/bots/${id}/webhook`, { method: 'POST', body: {} }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Webhook registered' });
    },
    onError: (error) => {
      invalidate();
      push({ tone: 'error', title: 'Webhook registration failed', description: (error as Error).message });
    },
  });

  const statusMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: 'active' | 'paused' }) =>
      api(`/telegram/bots/${id}/status`, { method: 'POST', body: { status } }),
    onSuccess: () => invalidate(),
    onError: (error) => push({ tone: 'error', title: 'Could not change status', description: (error as Error).message }),
  });

  const disconnectMutation = useMutation({
    mutationFn: (id: string) => api(`/telegram/bots/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setDisconnectTarget(null);
      setSelectedId(null);
      invalidate();
      push({ tone: 'success', title: 'Bot disconnected', description: 'The webhook was removed and all links were revoked.' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not disconnect', description: (error as Error).message }),
  });

  const rotateMutation = useMutation({
    mutationFn: ({ id, botToken }: { id: string; botToken: string }) =>
      api(`/telegram/bots/${id}/rotate-token`, { method: 'POST', body: { botToken } }),
    onSuccess: (result: any) => {
      setRotateTarget(null);
      invalidate();
      push({
        tone: result.webhookRegistered ? 'success' : 'error',
        title: 'Token rotated',
        description: result.webhookRegistered ? `New hint: ${result.tokenHint}` : result.webhookError ?? 'Webhook not registered.',
      });
    },
    onError: (error) => push({ tone: 'error', title: 'Token rotation failed', description: (error as Error).message }),
  });

  const linkMutation = useMutation({
    mutationFn: ({ id, platform, agentId }: { id: string; platform?: boolean; agentId?: string | null }) =>
      api<{ deepLink: string; token: string; expiresAt: string }>(platform ? '/telegram/platform/link-token' : `/telegram/bots/${id}/link-token`, {
        method: 'POST',
        body: { agentId: agentId ?? null },
      }),
    onSuccess: (result) => setLinkResult(result),
    onError: (error) => push({ tone: 'error', title: 'Could not create link', description: (error as Error).message }),
  });

  const skillMutation = useMutation({
    mutationFn: ({ skillKey, enabled }: { skillKey: string; enabled: boolean }) =>
      api(`/telegram/bots/${selectedId}/skills/${skillKey}`, {
        method: 'PUT',
        body: { enabled, agentId: skillAgentId || null },
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['telegram-skills'] });
      push({ tone: 'success', title: 'Skill setting saved' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not update skill', description: (error as Error).message }),
  });

  const linkActionMutation = useMutation({
    mutationFn: ({ id, linkId, action }: { id: string; linkId: string; action: 'revoke' | 'suspend' | 'activate' }) =>
      api(`/telegram/bots/${id}/users/${linkId}/${action}`, { method: 'POST', body: {} }),
    onSuccess: () => {
      setPendingRevoke(null);
      void queryClient.invalidateQueries({ queryKey: ['telegram-users'] });
      invalidate();
      push({ tone: 'success', title: 'Telegram access updated' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not update access', description: (error as Error).message }),
  });

  const saveMenuMutation = useMutation({
    mutationFn: ({ id, body, agentId }: { id: string; body: TelegramMenuConfig; agentId?: string | null }) =>
      api(`/telegram/bots/${id}/menu${agentId ? `?agentId=${agentId}` : ''}`, { method: 'PUT', body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['telegram-menu'] });
      push({ tone: 'success', title: 'Menu draft saved' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not save menu', description: (error as Error).message }),
  });

  const publishMenuMutation = useMutation({
    mutationFn: ({ id, agentId }: { id: string; agentId?: string | null }) =>
      api(`/telegram/bots/${id}/menu/publish${agentId ? `?agentId=${agentId}` : ''}`, { method: 'POST', body: {} }),
    onSuccess: (result: any) => {
      void queryClient.invalidateQueries({ queryKey: ['telegram-menu'] });
      push({ tone: 'success', title: `Menu v${result.version} published` });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not publish menu', description: (error as Error).message }),
  });

  const restoreMutation = useMutation({
    mutationFn: ({ id, version, agentId }: { id: string; version: number; agentId?: string | null }) =>
      api(`/telegram/bots/${id}/menu/versions/${version}/restore${agentId ? `?agentId=${agentId}` : ''}`, { method: 'POST', body: {} }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['telegram-menu'] });
      push({ tone: 'success', title: 'Menu version restored and published' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not restore version', description: (error as Error).message }),
  });

  const policyMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api(`/telegram/bots/${id}/access-policy`, { method: 'PUT', body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['telegram-bot'] });
      push({ tone: 'success', title: 'Access policy saved' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not save policy', description: (error as Error).message }),
  });

  const groupMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api(`/telegram/bots/${id}/groups`, { method: 'PUT', body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['telegram-bot'] });
      push({ tone: 'success', title: 'Group saved' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not save group', description: (error as Error).message }),
  });

  const deleteGroupMutation = useMutation({
    mutationFn: ({ id, groupId }: { id: string; groupId: string }) =>
      api(`/telegram/bots/${id}/groups/${groupId}`, { method: 'DELETE' }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['telegram-bot'] });
      push({ tone: 'success', title: 'Group removed' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not remove group', description: (error as Error).message }),
  });

  const stats = overviewQuery.data?.stats;
  const policy = detailQuery.data?.policy ?? null;
  const groups = detailQuery.data?.groups ?? [];

  const menuItems = useMemo(() => draft?.items ?? [], [draft]);
  const localizedPreview = useMemo(() => {
    if (!draft) return null;
    if (previewLanguage === 'en') return draft;
    const overrides = draft.localized?.[previewLanguage];
    if (!overrides) return draft;
    return {
      ...draft,
      welcomeMessage: overrides.welcomeMessage?.trim() || draft.welcomeMessage,
      helpMessage: overrides.helpMessage?.trim() || draft.helpMessage,
      items: draft.items.map((item) => ({
        ...item,
        label: overrides.labels?.[item.id]?.trim() || item.label,
      })),
    };
  }, [draft, previewLanguage]);

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Integrations"
        title="Telegram Integration Center"
        description="Connect one or more real Telegram bots per workspace, assign agents, link accounts, publish menus and monitor every update."
        actions={
          can('deployment.write') ? (
            <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setConnectOpen(true)}>
              Connect a bot
            </Button>
          ) : null
        }
      />

      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'overview' as const, label: 'Overview' },
          { id: 'bots' as const, label: 'Bot management' },
          { id: 'configuration' as const, label: 'Configuration' },
          { id: 'users' as const, label: 'Linked users' },
          { id: 'menu' as const, label: 'Menu builder' },
          { id: 'skills' as const, label: 'Skills' },
          { id: 'access' as const, label: 'Access & groups' },
          { id: 'activity' as const, label: 'Activity & conversations' },
        ]}
      />

      {overviewQuery.isLoading ? (
        <Card>
          <CardBody>
            <LoadingBlock lines={5} />
          </CardBody>
        </Card>
      ) : overviewQuery.error ? (
        <Card>
          <CardBody>
            <ErrorState error={overviewQuery.error} onRetry={() => void overviewQuery.refetch()} />
          </CardBody>
        </Card>
      ) : tab === 'overview' ? (
        <OverviewTab
          data={overviewQuery.data!}
          agents={agentsQuery.data?.agents ?? []}
          canWrite={can('deployment.write')}
          onConnect={() => setConnectOpen(true)}
          onOpenBot={(id) => {
            setSelectedId(id);
            setTab('bots');
          }}
        />
      ) : bots.length === 0 ? (
        <Card>
          <CardBody>
            <EmptyState
              icon={<Send className="h-5 w-5" />}
              title="No Telegram bots connected"
              description="Create a bot with @BotFather, then paste its token here. Lumo verifies it with getMe before it saves anything."
              action={
                can('deployment.write') ? (
                  <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setConnectOpen(true)}>
                    Connect your first bot
                  </Button>
                ) : undefined
              }
            />
          </CardBody>
        </Card>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Selected bot">
              <Select value={selectedId ?? ''} onChange={(event) => setSelectedId(event.target.value)}>
                {bots.map((bot) => (
                  <option key={bot.id} value={bot.id}>
                    @{bot.username} · {bot.displayName}
                  </option>
                ))}
              </Select>
            </Field>
            {selected ? (
              <div className="flex flex-wrap items-center gap-2 pb-1">
                <Badge tone={statusTone(selected.status)}>{selected.status}</Badge>
                <Badge tone={selected.webhookStatus === 'registered' ? 'success' : selected.webhookStatus === 'failed' ? 'danger' : 'warning'}>
                  webhook: {selected.webhookStatus}
                </Badge>
                <a
                  className="text-[12px] text-muted underline-offset-2 hover:text-fg hover:underline"
                  href={`https://t.me/${selected.username}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Open in Telegram <ExternalLink className="inline h-3 w-3" />
                </a>
              </div>
            ) : null}
          </div>

          {!selected || !selectedId ? (
            <Card>
              <CardBody>
                <p className="text-sm text-muted">Select a bot to manage it.</p>
              </CardBody>
            </Card>
          ) : tab === 'configuration' ? (
            <ConfigurationTab
              key={selected.id}
              bot={selected}
              canWrite={can('deployment.write')}
              saving={configMutation.isPending}
              testing={testMutation.isPending}
              onSave={(body) => configMutation.mutate({ id: selected.id, body })}
              onTest={() => testMutation.mutate(selected.id)}
            />
          ) : tab === 'bots' ? (
            <BotTab
              bot={selected}
              agents={agentsQuery.data?.agents ?? []}
              canWrite={can('deployment.write')}
              busy={testMutation.isPending || webhookMutation.isPending}
              onPatch={(body) => patchMutation.mutate({ id: selected.id, body })}
              onTest={() => testMutation.mutate(selected.id)}
              onWebhook={() => webhookMutation.mutate(selected.id)}
              onToggle={() => statusMutation.mutate({ id: selected.id, status: selected.status === 'active' ? 'paused' : 'active' })}
              onRotate={() => setRotateTarget(selected)}
              onDisconnect={() => setDisconnectTarget(selected)}
              onLink={() => linkMutation.mutate({ id: selected.id, agentId: selected.agentId })}
              linking={linkMutation.isPending}
            />
          ) : tab === 'users' ? (
            <Card>
              <CardHeader
                title="Telegram users"
                description="Identity comes from the numeric Telegram user id, never from a username. Account links are created only with a one-time token."
                action={
                  <div className="flex flex-wrap gap-2">
                    {can('deployment.write') ? (
                      <Button size="sm" variant="outline" icon={<Link2 className="h-3.5 w-3.5" />} loading={linkMutation.isPending} onClick={() => linkMutation.mutate({ id: selected.id, agentId: selected.agentId })}>
                        Connect Telegram
                      </Button>
                    ) : null}
                    {platformQuery.data?.available ? (
                      <Button
                        size="sm"
                        variant="outline"
                        icon={<Send className="h-3.5 w-3.5" />}
                        loading={linkMutation.isPending}
                        onClick={() => linkMutation.mutate({ id: selected.id, platform: true, agentId: selected.agentId })}
                      >
                        Connect via @{platformQuery.data.username}
                      </Button>
                    ) : null}
                  </div>
                }
              />
              <CardBody className="p-0">
                {usersQuery.isLoading ? (
                  <div className="p-4">
                    <LoadingBlock lines={4} />
                  </div>
                ) : (usersQuery.data?.users ?? []).length === 0 ? (
                  <EmptyState
                    icon={<Users className="h-5 w-5" />}
                    title="No linked Telegram users"
                    description="Use Connect Telegram to create a one-time deep link. Each employee opens it while signed in to this workspace."
                  />
                ) : (
                  <Table>
                    <thead>
                      <tr>
                        <Th>Telegram user</Th>
                        <Th>Lumo account</Th>
                        <Th>Role</Th>
                        <Th>Status</Th>
                        <Th>Last seen</Th>
                        <Th />
                      </tr>
                    </thead>
                    <tbody>
                      {usersQuery.data!.users.map((user) => (
                        <tr key={user.id}>
                          <Td>
                            <p className="font-medium">{user.telegramDisplayName ?? 'Telegram user'}</p>
                            <p className="font-mono text-[11px] text-muted">
                              {user.telegramUsername ? `@${user.telegramUsername} · ` : ''}
                              {user.telegramUserId}
                            </p>
                          </Td>
                          <Td>
                            <p className="text-[13px]">{user.userName ?? '—'}</p>
                            <p className="text-[11px] text-muted">{user.userEmail ?? 'Not linked'}</p>
                          </Td>
                          <Td className="text-muted">{user.role?.replace('_', ' ') ?? '—'}</Td>
                          <Td>
                            <Badge tone={statusTone(user.status)}>{user.status}</Badge>
                          </Td>
                          <Td className="whitespace-nowrap text-muted">{user.lastSeenAt ? timeAgo(user.lastSeenAt) : '—'}</Td>
                          <Td>
                            {can('deployment.write') ? (
                              <div className="flex justify-end gap-1">
                                {user.status === 'active' ? (
                                  <Button size="sm" variant="ghost" onClick={() => linkActionMutation.mutate({ id: selected.id, linkId: user.id, action: 'suspend' })}>
                                    Suspend
                                  </Button>
                                ) : (
                                  <Button size="sm" variant="ghost" onClick={() => linkActionMutation.mutate({ id: selected.id, linkId: user.id, action: 'activate' })}>
                                    Activate
                                  </Button>
                                )}
                                {user.status !== 'revoked' ? (
                                  <Button size="sm" variant="ghost" onClick={() => setPendingRevoke(user)}>
                                    Revoke
                                  </Button>
                                ) : null}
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
          ) : tab === 'skills' ? (
            <Card>
              <CardHeader
                title="Telegram skills"
                description="Only real handlers are listed: built-in Telegram actions and the tools enabled for the selected agent. Disabled skills are hidden from the bot menu and /skills."
                action={
                  <div className="w-60">
                    <Select value={skillAgentId} onChange={(event) => setSkillAgentId(event.target.value)}>
                      <option value="">Bot default agent</option>
                      {(agentsQuery.data?.agents ?? []).map((agent) => (
                        <option key={agent.id} value={agent.id}>
                          {agent.name}
                        </option>
                      ))}
                    </Select>
                  </div>
                }
              />
              <CardBody className="p-0">
                {skillsQuery.isLoading ? (
                  <div className="p-4">
                    <LoadingBlock lines={4} />
                  </div>
                ) : skillsQuery.error ? (
                  <div className="p-4">
                    <ErrorState error={skillsQuery.error} onRetry={() => void skillsQuery.refetch()} />
                  </div>
                ) : (skillsQuery.data?.skills ?? []).length === 0 ? (
                  <EmptyState icon={<Sparkles className="h-5 w-5" />} title="No skills yet" description="Assign enabled tools to the agent to expose them as Telegram skills." />
                ) : (
                  <Table>
                    <thead>
                      <tr>
                        <Th>Skill</Th>
                        <Th>Category</Th>
                        <Th>Source</Th>
                        <Th>Permissions</Th>
                        <Th>Approval</Th>
                        <Th>Status</Th>
                        <Th />
                      </tr>
                    </thead>
                    <tbody>
                      {(skillsQuery.data?.skills ?? []).map((skill) => (
                        <tr key={skill.skillKey}>
                          <Td>
                            <p className="font-medium">{skill.label ?? skill.name}</p>
                            <p className="font-mono text-[10.5px] text-muted">{skill.skillKey}</p>
                          </Td>
                          <Td className="text-muted">{skillsQuery.data?.categories[skill.category] ?? skill.category}</Td>
                          <Td className="text-muted">{skill.source === 'telegram_action' ? 'Telegram action' : 'Agent tool'}</Td>
                          <Td className="font-mono text-[10.5px] text-muted">{skill.requiredPermissions.join(', ') || 'public'}</Td>
                          <Td className="text-muted">{skill.approvalRequired ? 'Required' : 'No'}</Td>
                          <Td>
                            <div className="flex flex-wrap gap-1">
                              <Badge tone={skill.enabled ? 'success' : 'neutral'}>{skill.enabled ? 'enabled' : 'disabled'}</Badge>
                              <Badge tone={skill.available ? 'success' : 'warning'}>{skill.available ? 'available' : 'unavailable'}</Badge>
                            </div>
                            {skill.availabilityNote ? <p className="mt-1 max-w-[220px] text-[10.5px] text-muted">{skill.availabilityNote}</p> : null}
                          </Td>
                          <Td>
                            {can('deployment.write') ? (
                              <Button
                                size="sm"
                                variant="ghost"
                                loading={skillMutation.isPending}
                                onClick={() => skillMutation.mutate({ skillKey: skill.skillKey, enabled: !skill.enabled })}
                              >
                                {skill.enabled ? 'Disable' : 'Enable'}
                              </Button>
                            ) : null}
                          </Td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                )}
              </CardBody>
            </Card>
          ) : tab === 'menu' ? (
            <Card>
              <CardHeader
                title="Menu builder"
                description="Draft, preview and publish the menu this bot shows. Only actions with a real server handler are listed."
                action={
                  can('deployment.write') ? (
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        loading={saveMenuMutation.isPending}
                        disabled={!draft}
                        onClick={() => draft && saveMenuMutation.mutate({ id: selected.id, body: draft, agentId: menuAgentId || null })}
                      >
                        Save draft
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        loading={publishMenuMutation.isPending}
                        disabled={!draft}
                        onClick={() => publishMenuMutation.mutate({ id: selected.id, agentId: menuAgentId || null })}
                      >
                        Publish
                      </Button>
                    </div>
                  ) : null
                }
              />
              <CardBody>
                {menuQuery.isLoading || !draft ? (
                  <LoadingBlock lines={5} />
                ) : (
                  <div className="grid gap-5 lg:grid-cols-[1.4fr_1fr]">
                    <div className="space-y-4">
                      <div className="grid gap-3 sm:grid-cols-3">
                        <Field label="Menu scope">
                          <Select
                            value={menuAgentId}
                            onChange={(event) => setMenuAgentId(event.target.value)}
                          >
                            <option value="">Bot default menu</option>
                            {(agentsQuery.data?.agents ?? []).map((agent) => (
                              <option key={agent.id} value={agent.id}>
                                Agent: {agent.name}
                              </option>
                            ))}
                          </Select>
                        </Field>
                        <Field label="Template">
                          <Select
                            value={draft.template}
                            onChange={(event) => {
                              const template = event.target.value as TelegramMenuConfig['template'];
                              const definition = TELEGRAM_MENU_TEMPLATES.find((item) => item.id === template);
                              if (!definition) return;
                              const existing = new Map(draft.items.map((item) => [item.action, item]));
                              const items = definition.actions.map((action) => {
                                const current = existing.get(action);
                                return (
                                  current ?? {
                                    id: action,
                                    action,
                                    label: action.replace(/_/g, ' '),
                                    enabled: true,
                                    permission: null,
                                  }
                                );
                              });
                              setDraft({ ...draft, template, items });
                            }}
                          >
                            {TELEGRAM_MENU_TEMPLATES.map((template) => (
                              <option key={template.id} value={template.id}>
                                {template.label}
                              </option>
                            ))}
                          </Select>
                        </Field>
                        <Field label="Published version">
                          <div className="flex h-9 items-center gap-2 rounded-lg border border-line bg-elevated/40 px-3 text-[12px] text-muted">
                            v{menuQuery.data?.menu.publishedVersion ?? 0}
                            {menuQuery.data?.menu.publishedAt ? ` · ${formatDateTime(menuQuery.data.menu.publishedAt)}` : ''}
                          </div>
                        </Field>
                      </div>
                      <Field label="Welcome message" description="Sent with /start and the menu.">
                        <Textarea
                          rows={2}
                          value={draft.welcomeMessage}
                          onChange={(event) => setDraft({ ...draft, welcomeMessage: event.target.value })}
                        />
                      </Field>
                      <Field label="Help message">
                        <Textarea rows={2} value={draft.helpMessage} onChange={(event) => setDraft({ ...draft, helpMessage: event.target.value })} />
                      </Field>
                      {!menuQuery.data?.menu.persisted && menuAgentId ? (
                        <p className="rounded-lg border border-line bg-elevated/40 px-3 py-2 text-[11.5px] text-muted">
                          This agent menu is generated from the agent's enabled skills. It is not saved yet. Save the draft to keep your changes.
                        </p>
                      ) : null}
                      <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-line p-3">
                        <input
                          type="checkbox"
                          checked={draft.replyKeyboard?.enabled ?? false}
                          onChange={(event) =>
                            setDraft({
                              ...draft,
                              replyKeyboard: {
                                enabled: event.target.checked,
                                itemIds: draft.replyKeyboard?.itemIds?.length ? draft.replyKeyboard.itemIds : draft.items.slice(0, 6).map((item) => item.id),
                              },
                            })
                          }
                          className="mt-0.5 h-4 w-4"
                          disabled={!can('deployment.write')}
                        />
                        <span>
                          <span className="block text-[13px] font-medium text-fg">Persistent reply keyboard</span>
                          <span className="block text-[11.5px] leading-relaxed text-muted">
                            Show menu buttons below the message box. Tapping a button label runs that action on the server with the same permission checks.
                          </span>
                        </span>
                      </label>
                      {draft.replyKeyboard?.enabled ? (
                        <div className="flex flex-wrap gap-2 rounded-lg border border-line p-3">
                          {draft.items
                            .filter((item) => item.enabled)
                            .map((item) => {
                              const checked = (draft.replyKeyboard?.itemIds ?? []).includes(item.id);
                              return (
                                <label key={item.id} className="flex items-center gap-1.5 text-[11.5px] text-fg">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={(event) => {
                                      const current = draft.replyKeyboard?.itemIds ?? [];
                                      const itemIds = event.target.checked ? [...current, item.id] : current.filter((id) => id !== item.id);
                                      setDraft({ ...draft, replyKeyboard: { enabled: true, itemIds } });
                                    }}
                                    className="h-3.5 w-3.5"
                                    disabled={!can('deployment.write')}
                                  />
                                  {item.label}
                                </label>
                              );
                            })}
                        </div>
                      ) : null}
                      <div className="rounded-lg border border-line p-3">
                        <p className="text-[12px] font-medium text-fg">Bot commands</p>
                        <p className="mb-2 text-[11px] text-muted">
                          Commands are sent to Telegram with setMyCommands when the default menu is published. Rename a command, change its description or turn it off here. The action stays fixed to a real handler.
                        </p>
                        <div className="space-y-1.5">
                          {(draft.commands ?? []).map((command, index) => (
                            <div key={`${command.command}-${index}`} className="flex flex-wrap items-center gap-1.5">
                              <input
                                type="checkbox"
                                checked={command.enabled}
                                onChange={(event) => {
                                  const commands = (draft.commands ?? []).map((entry, entryIndex) =>
                                    entryIndex === index ? { ...entry, enabled: event.target.checked } : entry,
                                  );
                                  setDraft({ ...draft, commands });
                                }}
                                className="h-3.5 w-3.5"
                                disabled={!can('deployment.write')}
                                aria-label={`Enable /${command.command}`}
                              />
                              <span className="text-muted">/</span>
                              <Input
                                value={command.command}
                                onChange={(event) => {
                                  const commands = (draft.commands ?? []).map((entry, entryIndex) =>
                                    entryIndex === index
                                      ? { ...entry, command: event.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') }
                                      : entry,
                                  );
                                  setDraft({ ...draft, commands });
                                }}
                                className="h-7 w-32 text-[11.5px]"
                              />
                              <Input
                                value={command.description}
                                onChange={(event) => {
                                  const commands = (draft.commands ?? []).map((entry, entryIndex) =>
                                    entryIndex === index ? { ...entry, description: event.target.value } : entry,
                                  );
                                  setDraft({ ...draft, commands });
                                }}
                                className="h-7 min-w-[160px] flex-1 text-[11.5px]"
                              />
                              <span className="font-mono text-[10px] text-muted">{command.action}</span>
                            </div>
                          ))}
                        </div>
                        <div className="mt-2">
                          <Select
                            value=""
                            disabled={!can('deployment.write')}
                            onChange={(event) => {
                              const catalogEntry = TELEGRAM_COMMAND_CATALOG.find((entry) => entry.command === event.target.value);
                              if (!catalogEntry) return;
                              const commands: TelegramCommandConfig[] = [...(draft.commands ?? []), { ...catalogEntry, enabled: true }];
                              setDraft({ ...draft, commands });
                            }}
                            className="h-8 w-64 text-[11.5px]"
                          >
                            <option value="">Add command…</option>
                            {TELEGRAM_COMMAND_CATALOG.filter(
                              (entry) => !(draft.commands ?? []).some((command) => command.command === entry.command),
                            ).map((entry) => (
                              <option key={entry.command} value={entry.command}>
                                /{entry.command} — {entry.description}
                              </option>
                            ))}
                          </Select>
                        </div>
                      </div>
                      <div className="rounded-lg border border-line p-3">
                        <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
                          <div>
                            <p className="flex items-center gap-1.5 text-[12px] font-medium text-fg">
                              <Languages className="h-3.5 w-3.5" /> Translations
                            </p>
                            <p className="text-[11px] text-muted">
                              English is the fallback. Add translated welcome text and button labels. Missing lines use English.
                            </p>
                          </div>
                          <Select
                            value={previewLanguage}
                            onChange={(event) => setPreviewLanguage(event.target.value as TelegramLanguage)}
                            className="h-8 w-36 text-[11.5px]"
                          >
                            {TELEGRAM_LANGUAGES.map((language) => (
                              <option key={language} value={language}>
                                {TELEGRAM_LANGUAGE_LABELS[language]}
                              </option>
                            ))}
                          </Select>
                        </div>
                        {previewLanguage !== 'en' ? (
                          <div className="space-y-2">
                            {(() => {
                              const overrides = draft.localized?.[previewLanguage] ?? {};
                              const updateOverrides = (patch: Partial<TelegramLanguageOverrides>) => {
                                setDraft({
                                  ...draft,
                                  localized: { ...(draft.localized ?? {}), [previewLanguage]: { ...overrides, ...patch } },
                                });
                              };
                              return (
                                <>
                                  <Field label="Welcome message">
                                    <Textarea
                                      rows={2}
                                      value={overrides.welcomeMessage ?? ''}
                                      placeholder={draft.welcomeMessage}
                                      onChange={(event) => updateOverrides({ welcomeMessage: event.target.value })}
                                    />
                                  </Field>
                                  <Field label="Help message">
                                    <Textarea
                                      rows={2}
                                      value={overrides.helpMessage ?? ''}
                                      placeholder={draft.helpMessage}
                                      onChange={(event) => updateOverrides({ helpMessage: event.target.value })}
                                    />
                                  </Field>
                                  <Field label="Button labels">
                                    <div className="space-y-1.5">
                                      {draft.items.map((item) => (
                                        <div key={item.id} className="flex items-center gap-2">
                                          <span className="w-28 truncate text-[11px] text-muted">{item.label}</span>
                                          <Input
                                            value={overrides.labels?.[item.id] ?? ''}
                                            placeholder={item.label}
                                            onChange={(event) =>
                                              updateOverrides({ labels: { ...(overrides.labels ?? {}), [item.id]: event.target.value } })
                                            }
                                            className="h-7 flex-1 text-[11.5px]"
                                          />
                                        </div>
                                      ))}
                                    </div>
                                  </Field>
                                </>
                              );
                            })()}
                          </div>
                        ) : (
                          <p className="text-[11px] text-muted">Choose another language above to edit its translations. English text is edited on the left.</p>
                        )}
                      </div>
                      <div>
                        <div className="mb-2 flex items-center justify-between">
                          <p className="text-[13px] font-medium text-fg">Buttons</p>
                          <Badge tone="neutral">{menuItems.length} / 20</Badge>
                        </div>
                        <div className="space-y-1.5">
                          {menuItems.map((item, index) => (
                            <MenuRow
                              key={item.action}
                              item={item}
                              index={index}
                              total={menuItems.length}
                              onChange={(next) => {
                                const items = draft.items.map((entry, entryIndex) => (entryIndex === index ? next : entry));
                                setDraft({ ...draft, items });
                              }}
                              onMove={(direction) => {
                                const target = index + direction;
                                if (target < 0 || target >= menuItems.length) return;
                                const items = [...draft.items];
                                const [moved] = items.splice(index, 1);
                                items.splice(target, 0, moved!);
                                setDraft({ ...draft, items });
                              }}
                            />
                          ))}
                        </div>
                      </div>
                      {(menuQuery.data?.menu.versions ?? []).length > 1 ? (
                        <div className="rounded-lg border border-line p-3">
                          <p className="text-[12px] font-medium text-fg">Published versions</p>
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {menuQuery.data!.menu.versions.slice(0, 8).map((version) => (
                              <Button
                                key={version.version}
                                size="sm"
                                variant="ghost"
                                onClick={() => restoreMutation.mutate({ id: selected.id, version: version.version, agentId: menuAgentId || null })}
                              >
                                Restore v{version.version}
                              </Button>
                            ))}
                          </div>
                          <p className="mt-2 text-[11px] text-muted">Restoring publishes the old configuration as a new version.</p>
                        </div>
                      ) : null}
                    </div>
                    <div>
                      <p className="mb-2 text-[13px] font-medium text-fg">Telegram preview</p>
                      <div className="rounded-xl border border-line bg-[#17212b] p-4 text-[#e9edf1]">
                        <p className="whitespace-pre-wrap text-[12.5px] leading-relaxed">
                          {localizedPreview?.welcomeMessage || 'Welcome message'}
                        </p>
                        <div className="mt-3 space-y-1.5">
                          {(localizedPreview?.items ?? [])
                            .filter((item) => item.enabled)
                            .reduce<TelegramMenuItem[][]>((rows, item, index) => {
                              if (index % 2 === 0) rows.push([item]);
                              else rows[rows.length - 1]!.push(item);
                              return rows;
                            }, [])
                            .map((row, rowIndex) => (
                              <div key={rowIndex} className="grid grid-cols-2 gap-1.5">
                                {row.map((item) => (
                                  <span
                                    key={item.action}
                                    className="truncate rounded-md border border-[#2b5278] bg-[#1f3a52] px-2 py-1.5 text-center text-[11.5px] text-[#8ab8e0]"
                                  >
                                    {item.label}
                                  </span>
                                ))}
                              </div>
                            ))}
                        </div>
                        {localizedPreview?.replyKeyboard?.enabled ? (
                          <div className="mt-3 border-t border-white/10 pt-2">
                            <p className="text-[10px] uppercase tracking-wide text-[#7d8f9f]">Reply keyboard</p>
                            <div className="mt-1 grid grid-cols-2 gap-1.5">
                              {(localizedPreview.items ?? [])
                                .filter(
                                  (item) =>
                                    item.enabled &&
                                    localizedPreview.replyKeyboard!.itemIds.includes(item.id),
                                )
                                .map((item) => (
                                  <span
                                    key={item.id}
                                    className="truncate rounded-md border border-[#2f4a5f] bg-[#1d2f3d] px-2 py-1.5 text-center text-[11px] text-[#dfe8ee]"
                                  >
                                    {item.label}
                                  </span>
                                ))}
                            </div>
                          </div>
                        ) : null}
                      </div>
                      <p className="mt-2 text-[11px] text-muted">
                        Hiding a button is not authorization. Every action checks the linked user's workspace role on the server.
                      </p>
                    </div>
                  </div>
                )}
              </CardBody>
            </Card>
          ) : tab === 'access' ? (
            <AccessTab
              canWrite={can('deployment.write')}
              policy={policy}
              groups={groups}
              agents={agentsQuery.data?.agents ?? []}
              botId={selected.id}
              saving={policyMutation.isPending}
              onSavePolicy={(body) => policyMutation.mutate({ id: selected.id, body })}
              onSaveGroup={(body) => groupMutation.mutate({ id: selected.id, body })}
              onDeleteGroup={(groupId) => deleteGroupMutation.mutate({ id: selected.id, groupId })}
            />
          ) : (
            <ActivityTab
              activity={activityQuery.data?.activity ?? []}
              conversations={conversationsQuery.data?.conversations ?? []}
              canReadConversations={can('conversation.read')}
            />
          )}
        </>
      )}

      <ConnectBotModal
        open={connectOpen}
        agents={agentsQuery.data?.agents ?? []}
        agentsLoading={agentsQuery.isLoading}
        agentsError={agentsQuery.error ? (agentsQuery.error as Error).message : null}
        onRetryAgents={() => void agentsQuery.refetch()}
        loading={connectMutation.isPending}
        onClose={() => setConnectOpen(false)}
        onSubmit={(body) => connectMutation.mutate(body)}
      />

      <Modal open={Boolean(rotateTarget)} onClose={() => setRotateTarget(null)} title={`Rotate token for @${rotateTarget?.username ?? ''}`} size="sm">
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            if (rotateTarget) rotateMutation.mutate({ id: rotateTarget.id, botToken: String(form.get('botToken') ?? '').trim() });
          }}
        >
          <p className="text-[12px] text-muted">
            Create a new token in @BotFather, revoke the old one, then paste the new token. Lumo checks that it belongs to the same Telegram bot and re-registers the webhook.
          </p>
          <Field label="New bot token">
            <Input name="botToken" required autoComplete="off" placeholder="123456789:AA…" />
          </Field>
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => setRotateTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={rotateMutation.isPending}>
              Rotate token
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(linkResult)}
        onClose={() => setLinkResult(null)}
        title="Connect Telegram"
        description="Open this link in Telegram while signed in, or send it as /start to the bot. It can be used once and expires in 10 minutes."
        size="md"
        footer={
          <Button variant="primary" onClick={() => setLinkResult(null)}>
            Close
          </Button>
        }
      >
        <div className="space-y-3">
          <div className="flex items-center gap-2 rounded-lg border border-line bg-elevated/60 px-3 py-2">
            <a href={linkResult?.deepLink} target="_blank" rel="noreferrer" className="min-w-0 flex-1 break-all font-mono text-[11.5px] text-fg">
              {linkResult?.deepLink}
            </a>
            <Button
              size="sm"
              variant="ghost"
              icon={<Copy className="h-3.5 w-3.5" />}
              onClick={async () => {
                if (linkResult) await navigator.clipboard.writeText(linkResult.deepLink).catch(() => {});
                push({ tone: 'success', title: 'Link copied' });
              }}
            >
              Copy
            </Button>
          </div>
          <p className="text-[11.5px] text-muted">Manual token: <span className="font-mono">{linkResult?.token}</span></p>
          <p className="text-[11.5px] text-muted">Expires {linkResult ? formatDateTime(linkResult.expiresAt) : ''}.</p>
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(disconnectTarget)}
        onClose={() => setDisconnectTarget(null)}
        onConfirm={() => disconnectTarget && disconnectMutation.mutate(disconnectTarget.id)}
        loading={disconnectMutation.isPending}
        title={`Disconnect @${disconnectTarget?.username ?? ''}?`}
        description="Lumo removes the webhook, revokes every account link and stops processing updates. The Telegram bot itself still exists; you can reconnect it later."
        confirmLabel="Disconnect bot"
      />

      <ConfirmDialog
        open={Boolean(pendingRevoke)}
        onClose={() => setPendingRevoke(null)}
        onConfirm={() =>
          pendingRevoke && selected && linkActionMutation.mutate({ id: selected.id, linkId: pendingRevoke.id, action: 'revoke' })
        }
        loading={linkActionMutation.isPending}
        title={`Revoke access for ${pendingRevoke?.telegramDisplayName ?? pendingRevoke?.telegramUserId ?? 'this user'}?`}
        description="The Telegram account can no longer use this bot until it links again with a new one-time token."
        confirmLabel="Revoke access"
      />
    </div>
  );
}

function OverviewTab({
  data,
  agents,
  canWrite,
  onConnect,
  onOpenBot,
}: {
  data: Overview;
  agents: AgentOption[];
  canWrite: boolean;
  onConnect: () => void;
  onOpenBot: (id: string) => void;
}) {
  const stats = data.stats;
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Connected bots" value={stats.bots} icon={<Send className="h-4 w-4" />} hint={`${stats.activeBots} active`} />
        <StatCard label="Linked users" value={stats.linkedUsers} icon={<Users className="h-4 w-4" />} hint={`${stats.suspendedUsers} suspended`} />
        <StatCard label="Telegram messages" value={stats.telegramMessages} icon={<Activity className="h-4 w-4" />} hint={`${stats.activeConversations} active conversations`} />
        <StatCard
          label="Unhealthy bots"
          value={stats.unhealthyBots}
          icon={stats.unhealthyBots ? <WifiOff className="h-4 w-4" /> : <Wifi className="h-4 w-4" />}
          hint={`${stats.failedEvents} failed webhook events · ${stats.processingErrors} errors`}
        />
      </div>

      {data.bots.length === 0 ? (
        <Card>
          <CardHeader title="Connect a Telegram bot" description="This workspace has no bot yet. The steps below create a real, verified connection." />
          <CardBody>
            <ol className="space-y-3 text-[13px] text-muted">
              <li>
                <span className="font-medium text-fg">1. Create the bot.</span> Open @BotFather in Telegram, send <span className="font-mono">/newbot</span>, choose a name and a username.
              </li>
              <li>
                <span className="font-medium text-fg">2. Copy the token.</span> BotFather returns a token like <span className="font-mono">123456789:AA…</span>. Treat it as a password.
              </li>
              <li>
                <span className="font-medium text-fg">3. Connect it here.</span> Lumo calls <span className="font-mono">getMe</span>, encrypts the token, registers the webhook with a secret and reads the webhook back with <span className="font-mono">getWebhookInfo</span>.
              </li>
              <li>
                <span className="font-medium text-fg">4. Assign an agent and link users.</span> The agent answers messages; each employee links their own account with a one-time deep link.
              </li>
            </ol>
            {canWrite ? (
              <div className="mt-4">
                <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={onConnect}>
                  Connect a bot
                </Button>
              </div>
            ) : null}
          </CardBody>
        </Card>
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {data.bots.map((bot) => (
            <Card key={bot.id}>
              <CardBody className="space-y-3">
                <div className="flex items-start gap-3">
                  <span className="flex h-9 w-9 items-center justify-center rounded-lg border border-line bg-elevated text-primary">
                    <BotIcon className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[14px] font-semibold text-fg">{bot.displayName}</p>
                    <p className="truncate text-[12px] text-muted">@{bot.username} · {bot.telegramBotId}</p>
                  </div>
                  <Badge tone={statusTone(bot.status)}>{bot.status}</Badge>
                </div>
                <div className="grid grid-cols-2 gap-2 text-[12px]">
                  <div>
                    <p className="text-muted">Agent</p>
                    <p className="truncate font-medium text-fg">{bot.agentName ?? 'Not assigned'}</p>
                  </div>
                  <div>
                    <p className="text-muted">Linked users</p>
                    <p className="font-medium text-fg">{bot.linkedUsers}</p>
                  </div>
                  <div>
                    <p className="text-muted">Webhook</p>
                    <Badge tone={bot.webhookStatus === 'registered' ? 'success' : bot.webhookStatus === 'failed' ? 'danger' : 'warning'}>
                      {bot.webhookStatus}
                    </Badge>
                  </div>
                  <div>
                    <p className="text-muted">Last activity</p>
                    <p className="text-fg">{bot.lastActivityAt ? timeAgo(bot.lastActivityAt) : '—'}</p>
                  </div>
                </div>
                {bot.lastError ? <p className="rounded-md bg-danger/5 px-2 py-1 text-[11px] text-danger">{bot.lastError}</p> : null}
                <div className="flex justify-end">
                  <Button size="sm" variant="outline" onClick={() => onOpenBot(bot.id)}>
                    Manage bot
                  </Button>
                </div>
              </CardBody>
            </Card>
          ))}
        </div>
      )}

      <Card>
        <CardHeader title="Recent activity" description="Real events recorded by the webhook processor." />
        <CardBody className="p-0">
          {data.recentActivity.length === 0 ? (
            <EmptyState icon={<Activity className="h-5 w-5" />} title="No activity yet" description="Events appear when users start the bot, link accounts or send messages." />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Action</Th>
                  <Th>Bot</Th>
                  <Th>Status</Th>
                  <Th>Detail</Th>
                  <Th>When</Th>
                </tr>
              </thead>
              <tbody>
                {data.recentActivity.map((entry) => (
                  <tr key={entry.id}>
                    <Td className="font-mono text-[11.5px]">{entry.action}</Td>
                    <Td className="text-muted">@{entry.botUsername}</Td>
                    <Td>
                      <Badge tone={statusTone(entry.status)}>{entry.status}</Badge>
                    </Td>
                    <Td className="max-w-[360px] truncate text-muted">{entry.detail ?? '—'}</Td>
                    <Td className="whitespace-nowrap text-muted">{timeAgo(entry.createdAt)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </CardBody>
      </Card>
      <p className="text-[11px] text-muted">
        {stats.assignedAgents} agent assignment{stats.assignedAgents === 1 ? '' : 's'} · {agents.length} agents available in this workspace · all numbers come from database rows.
      </p>
    </div>
  );
}

function BotTab({
  bot,
  agents,
  canWrite,
  busy,
  onPatch,
  onTest,
  onWebhook,
  onToggle,
  onRotate,
  onDisconnect,
  onLink,
  linking,
}: {
  bot: TelegramBot;
  agents: AgentOption[];
  canWrite: boolean;
  busy: boolean;
  onPatch: (body: Record<string, unknown>) => void;
  onTest: () => void;
  onWebhook: () => void;
  onToggle: () => void;
  onRotate: () => void;
  onDisconnect: () => void;
  onLink: () => void;
  linking: boolean;
}) {
  return (
    <div className="grid gap-5 lg:grid-cols-[1.3fr_1fr]">
      <Card>
        <CardHeader title="Bot settings" description="These values are stored in this workspace and used by the webhook handler." />
        <CardBody>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              onPatch({
                displayName: String(form.get('displayName') ?? '').trim(),
                welcomeMessage: String(form.get('welcomeMessage') ?? '').trim() || null,
                agentId: String(form.get('agentId') ?? '') || undefined,
                defaultLanguage: String(form.get('defaultLanguage') ?? 'en'),
              });
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Display name">
                <Input name="displayName" defaultValue={bot.displayName} maxLength={80} disabled={!canWrite} />
              </Field>
              <Field label="Assigned agent">
                <Select name="agentId" defaultValue={bot.agentId ?? ''} disabled={!canWrite}>
                  <option value="">No agent</option>
                  {agents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <Field label="Default language">
              <Select name="defaultLanguage" defaultValue={bot.defaultLanguage} disabled={!canWrite}>
                <option value="en">English</option>
                <option value="am">Amharic</option>
                <option value="om">Afaan Oromoo</option>
                <option value="ti">Tigrinya</option>
              </Select>
            </Field>
            <Field label="Welcome message" description="Shown with /start. The menu builder keeps a per-menu welcome text.">
              <Textarea name="welcomeMessage" rows={3} defaultValue={bot.welcomeMessage ?? ''} disabled={!canWrite} />
            </Field>
            {canWrite ? (
              <div className="flex justify-end border-t border-line pt-3">
                <Button type="submit" variant="primary">
                  Save settings
                </Button>
              </div>
            ) : null}
          </form>
        </CardBody>
      </Card>

      <div className="space-y-5">
        <Card>
          <CardHeader title="Connection" description="Verified with the Telegram Bot API. Tokens stay encrypted on the server." />
          <CardBody className="space-y-3 text-[12.5px]">
            <div className="flex items-center justify-between">
              <span className="text-muted">Telegram bot id</span>
              <span className="font-mono text-fg">{bot.telegramBotId}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-muted">Username</span>
              <span className="font-mono text-fg">@{bot.username}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-muted">Token</span>
              <span className="font-mono text-fg">{bot.tokenHint ?? '••••'}</span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted">Webhook</span>
              <span className="truncate font-mono text-[11px] text-fg">{bot.webhookUrl ?? 'not registered'}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-muted">Last check</span>
              <span className="text-fg">{bot.webhookCheckedAt ? timeAgo(bot.webhookCheckedAt) : 'never'}</span>
            </div>
            {bot.lastError ? <p className="rounded-md bg-danger/5 px-2 py-1.5 text-[11px] text-danger">{bot.lastError}</p> : null}
            <div className="flex flex-wrap gap-2 border-t border-line pt-3">
              <Button size="sm" variant="outline" icon={<RefreshCw className="h-3.5 w-3.5" />} loading={busy} onClick={onTest} disabled={!canWrite}>
                Test connection
              </Button>
              <Button size="sm" variant="ghost" icon={<Wifi className="h-3.5 w-3.5" />} onClick={onWebhook} disabled={!canWrite}>
                Register webhook
              </Button>
              <Button size="sm" variant="ghost" icon={<Power className="h-3.5 w-3.5" />} onClick={onToggle} disabled={!canWrite}>
                {bot.status === 'active' ? 'Pause bot' : 'Reactivate'}
              </Button>
              <Button size="sm" variant="ghost" icon={<KeyRound className="h-3.5 w-3.5" />} onClick={onRotate} disabled={!canWrite}>
                Rotate token
              </Button>
              <Button size="sm" variant="ghost" onClick={onDisconnect} disabled={!canWrite}>
                Disconnect
              </Button>
            </div>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Link your account" description="Creates a single-use token for your own Lumo account. It expires in 10 minutes." />
          <CardBody>
            <Button variant="primary" icon={<Link2 className="h-4 w-4" />} loading={linking} onClick={onLink}>
              Connect Telegram
            </Button>
            <p className="mt-2 text-[11.5px] text-muted">
              Never link by username. Lumo uses the numeric Telegram user id and the verified token only.
            </p>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Setup checklist" />
          <CardBody>
            <ul className="space-y-1.5 text-[12px]">
              <CheckRow ok={Boolean(bot.agentId)} label="Agent assigned" />
              <CheckRow ok={bot.webhookStatus === 'registered'} label="Webhook verified" />
              <CheckRow ok={bot.status === 'active'} label="Bot active" />
              <CheckRow ok={bot.linkedUsers > 0} label="At least one linked user" />
            </ul>
          </CardBody>
        </Card>
      </div>
    </div>
  );
}

function CheckRow({ ok, label }: { ok: boolean; label: string }) {
  return (
    <li className="flex items-center gap-2">
      <span className={`flex h-4 w-4 items-center justify-center rounded-full text-[9px] ${ok ? 'bg-primary/15 text-primary' : 'bg-elevated text-muted'}`}>
        {ok ? '✓' : '·'}
      </span>
      <span className={ok ? 'text-fg' : 'text-muted'}>{label}</span>
    </li>
  );
}

function ConfigurationTab({
  bot,
  canWrite,
  saving,
  testing,
  onSave,
  onTest,
}: {
  bot: TelegramBot;
  canWrite: boolean;
  saving: boolean;
  testing: boolean;
  onSave: (body: Record<string, unknown>) => void;
  onTest: () => void;
}) {
  const effectiveUrl = bot.webhookUrl ?? bot.configuredWebhookUrl ?? 'Not registered';
  return (
    <div className="grid gap-5 lg:grid-cols-[1.3fr_1fr]">
      <Card>
        <CardHeader
          title="Telegram configuration"
          description="Credentials are encrypted on the server and never returned to this page. Leave a secret field empty to keep its current value."
        />
        <CardBody>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              const botToken = String(form.get('botToken') ?? '').trim();
              const webhookSecret = String(form.get('webhookSecret') ?? '').trim();
              const webhookUrl = String(form.get('webhookUrl') ?? '').trim();
              const enabled = String(form.get('enabled') ?? 'true') === 'true';
              const body: Record<string, unknown> = { enabled };
              if (botToken) body.botToken = botToken;
              if (webhookSecret) body.webhookSecret = webhookSecret;
              if (webhookUrl !== (bot.webhookUrlOverride ?? '')) body.webhookUrl = webhookUrl || null;
              onSave(body);
            }}
          >
            <Field
              label="Bot token"
              description={
                bot.tokenHint
                  ? `Saved token: ${bot.tokenHint}. Paste a new token only to replace it.`
                  : 'Issued by @BotFather.'
              }
            >
              <Input
                name="botToken"
                type="password"
                autoComplete="off"
                placeholder="Leave empty to keep the current token"
                disabled={!canWrite}
              />
            </Field>
            <Field
              label="Webhook secret"
              description="Telegram sends this value in X-Telegram-Bot-Api-Secret-Token. Use 1 to 256 characters: letters, numbers, _ and -."
            >
              <Input
                name="webhookSecret"
                type="password"
                autoComplete="off"
                placeholder={
                  bot.webhookSecretHint
                    ? `Saved secret: ${bot.webhookSecretHint}. Leave empty to keep it.`
                    : 'Paste your generated webhook secret'
                }
                disabled={!canWrite}
              />
            </Field>
            <Field
              label="Webhook URL"
              description={`Optional. Leave empty to use the automatic endpoint: ${bot.configuredWebhookUrl ?? 'automatic'}`}
            >
              <Input
                name="webhookUrl"
                defaultValue={bot.webhookUrlOverride ?? ''}
                placeholder={bot.configuredWebhookUrl ?? 'https://your-domain/api/public/telegram-center/…'}
                disabled={!canWrite}
              />
            </Field>
            <Field label="Telegram enabled" description="A disabled bot ignores updates. The webhook registration is kept.">
              <Select name="enabled" defaultValue={bot.status === 'active' ? 'true' : 'false'} disabled={!canWrite}>
                <option value="true">Enabled</option>
                <option value="false">Disabled</option>
              </Select>
            </Field>
            {canWrite ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
                <Button type="button" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} loading={testing} onClick={onTest}>
                  Test connection
                </Button>
                <Button type="submit" variant="primary" loading={saving}>
                  Save configuration
                </Button>
              </div>
            ) : null}
          </form>
        </CardBody>
      </Card>

      <div className="space-y-5">
        <Card>
          <CardHeader title="Status" description="Values read from the saved bot record and the Telegram Bot API check." />
          <CardBody className="space-y-3 text-[12.5px]">
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted">Bot identity</span>
              <span className="text-right font-mono text-fg">
                @{bot.username} · {bot.telegramBotId}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted">Bot mode</span>
              <Badge tone="neutral">{bot.mode === 'platform' ? 'Platform-managed' : 'Organization-owned'}</Badge>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted">Telegram enabled</span>
              <Badge tone={bot.status === 'active' ? 'success' : 'warning'}>
                {bot.status === 'active' ? 'Enabled' : 'Disabled'}
              </Badge>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted">Webhook status</span>
              <Badge tone={bot.webhookStatus === 'registered' ? 'success' : bot.webhookStatus === 'failed' ? 'danger' : 'warning'}>
                {bot.webhookStatus}
              </Badge>
            </div>
            <div className="flex items-start justify-between gap-3">
              <span className="shrink-0 text-muted">Webhook URL</span>
              <span className="break-all text-right font-mono text-[11px] text-fg">{effectiveUrl}</span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted">Last webhook check</span>
              <span className="text-fg">{bot.webhookCheckedAt ? timeAgo(bot.webhookCheckedAt) : 'never'}</span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted">Last successful webhook</span>
              <span className="text-fg">{bot.lastSuccessAt ? formatDateTime(bot.lastSuccessAt) : 'No update processed yet'}</span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted">Token</span>
              <span className="font-mono text-fg">{bot.tokenHint ?? '••••'}</span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted">Webhook secret</span>
              <span className="font-mono text-fg">{bot.webhookSecretHint ?? '••••'}</span>
            </div>
            {bot.lastError ? <p className="rounded-md bg-danger/5 px-2 py-1.5 text-[11px] text-danger">{bot.lastError}</p> : null}
          </CardBody>
        </Card>
      </div>
    </div>
  );
}

function MenuRow({
  item,
  index,
  total,
  onChange,
  onMove,
}: {
  item: TelegramMenuItem;
  index: number;
  total: number;
  onChange: (item: TelegramMenuItem) => void;
  onMove: (direction: number) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-2.5 py-2">
      <input
        type="checkbox"
        checked={item.enabled}
        onChange={(event) => onChange({ ...item, enabled: event.target.checked })}
        className="h-3.5 w-3.5"
        aria-label={`Enable ${item.label}`}
      />
      <Input
        value={item.label}
        maxLength={40}
        onChange={(event) => onChange({ ...item, label: event.target.value })}
        className="h-8 min-w-[160px] flex-1 text-[12px]"
      />
      <span className="font-mono text-[10.5px] text-muted">{item.action}</span>
      <Badge tone="neutral" className="text-[10px]">
        {item.permission ?? 'public'}
      </Badge>
      <div className="ml-auto flex gap-0.5">
        <Button size="sm" variant="ghost" disabled={index === 0} onClick={() => onMove(-1)} aria-label="Move up">
          ↑
        </Button>
        <Button size="sm" variant="ghost" disabled={index === total - 1} onClick={() => onMove(1)} aria-label="Move down">
          ↓
        </Button>
      </div>
    </div>
  );
}

function AccessTab({
  canWrite,
  policy,
  groups,
  agents,
  botId,
  saving,
  onSavePolicy,
  onSaveGroup,
  onDeleteGroup,
}: {
  canWrite: boolean;
  policy: AccessPolicy | null;
  groups: GroupRow[];
  agents: AgentOption[];
  botId: string;
  saving: boolean;
  onSavePolicy: (body: Record<string, unknown>) => void;
  onSaveGroup: (body: Record<string, unknown>) => void;
  onDeleteGroup: (groupId: string) => void;
}) {
  void botId;
  const [publicAccess, setPublicAccess] = useState(policy?.public_access_enabled ?? false);
  const [allowGroups, setAllowGroups] = useState(policy?.allow_groups ?? false);
  const [rate, setRate] = useState(policy?.public_rate_limit ?? 20);

  useEffect(() => {
    setPublicAccess(policy?.public_access_enabled ?? false);
    setAllowGroups(policy?.allow_groups ?? false);
    setRate(policy?.public_rate_limit ?? 20);
  }, [policy]);

  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <Card>
        <CardHeader title="Access policy" description="Public access and group access are separate from workspace membership." />
        <CardBody className="space-y-4">
          <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-line p-3">
            <input type="checkbox" checked={publicAccess} onChange={(event) => setPublicAccess(event.target.checked)} className="mt-0.5 h-4 w-4" disabled={!canWrite} />
            <span>
              <span className="block text-[13px] font-medium text-fg">Public Telegram access</span>
              <span className="block text-[11.5px] leading-relaxed text-muted">
                Allow unlinked Telegram users to chat with the assigned agent. Public users get no internal tools, no documents and only public menu items.
              </span>
            </span>
          </label>
          <Field label="Public rate limit" description="Messages per Telegram user per minute.">
            <Input type="number" min={1} max={600} value={rate} onChange={(event) => setRate(Number(event.target.value))} disabled={!canWrite} />
          </Field>
          <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-line p-3">
            <input type="checkbox" checked={allowGroups} onChange={(event) => setAllowGroups(event.target.checked)} className="mt-0.5 h-4 w-4" disabled={!canWrite} />
            <span>
              <span className="block text-[13px] font-medium text-fg">Allow approved group chats</span>
              <span className="block text-[11.5px] leading-relaxed text-muted">
                Only groups listed below with status "allowed" can use the bot. Sensitive actions stay blocked in groups.
              </span>
            </span>
          </label>
          {canWrite ? (
            <div className="flex justify-end border-t border-line pt-3">
              <Button
                variant="primary"
                loading={saving}
                onClick={() => onSavePolicy({ publicAccessEnabled: publicAccess, publicRateLimit: rate, allowGroups })}
              >
                Save policy
              </Button>
            </div>
          ) : null}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Groups" description="Add the numeric chat id (starts with -100). Pending groups are refused until an administrator allows them." />
        <CardBody className="space-y-4">
          {canWrite ? (
            <form
              className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]"
              onSubmit={(event) => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                onSaveGroup({
                  chatId: String(form.get('chatId') ?? '').trim(),
                  title: String(form.get('title') ?? '').trim() || null,
                  status: String(form.get('status') ?? 'pending'),
                  agentId: String(form.get('agentId') ?? '') || null,
                });
                event.currentTarget.reset();
              }}
            >
              <Field label="Chat id">
                <Input name="chatId" required placeholder="-100123456789" />
              </Field>
              <Field label="Title">
                <Input name="title" placeholder="Support team" />
              </Field>
              <Field label="Status">
                <Select name="status" defaultValue="allowed">
                  <option value="allowed">Allowed</option>
                  <option value="pending">Pending</option>
                  <option value="blocked">Blocked</option>
                </Select>
              </Field>
              <div className="sm:col-span-2">
                <Field label="Agent override">
                <Select name="agentId" defaultValue="">
                  <option value="">Use the bot agent</option>
                  {agents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name}
                    </option>
                  ))}
                </Select>
                </Field>
              </div>
              <div className="flex items-end">
                <Button type="submit" variant="outline" icon={<Plus className="h-3.5 w-3.5" />}>
                  Save group
                </Button>
              </div>
            </form>
          ) : null}
          {groups.length === 0 ? (
            <p className="rounded-lg border border-dashed border-line px-3 py-6 text-center text-[12px] text-muted">No groups registered.</p>
          ) : (
            <ul className="divide-y divide-line/60">
              {groups.map((group) => (
                <li key={group.id} className="flex items-center gap-2 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[12.5px] font-medium text-fg">{group.title ?? group.chatId}</p>
                    <p className="font-mono text-[11px] text-muted">{group.chatId}</p>
                  </div>
                  <Badge tone={group.status === 'allowed' ? 'success' : group.status === 'blocked' ? 'danger' : 'warning'}>{group.status}</Badge>
                  {canWrite ? (
                    <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => onDeleteGroup(group.id)}>
                      Remove
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>
    </div>
  );
}

function ActivityTab({
  activity,
  conversations,
  canReadConversations,
}: {
  activity: ActivityRow[];
  conversations: ConversationRow[];
  canReadConversations: boolean;
}) {
  return (
    <div className="space-y-5">
      <Card>
        <CardHeader title="Activity log" description="Commands, actions, approvals, denials and webhook errors for this bot." />
        <CardBody className="p-0">
          {activity.length === 0 ? (
            <EmptyState icon={<Activity className="h-5 w-5" />} title="No activity" description="Events appear after the first Telegram update." />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Action</Th>
                  <Th>Status</Th>
                  <Th>Telegram user</Th>
                  <Th>Detail</Th>
                  <Th>When</Th>
                </tr>
              </thead>
              <tbody>
                {activity.map((entry) => (
                  <tr key={entry.id}>
                    <Td className="font-mono text-[11.5px]">{entry.action}</Td>
                    <Td>
                      <Badge tone={statusTone(entry.status)}>{entry.status}</Badge>
                    </Td>
                    <Td className="font-mono text-[11px] text-muted">{entry.telegramUserId ?? '—'}</Td>
                    <Td className="max-w-[420px] truncate text-muted">{entry.detail ?? '—'}</Td>
                    <Td className="whitespace-nowrap text-muted">{formatDateTime(entry.createdAt)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Conversations" description="Telegram conversations are isolated by bot and chat." />
        <CardBody className="p-0">
          {!canReadConversations ? (
            <p className="px-5 py-6 text-[12px] text-muted">Your role cannot read conversations.</p>
          ) : conversations.length === 0 ? (
            <EmptyState icon={<ShieldCheck className="h-5 w-5" />} title="No conversations" description="A conversation is created on the first successful agent turn." />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Title</Th>
                  <Th>Agent</Th>
                  <Th>Messages</Th>
                  <Th>Last message</Th>
                </tr>
              </thead>
              <tbody>
                {conversations.map((conversation) => (
                  <tr key={conversation.id}>
                    <Td className="max-w-[320px] truncate font-medium">{conversation.title ?? 'Telegram chat'}</Td>
                    <Td className="text-muted">{conversation.agentName ?? '—'}</Td>
                    <Td className="text-muted">{conversation.messageCount}</Td>
                    <Td className="whitespace-nowrap text-muted">{conversation.lastMessageAt ? timeAgo(conversation.lastMessageAt) : '—'}</Td>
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

function ConnectBotModal({
  open,
  agents,
  agentsLoading,
  agentsError,
  onRetryAgents,
  loading,
  onClose,
  onSubmit,
}: {
  open: boolean;
  agents: AgentOption[];
  agentsLoading: boolean;
  agentsError: string | null;
  onRetryAgents: () => void;
  loading: boolean;
  onClose: () => void;
  onSubmit: (body: Record<string, unknown>) => void;
}) {
  const noAgents = !agentsLoading && !agentsError && agents.length === 0;
  return (
    <Modal open={open} onClose={onClose} title="Connect a Telegram bot" description="Lumo verifies the token, encrypts it and registers a webhook with a secret." size="md">
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          onSubmit({
            agentId: String(form.get('agentId') ?? ''),
            botToken: String(form.get('botToken') ?? '').trim(),
            displayName: String(form.get('displayName') ?? '').trim() || undefined,
            welcomeMessage: String(form.get('welcomeMessage') ?? '').trim() || undefined,
          });
        }}
      >
        <ol className="space-y-1 rounded-lg border border-line bg-elevated/40 px-3 py-2.5 text-[11.5px] text-muted">
          <li>1. Open @BotFather → /newbot → choose a name and username.</li>
          <li>2. Copy the bot token.</li>
          <li>3. Paste it here and choose the agent that should answer.</li>
        </ol>
        <Field label="Agent" description="The agent that answers Telegram messages for this bot. Only agents in this workspace are listed.">
          <Select name="agentId" required defaultValue="" disabled={agentsLoading || Boolean(agentsError) || agents.length === 0}>
            <option value="" disabled>
              {agentsLoading ? 'Loading agents…' : agentsError ? 'Could not load agents' : agents.length === 0 ? 'No agents available' : 'Choose an agent'}
            </option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name}
              </option>
            ))}
          </Select>
        </Field>
        {agentsError ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger" role="alert">
            <span>Could not load agents: {agentsError}</span>
            <Button type="button" size="sm" variant="outline" onClick={onRetryAgents}>
              Retry
            </Button>
          </div>
        ) : null}
        {noAgents ? (
          <div className="space-y-2 rounded-lg border border-warning/30 bg-warning/5 px-3 py-2.5 text-[12px] text-muted" role="status">
            <p>This workspace has no agents yet. Create an agent first, then come back and connect the bot.</p>
            <Link
              to="/app/agents/new"
              onClick={onClose}
              className="inline-flex h-8 items-center rounded-lg border border-line bg-surface px-3 text-[12px] font-medium text-fg transition-colors hover:border-primary/60"
            >
              Create an agent
            </Link>
          </div>
        ) : null}
        <Field label="Bot token" description="Verified with getMe before it is stored. Never shown again.">
          <Input name="botToken" required autoComplete="off" placeholder="123456789:AA…" />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Display name" hint="optional">
            <Input name="displayName" placeholder="Support bot" />
          </Field>
          <Field label="Welcome message" hint="optional">
            <Input name="welcomeMessage" placeholder="Welcome! How can we help?" />
          </Field>
        </div>
        <div className="flex justify-end gap-2 border-t border-line pt-3">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={loading} disabled={agentsLoading || Boolean(agentsError) || agents.length === 0} icon={<Send className="h-4 w-4" />}>
            Connect bot
          </Button>
        </div>
      </form>
    </Modal>
  );
}
