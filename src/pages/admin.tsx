import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';
import {
  Activity,
  Building2,
  Check,
  CreditCard,
  Pencil,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
  Zap,
} from 'lucide-react';
import { api, formatDateTime, formatNumber, timeAgo } from '../lib/api';
import { useAuth } from '../lib/auth';
import { BRAND } from '../lib/brand';
import { AdminTabs } from '../components/layout';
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

interface Stats {
  totals: Record<string, number>;
  signups: { day: string; users: number }[];
  planDistribution: { id: string; name: string; organizations: number }[];
}

interface OrgRow {
  id: string;
  name: string;
  slug: string;
  status: string;
  plan_id: string;
  plan_name: string;
  created_at: string;
  owner_email: string | null;
  owner_name: string | null;
  members: number;
  agents: number;
  conversations: number;
  tokens_month: number;
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  status: string;
  is_platform_admin: boolean;
  created_at: string;
  last_login_at: string | null;
  workspaces: number;
}

interface PlanRow {
  id: string;
  name: string;
  description: string | null;
  price_cents: number;
  currency: string;
  interval: string;
  agent_limit: number | null;
  member_limit: number | null;
  monthly_token_limit: number | null;
  monthly_tool_limit: number | null;
  is_public: boolean;
  organizations: number;
}

interface SystemProvider {
  id: string;
  name: string;
  kind: string;
  base_url: string | null;
  api_key_hint: string | null;
  is_enabled: boolean;
  last_test_status: string | null;
  last_test_error: string | null;
  model_count: number;
}

interface Health {
  status: string;
  database: { driver: string; latencyMs: number };
  storage: { driver: string };
  jobs: { counts: Record<string, number>; handlerTypes: string[] };
  runtime: { uptimeSeconds: number; memoryMb: number; nodeVersion: string; env: string };
}

interface AuditRow {
  id: string;
  action: string;
  org_id: string | null;
  resource_type: string | null;
  created_at: string;
  actor_email?: string | null;
  actor_name?: string | null;
}

