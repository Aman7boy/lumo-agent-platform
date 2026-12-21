import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowLeft, Bot, Plug, Save, Wrench } from 'lucide-react';
import { api, formatBytes, formatDateTime, formatNumber, timeAgo } from '../lib/api';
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
  ProgressBar,
  Select,
  Tabs,
  Table,
  Td,
  Th,
  cn,
  statusTone,
  useToast,
} from '../components/ui';

interface OrgDetail {
  organization: any;
  subscription: any;
  members: any[];
  agents: any[];
  integrations: any[];
  deployments: any[];
  usage: {
    tokensIn: number;
    tokensOut: number;
    toolExecutions: number;
    voiceChars: number;
    embeddingTokens: number;
    storageBytes: number;
    toolStats: { total: number; failed: number; avg_ms: number | null };
  };
  activity: any[];
  executions: any[];
}

type Section = 'overview' | 'members' | 'agents' | 'integrations' | 'usage' | 'activity';

export default function AdminOrganizationPage() {
  const { orgId = '' } = useParams();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [section, setSection] = useState<Section>('overview');

  const detail = useQuery<OrgDetail>({
    queryKey: ['admin', 'org', orgId],
    queryFn: () => api(`/admin/organizations/${orgId}`),
    enabled: Boolean(orgId),
  });
  const plans = useQuery<{ plans: any[] }>({
    queryKey: ['admin', 'plans'],
    queryFn: () => api('/admin/plans'),
  });

  const [form, setForm] = useState({ name: '', slug: '', planId: '', status: 'active', suspendedReason: '' });
  const [quotas, setQuotas] = useState({
    monthlyTokenLimit: '',
    monthlyToolLimit: '',
    storageMb: '',
    agentLimit: '',
    memberLimit: '',
  });
  const [purgeConfirm, setPurgeConfirm] = useState('');
  const [recoveryDays, setRecoveryDays] = useState('14');
  const [deletionReason, setDeletionReason] = useState('');

  const org = detail.data?.organization;
  useEffect(() => {
    if (!org) return;
    setForm({
      name: org.name ?? '',
      slug: org.slug ?? '',
      planId: org.plan_id ?? '',
      status: org.status ?? 'active',
      suspendedReason: org.suspended_reason ?? '',
    });
    const q = org.quotas ?? {};
    setQuotas({
      monthlyTokenLimit: q.monthlyTokenLimit != null ? String(q.monthlyTokenLimit) : '',
      monthlyToolLimit: q.monthlyToolLimit != null ? String(q.monthlyToolLimit) : '',
      storageMb: q.storageMb != null ? String(q.storageMb) : '',
      agentLimit: q.agentLimit != null ? String(q.agentLimit) : '',
      memberLimit: q.memberLimit != null ? String(q.memberLimit) : '',
    });
  }, [org]);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['admin', 'org', orgId] });

  const save = useMutation({
    mutationFn: () => {
      const quotaPayload: Record<string, number | null> = {};
      for (const [key, value] of Object.entries(quotas)) {
        quotaPayload[key] = value.trim() === '' ? null : Math.max(0, Number(value));
      }
      return api(`/admin/organizations/${orgId}`, {
        method: 'PATCH',
        body: {
          name: form.name.trim(),
          slug: form.slug.trim(),
          planId: form.planId,
          status: form.status,
          suspendedReason: form.suspendedReason.trim() || null,
          quotas: quotaPayload,
        },
      });
    },
    onSuccess: async () => {
      await refresh();
      push({ tone: 'success', title: 'Organization updated' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not save', description: (error as Error).message }),
  });

  const deletion = useMutation({
    mutationFn: (path: string) => api(path, { method: 'POST', body: {} }),
    onSuccess: async () => {
      await Promise.all([refresh(), queryClient.invalidateQueries({ queryKey: ['admin', 'deletions'] })]);
      push({ tone: 'success', title: 'Deletion state updated' });
    },
    onError: (error) => push({ tone: 'error', title: 'Deletion action failed', description: (error as Error).message }),
  });

  const requestDeletion = useMutation({
    mutationFn: () =>
      api(`/admin/organizations/${orgId}/deletion`, {
        method: 'POST',
        body: { recoveryDays: Number(recoveryDays) || 14, reason: deletionReason.trim() || undefined },
      }),
    onSuccess: async () => {
      await refresh();
      push({ tone: 'success', title: 'Deletion scheduled', description: 'Data is preserved until the recovery period ends.' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not schedule deletion', description: (error as Error).message }),
  });

  const purge = useMutation({
    mutationFn: () => api(`/admin/organizations/${orgId}/purge`, { method: 'POST', body: { confirm: 'DELETE' } }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['admin'] });
      push({ tone: 'success', title: 'Organization permanently deleted' });
      window.location.href = '/app/admin/organizations';
    },
    onError: (error) => push({ tone: 'error', title: 'Purge failed', description: (error as Error).message }),
  });

  if (detail.isLoading) {
    return (
      <div className="space-y-4">
        <PageHeader title="Organization" description="Loading…" />
        <Card>
          <CardBody>
            <LoadingBlock lines={6} />
          </CardBody>
        </Card>
      </div>
    );
  }
  if (detail.error || !org) {
    return <ErrorState error={detail.error ?? new Error('Organization not found')} onRetry={() => void detail.refetch()} />;
  }

  const usage = detail.data!.usage;
  const tokenLimit = org.monthly_token_limit ?? null;
  const quotaTokenLimit = org.quotas?.monthlyTokenLimit ?? tokenLimit;

  const tabs = [
    { id: 'overview' as const, label: 'Overview' },
    { id: 'members' as const, label: `Members (${detail.data!.members.length})` },
    { id: 'agents' as const, label: `Agents (${detail.data!.agents.length})` },
    { id: 'integrations' as const, label: `Integrations (${detail.data!.integrations.length})` },
    { id: 'usage' as const, label: 'Usage' },
    { id: 'activity' as const, label: 'Activity' },
  ];

  return (
    <div className="space-y-5">
      <div>
        <Link to="/app/admin/organizations" className="inline-flex items-center gap-1.5 text-[12px] text-muted hover:text-fg">
          <ArrowLeft className="h-3.5 w-3.5" /> All organizations
        </Link>
      </div>

      <PageHeader
        eyebrow={org.slug}
        title={org.name}
        description={`Owner ${org.owner_name ?? '—'} (${org.owner_email ?? '—'}) · created ${formatDateTime(org.created_at)}`}
        actions={
          <div className="flex items-center gap-2">
            <Badge tone={statusTone(org.status)}>{org.status}</Badge>
            {org.deletion_status !== 'none' ? <Badge tone="danger">deletion: {org.deletion_status}</Badge> : null}
            <Badge tone="neutral">{org.plan_name}</Badge>
          </div>
        }
      />

      <Tabs value={section} onChange={setSection} tabs={tabs} />

      {section === 'overview' ? (
        <div className="grid gap-4 lg:grid-cols-[1.2fr_1fr]">
          <Card>
            <CardHeader title="Organization settings" description="Every change here is written to the platform audit log." />
            <CardBody>
              <form
                className="grid gap-3 sm:grid-cols-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  save.mutate();
                }}
              >
                <Field label="Name">
                  <Input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} minLength={2} />
                </Field>
                <Field label="Slug">
                  <Input value={form.slug} onChange={(event) => setForm({ ...form, slug: event.target.value })} minLength={2} />
                </Field>
                <Field label="Plan">
                  <Select value={form.planId} onChange={(event) => setForm({ ...form, planId: event.target.value })}>
                    {(plans.data?.plans ?? []).map((plan) => (
                      <option key={plan.id} value={plan.id}>
                        {plan.name}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Status">
                  <Select value={form.status} onChange={(event) => setForm({ ...form, status: event.target.value })}>
                    <option value="active">Active</option>
                    <option value="suspended">Suspended</option>
                  </Select>
                </Field>
                {form.status === 'suspended' ? (
                  <div className="sm:col-span-2">
                    <Field label="Suspension reason" description="Shown to workspace members when access is blocked.">
                      <Input
                        value={form.suspendedReason}
                        onChange={(event) => setForm({ ...form, suspendedReason: event.target.value })}
                        maxLength={500}
                      />
                    </Field>
                  </div>
                ) : null}

                <div className="sm:col-span-2">
                  <p className="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted">Custom quotas</p>
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {(
                      [
                        ['monthlyTokenLimit', 'Monthly token limit'],
                        ['monthlyToolLimit', 'Monthly tool executions'],
                        ['storageMb', 'Storage limit (MB)'],
                        ['agentLimit', 'Agent limit'],
                        ['memberLimit', 'Member limit'],
                      ] as const
                    ).map(([key, label]) => (
                      <Field key={key} label={label} description="Blank uses the plan default.">
                        <Input
                          type="number"
                          min={0}
                          value={quotas[key]}
                          onChange={(event) => setQuotas({ ...quotas, [key]: event.target.value })}
                        />
                      </Field>
                    ))}
                  </div>
                </div>
                <div className="sm:col-span-2">
                  <Button type="submit" variant="primary" icon={<Save className="h-4 w-4" />} loading={save.isPending}>
                    Save changes
                  </Button>
                </div>
              </form>
            </CardBody>
          </Card>

          <div className="space-y-4">
            <Card>
              <CardHeader title="Subscription" />
              <CardBody className="space-y-2 text-[12.5px]">
                <Row label="Plan" value={org.plan_name} />
                <Row label="Subscription status" value={detail.data!.subscription?.status ?? 'none'} />
                <Row label="Renews" value={formatDateTime(detail.data!.subscription?.current_period_end)} />
                <Row label="Owner last sign-in" value={formatDateTime(org.owner_last_login)} />
                <Row label="Members" value={String(detail.data!.members.length)} />
                <Row label="Agents" value={String(detail.data!.agents.length)} />
              </CardBody>
            </Card>

            <Card className="border-danger/30">
              <CardHeader
                title="Deletion"
                description="Suspension keeps the workspace frozen; deletion removes its data after a recovery period."
              />
              <CardBody className="space-y-3">
                {org.deletion_status === 'pending' ? (
                  <>
                    <div className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger">
                      Permanent deletion scheduled for {formatDateTime(org.deletion_purge_after)}. The workspace is frozen until
                      then.
                    </div>
                    <div className="flex gap-2">
                      <Button variant="outline" onClick={() => deletion.mutate(`/admin/organizations/${orgId}/deletion/cancel`)} loading={deletion.isPending}>
                        Cancel deletion
                      </Button>
                    </div>
                    <div className="space-y-2 rounded-lg border border-line bg-elevated/40 p-3">
                      <p className="text-[11.5px] text-muted">
                        Permanent deletion removes agents, conversations, messages, documents, stored files, integrations and
                        queued jobs. User accounts are kept.
                      </p>
                      <Field label="Type DELETE to confirm">
                        <Input value={purgeConfirm} onChange={(event) => setPurgeConfirm(event.target.value)} placeholder="DELETE" />
                      </Field>
                      <Button
                        variant="danger"
                        disabled={purgeConfirm !== 'DELETE'}
                        loading={purge.isPending}
                        onClick={() => purge.mutate()}
                      >
                        Delete permanently
                      </Button>
                    </div>
                  </>
                ) : org.deletion_status === 'failed' ? (
                  <div className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger">
                    A previous deletion attempt failed. Review the deletion log and retry.
                  </div>
                ) : (
                  <div className="space-y-2">
                    <Field label="Recovery period (days)">
                      <Input
                        type="number"
                        min={1}
                        max={90}
                        value={recoveryDays}
                        onChange={(event) => setRecoveryDays(event.target.value)}
                      />
                    </Field>
                    <Field label="Reason">
                      <Input value={deletionReason} onChange={(event) => setDeletionReason(event.target.value)} placeholder="Optional internal note" />
                    </Field>
                    <Button variant="danger" icon={<AlertTriangle className="h-4 w-4" />} loading={requestDeletion.isPending} onClick={() => requestDeletion.mutate()}>
                      Schedule deletion
                    </Button>
                  </div>
                )}
              </CardBody>
            </Card>
          </div>
        </div>
      ) : null}

      {section === 'members' ? (
        <Card>
          <CardHeader title="Members" description="Roles and account status. Suspension is managed from the Users tab." />
          <CardBody className="p-0">
            <Table>
              <thead>
                <tr>
                  <Th>Member</Th>
                  <Th>Role</Th>
                  <Th>Status</Th>
                  <Th>Last sign-in</Th>
                </tr>
              </thead>
              <tbody>
                {detail.data!.members.map((member) => (
                  <tr key={member.id}>
                    <Td>
                      <p className="text-[13px] text-fg">{member.name}</p>
                      <p className="text-[11px] text-muted">{member.email}</p>
                    </Td>
                    <Td className="capitalize text-muted">{String(member.role).replace('_', ' ')}</Td>
                    <Td>
                      <Badge tone={statusTone(member.status)}>{member.status}</Badge>
                      {member.user_status !== 'active' ? <Badge tone="danger">account {member.user_status}</Badge> : null}
                    </Td>
                    <Td className="text-muted">{formatDateTime(member.last_login_at)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </CardBody>
        </Card>
      ) : null}

      {section === 'agents' ? (
        <Card>
          <CardHeader
            title="Agents"
            description="Pause, resume or disable individual agents. Agent credentials are never shown."
            action={<Link to={`/app/admin/agents?orgId=${orgId}`}><Button size="sm" variant="outline" icon={<Bot className="h-3.5 w-3.5" />}>Manage agents</Button></Link>}
          />
          <CardBody className="p-0">
            {detail.data!.agents.length === 0 ? (
              <EmptyState title="No agents" description="This workspace has not created any agents yet." />
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>Agent</Th>
                    <Th>Model</Th>
                    <Th>Status</Th>
                    <Th>Activity</Th>
                    <Th>Errors</Th>
                  </tr>
                </thead>
                <tbody>
                  {detail.data!.agents.map((agent) => (
                    <tr key={agent.id}>
                      <Td>
                        <p className="text-[13px] text-fg">{agent.name}</p>
                        <p className="font-mono text-[10.5px] text-muted">{agent.id.slice(0, 8)}</p>
                      </Td>
                      <Td className="text-muted">
                        {agent.provider_name ?? '—'}
                        <span className="block text-[11px]">{agent.ai_model ?? '—'}</span>
                      </Td>
                      <Td>
                        <Badge tone={statusTone(agent.status)}>{agent.status}</Badge>
                        {agent.platform_disabled_at ? <Badge tone="danger">disabled</Badge> : null}
                      </Td>
                      <Td className="text-muted text-[11.5px]">
                        {agent.conversations} chats · {agent.tool_calls} tool calls
                        <span className="block">{timeAgo(agent.last_activity_at)}</span>
                      </Td>
                      <Td className="text-[11.5px] text-muted">{agent.tool_errors ? `${agent.tool_errors} failed` : '—'}</Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </CardBody>
        </Card>
      ) : null}

      {section === 'integrations' ? (
        <div className="space-y-4">
          <Card>
            <CardHeader title="Connected integrations" description="Connection status only. Stored credentials are encrypted and never revealed." />
            <CardBody className="p-0">
              {detail.data!.integrations.length === 0 ? (
                <EmptyState title="No integrations" description="No external accounts are connected for this workspace." icon={<Plug className="h-5 w-5" />} />
              ) : (
                <Table>
                  <thead>
                    <tr>
                      <Th>Integration</Th>
                      <Th>Connection</Th>
                      <Th>Status</Th>
                      <Th>Verified</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.data!.integrations.map((row) => (
                      <tr key={row.id}>
                        <Td className="text-[13px] text-fg">{row.integration_name ?? row.integration_id}</Td>
                        <Td className="text-[11.5px] text-muted">{row.name}</Td>
                        <Td>
                          <Badge tone={statusTone(row.status)}>{row.status}</Badge>
                          {row.last_error ? <span className="ml-2 text-[11px] text-danger">{String(row.last_error).slice(0, 60)}</span> : null}
                        </Td>
                        <Td className="text-[11.5px] text-muted">{formatDateTime(row.last_verified_at)}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              )}
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Channels" description="Deployments that deliver conversations to this workspace's agents." />
            <CardBody className="p-0">
              {detail.data!.deployments.length === 0 ? (
                <EmptyState title="No channels" description="No Telegram bots, widgets or shareable links are active." />
              ) : (
                <ul className="divide-y divide-line/60">
                  {detail.data!.deployments.map((row) => (
                    <li key={row.id} className="flex items-center gap-2 px-5 py-2.5 text-[12px]">
                      <span className="capitalize text-fg">{row.channel}</span>
                      <span className="text-muted">· {row.agent_name}</span>
                      <Badge tone={statusTone(row.status)}>{row.status}</Badge>
                      <span className="ml-auto text-[11px] text-muted">{timeAgo(row.last_activity_at)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </CardBody>
          </Card>
        </div>
      ) : null}

      {section === 'usage' ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader title="This month" description="Read directly from metered usage records." />
            <CardBody className="space-y-3">
              <Quota label="Input tokens" value={usage.tokensIn} limit={quotaTokenLimit} />
              <Quota label="Output tokens" value={usage.tokensOut} limit={null} />
              <Quota label="Tool executions" value={usage.toolExecutions} limit={org.quotas?.monthlyToolLimit ?? org.monthly_tool_limit} />
              <Quota label="Embedding tokens" value={usage.embeddingTokens} limit={null} />
              <Quota label="Voice characters" value={usage.voiceChars} limit={org.monthly_voice_chars} />
              <div className="flex items-center justify-between border-t border-line pt-2 text-[12.5px]">
                <span className="text-muted">Storage used</span>
                <span className="text-fg">
                  {formatBytes(usage.storageBytes)}
                  {org.quotas?.storageMb || org.storage_mb ? ` / ${formatBytes((org.quotas?.storageMb ?? org.storage_mb) * 1024 * 1024)}` : ''}
                </span>
              </div>
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Tool health" description="Executions recorded this month." />
            <CardBody className="space-y-2 text-[12.5px]">
              <Row label="Executions" value={formatNumber(usage.toolStats.total)} />
              <Row label="Failures" value={formatNumber(usage.toolStats.failed)} />
              <Row label="Average duration" value={usage.toolStats.avg_ms ? `${usage.toolStats.avg_ms} ms` : '—'} />
              <p className="pt-2 text-[11.5px] text-muted">
                Messages use metered tokens; API request volume is tracked per API key. Quotas are enforced by the plan and the
                organization overrides above.
              </p>
            </CardBody>
          </Card>
        </div>
      ) : null}

      {section === 'activity' ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader title="Audit history" description="Most recent workspace and platform actions." />
            <CardBody className="p-0">
              {detail.data!.activity.length === 0 ? (
                <EmptyState title="No activity" description="No audit events recorded for this workspace." />
              ) : (
                <ul className="max-h-[520px] divide-y divide-line/60 overflow-auto">
                  {detail.data!.activity.map((entry) => (
                    <li key={entry.id} className="flex flex-wrap items-center gap-2 px-5 py-2.5">
                      <Badge tone="neutral" className="font-mono text-[10px]">
                        {entry.action}
                      </Badge>
                      <span className="text-[12px] text-fg">{entry.actor_name ?? entry.actor_email ?? 'System'}</span>
                      {entry.resource_type ? <span className="text-[11px] text-muted">· {entry.resource_type}</span> : null}
                      <span className="ml-auto font-mono text-[10.5px] text-muted/70">{formatDateTime(entry.created_at)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Agent execution log" description="Recent tool calls with outcomes." />
            <CardBody className="p-0">
              {detail.data!.executions.length === 0 ? (
                <EmptyState title="No executions" description="No tool calls have run for this workspace." icon={<Wrench className="h-5 w-5" />} />
              ) : (
                <ul className="max-h-[520px] divide-y divide-line/60 overflow-auto">
                  {detail.data!.executions.map((entry) => (
                    <li key={entry.id} className="px-5 py-2.5">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[11.5px] text-fg">{entry.tool_key}</span>
                        <Badge tone={entry.status === 'success' ? 'success' : entry.status === 'error' ? 'danger' : 'neutral'}>
                          {entry.status}
                        </Badge>
                        <span className="ml-auto text-[10.5px] text-muted/70">{formatDateTime(entry.created_at)}</span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-muted">
                        {entry.agent_name ?? 'Unknown agent'} · {entry.duration_ms ?? 0} ms
                        {entry.error ? ` · ${String(entry.error).slice(0, 120)}` : ''}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </CardBody>
          </Card>
        </div>
      ) : null}
    </div>
  );
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-line/60 pb-1.5 last:border-0 last:pb-0">
      <span className="text-muted">{label}</span>
      <span className="text-right text-fg">{value ?? '—'}</span>
    </div>
  );
}

function Quota({ label, value, limit }: { label: string; value: number; limit: number | null | undefined }) {
  return (
    <div>
      <div className="flex items-center justify-between text-[12.5px]">
        <span className="text-muted">{label}</span>
        <span className={cn('text-fg', limit && value > limit ? 'text-danger' : '')}>
          {formatNumber(value)}
          {limit ? ` / ${formatNumber(Number(limit))}` : ''}
        </span>
      </div>
      {limit ? (
        <div className="mt-1">
          <ProgressBar value={value} max={Number(limit)} tone={value > Number(limit) ? 'warning' : 'primary'} />
        </div>
      ) : null}
    </div>
  );
}

