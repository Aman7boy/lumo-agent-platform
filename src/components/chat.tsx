import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  Check,
  Loader2,
  Paperclip,
  ShieldAlert,
  Square,
  Wrench,
  X,
} from 'lucide-react';
import { api, streamChat } from '../lib/api';
import { Badge, Button, cn, useToast } from './ui';
import { Markdown } from './markdown';

export interface ChatEntry {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  streaming?: boolean;
  error?: boolean;
  tools?: { name: string; status: 'running' | 'ok' | 'error'; summary?: string }[];
  approval?: { executionId: string; tool: string; reason: string; status: 'pending' | 'approved' | 'rejected' };
  usage?: { inputTokens: number; outputTokens: number };
}

interface ChatPanelProps {
  /** API path for the streaming chat endpoint, without the /api prefix. */
  endpoint: string;
  agentName?: string;
  agentColor?: string;
  greeting?: string | null;
  conversationId?: string | null;
  onConversation?: (id: string) => void;
  /** Dashboard chats can approve pending tool executions; public visitors cannot. */
  approvals?: boolean;
  onApprovalResolved?: () => void;
  compact?: boolean;
  emptyHint?: string;
  className?: string;
}

let counter = 0;
const nextId = () => `m${Date.now()}_${counter++}`;

export function ChatPanel({
  endpoint,
  agentName = 'Agent',
  agentColor = '#111111',
  greeting,
  conversationId: initialConversationId,
  onConversation,
  approvals = false,
  onApprovalResolved,
  compact,
  emptyHint,
  className,
}: ChatPanelProps) {
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [conversationId, setConversationId] = useState<string | null>(initialConversationId ?? null);
  const [file, setFile] = useState<File | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const { push } = useToast();

  useEffect(() => {
    setEntries([]);
    setConversationId(initialConversationId ?? null);
  }, [initialConversationId]);

  const scrollToEnd = useCallback(() => {
    requestAnimationFrame(() => {
      if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
    });
  }, []);

  useEffect(scrollToEnd, [entries, scrollToEnd]);

  const patchLast = (patch: (entry: ChatEntry) => ChatEntry) => {
    setEntries((current) => {
      const copy = [...current];
      const index = copy.length - 1;
      if (index < 0) return current;
      copy[index] = patch(copy[index]!);
      return copy;
    });
  };

  const send = async () => {
    const message = input.trim();
    if (!message || busy) return;
    const userEntry: ChatEntry = { id: nextId(), role: 'user', content: message };
    const assistantEntry: ChatEntry = { id: nextId(), role: 'assistant', content: '', streaming: true, tools: [] };
    setEntries((current) => [...current, userEntry, assistantEntry]);
    setInput('');
    setBusy(true);
    const controller = new AbortController();
    abortRef.current = controller;

    let payload: unknown = { message, conversationId: conversationId ?? undefined };
    let formData: FormData | undefined;
    if (file) {
      formData = new FormData();
      formData.append('message', message);
      if (conversationId) formData.append('conversationId', conversationId);
      formData.append('attachments', file);
      payload = null;
    }

    try {
      await streamChat(
        endpoint,
        payload,
        {
          signal: controller.signal,
          onEvent: (event) => {
            switch (event.type) {
              case 'conversation':
                setConversationId(event.conversationId);
                onConversation?.(event.conversationId);
                break;
              case 'delta':
                patchLast((entry) => ({ ...entry, content: entry.content + event.text }));
                break;
              case 'tool_start':
                patchLast((entry) => ({
                  ...entry,
                  tools: [...(entry.tools ?? []), { name: event.name, status: 'running' }],
                }));
                break;
              case 'tool_result':
                patchLast((entry) => ({
                  ...entry,
                  tools: (entry.tools ?? []).map((tool) =>
                    tool.name === event.name && tool.status === 'running'
                      ? { ...tool, status: event.ok ? 'ok' : 'error', summary: event.summary }
                      : tool,
                  ),
                }));
                break;
              case 'approval_required':
                patchLast((entry) => ({
                  ...entry,
                  approval: {
                    executionId: event.executionId,
                    tool: event.tool,
                    reason: event.reason,
                    status: 'pending',
                  },
                }));
                break;
              case 'usage':
                patchLast((entry) => ({
                  ...entry,
                  usage: { inputTokens: event.inputTokens, outputTokens: event.outputTokens },
                }));
                break;
              case 'error':
                patchLast((entry) => ({ ...entry, error: true, content: entry.content || event.message }));
                break;
              case 'done':
                patchLast((entry) => ({ ...entry, streaming: false }));
                break;
            }
          },
        },
        formData,
      );
    } catch (error) {
      if ((error as Error).name === 'AbortError') {
        patchLast((entry) => ({ ...entry, streaming: false }));
      } else {
        const messageText = error instanceof Error ? error.message : 'The request failed';
        patchLast((entry) => ({
          ...entry,
          streaming: false,
          error: true,
          content: entry.content || messageText,
        }));
      }
    } finally {
      patchLast((entry) => ({ ...entry, streaming: false }));
      setBusy(false);
      setFile(null);
      abortRef.current = null;
    }
  };

  const resolveApproval = async (entry: ChatEntry, approve: boolean) => {
    const executionId = entry.approval?.executionId;
    if (!executionId) return;
    try {
      const result = await api<{ text?: string; events?: any[] }>(
        `/tools/approvals/${executionId}/${approve ? 'approve' : 'reject'}`,
        { method: 'POST', body: {} },
      );
      setEntries((current) =>
        current.map((item) =>
          item.id === entry.id && item.approval
            ? {
                ...item,
                approval: { ...item.approval, status: approve ? 'approved' : 'rejected' },
                content: result.text || item.content,
              }
            : item,
        ),
      );
      push({
        tone: 'success',
        title: approve ? 'Tool approved' : 'Tool rejected',
        description: approve ? 'The action was executed and logged.' : 'The agent was told the action was denied.',
      });
      onApprovalResolved?.();
    } catch (error) {
      push({ tone: 'error', title: 'Approval failed', description: (error as Error).message });
    }
  };

  const stop = () => {
    abortRef.current?.abort();
  };

  return (
    <div className={cn('flex min-h-0 flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-card', className)}>
      <div className="flex items-center gap-2.5 border-b border-line px-4 py-2.5">
        <span
          className="flex h-7 w-7 items-center justify-center rounded-md border text-[11px] font-semibold"
          style={{ borderColor: `${agentColor}55`, background: `${agentColor}18`, color: agentColor }}
        >
          {agentName.slice(0, 2).toUpperCase()}
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-medium text-fg">{agentName}</p>
          <p className="text-[11px] text-muted">{busy ? 'Generating…' : 'Ready'}</p>
        </div>
        {busy ? (
          <Button size="sm" variant="ghost" onClick={stop} icon={<Square className="h-3 w-3" />}>
            Stop
          </Button>
        ) : null}
      </div>

      <div ref={scroller} className={cn('flex-1 space-y-4 overflow-y-auto px-4 py-4', compact ? 'min-h-[280px]' : 'min-h-[380px]')}>
        {entries.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center py-10 text-center">
            <p className="text-[13px] font-medium text-fg">{greeting || `Chat with ${agentName}`}</p>
            <p className="mt-1 max-w-sm text-[12px] leading-relaxed text-muted">
              {emptyHint ?? 'Messages are stored in this workspace. Tool calls and token usage appear as they happen.'}
            </p>
          </div>
        ) : null}

        {entries.map((entry) => (
          <div key={entry.id} className={cn('flex', entry.role === 'user' ? 'justify-end' : 'justify-start')}>
            <div className={cn('max-w-[92%] space-y-2', entry.role === 'user' ? 'items-end' : '')}>
              {entry.tools?.length ? (
                <div className="space-y-1">
                  {entry.tools.map((tool, index) => (
                    <div
                      key={`${tool.name}-${index}`}
                      className="inline-flex items-center gap-1.5 rounded-md border border-line bg-surface px-2 py-1 font-mono text-[10.5px]"
                    >
                      {tool.status === 'running' ? (
                        <Loader2 className="h-2.5 w-2.5 animate-spin text-warning" />
                      ) : tool.status === 'ok' ? (
                        <Check className="h-2.5 w-2.5 text-primary" />
                      ) : (
                        <X className="h-2.5 w-2.5 text-danger" />
                      )}
                      <span className="text-fg/90">{tool.name}</span>
                      {tool.summary ? <span className="max-w-[220px] truncate text-muted">· {tool.summary}</span> : null}
                    </div>
                  ))}
                </div>
              ) : null}

              {entry.content ? (
                <div
                  className={cn(
                    'rounded-xl px-3.5 py-2.5 text-[13px] leading-relaxed',
                    entry.role === 'user'
                      ? 'rounded-br-md bg-primary text-on-primary shadow-sm'
                      : entry.error
                        ? 'border border-danger/30 bg-danger/5 text-fg'
                        : 'border border-line bg-canvas text-fg shadow-card',
                  )}
                >
                  {entry.role === 'assistant' && !entry.error ? (
                    <Markdown>{entry.content}</Markdown>
                  ) : (
                    <p className="whitespace-pre-wrap break-words">{entry.content}</p>
                  )}
                  {entry.streaming && !entry.content ? (
                    <span className="flex items-center gap-2 text-muted">
                      <Loader2 className="h-3 w-3 animate-spin" /> Thinking…
                    </span>
                  ) : null}
                </div>
              ) : null}

              {entry.approval ? (
                <div className="rounded-xl border border-warning/35 bg-warning/[0.05] p-3">
                  <div className="flex items-center gap-1.5 text-[12px] font-medium text-warning">
                    <ShieldAlert className="h-3.5 w-3.5" /> Approval required
                  </div>
                  <p className="mt-1 text-[12px] leading-relaxed text-muted">
                    <span className="font-mono text-fg">{entry.approval.tool}</span> · {entry.approval.reason}
                  </p>
                  {entry.approval.status === 'pending' ? (
                    approvals ? (
                      <div className="mt-2.5 flex gap-2">
                        <Button size="sm" variant="primary" onClick={() => resolveApproval(entry, true)}>
                          Approve & run
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => resolveApproval(entry, false)}>
                          Reject
                        </Button>
                      </div>
                    ) : (
                      <p className="mt-2 text-[11px] text-muted">
                        A workspace member must approve this action before it runs.
                      </p>
                    )
                  ) : (
                    <Badge tone={entry.approval.status === 'approved' ? 'success' : 'danger'} className="mt-2">
                      {entry.approval.status}
                    </Badge>
                  )}
                </div>
              ) : null}

              {entry.usage ? (
                <p className="font-mono text-[10px] uppercase tracking-wide text-muted/70">
                  {entry.usage.inputTokens} in · {entry.usage.outputTokens} out
                </p>
              ) : null}
            </div>
          </div>
        ))}
      </div>

      <div className="border-t border-line p-3">
        {file ? (
          <div className="mb-2 flex items-center gap-2 rounded-md border border-line bg-surface px-2 py-1.5 text-[11px] text-muted">
            <Paperclip className="h-3 w-3" />
            <span className="min-w-0 flex-1 truncate">{file.name}</span>
            <button onClick={() => setFile(null)} aria-label="Remove attachment">
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : null}
        <div className="flex items-end gap-2">
          <div className="relative flex-1">
            <textarea
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  void send();
                }
              }}
              rows={1}
              placeholder={`Message ${agentName}…`}
              className="max-h-32 min-h-[44px] w-full resize-none rounded-2xl border border-line bg-surface px-4 py-3 pr-10 text-[13.5px] text-fg shadow-card placeholder:text-muted/55 focus:border-primary/60 focus:outline-none focus:ring-4 focus:ring-primary/10"
            />
            <input
              ref={fileInput}
              type="file"
              accept=".txt,.md,.csv,.json,.log"
              className="hidden"
              onChange={(event) => setFile(event.target.files?.[0] ?? null)}
            />
            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              className="absolute bottom-2 right-2 rounded p-1 text-muted transition-colors hover:text-fg"
              aria-label="Attach a text file"
            >
              <Paperclip className="h-3.5 w-3.5" />
            </button>
          </div>
          <Button variant="primary" size="icon" onClick={send} disabled={busy || !input.trim()} aria-label="Send message">
            <ArrowUp className="h-4 w-4" />
          </Button>
        </div>
        <p className="mt-1.5 flex items-center gap-1 text-[10.5px] text-muted/70">
          <Wrench className="h-2.5 w-2.5" />
          Tools run on the server and every call is logged.
        </p>
      </div>
    </div>
  );
}