export default function AdminPage() {
  const { section = '' } = useParams();
  const { me } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [search, setSearch] = useState('');
  const [orgStatus, setOrgStatus] = useState('');
  const [orgSort, setOrgSort] = useState<'created_at' | 'name' | 'tokens_month' | 'agents'>('created_at');
  const [orgPage, setOrgPage] = useState(1);
  const [planOpen, setPlanOpen] = useState(false);
  const [providerOpen, setProviderOpen] = useState(false);
  const [providerEdit, setProviderEdit] = useState<SystemProvider | null>(null);
  const [confirm, setConfirm] = useState<{ label: string; description: string; run: () => void } | null>(null);

  const isAdmin = Boolean(me?.user?.isPlatformAdmin);

  const stats = useQuery<Stats>({ queryKey: ['admin-stats'], queryFn: () => api('/admin/stats'), enabled: isAdmin && section === '' });
  const orgs = useQuery<{ organizations: OrgRow[]; total: number; page: number; totalPages: number }>({
    queryKey: ['admin-orgs', search, orgStatus, orgSort, orgPage],
    queryFn: () => {
      const params = new URLSearchParams({ page: String(orgPage), perPage: '10', sort: orgSort, direction: 'desc' });
      if (search.trim()) params.set('search', search.trim());
      if (orgStatus) params.set('status', orgStatus);
      return api(`/admin/organizations?${params.toString()}`);
    },
    enabled: isAdmin && section === 'organizations',
  });
  const users = useQuery<{ users: UserRow[] }>({
    queryKey: ['admin-users', search],
    queryFn: () => api(`/admin/users${search ? `?search=${encodeURIComponent(search)}` : ''}`),
    enabled: isAdmin && section === 'users',
  });
  const plans = useQuery<{ plans: PlanRow[] }>({ queryKey: ['admin-plans'], queryFn: () => api('/admin/plans'), enabled: isAdmin });
  const providers = useQuery<{ providers: SystemProvider[] }>({
    queryKey: ['admin-providers'],
    queryFn: () => api('/admin/providers'),
    enabled: isAdmin && section === 'providers',
  });
  const health = useQuery<Health>({ queryKey: ['admin-health'], queryFn: () => api('/admin/health'), enabled: isAdmin && section === 'health' });
  const audit = useQuery<{ logs: AuditRow[] }>({
    queryKey: ['admin-audit'],
    queryFn: () => api('/admin/audit?limit=100'),
    enabled: isAdmin && section === 'audit',
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['admin-stats'] });
    void queryClient.invalidateQueries({ queryKey: ['admin-orgs'] });
    void queryClient.invalidateQueries({ queryKey: ['admin-users'] });
    void queryClient.invalidateQueries({ queryKey: ['admin-plans'] });
    void queryClient.invalidateQueries({ queryKey: ['admin-providers'] });
    void queryClient.invalidateQueries({ queryKey: ['admin-audit'] });
  };

  const action = useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) => api(path, { method: 'POST', body }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Action applied' });
    },
    onError: (err) => push({ tone: 'error', title: 'Action failed', description: (err as Error).message }),
  });

  const removeProvider = useMutation({
    mutationFn: (id: string) => api(`/admin/providers/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Platform provider removed' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not remove provider', description: (err as Error).message }),
  });

  const deletePlan = useMutation({
    mutationFn: (id: string) => api(`/admin/plans/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Plan deleted' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not delete plan', description: (err as Error).message }),
  });

  if (!isAdmin) {
    return (
      <Card>
        <CardBody className="flex items-start gap-3">
          <ShieldAlert className="mt-0.5 h-4 w-4 text-warning" />
          <div>
            <p className="text-[13px] font-medium text-fg">Platform administration is restricted</p>
            <p className="mt-1 text-[12.5px] text-muted">
              Your account is not a platform administrator. This area is separate from customer workspaces.
            </p>
          </div>
        </CardBody>
      </Card>
    );
  }

  const totals = stats.data?.totals ?? {};

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Platform administration"
        title="Admin console"
        description="Platform-wide operations only. Customer conversations, credentials and documents are never exposed here."
        actions={<Badge tone="accent">super admin</Badge>}
      />

      <AdminTabs active={section} />

      {section === '' ? (
        stats.isLoading ? (
          <Card>
            <CardBody>
              <LoadingBlock lines={4} />
            </CardBody>
          </Card>
        ) : stats.error ? (
          <ErrorState error={stats.error} onRetry={() => void stats.refetch()} />
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <StatCard label="Users" value={formatNumber(totals.users)} hint={`${totals.admins ?? 0} platform admins`} icon={<Users className="h-4 w-4" />} />
              <StatCard
                label="Workspaces"
                value={formatNumber(totals.organizations)}
                hint={`${totals.suspended_orgs ?? 0} suspended`}
                icon={<Building2 className="h-4 w-4" />}
              />
              <StatCard label="Agents" value={formatNumber(totals.agents)} hint={`${formatNumber(totals.conversations)} conversations`} />
              <StatCard label="Tokens this month" value={formatNumber(totals.tokens_month)} hint={`${formatNumber(totals.tools_month)} tool calls`} icon={<Sparkles className="h-4 w-4" />} />
            </div>

            <div className="grid gap-4 lg:grid-cols-2">
              <Card>
                <CardHeader title="Signups" description="New accounts over the last 14 days." />
                <CardBody>
                  {(stats.data?.signups ?? []).length === 0 ? (
                    <p className="py-8 text-center text-[12px] text-muted">No signups recorded.</p>
                  ) : (
                    <div className="flex h-[140px] items-end gap-1.5">
                      {(stats.data?.signups ?? []).map((point) => {
                        const max = Math.max(...(stats.data?.signups ?? []).map((row) => Number(row.users)), 1);
                        return (
                          <div key={String(point.day)} className="flex h-full flex-1 flex-col items-center justify-end gap-1">
                            <div
                              className="w-full rounded-t bg-primary"
                              style={{ height: `${Math.max(3, (Number(point.users) / max) * 100)}%` }}
                              title={`${point.users} signups`}
                            />
                            <span className="font-mono text-[9px] text-muted/70">
                              {new Date(point.day).getDate()}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </CardBody>
              </Card>

              <Card>
                <CardHeader title="Plan distribution" />
                <CardBody className="space-y-2">
                  {(stats.data?.planDistribution ?? []).map((row) => (
                    <div key={row.id} className="flex items-center justify-between border-b border-line/60 pb-2 text-[12.5px] last:border-0">
                      <span className="text-fg">{row.name}</span>
                      <span className="font-mono text-muted">{row.organizations} workspaces</span>
                    </div>
                  ))}
                </CardBody>
              </Card>
            </div>

            <Card>
              <CardHeader title="System health" description="Live probe of the database, storage and job worker." />
              <CardBody>
                <Button variant="outline" icon={<Activity className="h-4 w-4" />} onClick={() => void health.refetch()}>
                  Run health check
                </Button>
                {health.data ? (
                  <div className="mt-3 grid gap-2 text-[12.5px] sm:grid-cols-2">
                    <p className="flex justify-between border-b border-line/60 pb-1">
                      <span className="text-muted">Status</span>
                      <Badge tone={health.data.status === 'healthy' ? 'success' : 'warning'}>{health.data.status}</Badge>
                    </p>
                    <p className="flex justify-between border-b border-line/60 pb-1">
                      <span className="text-muted">Database</span>
                      <span className="font-mono text-fg">
                        {health.data.database.driver} · {health.data.database.latencyMs}ms
                      </span>
                    </p>
                    <p className="flex justify-between border-b border-line/60 pb-1">
                      <span className="text-muted">Storage</span>
                      <span className="font-mono text-fg">{health.data.storage.driver}</span>
                    </p>
                    <p className="flex justify-between border-b border-line/60 pb-1">
                      <span className="text-muted">Uptime</span>
                      <span className="font-mono text-fg">{Math.round(health.data.runtime.uptimeSeconds / 60)} min</span>
                    </p>
                  </div>
                ) : null}
              </CardBody>
            </Card>
          </>
        )
      ) : null}

      {section === 'users' ? (
        <Card>
          <CardHeader
            title="Users"
            description="Suspend abusive accounts or grant platform administration. Suspension revokes active sessions."
            action={
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
                <Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search users…" className="h-9 w-56 pl-9" />
              </div>
            }
          />
          <CardBody className="p-0">
            {users.isLoading ? (
              <div className="p-4">
                <LoadingBlock lines={4} />
              </div>
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>User</Th>
                    <Th>Status</Th>
                    <Th>Workspaces</Th>
                    <Th>Last login</Th>
                    <Th>Joined</Th>
                    <Th />
                  </tr>
                </thead>
                <tbody>
                  {(users.data?.users ?? []).map((user) => (
                    <tr key={user.id}>
                      <Td>
                        <p className="text-[13px] font-medium text-fg">
                          {user.name} {user.is_platform_admin ? <Badge tone="accent" className="ml-1">admin</Badge> : null}
                        </p>
                        <p className="text-[11.5px] text-muted">{user.email}</p>
                      </Td>
                      <Td>
                        <Badge tone={statusTone(user.status)}>{user.status}</Badge>
                      </Td>
                      <Td className="font-mono text-muted">{user.workspaces}</Td>
                      <Td className="whitespace-nowrap text-muted">{user.last_login_at ? timeAgo(user.last_login_at) : 'never'}</Td>
                      <Td className="whitespace-nowrap text-muted">{formatDateTime(user.created_at)}</Td>
                      <Td>
                        <div className="flex justify-end gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              action.mutate({
                                path: `/admin/users/${user.id}/status`,
                                body: { status: user.status === 'suspended' ? 'active' : 'suspended' },
                              })
                            }
                          >
                            {user.status === 'suspended' ? 'Reactivate' : 'Suspend'}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              action.mutate({
                                path: `/admin/users/${user.id}/platform-admin`,
                                body: { isPlatformAdmin: !user.is_platform_admin },
                              })
                            }
                          >
                            {user.is_platform_admin ? 'Revoke admin' : 'Make admin'}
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
      ) : null}

      {section === 'organizations' ? (
        <Card>
          <CardHeader
            title="Workspaces"
            description="Suspend a workspace to block access, or reassign its plan."
            action={
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
                  <Input
                    value={search}
                    onChange={(event) => {
                      setSearch(event.target.value);
                      setOrgPage(1);
                    }}
                    placeholder="Search workspaces…"
                    className="h-9 w-56 pl-9"
                  />
                </div>
                <Select
                  value={orgStatus}
                  onChange={(event) => {
                    setOrgStatus(event.target.value);
                    setOrgPage(1);
                  }}
                  className="h-9 w-32"
                >
                  <option value="">All statuses</option>
                  <option value="active">Active</option>
                  <option value="suspended">Suspended</option>
                </Select>
                <Select value={orgSort} onChange={(event) => setOrgSort(event.target.value as typeof orgSort)} className="h-9 w-36">
                  <option value="created_at">Newest first</option>
                  <option value="name">Name</option>
                  <option value="tokens_month">Tokens this month</option>
                  <option value="agents">Agent count</option>
                </Select>
              </div>
            }
          />
          <CardBody className="p-0">
            {orgs.isLoading ? (
              <div className="p-4">
                <LoadingBlock lines={4} />
              </div>
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>Workspace</Th>
                    <Th>Owner</Th>
                    <Th>Plan</Th>
                    <Th>Usage</Th>
                    <Th>Status</Th>
                    <Th />
                  </tr>
                </thead>
                <tbody>
                  {(orgs.data?.organizations ?? []).map((org) => (
                    <tr key={org.id}>
                      <Td>
                        <a href={`/app/admin/organizations/${org.id}`} className="text-[13px] font-medium text-fg hover:underline">
                          {org.name}
                        </a>
                        <p className="font-mono text-[11px] text-muted">{org.slug}</p>
                      </Td>
                      <Td className="text-muted">
                        <p className="text-[12px] text-fg">{org.owner_name ?? '—'}</p>
                        <p className="text-[11px]">{org.owner_email ?? '—'}</p>
                      </Td>
                      <Td>
                        <Select
                          value={org.plan_id}
                          className="h-8 w-auto min-w-[110px] text-[12px]"
                          onChange={(event) =>
                            action.mutate({ path: `/admin/organizations/${org.id}/plan`, body: { planId: event.target.value } })
                          }
                        >
                          {(plans.data?.plans ?? []).map((plan) => (
                            <option key={plan.id} value={plan.id}>
                              {plan.name}
                            </option>
                          ))}
                        </Select>
                      </Td>
                      <Td className="text-[11.5px] text-muted">
                        {org.members} members · {org.agents} agents · {formatNumber(Number(org.tokens_month))} tokens
                      </Td>
                      <Td>
                        <Badge tone={statusTone(org.status)}>{org.status}</Badge>
                      </Td>
                      <Td>
                        <div className="flex justify-end">
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              action.mutate({
                                path: `/admin/organizations/${org.id}/status`,
                                body: { status: org.status === 'suspended' ? 'active' : 'suspended' },
                              })
                            }
                          >
                            {org.status === 'suspended' ? 'Reactivate' : 'Suspend'}
                          </Button>
                        </div>
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </CardBody>
          {(orgs.data?.totalPages ?? 1) > 1 || (orgs.data?.total ?? 0) > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-5 py-3 text-[12px] text-muted">
              <span>
                {orgs.data?.total ?? 0} workspaces · page {orgs.data?.page ?? 1} of {orgs.data?.totalPages ?? 1}
              </span>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" disabled={orgPage <= 1} onClick={() => setOrgPage(orgPage - 1)}>
                  Previous
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={orgPage >= (orgs.data?.totalPages ?? 1)}
                  onClick={() => setOrgPage(orgPage + 1)}
                >
                  Next
                </Button>
              </div>
            </div>
          ) : null}
        </Card>
      ) : null}

      {section === 'plans' ? (
        <Card>
          <CardHeader
            title="Plans"
            description="Limits and pricing enforced across every workspace."
            action={
              <Button size="sm" variant="outline" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setPlanOpen(true)}>
                New plan
              </Button>
            }
          />
          <CardBody className="p-0">
            <Table>
              <thead>
                <tr>
                  <Th>Plan</Th>
                  <Th>Price</Th>
                  <Th>Limits</Th>
                  <Th>Workspaces</Th>
                  <Th>Public</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {(plans.data?.plans ?? []).map((plan) => (
                  <tr key={plan.id}>
                    <Td>
                      <p className="text-[13px] font-medium text-fg">{plan.name}</p>
                      <p className="font-mono text-[11px] text-muted">{plan.id}</p>
                    </Td>
                    <Td className="text-muted">
                      {plan.price_cents ? `$${(plan.price_cents / 100).toFixed(0)}/${plan.interval}` : 'Free'}
                    </Td>
                    <Td className="text-[11.5px] text-muted">
                      {plan.agent_limit ?? '∞'} agents · {plan.member_limit ?? '∞'} members ·{' '}
                      {plan.monthly_token_limit === null ? '∞' : formatNumber(plan.monthly_token_limit)} tokens
                    </Td>
                    <Td className="font-mono text-muted">{plan.organizations}</Td>
                    <Td>
                      <Badge tone={plan.is_public ? 'success' : 'neutral'}>{plan.is_public ? 'public' : 'hidden'}</Badge>
                    </Td>
                    <Td>
                      <div className="flex justify-end">
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<Trash2 className="h-3.5 w-3.5" />}
                          onClick={() =>
                            setConfirm({
                              label: `Delete ${plan.name}?`,
                              description: 'Workspaces on this plan must be moved first, or the deletion will be rejected.',
                              run: () => deletePlan.mutate(plan.id),
                            })
                          }
                        >
                          Delete
                        </Button>
                      </div>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </CardBody>
        </Card>
      ) : null}

      {section === 'providers' ? (
        <Card>
          <CardHeader
            title="Platform providers"
            description="System-wide AI providers available to every workspace without their own key."
            action={
              <Button size="sm" variant="outline" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => { setProviderEdit(null); setProviderOpen(true); }}>
                Add provider
              </Button>
            }
          />
          <CardBody className="p-0">
            {providers.isLoading ? (
              <div className="p-4">
                <LoadingBlock lines={3} />
              </div>
            ) : (providers.data?.providers ?? []).length === 0 ? (
              <EmptyState icon={<Sparkles className="h-5 w-5" />} title="No platform providers" description="Add a provider to offer a shared default to customers." />
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>Provider</Th>
                    <Th>Kind</Th>
                    <Th>Models</Th>
                    <Th>Status</Th>
                    <Th />
                  </tr>
                </thead>
                <tbody>
                  {(providers.data?.providers ?? []).map((provider) => (
                    <tr key={provider.id}>
                      <Td>
                        <p className="text-[13px] font-medium text-fg">{provider.name}</p>
                        <p className="font-mono text-[11px] text-muted">{provider.api_key_hint ?? provider.base_url ?? '—'}</p>
                      </Td>
                      <Td className="text-muted">{provider.kind}</Td>
                      <Td className="font-mono text-muted">{provider.model_count}</Td>
                      <Td>
                        <Badge tone={statusTone(provider.last_test_status ?? undefined)}>
                          {provider.last_test_status ?? 'untested'}
                        </Badge>
                        {provider.last_test_error ? (
                          <p className="mt-0.5 max-w-[220px] truncate text-[10.5px] text-danger">{provider.last_test_error}</p>
                        ) : null}
                      </Td>
                      <Td>
                        <div className="flex justify-end gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={<Pencil className="h-3.5 w-3.5" />}
                            onClick={() => { setProviderOpen(false); setProviderEdit(provider); }}
                          >
                            Edit
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={<Zap className="h-3.5 w-3.5" />}
                            onClick={() => action.mutate({ path: `/admin/providers/${provider.id}/test`, body: {} })}
                          >
                            Test
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={<Trash2 className="h-3.5 w-3.5" />}
                            onClick={() =>
                              setConfirm({
                                label: `Delete ${provider.name}?`,
                                description: 'Workspaces relying on this system provider lose access to it.',
                                run: () => removeProvider.mutate(provider.id),
                              })
                            }
                          >
                            Delete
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
      ) : null}

      {section === 'catalog' ? (
        <Card>
          <CardHeader title="Integration catalog" description="Every connector the platform knows about and whether it is implemented." />
          <CardBody className="text-[12.5px] text-muted">
            Connector availability is managed in the database. Supported connectors expose real operations; catalogued ones report
            why they are unavailable instead of pretending to connect.
          </CardBody>
        </Card>
      ) : null}

      {section === 'health' ? (
        <Card>
          <CardHeader title="System health" description="Database, storage, worker and runtime." />
          <CardBody>
            {health.isLoading ? (
              <LoadingBlock lines={4} />
            ) : health.error ? (
              <ErrorState error={health.error} onRetry={() => void health.refetch()} />
            ) : health.data ? (
              <div className="space-y-3 text-[12.5px]">
                <div className="grid gap-2 sm:grid-cols-2">
                  <p className="flex justify-between border-b border-line/60 pb-1">
                    <span className="text-muted">Status</span>
                    <Badge tone={health.data.status === 'healthy' ? 'success' : 'warning'}>{health.data.status}</Badge>
                  </p>
                  <p className="flex justify-between border-b border-line/60 pb-1">
                    <span className="text-muted">Database</span>
                    <span className="font-mono text-fg">{health.data.database.driver} · {health.data.database.latencyMs}ms</span>
                  </p>
                  <p className="flex justify-between border-b border-line/60 pb-1">
                    <span className="text-muted">Storage driver</span>
                    <span className="font-mono text-fg">{health.data.storage.driver}</span>
                  </p>
                  <p className="flex justify-between border-b border-line/60 pb-1">
                    <span className="text-muted">Node</span>
                    <span className="font-mono text-fg">{health.data.runtime.nodeVersion}</span>
                  </p>
                  <p className="flex justify-between border-b border-line/60 pb-1">
                    <span className="text-muted">Memory</span>
                    <span className="font-mono text-fg">{health.data.runtime.memoryMb} MB</span>
                  </p>
                  <p className="flex justify-between border-b border-line/60 pb-1">
                    <span className="text-muted">Uptime</span>
                    <span className="font-mono text-fg">{Math.round(health.data.runtime.uptimeSeconds / 60)} min</span>
                  </p>
                </div>
                <div>
                  <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted">Queued jobs</p>
                  <div className="flex flex-wrap gap-2">
                    {Object.entries(health.data.jobs.counts).map(([status, count]) => (
                      <Badge key={status} tone={status === 'failed' ? 'danger' : 'neutral'}>
                        {status}: {count}
                      </Badge>
                    ))}
                  </div>
                </div>
                <div>
                  <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted">Registered handlers</p>
                  <div className="flex flex-wrap gap-1.5">
                    {health.data.jobs.handlerTypes.map((type) => (
                      <Badge key={type} tone="neutral" className="font-mono text-[10px]">
                        {type}
                      </Badge>
                    ))}
                  </div>
                </div>
              </div>
            ) : null}
          </CardBody>
        </Card>
      ) : null}

      {section === 'audit' ? (
        <Card>
          <CardHeader title="Platform audit log" description="Security-relevant actions across all workspaces." />
          <CardBody className="p-0">
            {audit.isLoading ? (
              <div className="p-4">
                <LoadingBlock lines={4} />
              </div>
            ) : (audit.data?.logs ?? []).length === 0 ? (
              <EmptyState icon={<ShieldCheck className="h-5 w-5" />} title="No audit entries" />
            ) : (
              <ul className="divide-y divide-line/60">
                {(audit.data?.logs ?? []).map((entry) => (
                  <li key={entry.id} className="flex flex-wrap items-center gap-2 px-5 py-2.5">
                    <Badge tone="neutral" className="font-mono text-[10px]">
                      {entry.action}
                    </Badge>
                    <span className="text-[12.5px] text-fg">{entry.actor_name ?? entry.actor_email ?? 'System'}</span>
                    {entry.resource_type ? <span className="text-[11.5px] text-muted">· {entry.resource_type}</span> : null}
                    {entry.org_id ? <span className="font-mono text-[10px] text-muted/70">{entry.org_id.slice(0, 8)}</span> : null}
                    <span className="ml-auto font-mono text-[10.5px] text-muted/70">{formatDateTime(entry.created_at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
      ) : null}

      {section === 'settings' ? <AdminSettings /> : null}

      <Modal open={planOpen} onClose={() => setPlanOpen(false)} title="Create or update a plan" size="lg">
        <form
          className="space-y-3"
          onSubmit={async (event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            const numeric = (key: string) => {
              const raw = String(form.get(key) ?? '').trim();
              return raw === '' ? null : Number(raw);
            };
            try {
              await api('/admin/plans', {
                method: 'POST',
                body: {
                  id: String(form.get('id') ?? '').trim(),
                  name: String(form.get('name') ?? '').trim(),
                  description: String(form.get('description') ?? '').trim() || null,
                  priceCents: numeric('priceCents') ?? 0,
                  currency: 'usd',
                  interval: 'month',
                  agentLimit: numeric('agentLimit'),
                  memberLimit: numeric('memberLimit'),
                  monthlyTokenLimit: numeric('monthlyTokenLimit'),
                  monthlyToolLimit: numeric('monthlyToolLimit'),
                  monthlyVoiceChars: null,
                  storageMb: numeric('storageMb'),
                  isPublic: form.get('isPublic') === 'on',
                  sortOrder: numeric('sortOrder') ?? 0,
                },
              });
              setPlanOpen(false);
              invalidate();
              push({ tone: 'success', title: 'Plan saved' });
            } catch (err) {
              push({ tone: 'error', title: 'Could not save plan', description: (err as Error).message });
            }
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Plan id"><Input name="id" required placeholder="growth" /></Field>
            <Field label="Name"><Input name="name" required placeholder="Growth" /></Field>
          </div>
          <Field label="Description"><Input name="description" placeholder="For teams shipping agents" /></Field>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Price (cents)"><Input name="priceCents" type="number" min={0} defaultValue={0} /></Field>
            <Field label="Sort order"><Input name="sortOrder" type="number" defaultValue={0} /></Field>
            <Field label="Storage (MB)"><Input name="storageMb" type="number" min={0} placeholder="blank = unlimited" /></Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Agent limit"><Input name="agentLimit" type="number" min={1} placeholder="blank = unlimited" /></Field>
            <Field label="Member limit"><Input name="memberLimit" type="number" min={1} placeholder="blank = unlimited" /></Field>
            <Field label="Monthly tokens"><Input name="monthlyTokenLimit" type="number" min={1} placeholder="blank = unlimited" /></Field>
            <Field label="Monthly tool calls"><Input name="monthlyToolLimit" type="number" min={1} placeholder="blank = unlimited" /></Field>
          </div>
          <label className="flex items-center gap-2 text-[13px] text-fg">
            <input type="checkbox" name="isPublic" defaultChecked className="h-4 w-4 rounded border-line" /> Publicly listed
          </label>
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => setPlanOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" icon={<Check className="h-4 w-4" />}>Save plan</Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={providerOpen || Boolean(providerEdit)}
        onClose={() => { setProviderOpen(false); setProviderEdit(null); }}
        title={providerEdit ? `Edit platform provider · ${providerEdit.name}` : 'Add platform provider'}
      >
        <form
          key={providerEdit?.id ?? 'new'}
          className="space-y-3"
          onSubmit={async (event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            const apiKey = String(form.get('apiKey') ?? '').trim();
            const body: Record<string, unknown> = {
              name: String(form.get('name') ?? '').trim(),
              kind: String(form.get('kind') ?? 'openai'),
              baseUrl: String(form.get('baseUrl') ?? '').trim() || null,
            };
            // An empty key field keeps the stored key when editing.
            if (apiKey) body.apiKey = apiKey;
            else if (!providerEdit) body.apiKey = null;
            try {
              if (providerEdit) {
                await api(`/admin/providers/${providerEdit.id}`, { method: 'PATCH', body });
              } else {
                await api('/admin/providers', { method: 'POST', body });
              }
              setProviderOpen(false);
              setProviderEdit(null);
              invalidate();
              push({ tone: 'success', title: providerEdit ? 'Platform provider updated' : 'Platform provider added' });
            } catch (err) {
              push({ tone: 'error', title: providerEdit ? 'Could not update provider' : 'Could not add provider', description: (err as Error).message });
            }
          }}
        >
          <Field label="Name"><Input name="name" required defaultValue={providerEdit?.name ?? ''} /></Field>
          <Field label="Kind">
            <Select name="kind" defaultValue={providerEdit?.kind ?? 'openai'}>
              <option value="openai">OpenAI</option>
              <option value="openai_compatible">Custom endpoint (OpenAI-compatible API)</option>
              <option value="anthropic">Anthropic</option>
              <option value="gemini">Gemini</option>
              <option value="ollama">Ollama</option>
            </Select>
          </Field>
          <Field label="Base URL" hint="optional"><Input name="baseUrl" defaultValue={providerEdit?.base_url ?? ''} placeholder="https://api.openai.com/v1" /></Field>
          <Field label="API key" hint={providerEdit ? 'leave blank to keep the saved key' : 'optional'}>
            <Input name="apiKey" type="password" autoComplete="off" placeholder={providerEdit?.api_key_hint ?? ''} />
          </Field>
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => { setProviderOpen(false); setProviderEdit(null); }}>Cancel</Button>
            <Button type="submit" variant="primary">{providerEdit ? 'Save changes' : 'Add provider'}</Button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(confirm)}
        onClose={() => setConfirm(null)}
        onConfirm={() => {
          confirm?.run();
          setConfirm(null);
        }}
        title={confirm?.label ?? 'Confirm'}
        description={confirm?.description ?? ''}
        confirmLabel="Confirm"
      />
    </div>
  );
}

function AdminSettings() {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const settings = useQuery<{ settings: Record<string, any> }>({
    queryKey: ['admin-settings'],
    queryFn: () => api('/admin/settings'),
  });

  if (settings.isLoading) {
    return (
      <Card>
        <CardBody>
          <LoadingBlock lines={4} />
        </CardBody>
      </Card>
    );
  }

  const value = settings.data?.settings ?? {};

  return (
    <Card>
      <CardHeader title="Platform settings" description="Signups, platform branding and billing configuration for the whole platform. Workspace names are customer data and are managed separately." />
      <CardBody>
        <form
          className="space-y-4"
          onSubmit={async (event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            try {
              await api('/admin/settings', {
                method: 'PATCH',
                body: {
                  general: {
                    platformName: String(form.get('platformName') ?? '').trim() || undefined,
                    signupEnabled: form.get('signupEnabled') === 'on',
                    supportEmail: String(form.get('supportEmail') ?? '').trim() || null,
                  },
                  billing: {
                    paymentProvider: String(form.get('paymentProvider') ?? 'none'),
                    configured: form.get('paymentConfigured') === 'on',
                  },
                },
              });
              void queryClient.invalidateQueries({ queryKey: ['admin-settings'] });
              push({ tone: 'success', title: 'Platform settings saved' });
            } catch (err) {
              push({ tone: 'error', title: 'Could not save settings', description: (err as Error).message });
            }
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              label="Platform name"
              description="The official product identity, used for every customer. Only platform administrators can change it, and workspace names never affect it."
            >
              <Input name="platformName" minLength={2} maxLength={80} defaultValue={value.platformName ?? BRAND.name} />
            </Field>
            <Field label="Support email">
              <Input name="supportEmail" type="email" defaultValue={value.supportEmail ?? ''} />
            </Field>
            <Field label="Payment provider">
              <Select name="paymentProvider" defaultValue={value.billing?.paymentProvider ?? 'none'}>
                <option value="none">None</option>
                <option value="manual">Manual / invoiced</option>
                <option value="stripe">Stripe</option>
              </Select>
            </Field>
          </div>
          <div className="flex flex-col gap-2">
            <label className="flex items-center gap-2 text-[13px] text-fg">
              <input type="checkbox" name="signupEnabled" defaultChecked={value.signupEnabled !== false} className="h-4 w-4 rounded border-line" />
              Allow public signups
            </label>
            <label className="flex items-center gap-2 text-[13px] text-fg">
              <input type="checkbox" name="paymentConfigured" defaultChecked={Boolean(value.billing?.configured)} className="h-4 w-4 rounded border-line" />
              Payment provider is configured and can charge customers
            </label>
          </div>
          <Button type="submit" variant="primary" icon={<CreditCard className="h-4 w-4" />}>
            Save settings
          </Button>
        </form>
      </CardBody>
    </Card>
  );
}
