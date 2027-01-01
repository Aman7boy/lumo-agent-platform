import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Link2,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Unplug,
  Zap,
} from 'lucide-react';
import { api, formatDateTime, timeAgo } from '../lib/api';
import { useAuth } from '../lib/auth';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Field,
  Input,
  LoadingBlock,
  Modal,
  PageHeader,
  Select,
  StatCard,
  Switch,
  Textarea,
  cn,
  statusTone,
  useToast,
} from '../components/ui';

interface PublicConfig {
  configured: boolean;
  complete: boolean;
  enabled: boolean;
  source: 'database' | 'environment' | 'none';
  status: string;
  clientId: string;
  clientSecretSet: boolean;
  clientSecretHint: string | null;
  redirectUri: string;
  authorizeUrl: string;
  tokenUrl: string;
  apiBaseUrl: string;
  sheetsBaseUrl: string;
  sheetsApiEnabled: boolean;
  driveApiEnabled: boolean;
  oauthScopes: string[];
  effectiveScopes: string[];
  missingFields: { key: string; label: string }[];
  isActive: boolean;
  lastTestStatus: string | null;
  lastTestError: string | null;
  lastTestDetails: Record<string, any> | null;
  lastTestLatencyMs: number | null;
  lastTestedAt: string | null;
  updatedAt: string | null;
  defaults: { redirectUri: string; authorizeUrl: string; tokenUrl: string; apiBaseUrl: string };
  envVars: Record<string, string>;
}

interface GoogleConnection {
  id: string;
  accountEmail: string | null;
  accountId: string | null;
  name: string;
  status: string;
  tokenStatus: 'valid' | 'expired' | 'unknown';
  tokenExpiresAt: string | null;
  scopes: string[];
  connectionScope: string;
  ownerUserId: string | null;
  ownerName: string | null;
  lastSyncedAt: string | null;
  lastVerifiedAt: string | null;
  lastUsedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

interface StatusPayload {
  status: string;
  configuration: PublicConfig;
  connectionSummary: { total: number; connected: number; errors: number; expired: number; lastSyncedAt: string | null };
  scopes: string[];
  sheetsApiEnabled: boolean;
  driveApiEnabled: boolean;
  connections: GoogleConnection[];
}

interface AgentAccess {
  id: string;
  name: string;
  status: string;
  enabled: boolean;
  preferredCredentialId: string | null;
  preferredAccountEmail: string | null;
  toolCount: number;
}

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size: number | null;
  modifiedTime: string | null;
  webViewLink: string | null;
  isFolder?: boolean;
  isGoogleSheet?: boolean;
}

const STATUS_LABEL: Record<string, string> = {
  not_configured: 'Not configured',
  incomplete: 'Configuration incomplete',
  ready_to_connect: 'Ready to connect',
  connected: 'Connected',
  token_expired: 'Token expired',
  connection_error: 'Connection error',
  disabled: 'Disabled',
  ready: 'Ready to connect',
};

function statusToneFor(status: string): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'connected' || status === 'ready') return 'success';
  if (status === 'incomplete' || status === 'ready_to_connect' || status === 'token_expired') return 'warning';
  if (status === 'connection_error') return 'danger';
  return 'neutral';
}

interface ConfigForm {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  authorizeUrl: string;
  tokenUrl: string;
  apiBaseUrl: string;
  sheetsApiEnabled: boolean;
  driveApiEnabled: boolean;
  scopes: string;
}

function formFromConfig(config: PublicConfig): ConfigForm {
  return {
    clientId: config.clientId ?? '',
    clientSecret: '',
    redirectUri: config.redirectUri ?? config.defaults.redirectUri,
    authorizeUrl: config.authorizeUrl ?? config.defaults.authorizeUrl,
    tokenUrl: config.tokenUrl ?? config.defaults.tokenUrl,
    apiBaseUrl: config.apiBaseUrl ?? config.defaults.apiBaseUrl,
    sheetsApiEnabled: config.sheetsApiEnabled,
    driveApiEnabled: config.driveApiEnabled,
    scopes: (config.oauthScopes ?? []).join(' '),
  };
}

function configPayload(form: ConfigForm) {
  return {
    clientId: form.clientId.trim(),
    ...(form.clientSecret.trim() ? { clientSecret: form.clientSecret.trim() } : {}),
    redirectUri: form.redirectUri.trim(),
    authorizeUrl: form.authorizeUrl.trim(),
    tokenUrl: form.tokenUrl.trim(),
    apiBaseUrl: form.apiBaseUrl.trim(),
    sheetsApiEnabled: form.sheetsApiEnabled,
    driveApiEnabled: form.driveApiEnabled,
    scopes: form.scopes.trim() ? form.scopes.trim().split(/[\s,]+/).filter(Boolean) : [],
  };
}

