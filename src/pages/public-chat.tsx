import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { ArrowUp, Bot, ShieldCheck } from 'lucide-react';

interface PublicAgentInfo {
  agent: { name: string; description: string | null; avatarColor: string };
  deployment: { channel: string; greeting: string | null; themeColor: string | null; title: string | null };
}

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

async function publicApi<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reason = data?.error?.reason ?? data?.error?.code;
    const rid = data?.error?.requestId ? ` (ref ${data.error.requestId}${reason ? `, ${reason}` : ''})` : '';
    throw new Error(`${data?.error?.message ?? `Request failed (${response.status})`}${rid}`);
  }
  return data as T;
}

/**
 * Public / widget chat for deployments created from the older deployments
 * table. Delivery deployments use /a/:key (client-agent.tsx).
 */
export default function PublicChatPage({ embed }: { embed?: boolean } = {}) {
  const { key = '' } = useParams();
  const [info, setInfo] = useState<PublicAgentInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    publicApi<PublicAgentInfo>(`/public/agents/${key}`)
      .then((data) => {
        if (cancelled) return;
        setInfo(data);
        setMessages([
          {
            role: 'assistant',
            content: data.deployment.greeting ?? `Hi! I am ${data.agent.name}. How can I help?`,
          },
        ]);
      })
      .catch((loadError) => {
        if (!cancelled) setError(loadError.message);
      });
    return () => {
      cancelled = true;
    };
  }, [key]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sending]);

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setDraft('');
    setSendError(null);
    setMessages((current) => [...current, { role: 'user', content: text }]);
    setSending(true);
    try {
      const result = await publicApi<{ reply: string; conversationId: string; events?: any[] }>(
        `/public/agents/${key}/chat?stream=0`,
        { method: 'POST', body: JSON.stringify({ message: text, conversationId }) },
      );
      setConversationId(result.conversationId);
      const approval = (result.events ?? []).some((event) => event.type === 'approval_required');
      setMessages((current) => [
        ...current,
        {
          role: 'assistant',
          content: approval
            ? 'That action needs approval from the workspace owner. They have been notified.'
            : result.reply || 'I could not produce a reply.',
        },
      ]);
    } catch (sendFailure) {
      setSendError((sendFailure as Error).message);
    } finally {
      setSending(false);
    }
  };

  const accent = info?.deployment.themeColor || info?.agent.avatarColor || '#39FF14';

  if (error) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-canvas px-6">
        <div className="max-w-sm rounded-xl border border-line bg-surface p-6 text-center">
          <h1 className="text-base font-semibold">This chat is not available</h1>
          <p className="mt-2 text-sm text-muted">{error}</p>
        </div>
      </div>
    );
  }

  return (
    <div className={embed ? 'flex h-dvh flex-col bg-canvas' : 'min-h-dvh bg-canvas'}>
      <div className={embed ? 'mx-auto flex min-h-0 w-full max-w-2xl flex-1 flex-col px-4 py-4' : 'mx-auto flex min-h-dvh w-full max-w-2xl flex-col px-4 py-6'}>
        <header className="flex items-center gap-3 border-b border-line pb-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl text-ink" style={{ backgroundColor: accent }}>
            <Bot className="h-4 w-4" />
          </span>
          <div>
            <h1 className="text-sm font-semibold">{info?.deployment.title ?? info?.agent.name ?? 'Agent'}</h1>
            <p className="text-xs text-muted">{info?.agent.description ?? 'Online'}</p>
          </div>
        </header>

        <div className="flex-1 space-y-3 overflow-y-auto py-4">
          {messages.map((message, index) => (
            <div key={index} className={message.role === 'user' ? 'flex justify-end' : 'flex justify-start'}>
              <div
                className={
                  message.role === 'user'
                    ? 'max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm px-3.5 py-2.5 text-sm text-ink'
                    : 'max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-bl-sm border border-line bg-surface px-3.5 py-2.5 text-sm'
                }
                style={message.role === 'user' ? { backgroundColor: accent } : undefined}
              >
                {message.content}
              </div>
            </div>
          ))}
          {sending ? <p className="text-xs text-muted">Working…</p> : null}
          <div ref={endRef} />
        </div>

        {sendError ? <p className="pb-2 text-sm text-danger">{sendError}</p> : null}
        <div className="border-t border-line pt-3">
          <div className="flex items-end gap-2">
            <textarea
              rows={1}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  void send();
                }
              }}
              placeholder="Write a message…"
              className="max-h-32 min-h-[44px] flex-1 resize-none rounded-xl border border-line bg-surface px-3 py-3 text-sm outline-none focus:border-primary/60"
            />
            <button
              type="button"
              aria-label="Send message"
              disabled={!draft.trim() || sending}
              onClick={send}
              className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary text-ink disabled:opacity-50"
            >
              <ArrowUp className="h-4 w-4" />
            </button>
          </div>
          <p className="mt-2 flex items-center gap-1 text-[11px] text-muted">
            <ShieldCheck className="h-3 w-3" /> Public chat. This agent cannot use private accounts without a verified sign-in.
          </p>
        </div>
      </div>
    </div>
  );
}
