import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  Blocks,
  Check,
  ExternalLink,
  Link2,
  Play,
  Plug,
  Plus,
  ShieldCheck,
  Trash2,
  X,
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
  Table,
  Tabs,
  Td,
  Textarea,
  Th,
  cn,
  statusTone,
  useToast,
} from '../components/ui';

/* ----------------------------------- tools --------------------------------- */

interface Tool {
  id: string;
  key: string;
  name: string;
  description: string;
  category: string;
  kind: string;
  config: Record<string, any>;
  schema: Record<string, any> | null;
  requiresApproval: boolean;
  isSystem: boolean;
  isEnabled: boolean;
  integrationId: string | null;
  agentCount: number;
  executionCount: number;
  createdAt: string;
}

interface Approval {
  id: string;
  tool_key: string;
  arguments: Record<string, any>;
  requires_approval: boolean;
  created_at: string;
  conversation_id: string | null;
  agent_name: string | null;
  conversation_title: string | null;
}

interface Execution {
  id: string;
  tool_key: string;
  status: string;
  arguments: Record<string, any>;
  result: unknown;
  error: string | null;
  duration_ms: number | null;
  created_at: string;
  agent_name: string | null;
}

const KINDS = ['http', 'integration', 'builtin'] as const;

export const ToolsPage = () => {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [tab, setTab] = useState<'tools' | 'approvals' | 'executions'>('tools');
  const [createOpen, setCreateOpen] = useState(false);
  const [testTarget, setTestTarget] = useState<Tool | null>(null);
  const [testArgs, setTestArgs] = useState('{}');
  const [testResult, setTestResult] = useState<{ ok?: boolean; status?: number; durationMs?: number; body?: unknown; error?: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Tool | null>(null);

  const tools = useQuery<{ tools: Tool[] }>({ queryKey: ['tools'], queryFn: () => api('/tools') });
  const approvals = useQuery<{ approvals: Approval[] }>({
    queryKey: ['approvals'],
    queryFn: () => api('/tools/approvals'),
    refetchInterval: 20_000,
  });
  const executions = useQuery<{ executions: Execution[] }>({
    queryKey: ['tool-executions'],
    queryFn: () => api('/tools/executions?limit=100'),
    enabled: tab === 'executions',
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['tools'] });
    void queryClient.invalidateQueries({ queryKey: ['approvals'] });
    void queryClient.invalidateQueries({ queryKey: ['tool-executions'] });
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
  };

  const toggleMutation = useMutation({
    mutationFn: ({ id, isEnabled }: { id: string; isEnabled: boolean }) =>
      api(`/tools/${id}`, { method: 'PATCH', body: { isEnabled } }),
    onSuccess: (_result, variables) => {
      invalidate();
      push({ tone: 'success', title: variables.isEnabled ? 'Tool enabled' : 'Tool disabled' });
    },
    onError: (err) => push({ tone: 'error', title: 'Could not update tool', description: (err as Error).message }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/tools/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingDelete(null);
      invalidate();
      push({ tone: 'success', title: 'Tool deleted' });
    },
    onError: (err) => push({ tone: 'error', title: 'Delete failed', description: (err as Error).message }),
  });

  const testMutation = useMutation({
    mutationFn: async () => {
      if (!testTarget) throw new Error('No tool selected');
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(testArgs || '{}');
      } catch {
        throw new Error('Arguments must be valid JSON');
      }
      return api<typeof testResult>(`/tools/${testTarget.id}/test`, { method: 'POST', body: { arguments: args } });
    },
    onSuccess: (result) => {
      setTestResult(result ?? null);
      invalidate();
    },
    onError: (err) => {
      setTestResult({ ok: false, error: (err as Error).message });
      invalidate();
    },
  });

  const approvalMutation = useMutation({
    mutationFn: ({ id, approve }: { id: string; approve: boolean }) =>
      api(`/tools/approvals/${id}/${approve ? 'approve' : 'reject'}`, { method: 'POST', body: {} }),
    onSuccess: (result, variables) => {
      invalidate();
      push({
        tone: variables.approve ? 'success' : 'info',
        title: variables.approve ? 'Action approved and executed' : 'Action rejected',
        description: (result as { message?: string })?.message,
      });
    },
    onError: (err) => push({ tone: 'error', title: 'Approval failed', description: (err as Error).message }),
  });

  const rows = tools.data?.tools ?? [];
  const pending = approvals.data?.approvals ?? [];
  const custom = rows.filter((tool) => !tool.isSystem);

  const createTool = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    let headers: Record<string, string> | undefined;
    const rawHeaders = String(form.get('headers') ?? '').trim();
    if (rawHeaders) {
      try {
        headers = JSON.parse(rawHeaders) as Record<string, string>;
      } catch {
        push({ tone: 'error', title: 'Headers must be a JSON object' });
        return;
      }
    }
    let schema: Record<string, any> | undefined;
    const rawSchema = String(form.get('schema') ?? '').trim();
    if (rawSchema) {
      try {
        schema = JSON.parse(rawSchema) as Record<string, any>;
      } catch {
        push({ tone: 'error', title: 'Input schema must be valid JSON' });
        return;
      }
    }
    try {
      await api('/tools', {
        method: 'POST',
        body: {
          name: String(form.get('name') ?? '').trim(),
          description: String(form.get('description') ?? '').trim(),
          category: String(form.get('category') ?? 'custom').trim() || 'custom',
          method: String(form.get('method') ?? 'GET'),
          url: String(form.get('url') ?? '').trim(),
          headers,
          schema,
          requiresApproval: form.get('requiresApproval') === 'on',
          isEnabled: true,
        },
      });
      setCreateOpen(false);
      invalidate();
      push({ tone: 'success', title: 'Tool created', description: 'Attach it to an agent to let the model call it.' });
    } catch (err) {
      push({ tone: 'error', title: 'Could not create tool', description: (err as Error).message });
    }
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Tools"
        description="Server-side actions agents can call. Every invocation is validated, permission-checked and logged."
        actions={
          can('tool.write') ? (
            <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setCreateOpen(true)}>
              New tool
            </Button>
          ) : null
        }
      />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Tools" value={rows.length} hint={`${custom.length} custom`} icon={<Blocks className="h-4 w-4" />} />
        <StatCard label="Enabled" value={rows.filter((tool) => tool.isEnabled).length} />
        <StatCard label="Awaiting approval" value={pending.length} hint="Human-in-the-loop actions" />
        <StatCard label="Executions" value={rows.reduce((sum, tool) => sum + tool.executionCount, 0)} />
      </div>

      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'tools', label: 'Tools', badge: rows.length },
          { id: 'approvals', label: 'Approvals', badge: pending.length || undefined },
          { id: 'executions', label: 'Execution log' },
        ]}
      />

      {tab === 'tools' ? (
        tools.isLoading ? (
          <Card>
            <CardBody>
              <LoadingBlock lines={4} />
            </CardBody>
          </Card>
        ) : tools.error ? (
          <ErrorState error={tools.error} onRetry={() => void tools.refetch()} />
        ) : rows.length === 0 ? (
          <Card>
            <EmptyState
              icon={<Blocks className="h-5 w-5" />}
              title="No tools available"
              description="Create an HTTP tool or connect an integration. Agents can only call tools that exist and are enabled."
            />
          </Card>
        ) : (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {rows.map((tool) => (
              <Card key={tool.id} className="flex flex-col">
                <CardBody className="flex-1 space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-[14px] font-semibold text-fg">{tool.name}</p>
                      <p className="truncate font-mono text-[10.5px] text-muted">{tool.key}</p>
                    </div>
                    <Badge tone={tool.isEnabled ? 'success' : 'neutral'}>{tool.isEnabled ? 'enabled' : 'disabled'}</Badge>
                  </div>
                  <p className="line-clamp-3 text-[12px] leading-relaxed text-muted">{tool.description}</p>
                  <div className="flex flex-wrap gap-1.5">
                    <Badge tone="neutral">{tool.kind}</Badge>
                    <Badge tone="neutral">{tool.category}</Badge>
                    {tool.isSystem ? <Badge tone="accent">built-in</Badge> : null}
                    {tool.requiresApproval ? <Badge tone="warning">approval</Badge> : null}
                  </div>
                  <p className="text-[11px] text-muted">
                    {tool.agentCount} agent{tool.agentCount === 1 ? '' : 's'} · {tool.executionCount} call
                    {tool.executionCount === 1 ? '' : 's'}
                  </p>
                </CardBody>
                <div className="flex items-center justify-between gap-2 border-t border-line px-4 py-2.5">
                  {can('tool.write') ? (
                    <Switch
                      checked={tool.isEnabled}
                      onChange={(next) => toggleMutation.mutate({ id: tool.id, isEnabled: next })}
                      label={<span className="text-[12px]">{tool.isEnabled ? 'Enabled' : 'Disabled'}</span>}
                    />
                  ) : (
                    <span className="text-[12px] text-muted">{tool.isEnabled ? 'Enabled' : 'Disabled'}</span>
                  )}
                  <div className="flex items-center gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Play className="h-3.5 w-3.5" />}
                      onClick={() => {
                        setTestTarget(tool);
                        setTestArgs('{}');
                        setTestResult(null);
                      }}
                    >
                      Test
                    </Button>
                    {can('tool.write') && !tool.isSystem ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<Trash2 className="h-3.5 w-3.5" />}
                        onClick={() => setPendingDelete(tool)}
                      >
                        Delete
                      </Button>
                    ) : null}
                  </div>
                </div>
              </Card>
            ))}
          </div>
        )
      ) : null}

      {tab === 'approvals' ? (
        <Card>
          <CardHeader
            title="Pending approvals"
            description="Sensitive tool calls pause here until a human approves them. Agents cannot bypass this."
          />
          <CardBody className="p-0">
            {approvals.isLoading ? (
              <div className="p-4">
                <LoadingBlock lines={3} />
              </div>
            ) : pending.length === 0 ? (
              <EmptyState icon={<ShieldCheck className="h-5 w-5" />} title="Nothing waiting" description="No tool call currently requires approval." />
            ) : (
              <ul className="divide-y divide-line/60">
                {pending.map((approval) => (
                  <li key={approval.id} className="px-5 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone="warning">{approval.tool_key}</Badge>
                      {approval.agent_name ? <span className="text-[12px] text-muted">by {approval.agent_name}</span> : null}
                      <span className="text-[11px] text-muted/70">{timeAgo(approval.created_at)}</span>
                      <div className="ml-auto flex gap-2">
                        {can('tool.approve') ? (
                          <>
                            <Button
                              size="sm"
                              variant="primary"
                              icon={<Check className="h-3.5 w-3.5" />}
                              loading={approvalMutation.isPending}
                              onClick={() => approvalMutation.mutate({ id: approval.id, approve: true })}
                            >
                              Approve & run
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              icon={<X className="h-3.5 w-3.5" />}
                              onClick={() => approvalMutation.mutate({ id: approval.id, approve: false })}
                            >
                              Reject
                            </Button>
                          </>
                        ) : (
                          <span className="text-[11.5px] text-muted">You need tool approval permission</span>
                        )}
                      </div>
                    </div>
                    <pre className="mt-2 max-h-40 overflow-auto rounded-md border border-line bg-elevated/50 p-2 font-mono text-[11px] text-muted">
                      {JSON.stringify(approval.arguments, null, 2)}
                    </pre>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
      ) : null}

      {tab === 'executions' ? (
        <Card>
          <CardHeader title="Execution log" description="The last 100 real tool invocations in this workspace." />
          <CardBody className="p-0">
            {executions.isLoading ? (
              <div className="p-4">
                <LoadingBlock lines={4} />
              </div>
            ) : (executions.data?.executions ?? []).length === 0 ? (
              <EmptyState icon={<Zap className="h-5 w-5" />} title="No executions yet" description="Run an agent in the playground to see tool calls here." />
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>Tool</Th>
                    <Th>Agent</Th>
                    <Th>Status</Th>
                    <Th>Duration</Th>
                    <Th>Result</Th>
                    <Th>When</Th>
                  </tr>
                </thead>
                <tbody>
                  {(executions.data?.executions ?? []).map((execution) => (
                    <tr key={execution.id}>
                      <Td className="font-mono text-[11.5px]">{execution.tool_key}</Td>
                      <Td className="text-muted">{execution.agent_name ?? '—'}</Td>
                      <Td>
                        <Badge tone={statusTone(execution.status)}>{execution.status}</Badge>
                      </Td>
                      <Td className="font-mono text-muted">{execution.duration_ms ? `${execution.duration_ms}ms` : '—'}</Td>
                      <Td className="max-w-[280px]">
                        <p className="truncate text-[11.5px] text-muted">
                          {execution.error ?? JSON.stringify(execution.result ?? {}).slice(0, 120)}
                        </p>
                      </Td>
                      <Td className="whitespace-nowrap text-muted">{formatDateTime(execution.created_at)}</Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </CardBody>
        </Card>
      ) : null}

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create a tool"
        description="A custom tool is an HTTP request the server performs on the agent's behalf."
        size="lg"
      >
        <form onSubmit={createTool} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Name" htmlFor="tool-name">
              <Input id="tool-name" name="name" required minLength={2} placeholder="Look up order status" />
            </Field>
            <Field label="Category" htmlFor="tool-category">
              <Input id="tool-category" name="category" placeholder="support" />
            </Field>
          </div>
          <Field label="Description" description="The model chooses tools from this description — be specific.">
            <Textarea name="description" required minLength={5} rows={2} placeholder="Fetches the shipping status for an order id." />
          </Field>
          <div className="grid gap-3 sm:grid-cols-[110px_1fr]">
            <Field label="Method">
              <Select name="method" defaultValue="GET">
                <option>GET</option>
                <option>POST</option>
                <option>PUT</option>
                <option>PATCH</option>
                <option>DELETE</option>
              </Select>
            </Field>
            <Field label="Endpoint URL">
              <Input name="url" required type="url" placeholder="https://api.example.com/orders/{orderId}" />
            </Field>
          </div>
          <Field label="Input schema" hint="JSON Schema, optional">
            <Textarea
              name="schema"
              rows={4}
              className="font-mono text-[11.5px]"
              placeholder='{"type":"object","properties":{"orderId":{"type":"string"}},"required":["orderId"]}'
            />
          </Field>
          <Field label="Headers" hint="JSON object, optional">
            <Textarea name="headers" rows={2} className="font-mono text-[11.5px]" placeholder='{"Authorization":"Bearer …"}' />
          </Field>
          <label className="flex items-center gap-2.5 text-[13px] text-fg">
            <input type="checkbox" name="requiresApproval" className="h-4 w-4 rounded border-line" />
            Require human approval before this tool runs
          </label>
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary">
              Create tool
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(testTarget)}
        onClose={() => setTestTarget(null)}
        title={`Test ${testTarget?.name ?? 'tool'}`}
        description="Runs the real server-side tool with the arguments below."
        footer={
          <>
            <Button variant="ghost" onClick={() => setTestTarget(null)}>
              Close
            </Button>
            <Button variant="primary" loading={testMutation.isPending} onClick={() => testMutation.mutate()} icon={<Play className="h-4 w-4" />}>
              Run tool
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="Arguments (JSON)">
            <Textarea rows={5} className="font-mono text-[11.5px]" value={testArgs} onChange={(event) => setTestArgs(event.target.value)} />
          </Field>
          {testResult ? (
            <div
              className={cn(
                'rounded-lg border px-3 py-2.5',
                testResult.ok === false ? 'border-danger/40 bg-danger/5' : 'border-line bg-elevated/50',
              )}
            >
              <p className="flex items-center gap-2 text-[12px] font-medium text-fg">
                {testResult.ok === false ? <AlertTriangle className="h-3.5 w-3.5 text-danger" /> : <Check className="h-3.5 w-3.5" />}
                {testResult.ok === false ? 'Tool failed' : 'Tool executed'}
                {testResult.status ? <span className="font-mono text-[11px] text-muted">HTTP {testResult.status}</span> : null}
                {testResult.durationMs ? <span className="font-mono text-[11px] text-muted">{testResult.durationMs}ms</span> : null}
              </p>
              <pre className="mt-1.5 max-h-60 overflow-auto font-mono text-[11px] text-muted">
                {testResult.error ?? JSON.stringify(testResult.body ?? testResult, null, 2)}
              </pre>
            </div>
          ) : null}
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => pendingDelete && deleteMutation.mutate(pendingDelete.id)}
        loading={deleteMutation.isPending}
        title={`Delete ${pendingDelete?.name ?? 'tool'}?`}
        description="The tool is removed from every agent that used it. Execution history is retained."
        confirmLabel="Delete tool"
      />
    </div>
  );
};

/* -------------------------------- integrations ------------------------------ */

interface IntegrationCredential {
  id: string;
  name: string;
  status: string;
  metadata: Record<string, any> | null;
  lastVerifiedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

interface Integration {
  id: string;
  name: string;
  category: string;
  description: string;
  authType: string;
  configSchema: any;
  docsUrl: string | null;
  capabilities: string[] | null;
  supported: boolean;
  unavailableReason: string | null;
  configured?: boolean;
  availability?: string;
  credentials: IntegrationCredential[];
  operations: { key: string; name: string; description: string }[];
}

interface CredentialField {
  key: string;
  label: string;
  required: boolean;
  secret: boolean;
  placeholder?: string;
  description?: string;
}

function credentialFields(rawSchema: any): CredentialField[] {
  let schema = rawSchema;
  if (typeof schema === 'string') {
    try {
      schema = JSON.parse(schema);
    } catch {
      schema = null;
    }
  }
  if (!schema) return [{ key: 'apiKey', label: 'API key', required: true, secret: true }];
  if (Array.isArray(schema)) {
    return schema.map((field: any) => ({
      key: String(field.key ?? field.name ?? 'value'),
      label: String(field.label ?? field.name ?? field.key ?? 'Value'),
      required: Boolean(field.required),
      secret: Boolean(field.secret ?? field.type === 'password'),
      placeholder: field.placeholder,
      description: field.description,
    }));
  }
  const properties = schema.properties ?? schema;
  return Object.entries<any>(properties).map(([key, value]) => ({
    key,
    label: String(value?.title ?? key),
    required: Boolean(schema.required?.includes?.(key) ?? value?.required),
    secret: Boolean(value?.secret ?? value?.format === 'password'),
    placeholder: value?.placeholder ?? value?.example,
    description: value?.description,
  }));
}

export const IntegrationsPage = () => {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const { push } = useToast();
  const [connectTarget, setConnectTarget] = useState<Integration | null>(null);
  const [pendingDisconnect, setPendingDisconnect] = useState<{ integration: Integration; credential: IntegrationCredential } | null>(null);

  const { data, isLoading, error, refetch } = useQuery<{ integrations: Integration[] }>({
    queryKey: ['integrations'],
    queryFn: () => api('/integrations'),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['integrations'] });
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
  };

  const testMutation = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean; message?: string; detail?: string }>(`/integrations/connections/${id}/test`, { method: 'POST', body: {} }),
    onSuccess: (result) => {
      invalidate();
      push({ tone: 'success', title: 'Connection verified', description: result?.message ?? result?.detail });
    },
    onError: (err) => {
      invalidate();
      push({ tone: 'error', title: 'Connection test failed', description: (err as Error).message });
    },
  });

  const disconnectMutation = useMutation({
    mutationFn: (id: string) => api(`/integrations/connections/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setPendingDisconnect(null);
      invalidate();
      push({ tone: 'success', title: 'Integration disconnected' });
    },
    onError: (err) => push({ tone: 'error', title: 'Disconnect failed', description: (err as Error).message }),
  });

  const integrations = data?.integrations ?? [];
  const categories = useMemo(() => {
    const groups = new Map<string, Integration[]>();
    for (const integration of integrations) {
      const key = integration.category || 'other';
      groups.set(key, [...(groups.get(key) ?? []), integration]);
    }
    return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [integrations]);
  const connected = integrations.reduce((sum, item) => sum + item.credentials.filter((credential) => credential.status === 'connected').length, 0);

  const connect = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!connectTarget) return;
    const form = new FormData(event.currentTarget);
    const credentials: Record<string, string> = {};
    for (const field of credentialFields(connectTarget.configSchema)) {
      const value = String(form.get(field.key) ?? '').trim();
      if (value) credentials[field.key] = value;
    }
    if (!Object.keys(credentials).length) {
      push({ tone: 'error', title: 'Enter at least one credential' });
      return;
    }
    try {
      await api(`/integrations/${connectTarget.id}/credentials`, {
        method: 'POST',
        body: { name: String(form.get('name') ?? 'default') || 'default', credentials },
      });
      setConnectTarget(null);
      invalidate();
      push({
        tone: 'success',
        title: 'Credentials saved',
        description: 'Run "Test connection" — credentials are stored encrypted and never returned to the browser.',
      });
    } catch (err) {
      push({ tone: 'error', title: 'Could not save credentials', description: (err as Error).message });
    }
  };

  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Integrations"
        description="Connect the services your agents act on. A connection only shows as connected after a real credential test succeeds."
      />

      <div className="grid gap-3 sm:grid-cols-3">
        <StatCard label="Available" value={integrations.length} icon={<Plug className="h-4 w-4" />} />
        <StatCard label="Connected" value={connected} />
        <StatCard label="Implemented connectors" value={integrations.filter((item) => item.supported).length} hint="Others are catalogued only" />
      </div>

      {isLoading ? (
        <Card>
          <CardBody>
            <LoadingBlock lines={5} />
          </CardBody>
        </Card>
      ) : (
        categories.map(([category, items]) => (
          <div key={category} className="space-y-2.5">
            <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted">{category}</h2>
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {items.map((integration) => (
                <Card key={integration.id} className="flex flex-col">
                  <CardBody className="flex-1 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-[14px] font-semibold text-fg">{integration.name}</p>
                        <p className="text-[10.5px] uppercase tracking-wide text-muted">{integration.authType}</p>
                      </div>
                      <Badge tone={integration.credentials.some((credential) => credential.status === 'connected') ? 'success' : integration.availability === 'available' || integration.availability === undefined ? 'neutral' : integration.availability === 'disabled' ? 'danger' : 'warning'}>
                        {integration.credentials.some((credential) => credential.status === 'connected') ? 'connected' : (integration.availability ?? 'available')}
                      </Badge>
                    </div>
                    <p className="line-clamp-3 text-[12px] leading-relaxed text-muted">{integration.description}</p>
                    {integration.capabilities?.length ? (
                      <div className="flex flex-wrap gap-1">
                        {integration.capabilities.slice(0, 4).map((capability) => (
                          <Badge key={capability} tone="neutral" className="text-[10px]">
                            {capability}
                          </Badge>
                        ))}
                      </div>
                    ) : null}
                    {integration.unavailableReason ? (
                      <p className="rounded-md border border-line bg-elevated/50 px-2 py-1.5 text-[11px] leading-relaxed text-muted">
                        {integration.unavailableReason}
                      </p>
                    ) : null}
                  </CardBody>
                  <div className="flex flex-wrap items-center gap-1.5 border-t border-line px-4 py-2.5">
                    {can('integration.write') ? (
                      <Button size="sm" variant="outline" icon={<Link2 className="h-3.5 w-3.5" />} onClick={() => setConnectTarget(integration)}>
                        {integration.credentials.length ? 'Add credentials' : 'Connect'}
                      </Button>
                    ) : null}
                    {integration.docsUrl ? (
                      <a
                        href={integration.docsUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[11.5px] text-muted hover:text-fg"
                      >
                        Docs <ExternalLink className="h-3 w-3" />
                      </a>
                    ) : null}
                  </div>
                  {integration.credentials.length ? (
                    <div className="border-t border-line px-4 py-2">
                      {integration.credentials.map((credential) => (
                        <div key={credential.id} className="flex flex-wrap items-center gap-1.5 py-1">
                          <Badge tone={statusTone(credential.status)}>{credential.status}</Badge>
                          <span className="truncate text-[11.5px] text-fg">{credential.name}</span>
                          <span className="text-[10.5px] text-muted">
                            {credential.lastVerifiedAt ? `verified ${timeAgo(credential.lastVerifiedAt)}` : 'never verified'}
                          </span>
                          <div className="ml-auto flex gap-1">
                            {can('integration.write') ? (
                              <>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  icon={<Zap className="h-3 w-3" />}
                                  loading={testMutation.isPending}
                                  onClick={() => testMutation.mutate(credential.id)}
                                >
                                  Test
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => setPendingDisconnect({ integration, credential })}
                                >
                                  Disconnect
                                </Button>
                              </>
                            ) : null}
                          </div>
                        </div>
                      ))}
                      {integration.credentials.some((credential) => credential.lastError) ? (
                        <p className="mt-1 text-[11px] text-danger">
                          {integration.credentials.find((credential) => credential.lastError)?.lastError}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </Card>
              ))}
            </div>
          </div>
        ))
      )}

      <Modal
        open={Boolean(connectTarget)}
        onClose={() => setConnectTarget(null)}
        title={`Connect ${connectTarget?.name ?? ''}`}
        description="Credentials are encrypted on the server and never returned to the browser."
      >
        <form onSubmit={connect} className="space-y-4">
          <Field label="Connection name">
            <Input name="name" defaultValue="default" maxLength={60} />
          </Field>
          {credentialFields(connectTarget?.configSchema).map((field) => (
            <Field key={field.key} label={field.label} description={field.description} hint={field.required ? 'required' : 'optional'}>
              <Input
                name={field.key}
                type={field.secret ? 'password' : 'text'}
                placeholder={field.placeholder}
                required={field.required}
                autoComplete="off"
              />
            </Field>
          ))}
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button type="button" variant="ghost" onClick={() => setConnectTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" icon={<ArrowRight className="h-4 w-4" />}>
              Save credentials
            </Button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(pendingDisconnect)}
        onClose={() => setPendingDisconnect(null)}
        onConfirm={() => pendingDisconnect && disconnectMutation.mutate(pendingDisconnect.credential.id)}
        loading={disconnectMutation.isPending}
        title="Disconnect integration?"
        description="The stored credentials are deleted. Tools that depended on this connection stop working."
        confirmLabel="Disconnect"
      />
    </div>
  );
};
