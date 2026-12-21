import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Building2, KeyRound, LogOut, Save, ShieldCheck, ShieldAlert, User } from 'lucide-react';
import { api, formatDateTime } from '../lib/api';
import { useAuth } from '../lib/auth';
import { EmailVerificationBanner, SecuritySettings } from './security';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Field,
  Input,
  LoadingBlock,
  PageHeader,
  Tabs,
  Textarea,
  cn,
  useToast,
} from '../components/ui';

interface AuditEntry {
  id: string;
  action: string;
  resource_type: string | null;
  metadata: Record<string, any> | null;
  created_at: string;
  actor_name: string | null;
  actor_email: string | null;
}

export default function SettingsPage() {
  const { me, can, refresh, logout } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [tab, setTab] = useState<'workspace' | 'profile' | 'security' | 'audit'>('workspace');
  const [name, setName] = useState(me?.user?.name ?? '');
  const [workspaceName, setWorkspaceName] = useState(me?.currentOrg?.name ?? '');
  const [slug, setSlug] = useState(me?.currentOrg?.slug ?? '');

  useEffect(() => {
    setName(me?.user?.name ?? '');
    setWorkspaceName(me?.currentOrg?.name ?? '');
    setSlug(me?.currentOrg?.slug ?? '');
  }, [me?.user?.name, me?.currentOrg?.name, me?.currentOrg?.slug]);

  const audit = useQuery<{ logs: AuditEntry[] }>({
    queryKey: ['audit'],
    queryFn: () => api('/orgs/current/audit?limit=100'),
    enabled: tab === 'audit' && can('audit.read'),
  });

  const profileMutation = useMutation({
    mutationFn: () => api('/auth/me', { method: 'PATCH', body: { name: name.trim() } }),
    onSuccess: async () => {
      await refresh();
      push({ tone: 'success', title: 'Profile updated' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not save profile', description: (err as Error).message }),
  });

  const workspaceMutation = useMutation({
    mutationFn: () => api('/orgs/current', { method: 'PATCH', body: { name: workspaceName.trim(), slug: slug.trim() } }),
    onSuccess: async () => {
      await refresh();
      push({ tone: 'success', title: 'Workspace updated' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not save workspace', description: (err as Error).message }),
  });

  const passwordMutation = useMutation({
    mutationFn: (body: { currentPassword: string; newPassword: string }) =>
      api('/auth/me/password', { method: 'POST', body }),
    onSuccess: () => {
      push({
        tone: 'success',
        title: 'Password changed',
        description: 'All sessions were signed out. Please sign in again.',
      });
      queryClient.clear();
      setTimeout(() => {
        window.location.href = '/login';
      }, 1200);
    },
    onError: (err) => push({ tone: 'error', title: 'Could not change password', description: (err as Error).message }),
  });

  const tabs = [
    { id: 'workspace' as const, label: 'Workspace' },
    { id: 'profile' as const, label: 'Profile' },
    { id: 'security' as const, label: 'Security' },
    ...(can('audit.read') ? [{ id: 'audit' as const, label: 'Audit log' }] : []),
  ];

  return (
    <div className="space-y-5">
      <PageHeader title="Settings" description="Workspace, profile and account security for this workspace." />

      <EmailVerificationBanner />

      <Tabs value={tab} onChange={setTab} tabs={tabs} />

      {tab === 'workspace' ? (
        <Card>
          <CardHeader
            title="Workspace details"
            description="Shown to your members and used for workspace URLs and invitations."
          />
          <CardBody className="space-y-4">
            <div className="flex items-center gap-3 rounded-lg border border-line bg-elevated/40 px-3 py-2.5">
              <span className="flex h-9 w-9 items-center justify-center rounded-lg border border-line bg-surface text-[12px] font-semibold text-fg">
                {(me?.currentOrg?.name ?? 'W').slice(0, 2).toUpperCase()}
              </span>
              <div className="min-w-0">
                <p className="truncate text-[13px] font-medium text-fg">{me?.currentOrg?.name ?? 'Workspace'}</p>
                <p className="text-[11.5px] text-muted">
                  {me?.currentOrg?.plan_name ?? 'Plan'} · your role: {me?.role ?? '—'}
                </p>
              </div>
            </div>
            <form
              className="grid gap-3 sm:grid-cols-2"
              onSubmit={(event) => {
                event.preventDefault();
                workspaceMutation.mutate();
              }}
            >
              <Field label="Workspace name">
                <Input
                  value={workspaceName}
                  onChange={(event) => setWorkspaceName(event.target.value)}
                  minLength={2}
                  maxLength={80}
                  disabled={!can('org.update')}
                />
              </Field>
              <Field label="URL slug" description="Lowercase letters, numbers and dashes.">
                <Input
                  value={slug}
                  onChange={(event) => setSlug(event.target.value)}
                  minLength={2}
                  maxLength={40}
                  disabled={!can('org.update')}
                />
              </Field>
              <div className="sm:col-span-2 flex items-center gap-2">
                <Button type="submit" variant="primary" icon={<Save className="h-4 w-4" />} loading={workspaceMutation.isPending} disabled={!can('org.update')}>
                  Save workspace
                </Button>
                {!can('org.update') ? <span className="text-[11.5px] text-muted">Only owners and admins can edit workspace details.</span> : null}
              </div>
            </form>
          </CardBody>
        </Card>
      ) : null}

      {tab === 'profile' ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader title="Your profile" description="This name appears on audit entries and team lists." />
            <CardBody>
              <form
                className="space-y-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  profileMutation.mutate();
                }}
              >
                <Field label="Full name">
                  <Input value={name} onChange={(event) => setName(event.target.value)} minLength={2} maxLength={120} />
                </Field>
                <Field label="Email" description="Email changes require support verification, so they are disabled here.">
                  <Input value={me?.user?.email ?? ''} readOnly className="opacity-70" />
                </Field>
                <Button type="submit" variant="primary" icon={<User className="h-4 w-4" />} loading={profileMutation.isPending}>
                  Save profile
                </Button>
              </form>
            </CardBody>
          </Card>

          <Card>
            <CardHeader title="Account" description="Session and role information for the current workspace." />
            <CardBody className="space-y-2.5 text-[12.5px]">
              <div className="flex items-center justify-between border-b border-line/60 pb-2">
                <span className="text-muted">Account status</span>
                <Badge tone="success">active</Badge>
              </div>
              <div className="flex items-center justify-between border-b border-line/60 pb-2">
                <span className="text-muted">Workspace role</span>
                <span className="font-medium text-fg">{me?.role ?? '—'}</span>
              </div>
              <div className="flex items-center justify-between border-b border-line/60 pb-2">
                <span className="text-muted">Platform admin</span>
                <span className="font-medium text-fg">{me?.user?.isPlatformAdmin ? 'Yes' : 'No'}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted">Workspaces</span>
                <span className="font-medium text-fg">{me?.workspaces.length ?? 0}</span>
              </div>
              <div className="pt-2">
                <Button
                  variant="outline"
                  icon={<LogOut className="h-4 w-4" />}
                  onClick={async () => {
                    await logout();
                    window.location.href = '/login';
                  }}
                >
                  Sign out of this device
                </Button>
              </div>
            </CardBody>
          </Card>
        </div>
      ) : null}

      {tab === 'security' ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader
              title="Change password"
              description="Changing your password signs out every active session, including this one."
            />
            <CardBody>
              <form
                className="space-y-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = new FormData(event.currentTarget);
                  passwordMutation.mutate({
                    currentPassword: String(form.get('currentPassword') ?? ''),
                    newPassword: String(form.get('newPassword') ?? ''),
                  });
                }}
              >
                <Field label="Current password">
                  <Input name="currentPassword" type="password" required autoComplete="current-password" />
                </Field>
                <Field label="New password" description="At least 8 characters.">
                  <Input name="newPassword" type="password" required minLength={8} autoComplete="new-password" />
                </Field>
                <Button type="submit" variant="primary" icon={<KeyRound className="h-4 w-4" />} loading={passwordMutation.isPending}>
                  Update password
                </Button>
              </form>
            </CardBody>
          </Card>

          <Card>
            <CardHeader title="Session security" description="How this platform protects your account." />
            <CardBody className="space-y-2.5 text-[12.5px] text-muted">
              {[
                'Passwords are hashed with scrypt and never stored in plain text.',
                'Sessions use HTTP-only, SameSite=Lax cookies with server-side revocation.',
                'Every mutating request requires a CSRF token from a signed cookie.',
                'Provider keys and integration credentials are encrypted at rest with AES-256-GCM.',
                'All workspace queries run through tenant-scoped database policies.',
              ].map((line) => (
                <p key={line} className="flex items-start gap-2">
                  <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg" /> {line}
                </p>
              ))}
              <div className={cn('mt-2 flex items-start gap-2 rounded-lg border border-line bg-elevated/50 px-3 py-2 text-[11.5px]')}>
                <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  Sign-ins are protected against repeated failures, and every new device or location is flagged in your sign-in
                  activity. Enable two-factor authentication above for the strongest protection.
                </span>
              </div>
            </CardBody>
          </Card>
        </div>
      ) : null}

      {tab === 'security' ? <SecuritySettings /> : null}

      {tab === 'audit' ? (
        <Card>
          <CardHeader title="Workspace audit log" description="Every sensitive action performed in this workspace." />
          <CardBody className="p-0">
            {audit.isLoading ? (
              <div className="p-4">
                <LoadingBlock lines={4} />
              </div>
            ) : (audit.data?.logs ?? []).length === 0 ? (
              <p className="px-5 py-8 text-center text-[12px] text-muted">No audit entries recorded yet.</p>
            ) : (
              <ul className="divide-y divide-line/60">
                {(audit.data?.logs ?? []).map((entry) => (
                  <li key={entry.id} className="flex flex-wrap items-center gap-2 px-5 py-2.5">
                    <Badge tone="neutral" className="font-mono text-[10px]">
                      {entry.action}
                    </Badge>
                    <span className="text-[12.5px] text-fg">{entry.actor_name ?? entry.actor_email ?? 'System'}</span>
                    {entry.resource_type ? <span className="text-[11.5px] text-muted">· {entry.resource_type}</span> : null}
                    <span className="ml-auto font-mono text-[10.5px] text-muted/70">{formatDateTime(entry.created_at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
      ) : null}

      <Card>
        <CardHeader title="Danger zone" description="Leaving removes your access to this workspace. Owner accounts cannot leave." />
        <CardBody>
          <Button
            variant="danger"
            icon={<Building2 className="h-4 w-4" />}
            disabled={me?.role === 'owner'}
            onClick={async () => {
              try {
                await api('/orgs/current/leave', { method: 'POST', body: {} });
                queryClient.clear();
                window.location.href = '/app';
              } catch (err) {
                push({ tone: 'error', title: 'Could not leave workspace', description: (err as Error).message });
              }
            }}
          >
            Leave workspace
          </Button>
          <p className="mt-2 text-[11.5px] text-muted">
            Account deletion removes your user record and sessions. It is only available when you own no workspace.
          </p>
        </CardBody>
      </Card>
    </div>
  );
}
