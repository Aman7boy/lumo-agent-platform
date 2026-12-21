import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Laptop, KeyRound, Loader2, LogOut, MailWarning, ShieldCheck, ShieldOff, Smartphone } from 'lucide-react';
import { api, formatDateTime, timeAgo } from '../lib/api';
import { useAuth } from '../lib/auth';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Field,
  Input,
  LoadingBlock,
  cn,
  useToast,
} from '../components/ui';

interface SessionView {
  id: string;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  current: boolean;
  mfaVerified: boolean;
}

interface LoginAttempt {
  id: string;
  created_at: string;
  success: boolean;
  reason: string | null;
  ip: string | null;
  user_agent: string | null;
}

interface SecurityEvent {
  id: string;
  created_at: string;
  type: string;
  severity: 'info' | 'warning' | 'critical';
  ip: string | null;
}

function describeDevice(userAgent: string | null): { label: string; mobile: boolean } {
  const ua = userAgent ?? '';
  const mobile = /Mobile|Android|iPhone|iPad/i.test(ua);
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Chrome\//.test(ua)
      ? 'Chrome'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Unknown browser';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /Mac OS X/.test(ua)
      ? 'macOS'
      : /Android/.test(ua)
        ? 'Android'
        : /iPhone|iPad/.test(ua)
          ? 'iOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return { label: os ? `${browser} on ${os}` : browser, mobile };
}

