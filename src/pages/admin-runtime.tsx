import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, AlertTriangle, Building2, KeyRound, RefreshCw, ShieldCheck } from 'lucide-react';
import { api, formatDateTime, formatNumber, timeAgo } from '../lib/api';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingBlock,
  PageHeader,
  StatCard,
  Table,
  Td,
  Th,
  statusTone,
  useToast,
} from '../components/ui';
import { AdminTabs } from '../components/layout';

interface RuntimeSummary {
  active_tenants: number;
  applications: number;
  active_applications: number;
  suspended_applications: number;
  revoked_applications: number;
  agent_assignments: number;
  active_credentials: number;
  total_requests: number;
  requests_24h: number;
  requests_7d: number;
  failed_requests: number;
  auth_failures: number;
  rate_limit_events: number;
  token_exchanges: number;
  apps_connected_24h: number;
  last_request_at: string | null;
  input_tokens_month: number;
  output_tokens_month: number;
  estimated_cost_month: number;
  tool_executions_month: number;
  file_processing_month: number;
  average_latency_ms: number;
}

interface RuntimeApplication {
  id: string;
  org_id: string;
  organization_name: string;
  organization_status: string;
  name: string;
  domain: string;
  environment: string;
  status: string;
  status_reason: string | null;
  allowed_capabilities: string[];
  active_credentials: number;
  agents: { id: string; name: string; status: string }[];
  request_count: number;
  requests_24h: number;
  failed_requests: number;
  auth_failures: number;
  rate_limit_events: number;
  last_request_at: string | null;
  tokens_month: number;
  cost_month: number;
  created_at: string;
  revoked_at: string | null;
  created_by_email: string | null;
}

interface CredentialHistoryRow {
  id: string;
  application_id: string;
  application_name: string;
  organization_name: string;
  client_id: string;
  secret_prefix: string;
  label: string | null;
  status: string;
  action: string;
  revoked_at: string | null;
  revoked_reason: string | null;
  created_at: string;
}

interface FailedRequestRow {
  id: string;
  request_id: string | null;
  method: string;
  path: string;
  status_code: number;
  error_code: string | null;
  duration_ms: number | null;
  created_at: string;
  application_name: string | null;
  organization_name: string | null;
}

interface ProviderModelRow {
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  tool_executions: number;
  file_processing: number;
  estimated_cost_usd: number;
}

interface RuntimeOverview {
  summary: RuntimeSummary;
  applications: RuntimeApplication[];
  credentialHistory: CredentialHistoryRow[];
  recentFailed: FailedRequestRow[];
  daily: { day: string; requests: number; failed: number; auth_failures: number; rate_limit_events: number }[];
  byProviderModel: ProviderModelRow[];
}

function appTone(status: string) {
  if (status === 'active') return 'success' as const;
  if (status === 'suspended') return 'warning' as const;
  if (status === 'revoked') return 'danger' as const;
  return statusTone(status);
}

