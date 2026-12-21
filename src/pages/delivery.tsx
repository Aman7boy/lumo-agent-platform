import { useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  Archive,
  Bot,
  Check,
  Copy,
  Globe,
  KeyRound,
  Link2,
  MessageCircle,
  Pause,
  Play,
  Plus,
  Send,
  ShieldCheck,
  Smartphone,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { api, timeAgo } from '../lib/api';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  Field,
  Input,
  LoadingBlock,
  Modal,
  PageHeader,
  Select,
  StatCard,
  Tabs,
  useToast,
} from '../components/ui';

type Tab = 'deployments' | 'clients' | 'approvals' | 'activity';

interface Channel {
  id: string;
  channel: 'link' | 'whatsapp' | 'telegram' | 'widget';
  status: string;
  publicKey: string;
  accessMode: string;
  allowedDomains: string[];
  lastError: string | null;
  lastActivityAt: string | null;
  config: Record<string, any>;
  publicUrl: string | null;
}

interface Deployment {
  id: string;
  name: string;
  status: string;
  agentId: string;
  agentName: string;
  clientId: string;
  clientName: string;
  clientStatus: string;
  settings: Record<string, any>;
  channelCount: number;
  messages7d: number;
  conversationCount: number;
  channels: Channel[];
  createdAt: string;
}

interface ClientRow {
  id: string;
  name: string;
  type: string;
  contactEmail: string | null;
  status: string;
  deploymentCount: number;
  identityCount: number;
  createdAt: string;
}

interface Stats {
  deployments: number;
  active: number;
  paused: number;
  suspended: number;
  clients: number;
  active_channels: number;
  links: number;
  whatsapp: number;
  telegram: number;
  widgets: number;
  messages_7d: number;
  pending_approvals: number;
}

const CHANNEL_LABELS: Record<string, string> = {
  link: 'Private link',
  widget: 'Website widget',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
};

const CHANNEL_ICONS: Record<string, ReactNode> = {
  link: <Link2 className="h-3.5 w-3.5" />,
  widget: <Globe className="h-3.5 w-3.5" />,
  telegram: <Send className="h-3.5 w-3.5" />,
  whatsapp: <MessageCircle className="h-3.5 w-3.5" />,
};

function statusToneFor(status: string) {
  if (['active', 'success', 'approved'].includes(status)) return 'success' as const;
  if (['paused', 'pending', 'verified'].includes(status)) return 'warning' as const;
  if (['error', 'failed', 'suspended', 'rejected', 'expired'].includes(status)) return 'danger' as const;
  return 'neutral' as const;
}

