import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Archive,
  ArchiveRestore,
  Check,
  ChevronLeft,
  MessagesSquare,
  Pencil,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { api, formatDateTime, timeAgo } from '../lib/api';
import { useAuth } from '../lib/auth';
import {
  Badge,
  Button,
  Card,
  CardBody,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Input,
  LoadingBlock,
  Modal,
  PageHeader,
  Select,
  StatCard,
  cn,
  statusTone,
  useToast,
} from '../components/ui';

interface ConversationRow {
  id: string;
  agentId: string;
  agentName: string;
  avatarColor: string;
  channel: string;
  title: string;
  status: 'active' | 'archived';
  lastMessageAt: string | null;
  createdAt: string;
  messageCount: number;
  firstUserMessage: string | null;
}

interface Message {
  id: string;
  role: string;
  content: string;
  tool_calls?: unknown;
  tool_name?: string | null;
  tokens_in?: number | null;
  tokens_out?: number | null;
  model?: string | null;
  provider?: string | null;
  latency_ms?: number | null;
  status?: string | null;
  error?: string | null;
  created_at: string;
}

interface ConversationDetail {
  conversation: ConversationRow & { agentStatus?: string };
  messages?: Message[];
  approvals?: { id: string; tool_key: string; arguments: unknown; status: string; created_at: string }[];
}

interface Stats {
  total: number;
  last_7_days: number;
  user_messages: number;
  failed_replies: number;
}

