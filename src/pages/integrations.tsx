import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Check,
  ChevronRight,
  ExternalLink,
  Link2,
  ListChecks,
  Plug,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  Unplug,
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
  statusTone,
  useToast,
} from '../components/ui';

interface Integration {
  id: string;
  name: string;
  category: string;
  description: string;
  provider: 'native' | 'composio';
  authType: string;
  authScheme: string | null;
  logoUrl: string | null;
  docsUrl: string | null;
  capabilities: string[];
  toolkitSlug: string | null;
  supported: boolean;
  requiresCredentials: boolean;
  unavailableReason: string | null;
  availability?: 'available' | 'configuration_required' | 'not_configured' | 'disabled' | 'unavailable';
  connections: number;
  configured: boolean;
  scopeCount: number;
  operations: number;
}

interface Connection {
  id: string;
  integrationId: string;
  integrationName: string;
  category: string;
  provider: string;
  mode: string;
  name: string;
  status: string;
  statusReason?: string | null;
  accountLabel: string | null;
  scopes: string[];
  lastVerifiedAt: string | null;
  lastUsedAt: string | null;
  lastError: string | null;
  createdAt: string;
  ownerName: string | null;
  externalAccountId: string | null;
  preferred?: boolean;
  agents: { id: string; name: string }[];
  toolCount: number;
  actions: number;
  connectionScope?: string;
  toolkitSlug?: string | null;
  tokenExpiresAt?: string | null;
}

interface Operation {
  key: string;
  name: string;
  description: string;
  schema?: Record<string, any>;
}

interface IntegrationDetail extends Omit<Integration, 'operations'> {
  configSchema: { key: string; label?: string; required?: boolean; type?: string; placeholder?: string; help?: string }[];
  scopes: string[];
  oauthProvider: string | null;
  operations: Operation[];
  triggers: unknown[];
  connectionInstructions: string;
}

type ConnectTarget = Pick<Integration, 'id' | 'provider' | 'toolkitSlug'> & { connectionScope?: string; credentialId?: string };

interface Execution {
  id: string;
  toolKey: string;
  status: string;
  error: string | null;
  durationMs: number | null;
  requiresApproval: boolean;
  createdAt: string;
  agentName: string | null;
  integrationName: string;
  provider: string;
}

const CATEGORIES = ['All categories', 'Productivity', 'Communication', 'Business', 'E-commerce', 'Payments', 'Databases', 'Developer', 'Automation', 'Custom API', 'Other'];

const AVAILABILITY_LABEL: Record<string, string> = {
  available: 'Available',
  configuration_required: 'Configuration required',
  not_configured: 'Not configured',
  disabled: 'Disabled',
  unavailable: 'Unavailable',
};

function AvailabilityBadge({ integration, connectedCount }: { integration: Integration; connectedCount: number }) {
  if (connectedCount > 0) return <Badge tone="success">{connectedCount} connected</Badge>;
  const label = AVAILABILITY_LABEL[integration.availability ?? 'available'] ?? 'Available';
  const tone = integration.availability === 'available' ? 'neutral' : integration.availability === 'disabled' ? 'danger' : 'warning';
  return <Badge tone={tone as never}>{label}</Badge>;
}

function categoryOf(integration: { category: string }): string {
  const value = integration.category.toLowerCase();
  if (value.includes('productiv')) return 'Productivity';
  if (value.includes('communicat')) return 'Communication';
  if (value.includes('business') || value.includes('crm')) return 'Business';
  if (value.includes('commerce') || value.includes('shop')) return 'E-commerce';
  if (value.includes('payment') || value.includes('finance')) return 'Payments';
  if (value.includes('database')) return 'Databases';
  if (value.includes('developer') || value.includes('automation')) return 'Developer';
  return 'Other';
}

function Logo({ integration, size = 34 }: { integration: Integration; size?: number }) {
  if (integration.logoUrl) {
    return (
      <img
        src={integration.logoUrl}
        alt=""
        width={size}
        height={size}
        className="rounded-lg border border-line bg-white object-contain p-1"
        referrerPolicy="no-referrer"
      />
    );
  }
  return (
    <span
      className="flex items-center justify-center rounded-lg border border-line bg-elevated text-[13px] font-semibold text-fg"
      style={{ width: size, height: size }}
      aria-hidden
    >
      {integration.name.slice(0, 2).toUpperCase()}
    </span>
  );
}

