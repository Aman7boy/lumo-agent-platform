import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowRight,
  Bot,
  CheckCircle2,
  Database,
  FolderOpen,
  MessagesSquare,
  Plug,
  Plus,
  ShieldAlert,
  Sparkles,
  Users,
  Workflow,
  Wrench,
  Zap,
} from 'lucide-react';
import { api, formatNumber, timeAgo } from '../lib/api';
import { useAuth } from '../lib/auth';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  ErrorState,
  LoadingBlock,
  PageHeader,
  ProgressBar,
  StatCard,
  cn,
  statusTone,
} from '../components/ui';

interface Overview {
  plan: { id: string; name: string; agentLimit: number | null; memberLimit: number | null; monthlyTokenLimit: number | null; monthlyToolLimit: number | null; storageMb: number | null };
  usage: { tokensTotal: number; toolExecutions: number; voiceChars: number; storageBytes: number };
  totals: Record<string, any>;
  series: { day: string; tokens: number; conversations: number; toolExecutions: number }[];
  recentActivity: { id: string; action: string; resource_type: string | null; metadata: any; created_at: string; actor_name: string | null }[];
  topAgents: { id: string; name: string; status: string; avatar_color: string; conversations: number; last_active: string | null }[];
  channels: { channel: string; count: number }[];
  limits: { agents: number | null; members: number | null };
}

function SeriesChart({ series, metric, color = 'var(--color-primary)' }: { series: Overview['series']; metric: 'tokens' | 'conversations' | 'toolExecutions'; color?: string }) {
  const values = series.map((point) => Number(point[metric] ?? 0));
  const max = Math.max(...values, 1);
  const width = 560;
  const height = 130;
  const step = values.length > 1 ? width / (values.length - 1) : width;
  const points = values.map((value, index) => [index * step, height - (value / max) * (height - 12) - 6] as const);
  const line = points.map(([x, y], index) => `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `${line} L${width},${height} L0,${height} Z`;
  const total = values.reduce((sum, value) => sum + value, 0);

  return (
    <div>
      <div className="flex items-baseline justify-between">
        <p className="text-[13px] font-medium capitalize text-fg">{metric === 'toolExecutions' ? 'Tool executions' : metric}</p>
        <p className="font-mono text-[12px] text-muted">
          {formatNumber(total)} <span className="text-muted/60">/ 14d</span>
        </p>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} className="mt-3 h-[130px] w-full" preserveAspectRatio="none" role="img" aria-label={`${metric} over the last 14 days`}>
        <defs>
          <linearGradient id={`fill-${metric}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.22" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75].map((ratio) => (
          <line key={ratio} x1="0" y1={height * ratio} x2={width} y2={height * ratio} stroke="var(--color-line)" strokeWidth="1" strokeDasharray="3 4" />
        ))}
        <path d={area} fill={`url(#fill-${metric})`} />
        <path d={line} fill="none" stroke={color} strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />
        {points.map(([x, y], index) => (
          <circle key={index} cx={x} cy={y} r="2" fill={color}>
            <title>{`${new Date(series[index]!.day).toLocaleDateString()} · ${values[index]}`}</title>
          </circle>
        ))}
      </svg>
      <div className="mt-1 flex justify-between font-mono text-[10px] text-muted/60">
        <span>{series[0] ? new Date(series[0].day).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : ''}</span>
        <span>today</span>
      </div>
    </div>
  );
}

const ACTIVITY_LABELS: Record<string, string> = {
  'agent.created': 'created agent',
  'agent.updated': 'updated agent',
  'agent.active': 'activated agent',
  'agent.paused': 'paused agent',
  'agent.deleted': 'deleted agent',
  'agent.duplicated': 'duplicated agent',
  'provider.created': 'added AI provider',
  'provider.updated': 'updated AI provider',
  'tool.created': 'created a tool',
  'tool.executed': 'ran a tool',
  'knowledge.created': 'added knowledge source',
  'knowledge.reindexed': 'reindexed knowledge',
  'member.invited': 'invited a member',
  'member.joined': 'joined the workspace',
  'workflow.created': 'created an automation',
  'deployment.created': 'created a deployment',
  'apikey.created': 'created an API key',
  'billing.plan_changed': 'changed the plan',
};

