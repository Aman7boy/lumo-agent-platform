import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  ArrowRight,
  Bot,
  Check,
  Database,
  KeyRound,
  Loader2,
  Lock,
  ShieldCheck,
  Sparkles,
  Workflow,
} from 'lucide-react';
import { api, forgetCsrfToken, rememberCsrfToken, storeOrgId } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useBrandName } from '../lib/brand';
import { Button, Field, Input, ThemeToggle, cn } from '../components/ui';
import { Logo } from '../components/layout';

export function AuthShell({
  title,
  subtitle,
  children,
  footer,
}: {
  title: string;
  subtitle: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="grid min-h-dvh bg-canvas lg:grid-cols-[1fr_1.05fr]">
      <div className="relative hidden overflow-hidden bg-primary p-10 text-on-primary lg:flex lg:flex-col">
        <div className="pointer-events-none absolute inset-0 grid-lines-dark opacity-40 [mask-image:radial-gradient(ellipse_70%_60%_at_50%_40%,black,transparent)]" />
        <div className="pointer-events-none absolute -left-24 top-1/3 h-80 w-80 rounded-full bg-on-primary/10 blur-[120px]" />
        <Link to="/" className="relative text-white dark:text-white">
          <Logo />
        </Link>
        <div className="relative mt-auto max-w-md animate-rise-in">
          <h2 className="text-4xl font-semibold leading-[1.08] tracking-[-0.03em] text-on-primary">
            One workspace for every <span className="font-display font-normal italic">agent</span> you build.
          </h2>
          <p className="mt-4 text-[14px] leading-relaxed text-on-primary/70">
            Bring your own provider keys, attach real tools, index your own documents and deploy to any channel — with tenant
            isolation enforced in the database, not the UI.
          </p>
          <ul className="mt-8 space-y-3">
            {[
              { icon: <Sparkles className="h-3.5 w-3.5" />, text: 'Any AI provider, model per agent' },
              { icon: <Bot className="h-3.5 w-3.5" />, text: 'Human approval for sensitive tools' },
              { icon: <Database className="h-3.5 w-3.5" />, text: 'pgvector knowledge and memory' },
              { icon: <Workflow className="h-3.5 w-3.5" />, text: 'Scheduled and webhook automations' },
              { icon: <ShieldCheck className="h-3.5 w-3.5" />, text: 'Encrypted credentials, audit logs' },
            ].map((item) => (
              <li key={item.text} className="flex items-center gap-3 text-[13.5px] text-on-primary/80">
                <span className="flex h-7 w-7 items-center justify-center rounded-full bg-on-primary text-primary shadow-sm">
                  {item.icon}
                </span>
                {item.text}
              </li>
            ))}
          </ul>
        </div>
        <p className="relative mt-10 font-mono text-[10.5px] uppercase tracking-[0.18em] text-on-primary/40">
          Multi-tenant · RLS enforced · Provider agnostic
        </p>
      </div>

      <div className="relative flex flex-col px-5 py-8 sm:px-10 lg:bg-surface">
        <div className="absolute right-5 top-5 sm:right-10">
          <ThemeToggle />
        </div>
        <div className="lg:hidden">
          <Link to="/">
            <Logo />
          </Link>
        </div>
        <div className="animate-fade-up mx-auto flex w-full max-w-sm flex-1 flex-col justify-center py-10">
          <h1 className="text-2xl font-semibold tracking-tight text-fg">{title}</h1>
          <p className="mt-1.5 text-[13px] leading-relaxed text-muted">{subtitle}</p>
          <div className="mt-7">{children}</div>
          {footer ? <div className="mt-6 text-[12.5px] text-muted">{footer}</div> : null}
        </div>
      </div>
    </div>
  );
}

export function FormError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12.5px] leading-relaxed text-danger">
      {message}
    </div>
  );
}