export default function DeliveryPage() {
  const [tab, setTab] = useState<Tab>('deployments');
  const qc = useQueryClient();
  const toast = useToast();
  const [newDeployment, setNewDeployment] = useState(false);
  const [newClient, setNewClient] = useState(false);
  const [channelTarget, setChannelTarget] = useState<{ deployment: Deployment; kind: 'link' | 'widget' | 'telegram' | 'whatsapp' } | null>(null);
  const [details, setDetails] = useState<Deployment | null>(null);
  const [clientDetails, setClientDetails] = useState<ClientRow | null>(null);

  const stats = useQuery({ queryKey: ['delivery', 'stats'], queryFn: () => api<Stats>('/delivery/stats') });
  const deployments = useQuery({ queryKey: ['delivery', 'deployments'], queryFn: () => api<{ deployments: Deployment[] }>('/delivery/deployments') });
  const clients = useQuery({ queryKey: ['delivery', 'clients'], queryFn: () => api<{ clients: ClientRow[] }>('/delivery/clients') });
  const agents = useQuery({ queryKey: ['agents', 'picker'], queryFn: () => api<{ agents: any[] }>('/agents') });
  const approvals = useQuery({
    queryKey: ['delivery', 'approvals'],
    queryFn: () => api<{ approvals: any[] }>('/delivery/approvals?status=pending'),
  });
  const activity = useQuery({ queryKey: ['delivery', 'activity'], queryFn: () => api<{ activity: any[] }>('/delivery/activity?limit=60') });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['delivery'] });
  };

  const setStatus = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) =>
      api(`/delivery/deployments/${id}/status`, { method: 'POST', body: { status } }),
    onSuccess: () => {
      toast.push({ title: 'Deployment updated', tone: 'success' });
      refresh();
    },
    onError: (error: Error) => toast.push({ title: 'Could not update', description: error.message, tone: 'error' }),
  });

  const publish = useMutation({
    mutationFn: (id: string) => api(`/delivery/deployments/${id}/publish`, { method: 'POST' }),
    onSuccess: () => {
      toast.push({ title: 'Published a new version', tone: 'success' });
      refresh();
    },
    onError: (error: Error) => toast.push({ title: 'Publish failed', description: error.message, tone: 'error' }),
  });

  const invite = useMutation({
    mutationFn: (id: string) => api<{ url: string }>(`/delivery/deployments/${id}/invites`, { method: 'POST', body: {} }),
    onSuccess: async (data) => {
      try {
        await navigator.clipboard.writeText(data.url);
        toast.push({ title: 'Invitation link copied', description: 'Send it to the client to start setup.', tone: 'success' });
      } catch {
        toast.push({ title: 'Invitation created', description: data.url, tone: 'success' });
      }
      refresh();
    },
    onError: (error: Error) => toast.push({ title: 'Could not create invitation', description: error.message, tone: 'error' }),
  });

  const decide = useMutation({
    mutationFn: ({ id, approved }: { id: string; approved: boolean }) =>
      api(`/delivery/approvals/${id}/decide`, { method: 'POST', body: { approved } }),
    onSuccess: () => {
      toast.push({ title: 'Decision recorded', tone: 'success' });
      refresh();
    },
    onError: (error: Error) => toast.push({ title: 'Could not record decision', description: error.message, tone: 'error' }),
  });

  const s = stats.data;
  const deploymentList = deployments.data?.deployments ?? [];
  const clientList = clients.data?.clients ?? [];
  const agentList = (agents.data?.agents ?? []).filter((agent) => !agent.deletedAt);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Agent delivery"
        description="Publish an agent once, then give a client access by private link, WhatsApp, Telegram or a website widget. Every channel uses the same agent runtime."
        actions={
          <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setNewDeployment(true)}>
            New deployment
          </Button>
        }
      />

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard label="Deployments" value={s?.deployments ?? 0} hint={`${s?.active ?? 0} active`} icon={<Bot className="h-4 w-4" />} />
        <StatCard label="Clients" value={s?.clients ?? 0} hint="Accounts you deliver to" icon={<Users className="h-4 w-4" />} />
        <StatCard label="Active channels" value={s?.active_channels ?? 0} hint={`${s?.whatsapp ?? 0} WhatsApp · ${s?.telegram ?? 0} Telegram`} icon={<Link2 className="h-4 w-4" />} />
        <StatCard label="Messages (7 days)" value={s?.messages_7d ?? 0} hint={`${s?.pending_approvals ?? 0} approvals waiting`} icon={<Activity className="h-4 w-4" />} />
      </div>

      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'deployments', label: 'Deployments' },
          { id: 'clients', label: 'Clients' },
          { id: 'approvals', label: `Approvals${s?.pending_approvals ? ` (${s.pending_approvals})` : ''}` },
          { id: 'activity', label: 'Activity' },
        ]}
      />

      {tab === 'deployments' ? (
        <div className="space-y-4">
          {deployments.isLoading ? (
            <LoadingBlock />
          ) : deploymentList.length === 0 ? (
            <EmptyState
              title="No deployments yet"
              description="Deploy an agent to a client to create their private link, widget and messaging channels."
              action={<Button variant="primary" onClick={() => setNewDeployment(true)}>Deploy an agent</Button>}
            />
          ) : (
            deploymentList.map((deployment) => (
              <Card key={deployment.id}>
                <CardHeader
                  title={
                    <span className="flex items-center gap-2">
                      {deployment.name}
                      <Badge tone={statusToneFor(deployment.status)}>{deployment.status}</Badge>
                    </span>
                  }
                  description={`${deployment.agentName} → ${deployment.clientName} · ${deployment.messages7d} messages in 7 days · ${deployment.conversationCount} conversations`}
                  action={
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="ghost" onClick={() => setDetails(deployment)}>Details</Button>
                      <Button size="sm" icon={<Check className="h-3.5 w-3.5" />} onClick={() => publish.mutate(deployment.id)}>
                        Publish
                      </Button>
                      {deployment.status === 'active' ? (
                        <Button size="sm" icon={<Pause className="h-3.5 w-3.5" />} onClick={() => setStatus.mutate({ id: deployment.id, status: 'paused' })}>
                          Pause
                        </Button>
                      ) : (
                        <Button size="sm" icon={<Play className="h-3.5 w-3.5" />} onClick={() => setStatus.mutate({ id: deployment.id, status: 'active' })}>
                          Activate
                        </Button>
                      )}
                      <Button size="sm" variant="danger" icon={<Archive className="h-3.5 w-3.5" />} onClick={() => setStatus.mutate({ id: deployment.id, status: 'archived' })}>
                        Archive
                      </Button>
                    </div>
                  }
                />
                <CardBody className="space-y-4">
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" icon={<Link2 className="h-3.5 w-3.5" />} onClick={() => setChannelTarget({ deployment, kind: 'link' })}>
                      Private link
                    </Button>
                    <Button size="sm" icon={<Globe className="h-3.5 w-3.5" />} onClick={() => setChannelTarget({ deployment, kind: 'widget' })}>
                      Website widget
                    </Button>
                    <Button size="sm" icon={<Send className="h-3.5 w-3.5" />} onClick={() => setChannelTarget({ deployment, kind: 'telegram' })}>
                      Telegram
                    </Button>
                    <Button size="sm" icon={<MessageCircle className="h-3.5 w-3.5" />} onClick={() => setChannelTarget({ deployment, kind: 'whatsapp' })}>
                      WhatsApp
                    </Button>
                    <Button size="sm" variant="outline" icon={<UserPlus className="h-3.5 w-3.5" />} onClick={() => invite.mutate(deployment.id)}>
                      Client invitation
                    </Button>
                  </div>

                  {deployment.channels.length === 0 ? (
                    <p className="text-sm text-muted">No access channels yet. Add one above.</p>
                  ) : (
                    <div className="divide-y divide-line rounded-lg border border-line">
                      {deployment.channels.map((channel) => (
                        <div key={channel.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                          <div className="flex items-center gap-2 text-sm">
                            <span className="text-muted">{CHANNEL_ICONS[channel.channel]}</span>
                            <span className="font-medium">{CHANNEL_LABELS[channel.channel]}</span>
                            <Badge tone={statusToneFor(channel.status)}>{channel.status}</Badge>
                            {channel.channel === 'link' || channel.channel === 'widget' ? (
                              <span className="text-xs text-muted">{channel.accessMode}</span>
                            ) : null}
                            {channel.lastError ? <span className="text-xs text-danger">{channel.lastError}</span> : null}
                          </div>
                          <div className="flex items-center gap-2">
                            {channel.publicUrl ? (
                              <Button
                                size="sm"
                                variant="ghost"
                                icon={<Copy className="h-3.5 w-3.5" />}
                                onClick={() => {
                                  navigator.clipboard?.writeText(channel.publicUrl!);
                                  toast.push({ title: 'Link copied', tone: 'success' });
                                }}
                              >
                                Copy link
                              </Button>
                            ) : null}
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() =>
                                api(`/delivery/channels/${channel.id}`, {
                                  method: 'PATCH',
                                  body: { status: channel.status === 'active' ? 'disabled' : 'active' },
                                }).then(refresh)
                              }
                            >
                              {channel.status === 'active' ? 'Disable' : 'Enable'}
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </CardBody>
              </Card>
            ))
          )}
        </div>
      ) : null}

      {tab === 'clients' ? (
        <div className="space-y-4">
          <div className="flex justify-end">
            <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setNewClient(true)}>
              New client
            </Button>
          </div>
          {clients.isLoading ? (
            <LoadingBlock />
          ) : clientList.length === 0 ? (
            <EmptyState title="No clients yet" description="Add the person or business you deliver agents to." />
          ) : (
            <Card>
              <div className="divide-y divide-line">
                {clientList.map((client) => (
                  <div key={client.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                    <div>
                      <p className="flex items-center gap-2 text-sm font-medium">
                        {client.name}
                        <Badge tone={statusToneFor(client.status)}>{client.status}</Badge>
                      </p>
                      <p className="text-xs text-muted">
                        {client.type} · {client.deploymentCount} deployments · {client.identityCount} identities
                        {client.contactEmail ? ` · ${client.contactEmail}` : ''}
                      </p>
                    </div>
                    <div className="flex gap-2">
                      <Button size="sm" onClick={() => setClientDetails(client)}>Manage</Button>
                      <Button
                        size="sm"
                        variant={client.status === 'active' ? 'danger' : 'secondary'}
                        onClick={() =>
                          api(`/delivery/clients/${client.id}`, {
                            method: 'PATCH',
                            body: { status: client.status === 'active' ? 'suspended' : 'active' },
                          }).then(refresh)
                        }
                      >
                        {client.status === 'active' ? 'Suspend' : 'Reactivate'}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </Card>
          )}
        </div>
      ) : null}

      {tab === 'approvals' ? (
        <Card>
          <CardHeader title="Pending approvals" description="Actions that wait for a verified client decision. Codes are bound to one action and expire." />
          <CardBody>
            {(approvals.data?.approvals ?? []).length === 0 ? (
              <EmptyState title="No approvals waiting" description="Sensitive actions will appear here for review." />
            ) : (
              <div className="divide-y divide-line">
                {approvals.data!.approvals.map((approval) => (
                  <div key={approval.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                    <div>
                      <p className="text-sm font-medium">{approval.action}</p>
                      <p className="text-xs text-muted">
                        {approval.deploymentName} · {approval.channel ?? 'dashboard'} · {approval.identityName ?? 'Unverified'}
                      </p>
                      <p className="mt-1 font-mono text-[11px] text-muted">{JSON.stringify(approval.params)}</p>
                    </div>
                    <div className="flex gap-2">
                      <Button size="sm" variant="primary" icon={<Check className="h-3.5 w-3.5" />} onClick={() => decide.mutate({ id: approval.id, approved: true })}>
                        Approve
                      </Button>
                      <Button size="sm" variant="danger" icon={<X className="h-3.5 w-3.5" />} onClick={() => decide.mutate({ id: approval.id, approved: false })}>
                        Reject
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardBody>
        </Card>
      ) : null}

      {tab === 'activity' ? (
        <Card>
          <CardHeader title="Channel activity" description="Inbound and outbound messages across every channel." />
          <CardBody>
            {(activity.data?.activity ?? []).length === 0 ? (
              <EmptyState title="No channel messages yet" description="Messages from links, WhatsApp, Telegram and the widget appear here." />
            ) : (
              <div className="divide-y divide-line">
                {activity.data!.activity.map((row) => (
                  <div key={row.id} className="flex items-start justify-between gap-3 py-2.5">
                    <div className="min-w-0">
                      <p className="flex items-center gap-2 text-xs text-muted">
                        {CHANNEL_ICONS[row.channel]} {CHANNEL_LABELS[row.channel] ?? row.channel}
                        <span>· {row.direction === 'in' ? 'inbound' : 'outbound'}</span>
                        <span>· {row.deployment_name}</span>
                        <Badge tone={statusToneFor(row.status)}>{row.status}</Badge>
                      </p>
                      <p className="truncate text-sm">{row.body || row.error || '—'}</p>
                    </div>
                    <span className="shrink-0 text-xs text-muted">{timeAgo(row.created_at)}</span>
                  </div>
                ))}
              </div>
            )}
          </CardBody>
        </Card>
      ) : null}

      <NewDeploymentModal
        open={newDeployment}
        onClose={() => setNewDeployment(false)}
        clients={clientList}
        agents={agentList}
        onCreated={() => {
          setNewDeployment(false);
          refresh();
        }}
      />
      <NewClientModal open={newClient} onClose={() => setNewClient(false)} onCreated={() => { setNewClient(false); refresh(); }} />
      <ChannelModal target={channelTarget} onClose={() => setChannelTarget(null)} onSaved={() => { setChannelTarget(null); refresh(); }} />
      <DeploymentDetailsModal deployment={details} onClose={() => setDetails(null)} onChanged={refresh} />
      <ClientDetailsModal client={clientDetails} onClose={() => setClientDetails(null)} onChanged={refresh} />
    </div>
  );
}

function NewDeploymentModal({ open, onClose, clients, agents, onCreated }: { open: boolean; onClose: () => void; clients: ClientRow[]; agents: any[]; onCreated: () => void }) {
  const [clientId, setClientId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: () => api('/delivery/deployments', { method: 'POST', body: { clientId, agentId, name: name || undefined } }),
    onSuccess: onCreated,
  });
  return (
    <Modal open={open} onClose={onClose} title="Deploy an agent" description="Create a deployment record. Publishing it freezes the current agent configuration as a version.">
      <div className="space-y-4">
        <Field label="Client">
          <Select value={clientId} onChange={(event) => setClientId(event.target.value)}>
            <option value="">Select a client</option>
            {clients.map((client) => (
              <option key={client.id} value={client.id}>{client.name}</option>
            ))}
          </Select>
        </Field>
        <Field label="Agent">
          <Select value={agentId} onChange={(event) => { setAgentId(event.target.value); const agent = agents.find((item) => item.id === event.target.value); if (agent && !name) setName(agent.name); }}>
            <option value="">Select an agent</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>{agent.name}</option>
            ))}
          </Select>
        </Field>
        <Field label="Deployment name">
          <Input value={name} onChange={(event) => setName(event.target.value)} placeholder="Personal AI agent" />
        </Field>
        {create.error ? <p className="text-sm text-danger">{(create.error as Error).message}</p> : null}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={create.isPending} disabled={!clientId || !agentId} onClick={() => create.mutate()}>
            Create deployment
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function NewClientModal({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState('');
  const [type, setType] = useState('business');
  const [email, setEmail] = useState('');
  const create = useMutation({
    mutationFn: () => api('/delivery/clients', { method: 'POST', body: { name, type, contactEmail: email || null } }),
    onSuccess: onCreated,
  });
  return (
    <Modal open={open} onClose={onClose} title="New client" description="A client can be a person, a business, an organization or a team.">
      <div className="space-y-4">
        <Field label="Name"><Input value={name} onChange={(event) => setName(event.target.value)} /></Field>
        <Field label="Type">
          <Select value={type} onChange={(event) => setType(event.target.value)}>
            <option value="individual">Individual</option>
            <option value="business">Business</option>
            <option value="organization">Organization</option>
            <option value="team">Team</option>
          </Select>
        </Field>
        <Field label="Contact email (optional)"><Input value={email} onChange={(event) => setEmail(event.target.value)} type="email" /></Field>
        {create.error ? <p className="text-sm text-danger">{(create.error as Error).message}</p> : null}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={create.isPending} disabled={!name.trim()} onClick={() => create.mutate()}>Create client</Button>
        </div>
      </div>
    </Modal>
  );
}

function ChannelModal({ target, onClose, onSaved }: { target: { deployment: Deployment; kind: 'link' | 'widget' | 'telegram' | 'whatsapp' } | null; onClose: () => void; onSaved: () => void }) {
  const [accessMode, setAccessMode] = useState('invite');
  const [password, setPassword] = useState('');
  const [domains, setDomains] = useState('');
  const [botToken, setBotToken] = useState('');
  const [wa, setWa] = useState({ phoneNumberId: '', accessToken: '', appSecret: '', verifyToken: '' });
  const [result, setResult] = useState<any>(null);
  const kind = target?.kind;
  const save = useMutation({
    mutationFn: (useConfiguredProvider?: boolean) => {
      if (!target) throw new Error('No deployment selected');
      const id = target.deployment.id;
      if (kind === 'telegram') {
        return api(`/delivery/deployments/${id}/channels/telegram`, {
          method: 'POST',
          body: useConfiguredProvider ? { useConfiguredProvider: true } : { botToken },
        });
      }
      if (kind === 'whatsapp') {
        return api(`/delivery/deployments/${id}/channels/whatsapp`, {
          method: 'POST',
          body: useConfiguredProvider ? { useConfiguredProvider: true } : wa,
        });
      }
      return api(`/delivery/deployments/${id}/channels`, {
        method: 'POST',
        body: {
          channel: kind,
          accessMode: kind === 'widget' ? 'public' : accessMode,
          password: kind === 'widget' ? undefined : password || undefined,
          allowedDomains: domains ? domains.split(',').map((value) => value.trim()).filter(Boolean) : undefined,
        },
      });
    },
    onSuccess: (data: any) => setResult(data),
  });
  if (!target) return null;

  return (
    <Modal open onClose={onClose} title={`Add ${CHANNEL_LABELS[kind!]}`} description={`${target.deployment.name} · ${target.deployment.clientName}`}>
      <div className="space-y-4">
        {result ? (
          <div className="space-y-3 rounded-lg border border-line p-3 text-sm">
            <p className="font-medium">Channel created</p>
            {result.publicUrl ? <p className="break-all font-mono text-xs">{result.publicUrl}</p> : null}
            {result.webhookUrl ? <p className="break-all text-xs">Webhook: <span className="font-mono">{result.webhookUrl}</span></p> : null}
            {result.verifyToken ? <p className="break-all text-xs">Verify token: <span className="font-mono">{result.verifyToken}</span></p> : null}
            {result.password ? <p className="text-xs">Temporary password: <span className="font-mono">{result.password}</span></p> : null}
            {result.webhookRegistered === false ? <p className="text-xs text-danger">Telegram webhook registration failed: {result.webhookError}</p> : null}
            <div className="flex justify-end gap-2">
              <Button onClick={onSaved}>Done</Button>
            </div>
          </div>
        ) : kind === 'telegram' ? (
          <Field label="Bot token" hint="Get it from @BotFather. The token is verified with Telegram before it is saved.">
            <Input value={botToken} onChange={(event) => setBotToken(event.target.value)} />
          </Field>
        ) : kind === 'whatsapp' ? (
          <div className="space-y-3">
            <Field label="Phone number ID"><Input value={wa.phoneNumberId} onChange={(event) => setWa({ ...wa, phoneNumberId: event.target.value })} /></Field>
            <Field label="Access token"><Input value={wa.accessToken} onChange={(event) => setWa({ ...wa, accessToken: event.target.value })} /></Field>
            <Field label="App secret"><Input value={wa.appSecret} onChange={(event) => setWa({ ...wa, appSecret: event.target.value })} /></Field>
            <Field label="Verify token (optional)" hint="Meta sends this back when it verifies the webhook. A random one is generated when empty.">
              <Input value={wa.verifyToken} onChange={(event) => setWa({ ...wa, verifyToken: event.target.value })} />
            </Field>
            <p className="text-xs text-muted">The number is checked with the Graph API first. Nothing is saved when Meta rejects it.</p>
          </div>
        ) : (
          <>
            {kind === 'link' ? (
              <Field label="Access mode" hint="Public access is only for deliberately public agents. Personal agents need a password, email code or invitation.">
                <Select value={accessMode} onChange={(event) => setAccessMode(event.target.value)}>
                  <option value="invite">Invitation + password</option>
                  <option value="password">Password</option>
                  <option value="otp">Email code</option>
                  <option value="account">Existing Lumo account</option>
                  <option value="public">Public</option>
                </Select>
              </Field>
            ) : null}
            {kind === 'link' && accessMode !== 'public' && accessMode !== 'otp' && accessMode !== 'account' ? (
              <Field label="Password"><Input value={password} onChange={(event) => setPassword(event.target.value)} /></Field>
            ) : null}
            {kind === 'widget' ? (
              <Field label="Allowed domains" hint="Comma separated. Leave empty only for a deliberately public widget.">
                <Input value={domains} onChange={(event) => setDomains(event.target.value)} placeholder="example.com, www.example.com" />
              </Field>
            ) : null}
          </>
        )}
        {save.error ? <p className="text-sm text-danger">{(save.error as Error).message}</p> : null}
        {!result ? (
          <div className="flex flex-wrap justify-end gap-2">
            <Button onClick={onClose}>Cancel</Button>
            {kind === 'telegram' || kind === 'whatsapp' ? (
              <Button
                variant="outline"
                loading={save.isPending}
                title="Uses the default active, tested provider from Service configuration"
                onClick={() => save.mutate(true)}
              >
                Use configured provider
              </Button>
            ) : null}
            <Button variant="primary" loading={save.isPending} onClick={() => save.mutate(false)}>Connect</Button>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

function DeploymentDetailsModal({ deployment, onClose, onChanged }: { deployment: Deployment | null; onClose: () => void; onChanged: () => void }) {
  const detail = useQuery({
    queryKey: ['delivery', 'deployment', deployment?.id],
    queryFn: () => api<any>(`/delivery/deployments/${deployment!.id}`),
    enabled: Boolean(deployment),
  });
  const rollback = useMutation({
    mutationFn: (versionId: string) => api(`/delivery/deployments/${deployment!.id}/rollback`, { method: 'POST', body: { versionId } }),
    onSuccess: () => {
      detail.refetch();
      onChanged();
    },
  });
  if (!deployment) return null;
  return (
    <Modal open onClose={onClose} title={deployment.name} description={`${deployment.agentName} · ${deployment.clientName}`} size="xl">
      {detail.isLoading ? (
        <LoadingBlock />
      ) : (
        <div className="space-y-5">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="rounded-lg border border-line p-3"><p className="text-xs text-muted">Status</p><Badge tone={statusToneFor(detail.data.status)}>{detail.data.status}</Badge></div>
            <div className="rounded-lg border border-line p-3"><p className="text-xs text-muted">Channels</p><p className="text-sm">{detail.data.channels.length}</p></div>
            <div className="rounded-lg border border-line p-3"><p className="text-xs text-muted">Versions</p><p className="text-sm">{detail.data.versions.length}</p></div>
          </div>
          <div>
            <p className="mb-2 text-sm font-medium">Publish history</p>
            <div className="divide-y divide-line rounded-lg border border-line">
              {detail.data.versions.map((version: any) => (
                <div key={version.id} className="flex items-center justify-between px-3 py-2 text-sm">
                  <span>
                    v{version.version} <Badge tone={statusToneFor(version.status)}>{version.status}</Badge>
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={version.status === 'published'}
                    onClick={() => rollback.mutate(version.id)}
                  >
                    {version.status === 'published' ? 'Current' : 'Roll back'}
                  </Button>
                </div>
              ))}
            </div>
            <p className="mt-2 text-xs text-muted">
              Rollback restores agent instructions and model settings. Conversations, connected accounts and browser sessions stay intact.
            </p>
          </div>
          <div>
            <p className="mb-2 text-sm font-medium">Channel usage</p>
            {detail.data.usage.length === 0 ? (
              <p className="text-sm text-muted">No messages yet.</p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {detail.data.usage.map((row: any) => (
                  <div key={row.channel} className="rounded-lg border border-line px-3 py-2 text-sm">
                    {CHANNEL_LABELS[row.channel] ?? row.channel}: {row.messages} messages
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

function ClientDetailsModal({ client, onClose, onChanged }: { client: ClientRow | null; onClose: () => void; onChanged: () => void }) {
  const [channel, setChannel] = useState<'link' | 'whatsapp' | 'telegram' | 'widget'>('whatsapp');
  const [externalId, setExternalId] = useState('');
  const [identityId, setIdentityId] = useState('');
  const [email, setEmail] = useState('');
  const detail = useQuery({
    queryKey: ['delivery', 'client', client?.id],
    queryFn: () => api<any>(`/delivery/clients/${client!.id}`),
    enabled: Boolean(client),
  });
  const addIdentity = useMutation({
    mutationFn: () => api(`/delivery/clients/${client!.id}/identities`, { method: 'POST', body: { email: email || null, displayName: email || null } }),
    onSuccess: () => {
      setEmail('');
      detail.refetch();
      onChanged();
    },
  });
  const link = useMutation({
    mutationFn: () => api(`/delivery/clients/${client!.id}/links`, { method: 'POST', body: { identityId, channel, externalId } }),
    onSuccess: () => {
      setExternalId('');
      detail.refetch();
      onChanged();
    },
  });
  if (!client) return null;
  const identities = detail.data?.identities ?? [];
  return (
    <Modal open onClose={onClose} title={client.name} description={`${client.type} · ${client.status}`} size="xl">
      {detail.isLoading ? (
        <LoadingBlock />
      ) : (
        <div className="space-y-5">
          <div>
            <p className="mb-2 text-sm font-medium">Identities and channel links</p>
            {identities.length === 0 ? <p className="text-sm text-muted">No identities yet.</p> : null}
            <div className="space-y-2">
              {identities.map((identity: any) => (
                <div key={identity.id} className="rounded-lg border border-line p-3">
                  <p className="text-sm font-medium">{identity.displayName ?? identity.email ?? identity.id}</p>
                  <p className="text-xs text-muted">{identity.email ?? 'No email'}</p>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {(identity.links ?? []).map((item: any, index: number) => (
                      <Badge key={index} tone={item.verified ? 'success' : 'warning'}>
                        {item.channel}: {item.externalId}
                      </Badge>
                    ))}
                    {(identity.links ?? []).length === 0 ? <span className="text-xs text-muted">No channel links</span> : null}
                  </div>
                </div>
              ))}
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-2 rounded-lg border border-line p-3">
              <p className="text-sm font-medium">Add identity</p>
              <Input value={email} onChange={(event) => setEmail(event.target.value)} placeholder="person@example.com" type="email" />
              <Button size="sm" loading={addIdentity.isPending} disabled={!email} onClick={() => addIdentity.mutate()}>Add</Button>
            </div>
            <div className="space-y-2 rounded-lg border border-line p-3">
              <p className="text-sm font-medium">Link a channel identity</p>
              <Select value={channel} onChange={(event) => setChannel(event.target.value as any)}>
                <option value="whatsapp">WhatsApp number</option>
                <option value="telegram">Telegram user ID</option>
                <option value="widget">Widget visitor ID</option>
                <option value="link">Link email</option>
              </Select>
              <Select value={identityId} onChange={(event) => setIdentityId(event.target.value)}>
                <option value="">Select identity</option>
                {identities.map((identity: any) => (
                  <option key={identity.id} value={identity.id}>{identity.displayName ?? identity.email ?? identity.id}</option>
                ))}
              </Select>
              <Input value={externalId} onChange={(event) => setExternalId(event.target.value)} placeholder="e.g. 15551234567" />
              <Button size="sm" loading={link.isPending} disabled={!identityId || !externalId} onClick={() => link.mutate()}>Link</Button>
              <p className="text-xs text-muted">Only link an identifier after you verified it out of band, for example by a call or a signed message.</p>
            </div>
          </div>
          {link.error ? <p className="text-sm text-danger">{(link.error as Error).message}</p> : null}
        </div>
      )}
    </Modal>
  );
}
