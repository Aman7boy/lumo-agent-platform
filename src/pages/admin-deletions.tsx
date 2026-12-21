import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Trash2 } from 'lucide-react';
import { api, formatDateTime } from '../lib/api';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  ErrorState,
  Field,
  Input,
  LoadingBlock,
  PageHeader,
  Table,
  Td,
  Th,
  statusTone,
  useToast,
} from '../components/ui';

interface DeletionQueue {
  pending: {
    id: string;
    name: string;
    slug: string;
    status: string;
    deletion_status: string;
    deletion_requested_at: string | null;
    deletion_purge_after: string | null;
    deletion_reason: string | null;
    requested_by: string | null;
  }[];
  events: {
    id: string;
    org_id: string | null;
    org_name: string;
    action: string;
    status: string;
    metadata: Record<string, any> | null;
    created_at: string;
  }[];
}

export default function AdminDeletionsPage() {
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [confirm, setConfirm] = useState<Record<string, string>>({});

  const queue = useQuery<DeletionQueue>({ queryKey: ['admin', 'deletions'], queryFn: () => api('/admin/deletions') });

  const cancel = useMutation({
    mutationFn: (id: string) => api(`/admin/organizations/${id}/deletion/cancel`, { method: 'POST', body: {} }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['admin'] });
      push({ tone: 'success', title: 'Deletion cancelled' });
    },
    onError: (error) => push({ tone: 'error', title: 'Could not cancel deletion', description: (error as Error).message }),
  });

  const purge = useMutation({
    mutationFn: (id: string) => api(`/admin/organizations/${id}/purge`, { method: 'POST', body: { confirm: 'DELETE' } }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['admin'] });
      push({ tone: 'success', title: 'Organization permanently deleted' });
    },
    onError: (error) => push({ tone: 'error', title: 'Purge failed', description: (error as Error).message }),
  });

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Platform administration"
        title="Deletion management"
        description="Organizations awaiting permanent deletion. Data is preserved until an administrator confirms the purge."
      />

      <Card className="border-danger/25">
        <CardHeader
          title="Pending deletion"
          description="Deleting removes agents, conversations, messages, documents, stored files, integrations and queued jobs. User accounts are kept."
          action={<Badge tone="danger">{queue.data?.pending.length ?? 0} pending</Badge>}
        />
        <CardBody className="p-0">
          {queue.isLoading ? (
            <div className="p-4">
              <LoadingBlock lines={4} />
            </div>
          ) : queue.error ? (
            <div className="p-4">
              <ErrorState error={queue.error} onRetry={() => void queue.refetch()} />
            </div>
          ) : (queue.data?.pending ?? []).length === 0 ? (
            <EmptyState title="Nothing pending" description="No organization is scheduled for deletion." icon={<Trash2 className="h-5 w-5" />} />
          ) : (
            <ul className="divide-y divide-line/60">
              {queue.data!.pending.map((org) => (
                <li key={org.id} className="space-y-2 px-5 py-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link to={`/app/admin/organizations/${org.id}`} className="text-[13px] font-medium text-fg hover:underline">
                      {org.name}
                    </Link>
                    <span className="font-mono text-[11px] text-muted">{org.slug}</span>
                    <Badge tone={statusTone(org.status)}>{org.status}</Badge>
                    <Badge tone="danger">{org.deletion_status}</Badge>
                    <span className="ml-auto text-[11px] text-muted">
                      Purge after {formatDateTime(org.deletion_purge_after)}
                    </span>
                  </div>
                  <p className="text-[11.5px] text-muted">
                    Requested {formatDateTime(org.deletion_requested_at)} by {org.requested_by ?? 'unknown'}
                    {org.deletion_reason ? ` · ${org.deletion_reason}` : ''}
                  </p>
                  <div className="flex flex-wrap items-end gap-2">
                    <Button size="sm" variant="outline" loading={cancel.isPending} onClick={() => cancel.mutate(org.id)}>
                      Cancel deletion
                    </Button>
                    <div className="w-44">
                      <Field label="Type DELETE to purge">
                        <Input
                          value={confirm[org.id] ?? ''}
                          onChange={(event) => setConfirm({ ...confirm, [org.id]: event.target.value })}
                          placeholder="DELETE"
                        />
                      </Field>
                    </div>
                    <Button
                      size="sm"
                      variant="danger"
                      icon={<AlertTriangle className="h-3.5 w-3.5" />}
                      disabled={(confirm[org.id] ?? '') !== 'DELETE'}
                      loading={purge.isPending}
                      onClick={() => purge.mutate(org.id)}
                    >
                      Delete permanently
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Deletion history" description="Requests, cancellations, purges and failures with their record counts." />
        <CardBody className="p-0">
          {(queue.data?.events ?? []).length === 0 ? (
            <p className="px-5 py-8 text-center text-[12px] text-muted">No deletion events recorded.</p>
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Organization</Th>
                  <Th>Action</Th>
                  <Th>Result</Th>
                  <Th>Details</Th>
                  <Th>When</Th>
                </tr>
              </thead>
              <tbody>
                {queue.data!.events.map((event) => (
                  <tr key={event.id}>
                    <Td className="text-[12.5px] text-fg">{event.org_name}</Td>
                    <Td>
                      <Badge tone="neutral">{event.action}</Badge>
                    </Td>
                    <Td>
                      <Badge tone={event.status === 'failed' ? 'danger' : event.status === 'purged' ? 'success' : 'neutral'}>
                        {event.status}
                      </Badge>
                    </Td>
                    <Td className="max-w-[280px] truncate font-mono text-[10.5px] text-muted">
                      {event.metadata ? JSON.stringify(event.metadata) : '—'}
                    </Td>
                    <Td className="text-[11.5px] text-muted">{formatDateTime(event.created_at)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
