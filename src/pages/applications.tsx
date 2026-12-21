import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Blocks, Check, Copy, KeyRound, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { api, formatDateTime, formatNumber, timeAgo } from '../lib/api';
import { useAuth } from '../lib/auth';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  CodeBlock,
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
  Table,
  Td,
  Th,
  statusTone,
  useToast,
} from '../components/ui';

interface AppRow {
  id: string;
  name: string;
  slug: string;
  domain: string;
  environment: 'development' | 'staging' | 'production';
  status: string;
  statusReason: string | null;
  allowedCapabilities: string[];
  agents: { id: string; name: string; status: string }[];
  activeCredentials: number;
  requestCount: number;
  lastRequestAt: string | null;
  tokensMonth: number;
  costMonthUsd: number;
  createdAt: string;
}

interface CredentialRow {
  id: string;
  clientId: string;
  secretPrefix: string;
  label: string | null;
  status: string;
  action: string;
  revokedAt: string | null;
  revokedReason: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

interface Detail {
  application: AppRow;
  credentials: CredentialRow[];
  hostingEvents: { id: string; fromDomain: string | null; toDomain: string; fromEnvironment: string | null; toEnvironment: string; createdAt: string }[];
}

interface IssuedSecret {
  title: string;
  applicationName: string;
  clientId: string;
  clientSecret: string;
  note?: string;
  manifest?: Record<string, unknown>;
}

const CAPABILITIES = [
  { id: 'agents:read', label: 'Read assigned agents' },
  { id: 'chat', label: 'Chat and conversations' },
  { id: 'conversations:read', label: 'Read conversation history' },
  { id: 'tools:execute', label: 'Execute agent tools' },
  { id: 'documents:process', label: 'Process files and documents' },
  { id: 'usage:read', label: 'Read usage' },
];

export default function ApplicationsPage() {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [createOpen, setCreateOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedAgents, setSelectedAgents] = useState<string[]>([]);
  const [selectedCapabilities, setSelectedCapabilities] = useState<string[]>(CAPABILITIES.map((item) => item.id));
  const [issued, setIssued] = useState<IssuedSecret | null>(null);
  const [handoverOpen, setHandoverOpen] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<AppRow | null>(null);

  const apps = useQuery<{ applications: AppRow[] }>({
    queryKey: ['applications'],
    queryFn: () => api('/applications'),
  });
  const agents = useQuery<{ agents: { id: string; name: string; status: string }[] }>({
    queryKey: ['agents'],
    queryFn: () => api('/agents'),
    enabled: can('agent.read'),
  });
  const detail = useQuery<Detail>({
    queryKey: ['application', selected],
    queryFn: () => api(`/applications/${selected}`),
    enabled: Boolean(selected),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['applications'] });
    void queryClient.invalidateQueries({ queryKey: ['application', selected] });
  };