export default function GoogleWorkspacePage() {
  const { me, can } = useAuth();
  const { push } = useToast();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const isPlatformAdmin = Boolean((me?.user as any)?.isPlatformAdmin);
  const myUserId = (me?.user as any)?.id ?? null;

  // Any active member can connect and manage their own Google account.
  // Shared workspace accounts still need the owner/admin connect permission.
  const canConnectShared = can('integration.connect');
  const canSelfConnect = can('integration.self_connect');
  const canConnectScopes = canConnectShared || canSelfConnect;
  const isOwnUserAccount = (connection: GoogleConnection) =>
    (connection.connectionScope === 'personal' || connection.connectionScope === 'org_member') &&
    Boolean(myUserId) && connection.ownerUserId === myUserId;
  const canManageConnection = (connection: GoogleConnection) =>
    isOwnUserAccount(connection) ? canSelfConnect : can('integration.write');
  const canReconnectConnection = (connection: GoogleConnection) =>
    isOwnUserAccount(connection) ? canSelfConnect : canConnectShared;
  const canDisconnectConnection = (connection: GoogleConnection) =>
    isOwnUserAccount(connection) ? canSelfConnect : can('integration.disconnect');

  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<ConfigForm | null>(null);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [replaceSecret, setReplaceSecret] = useState('');
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string; latencyMs?: number } | null>(null);
  const [scopeChoice, setScopeChoice] = useState<'org_workspace' | 'org_member' | 'personal'>('org_workspace');
  const visibleScope: 'org_workspace' | 'org_member' | 'personal' = canConnectShared
    ? scopeChoice
    : scopeChoice === 'org_workspace'
      ? 'personal'
      : scopeChoice;
  const [browseConnection, setBrowseConnection] = useState<GoogleConnection | null>(null);
  const [pendingDisconnect, setPendingDisconnect] = useState<GoogleConnection | null>(null);
  const [agentDrafts, setAgentDrafts] = useState<Record<string, { enabled: boolean; credentialId: string }>>({});
  const [connectError, setConnectError] = useState<string | null>(null);

  const statusQuery = useQuery<StatusPayload>({
    queryKey: ['google-workspace-status'],
    queryFn: () => api('/google-workspace/status'),
  });
  const agentsQuery = useQuery<{ agents: AgentAccess[]; connections: { id: string; accountEmail: string | null; status: string }[] }>({
    queryKey: ['google-workspace-agents'],
    queryFn: () => api('/google-workspace/agents'),
    enabled: statusQuery.data?.status === 'connected' || (statusQuery.data?.connections.length ?? 0) > 0,
  });
  const adminConfigQuery = useQuery<{ config: PublicConfig }>({
    queryKey: ['admin-google-workspace-config'],
    queryFn: () => api('/admin/google-workspace/config'),
    enabled: isPlatformAdmin,
  });

  useEffect(() => {
    const connected = searchParams.get('connected');
    const error = searchParams.get('error');
    if (connected === 'google_workspace') {
      push({ tone: 'success', title: 'Google account connected', description: 'Test the connection and choose which agents may use it.' });
    }
    if (error) push({ tone: 'error', title: 'Google connection failed', description: error });
    if (connected || error) setSearchParams({}, { replace: true });
  }, [searchParams, push, setSearchParams]);

  const config = statusQuery.data?.configuration;
  useEffect(() => {
    if (config && !form) setForm(formFromConfig(config));
  }, [config, form]);

  useEffect(() => {
    const access = agentsQuery.data?.agents ?? [];
    const drafts: Record<string, { enabled: boolean; credentialId: string }> = {};
    for (const agent of access) {
      drafts[agent.id] = { enabled: agent.enabled, credentialId: agent.preferredCredentialId ?? '' };
    }
    setAgentDrafts(drafts);
  }, [agentsQuery.data]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['google-workspace-status'] });
    void queryClient.invalidateQueries({ queryKey: ['google-workspace-agents'] });
    void queryClient.invalidateQueries({ queryKey: ['admin-google-workspace-config'] });
    void queryClient.invalidateQueries({ queryKey: ['integration-center'] });
    void queryClient.invalidateQueries({ queryKey: ['tools'] });
  };

  const connectMutation = useMutation({
    mutationFn: (scopeOverride?: 'personal' | 'org_member' | 'org_workspace') =>
      api<{ authorizationUrl: string }>('/google-workspace/oauth/start', {
        method: 'POST',
        body: { returnPath: '/app/integrations/google-workspace', connectionScope: scopeOverride ?? visibleScope },
      }),
    onSuccess: (result) => {
      if (!result.authorizationUrl) {
        setConnectError('The server did not return a Google authorization URL.');
        return;
      }
      window.location.href = result.authorizationUrl;
    },
    onError: (err) => setConnectError((err as Error).message),
  });

  const saveConfig = useMutation({
    mutationFn: () => api<{ config: PublicConfig; validationIssues: { label: string }[] }>('/admin/google-workspace/config', { method: 'PUT', body: configPayload(form!) }),
    onSuccess: (result) => {
      setEditing(false);
      setForm(formFromConfig(result.config));
      invalidate();
      if (result.validationIssues?.length) {
        push({ tone: 'info', title: 'Configuration saved as draft', description: result.validationIssues.map((issue) => issue.label).join('; ') });
      } else {
        push({ tone: 'success', title: 'Google configuration saved' });
      }
    },
    onError: (err) => push({ tone: 'error', title: 'Could not save Google configuration', description: (err as Error).message }),
  });

  const testConfigMutation = useMutation({
    mutationFn: () => api<{ ok: boolean; message: string; latencyMs?: number; details?: any }>('/admin/google-workspace/config/test', { method: 'POST', body: form ? configPayload(form) : {} }),
    onSuccess: (result) => {
      setTestResult(result);
      setTestResult({ ...result });
      invalidate();
      push({ tone: result.ok ? 'success' : 'error', title: result.ok ? 'Configuration test passed' : 'Configuration test failed', description: result.message });
    },
    onError: (err) => push({ tone: 'error', title: 'Configuration test failed', description: (err as Error).message }),
  });

  const enableMutation = useMutation({
    mutationFn: (enabled: boolean) =>
      api<{ config: PublicConfig }>(`/admin/google-workspace/config/${enabled ? 'enable' : 'disable'}`, { method: 'POST', body: {} }),
    onSuccess: (result, enabled) => {
      setForm(formFromConfig(result.config));
      invalidate();
      push({ tone: 'success', title: enabled ? 'Google Workspace enabled' : 'Google Workspace disabled' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not change status', description: (err as Error).message }),
  });

  const replaceMutation = useMutation({
    mutationFn: () => {
      const payload = { ...configPayload(form ?? formFromConfig(config!)), clientSecret: replaceSecret.trim() };
      return api('/admin/google-workspace/config/replace-credentials', { method: 'POST', body: payload });
    },
    onSuccess: () => {
      setReplaceOpen(false);
      setReplaceSecret('');
      if (config) setForm({ ...formFromConfig(config), clientSecret: '' });
      invalidate();
      push({ tone: 'success', title: 'Google credentials replaced', description: 'Run Test configuration, then reconnect accounts if needed.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not replace credentials', description: (err as Error).message }),
  });

  const testConnectionMutation = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean; message: string }>(`/google-workspace/connections/${id}/test`, { method: 'POST', body: {} }),
    onSuccess: (result) => {
      invalidate();
      push({ tone: result.ok ? 'success' : 'error', title: result.ok ? 'Google connection verified' : 'Google connection test failed', description: result.message });
    },
    onError: (err) => {
      invalidate();
      push({ tone: 'error', title: 'Google connection test failed', description: (err as Error).message });
    },
  });

  const refreshMutation = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean }>(`/google-workspace/connections/${id}/refresh`, { method: 'POST', body: {} }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Access token refreshed' });
    },
    onError: (err) => push({ tone: 'error', title: 'Token refresh failed', description: (err as Error).message }),
  });

  const disconnectMutation = useMutation({
    mutationFn: (id: string) => api(`/google-workspace/connections/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingDisconnect(null);
      invalidate();
      push({ tone: 'success', title: 'Google account disconnected', description: 'Its token was revoked and agents can no longer use it.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Disconnect failed', description: (err as Error).message }),
  });

  const agentMutation = useMutation({
    mutationFn: ({ agentId, enabled, credentialId }: { agentId: string; enabled: boolean; credentialId: string }) =>
      api(`/google-workspace/agents/${agentId}`, {
        method: 'PUT',
        body: { enabled, credentialId: enabled && credentialId ? credentialId : null },
      }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Agent access updated' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not update agent access', description: (err as Error).message }),
  });

  const formDirty = useMemo(() => {
    if (!config || !form) return false;
    const base = formFromConfig(config);
    return (
      form.clientId !== base.clientId ||
      form.redirectUri !== base.redirectUri ||
      form.authorizeUrl !== base.authorizeUrl ||
      form.tokenUrl !== base.tokenUrl ||
      form.apiBaseUrl !== base.apiBaseUrl ||
      form.sheetsApiEnabled !== base.sheetsApiEnabled ||
      form.driveApiEnabled !== base.driveApiEnabled ||
      form.scopes !== base.scopes ||
      Boolean(form.clientSecret.trim())
    );
  }, [config, form]);

  const data = statusQuery.data;
  const connections = data?.connections ?? [];

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Integrations"
        title="Google Workspace"
        description="Connect each workspace's own Google account so AI agents can work with authorized Google Sheets and Google Drive files. The platform owner configures the Google OAuth app once here."
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" icon={<RefreshCw className={statusQuery.isFetching ? 'animate-spin' : ''} />} onClick={() => void statusQuery.refetch()}>
              Refresh
            </Button>
            {can('integration.connect') ? (
              <Button
                variant="primary"
                icon={<Link2 className="h-4 w-4" />}
                disabled={!config || !config.enabled || !config.complete}
                loading={connectMutation.isPending}
                onClick={() => connectMutation.mutate()}
              >
                Connect Google Account
              </Button>
            ) : null}
          </div>
        }
      />

      {statusQuery.isLoading ? (
        <Card>
          <CardBody>
            <LoadingBlock lines={6} />
          </CardBody>
        </Card>
      ) : statusQuery.error ? (
        <ErrorState error={statusQuery.error} onRetry={() => void statusQuery.refetch()} />
      ) : data && config ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard
              label="Google Workspace status"
              value={STATUS_LABEL[data.status] ?? data.status}
              hint={
                data.status === 'ready_to_connect'
                  ? 'Configuration is ready. Connect a Google account.'
                  : data.status === 'configured'
                    ? 'Connect your Google account.'
                    : data.status === 'connected'
                      ? `${data.connectionSummary.total} connected account(s)`
                      : data.status === 'disabled'
                        ? 'Disabled by the platform owner'
                        : data.status === 'not_configured'
                          ? 'Platform owner must configure Google OAuth'
                          : data.status === 'incomplete'
                            ? 'Configuration needs more fields'
                            : 'Reconnect or test the Google account'
              }
              icon={<ShieldCheck className="h-4 w-4" />}
            />
            <StatCard label="Connected Google accounts" value={data.connectionSummary.total} hint={`${data.connectionSummary.connected} usable`} />
            <StatCard label="Google Sheets API" value={data.sheetsApiEnabled ? 'Enabled' : 'Disabled'} hint="Used by Sheets tools" />
            <StatCard label="Google Drive API" value={data.driveApiEnabled ? 'Enabled' : 'Disabled'} hint="Used by Drive tools" />
          </div>

          {connectError ? (
            <div className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{connectError}</span>
            </div>
          ) : null}

          {/* ------------------------------ configuration ----------------------------- */}
          <Card>
            <CardHeader
              title="Google Workspace configuration"
              description="Integrations → Google Workspace → Configuration. Configure the Google OAuth client once for the whole platform; every workspace then connects its own Google account."
              action={
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={statusToneFor(config.status)}>{STATUS_LABEL[config.status] ?? config.status}</Badge>
                  {isPlatformAdmin ? (
                    <>
                      {config.configured ? (
                        <Button size="sm" variant="outline" icon={<RefreshCw className="h-3.5 w-3.5" />} loading={testConfigMutation.isPending} onClick={() => testConfigMutation.mutate()}>
                          Test configuration
                        </Button>
                      ) : null}
                      {config.source === 'database' ? (
                        <Button
                          size="sm"
                          variant="outline"
                          loading={enableMutation.isPending}
                          onClick={() => enableMutation.mutate(!config.enabled)}
                        >
                          {config.enabled ? 'Disable' : 'Enable'}
                        </Button>
                      ) : null}
                      <Button size="sm" variant="ghost" icon={<Settings className="h-3.5 w-3.5" />} onClick={() => setEditing((value) => !value)}>
                        {editing ? 'Close editor' : config.configured ? 'Edit configuration' : 'Configure Google API'}
                      </Button>
                    </>
                  ) : null}
                </div>
              }
            />
            <CardBody className="space-y-4">
              {!isPlatformAdmin ? (
                <div className="rounded-lg border border-line bg-elevated/40 px-3 py-2.5 text-[12px] leading-relaxed text-muted">
                  Google OAuth is configured once at platform level by the platform owner. You do not need to create your own Google Cloud project.
                  {config.status === 'ready' || config.status === 'connected'
                    ? ' Click Connect Google Account to authorize this workspace’s own Google account.'
                    : ' Ask the platform owner to complete the Google configuration before connecting an account.'}
                </div>
              ) : null}

              <div className="grid gap-3 text-[12px] sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-lg border border-line bg-elevated/30 px-3 py-2">
                  <p className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">Configuration status</p>
                  <p className="mt-1 font-medium text-fg">{STATUS_LABEL[config.status] ?? config.status}</p>
                  <p className="mt-0.5 text-[11px] text-muted">Source: {config.source === 'database' ? 'Saved in dashboard' : config.source === 'environment' ? 'Environment variables' : 'Not set'}</p>
                </div>
                <div className="rounded-lg border border-line bg-elevated/30 px-3 py-2">
                  <p className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">Google Sheets API</p>
                  <p className="mt-1 font-medium text-fg">{config.sheetsApiEnabled ? 'Enabled' : 'Disabled'}</p>
                  <p className="mt-0.5 text-[11px] text-muted">Sheets API scope requested on connect</p>
                </div>
                <div className="rounded-lg border border-line bg-elevated/30 px-3 py-2">
                  <p className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">Google Drive API</p>
                  <p className="mt-1 font-medium text-fg">{config.driveApiEnabled ? 'Enabled' : 'Disabled'}</p>
                  <p className="mt-0.5 text-[11px] text-muted">Drive API scope requested on connect</p>
                </div>
                <div className="rounded-lg border border-line bg-elevated/30 px-3 py-2">
                  <p className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">Last configuration test</p>
                  <p className="mt-1 font-medium text-fg">{config.lastTestStatus === 'ok' ? 'Passed' : config.lastTestStatus === 'error' ? 'Failed' : 'Not tested'}</p>
                  <p className="mt-0.5 text-[11px] text-muted">{config.lastTestedAt ? `${formatDateTime(config.lastTestedAt)}${config.lastTestLatencyMs ? ` · ${config.lastTestLatencyMs} ms` : ''}` : 'Run Test configuration'}</p>
                </div>
              </div>

              {config.missingFields.length ? (
                <div className="rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-[12px] text-fg">
                  <p className="font-medium">Configuration incomplete</p>
                  <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted">
                    {config.missingFields.map((field) => (
                      <li key={field.key}>{field.label}</li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {config.lastTestError ? <p className="text-[12px] text-danger">{config.lastTestError}</p> : null}
              {testResult ? (
                <p className={cn('rounded-md border px-3 py-2 text-[12px]', testResult.ok ? 'border-success/30 bg-success/5 text-fg' : 'border-danger/30 bg-danger/5 text-danger')}>
                  {testResult.message}
                </p>
              ) : null}

              {!editing ? (
                <div className="grid gap-3 text-[12px] sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <p className="text-muted">Google Client ID <span className="font-mono text-[11px] text-fg">{config.clientId || 'not set'}</span></p>
                    <p className="text-muted">
                      Google Client Secret{' '}
                      <span className="font-mono text-[11px] text-fg">{config.clientSecretSet ? config.clientSecretHint ?? '••••••••' : 'not set'}</span>
                    </p>
                    <p className="text-muted">Configuration updated <span className="text-fg">{config.updatedAt ? formatDateTime(config.updatedAt) : 'never'}</span></p>
                  </div>
                  <div className="space-y-1.5">
                    <p className="break-all text-muted">OAuth Redirect URI <span className="font-mono text-[11px] text-fg">{config.redirectUri}</span></p>
                    <p className="break-all text-muted">Authorization URL <span className="font-mono text-[11px] text-fg">{config.authorizeUrl}</span></p>
                    <p className="break-all text-muted">Token URL <span className="font-mono text-[11px] text-fg">{config.tokenUrl}</span></p>
                    <p className="break-all text-muted">API Base URL <span className="font-mono text-[11px] text-fg">{config.apiBaseUrl}</span></p>
                  </div>
                  <div className="sm:col-span-2">
                    <p className="mb-1 text-muted">Requested OAuth scopes</p>
                    <div className="flex flex-wrap gap-1">
                      {(config.effectiveScopes ?? []).map((scope) => (
                        <Badge key={scope} tone="neutral" className="font-mono text-[10px]">
                          {scope}
                        </Badge>
                      ))}
                    </div>
                  </div>
                  {isPlatformAdmin && config.source === 'database' ? (
                    <div className="sm:col-span-2">
                      <Button size="sm" variant="outline" icon={<ShieldCheck className="h-3.5 w-3.5" />} onClick={() => { setReplaceOpen(true); setReplaceSecret(''); }}>
                        Replace credentials
                      </Button>
                    </div>
                  ) : null}
                </div>
              ) : form ? (
                <div className="space-y-3 rounded-lg border border-line p-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Google Client ID" hint="required" description="From Google Cloud Console → Credentials → OAuth 2.0 Client ID.">
                      <Input value={form.clientId} onChange={(event) => setForm({ ...form, clientId: event.target.value })} placeholder="1234567890-abc.apps.googleusercontent.com" autoComplete="off" />
                    </Field>
                    <Field
                      label="Google Client Secret"
                      hint={config.clientSecretSet ? 'leave blank to keep' : 'required'}
                      description={config.clientSecretSet ? `A secret is stored (${config.clientSecretHint}). Enter a new value only to replace it. Secrets are encrypted and never shown.` : 'Encrypted with AES-256-GCM and never returned to the browser.'}
                    >
                      <Input type="password" value={form.clientSecret} onChange={(event) => setForm({ ...form, clientSecret: event.target.value })} placeholder={config.clientSecretSet ? '•••••••• (unchanged)' : 'GOCSPX-...'} autoComplete="new-password" />
                    </Field>
                    <Field label="OAuth Redirect URI" description="Must exactly match an Authorized redirect URI in Google Cloud.">
                      <Input value={form.redirectUri} onChange={(event) => setForm({ ...form, redirectUri: event.target.value })} placeholder={config.defaults.redirectUri} />
                    </Field>
                    <Field label="OAuth Authorization URL" description="Official Google default. Override only for a proxy.">
                      <Input value={form.authorizeUrl} onChange={(event) => setForm({ ...form, authorizeUrl: event.target.value })} placeholder={config.defaults.authorizeUrl} />
                    </Field>
                    <Field label="OAuth Token URL" description="Official Google default. Override only for a proxy.">
                      <Input value={form.tokenUrl} onChange={(event) => setForm({ ...form, tokenUrl: event.target.value })} placeholder={config.defaults.tokenUrl} />
                    </Field>
                    <Field label="Google API Base URL" description="Default https://www.googleapis.com for Drive; Sheets uses sheets.googleapis.com unless a custom base is set.">
                      <Input value={form.apiBaseUrl} onChange={(event) => setForm({ ...form, apiBaseUrl: event.target.value })} placeholder={config.defaults.apiBaseUrl} />
                    </Field>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Switch
                      checked={form.sheetsApiEnabled}
                      onChange={(next) => setForm({ ...form, sheetsApiEnabled: next })}
                      label="Google Sheets API enabled"
                      description="Adds the spreadsheets OAuth scope and enables Sheets tools."
                    />
                    <Switch
                      checked={form.driveApiEnabled}
                      onChange={(next) => setForm({ ...form, driveApiEnabled: next })}
                      label="Google Drive API enabled"
                      description="Adds the Drive OAuth scope and enables Drive tools."
                    />
                  </div>
                  <Field label="OAuth scopes (optional override)" description="Space or comma separated. Leave empty to use recommended scopes for the enabled APIs.">
                    <Textarea rows={2} className="font-mono text-[11px]" value={form.scopes} onChange={(event) => setForm({ ...form, scopes: event.target.value })} placeholder="openid email https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive" />
                  </Field>
                  <div className="flex flex-wrap gap-2">
                    <Button variant="primary" loading={saveConfig.isPending} disabled={!formDirty && !form.clientSecret} onClick={() => saveConfig.mutate()}>
                      Save Configuration
                    </Button>
                    <Button variant="outline" loading={testConfigMutation.isPending} onClick={() => testConfigMutation.mutate()}>
                      Test Configuration
                    </Button>
                    <Button variant="ghost" onClick={() => { setEditing(false); if (config) setForm(formFromConfig(config)); }}>
                      Cancel
                    </Button>
                  </div>
                  <p className="text-[11px] leading-relaxed text-muted">
                    Saving stores the configuration in Lumo (not in source code) and does not overwrite environment variables. Environment variables are only used as a fallback when no saved configuration exists.
                  </p>
                </div>
              ) : (
                <div className="rounded-lg border border-line bg-elevated/30 px-3 py-2.5 text-[12px] text-muted">
                  {isPlatformAdmin && !config.configured
                    ? 'No Google OAuth configuration yet. Click Configure Google API to enter your Google Cloud OAuth client details.'
                    : 'No Google configuration has been saved yet. Environment variables are used as a fallback when available.'}
                </div>
              )}

              {isPlatformAdmin ? (
                <p className="text-[11px] leading-relaxed text-muted">
                  Equivalent environment variables: <span className="font-mono">{Object.values(config.envVars).join(', ')}</span>. The separate Environment
                  Configuration Manager also lists Google Workspace under Service configuration.
                </p>
              ) : null}
            </CardBody>
          </Card>

          {/* ------------------------------- connect box ------------------------------- */}
          <Card>
            <CardHeader
              title="Connect a Google account"
              description="Every customer authorizes their own Google account. Tokens are stored encrypted and are never shared across organizations. The platform owner's Google account is never used as a fallback."
              action={
                canConnectScopes ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Select value={visibleScope} onChange={(event) => setScopeChoice(event.target.value as typeof scopeChoice)} className="w-52" aria-label="Connection scope">
                      {canConnectShared ? <option value="org_workspace">Organization shared account</option> : null}
                      <option value="org_member">My organization member account</option>
                      <option value="personal">Personal account</option>
                    </Select>
                    <Button
                      variant="primary"
                      icon={<Link2 className="h-4 w-4" />}
                      disabled={!config.enabled || !config.complete}
                      loading={connectMutation.isPending}
                      onClick={() => { setConnectError(null); connectMutation.mutate(); }}
                    >
                      {connections.length ? 'Add another Google account' : 'Connect Google Account'}
                    </Button>
                  </div>
                ) : null
              }
            />
            <CardBody className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  icon={<ExternalLink className="h-3.5 w-3.5" />}
                  onClick={() => window.open('https://docs.google.com/spreadsheets/u/0/', '_blank', 'noopener,noreferrer')}
                >
                  Open Google Sheets
                </Button>
                {connections.length ? (
                  <Button
                    variant="outline"
                    size="sm"
                    icon={<FolderOpen className="h-3.5 w-3.5" />}
                    onClick={() => setBrowseConnection(connections.find((connection) => connection.status === 'connected') ?? connections[0] ?? null)}
                  >
                    Browse Google Drive
                  </Button>
                ) : null}
                <span className="text-[11.5px] text-muted">
                  {config.enabled && config.complete
                    ? `Requests ${data.scopes.length} scopes: Sheets ${data.sheetsApiEnabled ? 'on' : 'off'}, Drive ${data.driveApiEnabled ? 'on' : 'off'}.`
                    : 'Connect is available after the platform owner completes and enables Google configuration.'}
                </span>
              </div>
              {connections.length === 0 ? (
                <EmptyState
                  icon={<Link2 className="h-5 w-5" />}
                  title="No Google account connected"
                  description="Click Connect Google Account, sign in with Google, and grant access to Google Sheets and Drive. The account appears here after Google redirects back."
                />
              ) : (
                <div className="space-y-2.5">
                  {connections.map((connection) => (
                    <div key={connection.id} className="rounded-lg border border-line bg-elevated/20 p-3">
                      <div className="flex flex-wrap items-start gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="text-[13px] font-semibold text-fg">{connection.accountEmail ?? connection.name}</p>
                            <Badge tone={statusTone(connection.status)}>{connection.status}</Badge>
                            {connection.tokenStatus === 'expired' ? <Badge tone="warning">token expired</Badge> : null}
                          </div>
                          <p className="mt-1 text-[11.5px] text-muted">
                            {connection.connectionScope === 'personal' ? 'Personal connection' : connection.connectionScope === 'org_member' ? 'Member connection' : 'Organization shared connection'}
                            {connection.ownerName ? ` · connected by ${connection.ownerName}` : ''} · added {timeAgo(connection.createdAt)}
                          </p>
                          <p className="mt-1 text-[11.5px] text-muted">
                            Token expires: {connection.tokenExpiresAt ? formatDateTime(connection.tokenExpiresAt) : 'not reported'} · Last successful sync:{' '}
                            {connection.lastSyncedAt ? formatDateTime(connection.lastSyncedAt) : 'never'}
                          </p>
                          {connection.lastError ? <p className="mt-1 text-[11.5px] text-danger">{connection.lastError}</p> : null}
                          <div className="mt-2 flex flex-wrap gap-1">
                            {connection.scopes.slice(0, 6).map((scope) => (
                              <Badge key={scope} tone="neutral" className="font-mono text-[10px]">
                                {scope.split('/').pop()}
                              </Badge>
                            ))}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center justify-end gap-1.5">
                          {canManageConnection(connection) ? (
                            <>
                              <Button size="sm" variant="ghost" icon={<Zap className="h-3.5 w-3.5" />} loading={testConnectionMutation.isPending && testConnectionMutation.variables === connection.id} onClick={() => testConnectionMutation.mutate(connection.id)}>
                                Test connection
                              </Button>
                              <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} loading={refreshMutation.isPending && refreshMutation.variables === connection.id} onClick={() => refreshMutation.mutate(connection.id)}>
                                Refresh token
                              </Button>
                            </>
                          ) : null}
                          <Button size="sm" variant="outline" icon={<FolderOpen className="h-3.5 w-3.5" />} disabled={connection.status !== 'connected'} onClick={() => setBrowseConnection(connection)}>
                            Browse Drive
                          </Button>
                          {connection.status === 'connected' ? (
                            <a
                              href="https://docs.google.com/spreadsheets/u/0/"
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[12px] text-muted hover:text-fg"
                            >
                              Open Google Sheets <ExternalLink className="h-3 w-3" />
                            </a>
                          ) : null}
                          {canReconnectConnection(connection) ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              icon={<Link2 className="h-3.5 w-3.5" />}
                              disabled={!config.enabled || !config.complete}
                              loading={connectMutation.isPending}
                              onClick={() => {
                                setConnectError(null);
                                const scope = (connection.connectionScope as typeof scopeChoice) ?? 'org_workspace';
                                setScopeChoice(scope);
                                // Reconnect reuses the same row: the account
                                // label (and owner for personal accounts) is
                                // the same, so a successful consent updates
                                // the existing connection instead of adding
                                // a duplicate.
                                connectMutation.mutate(scope);
                              }}
                            >
                              Reconnect
                            </Button>
                          ) : null}
                          {canDisconnectConnection(connection) ? (
                            <Button size="sm" variant="ghost" icon={<Unplug className="h-3.5 w-3.5" />} onClick={() => setPendingDisconnect(connection)}>
                              Disconnect
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardBody>
          </Card>

          {/* ------------------------------- agent access ------------------------------ */}
          <Card>
            <CardHeader
              title="Agent access and account choice"
              description="Agents can only use Google Workspace when enabled here. When a workspace has several Google accounts, choose which account each agent uses."
            />
            <CardBody className="space-y-3">
              {agentsQuery.isLoading ? (
                <LoadingBlock lines={3} />
              ) : agentsQuery.error ? (
                <ErrorState error={agentsQuery.error} onRetry={() => void agentsQuery.refetch()} />
              ) : (agentsQuery.data?.agents ?? []).length === 0 ? (
                <EmptyState icon={<Bot className="h-5 w-5" />} title="No agents yet" description="Create an agent first, then grant it Google Workspace tools here." />
              ) : (
                <div className="space-y-2">
                  {(agentsQuery.data?.agents ?? []).map((agent) => {
                    const draft = agentDrafts[agent.id] ?? { enabled: agent.enabled, credentialId: agent.preferredCredentialId ?? '' };
                    return (
                      <div key={agent.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-elevated/20 px-3 py-2.5">
                        <div className="min-w-[160px] flex-1">
                          <p className="flex items-center gap-1.5 text-[13px] font-medium text-fg">
                            <Bot className="h-3.5 w-3.5 text-muted" /> {agent.name}
                          </p>
                          <p className="text-[11px] text-muted">{agent.toolCount} Google tools assigned</p>
                        </div>
                        <Switch
                          checked={draft.enabled}
                          onChange={(next) => setAgentDrafts((current) => ({ ...current, [agent.id]: { ...draft, enabled: next } }))}
                          label="Allowed"
                        />
                        <Select
                          value={draft.credentialId}
                          onChange={(event) => setAgentDrafts((current) => ({ ...current, [agent.id]: { ...draft, credentialId: event.target.value } }))}
                          disabled={!draft.enabled || connections.length === 0}
                          className="w-56"
                          aria-label="Google account for agent"
                        >
                          <option value="">Automatic (most recently verified account)</option>
                          {connections.map((connection) => (
                            <option key={connection.id} value={connection.id}>
                              {connection.accountEmail ?? connection.name} ({connection.status})
                            </option>
                          ))}
                        </Select>
                        <Button
                          size="sm"
                          variant="primary"
                          loading={agentMutation.isPending && agentMutation.variables?.agentId === agent.id}
                          onClick={() => agentMutation.mutate({ agentId: agent.id, enabled: draft.enabled, credentialId: draft.credentialId })}
                        >
                          Save
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
              <p className="flex items-start gap-1.5 rounded-md border border-line bg-elevated/40 px-2.5 py-2 text-[11px] leading-relaxed text-muted">
                <ShieldCheck className="mt-0.5 h-3 w-3 shrink-0" />
                Reads run according to granted Google access. Appends run when the agent is allowed. Updates, deletes, formatting, moves and sharing changes
                pause for human approval by default. Approvals are enforced by the backend for every tool call.
              </p>
            </CardBody>
          </Card>

          <ReplaceCredentialsModal
            open={replaceOpen}
            config={config}
            secret={replaceSecret}
            setSecret={setReplaceSecret}
            pending={replaceMutation.isPending}
            onClose={() => setReplaceOpen(false)}
            onSubmit={() => replaceMutation.mutate()}
          />

          <DriveBrowserModal
            connection={browseConnection}
            onClose={() => setBrowseConnection(null)}
          />

          <ConfirmDialog
            open={Boolean(pendingDisconnect)}
            onClose={() => setPendingDisconnect(null)}
            onConfirm={() => pendingDisconnect && disconnectMutation.mutate(pendingDisconnect.id)}
            loading={disconnectMutation.isPending}
            title={`Disconnect ${pendingDisconnect?.accountEmail ?? 'Google account'}?`}
            description="The Google token is revoked, the encrypted credentials are deleted, and no agent can use this account afterwards. Other connected Google accounts stay available."
            confirmLabel="Disconnect"
          />
        </>
      ) : null}
    </div>
  );
}

function ReplaceCredentialsModal({
  open,
  config,
  secret,
  setSecret,
  pending,
  onClose,
  onSubmit,
}: {
  open: boolean;
  config: PublicConfig;
  secret: string;
  setSecret: (value: string) => void;
  pending: boolean;
  onClose: () => void;
  onSubmit: () => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Replace Google credentials"
      description="Enter a new Google Client Secret. The stored secret is encrypted at rest and never returned to the browser."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={pending} disabled={!secret.trim()} onClick={onSubmit}>
            Replace credentials
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="rounded-md border border-line bg-elevated/40 px-3 py-2 text-[12px] text-muted">
          Current Client ID: <span className="font-mono text-fg">{config.clientId || 'not set'}</span>
          <br />
          Stored secret: <span className="font-mono text-fg">{config.clientSecretHint ?? 'not set'}</span>
        </div>
        <Field label="New Google Client Secret" hint="required">
          <Input type="password" value={secret} onChange={(event) => setSecret(event.target.value)} placeholder="GOCSPX-..." autoComplete="new-password" />
        </Field>
        <p className="text-[11.5px] leading-relaxed text-muted">
          Replacing credentials clears the previous configuration test. Run Test configuration afterwards. Existing connected accounts keep their own tokens until they are revoked or expire.
        </p>
      </div>
    </Modal>
  );
}

function DriveBrowserModal({ connection, onClose }: { connection: GoogleConnection | null; onClose: () => void }) {
  const [mode, setMode] = useState<'drive' | 'sheets'>('drive');
  const [folderStack, setFolderStack] = useState<{ id: string; name: string }[]>([{ id: '', name: 'My Drive' }]);
  const [search, setSearch] = useState('');
  const [submittedSearch, setSubmittedSearch] = useState('');

  const folderId = folderStack[folderStack.length - 1]?.id ?? '';
  const driveQuery = useQuery<{ folders?: DriveFile[]; files?: DriveFile[]; folderId?: string }>({
    queryKey: ['google-drive-browse', connection?.id, folderId, submittedSearch],
    queryFn: () => {
      const params = new URLSearchParams();
      if (submittedSearch) params.set('q', submittedSearch);
      else if (folderId) params.set('folderId', folderId);
      return api(`/google-workspace/connections/${connection!.id}/drive?${params.toString()}`);
    },
    enabled: Boolean(connection) && mode === 'drive',
  });
  const sheetsQuery = useQuery<{ spreadsheets: DriveFile[]; count: number }>({
    queryKey: ['google-sheets-picker', connection?.id, submittedSearch],
    queryFn: () => {
      const params = new URLSearchParams();
      if (submittedSearch) params.set('q', submittedSearch);
      return api(`/google-workspace/connections/${connection!.id}/sheets?${params.toString()}`);
    },
    enabled: Boolean(connection) && mode === 'sheets',
  });

  useEffect(() => {
    setFolderStack([{ id: '', name: 'My Drive' }]);
    setSearch('');
    setSubmittedSearch('');
    setMode('drive');
  }, [connection?.id]);

  if (!connection) return null;

  const folders = driveQuery.data?.folders ?? [];
  const files = driveQuery.data?.files ?? [];
  const sheets = sheetsQuery.data?.spreadsheets ?? [];
  const currentFolder = folderStack[folderStack.length - 1];

  const openFile = (file: DriveFile) => {
    const url = file.webViewLink ?? (file.isGoogleSheet ? `https://docs.google.com/spreadsheets/d/${file.id}/edit` : `https://drive.google.com/file/d/${file.id}/view`);
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="Browse Google Drive"
      description={`Authorized as ${connection.accountEmail ?? connection.name}. Only files this Google account can open are shown. Public sharing is never granted automatically.`}
      size="lg"
      footer={
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-full border border-line bg-surface p-1">
            <button
              type="button"
              onClick={() => { setMode('drive'); setSubmittedSearch(''); }}
              className={cn('rounded-full px-3 py-1 text-[12px]', mode === 'drive' ? 'bg-primary text-on-primary' : 'text-muted')}
            >
              Drive files
            </button>
            <button
              type="button"
              onClick={() => { setMode('sheets'); setSubmittedSearch(''); }}
              className={cn('rounded-full px-3 py-1 text-[12px]', mode === 'sheets' ? 'bg-primary text-on-primary' : 'text-muted')}
            >
              Pick a spreadsheet
            </button>
          </div>
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') setSubmittedSearch(search.trim());
              }}
              placeholder={mode === 'drive' ? 'Search Drive files…' : 'Search spreadsheets…'}
              className="pl-9"
            />
          </div>
          <Button size="sm" variant="outline" onClick={() => setSubmittedSearch(search.trim())}>
            Search
          </Button>
          {submittedSearch ? (
            <Button size="sm" variant="ghost" onClick={() => { setSubmittedSearch(''); setSearch(''); }}>
              Clear
            </Button>
          ) : null}
          <Button size="sm" variant="outline" icon={<ExternalLink className="h-3.5 w-3.5" />} onClick={() => window.open('https://drive.google.com/', '_blank', 'noopener,noreferrer')}>
            Open Google Drive
          </Button>
        </div>

        {mode === 'drive' && !submittedSearch ? (
          <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-muted">
            {folderStack.map((folder, index) => (
              <span key={`${folder.id}-${index}`} className="flex items-center gap-1">
                {index > 0 ? <span>/</span> : null}
                <button
                  type="button"
                  className="hover:text-fg hover:underline"
                  onClick={() => setFolderStack((stack) => stack.slice(0, index + 1))}
                >
                  {folder.name}
                </button>
              </span>
            ))}
            {folderStack.length > 1 ? (
              <Button
                size="sm"
                variant="ghost"
                icon={<ArrowLeft className="h-3 w-3" />}
                onClick={() => setFolderStack((stack) => stack.slice(0, -1))}
              >
                Up
              </Button>
            ) : null}
          </div>
        ) : null}

        {mode === 'drive' ? (
          driveQuery.isLoading ? (
            <LoadingBlock lines={5} />
          ) : driveQuery.error ? (
            <ErrorState error={driveQuery.error} onRetry={() => void driveQuery.refetch()} />
          ) : folders.length === 0 && files.length === 0 ? (
            <EmptyState icon={<FolderOpen className="h-5 w-5" />} title="Nothing here" description="This folder is empty or no files match the search." />
          ) : (
            <div className="max-h-[380px] space-y-1 overflow-y-auto rounded-lg border border-line p-1.5">
              {folders.map((folder) => (
                <button
                  key={folder.id}
                  type="button"
                  onClick={() => setFolderStack((stack) => [...stack, { id: folder.id, name: folder.name }])}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-elevated/60"
                >
                  <FolderOpen className="h-4 w-4 shrink-0 text-warning" />
                  <span className="min-w-0 flex-1 truncate text-[12.5px] text-fg">{folder.name}</span>
                  <span className="text-[10.5px] text-muted">folder</span>
                </button>
              ))}
              {files.map((file) => (
                <div key={file.id} className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-elevated/60">
                  {file.mimeType === 'application/vnd.google-apps.spreadsheet' ? (
                    <FileSpreadsheet className="h-4 w-4 shrink-0 text-success" />
                  ) : (
                    <FileText className="h-4 w-4 shrink-0 text-muted" />
                  )}
                  <span className="min-w-0 flex-1 truncate text-[12.5px] text-fg">{file.name}</span>
                  <span className="hidden text-[10.5px] text-muted sm:inline">
                    {file.mimeType === 'application/vnd.google-apps.spreadsheet'
                      ? 'Google Sheet'
                      : file.mimeType === 'application/vnd.google-apps.folder'
                        ? 'folder'
                        : file.modifiedTime
                          ? timeAgo(file.modifiedTime)
                          : file.mimeType?.split('.').pop()}
                  </span>
                  <Button size="sm" variant="ghost" icon={<ExternalLink className="h-3 w-3" />} onClick={() => openFile(file)}>
                    {file.mimeType === 'application/vnd.google-apps.spreadsheet' ? 'Open Google Sheet' : 'Open'}
                  </Button>
                </div>
              ))}
            </div>
          )
        ) : sheetsQuery.isLoading ? (
          <LoadingBlock lines={5} />
        ) : sheetsQuery.error ? (
          <ErrorState error={sheetsQuery.error} onRetry={() => void sheetsQuery.refetch()} />
        ) : sheets.length === 0 ? (
          <EmptyState icon={<FileSpreadsheet className="h-5 w-5" />} title="No spreadsheets found" description="No Google Sheets in this account match the search." />
        ) : (
          <div className="max-h-[380px] space-y-1 overflow-y-auto rounded-lg border border-line p-1.5">
            {sheets.map((sheet) => (
              <div key={sheet.id} className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-elevated/60">
                <FileSpreadsheet className="h-4 w-4 shrink-0 text-success" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[12.5px] text-fg">{sheet.name}</p>
                  <p className="truncate font-mono text-[10px] text-muted">{sheet.id}</p>
                </div>
                <Button size="sm" variant="ghost" icon={<ExternalLink className="h-3 w-3" />} onClick={() => openFile(sheet)}>
                  Open Google Sheet
                </Button>
              </div>
            ))}
          </div>
        )}

        <p className="text-[11px] leading-relaxed text-muted">
          Browse Drive and Pick a spreadsheet use the selected Google account&apos;s real Drive and Sheets APIs. To let an AI agent work on a spreadsheet, give it
          the spreadsheet id or title in chat; the agent can list and search Drive files itself.
        </p>
      </div>
    </Modal>
  );
}