export default function IntegrationsCenterPage() {
  const { can } = useAuth();
  const { push } = useToast();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [tab, setTab] = useState<'marketplace' | 'connections' | 'activity' | 'diagnostics'>('marketplace');
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('All categories');
  const [connectionFilter, setConnectionFilter] = useState<'all' | 'connected' | 'available'>('all');
  const [sort, setSort] = useState<'name-asc' | 'name-desc' | 'connected-first'>('name-asc');
  const [page, setPage] = useState(1);
  const [connectScope, setConnectScope] = useState<'personal' | 'org_member' | 'org_workspace'>('personal');
  const [detailId, setDetailId] = useState<string | null>(null);
  const [connectTarget, setConnectTarget] = useState<IntegrationDetail | null>(null);
  const [manageTarget, setManageTarget] = useState<Connection | null>(null);
  const [pendingDisconnect, setPendingDisconnect] = useState<Connection | null>(null);

  const overview = useQuery<{ integrations: Integration[]; connections: Connection[]; composio: { configured: boolean; ok?: boolean; message?: string | null } }>({
    queryKey: ['integration-center'],
    queryFn: () => api('/integrations'),
  });
  const connections = overview.data?.connections ?? [];
  const integrations = overview.data?.integrations ?? [];

  useEffect(() => {
    const connected = searchParams.get('connected');
    const pending = searchParams.get('pending');
    const error = searchParams.get('error');
    if (connected) {
      push({ tone: 'success', title: 'Integration connected', description: 'Your account is now available to the agents allowed in this workspace.' });
      setTab('connections');
      void queryClient.invalidateQueries({ queryKey: ['integration-center'] });
      void queryClient.invalidateQueries({ queryKey: ['integration-connections'] });
    }
    if (pending) {
      push({ tone: 'info', title: 'Authorization still in progress', description: 'Lumo has not verified the account yet. Wait a moment, then open the connection and press “Test”.' });
      setTab('connections');
      void queryClient.invalidateQueries({ queryKey: ['integration-center'] });
    }
    if (error) push({ tone: 'error', title: 'Authorization was not completed', description: error });
    if (connected || error || pending) setSearchParams({}, { replace: true });
  }, [searchParams, push, setSearchParams]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['integration-center'] });
    void queryClient.invalidateQueries({ queryKey: ['integration-detail'] });
    void queryClient.invalidateQueries({ queryKey: ['integration-executions'] });
    void queryClient.invalidateQueries({ queryKey: ['tools'] });
  };

  const detail = useQuery<IntegrationDetail>({
    queryKey: ['integration-detail', detailId],
    queryFn: () => api(`/integrations/${detailId}`),
    enabled: Boolean(detailId),
  });

  useEffect(() => {
    if (!detail.data || !connectTarget || detail.data.id !== connectTarget.id) return;
    if (Array.isArray(connectTarget.configSchema) && connectTarget.configSchema.length) return;
    setConnectTarget(detail.data);
  }, [detail.data, connectTarget]);

  const startMutation = useMutation({
    mutationFn: async (integration: ConnectTarget) => {
      // A reconnect keeps the scope of that existing connection. A new connect
      // uses the scope picker (personal by default). A normal user always gets
      // their own account; shared scope stays with owners and admins and the
      // backend enforces the same rule.
      const connectionScope = integration.credentialId
        ? ((integration as any).connectionScope ?? 'personal')
        : can('integration.connect')
          ? connectScope
          : 'personal';
      if (integration.provider === 'composio' && integration.toolkitSlug) {
        return api<{ redirectUrl: string }>(`/integrations/composio/${integration.toolkitSlug}/start`, {
          method: 'POST',
          body: {
            connectionScope,
            ...(integration.credentialId ? { credentialId: integration.credentialId } : {}),
          },
        });
      }
      return api<{ authorizationUrl: string }>(`/integrations/${integration.id}/oauth/start`, {
        method: 'POST',
        body: { returnPath: '/app/integrations', connectionScope },
      });
    },
    onSuccess: (result) => {
      const url = (result as any).authorizationUrl ?? (result as any).redirectUrl;
      if (!url) {
        push({ tone: 'error', title: 'The provider did not return an authorization URL' });
        return;
      }
      window.location.href = url;
    },
    onError: (err) => push({ tone: 'error', title: 'Could not start authorization', description: (err as Error).message }),
  });

  const testMutation = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean; message?: string }>(`/integrations/connections/${id}/test`, { method: 'POST', body: {} }),
    onSuccess: (result) => {
      invalidate();
      push({
        tone: result.ok ? 'success' : 'error',
        title: result.ok ? 'Connection verified' : 'Connection test failed',
        description: result.message,
      });
    },
    onError: (err) => {
      invalidate();
      push({ tone: 'error', title: 'Connection test failed', description: (err as Error).message });
    },
  });

  const preferredMutation = useMutation({
    mutationFn: (id: string) => api(`/integrations/connections/${id}/preferred`, { method: 'PUT', body: {} }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Preferred account saved', description: 'Agents use this account when the workspace has several accounts for the integration.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not set preferred account', description: (err as Error).message }),
  });

  const disconnectMutation = useMutation({
    mutationFn: (id: string) => api(`/integrations/connections/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingDisconnect(null);
      setManageTarget(null);
      invalidate();
      push({ tone: 'success', title: 'Integration disconnected', description: 'Its tools were removed from every agent.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Disconnect failed', description: (err as Error).message }),
  });

  const saveCredentials = useMutation({
    mutationFn: async (payload: { id: string; name: string; credentials: Record<string, string>; connectionScope?: string }) =>
      api(`/integrations/${payload.id}/credentials`, { method: 'POST', body: { name: payload.name, credentials: payload.credentials, connectionScope: payload.connectionScope ?? connectScope } }),
    onSuccess: () => {
      setConnectTarget(null);
      invalidate();
      push({ tone: 'success', title: 'Credentials saved', description: 'Run “Test connection” to verify them.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not save credentials', description: (err as Error).message }),
  });

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    const rows = integrations.filter((integration) => {
      if (term && !`${integration.name} ${integration.id} ${integration.description}`.toLowerCase().includes(term)) return false;
      if (category !== 'All categories' && categoryOf(integration) !== category) return false;
      if (connectionFilter === 'connected' && integration.connections === 0) return false;
      if (connectionFilter === 'available' && integration.connections > 0) return false;
      return true;
    });
    if (sort === 'name-desc') rows.sort((a, b) => b.name.localeCompare(a.name));
    else if (sort === 'connected-first') rows.sort((a, b) => Number(b.connections > 0) - Number(a.connections > 0) || a.name.localeCompare(b.name));
    else rows.sort((a, b) => a.name.localeCompare(b.name));
    return rows;
  }, [integrations, search, category, connectionFilter, sort]);

  const PAGE_SIZE = 12;
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paged = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const recent = useMemo(
    () => [...connections].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()).slice(0, 4),
    [connections],
  );

  const openConnect = (integration: ConnectTarget & { authScheme?: string | null }) => {
    if (integration.provider === 'composio' || integration.authScheme?.toLowerCase() === 'oauth2') {
      startMutation.mutate(integration);
      return;
    }
    setDetailId(integration.id);
    setConnectTarget({ ...integration, configSchema: [] } as unknown as IntegrationDetail);
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Integration Center"
        description="Connect the services your agents act on, choose exactly which actions each agent may use, and audit every execution."
        actions={
          <Link
            to="/app/integrations/google-workspace"
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line bg-surface px-3 text-[12.5px] font-medium text-fg hover:border-primary/50"
          >
            <ShieldCheck className="h-3.5 w-3.5" /> Google Workspace
          </Link>
        }
      />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Available integrations" value={integrations.length} icon={<Plug className="h-4 w-4" />} />
        <StatCard label="Connected" value={connections.filter((connection) => connection.status === 'connected').length} hint={`${connections.length} total connections`} />
        <StatCard label="Assigned to agents" value={connections.reduce((sum, connection) => sum + connection.agents.length, 0)} hint="Agent–integration assignments" />
        <StatCard
          label="Composio"
          value={overview.data?.composio.configured ? (overview.data.composio.ok === false ? 'Unreachable' : 'Enabled') : 'Not configured'}
          hint={
            overview.data?.composio.configured
              ? overview.data.composio.ok === false
                ? 'The server could not load toolkits from Composio'
                : 'Toolkits available'
              : 'Ask the platform owner to add the Composio key'
          }
        />
      </div>

      {overview.data?.composio.configured && overview.data.composio.ok === false ? (
        <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/5 px-3 py-2.5 text-[12px] text-fg">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div>
            <p className="font-medium">Composio toolkits could not be loaded</p>
            <p className="mt-0.5 leading-relaxed text-muted">
              The Composio API key is saved, but the server could not reach Composio. Native integrations below still work.
              {overview.data.composio.message ? ` Reason: ${overview.data.composio.message}` : ''}
            </p>
          </div>
        </div>
      ) : null}

      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'marketplace', label: 'Marketplace', badge: integrations.length },
          { id: 'connections', label: 'My connections', badge: connections.length || undefined },
          { id: 'activity', label: 'Activity' },
          { id: 'diagnostics', label: 'Diagnostics' },
        ]}
      />

      {tab === 'marketplace' ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[220px] flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
              <Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search integrations…" className="pl-9" />
            </div>
            <Select value={category} onChange={(event) => setCategory(event.target.value)} className="w-44">
              {CATEGORIES.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </Select>
            <Select value={connectionFilter} onChange={(event) => { setConnectionFilter(event.target.value as typeof connectionFilter); setPage(1); }} className="w-40">
              <option value="all">All</option>
              <option value="connected">Connected</option>
              <option value="available">Not connected</option>
            </Select>
            <Select value={sort} onChange={(event) => { setSort(event.target.value as typeof sort); setPage(1); }} className="w-44" aria-label="Sort">
              <option value="name-asc">Name A\u2013Z</option>
              <option value="name-desc">Name Z\u2013A</option>
              <option value="connected-first">Connected first</option>
            </Select>
            {can('integration.connect') ? (
              <Select value={connectScope} onChange={(event) => setConnectScope(event.target.value as typeof connectScope)} className="w-56" aria-label="Connection scope">
                <option value="personal">My personal account</option>
                <option value="org_member">My member account in this workspace</option>
                <option value="org_workspace">Shared workspace account</option>
              </Select>
            ) : (
              <Badge tone="neutral">New connections use your own account</Badge>
            )}
            <Button variant="outline" size="sm" onClick={() => void overview.refetch()} disabled={overview.isFetching} icon={<RefreshCw className={overview.isFetching ? 'animate-spin' : ''} />}>
              Refresh catalog
            </Button>
          </div>

          {recent.length ? (
            <Card>
              <CardHeader title="Recently connected" description="The newest connections in this workspace." />
              <CardBody className="flex flex-wrap gap-2 pt-0">
                {recent.map((connection) => (
                  <button
                    key={connection.id}
                    onClick={() => {
                      setManageTarget(connection);
                      setTab('connections');
                    }}
                    className="flex items-center gap-2 rounded-lg border border-line bg-elevated/40 px-2.5 py-1.5 text-[12px] text-fg hover:border-primary/40"
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-primary" />
                    {connection.integrationName}
                    <span className="text-muted">{connection.accountLabel ?? connection.name}</span>
                  </button>
                ))}
              </CardBody>
            </Card>
          ) : null}

          {overview.isLoading ? (
            <Card>
              <CardBody>
                <LoadingBlock lines={6} />
              </CardBody>
            </Card>
          ) : overview.error ? (
            <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />
          ) : filtered.length === 0 ? (
            <Card>
              <EmptyState icon={<Plug className="h-5 w-5" />} title="No integrations match" description="Try a different search term or category." />
            </Card>
          ) : (
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {paged.map((integration) => {
                const connectedCount = connections.filter((connection) => connection.integrationId === integration.id && connection.status === 'connected').length;
                return (
                  <Card key={integration.id} className="flex flex-col">
                    <CardBody className="flex-1 space-y-2.5">
                      <div className="flex items-start gap-2.5">
                        <Logo integration={integration} />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[14px] font-semibold text-fg">{integration.name}</p>
                          <p className="truncate text-[10.5px] uppercase tracking-wide text-muted">
                            {categoryOf(integration)} · {integration.provider === 'composio' ? 'Composio' : integration.authScheme === 'oauth2' ? 'OAuth 2.0' : 'API credentials'}
                          </p>
                        </div>
                        <AvailabilityBadge integration={integration} connectedCount={connectedCount} />
                      </div>
                      <p className="line-clamp-3 text-[12px] leading-relaxed text-muted">{integration.description}</p>
                      {integration.capabilities.length ? (
                        <div className="flex flex-wrap gap-1">
                          {integration.capabilities.slice(0, 4).map((capability) => (
                            <Badge key={capability} tone="neutral" className="text-[10px]">
                              {capability}
                            </Badge>
                          ))}
                        </div>
                      ) : null}
                      {!integration.configured && integration.unavailableReason ? (
                        <p className="rounded-md border border-line bg-elevated/50 px-2 py-1.5 text-[11px] leading-relaxed text-muted">
                          {integration.unavailableReason}
                        </p>
                      ) : null}
                    </CardBody>
                    <div className="flex items-center gap-1.5 border-t border-line px-4 py-2.5">
                      <Button size="sm" variant="ghost" icon={<ChevronRight className="h-3.5 w-3.5" />} onClick={() => setDetailId(integration.id)}>
                        Details
                      </Button>
                      <div className="ml-auto flex items-center gap-1.5">
                        {integration.docsUrl ? (
                          <a
                            href={integration.docsUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-[11.5px] text-muted hover:text-fg"
                          >
                            Docs <ExternalLink className="h-3 w-3" />
                          </a>
                        ) : null}
                        {can('integration.connect') || can('integration.self_connect') ? (
                          <Button
                            size="sm"
                            variant="outline"
                            icon={<Link2 className="h-3.5 w-3.5" />}
                            loading={startMutation.isPending && startMutation.variables?.id === integration.id}
                            disabled={!integration.supported || !integration.configured}
                            onClick={() => openConnect(integration)}
                          >
                            {integration.connections ? 'Add connection' : 'Connect'}
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}

          {filtered.length > PAGE_SIZE ? (
            <div className="flex items-center gap-2">
              <Button size="sm" variant="outline" disabled={safePage <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>Previous</Button>
              <span className="text-[12px] text-muted">Page {safePage} of {totalPages}</span>
              <Button size="sm" variant="outline" disabled={safePage >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>Next</Button>
            </div>
          ) : null}
        </>
      ) : null}

      {tab === 'connections' ? (
        <Card>
          <CardHeader title="My Connected Accounts" description="Your own accounts and shared workspace accounts you may use. Each connection can only be used by agents you assign it to." />
          <CardBody className="p-0">
            {overview.isLoading ? (
              <div className="p-4">
                <LoadingBlock lines={4} />
              </div>
            ) : connections.length === 0 ? (
              <EmptyState
                icon={<Unplug className="h-5 w-5" />}
                title="No connections yet"
                description="Connect Gmail, Slack, HubSpot or your own API from the marketplace."
              />
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>Integration</Th>
                    <Th>Account</Th>
                    <Th>Status</Th>
                    <Th>Agents</Th>
                    <Th>Last verified</Th>
                    <Th />
                  </tr>
                </thead>
                <tbody>
                  {connections.map((connection) => (
                    <tr key={connection.id}>
                      <Td>
                        <p className="text-[13px] font-medium text-fg">{connection.integrationName}</p>
                        <p className="text-[11px] text-muted">
                          {connection.provider === 'composio' ? 'Composio' : connection.mode === 'oauth2' ? 'OAuth 2.0' : 'Credentials'} · owned by{' '}
                          {connection.ownerName ?? 'workspace'}
                        </p>
                      </Td>
                      <Td className="max-w-[220px]">
                        <p className="flex items-center gap-1.5 text-[12px] text-fg">
                          <span className="truncate">{connection.accountLabel ?? connection.name}</span>
                          {connection.preferred ? <Badge tone="success" className="shrink-0 text-[10px]">Preferred</Badge> : null}
                        </p>
                        <p className="text-[11px] text-muted">added {timeAgo(connection.createdAt)}</p>
                      </Td>
                      <Td>
                        <Badge tone={statusTone(connection.status)}>{connection.status}</Badge>
                        {connection.lastError ? <p className="mt-1 max-w-[200px] truncate text-[11px] text-danger">{connection.lastError}</p> : null}
                      </Td>
                      <Td className="max-w-[200px]">
                        {connection.agents.length ? (
                          <div className="flex flex-wrap gap-1">
                            {connection.agents.slice(0, 3).map((agent) => (
                              <Badge key={agent.id} tone="neutral" className="text-[10px]">
                                {agent.name}
                              </Badge>
                            ))}
                            {connection.agents.length > 3 ? <Badge tone="neutral" className="text-[10px]">+{connection.agents.length - 3}</Badge> : null}
                          </div>
                        ) : (
                          <span className="text-[11.5px] text-muted">Not assigned</span>
                        )}
                      </Td>
                      <Td className="whitespace-nowrap text-[11.5px] text-muted">{connection.lastVerifiedAt ? timeAgo(connection.lastVerifiedAt) : 'never'}</Td>
                      <Td>
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={<Zap className="h-3.5 w-3.5" />}
                            loading={testMutation.isPending}
                            onClick={() => testMutation.mutate(connection.id)}
                          >
                            Test
                          </Button>
                          <Button size="sm" variant="outline" onClick={() => setManageTarget(connection)}>
                            {can('integration.write') ? 'Manage' : 'View'}
                          </Button>
                          {connection.status === 'connected' && connection.connectionScope === 'org_workspace' && !connection.preferred && can('integration.write') ? (
                            <Button
                              size="sm"
                              variant="outline"
                              loading={preferredMutation.isPending && preferredMutation.variables === connection.id}
                              onClick={() => preferredMutation.mutate(connection.id)}
                            >
                              Set preferred
                            </Button>
                          ) : null}
                          {can('integration.disconnect') ||
                          ((connection.connectionScope === 'personal' || connection.connectionScope === 'org_member') &&
                            can('integration.self_connect')) ? (
                            <Button size="sm" variant="ghost" icon={<Unplug className="h-3.5 w-3.5" />} onClick={() => setPendingDisconnect(connection)}>
                              Disconnect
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
      ) : null}

      {tab === 'activity' ? <ActivityPanel /> : null}

      {tab === 'diagnostics' ? <DiagnosticsPanel /> : null}

      <Modal
        open={Boolean(detailId)}
        onClose={() => setDetailId(null)}
        title={detail.data?.name ?? 'Integration'}
        description={detail.data ? `${categoryOf(detail.data)} · ${detail.data.provider === 'composio' ? 'Composio toolkit' : detail.data.authScheme === 'oauth2' ? 'OAuth 2.0' : 'API credentials'}` : undefined}
        size="lg"
        footer={
          detail.data && (can('integration.connect') || can('integration.self_connect')) ? (
            <>
              <Button variant="ghost" onClick={() => setDetailId(null)}>
                Close
              </Button>
              <Button
                variant="primary"
                icon={<Link2 className="h-4 w-4" />}
                disabled={!detail.data.supported || !detail.data.configured}
                loading={startMutation.isPending}
                onClick={() => detail.data && openConnect(detail.data)}
              >
                Connect
              </Button>
            </>
          ) : null
        }
      >
        {detail.isLoading ? (
          <LoadingBlock lines={5} />
        ) : detail.error ? (
          <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
        ) : detail.data ? (
          <div className="space-y-4">
            <p className="text-[13px] leading-relaxed text-muted">{detail.data.description}</p>
            <div className="grid gap-2 text-[12px] sm:grid-cols-2">
              <p className="text-muted">
                Authentication <span className="text-fg">{detail.data.authScheme === 'oauth2' ? 'OAuth 2.0' : detail.data.authType}</span>
              </p>
              <p className="text-muted">
                Provider <span className="text-fg">{detail.data.provider === 'composio' ? 'Composio' : 'Native connector'}</span>
              </p>
              <p className="text-muted">
                Connections <span className="text-fg">{detail.data.connections}</span>
              </p>
              <p className="text-muted">
                Actions <span className="text-fg">{detail.data.operations.length}</span>
              </p>
            </div>
            {detail.data.scopes.length ? (
              <div>
                <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted">Permissions requested</p>
                <div className="flex flex-wrap gap-1">
                  {detail.data.scopes.map((scope) => (
                    <Badge key={scope} tone="neutral" className="font-mono text-[10px]">
                      {scope}
                    </Badge>
                  ))}
                </div>
              </div>
            ) : null}
            <div>
              <p className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted">
                <ListChecks className="h-3 w-3" /> Available actions ({detail.data.operations.length})
              </p>
              {detail.data.operations.length === 0 ? (
                <p className="text-[12px] text-muted">This connector exposes no actions yet.</p>
              ) : (
                <ul className="max-h-64 space-y-1.5 overflow-y-auto pr-1">
                  {detail.data.operations.map((operation) => (
                    <li key={operation.key} className="rounded-md border border-line bg-elevated/40 px-2.5 py-1.5">
                      <p className="text-[12px] font-medium text-fg">{operation.name}</p>
                      <p className="text-[11px] leading-relaxed text-muted">{operation.description}</p>
                      <p className="mt-0.5 font-mono text-[10px] text-muted/80">
                        {operation.key}
                        {operation.schema?.required?.length ? ` · requires ${operation.schema.required.join(', ')}` : ''}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <p className="rounded-md border border-line bg-elevated/40 px-2.5 py-2 text-[11.5px] leading-relaxed text-muted">
              {detail.data.connectionInstructions}
            </p>
          </div>
        ) : null}
      </Modal>

      <ConnectModal
        target={connectTarget}
        onClose={() => setConnectTarget(null)}
        pending={saveCredentials.isPending}
        onSubmit={(name, credentials) => connectTarget && saveCredentials.mutate({ id: connectTarget.id, name, credentials })}
      />

      <ManageModal
        connection={manageTarget}
        onClose={() => setManageTarget(null)}
        onDisconnect={() => manageTarget && setPendingDisconnect(manageTarget)}
        onReconnect={(connection, reconnect) => {
          setManageTarget(null);
          startMutation.mutate({
            id: connection.integrationId,
            provider: connection.provider as any,
            toolkitSlug: connection.toolkitSlug ?? null,
            connectionScope: connection.connectionScope ?? 'personal',
            ...(reconnect ? { credentialId: connection.id } : {}),
          } as ConnectTarget);
        }}
      />

      <ConfirmDialog
        open={Boolean(pendingDisconnect)}
        onClose={() => setPendingDisconnect(null)}
        onConfirm={() => pendingDisconnect && disconnectMutation.mutate(pendingDisconnect.id)}
        loading={disconnectMutation.isPending}
        title={`Disconnect ${pendingDisconnect?.integrationName ?? 'integration'}?`}
        description="The stored credentials or OAuth grant are revoked, its actions are removed, and no agent can use it afterwards."
        confirmLabel="Disconnect"
      />
    </div>
  );
}

/* ------------------------------- connect modal ------------------------------ */

function ConnectModal({
  target,
  onClose,
  pending,
  onSubmit,
}: {
  target: IntegrationDetail | null;
  onClose: () => void;
  pending: boolean;
  onSubmit: (name: string, credentials: Record<string, string>) => void;
}) {
  const [name, setName] = useState('default');
  const [values, setValues] = useState<Record<string, string>>({});
  if (!target) return null;
  const fields = Array.isArray(target.configSchema) && target.configSchema.length
    ? target.configSchema
    : [
        { key: 'base_url', label: 'Base URL', required: true, type: 'url' },
        { key: 'auth_type', label: 'Auth type (none, bearer, api_key, basic)', required: false, type: 'text' },
        { key: 'token', label: 'Bearer token', required: false, type: 'password' },
        { key: 'api_key', label: 'API key', required: false, type: 'password' },
        { key: 'api_key_header', label: 'API key header name', required: false, type: 'text' },
        { key: 'username', label: 'Basic auth username', required: false, type: 'text' },
        { key: 'password', label: 'Basic auth password', required: false, type: 'password' },
      ];
  return (
    <Modal
      open
      onClose={onClose}
      title={`Connect ${target.name}`}
      description="Secrets are encrypted with AES-256-GCM and never returned to the browser."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={pending}
            icon={<ArrowRight className="h-4 w-4" />}
            onClick={() => onSubmit(name || 'default', values)}
          >
            Save connection
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Connection name">
          <Input value={name} onChange={(event) => setName(event.target.value)} maxLength={60} placeholder="default" />
        </Field>
        {fields.map((field) => (
          <Field key={field.key} label={field.label ?? field.key} description={field.help} hint={field.required ? 'required' : 'optional'}>
            <Input
              type={field.type === 'password' ? 'password' : field.type === 'url' ? 'url' : 'text'}
              value={values[field.key] ?? ''}
              onChange={(event) => setValues((current) => ({ ...current, [field.key]: event.target.value }))}
              placeholder={field.placeholder}
              autoComplete="off"
            />
          </Field>
        ))}
      </div>
    </Modal>
  );
}

/* -------------------------------- manage modal ------------------------------ */

interface CustomAction {
  id: string;
  key: string;
  name: string;
  description: string;
  method: string;
  path: string;
  requiresApproval: boolean;
  isEnabled: boolean;
}

function ManageModal({
  connection,
  onClose,
  onDisconnect,
  onReconnect,
}: {
  connection: Connection | null;
  onClose: () => void;
  onDisconnect: () => void;
  onReconnect: (connection: Connection, reconnect: boolean) => void;
}) {
  const { push } = useToast();
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const isCustom = connection?.integrationId === 'custom_rest';
  const isComposio = connection?.provider === 'composio';
  const [selected, setSelected] = useState<string[]>(connection?.agents.map((agent) => agent.id) ?? []);
  const [actionSlugs, setActionSlugs] = useState<string[]>([]);
  const [actionApproval, setActionApproval] = useState<Record<string, boolean>>({});
  const [actionFormOpen, setActionFormOpen] = useState(false);
  const [testResult, setTestResult] = useState<{ action: string; result: any } | null>(null);
  const [testArgs, setTestArgs] = useState('{}');

  const agents = useQuery<{ agents: { id: string; name: string; email?: string }[] }>({
    queryKey: ['agents'],
    queryFn: () => api('/agents'),
    enabled: Boolean(connection),
  });
  const availableActions = useQuery<{ actions: { slug: string; name: string; description: string; risk: 'read' | 'write' | 'unknown'; enabled: boolean; requiresApproval: boolean }[] }>({
    queryKey: ['connection-actions', connection?.id],
    queryFn: () => api(`/integrations/connections/${connection!.id}/actions`),
    enabled: Boolean(connection) && isComposio,
  });
  const customActions = useQuery<{ actions: CustomAction[] }>({
    queryKey: ['connection-custom-actions', connection?.id],
    queryFn: () => api(`/integrations/connections/${connection!.id}/custom-actions`),
    enabled: Boolean(connection) && isCustom,
  });

  useEffect(() => {
    setSelected(connection?.agents.map((agent) => agent.id) ?? []);
    setActionSlugs([]);
    setActionFormOpen(false);
    setTestResult(null);
  }, [connection?.id]);

  useEffect(() => {
    if (availableActions.data) {
      const enabled = availableActions.data.actions.filter((action) => action.enabled).map((action) => action.slug);
      if (!actionSlugs.length) setActionSlugs(enabled);
    }
  }, [availableActions.data]);

  const assignMutation = useMutation({
    mutationFn: (ids: string[]) => api(`/integrations/connections/${connection!.id}/agents`, { method: 'PUT', body: { agentIds: ids } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['integration-center'] });
      push({ tone: 'success', title: 'Agent access updated', description: 'Only these agents can call the integration’s tools.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not update agents', description: (err as Error).message }),
  });

  const actionsMutation = useMutation({
    mutationFn: (actions: { slug: string; requiresApproval: boolean }[]) =>
      api(`/integrations/connections/${connection!.id}/actions`, { method: 'POST', body: { actions } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['integration-center'] });
      void queryClient.invalidateQueries({ queryKey: ['connection-actions', connection?.id] });
      push({ tone: 'success', title: 'Actions saved', description: 'The selected actions are now available as agent tools.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not save actions', description: (err as Error).message }),
  });

  const createActionMutation = useMutation({
    mutationFn: (payload: Record<string, unknown>) => api(`/integrations/connections/${connection!.id}/custom-actions`, { method: 'POST', body: payload }),
    onSuccess: () => {
      setActionFormOpen(false);
      void queryClient.invalidateQueries({ queryKey: ['connection-custom-actions', connection?.id] });
      void queryClient.invalidateQueries({ queryKey: ['integration-center'] });
      push({ tone: 'success', title: 'Action created', description: 'It is now a tool you can assign to agents.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not create action', description: (err as Error).message }),
  });

  const deleteActionMutation = useMutation({
    mutationFn: (id: string) => api(`/integrations/actions/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['connection-custom-actions', connection?.id] });
      void queryClient.invalidateQueries({ queryKey: ['integration-center'] });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not delete action', description: (err as Error).message }),
  });

  const testActionMutation = useMutation({
    mutationFn: async (id: string) => {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(testArgs || '{}');
      } catch {
        throw new Error('Test arguments must be valid JSON');
      }
      return api(`/integrations/actions/${id}/test`, { method: 'POST', body: { arguments: args } });
    },
    onSuccess: (result, id) => setTestResult({ action: id, result }),
    onError: (err) => push({ tone: 'error', title: 'Test failed', description: (err as Error).message }),
  });

  if (!connection) return null;
  const agentList = agents.data?.agents ?? [];
  const isUserScoped = connection.connectionScope === 'personal' || connection.connectionScope === 'org_member';
  // Personal and member accounts are only listed for their owner. Shared
  // workspace accounts still need the owner/admin permissions.
  const canReconnect = isUserScoped ? can('integration.self_connect') : can('integration.connect');
  const canDisconnect = isUserScoped ? can('integration.self_connect') : can('integration.disconnect');

  return (
    <Modal open onClose={onClose} title={`Manage ${connection.integrationName}`} description={connection.accountLabel ?? connection.name} size="lg">
      <div className="space-y-5">
        <div className="grid gap-2 text-[12px] sm:grid-cols-3">
          <p className="text-muted">
            Status <Badge tone={statusTone(connection.status)}>{connection.status}</Badge>
          </p>
          <p className="text-muted">
            Connected <span className="text-fg">{formatDateTime(connection.createdAt)}</span>
          </p>
          <p className="text-muted">
            Last verified <span className="text-fg">{connection.lastVerifiedAt ? formatDateTime(connection.lastVerifiedAt) : 'never'}</span>
          </p>
        </div>

        {connection.statusReason || connection.lastError ? (
          <p className="rounded-md bg-danger/5 px-2 py-1.5 text-[11px] text-danger">
            {connection.statusReason ?? connection.lastError}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="neutral">
            {connection.connectionScope === 'personal'
              ? 'Personal account'
              : connection.connectionScope === 'org_member'
                ? 'My workspace member account'
                : 'Shared workspace account'}
          </Badge>
          {canReconnect && connection.status !== 'connected' ? (
            <Button
              size="sm"
              variant="outline"
              icon={<RefreshCw className="h-3.5 w-3.5" />}
              onClick={() => onReconnect(connection, true)}
            >
              Reconnect this account
            </Button>
          ) : null}
          {canReconnect ? (
            <Button
              size="sm"
              variant="outline"
              icon={<Plus className="h-3.5 w-3.5" />}
              onClick={() => onReconnect(connection, false)}
            >
              Add another account
            </Button>
          ) : null}
        </div>

        {isComposio ? (
          <div>
            <p className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted">
              <ListChecks className="h-3 w-3" /> Enable actions
            </p>
            {availableActions.isLoading ? (
              <LoadingBlock lines={2} />
            ) : (
              <div className="max-h-52 space-y-1 overflow-y-auto rounded-md border border-line p-2">
                {(availableActions.data?.actions ?? []).map((action) => (
                  <label key={action.slug} className="flex items-start gap-2 rounded px-1.5 py-1 hover:bg-elevated/60">
                    <input
                      type="checkbox"
                      className="mt-0.5 h-3.5 w-3.5"
                      checked={actionSlugs.includes(action.slug)}
                      onChange={(event) =>
                        setActionSlugs((current) => (event.target.checked ? [...current, action.slug] : current.filter((slug) => slug !== action.slug)))
                      }
                    />
                    <span className="min-w-0">
                      <span className="block text-[12px] text-fg">{action.name}</span>
                      <span className="line-clamp-2 block text-[11px] text-muted">{action.description}</span>
                    </span>
                    <label className="ml-auto flex shrink-0 items-center gap-1 text-[10.5px] text-muted">
                      <input
                        type="checkbox"
                        className="h-3 w-3"
                        checked={actionApproval[action.slug] ?? action.requiresApproval}
                        onChange={(event) => setActionApproval((current) => ({ ...current, [action.slug]: event.target.checked }))}
                      />
                      approval
                    </label>
                  </label>
                ))}
              </div>
            )}
            <Button
              size="sm"
              variant="primary"
              className="mt-2"
              loading={actionsMutation.isPending}
              onClick={() =>
                actionsMutation.mutate(
                  actionSlugs.map((slug) => ({
                    slug,
                    requiresApproval:
                      actionApproval[slug] ?? availableActions.data?.actions.find((action) => action.slug === slug)?.requiresApproval ?? true,
                  })),
                )
              }
            >
              Save enabled actions
            </Button>
          </div>
        ) : null}

        {isCustom ? (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">API actions</p>
              <Button size="sm" variant="outline" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setActionFormOpen(true)}>
                New action
              </Button>
            </div>
            {customActions.isLoading ? (
              <LoadingBlock lines={2} />
            ) : (customActions.data?.actions ?? []).length === 0 ? (
              <p className="rounded-md border border-line bg-elevated/40 px-2.5 py-2 text-[12px] text-muted">
                No actions yet. Add one per endpoint you want the agent to call.
              </p>
            ) : (
              <ul className="divide-y divide-line/60 rounded-md border border-line">
                {(customActions.data?.actions ?? []).map((action) => (
                  <li key={action.id} className="px-2.5 py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone="neutral" className="font-mono text-[10px]">
                        {action.method}
                      </Badge>
                      <span className="text-[12px] font-medium text-fg">{action.name}</span>
                      <span className="truncate font-mono text-[10.5px] text-muted">{action.path}</span>
                      {action.requiresApproval ? <Badge tone="warning">approval</Badge> : null}
                      <div className="ml-auto flex gap-1">
                        <Button size="sm" variant="ghost" icon={<Zap className="h-3 w-3" />} loading={testActionMutation.isPending && testActionMutation.variables === action.id} onClick={() => testActionMutation.mutate(action.id)}>
                          Test
                        </Button>
                        <Button size="sm" variant="ghost" icon={<Trash2 className="h-3 w-3" />} onClick={() => deleteActionMutation.mutate(action.id)}>
                          Delete
                        </Button>
                      </div>
                    </div>
                    {testResult?.action === action.id ? (
                      <pre className="mt-2 max-h-40 overflow-auto rounded border border-line bg-elevated/50 p-2 font-mono text-[10.5px] text-muted">
                        {JSON.stringify(testResult.result, null, 2)}
                      </pre>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            <Field label="Test arguments (JSON)">
              <Textarea rows={2} className="font-mono text-[11px]" value={testArgs} onChange={(event) => setTestArgs(event.target.value)} />
            </Field>
            {actionFormOpen ? (
              <AddActionForm pending={createActionMutation.isPending} onSubmit={(payload) => createActionMutation.mutate(payload)} onCancel={() => setActionFormOpen(false)} />
            ) : null}
          </div>
        ) : null}

        <div>
          <p className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted">
            <Bot className="h-3 w-3" /> Agents allowed to use this integration
          </p>
          {agents.isLoading ? (
            <LoadingBlock lines={2} />
          ) : agentList.length === 0 ? (
            <p className="text-[12px] text-muted">No agents in this workspace yet.</p>
          ) : (
            <div className="grid gap-1.5 sm:grid-cols-2">
              {agentList.map((agent) => (
                <label key={agent.id} className="flex items-center gap-2 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-fg">
                  <input
                    type="checkbox"
                    className="h-3.5 w-3.5"
                    checked={selected.includes(agent.id)}
                    onChange={(event) => setSelected((current) => (event.target.checked ? [...current, agent.id] : current.filter((id) => id !== agent.id)))}
                  />
                  {agent.name}
                </label>
              ))}
            </div>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" variant="primary" loading={assignMutation.isPending} onClick={() => assignMutation.mutate(selected)}>
              Save agent access
            </Button>
            {canDisconnect ? (
              <Button size="sm" variant="ghost" onClick={onDisconnect} icon={<Unplug className="h-3.5 w-3.5" />}>
                Disconnect
              </Button>
            ) : null}
          </div>
        </div>

        <p className="flex items-start gap-1.5 rounded-md border border-line bg-elevated/40 px-2.5 py-2 text-[11px] leading-relaxed text-muted">
          <ShieldCheck className="mt-0.5 h-3 w-3 shrink-0" />
          Actions marked “approval” pause for a human before running. Approvals are enforced by the backend when the tool is invoked.
        </p>
      </div>
    </Modal>
  );
}

function AddActionForm({
  pending,
  onSubmit,
  onCancel,
}: {
  pending: boolean;
  onSubmit: (payload: Record<string, unknown>) => void;
  onCancel: () => void;
}) {
  const { push } = useToast();
  const [form, setForm] = useState({
    name: '',
    description: '',
    method: 'GET',
    path: '/',
    schema: '{"type":"object","properties":{},"required":[]}',
    query: '{}',
    headers: '{}',
    body: '',
    requiresApproval: true,
  });
  const update = (key: keyof typeof form, value: string | boolean) => setForm((current) => ({ ...current, [key]: value }));
  const submit = () => {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = {
        schema: JSON.parse(form.schema || '{}'),
        query: JSON.parse(form.query || '{}'),
        headers: JSON.parse(form.headers || '{}'),
        ...(form.body.trim() ? { body: JSON.parse(form.body) } : {}),
      };
    } catch {
      push({ tone: 'error', title: 'Schema, query, headers and body must be valid JSON' });
      return;
    }
    onSubmit({
      name: form.name,
      description: form.description || form.name,
      method: form.method,
      path: form.path,
      requiresApproval: form.requiresApproval,
      ...parsed,
    });
  };
  return (
    <div className="space-y-2 rounded-lg border border-line bg-elevated/30 p-3">
      <div className="grid gap-2 sm:grid-cols-2">
        <Field label="Action name">
          <Input value={form.name} onChange={(event) => update('name', event.target.value)} placeholder="Get customer" />
        </Field>
        <Field label="Description">
          <Input value={form.description} onChange={(event) => update('description', event.target.value)} placeholder="Fetches a customer by id" />
        </Field>
      </div>
      <div className="grid gap-2 sm:grid-cols-[110px_1fr]">
        <Field label="Method">
          <Select value={form.method} onChange={(event) => update('method', event.target.value)}>
            {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((method) => (
              <option key={method}>{method}</option>
            ))}
          </Select>
        </Field>
        <Field label="Path" description="Relative to the base URL. Supports {{customer_id}} style placeholders.">
          <Input value={form.path} onChange={(event) => update('path', event.target.value)} className="font-mono text-[11.5px]" placeholder="/v1/customers/{{customer_id}}" />
        </Field>
      </div>
      <Field label="Input schema" hint="JSON Schema">
        <Textarea rows={3} className="font-mono text-[11px]" value={form.schema} onChange={(event) => update('schema', event.target.value)} />
      </Field>
      <div className="grid gap-2 sm:grid-cols-2">
        <Field label="Query parameters" hint="JSON object with placeholders">
          <Textarea rows={2} className="font-mono text-[11px]" value={form.query} onChange={(event) => update('query', event.target.value)} />
        </Field>
        <Field label="Headers" hint="JSON object with placeholders">
          <Textarea rows={2} className="font-mono text-[11px]" value={form.headers} onChange={(event) => update('headers', event.target.value)} />
        </Field>
      </div>
      <Field label="Request body" hint="Optional JSON, supports placeholders">
        <Textarea rows={2} className="font-mono text-[11px]" value={form.body} onChange={(event) => update('body', event.target.value)} placeholder='{"email":"{{email}}"}' />
      </Field>
      <div className="flex items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-[12px] text-fg">
          <input type="checkbox" className="h-3.5 w-3.5" checked={form.requiresApproval} onChange={(event) => update('requiresApproval', event.target.checked)} />
          Require human approval
        </label>
        <div className="flex gap-2">
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" loading={pending} onClick={submit}>
            Create action
          </Button>
        </div>
      </div>
    </div>
  );
}

/* -------------------------------- activity -------------------------------- */


function DiagnosticsPanel() {
  const query = useQuery<{ composio: { configured: boolean; probe: { ok: boolean; message: string } | null; catalogError: string | null; toolkitsListed: number }; providers: any[] }>({
    queryKey: ['integration-diagnostics'],
    queryFn: () => api('/integrations/diagnostics'),
  });
  if (query.isLoading) return <Card><CardBody><LoadingBlock lines={5} /></CardBody></Card>;
  if (query.error) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const data = query.data!;
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="Platform configuration — Composio" description="Platform-managed MCP and Composio infrastructure. This does not authorize any user's personal account." />
        <CardBody className="space-y-1.5 pt-0 text-[12px]">
          <p>API key configured: <Badge tone={data.composio.configured ? 'success' : 'warning'}>{data.composio.configured ? 'yes' : 'no'}</Badge></p>
          <p>Toolkit listing probe: {data.composio.probe ? data.composio.probe.message : 'not run'}</p>
          <p>Toolkits currently listed: {data.composio.toolkitsListed}</p>
          {data.composio.catalogError ? <p className="text-danger">Last catalog error: {data.composio.catalogError}</p> : <p className="text-muted">No catalog error recorded.</p>}
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="Providers" description="Configuration state per integration. Secrets are never shown." />
        <CardBody className="p-0">
          <Table>
            <thead><tr><Th>Integration</Th><Th>Availability</Th><Th>Auth</Th><Th>Missing server config</Th><Th>Connections</Th></tr></thead>
            <tbody>
              {data.providers.map((provider: any) => (
                <tr key={provider.integrationId}>
                  <Td>{provider.name}</Td>
                  <Td><Badge tone={provider.availability === 'available' ? 'success' : provider.availability === 'disabled' ? 'danger' : 'warning'}>{provider.availability}</Badge>{provider.message ? <p className="mt-1 max-w-[260px] text-[11px] text-muted">{provider.message}</p> : null}</Td>
                  <Td>{provider.authScheme ?? '—'}</Td>
                  <Td className="font-mono text-[11px]">{provider.missingEnv?.length ? provider.missingEnv.join(', ') : '—'}</Td>
                  <Td>{provider.connections}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </CardBody>
      </Card>
    </div>
  );
}

function ActivityPanel() {
  const [integrationId, setIntegrationId] = useState('');
  const [status, setStatus] = useState('');
  const [action, setAction] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  const params = new URLSearchParams();
  if (integrationId) params.set('integrationId', integrationId);
  if (status) params.set('status', status);
  if (action) params.set('action', action);
  if (from) params.set('from', new Date(from).toISOString());
  if (to) params.set('to', new Date(`${to}T23:59:59`).toISOString());
  params.set('limit', '100');

  const catalog = useQuery<{ integrations: Integration[] }>({ queryKey: ['integration-center'], queryFn: () => api('/integrations') });
  const executions = useQuery<{ executions: Execution[]; summary: { total: number; success: number; failed: number; pending: number } }>({
    queryKey: ['integration-executions', integrationId, status, action, from, to],
    queryFn: () => api(`/integrations/executions?${params.toString()}`),
  });

  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-4">
        <StatCard label="Executions" value={executions.data?.summary.total ?? 0} />
        <StatCard label="Successful" value={executions.data?.summary.success ?? 0} />
        <StatCard label="Failed" value={executions.data?.summary.failed ?? 0} />
        <StatCard label="Awaiting approval" value={executions.data?.summary.pending ?? 0} />
      </div>
      <Card>
        <CardHeader
          title="Integration activity"
          description="Every real tool invocation, tenant-scoped. Arguments and results never contain credentials."
        />
        <CardBody className="space-y-3 pt-0">
          <div className="flex flex-wrap gap-2">
            <Select value={integrationId} onChange={(event) => setIntegrationId(event.target.value)} className="w-48">
              <option value="">All integrations</option>
              {(catalog.data?.integrations ?? []).map((integration) => (
                <option key={integration.id} value={integration.id}>
                  {integration.name}
                </option>
              ))}
            </Select>
            <Select value={status} onChange={(event) => setStatus(event.target.value)} className="w-40">
              <option value="">All statuses</option>
              {['success', 'error', 'timeout', 'pending_approval', 'denied'].map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </Select>
            <Input value={action} onChange={(event) => setAction(event.target.value)} placeholder="Filter action…" className="w-48" />
            <Input type="date" value={from} onChange={(event) => setFrom(event.target.value)} className="w-40" />
            <Input type="date" value={to} onChange={(event) => setTo(event.target.value)} className="w-40" />
          </div>
          {executions.isLoading ? (
            <LoadingBlock lines={4} />
          ) : executions.error ? (
            <ErrorState error={executions.error} onRetry={() => void executions.refetch()} />
          ) : (executions.data?.executions ?? []).length === 0 ? (
            <EmptyState icon={<Zap className="h-5 w-5" />} title="No integration activity" description="Run an agent that uses an assigned integration action." />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Integration</Th>
                  <Th>Action</Th>
                  <Th>Agent</Th>
                  <Th>Status</Th>
                  <Th>Duration</Th>
                  <Th>When</Th>
                </tr>
              </thead>
              <tbody>
                {(executions.data?.executions ?? []).map((execution) => (
                  <tr key={execution.id}>
                    <Td>{execution.integrationName}</Td>
                    <Td className="font-mono text-[11px]">{execution.toolKey}</Td>
                    <Td className="text-muted">{execution.agentName ?? '—'}</Td>
                    <Td>
                      <Badge tone={statusTone(execution.status)}>{execution.status}</Badge>
                      {execution.requiresApproval ? <Badge tone="warning" className="ml-1">approval</Badge> : null}
                    </Td>
                    <Td className="font-mono text-[11px] text-muted">{execution.durationMs ? `${execution.durationMs}ms` : '—'}</Td>
                    <Td className="whitespace-nowrap text-muted">{formatDateTime(execution.createdAt)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </CardBody>
      </Card>
      <p className="flex items-center gap-1.5 text-[11px] text-muted">
        <AlertTriangle className="h-3 w-3" /> Failures show the provider message; secrets are redacted server-side before storage.
      </p>
      <p className="flex items-center gap-1.5 text-[11px] text-muted">
        <Check className="h-3 w-3" /> Platform administrators can review the same activity in the owner console.
      </p>
    </div>
  );
}
