import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Clock, Play, Plus, RefreshCw, Trash2, Workflow, Zap } from 'lucide-react';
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
  Table,
  Tabs,
  Td,
  Textarea,
  Th,
  statusTone,
  useToast,
} from '../components/ui';

interface WorkflowRow {
  id: string;
  name: string;
  description: string | null;
  triggerType: 'manual' | 'schedule' | 'webhook' | 'event';
  triggerConfig: Record<string, any> | null;
  isEnabled: boolean;
  lastRunAt: string | null;
  lastStatus: string | null;
  runCount: number;
  stepCount: number;
  executionCount: number;
  createdAt: string;
}

interface ExecutionRow {
  id: string;
  workflow_id: string;
  workflow_name: string;
  status: string;
  trigger: string;
  input: Record<string, any> | null;
  output: Record<string, any> | null;
  log: { step: string; type: string; status: string; detail?: string; ms?: number }[] | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
}

const TRIGGER_LABEL: Record<string, string> = {
  manual: 'Manual',
  schedule: 'Schedule',
  webhook: 'Webhook',
  event: 'Event',
};

export default function AutomationsPage() {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [tab, setTab] = useState<'workflows' | 'executions'>('workflows');
  const [createOpen, setCreateOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<WorkflowRow | null>(null);
  const [selectedExecution, setSelectedExecution] = useState<ExecutionRow | null>(null);

  const workflows = useQuery<{ workflows: WorkflowRow[] }>({
    queryKey: ['workflows'],
    queryFn: () => api('/workflows'),
  });
  const executions = useQuery<{ executions: ExecutionRow[] }>({
    queryKey: ['workflow-executions'],
    queryFn: () => api('/workflows/executions'),
    refetchInterval: tab === 'executions' ? 15_000 : false,
  });
  const agents = useQuery<{ agents: { id: string; name: string }[] }>({
    queryKey: ['agents'],
    queryFn: () => api('/agents'),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['workflows'] });
    void queryClient.invalidateQueries({ queryKey: ['workflow-executions'] });
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
  };

  const toggleMutation = useMutation({
    mutationFn: ({ id, isEnabled }: { id: string; isEnabled: boolean }) =>
      api(`/workflows/${id}`, { method: 'PATCH', body: { isEnabled } }),
    onSuccess: () => invalidate(),
    onError: (err) => push({ tone: 'error', title: 'Could not update automation', description: (err as Error).message }),
  });

  const runMutation = useMutation({
    mutationFn: (id: string) => api<{ queued: boolean; jobId: string }>(`/workflows/${id}/run`, { method: 'POST', body: { input: {} } }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Run queued', description: 'The worker picks it up within a few seconds.' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not start run', description: (err as Error).message }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/workflows/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingDelete(null);
      invalidate();
      push({ tone: 'success', title: 'Automation deleted' });
    },
    onError: (err) => push({ tone: 'error', title: 'Delete failed', description: (err as Error).message }),
  });

  const retryMutation = useMutation({
    mutationFn: (id: string) => api(`/workflows/executions/${id}/retry`, { method: 'POST', body: {} }),
    onSuccess: () => {
      invalidate();
      push({ tone: 'success', title: 'Retry queued' });
    },
    onError: (err) => push({ tone: 'error', title: 'Retry failed', description: (err as Error).message }),
  });

  const rows = workflows.data?.workflows ?? [];
  const runs = executions.data?.executions ?? [];
  const failed = runs.filter((run) => run.status === 'failed').length;

  const createWorkflow = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const agentId = String(form.get('agentId') ?? '');
    const prompt = String(form.get('prompt') ?? '').trim();
    const triggerType = String(form.get('triggerType') ?? 'manual');
    if (!agentId) {
      push({ tone: 'error', title: 'Choose an agent for the first step' });
      return;
    }
    const intervalMinutes = Number(form.get('intervalMinutes') ?? 0);
    const steps: Record<string, unknown>[] = [
      { type: 'agent', name: 'Run agent', config: { agentId, prompt: prompt || 'Continue the workflow.' } },
    ];
    if (form.get('notify') === 'on') {
      steps.push({
        type: 'notify',
        name: 'Notify workspace',
        config: { title: `${String(form.get('name') ?? 'Automation')} finished`, body: 'The agent run completed.' },
      });
    }
    try {
      await api('/workflows', {
        method: 'POST',
        body: {
          name: String(form.get('name') ?? '').trim(),
          description: String(form.get('description') ?? '').trim() || null,
          triggerType,
          triggerConfig: triggerType === 'schedule' ? { intervalMinutes: intervalMinutes || 60 } : {},
          isEnabled: form.get('isEnabled') === 'on',
          steps,
        },
      });
      setCreateOpen(false);
      invalidate();
      push({ tone: 'success', title: 'Automation created' });
    } catch (err) {
      push({ tone: 'error', title: 'Could not create automation', description: (err as Error).message });
    }
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Automations"
        description="Scheduled and triggered agent runs executed by the server-side job worker."
        actions={
          can('workflow.write') ? (
            <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setCreateOpen(true)}>
              New automation
            </Button>
          ) : null
        }
      />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Automations" value={rows.length} icon={<Workflow className="h-4 w-4" />} />
        <StatCard label="Enabled" value={rows.filter((row) => row.isEnabled).length} />
        <StatCard label="Total runs" value={rows.reduce((sum, row) => sum + row.runCount, 0)} icon={<Zap className="h-4 w-4" />} />
        <StatCard label="Failed runs" value={failed} hint="Retry from the execution log" />
      </div>

      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'workflows', label: 'Automations', badge: rows.length },
          { id: 'executions', label: 'Executions', badge: runs.length || undefined },
        ]}
      />

      {tab === 'workflows' ? (
        <Card>
          <CardBody className="p-0">
            {workflows.isLoading ? (
              <div className="p-4">
                <LoadingBlock lines={4} />
              </div>
            ) : workflows.error ? (
              <div className="p-4">
                <ErrorState error={workflows.error} onRetry={() => void workflows.refetch()} />
              </div>
            ) : rows.length === 0 ? (
              <EmptyState
                icon={<Workflow className="h-5 w-5" />}
                title="No automations yet"
                description="Chain an agent run with notifications on a schedule, a webhook or a manual trigger."
                action={
                  can('workflow.write') ? (
                    <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setCreateOpen(true)}>
                      Create automation
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>Automation</Th>
                    <Th>Trigger</Th>
                    <Th>Steps</Th>
                    <Th>Last run</Th>
                    <Th>Enabled</Th>
                    <Th />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((workflow) => (
                    <tr key={workflow.id}>
                      <Td>
                        <p className="text-[13px] font-medium text-fg">{workflow.name}</p>
                        <p className="max-w-xs truncate text-[11px] text-muted">{workflow.description ?? '—'}</p>
                      </Td>
                      <Td>
                        <div className="flex items-center gap-1.5 text-[12px] text-muted">
                          <Clock className="h-3 w-3" />
                          {TRIGGER_LABEL[workflow.triggerType] ?? workflow.triggerType}
                          {workflow.triggerType === 'schedule' && workflow.triggerConfig?.intervalMinutes ? (
                            <span className="font-mono text-[10.5px]">/{workflow.triggerConfig.intervalMinutes}m</span>
                          ) : null}
                        </div>
                      </Td>
                      <Td className="font-mono text-muted">{workflow.stepCount}</Td>
                      <Td>
                        <div className="flex flex-col gap-0.5">
                          <span className="text-[12px] text-muted">{workflow.lastRunAt ? timeAgo(workflow.lastRunAt) : 'never'}</span>
                          {workflow.lastStatus ? <Badge tone={statusTone(workflow.lastStatus)}>{workflow.lastStatus}</Badge> : null}
                        </div>
                      </Td>
                      <Td>
                        {can('workflow.write') ? (
                          <Switch
                            checked={workflow.isEnabled}
                            onChange={(next) => toggleMutation.mutate({ id: workflow.id, isEnabled: next })}
                          />
                        ) : (
                          <Badge tone={workflow.isEnabled ? 'success' : 'neutral'}>{workflow.isEnabled ? 'on' : 'off'}</Badge>
                        )}
                      </Td>
                      <Td>
                        <div className="flex justify-end gap-1">
                          {can('workflow.run') ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              icon={<Play className="h-3.5 w-3.5" />}
                              onClick={() => runMutation.mutate(workflow.id)}
                            >
                              Run
                            </Button>
                          ) : null}
                          {can('workflow.write') ? (
                            <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setPendingDelete(workflow)}>
                              Delete
                            </Button>
                          ) : null}
                        </div>
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </CardBody>
        </Card>
      ) : null}

      {tab === 'executions' ? (
        <Card>
          <CardHeader
            title="Execution log"
            description="Real worker runs. Select a row to inspect each step."
            action={
              <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => void executions.refetch()}>
                Refresh
              </Button>
            }
          />
          <CardBody className="p-0">
            {runs.length === 0 ? (
              <EmptyState icon={<Zap className="h-5 w-5" />} title="No runs yet" description="Run an automation to record an execution." />
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>Automation</Th>
                    <Th>Status</Th>
                    <Th>Trigger</Th>
                    <Th>Started</Th>
                    <Th>Duration</Th>
                    <Th />
                  </tr>
                </thead>
                <tbody>
                  {runs.map((run) => {
                    const duration =
                      run.finished_at && run.started_at
                        ? `${Math.max(0, Math.round((new Date(run.finished_at).getTime() - new Date(run.started_at).getTime()) / 1000))}s`
                        : '—';
                    return (
                      <tr key={run.id}>
                        <Td className="font-medium">{run.workflow_name}</Td>
                        <Td>
                          <Badge tone={statusTone(run.status)}>{run.status}</Badge>
                          {run.error ? <p className="mt-0.5 max-w-[240px] truncate text-[10.5px] text-danger">{run.error}</p> : null}
                        </Td>
                        <Td className="capitalize text-muted">{run.trigger}</Td>
                        <Td className="whitespace-nowrap text-muted">{formatDateTime(run.started_at)}</Td>
                        <Td className="font-mono text-muted">{duration}</Td>
                        <Td>
                          <div className="flex justify-end gap-1">
                            <Button size="sm" variant="ghost" onClick={() => setSelectedExecution(run)}>
                              Steps
                            </Button>
                            {can('workflow.run') ? (
                              <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => retryMutation.mutate(run.id)}>
                                Retry
                              </Button>
                            ) : null}
                          </div>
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

      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="New automation" size="lg">
        <form onSubmit={createWorkflow} className="space-y-4">
          <Field label="Name">
            <Input name="name" required minLength={2} placeholder="Daily pipeline summary" />
          </Field>
          <Field label="Description" hint="optional">
            <Textarea name="description" rows={2} placeholder="Runs every morning and posts a summary." />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Trigger">
              <Select name="triggerType" defaultValue="manual">
                <option value="manual">Manual</option>
                <option value="schedule">Schedule</option>
                <option value="webhook">Webhook</option>
                <option value="event">Event</option>
              </Select>
            </Field>
            <Field label="Interval" hint="schedule only">
              <Input name="intervalMinutes" type="number" min={1} max={10080} defaultValue={60} />
            </Field>
          </div>
          <Field label="Agent">
            <Select name="agentId" required defaultValue="">
              <option value="" disabled>
                Choose an agent
              </option>
              {(agents.data?.agents ?? []).map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Prompt" description="Sent to the agent as the first message of the run.">
            <Textarea name="prompt" rows={3} placeholder="Summarise yesterday's conversations and flag anything urgent." />
          </Field>
          <div className="flex flex-col gap-2">
            <label className="flex items-center gap-2 text-[13px] text-fg">
              <input type="checkbox" name="isEnabled" defaultChecked className="h-4 w-4 rounded border-line" />
              Enable this automation immediately
            </label>
            <label className="flex items-center gap-2 text-[13px] text-fg">
              <input type="checkbox" name="notify" className="h-4 w-4 rounded border-line" />
              Add a workspace notification after the run
            </label>
          </div>
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary">
              Create automation
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(selectedExecution)}
        onClose={() => setSelectedExecution(null)}
        title={`Run of ${selectedExecution?.workflow_name ?? ''}`}
        description={selectedExecution ? `Started ${formatDateTime(selectedExecution.started_at)}` : undefined}
        footer={
          <Button variant="outline" onClick={() => setSelectedExecution(null)}>
            Close
          </Button>
        }
      >
        <div className="space-y-3">
          {(selectedExecution?.log ?? []).length === 0 ? (
            <p className="text-[12.5px] text-muted">No step log recorded for this run.</p>
          ) : (
            (selectedExecution?.log ?? []).map((step, index) => (
              <div key={`${step.step}-${index}`} className="rounded-lg border border-line bg-elevated/40 px-3 py-2">
                <div className="flex items-center gap-2 text-[12.5px]">
                  <Badge tone={statusTone(step.status)}>{step.status}</Badge>
                  <span className="font-medium text-fg">{step.step}</span>
                  <span className="text-[11px] text-muted">{step.type}</span>
                  {step.ms ? <span className="ml-auto font-mono text-[10.5px] text-muted">{step.ms}ms</span> : null}
                </div>
                {step.detail ? <p className="mt-1 text-[11.5px] text-muted">{step.detail}</p> : null}
              </div>
            ))
          )}
          {selectedExecution?.error ? (
            <p className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger">{selectedExecution.error}</p>
          ) : null}
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => pendingDelete && deleteMutation.mutate(pendingDelete.id)}
        loading={deleteMutation.isPending}
        title={`Delete ${pendingDelete?.name ?? 'automation'}?`}
        description="Scheduled runs stop immediately. Past executions are retained in the log."
        confirmLabel="Delete automation"
      />
    </div>
  );
}