export function LoginPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { refresh, me } = useAuth();
  const brandName = useBrandName();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [challenge, setChallenge] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const next = params.get('next') || '/app';

  useEffect(() => {
    if (me?.user) navigate(next, { replace: true });
  }, [me?.user, navigate, next]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setLoading(true);
    setError(null);
    forgetCsrfToken();
    try {
      const result = await api<{ currentOrgId?: string | null; mfaRequired?: boolean; challengeToken?: string; csrfToken?: string }>(
        '/auth/login',
        { method: 'POST', body: { email: email.trim(), password } },
      );
      if (result.mfaRequired) {
        setChallenge(result.challengeToken ?? null);
        setError(null);
        return;
      }
      if (result.csrfToken) rememberCsrfToken(result.csrfToken);
      if (result.currentOrgId) storeOrgId(result.currentOrgId);
      await refresh();
      navigate(next, { replace: true });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const verifySecondFactor = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!challenge) return;
    setLoading(true);
    setError(null);
    try {
      const result = await api<{ currentOrgId: string | null; csrfToken?: string }>('/auth/mfa/challenge', {
        method: 'POST',
        body: { challengeToken: challenge, code: code.trim() },
      });
      if (result.csrfToken) rememberCsrfToken(result.csrfToken);
      if (result.currentOrgId) storeOrgId(result.currentOrgId);
      await refresh();
      navigate(next, { replace: true });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  if (challenge) {
    return (
      <AuthShell
        title="Two-factor authentication"
        subtitle={`Enter the code from your authenticator app to finish signing in to ${brandName}.`}
        footer={
          <button
            type="button"
            className="font-medium text-primary hover:underline"
            onClick={() => {
              setChallenge(null);
              setCode('');
              setError(null);
            }}
          >
            Use a different account
          </button>
        }
      >
        <form onSubmit={verifySecondFactor} className="space-y-4">
          <Field label="Authentication code" htmlFor="totp" description="6-digit code, or one of your recovery codes.">
            <Input
              id="totp"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              required
              placeholder="123456"
            />
          </Field>
          <FormError message={error} />
          <Button type="submit" variant="primary" className="w-full" loading={loading}>
            Verify and sign in
          </Button>
        </form>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title={`Sign in to ${brandName}`}
      subtitle="Continue to your agents, conversations and workspace settings."
      footer={
        <>
          New to {brandName}?{' '}
          <Link to="/register" className="font-medium text-primary hover:underline">
            Create a workspace
          </Link>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label="Work email" htmlFor="email">
          <Input
            id="email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="you@company.com"
          />
        </Field>
        <Field label="Password" htmlFor="password">
          <Input
            id="password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="••••••••"
          />
        </Field>
        <div className="flex justify-end">
          <Link to="/forgot-password" className="text-[11.5px] font-medium text-primary hover:underline">
            Forgot password?
          </Link>
        </div>
        <FormError message={error} />
        <Button type="submit" variant="primary" className="w-full" loading={loading}>
          Sign in
        </Button>
      </form>
    </AuthShell>
  );
}

export function RegisterPage() {
  const navigate = useNavigate();
  const { refresh, me } = useAuth();
  const [form, setForm] = useState({ name: '', email: '', password: '', workspaceName: '' });
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (me?.user && me.workspaces.length) navigate('/app', { replace: true });
  }, [me?.user, me?.workspaces.length, navigate]);

  const update = (key: keyof typeof form) => (event: React.ChangeEvent<HTMLInputElement>) =>
    setForm((current) => ({ ...current, [key]: event.target.value }));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setLoading(true);
    setError(null);
    forgetCsrfToken();
    try {
      const result = await api<{ currentOrgId: string | null; csrfToken?: string }>('/auth/register', {
        method: 'POST',
        body: {
          name: form.name.trim(),
          email: form.email.trim(),
          password: form.password,
          workspaceName: form.workspaceName.trim() || undefined,
        },
      });
      if (result.csrfToken) rememberCsrfToken(result.csrfToken);
      if (result.currentOrgId) storeOrgId(result.currentOrgId);
      await refresh();
      navigate('/app', { replace: true });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell
      title="Create your workspace"
      subtitle="Start free. Add your own AI provider key and build your first agent in minutes."
      footer={
        <>
          Already have an account?{' '}
          <Link to="/login" className="font-medium text-primary hover:underline">
            Sign in
          </Link>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-3.5">
        <Field label="Your name" htmlFor="name">
          <Input id="name" required minLength={2} value={form.name} onChange={update('name')} placeholder="Alex Morgan" />
        </Field>
        <Field label="Work email" htmlFor="email">
          <Input
            id="email"
            type="email"
            autoComplete="email"
            required
            value={form.email}
            onChange={update('email')}
            placeholder="you@company.com"
          />
        </Field>
        <Field label="Password" htmlFor="password" hint="8 characters minimum">
          <Input
            id="password"
            type="password"
            autoComplete="new-password"
            required
            minLength={8}
            value={form.password}
            onChange={update('password')}
            placeholder="Choose a strong password"
          />
        </Field>
        <Field label="Workspace name" htmlFor="workspace" description="You can invite teammates and rename this later.">
          <Input
            id="workspace"
            required
            minLength={2}
            value={form.workspaceName}
            onChange={update('workspaceName')}
            placeholder="Northwind Labs"
          />
        </Field>
        <FormError message={error} />
        <Button type="submit" variant="primary" className="w-full" loading={loading}>
          Create account
        </Button>
        <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-muted">
          <Lock className="mt-0.5 h-3 w-3 shrink-0" />
          Provider keys are encrypted with AES-256-GCM and never returned to the browser.
        </p>
      </form>
    </AuthShell>
  );
}

export function OnboardingPage() {
  const { me, refresh, switchWorkspace } = useAuth();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const result = await api<{ organization: { id: string } }>('/orgs', {
        method: 'POST',
        body: { name: name.trim() },
      });
      storeOrgId(result.organization.id);
      await refresh();
      await switchWorkspace(result.organization.id);
      navigate('/app', { replace: true });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-dvh bg-canvas">
      <div className="mx-auto max-w-2xl px-5 py-14">
        <Link to="/">
          <Logo />
        </Link>
        <h1 className="mt-10 text-2xl font-semibold tracking-tight">Create a workspace</h1>
        <p className="mt-1.5 text-[13px] text-muted">
          A workspace holds its own agents, members, providers, knowledge and billing. You can belong to several.
        </p>

        {me?.workspaces.length ? (
          <div className="mt-6 rounded-xl border border-line bg-surface p-4">
            <p className="text-[12px] font-medium uppercase tracking-wide text-muted">Your workspaces</p>
            <div className="mt-2 space-y-1.5">
              {me.workspaces.map((workspace) => (
                <button
                  key={workspace.id}
                  onClick={async () => {
                    await switchWorkspace(workspace.id);
                    navigate('/app');
                  }}
                  className="flex w-full items-center justify-between rounded-lg border border-line px-3 py-2 text-left text-[13px] hover:bg-elevated"
                >
                  <span className="text-fg">{workspace.name}</span>
                  <span className="flex items-center gap-2 text-[11px] text-muted">
                    {workspace.planName}
                    <ArrowRight className="h-3 w-3" />
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : null}

        <form onSubmit={create} className="mt-6 space-y-4 rounded-xl border border-line bg-surface p-5">
          <Field label="Workspace name" htmlFor="workspaceName">
            <Input
              id="workspaceName"
              required
              minLength={2}
              maxLength={80}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Northwind Labs"
            />
          </Field>
          <FormError message={error} />
          <Button type="submit" variant="primary" loading={loading} className="w-full">
            Create workspace
          </Button>
        </form>

        <div className="mt-6 grid gap-3 sm:grid-cols-3">
          {[
            { icon: <KeyRound className="h-3.5 w-3.5" />, title: 'Plans & limits', body: 'New workspaces start on Free.' },
            { icon: <Bot className="h-3.5 w-3.5" />, title: 'Agents', body: 'Build from a template or scratch.' },
            { icon: <ShieldCheck className="h-3.5 w-3.5" />, title: 'Isolation', body: 'PostgreSQL RLS per workspace.' },
          ].map((item) => (
            <div key={item.title} className="rounded-lg border border-line bg-surface p-3">
              <span className="text-primary">{item.icon}</span>
              <p className="mt-2 text-[12px] font-medium text-fg">{item.title}</p>
              <p className="mt-0.5 text-[11px] text-muted">{item.body}</p>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function InvitePage() {
  const { token } = useParams();
  const navigate = useNavigate();
  const { me, refresh, switchWorkspace } = useAuth();
  const [invite, setInvite] = useState<{ email: string; role: string; orgName: string; expiresAt: string; accepted: boolean } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [accepting, setAccepting] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!token) return;
    api<{ email: string; role: string; orgName: string; expiresAt: string; accepted: boolean }>(`/invitations/${token}`)
      .then(setInvite)
      .catch((err) => setError((err as Error).message))
      .finally(() => setLoading(false));
  }, [token]);

  const accept = async () => {
    setAccepting(true);
    setError(null);
    try {
      const result = await api<{ organization: { id: string; name: string } }>(`/invitations/${token}/accept`, {
        method: 'POST',
        body: {},
      });
      await refresh();
      await switchWorkspace(result.organization.id);
      navigate('/app', { replace: true });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setAccepting(false);
    }
  };

  return (
    <AuthShell
      title="Workspace invitation"
      subtitle="Join a workspace to build and run its AI agents."
      footer={
        <Link to="/app" className="font-medium text-primary hover:underline">
          Go to dashboard
        </Link>
      }
    >
      {loading ? (
        <div className="flex items-center gap-2 text-[13px] text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Checking invitation…
        </div>
      ) : error ? (
        <FormError message={error} />
      ) : invite ? (
        <div className="space-y-4">
          <div className="rounded-xl border border-line bg-surface p-4">
            <p className="text-[11px] uppercase tracking-wide text-muted">Workspace</p>
            <p className="mt-0.5 text-[15px] font-medium text-fg">{invite.orgName}</p>
            <dl className="mt-3 space-y-1.5 text-[12.5px]">
              <div className="flex justify-between">
                <dt className="text-muted">Invited email</dt>
                <dd className="text-fg">{invite.email}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-muted">Role</dt>
                <dd className="capitalize text-fg">{invite.role.replace('_', ' ')}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-muted">Expires</dt>
                <dd className="text-fg">{new Date(invite.expiresAt).toLocaleDateString()}</dd>
              </div>
            </dl>
          </div>

          {invite.accepted ? (
            <p className="rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-[12.5px] text-warning">
              This invitation has already been used.
            </p>
          ) : !me?.user ? (
            <div className="space-y-2">
              <div className={cn('rounded-lg border border-line bg-surface px-3 py-2 text-[12.5px] text-muted')}>
                Sign in with <span className="text-fg">{invite.email}</span> to accept this invitation.
              </div>
              <div className="flex gap-2">
                <Link to="/login" className="flex-1">
                  <Button variant="primary" className="w-full">
                    Sign in
                  </Button>
                </Link>
                <Link to="/register" className="flex-1">
                  <Button variant="outline" className="w-full">
                    Create account
                  </Button>
                </Link>
              </div>
            </div>
          ) : me.user.email.toLowerCase() !== invite.email.toLowerCase() ? (
            <p className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12.5px] text-danger">
              You're signed in as {me.user.email}. This invitation is for {invite.email}.
            </p>
          ) : (
            <Button variant="primary" className="w-full" loading={accepting} onClick={accept} icon={<Check className="h-4 w-4" />}>
              Accept invitation
            </Button>
          )}
        </div>
      ) : null}
    </AuthShell>
  );
}
