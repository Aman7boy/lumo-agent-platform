import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Bot, Check, Circle, ShieldCheck } from 'lucide-react';
import { api } from '../lib/api';
import { Button, Input, LoadingBlock } from '../components/ui';

interface OnboardingInfo {
  usable: boolean;
  reason: string | null;
  status: string;
  email: string | null;
  agent: { name: string; description: string | null; avatarColor: string };
  clientName: string;
  deploymentName: string;
  requiredIntegrations: string[];
  recommendedIntegrations: string[];
  permissions: string[];
  expiresAt: string;
}

export default function OnboardPage() {
  const { token = '' } = useParams();
  const navigate = useNavigate();
  const [info, setInfo] = useState<OnboardingInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [verified, setVerified] = useState(false);
  const [emailVerified, setEmailVerified] = useState(false);
  const [emailNote, setEmailNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    api<OnboardingInfo>(`/public/delivery/onboarding/${token}`)
      .then((data) => {
        setInfo(data);
        setEmail(data.email ?? '');
        if (data.status === 'verified' || data.status === 'completed') setVerified(true);
      })
      .catch((loadError) => setError((loadError as Error).message));
  }, [token]);

  const verify = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ emailVerified: boolean; emailVerificationSkipped: boolean }>(
        `/public/delivery/onboarding/${token}/verify`,
        { method: 'POST', body: { email, code: code || undefined } },
      );
      setVerified(true);
      setEmailVerified(result.emailVerified);
      if (result.emailVerificationSkipped) {
        setEmailNote('Email delivery is not configured on this server, so the invitation link itself is the proof of access.');
      } else if (!result.emailVerified) {
        setEmailNote('Email recorded. Add the code from the email to prove ownership.');
      } else {
        setEmailNote('Email verified.');
      }
    } catch (verifyError) {
      setError((verifyError as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const complete = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ channelKey: string; linkUrl: string }>(`/public/delivery/onboarding/${token}/complete`, {
        method: 'POST',
      });
      setDone(result.channelKey);
      setTimeout(() => navigate(`/a/${result.channelKey}`), 900);
    } catch (completeError) {
      setError((completeError as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (error && !info) {
    return (
      <Frame>
        <h1 className="text-lg font-semibold">This invitation is not available</h1>
        <p className="mt-2 text-sm text-muted">{error}</p>
      </Frame>
    );
  }
  if (!info) return <Frame><LoadingBlock /></Frame>;
  if (!info.usable) {
    return (
      <Frame>
        <h1 className="text-lg font-semibold">Setup cannot continue</h1>
        <p className="mt-2 text-sm text-muted">{info.reason ?? 'This invitation is no longer active.'}</p>
      </Frame>
    );
  }

  return (
    <Frame>
      <div className="mb-6 flex items-center gap-3">
        <span className="flex h-11 w-11 items-center justify-center rounded-xl text-ink" style={{ backgroundColor: info.agent.avatarColor }}>
          <Bot className="h-5 w-5" />
        </span>
        <div>
          <p className="text-xs uppercase tracking-wide text-muted">{info.clientName}</p>
          <h1 className="text-lg font-semibold">Your AI agent is ready</h1>
          <p className="text-sm text-muted">{info.agent.name} · {info.deploymentName}</p>
        </div>
      </div>

      <ol className="space-y-4">
        <Step index={1} title="Verify your identity" done={verified}>
          {verified ? (
            <p className="text-sm text-muted">{emailNote ?? `Verified as ${email}.`}</p>
          ) : (
            <div className="space-y-2">
              <Input type="email" placeholder="you@example.com" value={email} onChange={(event) => setEmail(event.target.value)} />
              <div className="flex gap-2">
                <Input placeholder="Email code (if you have one)" value={code} onChange={(event) => setCode(event.target.value)} />
                <Button variant="primary" size="sm" loading={busy} disabled={!email} onClick={verify}>
                  Verify
                </Button>
              </div>
              <p className="text-xs text-muted">
                The invitation link is private. A code proves you own the email address as well.
              </p>
            </div>
          )}
        </Step>

        <Step index={2} title="Connect your services" done={verified} muted>
          <p className="text-sm text-muted">
            {info.requiredIntegrations.length
              ? 'This agent needs these services:'
              : 'This agent does not need any services to start.'}
          </p>
          {info.requiredIntegrations.length ? (
            <ul className="mt-2 space-y-1 text-sm">
              {info.requiredIntegrations.map((item) => (
                <li key={item} className="flex items-center gap-2"><Circle className="h-3 w-3 text-warning" /> {item}</li>
              ))}
            </ul>
          ) : null}
          {info.recommendedIntegrations.length ? (
            <p className="mt-2 text-xs text-muted">Recommended: {info.recommendedIntegrations.join(', ')}</p>
          ) : null}
          <p className="mt-2 text-xs text-muted">
            Service connections are authorized from the workspace that owns them. The agent never sees your passwords.
          </p>
        </Step>

        <Step index={3} title="Review permissions" done={verified} muted>
          {info.permissions.length ? (
            <ul className="space-y-1 text-sm">
              {info.permissions.map((item) => (
                <li key={item} className="flex items-start gap-2"><ShieldCheck className="mt-0.5 h-3.5 w-3.5 text-primary" /> {item}</li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted">Actions that need your approval will ask first. Nothing is sent or changed silently.</p>
          )}
        </Step>

        <Step index={4} title="Start chatting" done={Boolean(done)}>
          <Button variant="primary" loading={busy} disabled={!verified || Boolean(done)} onClick={complete}>
            {done ? 'Opening your agent…' : 'Finish setup'}
          </Button>
        </Step>
      </ol>

      {error ? <p className="mt-4 text-sm text-danger">{error}</p> : null}
    </Frame>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-dvh items-start justify-center bg-canvas px-4 py-12">
      <div className="w-full max-w-lg rounded-xl border border-line bg-surface p-6">{children}</div>
    </div>
  );
}

function Step({ index, title, done, muted, children }: { index: number; title: string; done: boolean; muted?: boolean; children: React.ReactNode }) {
  return (
    <li className={muted && !done ? 'opacity-70' : ''}>
      <div className="mb-2 flex items-center gap-2">
        <span className={`flex h-6 w-6 items-center justify-center rounded-full border text-[11px] ${done ? 'border-primary/40 bg-primary/10 text-primary' : 'border-line text-muted'}`}>
          {done ? <Check className="h-3.5 w-3.5" /> : index}
        </span>
        <p className="text-sm font-medium">{title}</p>
      </div>
      <div className="pl-8">{children}</div>
    </li>
  );
}