  const createMutation = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api<{ application: AppRow; credential: { clientId: string; clientSecret: string }; note?: string }>('/applications', {
        method: 'POST',
        body,
      }),
    onSuccess: (result) => {
      setCreateOpen(false);
      setSelectedAgents([]);
      setSelected(result.application.id);
      setIssued({
        title: 'Application created',
        applicationName: result.application.name,
        clientId: result.credential.clientId,
        clientSecret: result.credential.clientSecret,
        note: result.note,
      });
      invalidate();
    },
    onError: (error) => push({ tone: 'error', title: 'Could not create application', description: (error as Error).message }),
  });

  const addCredentialMutation = useMutation({
    mutationFn: (app: AppRow) =>
      api<{ credential: { clientId: string; clientSecret: string }; note?: string }>(`/applications/${app.id}/credentials`, {
        method: 'POST',
        body: { label: 'Additional server' },
      }),
    onSuccess: (result, app) => {
      setIssued({
        title: 'Credential created',
        applicationName: app.name,
        clientId: result.credential.clientId,
        clientSecret: result.credential.clientSecret,
        note: result.note,
      });
      invalidate();
    },
    onError: (error) => push({ tone: 'error', title: 'Could not create credential', description: (error as Error).message }),
  });

  const rotateMutation = useMutation({
    mutationFn: (app: AppRow) =>
      api<{ credential: { clientId: string; clientSecret: string }; revokedCredentials: number; note?: string }>(
        `/applications/${app.id}/credentials/rotate`,
        { method: 'POST', body: { label: 'Rotated' } },
      ),
    onSuccess: (result, app) => {
      setIssued({
        title: 'Credential rotated',
        applicationName: app.name,
        clientId: result.credential.clientId,
        clientSecret: result.credential.clientSecret,
        note: `${result.note ?? ''} ${result.revokedCredentials} old credential(s) were revoked.`,
      });
      invalidate();
    },
    onError: (error) => push({ tone: 'error', title: 'Rotation failed', description: (error as Error).message }),
  });

  const revokeCredentialMutation = useMutation({
    mutationFn: ({ appId, credentialId }: { appId: string; credentialId: string }) =>
      api(`/applications/${appId}/credentials/${credentialId}/revoke`, { method: 'POST', body: { reason: 'revoked_in_console' } }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Credential revoked' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not revoke credential', description: (error as Error).message }),
  });

  const handoverMutation = useMutation({
    mutationFn: ({ appId, body }: { appId: string; body: Record<string, unknown> }) =>
      api<{
        application: AppRow;
        credential: { clientId: string; clientSecret: string } | null;
        manifest: Record<string, unknown>;
      }>(`/applications/${appId}/handover`, { method: 'POST', body }),
    onSuccess: (result) => {
      setHandoverOpen(false);
      invalidate();
      if (result.credential) {
        setIssued({
          title: 'Hosting handover configured',
          applicationName: result.application.name,
          clientId: result.credential.clientId,
          clientSecret: result.credential.clientSecret,
          note: 'Store this credential on the new hosting server. The same agents, conversations, memory and integrations remain in Lumo.',
          manifest: result.manifest,
        });
      } else {
        push({ tone: 'success', title: 'Hosting handover configured', description: `Now allowed on ${result.application.domain}.` });
      }
    },
    onError: (error) => push({ tone: 'error', title: 'Handover failed', description: (error as Error).message }),
  });

  const revokeAppMutation = useMutation({
    mutationFn: (app: AppRow) => api(`/applications/${app.id}`, { method: 'DELETE', body: { reason: 'revoked_by_workspace' } }),
    onSuccess: () => {
      setRevokeTarget(null);
      invalidate();
      push({ tone: 'success', title: 'Application revoked', description: 'Its agents and workspace data are unchanged.' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not revoke application', description: (error as Error).message }),
  });

  const rows = apps.data?.applications ?? [];
  const active = rows.filter((row) => row.status === 'active');

  const submitCreate = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    createMutation.mutate({
      name: String(form.get('name') ?? '').trim(),
      domain: String(form.get('domain') ?? '').trim(),
      environment: String(form.get('environment') ?? 'development'),
      agentIds: selectedAgents,
      allowedCapabilities: selectedCapabilities,
    });
  };

  const submitHandover = (event: React.FormEvent<HTMLFormElement>, app: AppRow) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    handoverMutation.mutate({
      appId: app.id,
      body: {
        domain: String(form.get('domain') ?? '').trim(),
        environment: String(form.get('environment') ?? 'production'),
        rotateCredential: form.get('rotateCredential') === 'on',
        notes: String(form.get('notes') ?? '').trim() || undefined,
      },
    });
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Client applications"
        description="Register independently hosted apps that use your agents through the centralized Lumo runtime. Each app has its own domain, assigned agents, capabilities and server-only credentials."
        actions={
          can('application.write') ? (
            <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setCreateOpen(true)}>
              Register application
            </Button>
          ) : null
        }
      />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Applications" value={rows.length} icon={<Blocks className="h-4 w-4" />} />
        <StatCard label="Active" value={active.length} hint={`${rows.length - active.length} inactive or revoked`} />
        <StatCard label="Assigned agents" value={rows.reduce((sum, row) => sum + row.agents.length, 0)} />
        <StatCard label="Requests this month" value={formatNumber(rows.reduce((sum, row) => sum + row.requestCount, 0))} />
      </div>

      <Card>
        <CardHeader
          title="Registered applications"
          description="Permanent API secrets stay on your application server. The browser never receives them."
        />
        <CardBody className="p-0">
          {apps.isLoading ? (
            <div className="p-4"><LoadingBlock lines={4} /></div>
          ) : apps.error ? (
            <div className="p-4"><ErrorState error={apps.error} onRetry={() => void apps.refetch()} /></div>
          ) : rows.length === 0 ? (
            <EmptyState
              icon={<Blocks className="h-5 w-5" />}
              title="No client applications"
              description="Register an application to give an independently hosted site secure access to your agents."
              action={
                can('application.write') ? (
                  <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setCreateOpen(true)}>
                    Register your first application
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Application</Th>
                  <Th>Domain</Th>
                  <Th>Agents</Th>
                  <Th>Status</Th>
                  <Th>Credentials</Th>
                  <Th>Usage</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id}>
                    <Td>
                      <p className="font-medium text-fg">{row.name}</p>
                      <p className="font-mono text-[10.5px] text-muted">{row.id.slice(0, 8)}</p>
                    </Td>
                    <Td className="text-muted">
                      <span className="font-mono text-[11px] text-fg">{row.domain}</span>
                      <span className="block text-[10.5px]">{row.environment}</span>
                    </Td>
                    <Td className="text-muted">
                      {row.agents.length ? row.agents.map((agent) => agent.name).join(', ') : 'None'}
                    </Td>
                    <Td><Badge tone={statusTone(row.status)}>{row.status}</Badge></Td>
                    <Td className="text-muted">{row.activeCredentials} active</Td>
                    <Td className="text-muted">
                      {formatNumber(row.tokensMonth)} tokens
                      <span className="block text-[10.5px]">${row.costMonthUsd.toFixed(4)} est. cost</span>
                    </Td>
                    <Td>
                      <div className="flex justify-end">
                        <Button size="sm" variant="ghost" onClick={() => setSelected(row.id === selected ? null : row.id)}>
                          {row.id === selected ? 'Hide' : 'Manage'}
                        </Button>
                      </div>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </CardBody>
      </Card>

      {selected ? (
        <Card>
          <CardHeader
            title={detail.data?.application.name ?? 'Application detail'}
            description="Server-to-server credentials, domain handover and hosting history."
            action={
              <div className="flex flex-wrap gap-2">
                {can('application.write') && detail.data ? (
                  <>
                    <Button size="sm" variant="outline" icon={<KeyRound className="h-3.5 w-3.5" />} loading={addCredentialMutation.isPending} onClick={() => addCredentialMutation.mutate(detail.data.application)}>
                      Add credential
                    </Button>
                    <Button size="sm" variant="outline" icon={<RefreshCw className="h-3.5 w-3.5" />} loading={rotateMutation.isPending} onClick={() => rotateMutation.mutate(detail.data.application)}>
                      Rotate credential
                    </Button>
                    <Button size="sm" variant="secondary" onClick={() => setHandoverOpen(true)}>
                      Hosting handover
                    </Button>
                  </>
                ) : null}
                <Button size="sm" variant="ghost" onClick={() => setSelected(null)}>Close</Button>
              </div>
            }
          />
          <CardBody className="space-y-5">
            {detail.isLoading ? (
              <LoadingBlock lines={4} />
            ) : detail.error ? (
              <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
            ) : detail.data ? (
              <>
                <div className="grid gap-3 text-[12.5px] sm:grid-cols-3">
                  <div><span className="text-muted">Domain:</span> <span className="font-mono text-fg">{detail.data.application.domain}</span></div>
                  <div><span className="text-muted">Environment:</span> <span className="text-fg">{detail.data.application.environment}</span></div>
                  <div><span className="text-muted">Status:</span> <Badge tone={statusTone(detail.data.application.status)}>{detail.data.application.status}</Badge></div>
                  <div className="sm:col-span-3">
                    <span className="text-muted">Capabilities:</span>{' '}
                    <span className="text-fg">{detail.data.application.allowedCapabilities.join(', ')}</span>
                  </div>
                  <div className="sm:col-span-3">
                    <span className="text-muted">Assigned agents:</span>{' '}
                    <span className="text-fg">{detail.data.application.agents.map((agent) => agent.name).join(', ') || 'None'}</span>
                  </div>
                </div>
                <div>
                  <p className="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted">Credentials and rotation history</p>
                  {detail.data.credentials.length === 0 ? (
                    <p className="text-[12px] text-muted">No credentials yet.</p>
                  ) : (
                    <Table>
                      <thead>
                        <tr>
                          <Th>Client ID</Th>
                          <Th>Secret</Th>
                          <Th>Action</Th>
                          <Th>Status</Th>
                          <Th>Last used</Th>
                          <Th>Created</Th>
                          <Th />
                        </tr>
                      </thead>
                      <tbody>
                        {detail.data.credentials.map((credential) => (
                          <tr key={credential.id}>
                            <Td className="font-mono text-[11px]">{credential.clientId}</Td>
                            <Td className="font-mono text-[11px] text-muted">{credential.secretPrefix}</Td>
                            <Td className="text-muted">{credential.action.replace('_', ' ')}</Td>
                            <Td><Badge tone={credential.status === 'active' ? 'success' : 'neutral'}>{credential.status}</Badge></Td>
                            <Td className="text-muted">{credential.lastUsedAt ? timeAgo(credential.lastUsedAt) : 'never'}</Td>
                            <Td className="text-muted">{formatDateTime(credential.createdAt)}</Td>
                            <Td>
                              {can('application.write') && credential.status === 'active' ? (
                                <div className="flex justify-end">
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    loading={revokeCredentialMutation.isPending}
                                    onClick={() => revokeCredentialMutation.mutate({ appId: detail.data!.application.id, credentialId: credential.id })}
                                  >
                                    Revoke
                                  </Button>
                                </div>
                              ) : null}
                            </Td>
                          </tr>
                        ))}
                      </tbody>
                    </Table>
                  )}
                </div>
                {detail.data.hostingEvents.length ? (
                  <div>
                    <p className="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted">Hosting history</p>
                    <ul className="space-y-1.5 text-[12px]">
                      {detail.data.hostingEvents.map((event) => (
                        <li key={event.id} className="flex flex-wrap items-center gap-2 text-muted">
                          <span className="font-mono text-fg">{event.fromDomain}</span>
                          <span>→</span>
                          <span className="font-mono text-fg">{event.toDomain}</span>
                          <Badge tone="neutral">{event.toEnvironment}</Badge>
                          <span className="ml-auto">{formatDateTime(event.createdAt)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {can('application.write') ? (
                  <div className="flex justify-end border-t border-line pt-4">
                    <Button variant="danger" size="sm" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setRevokeTarget(detail.data!.application)}>
                      Revoke application
                    </Button>
                  </div>
                ) : null}
              </>
            ) : null}
          </CardBody>
        </Card>
      ) : null}

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Register client application"
        description="The first credential is shown once after creation. Store it on the application server, never in browser code."
      >
        <form onSubmit={submitCreate} className="space-y-4">
          <Field label="Application name">
            <Input name="name" required minLength={2} maxLength={120} placeholder="Acme Storefront" />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Application domain" description="Only this domain and its subdomains may call the runtime with browser origin headers.">
              <Input name="domain" required placeholder="app.acme.com" />
            </Field>
            <Field label="Environment">
              <Select name="environment" defaultValue="development">
                <option value="development">Development</option>
                <option value="staging">Staging</option>
                <option value="production">Production</option>
              </Select>
            </Field>
          </div>
          <div>
            <p className="mb-1.5 text-[13px] font-medium text-fg">Assigned agents</p>
            {(agents.data?.agents ?? []).length === 0 ? (
              <p className="text-[12px] text-muted">No agents in this workspace. You can assign agents after creating one.</p>
            ) : (
              <div className="grid max-h-40 gap-1.5 overflow-y-auto sm:grid-cols-2">
                {(agents.data?.agents ?? []).map((agent) => {
                  const checked = selectedAgents.includes(agent.id);
                  return (
                    <label key={agent.id} className={`flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 text-[12px] ${checked ? 'border-primary/40 bg-elevated' : 'border-line hover:bg-elevated/60'}`}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(event) =>
                          setSelectedAgents((current) =>
                            event.target.checked ? [...current, agent.id] : current.filter((id) => id !== agent.id),
                          )
                        }
                        className="h-3.5 w-3.5 rounded border-line"
                      />
                      <span className="min-w-0 flex-1 truncate text-fg">{agent.name}</span>
                      <Badge tone={statusTone(agent.status)}>{agent.status}</Badge>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
          <div>
            <p className="mb-1.5 text-[13px] font-medium text-fg">Allowed capabilities</p>
            <div className="grid gap-1.5 sm:grid-cols-2">
              {CAPABILITIES.map((capability) => {
                const checked = selectedCapabilities.includes(capability.id);
                return (
                  <label key={capability.id} className={`flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 text-[12px] ${checked ? 'border-primary/40 bg-elevated' : 'border-line hover:bg-elevated/60'}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(event) =>
                        setSelectedCapabilities((current) =>
                          event.target.checked ? [...current, capability.id] : current.filter((id) => id !== capability.id),
                        )
                      }
                      className="h-3.5 w-3.5 rounded border-line"
                    />
                    <span className="font-mono text-[11px] text-fg">{capability.id}</span>
                    <span className="ml-auto text-[10.5px] text-muted">{capability.label}</span>
                  </label>
                );
              })}
            </div>
          </div>
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" loading={createMutation.isPending}>Create application</Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(handoverOpen && detail.data)}
        onClose={() => setHandoverOpen(false)}
        title="Configure hosting handover"
        description="Point the customer's hosting at the same centralized agent runtime. This changes domain, environment and credentials only. It does not deploy code or migrate the agent."
      >
        {detail.data ? (
          <form onSubmit={(event) => submitHandover(event, detail.data!.application)} className="space-y-4">
            <Field label="Production domain">
              <Input name="domain" required defaultValue={detail.data.application.domain} placeholder="app.customer-domain.com" />
            </Field>
            <Field label="Environment">
              <Select name="environment" defaultValue="production">
                <option value="development">Development</option>
                <option value="staging">Staging</option>
                <option value="production">Production</option>
              </Select>
            </Field>
            <Field label="Notes" hint="optional">
              <Input name="notes" placeholder="Moved from Lumo development hosting to Hostinger" />
            </Field>
            <label className="flex items-center gap-2 text-[12.5px] text-fg">
              <input type="checkbox" name="rotateCredential" defaultChecked className="h-3.5 w-3.5 rounded border-line" />
              Rotate the credential and revoke the old one
            </label>
            <div className="flex justify-end gap-2 border-t border-line pt-3">
              <Button type="button" variant="ghost" onClick={() => setHandoverOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" loading={handoverMutation.isPending}>Configure handover</Button>
            </div>
          </form>
        ) : null}
      </Modal>

      <Modal
        open={Boolean(issued)}
        onClose={() => setIssued(null)}
        title={issued?.title ?? 'Credential'}
        description={`Shown once for ${issued?.applicationName ?? 'this application'}. Store it on the application server. It cannot be viewed again.`}
        size="lg"
        footer={<Button variant="primary" onClick={() => setIssued(null)}>I saved it</Button>}
      >
        {issued ? (
          <div className="space-y-3">
            <CodeBlock label="clientId" code={issued.clientId} />
            <CodeBlock label="clientSecret" code={issued.clientSecret} />
            {issued.manifest ? <CodeBlock label="handover manifest" code={JSON.stringify(issued.manifest, null, 2)} /> : null}
            {issued.note ? <p className="text-[12px] leading-relaxed text-muted">{issued.note}</p> : null}
            <div className="flex items-center gap-2 text-[11.5px] text-muted">
              <Check className="h-3.5 w-3.5 text-primary" /> Send the secret only over a secure channel to your server environment.
            </div>
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={Boolean(revokeTarget)}
        onClose={() => setRevokeTarget(null)}
        onConfirm={() => revokeTarget && revokeAppMutation.mutate(revokeTarget)}
        loading={revokeAppMutation.isPending}
        title={`Revoke ${revokeTarget?.name ?? 'application'}?`}
        description="All credentials and active tokens for this application stop working immediately. The workspace and its agents are not deleted."
        confirmLabel="Revoke application"
      />
    </div>
  );
}