export default function ConversationsPage() {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [search, setSearch] = useState('');
  const [agentId, setAgentId] = useState('');
  const [status, setStatus] = useState<'active' | 'archived' | 'all'>('active');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [pendingDelete, setPendingDelete] = useState<ConversationRow | null>(null);

  const { data, isLoading, error, refetch } = useQuery<{
    conversations: ConversationRow[];
    stats: Stats;
  }>({
    queryKey: ['conversations', search, agentId, status],
    queryFn: () => {
      const params = new URLSearchParams({ limit: '50' });
      if (search.trim()) params.set('search', search.trim());
      if (agentId) params.set('agentId', agentId);
      if (status !== 'all') params.set('status', status);
      return api(`/conversations?${params.toString()}`);
    },
  });

  const { data: agents } = useQuery<{ agents: { id: string; name: string }[] }>({
    queryKey: ['agents'],
    queryFn: () => api('/agents'),
  });

  const conversations = useMemo(() => {
    const rows = data?.conversations ?? [];
    return status === 'all' ? rows : rows.filter((row) => row.status === status);
  }, [data, status]);

  useEffect(() => {
    if (!selectedId && conversations.length) setSelectedId(conversations[0]!.id);
    if (selectedId && !conversations.some((row) => row.id === selectedId)) {
      setSelectedId(conversations[0]?.id ?? null);
    }
  }, [conversations, selectedId]);

  const detail = useQuery<ConversationDetail>({
    queryKey: ['conversation', selectedId],
    queryFn: () => api(`/conversations/${selectedId}`),
    enabled: Boolean(selectedId),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    void queryClient.invalidateQueries({ queryKey: ['conversation'] });
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
  };

  const renameMutation = useMutation({
    mutationFn: (title: string) => api(`/conversations/${selectedId}`, { method: 'PATCH', body: { title } }),
    onSuccess: () => {
      setRenaming(false);
      invalidate();
      push({ tone: 'success', title: 'Conversation renamed' });
    },
    onError: (err) => push({ tone: 'error', title: 'Rename failed', description: (err as Error).message }),
  });

  const statusMutation = useMutation({
    mutationFn: ({ id, next }: { id: string; next: 'active' | 'archived' }) =>
      api(`/conversations/${id}`, { method: 'PATCH', body: { status: next } }),
    onSuccess: (_result, variables) => {
      invalidate();
      push({ tone: 'success', title: variables.next === 'archived' ? 'Conversation archived' : 'Conversation restored' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not update conversation', description: (err as Error).message }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/conversations/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingDelete(null);
      setSelectedId(null);
      invalidate();
      push({ tone: 'success', title: 'Conversation deleted' });
    },
    onError: (err) => push({ tone: 'error', title: 'Delete failed', description: (err as Error).message }),
  });

  const approvalMutation = useMutation({
    mutationFn: ({ id, approve }: { id: string; approve: boolean }) =>
      api(`/tools/approvals/${id}/${approve ? 'approve' : 'reject'}`, { method: 'POST', body: {} }),
    onSuccess: (_result, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['conversation', selectedId] });
      void queryClient.invalidateQueries({ queryKey: ['approvals'] });
      push({ tone: 'success', title: variables.approve ? 'Action approved' : 'Action rejected' });
    },
    onError: (err) => push({ tone: 'error', title: 'Approval failed', description: (err as Error).message }),
  });

  const stats = data?.stats;
  const active = conversations.find((row) => row.id === selectedId) ?? null;

  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Conversations"
        description="Every message exchanged with your agents on any channel, stored in this workspace."
      />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Conversations" value={stats?.total ?? 0} />
        <StatCard label="Last 7 days" value={stats?.last_7_days ?? 0} />
        <StatCard label="User messages" value={stats?.user_messages ?? 0} />
        <StatCard label="Failed replies" value={stats?.failed_replies ?? 0} hint="Provider or tool errors" />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search titles and messages…"
            className="pl-9"
          />
        </div>
        <Select value={agentId} onChange={(event) => setAgentId(event.target.value)} className="w-auto min-w-[150px]">
          <option value="">All agents</option>
          {(agents?.agents ?? []).map((agent) => (
            <option key={agent.id} value={agent.id}>
              {agent.name}
            </option>
          ))}
        </Select>
        <Select value={status} onChange={(event) => setStatus(event.target.value as typeof status)} className="w-auto">
          <option value="active">Active</option>
          <option value="archived">Archived</option>
          <option value="all">All</option>
        </Select>
      </div>

      <div className="grid gap-4 lg:grid-cols-[340px_1fr]">
        <Card className="overflow-hidden">
          <CardBody className="max-h-[640px] overflow-y-auto p-0">
            {isLoading ? (
              <div className="p-4">
                <LoadingBlock lines={5} />
              </div>
            ) : conversations.length === 0 ? (
              <EmptyState
                icon={<MessagesSquare className="h-5 w-5" />}
                title="No conversations"
                description="Open an agent in the playground or connect a channel. Messages appear here as soon as they are exchanged."
              />
            ) : (
              <ul className="divide-y divide-line/60">
                {conversations.map((conversation) => (
                  <li key={conversation.id}>
                    <button
                      onClick={() => setSelectedId(conversation.id)}
                      className={cn(
                        'flex w-full items-start gap-2.5 px-3 py-2.5 text-left transition-colors',
                        conversation.id === selectedId ? 'bg-elevated' : 'hover:bg-elevated/60',
                      )}
                    >
                      <span
                        className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md border text-[10px] font-semibold"
                        style={{
                          borderColor: `${conversation.avatarColor}55`,
                          background: `${conversation.avatarColor}18`,
                          color: conversation.avatarColor,
                        }}
                      >
                        {conversation.agentName.slice(0, 2).toUpperCase()}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium text-fg">{conversation.title}</span>
                        <span className="mt-0.5 block truncate text-[11.5px] text-muted">
                          {conversation.firstUserMessage ?? conversation.agentName}
                        </span>
                        <span className="mt-1 flex items-center gap-2 text-[10.5px] text-muted/80">
                          <span className="capitalize">{conversation.channel}</span>
                          <span>·</span>
                          <span>{conversation.messageCount} msgs</span>
                          <span className="ml-auto">{timeAgo(conversation.lastMessageAt ?? conversation.createdAt)}</span>
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>

        <Card className="flex min-h-[420px] flex-col">
          {!active ? (
            <EmptyState icon={<MessagesSquare className="h-5 w-5" />} title="Select a conversation" />
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
                <div className="min-w-0 flex-1">
                  <h3 className="truncate text-[14px] font-semibold text-fg">{active.title}</h3>
                  <p className="mt-0.5 flex items-center gap-2 text-[11.5px] text-muted">
                    <span>{active.agentName}</span>
                    <span>·</span>
                    <Badge tone={statusTone(active.status)}>{active.status}</Badge>
                    <span className="hidden sm:inline">· {formatDateTime(active.createdAt)}</span>
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  {can('conversation.write') ? (
                    <>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<Pencil className="h-3.5 w-3.5" />}
                        onClick={() => {
                          setRenameValue(active.title);
                          setRenaming(true);
                        }}
                      >
                        Rename
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={
                          active.status === 'archived' ? (
                            <ArchiveRestore className="h-3.5 w-3.5" />
                          ) : (
                            <Archive className="h-3.5 w-3.5" />
                          )
                        }
                        onClick={() =>
                          statusMutation.mutate({
                            id: active.id,
                            next: active.status === 'archived' ? 'active' : 'archived',
                          })
                        }
                      >
                        {active.status === 'archived' ? 'Restore' : 'Archive'}
                      </Button>
                    </>
                  ) : null}
                  {can('conversation.delete') ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Trash2 className="h-3.5 w-3.5" />}
                      onClick={() => setPendingDelete(active)}
                    >
                      Delete
                    </Button>
                  ) : null}
                </div>
              </div>

              <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4" style={{ maxHeight: 560 }}>
                {detail.isLoading ? (
                  <LoadingBlock lines={6} />
                ) : (
                  <>
                    {(detail.data?.approvals ?? []).map((approval) => (
                      <div
                        key={approval.id}
                        className="rounded-lg border border-warning/40 bg-warning/[0.06] px-3 py-2.5"
                      >
                        <p className="flex items-center gap-1.5 text-[12px] font-medium text-fg">
                          <ShieldCheck className="h-3.5 w-3.5" /> {approval.tool_key} needs approval
                        </p>
                        <pre className="mt-1 max-h-32 overflow-auto rounded border border-line bg-surface p-2 font-mono text-[11px] text-muted">
                          {JSON.stringify(approval.arguments, null, 2)}
                        </pre>
                        {can('tool.approve') ? (
                          <div className="mt-2 flex gap-2">
                            <Button
                              size="sm"
                              variant="primary"
                              icon={<Check className="h-3.5 w-3.5" />}
                              loading={approvalMutation.isPending}
                              onClick={() => approvalMutation.mutate({ id: approval.id, approve: true })}
                            >
                              Approve
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              icon={<X className="h-3.5 w-3.5" />}
                              onClick={() => approvalMutation.mutate({ id: approval.id, approve: false })}
                            >
                              Reject
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    ))}

                    {(detail.data?.messages ?? []).length === 0 ? (
                      <p className="py-8 text-center text-[12.5px] text-muted">No messages in this conversation yet.</p>
                    ) : (
                      (detail.data?.messages ?? []).map((message) => (
                        <div
                          key={message.id}
                          className={cn(
                            'rounded-lg border px-3 py-2.5',
                            message.role === 'user'
                              ? 'border-line bg-elevated'
                              : message.role === 'tool'
                                ? 'border-line bg-surface'
                                : 'border-line bg-surface',
                          )}
                        >
                          <div className="mb-1 flex items-center gap-2 text-[10.5px] uppercase tracking-wide text-muted">
                            <span className="font-semibold">{message.role}</span>
                            {message.tool_name ? <span className="font-mono text-[10px]">{message.tool_name}</span> : null}
                            {message.model ? <span className="font-mono text-[10px]">{message.model}</span> : null}
                            {message.latency_ms ? <span>{message.latency_ms}ms</span> : null}
                            {message.tokens_in || message.tokens_out ? (
                              <span>
                                {message.tokens_in ?? 0}/{message.tokens_out ?? 0} tok
                              </span>
                            ) : null}
                            <span className="ml-auto">{timeAgo(message.created_at)}</span>
                          </div>
                          <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-fg">
                            {message.content || (message.tool_calls ? '(tool call)' : '')}
                          </p>
                          {message.status === 'error' && message.error ? (
                            <p className="mt-1 rounded border border-danger/30 bg-danger/5 px-2 py-1 text-[11.5px] text-danger">
                              {message.error}
                            </p>
                          ) : null}
                          {message.tool_calls ? (
                            <pre className="mt-1.5 max-h-40 overflow-auto rounded border border-line bg-ink/50 p-2 font-mono text-[10.5px] text-muted">
                              {JSON.stringify(message.tool_calls, null, 2)}
                            </pre>
                          ) : null}
                        </div>
                      ))
                    )}
                  </>
                )}
              </div>
            </>
          )}
        </Card>
      </div>

      <Modal
        open={renaming}
        onClose={() => setRenaming(false)}
        title="Rename conversation"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRenaming(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={renameMutation.isPending}
              onClick={() => renameValue.trim() && renameMutation.mutate(renameValue.trim())}
            >
              Save
            </Button>
          </>
        }
      >
        <Input value={renameValue} onChange={(event) => setRenameValue(event.target.value)} maxLength={200} />
      </Modal>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => pendingDelete && deleteMutation.mutate(pendingDelete.id)}
        loading={deleteMutation.isPending}
        title="Delete conversation?"
        description="The conversation and all of its messages are permanently removed from this workspace."
        confirmLabel="Delete conversation"
      />
    </div>
  );
}
