import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Search } from 'lucide-react';
import { api, formatDateTime, timeAgo } from '../lib/api';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  ErrorState,
  Input,
  LoadingBlock,
  PageHeader,
  Select,
  Table,
  Td,
  Th,
  statusTone,
  useToast,
} from '../components/ui';

interface AgentRow {
  id: string;
  name: string;
  status: string;
  ai_model: string | null;
  provider_name: string | null;
  platform_disabled_at: string | null;
  platform_disabled_reason: string | null;
  org_id: string;
  org_name: string;
  org_status: string;
  conversations: number;
  tool_calls: number;
  tool_errors: number;
  last_activity_at: string | null;
  created_at: string;
}

interface AgentDetail {
  agent: AgentRow & { description: string | null; instructions: string };
  tools: { id: string; key: string; name: string; kind: string; enabled: boolean; requires_approval: boolean | null }[];
  executions: { id: string; tool_key: string; status: string; error: string | null; duration_ms: number | null; created_at: string }[];
  conversations: { id: string; title: string; channel: string; updated_at: string }[];
}

export default function AdminAgentsPage() {
  const [params] = useSearchParams();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [expanded, setExpanded] = useState<string | null>(null);
  const orgId = params.get('orgId') ?? '';

  const query = new URLSearchParams();
  if (search.trim()) query.set('search', search.trim());
  if (status) query.set('status', status);
  if (orgId) query.set('orgId', orgId);
  query.set('page', String(page));

  const agents = useQuery<{ agents: AgentRow[]; total: number; page: number; totalPages: number }>({
    queryKey: ['admin', 'agents', search, status, orgId, page],
    queryFn: () => api(`/admin/agents?${query.toString()}`),
  });

  const detail = useQuery<AgentDetail>({
    queryKey: ['admin', 'agent', expanded],
    queryFn: () => api(`/admin/agents/${expanded}`),
    enabled: Boolean(expanded),
  });

  const toggle = useMutation({
    mutationFn: (input: { id: string; disabled: boolean }) =>
      api(`/admin/agents/${input.id}/platform-disabled`, {
        method: 'POST',
        body: { disabled: input.disabled, reason: input.disabled ? 'Disabled by platform administrator' : undefined },
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['admin'] });
      push({ tone: 'success', title: 'Agent updated' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not update agent', description: (error as Error).message }),
  });

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Platform administration"
        title="Agents"
        description="Every customer agent on the platform. Disabling an agent stops it without changing the customer's own settings."
        actions={<Badge tone="neutral">{agents.data?.total ?? 0} total</Badge>}
      />

      <Card>
        <CardHeader
          title="All agents"
          action={
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
                <Input
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value);
                    setPage(1);
                  }}
                  placeholder="Search agents or workspaces…"
                  className="h-9 w-56 pl-9"
                />
              </div>
              <Select
                value={status}
                onChange={(event) => {
                  setStatus(event.target.value);
                  setPage(1);
                }}
                className="h-9 w-36"
              >
                <option value="">All statuses</option>
                <option value="active">Active</option>
                <option value="draft">Draft</option>
                <option value="paused">Paused</option>
                <option value="archived">Archived</option>
              </Select>
            </div>
          }
        />
        <CardBody className="p-0">
          {agents.isLoading ? (
            <div className="p-4">
              <LoadingBlock lines={5} />
            </div>
          ) : agents.error ? (
            <div className="p-4">
              <ErrorState error={agents.error} onRetry={() => void agents.refetch()} />
            </div>
          ) : (agents.data?.agents ?? []).length === 0 ? (
            <EmptyState title="No agents match" description="Try a different search or status filter." icon={<Bot className="h-5 w-5" />} />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Agent</Th>
                  <Th>Workspace</Th>
                  <Th>Model</Th>
                  <Th>Status</Th>
                  <Th>Activity</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {(agents.data?.agents ?? []).map((agent) => (
                  <tr key={agent.id} className="align-top">
                    <Td>
                      <button className="text-left" onClick={() => setExpanded(expanded === agent.id ? null : agent.id)}>
                        <p className="text-[13px] font-medium text-fg hover:underline">{agent.name}</p>
                        <p className="font-mono text-[10.5px] text-muted">{agent.id.slice(0, 8)}</p>
                      </button>
                    </Td>
                    <Td>
                      <Link to={`/app/admin/organizations/${agent.org_id}`} className="text-[12px] text-fg hover:underline">
                        {agent.org_name}
                      </Link>
                      {agent.org_status !== 'active' ? <Badge tone="warning">{agent.org_status}</Badge> : null}
                    </Td>
                    <Td className="text-[11.5px] text-muted">
                      {agent.provider_name ?? '—'}
                      <span className="block">{agent.ai_model ?? '—'}</span>
                    </Td>
                    <Td>
                      <Badge tone={statusTone(agent.status)}>{agent.status}</Badge>
                      {agent.platform_disabled_at ? <Badge tone="danger">disabled</Badge> : null}
                    </Td>
                    <Td className="text-[11.5px] text-muted">
                      {agent.conversations} chats · {agent.tool_calls} tools
                      <span className="block">{timeAgo(agent.last_activity_at)}</span>
                    </Td>
                    <Td>
                      <div className="flex justify-end">
                        <Button
                          size="sm"
                          variant={agent.platform_disabled_at ? 'outline' : 'danger'}
                          loading={toggle.isPending && toggle.variables?.id === agent.id}
                          onClick={() => toggle.mutate({ id: agent.id, disabled: !agent.platform_disabled_at })}
                        >
                          {agent.platform_disabled_at ? 'Re-enable' : 'Disable'}
                        </Button>
                      </div>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </CardBody>
        {(agents.data?.totalPages ?? 1) > 1 ? (
          <div className="flex items-center justify-between border-t border-line px-5 py-3 text-[12px] text-muted">
            <span>
              Page {agents.data?.page} of {agents.data?.totalPages}
            </span>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>
                Previous
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={page >= (agents.data?.totalPages ?? 1)}
                onClick={() => setPage(page + 1)}
              >
                Next
              </Button>
            </div>
          </div>
        ) : null}
      </Card>

      {expanded ? (
        <Card>
          <CardHeader
            title={detail.data?.agent.name ?? 'Agent detail'}
            description="Execution history and tool access. Message content and credentials are never shown here."
            action={
              <Button size="sm" variant="ghost" onClick={() => setExpanded(null)}>
                Close
              </Button>
            }
          />
          <CardBody>
            {detail.isLoading ? (
              <LoadingBlock lines={4} />
            ) : detail.error ? (
              <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
            ) : detail.data ? (
              <div className="grid gap-5 lg:grid-cols-2">
                <div>
                  <p className="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted">Enabled tools</p>
                  {detail.data.tools.length === 0 ? (
                    <p className="text-[12px] text-muted">No tools attached.</p>
                  ) : (
                    <ul className="space-y-1.5">
                      {detail.data.tools.map((tool) => (
                        <li key={tool.id} className="flex items-center gap-2 text-[12px]">
                          <span className="font-mono text-fg">{tool.key}</span>
                          <Badge tone="neutral">{tool.kind}</Badge>
                          {!tool.enabled ? <Badge tone="warning">disabled</Badge> : null}
                          <span className="ml-auto text-[11px] text-muted">{tool.name}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <p className="mb-2 mt-5 text-[11px] font-medium uppercase tracking-wide text-muted">Recent executions</p>
                  {detail.data.executions.length === 0 ? (
                    <p className="text-[12px] text-muted">No tool executions recorded.</p>
                  ) : (
                    <ul className="space-y-1.5">
                      {detail.data.executions.slice(0, 12).map((execution) => (
                        <li key={execution.id} className="flex items-center gap-2 text-[12px]">
                          <span className="font-mono text-fg">{execution.tool_key}</span>
                          <Badge tone={execution.status === 'success' ? 'success' : execution.status === 'error' ? 'danger' : 'neutral'}>
                            {execution.status}
                          </Badge>
                          <span className="ml-auto font-mono text-[10.5px] text-muted/70">{formatDateTime(execution.created_at)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <div>
                  <p className="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted">Recent conversations</p>
                  {detail.data.conversations.length === 0 ? (
                    <p className="text-[12px] text-muted">No conversations.</p>
                  ) : (
                    <ul className="space-y-1.5">
                      {detail.data.conversations.map((conversation) => (
                        <li key={conversation.id} className="flex items-center gap-2 text-[12px]">
                          <span className="truncate text-fg">{conversation.title}</span>
                          <Badge tone="neutral">{conversation.channel}</Badge>
                          <span className="ml-auto text-[10.5px] text-muted/70">{timeAgo(conversation.updated_at)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {detail.data.agent.platform_disabled_reason ? (
                    <p className="mt-4 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[11.5px] text-danger">
                      Disabled: {detail.data.agent.platform_disabled_reason}
                    </p>
                  ) : null}
                </div>
              </div>
            ) : null}
          </CardBody>
        </Card>
      ) : null}
    </div>
  );
}
