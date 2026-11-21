import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Mail, UserPlus, Users, X } from 'lucide-react';
import { api, formatDate, formatDateTime, timeAgo } from '../lib/api';
import { useAuth } from '../lib/auth';
import {
  Avatar,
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
  Table,
  Tabs,
  Td,
  Th,
  statusTone,
  useToast,
} from '../components/ui';

interface Member {
  id: string;
  userId?: string;
  user_id?: string;
  name?: string;
  email?: string;
  role: 'owner' | 'admin' | 'agent_manager' | 'member' | 'viewer';
  status?: string;
  joinedAt?: string;
  joined_at?: string;
  created_at?: string;
  lastActiveAt?: string;
  last_active_at?: string;
}

interface Invitation {
  id: string;
  email: string;
  role: string;
  status?: string;
  expiresAt?: string;
  expires_at?: string;
  createdAt?: string;
  created_at?: string;
  acceptedAt?: string | null;
}

interface AuditEntry {
  id: string;
  action: string;
  resource_type: string | null;
  metadata: Record<string, any> | null;
  created_at: string;
  actor_name: string | null;
  actor_email: string | null;
}

const ASSIGNABLE = [
  { value: 'admin', label: 'Administrator' },
  { value: 'agent_manager', label: 'Agent manager' },
  { value: 'member', label: 'Member' },
  { value: 'viewer', label: 'Read-only viewer' },
] as const;

const ROLE_LABEL: Record<string, string> = {
  owner: 'Owner',
  admin: 'Administrator',
  agent_manager: 'Agent manager',
  member: 'Member',
  viewer: 'Viewer',
};

