import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Bot,
  Copy,
  MessagesSquare,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  Search,
  Trash2,
  Wrench,
} from 'lucide-react';
import { api, timeAgo } from '../lib/api';
import { useAuth } from '../lib/auth';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Input,
  LoadingBlock,
  PageHeader,
  Tabs,
  cn,
  statusTone,
  useToast,
} from '../components/ui';

interface Agent {
  id: string;
  name: string;
  description: string | null;
  category: string;
  status: 'draft' | 'active' | 'paused' | 'archived';
  aiModel: string | null;
  providerName: string | null;
  avatarColor: string;
  conversationCount: number;
  toolCount: number;
  lastActivityAt: string | null;
  updatedAt: string;
  template: string | null;
}

const CATEGORY_LABEL: Record<string, string> = {
  personal: 'Personal',
  business: 'Business',
  sales: 'Sales',
  support: 'Support',
  marketing: 'Marketing',
  research: 'Research',
  executive: 'Executive',
  hr: 'HR',
  finance: 'Finance',
  operations: 'Operations',
  custom: 'Custom',
};

export default function AgentsPage() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | 'active' | 'draft' | 'paused' | 'archived'>('all');
  const [menuOpen, setMenuOpen] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Agent | null>(null);

  const { data, isLoading, error, refetch } = useQuery<{ agents: Agent[] }>({
    queryKey: ['agents'],
    queryFn: () => api('/agents'),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['agents'] });
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
  };

  const statusMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) =>
      api(`/agents/${id}/status`, { method: 'POST', body: { status } }),
    onSuccess: (_result, variables) => {
      invalidate();
      push({ tone: 'success', title: `Agent ${variables.status === 'active' ? 'activated' : variables.status}` });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not update agent', description: (err as Error).message }),
  });

  const duplicateMutation = useMutation({
    mutationFn: (id: string) => api<{ agent: Agent }>(`/agents/${id}/duplicate`, { method: 'POST', body: {} }),
    onSuccess: (result) => {
      invalidate();
      push({ tone: 'success', title: 'Agent duplicated', description: 'The copy is saved as a draft.' });
      navigate(`/app/agents/${result.agent.id}`);
    },
    onError: (err) => push({ tone: 'error', title: 'Duplicate failed', description: (err as Error).message }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/agents/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      invalidate();
      setPendingDelete(null);
      push({ tone: 'success', title: 'Agent deleted', description: 'Deployments for this agent are disabled.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Delete failed', description: (err as Error).message }),
  });

  const agents = data?.agents ?? [];
  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return agents.filter((agent) => {
      if (filter !== 'all' && agent.status !== filter) return false;
      if (!term) return true;
      return (
        agent.name.toLowerCase().includes(term) ||
        (agent.description ?? '').toLowerCase().includes(term) ||
        (agent.aiModel ?? '').toLowerCase().includes(term)
      );
    });
  }, [agents, filter, search]);

  const counts = useMemo(
    () => ({
      all: agents.filter((agent) => agent.status !== 'archived').length,
      active: agents.filter((agent) => agent.status === 'active').length,
      draft: agents.filter((agent) => agent.status === 'draft').length,
      paused: agents.filter((agent) => agent.status === 'paused').length,
      archived: agents.filter((agent) => agent.status === 'archived').length,
    }),
    [agents],
  );

  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;

  return (
    <div className="space-y-5">
      <PageHeader
        title="My agents"
        description="Every agent has its own provider, model, instructions, tools, knowledge and channels."
        actions={
          can('agent.write') ? (
            <Link to="/app/agents/new">
              <Button variant="primary" icon={<Plus className="h-4 w-4" />}>
                Create agent
              </Button>
            </Link>
          ) : null
        }
      />

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-[220px] flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search agents, models…"
            className="pl-9"
          />
        </div>
        <Tabs
          value={filter}
          onChange={setFilter}
          tabs={[
            { id: 'all', label: 'All', badge: counts.all },
            { id: 'active', label: 'Active', badge: counts.active },
            { id: 'draft', label: 'Drafts', badge: counts.draft },
            { id: 'paused', label: 'Paused', badge: counts.paused },
            { id: 'archived', label: 'Archived', badge: counts.archived },
          ]}
        />
      </div>

      {isLoading ? (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 3 }).map((_, index) => (
            <Card key={index} className="p-4">
              <LoadingBlock lines={3} />
            </Card>
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Bot className="h-5 w-5" />}
            title={agents.length ? 'No agents match this filter' : 'No agents yet'}
            description={
              agents.length
                ? 'Try a different status or clear the search.'
                : 'Start from one of nine templates or configure an agent from scratch.'
            }
            action={
              agents.length ? (
                <Button variant="outline" onClick={() => { setFilter('all'); setSearch(''); }}>
                  Clear filters
                </Button>
              ) : can('agent.write') ? (
                <Link to="/app/agents/new">
                  <Button variant="primary" icon={<Plus className="h-4 w-4" />}>
                    Create agent
                  </Button>
                </Link>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {filtered.map((agent) => (
            <Card key={agent.id} className="group relative transition-colors hover:border-primary/30">
              <div className="p-4">
                <div className="flex items-start gap-3">
                  <span
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border text-[11px] font-semibold"
                    style={{ borderColor: `${agent.avatarColor}55`, background: `${agent.avatarColor}18`, color: agent.avatarColor }}
                  >
                    {agent.name.slice(0, 2).toUpperCase()}
                  </span>
                  <div className="min-w-0 flex-1">
                    <Link to={`/app/agents/${agent.id}`} className="block truncate text-[14px] font-semibold text-fg hover:text-primary">
                      {agent.name}
                    </Link>
                    <p className="mt-0.5 line-clamp-2 min-h-[32px] text-[12px] leading-relaxed text-muted">
                      {agent.description || 'No description'}
                    </p>
                  </div>
                  {can('agent.write') ? (
                    <div className="relative">
                      <button
                        onClick={() => setMenuOpen(menuOpen === agent.id ? null : agent.id)}
                        className="rounded-md p-1 text-muted transition-colors hover:bg-elevated hover:text-fg"
                        aria-label="Agent actions"
                      >
                        <MoreHorizontal className="h-4 w-4" />
                      </button>
                      {menuOpen === agent.id ? (
                        <>
                          <div className="fixed inset-0 z-10" onClick={() => setMenuOpen(null)} />
                          <div className="absolute right-0 top-full z-20 mt-1 w-44 overflow-hidden rounded-lg border border-line bg-surface py-1 shadow-xl">
                            <Link
                              to={`/app/agents/${agent.id}`}
                              className="block px-3 py-1.5 text-[12.5px] text-fg hover:bg-elevated"
                              onClick={() => setMenuOpen(null)}
                            >
                              Edit configuration
                            </Link>
                            <Link
                              to={`/app/agents/${agent.id}?tab=test`}
                              className="block px-3 py-1.5 text-[12.5px] text-fg hover:bg-elevated"
                              onClick={() => setMenuOpen(null)}
                            >
                              Test agent
                            </Link>
                            <button
                              onClick={() => {
                                setMenuOpen(null);
                                duplicateMutation.mutate(agent.id);
                              }}
                              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12.5px] text-fg hover:bg-elevated"
                            >
                              <Copy className="h-3 w-3" /> Duplicate
                            </button>
                            {agent.status === 'active' ? (
                              <button
                                onClick={() => {
                                  setMenuOpen(null);
                                  statusMutation.mutate({ id: agent.id, status: 'paused' });
                                }}
                                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12.5px] text-fg hover:bg-elevated"
                              >
                                <Pause className="h-3 w-3" /> Pause
                              </button>
                            ) : (
                              <button
                                onClick={() => {
                                  setMenuOpen(null);
                                  statusMutation.mutate({ id: agent.id, status: 'active' });
                                }}
                                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12.5px] text-fg hover:bg-elevated"
                              >
                                <Play className="h-3 w-3" /> Activate
                              </button>
                            )}
                            <button
                              onClick={() => {
                                setMenuOpen(null);
                                setPendingDelete(agent);
                              }}
                              className="flex w-full items-center gap-2 border-t border-line px-3 py-1.5 text-left text-[12.5px] text-danger hover:bg-danger/10"
                            >
                              <Trash2 className="h-3 w-3" /> Delete
                            </button>
                          </div>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  <Badge tone={statusTone(agent.status)}>{agent.status}</Badge>
                  <Badge tone="neutral">{CATEGORY_LABEL[agent.category] ?? agent.category}</Badge>
                  {agent.aiModel ? <Badge tone="neutral" className="font-mono text-[10px]">{agent.aiModel}</Badge> : (
                    <Badge tone="warning">No model</Badge>
                  )}
                </div>

                <div className="mt-3 flex items-center gap-4 border-t border-line pt-3 text-[11.5px] text-muted">
                  <span className="inline-flex items-center gap-1">
                    <MessagesSquare className="h-3 w-3" /> {agent.conversationCount}
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Wrench className="h-3 w-3" /> {agent.toolCount}
                  </span>
                  <span className={cn('ml-auto', agent.lastActivityAt ? '' : 'text-muted/60')}>
                    {agent.lastActivityAt ? timeAgo(agent.lastActivityAt) : 'No activity'}
                  </span>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => pendingDelete && deleteMutation.mutate(pendingDelete.id)}
        loading={deleteMutation.isPending}
        title={`Delete ${pendingDelete?.name ?? 'agent'}?`}
        description="The agent is archived and its deployments are disabled. Conversations and execution logs are retained for auditing."
        confirmLabel="Delete agent"
      />
    </div>
  );
}