export default function AdminRuntimePage() {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [revokeTarget, setRevokeTarget] = useState<RuntimeApplication | null>(null);

  const runtime = useQuery<RuntimeOverview>({
    queryKey: ['admin', 'runtime'],
    queryFn: () => api('/admin/runtime'),
    refetchInterval: 30_000,
  });

  const revokeMutation = useMutation({
    mutationFn: (app: RuntimeApplication) =>
      api(`/admin/runtime/applications/${app.id}/revoke`, {
        method: 'POST',
        body: { reason: 'Revoked by platform owner in runtime console' },
      }),
    onSuccess: () => {
      setRevokeTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['admin', 'runtime'] });
      void queryClient.invalidateQueries({ queryKey: ['applications'] });
      push({ tone: 'success', title: 'Application access revoked', description: 'The tenant and its agents were not deleted.' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not revoke application', description: (error as Error).message }),
  });

  if (runtime.isLoading) {
    return (
      <div className="space-y-4">
        <PageHeader eyebrow="Platform administration" title="Centralized runtime" description="Loading runtime data…" />
        <Card><CardBody><LoadingBlock lines={6} /></CardBody></Card>
      </div>
    );
  }
  if (runtime.error) return <ErrorState error={runtime.error} onRetry={() => void runtime.refetch()} />;

  const data = runtime.data!;
  const s = data.summary;
  const suspended = data.applications.filter((app) => app.status !== 'active');

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Platform administration"
        title="Centralized runtime management"
        description="Every independently hosted client application, its assigned agents, API connectivity, usage, failures and credential history."
        actions={
          <Button size="sm" variant="secondary" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => void runtime.refetch()}>
            Refresh
          </Button>
        }
      />

      <AdminTabs active="runtime" />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label="Active tenants"
          value={formatNumber(s.active_tenants)}
          hint={`${formatNumber(s.applications)} registered apps · ${formatNumber(s.agent_assignments)} agent assignments`}
          icon={<Building2 className="h-4 w-4" />}
        />
        <StatCard
          label="API request volume"
          value={formatNumber(s.total_requests)}
          hint={`${formatNumber(s.requests_24h)} in 24h · ${formatNumber(s.requests_7d)} in 7d · ${formatNumber(s.token_exchanges)} token exchanges`}
          icon={<Activity className="h-4 w-4" />}
        />
        <StatCard
          label="AI usage this month"
          value={`$${Number(s.estimated_cost_month ?? 0).toFixed(4)}`}
          hint={`${formatNumber(Number(s.input_tokens_month ?? 0) + Number(s.output_tokens_month ?? 0))} tokens · ${formatNumber(s.tool_executions_month)} tools · ${formatNumber(s.file_processing_month)} files`}
          icon={<ShieldCheck className="h-4 w-4" />}
        />
        <StatCard
          label="Failed requests"
          value={formatNumber(s.failed_requests)}
          hint={`${formatNumber(s.auth_failures)} auth failures · ${formatNumber(s.rate_limit_events)} rate limits · avg ${Number(s.average_latency_ms ?? 0)} ms`}
          icon={<AlertTriangle className="h-4 w-4" />}
        />
      </div>

      <Card>
        <CardHeader
          title="Registered client applications"
          description="Revoking an application invalidates every credential and live access token immediately. The tenant, its agents, memory and integrations stay intact."
          action={<Badge tone="neutral">{data.applications.length} apps</Badge>}
        />
        <CardBody className="p-0">
          {data.applications.length === 0 ? (
            <EmptyState title="No client applications" description="Client apps registered by tenants appear here." />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Application</Th>
                  <Th>Tenant</Th>
                  <Th>Domain / env</Th>
                  <Th>Assigned agents</Th>
                  <Th>Status</Th>
                  <Th>Connectivity</Th>
                  <Th>Usage this month</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {data.applications.map((app) => (
                  <tr key={app.id} className="align-top">
                    <Td>
                      <p className="font-medium text-fg">{app.name}</p>
                      <p className="font-mono text-[10.5px] text-muted">{app.id.slice(0, 8)} · {app.active_credentials} active cred.</p>
                    </Td>
                    <Td className="text-muted">
                      {app.organization_name}
                      {app.organization_status !== 'active' ? <Badge tone="warning" className="ml-1.5">{app.organization_status}</Badge> : null}
                    </Td>
                    <Td className="text-muted">
                      <span className="font-mono text-[11px] text-fg">{app.domain}</span>
                      <span className="block text-[10.5px]">{app.environment}</span>
                    </Td>
                    <Td className="max-w-[220px] text-muted">
                      {app.agents.length ? app.agents.map((agent) => agent.name).join(', ') : 'None'}
                    </Td>
                    <Td>
                      <Badge tone={appTone(app.status)}>{app.status}</Badge>
                      {app.status_reason ? <p className="mt-1 max-w-[180px] truncate text-[10.5px] text-muted" title={app.status_reason}>{app.status_reason}</p> : null}
                    </Td>
                    <Td className="text-[11.5px] text-muted">
                      {formatNumber(app.request_count)} total · {formatNumber(app.requests_24h)} in 24h
                      <span className="block">{app.failed_requests} failed · {app.auth_failures} auth · {app.rate_limit_events} limits</span>
                      <span className="block">{app.last_request_at ? `last ${timeAgo(app.last_request_at)}` : 'no requests yet'}</span>
                    </Td>
                    <Td className="text-[11.5px] text-muted">
                      {formatNumber(app.tokens_month)} tokens
                      <span className="block">${Number(app.cost_month ?? 0).toFixed(4)} est.</span>
                    </Td>
                    <Td>
                      {app.status !== 'revoked' ? (
                        <div className="flex justify-end">
                          <Button size="sm" variant="danger" onClick={() => setRevokeTarget(app)}>
                            Revoke
                          </Button>
                        </div>
                      ) : (
                        <span className="block text-right text-[10.5px] text-muted">revoked</span>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </CardBody>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader
            title="Suspended and revoked applications"
            description="Access is blocked without deleting the tenant or agent."
            action={<Badge tone={suspended.length ? 'warning' : 'neutral'}>{suspended.length}</Badge>}
          />
          <CardBody className={suspended.length ? 'p-0' : ''}>
            {suspended.length === 0 ? (
              <p className="text-[12px] text-muted">No suspended or revoked applications.</p>
            ) : (
              <Table>
                <thead><tr><Th>Application</Th><Th>Tenant</Th><Th>Status</Th><Th>Reason</Th></tr></thead>
                <tbody>
                  {suspended.map((app) => (
                    <tr key={app.id}>
                      <Td className="font-medium">{app.name}</Td>
                      <Td className="text-muted">{app.organization_name}</Td>
                      <Td><Badge tone={appTone(app.status)}>{app.status}</Badge></Td>
                      <Td className="max-w-[220px] truncate text-muted">{app.status_reason ?? '—'}</Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="AI usage by provider and model" description="This month, estimated from recorded token counts." />
          <CardBody className={data.byProviderModel.length ? 'p-0' : ''}>
            {data.byProviderModel.length === 0 ? (
              <p className="text-[12px] text-muted">No runtime AI usage recorded yet.</p>
            ) : (
              <Table>
                <thead><tr><Th>Provider / model</Th><Th>Input</Th><Th>Output</Th><Th>Tools</Th><Th>Files</Th><Th>Est. cost</Th></tr></thead>
                <tbody>
                  {data.byProviderModel.map((row) => (
                    <tr key={`${row.provider}:${row.model}`}>
                      <Td>
                        <span className="font-medium">{row.provider}</span>
                        <span className="block font-mono text-[10.5px] text-muted">{row.model}</span>
                      </Td>
                      <Td className="font-mono text-muted">{formatNumber(Number(row.input_tokens))}</Td>
                      <Td className="font-mono text-muted">{formatNumber(Number(row.output_tokens))}</Td>
                      <Td className="font-mono text-muted">{formatNumber(Number(row.tool_executions))}</Td>
                      <Td className="font-mono text-muted">{formatNumber(Number(row.file_processing))}</Td>
                      <Td className="font-mono">${Number(row.estimated_cost_usd).toFixed(4)}</Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </CardBody>
        </Card>
      </div>

      <Card>
        <CardHeader
          title="Recent failed requests, authentication failures and rate limits"
          description="Every /api/v2 request is recorded with status, latency and the application that made it."
          action={<Badge tone={data.recentFailed.length ? 'danger' : 'neutral'}>{data.recentFailed.length}</Badge>}
        />
        <CardBody className="p-0">
          {data.recentFailed.length === 0 ? (
            <EmptyState title="No failed runtime requests" description="Authentication failures and rate-limit events will appear here." />
          ) : (
            <Table>
              <thead><tr><Th>When</Th><Th>Application</Th><Th>Request</Th><Th>Status</Th><Th>Reason</Th><Th>Latency</Th></tr></thead>
              <tbody>
                {data.recentFailed.map((row) => (
                  <tr key={row.id}>
                    <Td className="whitespace-nowrap text-muted">{formatDateTime(row.created_at)}</Td>
                    <Td className="text-muted">
                      {row.application_name ?? 'Unknown application'}
                      {row.organization_name ? <span className="block text-[10.5px]">{row.organization_name}</span> : null}
                    </Td>
                    <Td className="font-mono text-[11px] text-muted">{row.method} {row.path}</Td>
                    <Td>
                      <Badge tone={row.status_code === 429 ? 'warning' : row.status_code === 401 || row.status_code === 403 ? 'danger' : 'neutral'}>
                        {row.status_code}
                      </Badge>
                    </Td>
                    <Td className="font-mono text-[11px] text-muted">{row.error_code ?? '—'}</Td>
                    <Td className="font-mono text-[11px] text-muted">{row.duration_ms != null ? `${row.duration_ms} ms` : '—'}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="Credential creation, rotation and revocation history"
          description="Secrets are hashed and never shown. This is the lifecycle record for every application credential."
          action={<KeyRound className="h-4 w-4 text-muted" />}
        />
        <CardBody className="p-0">
          {data.credentialHistory.length === 0 ? (
            <EmptyState title="No credentials yet" description="Credentials appear here when a tenant creates an application or rotates its key." />
          ) : (
            <Table>
              <thead><tr><Th>When</Th><Th>Application</Th><Th>Tenant</Th><Th>Client ID</Th><Th>Action</Th><Th>Status</Th><Th>Reason</Th></tr></thead>
              <tbody>
                {data.credentialHistory.map((row) => (
                  <tr key={row.id}>
                    <Td className="whitespace-nowrap text-muted">{formatDateTime(row.created_at)}</Td>
                    <Td className="font-medium text-fg">{row.application_name}</Td>
                    <Td className="text-muted">{row.organization_name}</Td>
                    <Td className="font-mono text-[11px] text-muted">{row.client_id} · {row.secret_prefix}</Td>
                    <Td><Badge tone={row.action === 'created' || row.action === 'rotated' ? 'success' : 'neutral'}>{row.action.replace('_', ' ')}</Badge></Td>
                    <Td><Badge tone={row.status === 'active' ? 'success' : 'neutral'}>{row.status}</Badge></Td>
                    <Td className="text-muted">{row.revoked_reason ?? '—'}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </CardBody>
      </Card>

      <ConfirmDialog
        open={Boolean(revokeTarget)}
        onClose={() => setRevokeTarget(null)}
        onConfirm={() => revokeTarget && revokeMutation.mutate(revokeTarget)}
        loading={revokeMutation.isPending}
        title={`Revoke access for ${revokeTarget?.name ?? 'this application'}?`}
        description="Every credential and access token for this application stops working immediately. The tenant, its agents, conversations, memory and integrations are not deleted."
        confirmLabel="Revoke application access"
      />
    </div>
  );
}