export default function TeamPage() {
  const { me, can } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [tab, setTab] = useState<'members' | 'invitations' | 'audit'>('members');
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [pendingRemove, setPendingRemove] = useState<Member | null>(null);

  const members = useQuery<{ members: Member[] }>({
    queryKey: ['members'],
    queryFn: () => api('/orgs/current/members'),
  });
  const invitations = useQuery<{ invitations: Invitation[] }>({
    queryKey: ['invitations'],
    queryFn: () => api('/orgs/current/invitations'),
  });
  const audit = useQuery<{ logs: AuditEntry[] }>({
    queryKey: ['audit'],
    queryFn: () => api('/orgs/current/audit?limit=100'),
    enabled: tab === 'audit' && can('audit.read'),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['members'] });
    void queryClient.invalidateQueries({ queryKey: ['invitations'] });
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
  };

  const roleMutation = useMutation({
    mutationFn: ({ memberId, role }: { memberId: string; role: string }) =>
      api(`/orgs/current/members/${memberId}`, { method: 'PATCH', body: { role } }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Role updated' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not change role', description: (err as Error).message }),
  });

  const removeMutation = useMutation({
    mutationFn: (memberId: string) => api(`/orgs/current/members/${memberId}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingRemove(null);
      invalidate();
      push({ tone: 'success', title: 'Member removed' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not remove member', description: (err as Error).message }),
  });

  const revokeMutation = useMutation({
    mutationFn: (id: string) => api(`/orgs/current/invitations/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['invitations'] });
      push({ tone: 'success', title: 'Invitation revoked' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not revoke invitation', description: (err as Error).message }),
  });

  const rows = members.data?.members ?? [];
  const pendingInvites = (invitations.data?.invitations ?? []).filter((invite) => !invite.acceptedAt);

  const invite = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const result = await api<{ inviteUrl: string; note: string }>('/orgs/current/invitations', {
        method: 'POST',
        body: { email: String(form.get('email') ?? '').trim(), role: String(form.get('role') ?? 'member') },
      });
      setInviteOpen(false);
      setInviteLink(result.inviteUrl);
      void queryClient.invalidateQueries({ queryKey: ['invitations'] });
      push({ tone: 'success', title: 'Invitation created', description: result.note });
    } catch (err) {
      push({ tone: 'error', title: 'Could not invite', description: (err as Error).message });
    }
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Team & members"
        description="Roles are enforced by the API on every request, not by hiding buttons in the interface."
        actions={
          can('member.invite') ? (
            <Button variant="primary" icon={<UserPlus className="h-4 w-4" />} onClick={() => setInviteOpen(true)}>
              Invite member
            </Button>
          ) : null
        }
      />

      <div className="grid gap-3 sm:grid-cols-3">
        <StatCard label="Members" value={rows.length} icon={<Users className="h-4 w-4" />} hint={me?.currentOrg?.name} />
        <StatCard label="Pending invitations" value={pendingInvites.length} />
        <StatCard label="Your role" value={ROLE_LABEL[me?.role ?? ''] ?? '—'} />
      </div>

      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'members', label: 'Members', badge: rows.length },
          { id: 'invitations', label: 'Invitations', badge: pendingInvites.length || undefined },
          ...(can('audit.read') ? [{ id: 'audit' as const, label: 'Audit log' }] : []),
        ]}
      />

      {tab === 'members' ? (
        <Card>
          <CardBody className="p-0">
            {members.isLoading ? (
              <div className="p-4">
                <LoadingBlock lines={3} />
              </div>
            ) : members.error ? (
              <div className="p-4">
                <ErrorState error={members.error} onRetry={() => void members.refetch()} />
              </div>
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>Member</Th>
                    <Th>Role</Th>
                    <Th>Status</Th>
                    <Th>Joined</Th>
                    <Th />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((member) => {
                    const id = member.id;
                    const name = member.name ?? member.email ?? 'Member';
                    const joined = member.joinedAt ?? member.joined_at ?? member.created_at;
                    const isOwner = member.role === 'owner';
                    return (
                      <tr key={id}>
                        <Td>
                          <div className="flex items-center gap-2.5">
                            <Avatar name={name} size={30} />
                            <div className="min-w-0">
                              <p className="truncate text-[13px] font-medium text-fg">{name}</p>
                              <p className="truncate text-[11.5px] text-muted">{member.email ?? '—'}</p>
                            </div>
                          </div>
                        </Td>
                        <Td>
                          {isOwner || !can('member.update') ? (
                            <Badge tone={isOwner ? 'accent' : 'neutral'}>{ROLE_LABEL[member.role] ?? member.role}</Badge>
                          ) : (
                            <Select
                              value={member.role}
                              className="h-8 w-auto min-w-[140px] text-[12px]"
                              onChange={(event) => roleMutation.mutate({ memberId: id, role: event.target.value })}
                            >
                              {ASSIGNABLE.map((role) => (
                                <option key={role.value} value={role.value}>
                                  {role.label}
                                </option>
                              ))}
                            </Select>
                          )}
                        </Td>
                        <Td>
                          <Badge tone={statusTone(member.status ?? 'active')}>{member.status ?? 'active'}</Badge>
                        </Td>
                        <Td className="whitespace-nowrap text-muted">{joined ? formatDate(joined) : '—'}</Td>
                        <Td>
                          {can('member.remove') && !isOwner ? (
                            <div className="flex justify-end">
                              <Button size="sm" variant="ghost" icon={<X className="h-3.5 w-3.5" />} onClick={() => setPendingRemove(member)}>
                                Remove
                              </Button>
                            </div>
                          ) : null}
                        </Td>
                      </tr>
                    );
                  })}
                </tbody>
              </Table>
            )}
          </CardBody>
        </Card>
      ) : null}

      {tab === 'invitations' ? (
        <Card>
          <CardHeader
            title="Invitations"
            description="Invitations expire after 7 days. No email provider is configured, so share the generated link directly."
          />
          <CardBody className="p-0">
            {(invitations.data?.invitations ?? []).length === 0 ? (
              <EmptyState icon={<Mail className="h-5 w-5" />} title="No invitations" description="Invite a teammate to give them access to this workspace." />
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>Email</Th>
                    <Th>Role</Th>
                    <Th>Status</Th>
                    <Th>Expires</Th>
                    <Th>Created</Th>
                    <Th />
                  </tr>
                </thead>
                <tbody>
                  {(invitations.data?.invitations ?? []).map((invitation) => (
                    <tr key={invitation.id}>
                      <Td>{invitation.email}</Td>
                      <Td className="text-muted">{ROLE_LABEL[invitation.role] ?? invitation.role}</Td>
                      <Td>
                        <Badge tone={invitation.acceptedAt ? 'success' : 'warning'}>
                          {invitation.acceptedAt ? 'accepted' : invitation.status ?? 'pending'}
                        </Badge>
                      </Td>
                      <Td className="whitespace-nowrap text-muted">
                        {invitation.expiresAt || invitation.expires_at ? formatDateTime(invitation.expiresAt ?? invitation.expires_at) : '—'}
                      </Td>
                      <Td className="whitespace-nowrap text-muted">
                        {invitation.createdAt || invitation.created_at ? timeAgo(invitation.createdAt ?? invitation.created_at) : '—'}
                      </Td>
                      <Td>
                        {can('member.invite') && !invitation.acceptedAt ? (
                          <div className="flex justify-end">
                            <Button size="sm" variant="ghost" onClick={() => revokeMutation.mutate(invitation.id)}>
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
          </CardBody>
        </Card>
      ) : null}

      {tab === 'audit' ? (
        <Card>
          <CardHeader title="Audit log" description="Every sensitive action in this workspace is recorded server-side." />
          <CardBody className="p-0">
            {audit.isLoading ? (
              <div className="p-4">
                <LoadingBlock lines={4} />
              </div>
            ) : (audit.data?.logs ?? []).length === 0 ? (
              <EmptyState title="No audit entries" description="Actions such as role changes, provider edits and billing changes appear here." />
            ) : (
              <ul className="divide-y divide-line/60">
                {(audit.data?.logs ?? []).map((entry) => (
                  <li key={entry.id} className="flex flex-wrap items-center gap-2 px-5 py-2.5">
                    <Badge tone="neutral" className="font-mono text-[10px]">
                      {entry.action}
                    </Badge>
                    <span className="text-[12.5px] text-fg">{entry.actor_name ?? entry.actor_email ?? 'System'}</span>
                    {entry.resource_type ? <span className="text-[11.5px] text-muted">on {entry.resource_type}</span> : null}
                    <span className="ml-auto font-mono text-[10.5px] text-muted/70">{formatDateTime(entry.created_at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
      ) : null}

      <Modal open={inviteOpen} onClose={() => setInviteOpen(false)} title="Invite a member" size="sm">
        <form onSubmit={invite} className="space-y-4">
          <Field label="Email address">
            <Input name="email" type="email" required placeholder="teammate@company.com" />
          </Field>
          <Field label="Role">
            <Select name="role" defaultValue="member">
              {ASSIGNABLE.map((role) => (
                <option key={role.value} value={role.value}>
                  {role.label}
                </option>
              ))}
            </Select>
          </Field>
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => setInviteOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary">
              Create invitation
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(inviteLink)}
        onClose={() => setInviteLink(null)}
        title="Invitation link"
        description="Share this link with your teammate. It can only be used once and expires in 7 days."
        size="sm"
        footer={
          <Button variant="primary" onClick={() => setInviteLink(null)}>
            Done
          </Button>
        }
      >
        <div className="flex items-center gap-2 rounded-lg border border-line bg-elevated/60 px-3 py-2">
          <code className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-fg">{inviteLink}</code>
          <Button
            size="sm"
            variant="ghost"
            icon={<Copy className="h-3.5 w-3.5" />}
            onClick={async () => {
              if (inviteLink) await navigator.clipboard.writeText(inviteLink).catch(() => {});
              push({ tone: 'success', title: 'Link copied' });
            }}
          >
            Copy
          </Button>
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(pendingRemove)}
        onClose={() => setPendingRemove(null)}
        onConfirm={() => pendingRemove && removeMutation.mutate(pendingRemove.id)}
        loading={removeMutation.isPending}
        title={`Remove ${pendingRemove?.name ?? pendingRemove?.email ?? 'member'}?`}
        description="They immediately lose access to this workspace. Their conversations and history are retained."
        confirmLabel="Remove member"
      />
    </div>
  );
}