export function EmailVerificationBanner() {
  const { me, refresh } = useAuth();
  const { push } = useToast();
  const [sending, setSending] = useState(false);
  const [devToken, setDevToken] = useState<string | null>(null);
  if (!me?.user || me.user.emailVerified) return null;
  const email = me.user.email;

  const resend = async () => {
    setSending(true);
    try {
      const result = await api<{ emailSent?: boolean; alreadyVerified?: boolean; devToken?: string }>(
        '/auth/verify-email/resend',
        { method: 'POST', body: {} },
      );
      if (result.alreadyVerified) {
        await refresh();
        push({ tone: 'success', title: 'Your email is already verified' });
        return;
      }
      setDevToken(result.devToken ?? null);
      push({
        tone: 'success',
        title: 'Verification link sent',
        description: result.emailSent ? `Check ${email}.` : 'Email delivery is not configured; use the link below.',
      });
    } catch (error) {
      push({ tone: 'error', title: 'Could not send the link', description: (error as Error).message });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="rounded-xl border border-warning/30 bg-warning/[0.06] px-4 py-3">
      <div className="flex flex-wrap items-start gap-2 text-[12.5px] text-fg">
        <MailWarning className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <p className="font-medium">Verify your email address</p>
          <p className="mt-0.5 text-muted">
            We sent a confirmation link to {me.user.email}. Verify it to secure account recovery
            {me.platform?.requireEmailVerification ? ' and unlock the workspace — verification is required on this platform.' : '.'}
          </p>
          {devToken ? (
            <a href={`/verify-email?token=${encodeURIComponent(devToken)}`} className="mt-1 inline-block text-[11.5px] font-medium text-primary hover:underline">
              Open the verification link (development only)
            </a>
          ) : null}
        </div>
        <Button variant="outline" size="sm" loading={sending} onClick={resend}>
          Resend link
        </Button>
      </div>
    </div>
  );
}

export function SecuritySettings() {
  const { me, refresh } = useAuth();
  const { push } = useToast();
  const queryClient = useQueryClient();

  const sessions = useQuery<{ sessions: SessionView[] }>({
    queryKey: ['auth', 'sessions'],
    queryFn: () => api('/auth/sessions'),
  });
  const mfa = useQuery<{ enabled: boolean; recoveryCodesRemaining: number }>({
    queryKey: ['auth', 'mfa'],
    queryFn: () => api('/auth/mfa'),
  });
  const activity = useQuery<{ attempts: LoginAttempt[]; events: SecurityEvent[] }>({
    queryKey: ['auth', 'login-activity'],
    queryFn: () => api('/auth/login-activity?limit=25'),
  });

  const [setup, setSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [code, setCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [disableOpen, setDisableOpen] = useState(false);

  const refreshSecurity = async () => {
    await queryClient.invalidateQueries({ queryKey: ['auth'] });
    await refresh();
  };

  const startSetup = useMutation({
    mutationFn: () => api<{ secret: string; otpauthUri: string }>('/auth/mfa/setup', { method: 'POST', body: {} }),
    onSuccess: (data) => {
      setSetup(data);
      setCode('');
      setRecoveryCodes(null);
    },
    onError: (error) => push({ tone: 'error', title: 'Could not start two-factor setup', description: (error as Error).message }),
  });

  const enableMfa = useMutation({
    mutationFn: () => api<{ recoveryCodes: string[] }>('/auth/mfa/enable', { method: 'POST', body: { code: code.trim() } }),
    onSuccess: async (data) => {
      setRecoveryCodes(data.recoveryCodes);
      setSetup(null);
      setCode('');
      await refreshSecurity();
      push({ tone: 'success', title: 'Two-factor authentication enabled', description: 'Store your recovery codes somewhere safe.' });
    },
    onError: (error) => push({ tone: 'error', title: 'That code was not accepted', description: (error as Error).message }),
  });

  const disableMfa = useMutation({
    mutationFn: (body: { password: string; code: string }) => api('/auth/mfa/disable', { method: 'POST', body }),
    onSuccess: async () => {
      setDisableOpen(false);
      await refreshSecurity();
      push({ tone: 'success', title: 'Two-factor authentication disabled' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not disable two-factor', description: (error as Error).message }),
  });

  const revokeSession = useMutation({
    mutationFn: (id: string) => api(`/auth/sessions/${id}`, { method: 'DELETE' }),
    onSuccess: async () => {
      await sessions.refetch();
      push({ tone: 'success', title: 'Session revoked' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not revoke session', description: (error as Error).message }),
  });

  const revokeOthers = useMutation({
    mutationFn: () => api<{ revoked: number }>('/auth/sessions/revoke-others', { method: 'POST', body: {} }),
    onSuccess: async (data) => {
      await sessions.refetch();
      push({ tone: 'success', title: 'Other sessions signed out', description: `${data.revoked} session${data.revoked === 1 ? '' : 's'} revoked.` });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not sign out other sessions', description: (error as Error).message }),
  });

  const unverified = me?.user && !me.user.emailVerified;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader
          title="Two-factor authentication"
          description="Require an authenticator code in addition to your password when signing in."
          action={
            mfa.data?.enabled ? (
              <Badge tone="success">Enabled</Badge>
            ) : (
              <Badge tone="warning">Not enabled</Badge>
            )
          }
        />
        <CardBody className="space-y-4">
          {mfa.isLoading ? (
            <LoadingBlock lines={2} />
          ) : mfa.data?.enabled ? (
            <>
              <p className="flex items-center gap-2 text-[12.5px] text-muted">
                <ShieldCheck className="h-4 w-4 text-success" />
                Sign-ins require a code from your authenticator app. Recovery codes remaining:{' '}
                <span className="font-medium text-fg">{mfa.data.recoveryCodesRemaining}</span>
              </p>
              {mfa.data.recoveryCodesRemaining === 0 ? (
                <p className="rounded-lg border border-warning/30 bg-warning/[0.06] px-3 py-2 text-[11.5px] text-warning">
                  You have used every recovery code. Disable and re-enable two-factor to generate a new set.
                </p>
              ) : null}
              {disableOpen ? (
                <form
                  className="grid gap-3 rounded-lg border border-line bg-elevated/40 p-3 sm:grid-cols-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const form = new FormData(event.currentTarget);
                    disableMfa.mutate({
                      password: String(form.get('password') ?? ''),
                      code: String(form.get('code') ?? ''),
                    });
                  }}
                >
                  <Field label="Password">
                    <Input name="password" type="password" required autoComplete="current-password" />
                  </Field>
                  <Field label="Authenticator or recovery code">
                    <Input name="code" required autoComplete="one-time-code" />
                  </Field>
                  <div className="flex gap-2 sm:col-span-2">
                    <Button type="submit" variant="danger" loading={disableMfa.isPending}>
                      Disable two-factor
                    </Button>
                    <Button type="button" variant="ghost" onClick={() => setDisableOpen(false)}>
                      Cancel
                    </Button>
                  </div>
                </form>
              ) : (
                <Button variant="outline" icon={<ShieldOff className="h-4 w-4" />} onClick={() => setDisableOpen(true)}>
                  Disable two-factor
                </Button>
              )}
            </>
          ) : setup ? (
            <div className="space-y-3">
              <p className="text-[12.5px] text-muted">
                Add this secret to your authenticator app (Google Authenticator, 1Password, Authy), then enter the generated
                code to confirm.
              </p>
              <div className="rounded-lg border border-line bg-elevated/40 p-3">
                <p className="font-mono text-[11px] uppercase tracking-wide text-muted">Setup secret</p>
                <p className="mt-1 break-all font-mono text-[13px] text-fg">{setup.secret}</p>
                <a href={setup.otpauthUri} className="mt-2 inline-block text-[11.5px] font-medium text-primary hover:underline">
                  Open in authenticator app
                </a>
              </div>
              <form
                className="flex flex-wrap items-end gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  enableMfa.mutate();
                }}
              >
                <div className="w-40">
                  <Field label="6-digit code">
                    <Input
                      value={code}
                      onChange={(event) => setCode(event.target.value)}
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      placeholder="123456"
                      required
                    />
                  </Field>
                </div>
                <Button type="submit" variant="primary" loading={enableMfa.isPending}>
                  Confirm and enable
                </Button>
                <Button type="button" variant="ghost" onClick={() => setSetup(null)}>
                  Cancel
                </Button>
              </form>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <Button
                variant="primary"
                icon={<KeyRound className="h-4 w-4" />}
                loading={startSetup.isPending}
                onClick={() => startSetup.mutate()}
              >
                Set up two-factor
              </Button>
              <span className="text-[11.5px] text-muted">Takes about a minute with any authenticator app.</span>
            </div>
          )}

          {recoveryCodes ? (
            <div className="rounded-lg border border-line bg-canvas p-3">
              <p className="text-[12px] font-medium text-fg">Recovery codes</p>
              <p className="mt-0.5 text-[11.5px] text-muted">
                Each code works once. Store them somewhere safe — they are only shown now.
              </p>
              <div className="mt-2 grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                {recoveryCodes.map((value) => (
                  <code key={value} className="rounded border border-line bg-surface px-2 py-1 text-center font-mono text-[11.5px]">
                    {value}
                  </code>
                ))}
              </div>
              <Button className="mt-3" variant="outline" size="sm" onClick={() => setRecoveryCodes(null)}>
                I have saved them
              </Button>
            </div>
          ) : null}
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="Active sessions"
          description="Devices currently signed in to your account."
          action={
            <Button
              variant="outline"
              size="sm"
              loading={revokeOthers.isPending}
              onClick={() => revokeOthers.mutate()}
              disabled={(sessions.data?.sessions.length ?? 0) < 2}
            >
              Sign out other sessions
            </Button>
          }
        />
        <CardBody className="p-0">
          {sessions.isLoading ? (
            <div className="p-4">
              <LoadingBlock lines={3} />
            </div>
          ) : (sessions.data?.sessions ?? []).length === 0 ? (
            <p className="px-5 py-8 text-center text-[12px] text-muted">No active sessions.</p>
          ) : (
            <ul className="divide-y divide-line/60">
              {(sessions.data?.sessions ?? []).map((session) => {
                const device = describeDevice(session.userAgent);
                return (
                  <li key={session.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
                    <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-elevated/50 text-muted">
                      {device.mobile ? <Smartphone className="h-4 w-4" /> : <Laptop className="h-4 w-4" />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="flex items-center gap-2 text-[12.5px] font-medium text-fg">
                        {device.label}
                        {session.current ? <Badge tone="accent">This device</Badge> : null}
                        {session.mfaVerified ? <Badge tone="success">2FA</Badge> : null}
                      </p>
                      <p className="text-[11.5px] text-muted">
                        {session.ip ?? 'Unknown IP'} · last active {timeAgo(session.lastSeenAt)} · signed in{' '}
                        {formatDateTime(session.createdAt)}
                      </p>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<LogOut className="h-3.5 w-3.5" />}
                      onClick={() => revokeSession.mutate(session.id)}
                    >
                      Revoke
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Recent sign-in activity" description="Successful and failed attempts, plus security events on your account." />
        <CardBody className="space-y-4">
          {unverified ? (
            <p className="rounded-lg border border-warning/30 bg-warning/[0.06] px-3 py-2 text-[11.5px] text-warning">
              Your email is not verified yet. Use the banner at the top of Settings to send a new link.
            </p>
          ) : null}
          {activity.isLoading ? (
            <LoadingBlock lines={3} />
          ) : (
            <div className="grid gap-4 lg:grid-cols-2">
              <div>
                <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted">Sign-in attempts</p>
                {(activity.data?.attempts ?? []).length === 0 ? (
                  <p className="text-[12px] text-muted">No attempts recorded yet.</p>
                ) : (
                  <ul className="space-y-1.5">
                    {(activity.data?.attempts ?? []).map((attempt) => (
                      <li key={attempt.id} className="flex items-center gap-2 text-[12px]">
                        <span
                          className={cn(
                            'h-1.5 w-1.5 shrink-0 rounded-full',
                            attempt.success ? 'bg-success' : 'bg-danger',
                          )}
                        />
                        <span className={attempt.success ? 'text-fg' : 'text-danger'}>
                          {attempt.success ? 'Signed in' : `Failed (${(attempt.reason ?? 'unknown').replace(/_/g, ' ')})`}
                        </span>
                        <span className="ml-auto font-mono text-[10.5px] text-muted/70">{formatDateTime(attempt.created_at)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted">Security events</p>
                {(activity.data?.events ?? []).length === 0 ? (
                  <p className="text-[12px] text-muted">No security events recorded yet.</p>
                ) : (
                  <ul className="space-y-1.5">
                    {(activity.data?.events ?? []).map((event) => (
                      <li key={event.id} className="flex items-center gap-2 text-[12px]">
                        <Badge tone={event.severity === 'critical' ? 'danger' : event.severity === 'warning' ? 'warning' : 'neutral'}>
                          {event.type.replace(/[._]/g, ' ')}
                        </Badge>
                        <span className="ml-auto font-mono text-[10.5px] text-muted/70">{formatDateTime(event.created_at)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
          {activity.isFetching && !activity.isLoading ? (
            <p className="flex items-center gap-1.5 text-[11px] text-muted">
              <Loader2 className="h-3 w-3 animate-spin" /> Refreshing
            </p>
          ) : null}
        </CardBody>
      </Card>
    </div>
  );
}
