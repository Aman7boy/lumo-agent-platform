import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CheckCircle2, Loader2, MailCheck, ShieldAlert } from 'lucide-react';
import { api } from '../lib/api';
import { useBrandName } from '../lib/brand';
import { AuthShell, FormError } from './auth';
import { Button, Field, Input } from '../components/ui';

export function VerifyEmailPage() {
  const [params] = useSearchParams();
  const brandName = useBrandName();
  const token = params.get('token');
  const [state, setState] = useState<'idle' | 'working' | 'done' | 'error'>('idle');
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!token) {
      setState('error');
      setMessage('This link is missing its verification token. Request a new one from Settings.');
      return;
    }
    setState('working');
    api<{ email: string }>('/auth/verify-email', { method: 'POST', body: { token } })
      .then(() => {
        setState('done');
        setMessage('Your email address is verified.');
      })
      .catch((error) => {
        setState('error');
        setMessage((error as Error).message);
      });
  }, [token]);

  return (
    <AuthShell
      title="Email verification"
      subtitle={`Confirm the address on your ${brandName} account.`}
      footer={
        <Link to="/app" className="font-medium text-primary hover:underline">
          Go to your workspace
        </Link>
      }
    >
      <div className="space-y-4">
        {state === 'working' ? (
          <p className="flex items-center gap-2 text-[13px] text-muted">
            <Loader2 className="h-4 w-4 animate-spin" /> Verifying your email…
          </p>
        ) : null}
        {state === 'done' ? (
          <div className="flex items-start gap-2 rounded-lg border border-success/30 bg-success/5 px-3 py-2.5 text-[12.5px] text-fg">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />
            <span>{message}</span>
          </div>
        ) : null}
        {state === 'error' ? (
          <div className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2.5 text-[12.5px] text-danger">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{message}</span>
          </div>
        ) : null}
        {state === 'done' ? (
          <Link to="/login">
            <Button variant="primary" className="w-full">
              Sign in
            </Button>
          </Link>
        ) : null}
      </div>
    </AuthShell>
  );
}

export function ForgotPasswordPage() {
  const brandName = useBrandName();
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [devToken, setDevToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const result = await api<{ devToken?: string }>('/auth/me/forgot-password', {
        method: 'POST',
        body: { email: email.trim() },
      });
      setDevToken(result.devToken ?? null);
      setSent(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell
      title="Reset your password"
      subtitle="Enter the email on your account and we'll send a reset link."
      footer={
        <Link to="/login" className="font-medium text-primary hover:underline">
          Back to sign in
        </Link>
      }
    >
      {sent ? (
        <div className="space-y-3">
          <div className="flex items-start gap-2 rounded-lg border border-line bg-elevated/50 px-3 py-2.5 text-[12.5px] text-fg">
            <MailCheck className="mt-0.5 h-4 w-4 shrink-0 text-success" />
            <span>
              If an account exists for {email}, a reset link is on its way. The link expires in 60 minutes.
            </span>
          </div>
          {devToken ? (
            <a
              href={`/reset-password?token=${encodeURIComponent(devToken)}`}
              className="block text-[12px] font-medium text-primary hover:underline"
            >
              Open the reset link (development only — email delivery is not configured)
            </a>
          ) : null}
          <Button variant="outline" className="w-full" onClick={() => setSent(false)}>
            Use a different email
          </Button>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <Field label="Email address" htmlFor="email">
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
          <FormError message={error} />
          <Button type="submit" variant="primary" className="w-full" loading={loading}>
            Send reset link
          </Button>
        </form>
      )}
    </AuthShell>
  );
}

export function ResetPasswordPage() {
  const [params] = useSearchParams();
  const brandName = useBrandName();
  const token = params.get('token') ?? '';
  const [valid, setValid] = useState<boolean | null>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!token) {
      setValid(false);
      return;
    }
    api<{ valid: boolean }>(`/auth/me/reset-password/validate?token=${encodeURIComponent(token)}`)
      .then((result) => setValid(result.valid))
      .catch(() => setValid(false));
  }, [token]);

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const newPassword = String(form.get('newPassword') ?? '');
    const confirm = String(form.get('confirm') ?? '');
    if (newPassword !== confirm) {
      setError('Those passwords do not match');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      await api('/auth/me/reset-password', { method: 'POST', body: { token, newPassword } });
      setDone(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell
      title="Choose a new password"
      subtitle={`Set a new password for your ${brandName} account. All sessions will be signed out.`}
      footer={
        <Link to="/login" className="font-medium text-primary hover:underline">
          Back to sign in
        </Link>
      }
    >
      {valid === null ? (
        <p className="flex items-center gap-2 text-[13px] text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Checking your reset link…
        </p>
      ) : !valid ? (
        <div className="space-y-3">
          <div className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12.5px] text-danger">
            This reset link is invalid or has expired. Request a new one.
          </div>
          <Link to="/forgot-password">
            <Button variant="primary" className="w-full">
              Request a new link
            </Button>
          </Link>
        </div>
      ) : done ? (
        <div className="space-y-3">
          <div className="flex items-start gap-2 rounded-lg border border-success/30 bg-success/5 px-3 py-2.5 text-[12.5px] text-fg">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />
            <span>Your password has been changed. Sign in with your new password.</span>
          </div>
          <Link to="/login">
            <Button variant="primary" className="w-full">
              Sign in
            </Button>
          </Link>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <Field label="New password" description="At least 8 characters.">
            <Input name="newPassword" type="password" required minLength={8} autoComplete="new-password" />
          </Field>
          <Field label="Confirm new password">
            <Input name="confirm" type="password" required minLength={8} autoComplete="new-password" />
          </Field>
          <FormError message={error} />
          <Button type="submit" variant="primary" className="w-full" loading={loading}>
            Update password
          </Button>
        </form>
      )}
    </AuthShell>
  );
}