export default function OverviewPage() {
  const { me, can } = useAuth();
  const { data, isLoading, error, refetch } = useQuery<Overview>({
    queryKey: ['overview'],
    queryFn: () => api('/dashboard/overview'),
  });

  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;

  const totals = data?.totals ?? {};
  const limits = data?.plan ?? null;
  const usage = data?.usage;
  const hasAgents = Number(totals.agents_total ?? 0) > 0;

  const checklist = data
    ? [
        { label: 'Create your first agent', done: Number(totals.agents_total ?? 0) > 0, to: '/app/agents/new' },
        { label: 'Connect an AI provider key', done: Number(totals.providers_total ?? 0) > 0, to: '/app/providers' },
        { label: 'Add a knowledge source', done: Number(totals.knowledge_sources ?? 0) > 0, to: '/app/knowledge' },
        { label: 'Deploy a channel', done: Number(totals.conversations_total ?? 0) > 0, to: '/app/deployments' },
      ]
    : [];
  const remaining = checklist.filter((item) => !item.done).length;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={me?.currentOrg?.name}
        title={`Welcome back${me?.user?.name ? `, ${me.user.name.split(' ')[0]}` : ''}`}
        description="Live metrics from this workspace: agents, conversations, tool calls and token usage."
        actions={
          <>
            <Link to="/app/usage">
              <Button variant="outline" size="md" icon={<Zap className="h-3.5 w-3.5" />}>
                Usage
              </Button>
            </Link>
            {can('agent.write') ? (
              <Link to="/app/agents/new">
                <Button variant="primary" size="md" icon={<Plus className="h-3.5 w-3.5" />}>
                  New agent
                </Button>
              </Link>
            ) : null}
          </>
        }
      />

      {isLoading || !data ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, index) => (
            <Card key={index}>
              <CardBody>
                <LoadingBlock lines={2} />
              </CardBody>
            </Card>
          ))}
        </div>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard
              label="Agents"
              value={totals.agents_total}
              icon={<Bot className="h-4 w-4" />}
              hint={`${totals.agents_active} active · ${limits?.agentLimit === null ? 'unlimited' : `limit ${limits?.agentLimit}`}`}
            />
            <StatCard
              label="Conversations"
              value={formatNumber(totals.conversations_total)}
              icon={<MessagesSquare className="h-4 w-4" />}
              hint={`${formatNumber(totals.conversations_week)} in the last 7 days`}
            />
            <StatCard
              label="Tool executions"
              value={formatNumber(totals.tools_total)}
              icon={<Wrench className="h-4 w-4" />}
              hint={`${totals.tools_success} succeeded · ${totals.pending_approvals} awaiting approval`}
            />
            <StatCard
              label="Tokens this month"
              value={formatNumber(usage?.tokensTotal)}
              icon={<Sparkles className="h-4 w-4" />}
              hint={
                limits?.monthlyTokenLimit
                  ? `${Math.round(((usage?.tokensTotal ?? 0) / limits.monthlyTokenLimit) * 100)}% of ${formatNumber(limits.monthlyTokenLimit)}`
                  : 'No monthly token limit'
              }
            />
          </div>

          {Number(totals.pending_approvals) > 0 ? (
            <Link
              to="/app/tools"
              className="flex items-center gap-3 rounded-xl border border-warning/30 bg-warning/[0.05] px-4 py-3 transition-colors hover:bg-warning/10"
            >
              <ShieldAlert className="h-4 w-4 text-warning" />
              <p className="flex-1 text-[13px] text-fg">
                {totals.pending_approvals} tool action{totals.pending_approvals === 1 ? '' : 's'} await human approval.
              </p>
              <ArrowRight className="h-4 w-4 text-warning" />
            </Link>
          ) : null}

          <div className="grid gap-4 lg:grid-cols-[1.55fr_1fr]">
            <Card>
              <CardHeader
                title="Platform activity"
                description="Usage recorded from real conversations, tool calls and messages."
                action={<Badge tone="neutral">{data.plan.name} plan</Badge>}
              />
              <CardBody className="grid gap-6 sm:grid-cols-2">
                <SeriesChart series={data.series} metric="tokens" />
                <SeriesChart series={data.series} metric="conversations" color="var(--color-primary-soft)" />
                <SeriesChart series={data.series} metric="toolExecutions" color="#9CA3AF" />
                <div className="space-y-3">
                  <p className="text-[13px] font-medium text-fg">Channels</p>
                  {data.channels.length ? (
                    data.channels.map((channel) => {
                      const max = Math.max(...data.channels.map((item) => item.count), 1);
                      return (
                        <div key={channel.channel}>
                          <div className="flex items-center justify-between text-[11.5px]">
                            <span className="capitalize text-muted">{channel.channel}</span>
                            <span className="font-mono text-fg">{channel.count}</span>
                          </div>
                          <div className="mt-1">
                            <ProgressBar value={channel.count} max={max} />
                          </div>
                        </div>
                      );
                    })
                  ) : (
                    <p className="text-[12px] text-muted">No conversations yet.</p>
                  )}
                  <div className="mt-4 space-y-2 border-t border-line pt-3 text-[12px]">
                    <div className="flex items-center justify-between">
                      <span className="text-muted">Tool limit</span>
                      <span className="font-mono text-fg">
                        {formatNumber(usage?.toolExecutions)} / {limits?.monthlyToolLimit === null ? '∞' : formatNumber(limits?.monthlyToolLimit)}
                      </span>
                    </div>
                    <ProgressBar value={usage?.toolExecutions ?? 0} max={limits?.monthlyToolLimit ?? null} />
                    <div className="flex items-center justify-between pt-1">
                      <span className="text-muted">Members</span>
                      <span className="font-mono text-fg">
                        {totals.members} / {limits?.memberLimit === null ? '∞' : limits?.memberLimit}
                      </span>
                    </div>
                    <ProgressBar value={Number(totals.members ?? 0)} max={limits?.memberLimit ?? null} />
                  </div>
                </div>
              </CardBody>
            </Card>

            <div className="space-y-4">
              <Card>
                <CardHeader
                  title="Top agents"
                  action={
                    <Link to="/app/agents" className="text-[12px] text-primary hover:underline">
                      View all
                    </Link>
                  }
                />
                <CardBody className="space-y-1 p-2">
                  {data.topAgents.length ? (
                    data.topAgents.map((agent) => (
                      <Link
                        key={agent.id}
                        to={`/app/agents/${agent.id}`}
                        className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 transition-colors hover:bg-elevated"
                      >
                        <span
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border text-[10px] font-semibold"
                          style={{
                            borderColor: `${agent.avatar_color}55`,
                            background: `${agent.avatar_color}18`,
                            color: agent.avatar_color,
                          }}
                        >
                          {agent.name.slice(0, 2).toUpperCase()}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-medium text-fg">{agent.name}</span>
                          <span className="block text-[11px] text-muted">{timeAgo(agent.last_active)}</span>
                        </span>
                        <span className="font-mono text-[11px] text-muted">{agent.conversations}</span>
                      </Link>
                    ))
                  ) : (
                    <p className="px-3 py-6 text-center text-[12px] text-muted">No agents yet.</p>
                  )}
                </CardBody>
              </Card>

              {remaining > 0 ? (
                <Card>
                  <CardHeader title="Workspace setup" description={`${checklist.length - remaining} of ${checklist.length} steps complete`} />
                  <CardBody className="space-y-1">
                    {checklist.map((item) => (
                      <Link
                        key={item.label}
                        to={item.to}
                        className="flex items-center gap-2.5 rounded-md px-1.5 py-1.5 text-[12.5px] transition-colors hover:bg-elevated"
                      >
                        {item.done ? (
                          <CheckCircle2 className="h-3.5 w-3.5 text-primary" />
                        ) : (
                          <span className="h-3.5 w-3.5 rounded-full border border-line" />
                        )}
                        <span className={cn('flex-1', item.done ? 'text-muted line-through' : 'text-fg')}>{item.label}</span>
                        {!item.done ? <ArrowRight className="h-3 w-3 text-muted" /> : null}
                      </Link>
                    ))}
                  </CardBody>
                </Card>
              ) : null}
            </div>
          </div>

          {!hasAgents ? (
            <Card>
              <EmptyState
                icon={<Bot className="h-5 w-5" />}
                title="Your workspace has no agents yet"
                description="Start from a template or build from scratch. You choose the provider, model, tools and knowledge."
                action={
                  <Link to="/app/agents/new">
                    <Button variant="primary" icon={<Plus className="h-4 w-4" />}>
                      Create your first agent
                    </Button>
                  </Link>
                }
              />
            </Card>
          ) : null}

          <Card>
            <CardHeader
              title="Recent activity"
              description="Audit trail for this workspace. Every entry is written by the API."
              action={
                <Link to="/app/settings" className="text-[12px] text-primary hover:underline">
                  Audit log
                </Link>
              }
            />
            <CardBody className="p-0">
              {data.recentActivity.length ? (
                <ul className="divide-y divide-line/60">
                  {data.recentActivity.map((entry) => (
                    <li key={entry.id} className="flex items-center gap-3 px-5 py-2.5">
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary/60" />
                      <p className="flex-1 text-[12.5px] text-muted">
                        <span className="text-fg">{entry.actor_name ?? 'System'}</span>{' '}
                        {ACTIVITY_LABELS[entry.action] ?? entry.action.replace(/[._]/g, ' ')}
                        {entry.metadata?.name ? <span className="text-fg/80"> · {String(entry.metadata.name)}</span> : null}
                      </p>
                      <span className="shrink-0 font-mono text-[10.5px] text-muted/70">{timeAgo(entry.created_at)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="px-5 py-8 text-center text-[12px] text-muted">No activity recorded yet.</p>
              )}
            </CardBody>
          </Card>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[
              { to: '/app/knowledge', icon: <FolderOpen className="h-4 w-4" />, label: 'Knowledge sources', value: totals.knowledge_sources, hint: `${totals.knowledge_errors} with errors` },
              { to: '/app/integrations', icon: <Plug className="h-4 w-4" />, label: 'Integrations', value: totals.integrations_connected, hint: `${totals.integrations_error} failing` },
              { to: '/app/automations', icon: <Workflow className="h-4 w-4" />, label: 'Active automations', value: totals.workflows_active, hint: `${totals.workflow_failures} failed runs` },
              { to: '/app/team', icon: <Users className="h-4 w-4" />, label: 'Members', value: totals.members, hint: `${data.plan.memberLimit === null ? 'unlimited' : `limit ${data.plan.memberLimit}`}` },
            ].map((item) => (
              <Link key={item.label} to={item.to}>
                <Card className="transition-colors hover:border-primary/30">
                  <CardBody className="flex items-center gap-3">
                    <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-elevated text-primary">
                      {item.icon}
                    </span>
                    <div className="min-w-0">
                      <p className="text-[15px] font-semibold text-fg">{item.value ?? 0}</p>
                      <p className="truncate text-[11.5px] text-muted">
                        {item.label} · {item.hint}
                      </p>
                    </div>
                  </CardBody>
                </Card>
              </Link>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
