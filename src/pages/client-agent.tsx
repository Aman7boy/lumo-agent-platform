import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { ArrowUp, Bot, Lock, LogOut, Mail, ShieldCheck } from 'lucide-react';
import { api } from '../lib/api';
import { Badge, Button, Input, LoadingBlock } from '../components/ui';

interface LinkInfo {
  channel: string;
  accessMode: string;
  agent: { name: string; description: string | null; avatarColor: string };
  clientName: string;
  greeting: string;
  title: string;
  accent: string;
  locked: boolean;
  authenticated: boolean;
  accountMode: boolean;
  accountAllowed: boolean;
}

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

function visitorId(): string {
  const key = 'lumo.visitor';
  try {
    const existing = localStorage.getItem(key);
    if (existing) return existing;
    const created = `v${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    localStorage.setItem(key, created);
    return created;
  } catch {
    return `v${Date.now().toString(36)}`;
  }
}

export default function ClientAgentPage() {
  const { key = '' } = useParams();
  const [info, setInfo] = useState<LinkInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [otpSent, setOtpSent] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  const load = async () => {
    try {
      const data = await api<LinkInfo>(`/public/delivery/links/${key}`);
      setInfo(data);
      setLoadError(null);
      if (!data.locked) {
        const history = await api<{ messages: ChatMessage[]; conversationId: string | null }>(
          `/public/delivery/links/${key}/history`,
        ).catch(() => ({ messages: [], conversationId: null }));
        setMessages(history.messages.map((message) => ({ role: message.role, content: message.content })));
        setConversationId(history.conversationId);
        if (!history.messages.length) {
          setMessages([{ role: 'assistant', content: data.greeting }]);
        }
      }
    } catch (error) {
      setLoadError((error as Error).message);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sending]);

  const unlock = async () => {
    setAuthError(null);
    try {
      await api(`/public/delivery/links/${key}/unlock`, { method: 'POST', body: { password } });
      setPassword('');
      await load();
    } catch (error) {
      setAuthError((error as Error).message);
    }
  };

  const requestCode = async () => {
    setAuthError(null);
    try {
      const result = await api<{ sent: boolean; reason: string | null }>(`/public/delivery/links/${key}/otp`, {
        method: 'POST',
        body: { email },
      });
      setOtpSent(result.sent ? `A code was sent to ${email}.` : `Email delivery is not configured on this server${result.reason ? `: ${result.reason}` : ''}.`);
    } catch (error) {
      setAuthError((error as Error).message);
    }
  };

  const verifyCode = async () => {
    setAuthError(null);
    try {
      await api(`/public/delivery/links/${key}/otp/verify`, { method: 'POST', body: { email, code } });
      setCode('');
      await load();
    } catch (error) {
      setAuthError((error as Error).message);
    }
  };

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setDraft('');
    setChatError(null);
    setMessages((current) => [...current, { role: 'user', content: text }]);
    setSending(true);
    try {
      const result = await api<{ reply: string | null; conversationId: string | null; approvalRequired: boolean }>(
        `/public/delivery/links/${key}/chat`,
        { method: 'POST', body: { message: text, conversationId, visitorId: visitorId() } },
      );
      if (result.conversationId) setConversationId(result.conversationId);
      setMessages((current) => [
        ...current,
        { role: 'assistant', content: result.reply ?? 'I could not produce a reply.' },
      ]);
    } catch (error) {
      setChatError((error as Error).message);
    } finally {
      setSending(false);
    }
  };

  const signOut = async () => {
    await api(`/public/delivery/links/${key}/session`, { method: 'DELETE' }).catch(() => {});
    setMessages([]);
    setConversationId(null);
    await load();
  };

  if (loadError) {
    return (
      <Shell>
        <div className="mx-auto mt-24 max-w-md rounded-xl border border-line bg-surface p-6 text-center">
          <Lock className="mx-auto mb-3 h-6 w-6 text-muted" />
          <h1 className="text-lg font-semibold">This link is not available</h1>
          <p className="mt-2 text-sm text-muted">{loadError}</p>
        </div>
      </Shell>
    );
  }

  if (!info) return <Shell><LoadingBlock /></Shell>;

  const accent = info.accent || '#39FF14';
  const needsEmailCode = info.accessMode === 'otp' || info.accessMode === 'magic_link';

  return (
    <Shell>
      <div className="mx-auto flex min-h-dvh w-full max-w-2xl flex-col px-4 py-6">
        <header className="flex items-center justify-between gap-3 border-b border-line pb-4">
          <div className="flex items-center gap-3">
            <span
              className="flex h-10 w-10 items-center justify-center rounded-xl text-ink"
              style={{ backgroundColor: info.agent.avatarColor || accent }}
            >
              <Bot className="h-5 w-5" />
            </span>
            <div>
              <h1 className="text-base font-semibold">{info.agent.name}</h1>
              <p className="text-xs text-muted">{info.agent.description ?? info.clientName}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Badge tone={info.authenticated ? 'success' : 'warning'}>
              {info.authenticated ? 'Verified' : 'Limited'}
            </Badge>
            {info.authenticated ? (
              <Button size="sm" variant="ghost" icon={<LogOut className="h-3.5 w-3.5" />} onClick={signOut}>
                Sign out
              </Button>
            ) : null}
          </div>
        </header>

        {info.locked ? (
          <div className="mx-auto mt-16 w-full max-w-sm space-y-4 rounded-xl border border-line bg-surface p-6">
            <div className="text-center">
              <Lock className="mx-auto mb-2 h-5 w-5 text-muted" />
              <h2 className="text-base font-semibold">This agent is private</h2>
              <p className="mt-1 text-sm text-muted">
                {needsEmailCode
                  ? 'Enter your email to get a sign-in code.'
                  : info.accountMode
                    ? 'Sign in to your account to continue.'
                    : 'Enter the password from your invitation.'}
              </p>
            </div>
            {info.accountMode ? (
              <p className="text-center text-sm text-muted">
                Open this link again from a signed-in Lumo session, or ask for a new invitation.
              </p>
            ) : needsEmailCode ? (
              <div className="space-y-2">
                <Input type="email" placeholder="you@example.com" value={email} onChange={(event) => setEmail(event.target.value)} />
                <div className="flex gap-2">
                  <Button size="sm" onClick={requestCode} disabled={!email}>Send code</Button>
                  <Input placeholder="6-digit code" value={code} onChange={(event) => setCode(event.target.value)} />
                  <Button size="sm" variant="primary" onClick={verifyCode} disabled={!email || !code}>Verify</Button>
                </div>
                {otpSent ? <p className="text-xs text-muted">{otpSent}</p> : null}
              </div>
            ) : (
              <div className="space-y-2">
                <Input type="password" placeholder="Password" value={password} onChange={(event) => setPassword(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') void unlock(); }} />
                <Button variant="primary" className="w-full" onClick={unlock} disabled={!password}>Unlock</Button>
              </div>
            )}
            {authError ? <p className="text-sm text-danger">{authError}</p> : null}
          </div>
        ) : (
          <>
            <div className="flex-1 space-y-4 overflow-y-auto py-5">
              {messages.map((message, index) => (
                <div key={index} className={message.role === 'user' ? 'flex justify-end' : 'flex justify-start'}>
                  <div
                    className={
                      message.role === 'user'
                        ? 'max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm px-4 py-2.5 text-sm text-ink'
                        : 'max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-bl-sm border border-line bg-surface px-4 py-2.5 text-sm'
                    }
                    style={message.role === 'user' ? { backgroundColor: accent } : undefined}
                  >
                    {message.content}
                  </div>
                </div>
              ))}
              {sending ? <p className="text-xs text-muted">{info.agent.name} is working…</p> : null}
              <div ref={endRef} />
            </div>
            {chatError ? <p className="pb-2 text-sm text-danger">{chatError}</p> : null}
            <div className="sticky bottom-0 border-t border-line bg-canvas/95 pb-2 pt-3 backdrop-blur">
              <div className="flex items-end gap-2">
                <textarea
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault();
                      void send();
                    }
                  }}
                  rows={1}
                  placeholder="Write a message…"
                  className="max-h-40 min-h-[46px] flex-1 resize-none rounded-xl border border-line bg-surface px-3 py-3 text-sm outline-none focus:border-primary/60"
                />
                <Button variant="primary" size="icon" disabled={!draft.trim() || sending} onClick={send} aria-label="Send message">
                  <ArrowUp className="h-4 w-4" />
                </Button>
              </div>
              <p className="mt-2 flex items-center gap-1 text-[11px] text-muted">
                <ShieldCheck className="h-3 w-3" />
                {info.authenticated
                  ? 'Actions that need your approval show a code. Reply APPROVE <code> to confirm.'
                  : 'Verify your identity to let this agent use your connected services.'}
                {info.accessMode === 'public' ? <Mail className="ml-2 h-3 w-3" /> : null}
              </p>
            </div>
          </>
        )}
      </div>
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return <div className="min-h-dvh bg-canvas text-fg">{children}</div>;
}
